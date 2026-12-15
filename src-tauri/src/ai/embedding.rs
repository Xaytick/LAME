use futures_util::StreamExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use super::client::{
    is_cancelled, post_json_with_retry, query_embed_cache, shared_http_client, truncate,
    QueryEmbedCacheKey, EMBEDDING_REQUEST_TIMEOUT, RETRY_BASE_DELAY, RETRY_MAX_ATTEMPTS,
};
use super::config::{load_config, AiConfig};

pub(super) const EMBED_BATCH_SIZE: usize = 16;
pub(super) const EMBED_MAX_CONCURRENCY: usize = 4;

pub fn embedding_configured(cfg: &AiConfig) -> bool {
    if !cfg.embedding_enabled || cfg.embedding_model.trim().is_empty() {
        return false;
    }
    let base = if cfg.embedding_base_url.trim().is_empty() {
        cfg.base_url.trim()
    } else {
        cfg.embedding_base_url.trim()
    };
    !base.is_empty()
}

pub(super) fn embedding_endpoint(cfg: &AiConfig) -> String {
    let raw = if cfg.embedding_base_url.trim().is_empty() {
        cfg.base_url.trim()
    } else {
        cfg.embedding_base_url.trim()
    };
    let clean = raw.trim_end_matches('/');
    if clean.ends_with("/embeddings") {
        clean.to_string()
    } else {
        format!("{}/embeddings", clean)
    }
}

fn embedding_api_key(cfg: &AiConfig) -> &str {
    if cfg.embedding_api_key.trim().is_empty() {
        cfg.api_key.trim()
    } else {
        cfg.embedding_api_key.trim()
    }
}

fn parse_embedding_response(raw: &str, expected_len: usize) -> Result<Vec<Vec<f32>>, String> {
    let parsed: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("Embedding 响应解析失败：{}", e))?;
    let data = parsed
        .get("data")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Embedding 响应缺少 data 数组".to_string())?;
    let mut indexed: Vec<(usize, Vec<f32>)> = Vec::with_capacity(data.len());
    for (pos, item) in data.iter().enumerate() {
        let idx = item
            .get("index")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(pos);
        let vec_vals = item
            .get("embedding")
            .and_then(|v| v.as_array())
            .ok_or_else(|| "Embedding 条目缺少向量数据".to_string())?;
        let vec_f32: Vec<f32> = vec_vals
            .iter()
            .filter_map(|v| v.as_f64().map(|x| x as f32))
            .collect();
        if vec_f32.is_empty() {
            return Err("Embedding 返回了空向量".to_string());
        }
        indexed.push((idx, vec_f32));
    }
    indexed.sort_by_key(|(idx, _)| *idx);
    if indexed.len() != expected_len {
        return Err(format!(
            "Embedding 返回数量不匹配：预期 {}，实际 {}",
            expected_len,
            indexed.len()
        ));
    }
    Ok(indexed.into_iter().map(|(_, v)| v).collect())
}

#[allow(clippy::too_many_arguments)]
async fn embed_single_batch(
    cli: &reqwest::Client,
    url: &str,
    model: &str,
    key: &str,
    batch: &[String],
    cancel: Option<&AtomicBool>,
    max_attempts: usize,
    base_delay: Duration,
) -> Result<Vec<Vec<f32>>, String> {
    if is_cancelled(cancel) {
        return Err("CANCELLED".to_string());
    }
    let truncated: Vec<String> = batch.iter().map(|t| truncate(t.trim(), 1600)).collect();
    let body = serde_json::json!({
        "model": model,
        "input": truncated,
    });
    let (status, raw) = post_json_with_retry(
        cli,
        url,
        key,
        &body,
        EMBEDDING_REQUEST_TIMEOUT,
        max_attempts,
        base_delay,
        cancel,
        "Embedding 请求失败",
    )
    .await?;
    if !status.is_success() {
        return Err(format!(
            "Embedding 接口返回 {} {} {}",
            status.as_u16(),
            status.canonical_reason().unwrap_or(""),
            truncate(raw.trim(), 180)
        ));
    }
    parse_embedding_response(&raw, batch.len())
}

