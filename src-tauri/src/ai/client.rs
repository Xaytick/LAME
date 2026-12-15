use md5::{Digest, Md5};
use std::collections::HashMap;
use std::hash::Hash;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::config::AiConfig;
use super::web_search::SearchHit;

const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HTTP_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const HTTP_POOL_MAX_IDLE_PER_HOST: usize = 8;
const HTTP_TCP_KEEPALIVE: Duration = Duration::from_secs(60);

pub(super) const EMBEDDING_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
pub(super) const RERANK_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
pub(super) const SEARCH_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
pub(super) const MODELS_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const CHAT_REQUEST_TIMEOUT: Duration = Duration::from_secs(150);

pub(super) const RETRY_MAX_ATTEMPTS: usize = 3;
pub(super) const RETRY_BASE_DELAY: Duration = Duration::from_millis(250);
pub(super) const RETRY_MAX_DELAY: Duration = Duration::from_secs(3);

const QUERY_EMBED_CACHE_CAP: usize = 128;
const QUERY_EMBED_CACHE_TTL: Duration = Duration::from_secs(600);
const RERANK_CACHE_CAP: usize = 64;
const RERANK_CACHE_TTL: Duration = Duration::from_secs(300);
const SEARCH_CACHE_CAP: usize = 64;
const SEARCH_CACHE_TTL: Duration = Duration::from_secs(300);

/// 进程级复用连接池：跨聊天、联网检索、Embedding、Rerank 共享 DNS/TCP/TLS 会话与 Keep-Alive 连接，
/// 避免每次请求重建 rustls 连接器和重复握手；各类请求通过 `.timeout(...)` 独立控制超时。
static SHARED_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

pub(super) fn shared_http_client() -> Result<&'static reqwest::Client, String> {
    SHARED_HTTP_CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .connect_timeout(HTTP_CONNECT_TIMEOUT)
                .pool_idle_timeout(HTTP_POOL_IDLE_TIMEOUT)
                .pool_max_idle_per_host(HTTP_POOL_MAX_IDLE_PER_HOST)
                .tcp_keepalive(HTTP_TCP_KEEPALIVE)
                .build()
                .map_err(|e| format!("初始化 HTTP 客户端失败：{}", e))
        })
        .as_ref()
        .map_err(Clone::clone)
}

pub(super) fn client() -> Result<&'static reqwest::Client, String> {
    shared_http_client()
}

struct CacheEntry<V> {
    value: V,
    inserted_at: Instant,
    last_used_seq: u64,
}

/// 线程安全外包装使用的有界 TTL + LRU 缓存。绝不缓存或记录 API Key。
pub(super) struct TtlLruCache<K, V> {
    capacity: usize,
    ttl: Duration,
    access_seq: u64,
    entries: HashMap<K, CacheEntry<V>>,
}

impl<K: Eq + Hash + Clone, V: Clone> TtlLruCache<K, V> {
    pub(super) fn new(capacity: usize, ttl: Duration) -> Self {
        Self {
            capacity: capacity.max(1),
            ttl,
            access_seq: 0,
            entries: HashMap::with_capacity(capacity.min(256)),
        }
    }

    pub(super) fn get_at(&mut self, key: &K, now: Instant) -> Option<V> {
        let expired = self
            .entries
            .get(key)
            .map(|e| now.saturating_duration_since(e.inserted_at) >= self.ttl)
            .unwrap_or(false);
        if expired {
            self.entries.remove(key);
            return None;
        }
        if let Some(entry) = self.entries.get_mut(key) {
            self.access_seq = self.access_seq.wrapping_add(1);
            entry.last_used_seq = self.access_seq;
            return Some(entry.value.clone());
        }
        None
    }

    pub(super) fn get(&mut self, key: &K) -> Option<V> {
        self.get_at(key, Instant::now())
    }

