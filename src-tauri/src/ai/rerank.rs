use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use super::client::{
    is_cancelled, md5_hash_str, md5_hash_strings, post_json_with_retry, rerank_cache,
    shared_http_client, truncate, RerankCacheKey, RERANK_REQUEST_TIMEOUT, RETRY_BASE_DELAY,
    RETRY_MAX_ATTEMPTS,
};
use super::config::{load_config, AiConfig};

pub fn rerank_configured(cfg: &AiConfig) -> bool {
    if !cfg.rerank_enabled || cfg.rerank_model.trim().is_empty() {
        return false;
    }
    let base = if cfg.rerank_base_url.trim().is_empty() {
        cfg.base_url.trim()
    } else {
        cfg.rerank_base_url.trim()
    };
    !base.is_empty()
}

pub(super) fn rerank_endpoint(cfg: &AiConfig) -> String {
    let raw = if cfg.rerank_base_url.trim().is_empty() {
        cfg.base_url.trim()
    } else {
        cfg.rerank_base_url.trim()
    };
    let clean = raw.trim_end_matches('/');
    if clean.ends_with("/rerank") || clean.ends_with("/reranks") {
        clean.to_string()
    } else {
        format!("{}/rerank", clean)
    }
}

/// 解析多服务商 Rerank 响应：兼容 Cohere / SiliconFlow / Jina / vLLM (`results`)、
/// DashScope (`output.results`)、OpenAI 风格 (`data`) 以及 HuggingFace TEI（顶层数组）。
pub(super) fn parse_rerank_response(
    parsed: &serde_json::Value,
    doc_count: usize,
) -> Result<Vec<(usize, f64)>, String> {
    if doc_count == 0 {
        return Ok(Vec::new());
    }
    let arr = parsed
        .get("results")
        .and_then(|v| v.as_array())
        .or_else(|| {
            parsed
                .get("output")
                .and_then(|o| o.get("results"))
                .and_then(|v| v.as_array())
        })
        .or_else(|| parsed.get("data").and_then(|v| v.as_array()))
        .or_else(|| parsed.as_array())
        .ok_or_else(|| "Rerank 响应缺少 results 数组".to_string())?;

    let mut best_by_idx: std::collections::HashMap<usize, f64> = std::collections::HashMap::new();
    for item in arr {
        let Some(idx) = item.get("index").and_then(|v| v.as_u64()).map(|n| n as usize) else {
            continue;
        };
        if idx >= doc_count {
            continue;
        }
        let Some(score) = item
            .get("relevance_score")
            .or_else(|| item.get("score"))
            .and_then(|v| v.as_f64())
        else {
            continue;
        };
        if !score.is_finite() {
            continue;
        }
        best_by_idx
            .entry(idx)
            .and_modify(|cur| {
                if score > *cur {
                    *cur = score;
                }
            })
            .or_insert(score);
    }

    if best_by_idx.is_empty() {
        return Err("Rerank 响应未包含有效的 index/relevance_score 条目".to_string());
    }
    let mut ranked: Vec<(usize, f64)> = best_by_idx.into_iter().collect();
    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });
    Ok(ranked)
}

fn rerank_api_key(cfg: &AiConfig) -> &str {
    if cfg.rerank_api_key.trim().is_empty() {
        cfg.api_key.trim()
    } else {
        cfg.rerank_api_key.trim()
    }
}

#[allow(clippy::too_many_arguments)]
async fn rerank_documents_uncached_prepared(
    cfg: &AiConfig,
    url: &str,
    truncated_query: &str,
    truncated_docs: &[String],
    effective_top_n: usize,
    cancel: Option<&AtomicBool>,
    max_attempts: usize,
    base_delay: Duration,
) -> Result<Vec<(usize, f64)>, String> {
    if is_cancelled(cancel) {
        return Err("CANCELLED".to_string());
    }
    let cli = shared_http_client()?;
    let key = rerank_api_key(cfg);
    let body = serde_json::json!({
        "model": cfg.rerank_model.trim(),
        "query": truncated_query,
        "documents": truncated_docs,
        "top_n": effective_top_n,
        "return_documents": false,
    });
    let (status, raw) = post_json_with_retry(
        cli,
        url,
        key,
        &body,
        RERANK_REQUEST_TIMEOUT,
        max_attempts,
        base_delay,
        cancel,
        "Rerank 请求失败",
    )
    .await?;
    if !status.is_success() {
        return Err(format!(
            "Rerank 接口返回 {} {} {}",
            status.as_u16(),
            status.canonical_reason().unwrap_or(""),
            truncate(raw.trim(), 180)
        ));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("Rerank 响应解析失败：{}", e))?;
    parse_rerank_response(&parsed, truncated_docs.len())
}