pub(super) async fn embed_batches_concurrent<F>(
    cfg: &AiConfig,
    texts: &[String],
    cancel: Option<&AtomicBool>,
    max_attempts: usize,
    base_delay: Duration,
    mut on_progress: F,
) -> Result<Vec<Vec<f32>>, String>
where
    F: FnMut(usize, usize),
{
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    if !embedding_configured(cfg) {
        return Err("未启用或未完整配置 Embedding 模型".to_string());
    }
    if is_cancelled(cancel) {
        return Err("CANCELLED".to_string());
    }
    let url = embedding_endpoint(cfg);
    let model = cfg.embedding_model.trim().to_string();
    let key = embedding_api_key(cfg);
    let cli = shared_http_client()?;

    let num_batches = texts.len().div_ceil(EMBED_BATCH_SIZE);
    if num_batches == 1 {
        let vecs = embed_single_batch(
            cli,
            &url,
            &model,
            key,
            texts,
            cancel,
            max_attempts,
            base_delay,
        )
        .await?;
        on_progress(vecs.len(), texts.len());
        return Ok(vecs);
    }

    let abort = AtomicBool::new(false);
    let abort_ref = &abort;
    let url_ref = url.as_str();
    let model_ref = model.as_str();
    let mut batch_futs = Vec::with_capacity(num_batches);
    for (batch_idx, batch) in texts.chunks(EMBED_BATCH_SIZE).enumerate() {
        batch_futs.push(async move {
            if is_cancelled(cancel) {
                return Err("CANCELLED".to_string());
            }
            if abort_ref.load(Ordering::Relaxed) {
                return Err("ABORTED".to_string());
            }
            let vecs = embed_single_batch(
                cli,
                url_ref,
                model_ref,
                key,
                batch,
                cancel,
                max_attempts,
                base_delay,
            )
            .await?;
            Ok::<(usize, Vec<Vec<f32>>), String>((batch_idx, vecs))
        });
    }

    let mut stream = futures_util::stream::iter(batch_futs).buffer_unordered(EMBED_MAX_CONCURRENCY);
    let mut ordered: Vec<Option<Vec<Vec<f32>>>> = vec![None; num_batches];
    let mut completed = 0usize;

    while let Some(res) = stream.next().await {
        if is_cancelled(cancel) {
            abort.store(true, Ordering::Relaxed);
            return Err("CANCELLED".to_string());
        }
        match res {
            Ok((batch_idx, vecs)) => {
                completed += vecs.len();
                ordered[batch_idx] = Some(vecs);
                on_progress(completed, texts.len());
                if is_cancelled(cancel) {
                    abort.store(true, Ordering::Relaxed);
                    return Err("CANCELLED".to_string());
                }
            }
            Err(e) => {
                abort.store(true, Ordering::Relaxed);
                return Err(if is_cancelled(cancel) {
                    "CANCELLED".to_string()
                } else {
                    e
                });
            }
        }
    }

    let mut all: Vec<Vec<f32>> = Vec::with_capacity(texts.len());
    for slot in ordered {
        let vecs = slot.ok_or_else(|| "Embedding 批次结果缺失".to_string())?;
        all.extend(vecs);
    }
    Ok(all)
}

/// 单条查询向量生成（带进程内 128 条 / 10 分钟 TTL+LRU 缓存），返回 `(向量, 是否命中缓存)`。
pub async fn embed_query_cached(
    cfg: &AiConfig,
    query: &str,
    cancel: Option<&AtomicBool>,
) -> Result<(Vec<f32>, bool), String> {
    if !embedding_configured(cfg) {
        return Err("未启用或未完整配置 Embedding 模型".to_string());
    }
    if is_cancelled(cancel) {
        return Err("CANCELLED".to_string());
    }
    let url = embedding_endpoint(cfg);
    let model = cfg.embedding_model.trim().to_string();
    let norm_query = truncate(query.trim(), 1600);
    let cache_key = QueryEmbedCacheKey {
        endpoint: url.clone(),
        model: model.clone(),
        query: norm_query.clone(),
    };

    if let Some(hit) = query_embed_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&cache_key)
    {
        return Ok((hit, true));
    }

    let cli = shared_http_client()?;
    let key = embedding_api_key(cfg);
    let mut vecs = embed_single_batch(
        cli,
        &url,
        &model,
        key,
        &[norm_query],
        cancel,
        RETRY_MAX_ATTEMPTS,
        RETRY_BASE_DELAY,
    )
    .await?;
    let vec = vecs
        .pop()
        .ok_or_else(|| "Embedding 返回了空向量".to_string())?;
    query_embed_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(cache_key, vec.clone());
    Ok((vec, false))
}

/// 并发批量生成向量（最多 4 路并发、每批 16 条，严格保持输入顺序），支持进度回调 `(已完成条数, 总条数)`。
/// 绕过查询 LRU 缓存，避免大批量建索引挤出用户的查询缓存。
pub async fn embed_texts_with_progress<F>(
    cfg: &AiConfig,
    texts: &[String],
    cancel: Option<&AtomicBool>,
    on_progress: F,
) -> Result<Vec<Vec<f32>>, String>
where
    F: FnMut(usize, usize),
{
    embed_batches_concurrent(
        cfg,
        texts,
        cancel,
        RETRY_MAX_ATTEMPTS,
        RETRY_BASE_DELAY,
        on_progress,
    )
    .await
}

/// 调用 OpenAI / Ollama 兼容 `/embeddings` 接口批量生成向量；
/// 单条查询自动命中进程内 LRU 缓存，多条批量走 4 路并发 + 瞬态重试并严格保持输入顺序。
pub async fn embed_texts(
    cfg: &AiConfig,
    texts: &[String],
    cancel: Option<&AtomicBool>,
) -> Result<Vec<Vec<f32>>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    if texts.len() == 1 {
        let (vec, _) = embed_query_cached(cfg, &texts[0], cancel).await?;
        return Ok(vec![vec]);
    }
    embed_texts_with_progress(cfg, texts, cancel, |_, _| {}).await
}

#[tauri::command]
pub async fn ai_embedding_test(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let cfg = load_config(&app)?;
    if !embedding_configured(&cfg) {
        return Err("请先开启语义向量检索并填写 Embedding 模型与接口地址".to_string());
    }
    let started = Instant::now();
    // 连通性测试始终直连远端（不读缓存、不静默重试），如实反映配置是否可用与真实延迟
    let vecs = embed_batches_concurrent(
        &cfg,
        &[String::from("LAME embedding ping")],
        None,
        1,
        RETRY_BASE_DELAY,
        |_, _| {},
    )
    .await?;
    let dim = vecs.first().map(|v| v.len()).unwrap_or(0);
    Ok(serde_json::json!({
        "model": cfg.embedding_model,
        "dim": dim,
        "latency_ms": started.elapsed().as_millis() as u64,
    }))
}