    pub(super) fn insert_at(&mut self, key: K, value: V, now: Instant) {
        if self.entries.contains_key(&key) {
            self.access_seq = self.access_seq.wrapping_add(1);
            self.entries.insert(
                key,
                CacheEntry {
                    value,
                    inserted_at: now,
                    last_used_seq: self.access_seq,
                },
            );
            return;
        }
        if self.entries.len() >= self.capacity {
            let ttl = self.ttl;
            self.entries
                .retain(|_, e| now.saturating_duration_since(e.inserted_at) < ttl);
        }
        while self.entries.len() >= self.capacity {
            let Some(evict_key) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used_seq)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.entries.remove(&evict_key);
        }
        self.access_seq = self.access_seq.wrapping_add(1);
        self.entries.insert(
            key,
            CacheEntry {
                value,
                inserted_at: now,
                last_used_seq: self.access_seq,
            },
        );
    }

    pub(super) fn insert(&mut self, key: K, value: V) {
        self.insert_at(key, value, Instant::now());
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct QueryEmbedCacheKey {
    pub(super) endpoint: String,
    pub(super) model: String,
    pub(super) query: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct RerankCacheKey {
    pub(super) endpoint: String,
    pub(super) model: String,
    pub(super) query_hash: [u8; 16],
    pub(super) docs_hash: [u8; 16],
    pub(super) top_n: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct SearchCacheKey {
    pub(super) endpoint: String,
    pub(super) query: String,
}

static QUERY_EMBED_CACHE: OnceLock<Mutex<TtlLruCache<QueryEmbedCacheKey, Vec<f32>>>> =
    OnceLock::new();
static RERANK_CACHE: OnceLock<Mutex<TtlLruCache<RerankCacheKey, Vec<(usize, f64)>>>> =
    OnceLock::new();
static SEARCH_CACHE: OnceLock<Mutex<TtlLruCache<SearchCacheKey, Vec<SearchHit>>>> =
    OnceLock::new();

pub(super) fn query_embed_cache() -> &'static Mutex<TtlLruCache<QueryEmbedCacheKey, Vec<f32>>> {
    QUERY_EMBED_CACHE
        .get_or_init(|| Mutex::new(TtlLruCache::new(QUERY_EMBED_CACHE_CAP, QUERY_EMBED_CACHE_TTL)))
}

pub(super) fn rerank_cache() -> &'static Mutex<TtlLruCache<RerankCacheKey, Vec<(usize, f64)>>> {
    RERANK_CACHE.get_or_init(|| Mutex::new(TtlLruCache::new(RERANK_CACHE_CAP, RERANK_CACHE_TTL)))
}

pub(super) fn search_cache() -> &'static Mutex<TtlLruCache<SearchCacheKey, Vec<SearchHit>>> {
    SEARCH_CACHE.get_or_init(|| Mutex::new(TtlLruCache::new(SEARCH_CACHE_CAP, SEARCH_CACHE_TTL)))
}

/// 清空进程内查询向量、重排与搜索缓存（配置或模型切换时自动调用，也可供知识库模块显式失效）。
pub fn clear_ai_caches() {
    query_embed_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    rerank_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    search_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

pub(super) fn md5_hash_str(s: &str) -> [u8; 16] {
    let mut hasher = Md5::new();
    hasher.update(s.as_bytes());
    let out = hasher.finalize();
    let mut arr = [0u8; 16];
    arr.copy_from_slice(&out);
    arr
}

pub(super) fn md5_hash_strings(items: &[String]) -> [u8; 16] {
    let mut hasher = Md5::new();
    hasher.update((items.len() as u64).to_le_bytes());
    for item in items {
        hasher.update((item.len() as u64).to_le_bytes());
        hasher.update(item.as_bytes());
    }
    let out = hasher.finalize();
    let mut arr = [0u8; 16];
    arr.copy_from_slice(&out);
    arr
}

pub(super) fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.map(|c| c.load(Ordering::Relaxed)).unwrap_or(false)
}

pub(super) fn is_retryable_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 408 | 429 | 502 | 503 | 504)
}

fn is_retryable_reqwest_error(err: &reqwest::Error) -> bool {
    if err.is_builder() || err.is_decode() {
        return false;
    }
    err.is_timeout() || err.is_connect() || err.is_body() || err.is_request()
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let val = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim();
    let secs: u64 = val.parse().ok()?;
    Some(Duration::from_secs(secs).min(RETRY_MAX_DELAY))
}

pub(super) fn compute_retry_delay(
    attempt: usize,
    retry_after: Option<Duration>,
    base_delay: Duration,
) -> Duration {
    if let Some(ra) = retry_after {
        return ra.min(RETRY_MAX_DELAY);
    }
    let shift = (attempt as u32).min(4);
    let factor = 1u32 << shift;
    base_delay.saturating_mul(factor).min(RETRY_MAX_DELAY)
}