/// 调用 Cross-Encoder `/rerank` 接口对候选文档按查询相关性交叉打分（带 64 条 / 5 分钟 TTL+LRU 缓存与瞬态重试）。
/// 返回 `(按相关性降序的 (文档索引, 分数) 列表, 是否命中缓存)`。
pub async fn rerank_documents_cached(
    cfg: &AiConfig,
    query: &str,
    documents: &[String],
    top_n: Option<usize>,
    cancel: Option<&AtomicBool>,
) -> Result<(Vec<(usize, f64)>, bool), String> {
    if documents.is_empty() || query.trim().is_empty() {
        return Ok((Vec::new(), false));
    }
    if !rerank_configured(cfg) {
        return Err("未启用或未完整配置 Rerank 模型".to_string());
    }
    if is_cancelled(cancel) {
        return Err("CANCELLED".to_string());
    }
    let url = rerank_endpoint(cfg);
    let model = cfg.rerank_model.trim().to_string();
    let truncated_query = truncate(query.trim(), 1000);
    let truncated_docs: Vec<String> = documents.iter().map(|d| truncate(d.trim(), 1800)).collect();
    let effective_top_n = top_n
        .unwrap_or(truncated_docs.len())
        .clamp(1, truncated_docs.len());

    let cache_key = RerankCacheKey {
        endpoint: url.clone(),
        model,
        query_hash: md5_hash_str(&truncated_query),
        docs_hash: md5_hash_strings(&truncated_docs),
        top_n: effective_top_n,
    };
    if let Some(hit) = rerank_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&cache_key)
    {
        return Ok((hit, true));
    }

    let ranked = rerank_documents_uncached_prepared(
        cfg,
        &url,
        &truncated_query,
        &truncated_docs,
        effective_top_n,
        cancel,
        RETRY_MAX_ATTEMPTS,
        RETRY_BASE_DELAY,
    )
    .await?;
    rerank_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(cache_key, ranked.clone());
    Ok((ranked, false))
}

/// 调用 Cross-Encoder `/rerank` 接口对候选文档按查询相关性交叉打分；支持取消检查、瞬态重试与 LRU 缓存。
pub async fn rerank_documents(
    cfg: &AiConfig,
    query: &str,
    documents: &[String],
    top_n: Option<usize>,
    cancel: Option<&AtomicBool>,
) -> Result<Vec<(usize, f64)>, String> {
    let (ranked, _) = rerank_documents_cached(cfg, query, documents, top_n, cancel).await?;
    Ok(ranked)
}

#[tauri::command]
pub async fn ai_rerank_test(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let cfg = load_config(&app)?;
    if !rerank_configured(&cfg) {
        return Err("请先开启交叉重排并填写 Rerank 模型与接口地址".to_string());
    }
    let started = Instant::now();
    let docs = vec![
        String::from("LAME is a lightweight AI-assisted Markdown editor with a local knowledge base."),
        String::from("Today's weather forecast is mostly sunny with light winds."),
    ];
    let url = rerank_endpoint(&cfg);
    // 连通性测试始终直连远端（不读缓存、不静默重试），如实反映可用性与延迟
    let ranked = rerank_documents_uncached_prepared(
        &cfg,
        &url,
        "LAME Markdown editor",
        &docs,
        2,
        None,
        1,
        RETRY_BASE_DELAY,
    )
    .await?;
    let (top_index, top_score) = ranked.first().copied().unwrap_or((0, 0.0));
    Ok(serde_json::json!({
        "model": cfg.rerank_model,
        "top_index": top_index,
        "top_score": top_score,
        "latency_ms": started.elapsed().as_millis() as u64,
    }))
}