async fn sleep_with_cancel(duration: Duration, cancel: Option<&AtomicBool>) -> Result<(), String> {
    if duration.is_zero() {
        return if is_cancelled(cancel) {
            Err("CANCELLED".to_string())
        } else {
            Ok(())
        };
    }
    let deadline = Instant::now() + duration;
    loop {
        if is_cancelled(cancel) {
            return Err("CANCELLED".to_string());
        }
        let now = Instant::now();
        if now >= deadline {
            return Ok(());
        }
        let slice = (deadline - now).min(Duration::from_millis(25));
        let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(slice)).await;
    }
}

/// 幂等 JSON POST 请求辅助：使用共享连接池，对瞬态网络抖动与 408/429/502/503/504 做指数退避重试，
/// 并在发送前、响应后和退避等待期间检查取消标记。
#[allow(clippy::too_many_arguments)]
pub(super) async fn post_json_with_retry(
    cli: &reqwest::Client,
    url: &str,
    bearer_key: &str,
    body: &serde_json::Value,
    timeout: Duration,
    max_attempts: usize,
    base_delay: Duration,
    cancel: Option<&AtomicBool>,
    err_prefix: &str,
) -> Result<(reqwest::StatusCode, String), String> {
    let attempts = max_attempts.max(1);
    for attempt in 0..attempts {
        if is_cancelled(cancel) {
            return Err("CANCELLED".to_string());
        }
        let mut req = cli.post(url).timeout(timeout).json(body);
        if !bearer_key.is_empty() {
            req = req.bearer_auth(bearer_key);
        }
        match req.send().await {
            Ok(resp) => {
                if is_cancelled(cancel) {
                    return Err("CANCELLED".to_string());
                }
                let status = resp.status();
                let retry_after = parse_retry_after(resp.headers());
                match resp.text().await {
                    Ok(raw) => {
                        if status.is_success() {
                            return Ok((status, raw));
                        }
                        if attempt + 1 < attempts && is_retryable_status(status) {
                            let delay = compute_retry_delay(attempt, retry_after, base_delay);
                            sleep_with_cancel(delay, cancel).await?;
                            continue;
                        }
                        return Ok((status, raw));
                    }
                    Err(e) => {
                        if is_cancelled(cancel) {
                            return Err("CANCELLED".to_string());
                        }
                        if attempt + 1 < attempts && is_retryable_reqwest_error(&e) {
                            let delay = compute_retry_delay(attempt, None, base_delay);
                            sleep_with_cancel(delay, cancel).await?;
                            continue;
                        }
                        return Err(format!("{}：{}", err_prefix, friendly_error(&e)));
                    }
                }
            }
            Err(e) => {
                if is_cancelled(cancel) {
                    return Err("CANCELLED".to_string());
                }
                if attempt + 1 < attempts && is_retryable_reqwest_error(&e) {
                    let delay = compute_retry_delay(attempt, None, base_delay);
                    sleep_with_cancel(delay, cancel).await?;
                    continue;
                }
                return Err(format!("{}：{}", err_prefix, friendly_error(&e)));
            }
        }
    }
    Err(format!("{}：重试次数已耗尽", err_prefix))
}

pub(super) fn friendly_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return "请求超时：模型响应太慢，或接口地址不可达".to_string();
    }
    if err.is_connect() {
        return "连不上接口地址：检查 Base URL，本地模型要确认服务已启动".to_string();
    }
    if err.is_request() {
        return format!("请求无法发出：{}", err);
    }
    format!("网络错误：{}", err)
}

pub(super) fn truncate(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

pub(super) fn endpoint(cfg: &AiConfig, path: &str) -> String {
    format!("{}/{}", cfg.base_url.trim_end_matches('/'), path)
}

/// HTTP 状态码 → 可行动的中文提示。流式与一次性请求共用，避免两处提示漂移。
pub(super) fn error_hint(code: u16) -> &'static str {
    match code {
        401 | 403 => "（API Key 无效或无权限）",
        404 => "（接口路径不对，Base URL 通常需要以 /v1 结尾）",
        429 => "（触发限流，稍后再试）",
        402 => "（账户余额不足）",
        _ => "",
    }
}

pub(super) fn sse_error_hint(status: reqwest::StatusCode) -> &'static str {
    error_hint(status.as_u16())
}
