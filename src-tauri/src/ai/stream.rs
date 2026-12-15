use futures_util::StreamExt;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Emitter;

use super::chat::{build_stream_body, ChatMessage};
use super::client::{
    client, endpoint, friendly_error, sse_error_hint, truncate, CHAT_REQUEST_TIMEOUT,
};
use super::config::load_config;
use super::web_search::{inject_web_material, refine_search_query_with_history, web_search_call};

pub(super) const SSE_BATCH_FLUSH_INTERVAL: Duration = Duration::from_millis(24);
pub(super) const SSE_BATCH_FLUSH_CHARS: usize = 24;

/// 从 SSE 事件 JSON 里采集 url_citation / citations 标注，归一化成 {url, title}。
/// 兼容 OpenAI responses 的 `annotations[].type == "url_citation"`、
/// 以及部分服务商直接给的 `citations` / `search_results` 数组。
fn collect_citations(j: &serde_json::Value) -> Vec<serde_json::Value> {
    use serde_json::Value;
    let mut out: Vec<Value> = Vec::new();
    let mut nodes: Vec<&Value> = Vec::new();
    if let Some(a) = j.get("annotations") { nodes.push(a); }
    if let Some(a) = j["choices"][0].get("message").and_then(|m| m.get("annotations")) { nodes.push(a); }
    if let Some(a) = j["choices"][0].get("delta").and_then(|d| d.get("annotations")) { nodes.push(a); }
    if let Some(a) = j.get("citations") { nodes.push(a); }
    if let Some(a) = j.get("search_results") { nodes.push(a); }
    for node in nodes {
        let Some(arr) = node.as_array() else { continue };
        for item in arr {
            // url_citation 通常包一层 { type, url_citation: {url, title, ...} }
            let uc = if item.get("type").and_then(|t| t.as_str()) == Some("url_citation") {
                item.get("url_citation").unwrap_or(item)
            } else {
                item
            };
            let url = uc.get("url").and_then(|v| v.as_str())
                .or_else(|| uc.get("link").and_then(|v| v.as_str()));
            if let Some(u) = url {
                if u.trim().is_empty() { continue }
                let title = uc.get("title").and_then(|v| v.as_str())
                    .or_else(|| uc.get("name").and_then(|v| v.as_str()))
                    .unwrap_or(u);
                out.push(serde_json::json!({ "url": u, "title": title }));
            }
        }
    }
    out
}

/// 在字节缓冲里查找最早出现的 SSE 事件分隔符（支持 `\n\n` 与 `\r\n\r\n`）。
/// UTF-8 安全：`\r` (0x0D) / `\n` (0x0A) 绝不会出现在多字节 UTF-8 字符内部。
pub(super) fn find_sse_event_boundary(buf: &[u8]) -> Option<(usize, usize)> {
    let mut i = 0;
    while i + 1 < buf.len() {
        if buf[i] == b'\n' && buf[i + 1] == b'\n' {
            return Some((i, 2));
        }
        if buf[i] == b'\r'
            && i + 3 < buf.len()
            && buf[i + 1] == b'\n'
            && buf[i + 2] == b'\r'
            && buf[i + 3] == b'\n'
        {
            return Some((i, 4));
        }
        i += 1;
    }
    None
}

/// SSE 增量微批缓冲器：
/// - 首 token 零延迟立即发出，保证 TTFT（首字时间）完全不受影响；
/// - 后续极碎增量按约 24ms 或累积 >=24 字符合并发送，避免高速模型 500 次/秒轰炸 IPC；
/// - 复用单一 `String` 缓冲区，清零时不释放容量，避免频繁堆分配。
pub(super) struct SseDeltaBatcher {
    pending: String,
    pending_chars: usize,
    first_token_sent: bool,
    last_flush_at: Option<Instant>,
    flush_interval: Duration,
    flush_chars: usize,
}

impl SseDeltaBatcher {
    pub(super) fn new(flush_interval: Duration, flush_chars: usize) -> Self {
        Self {
            pending: String::with_capacity(flush_chars.max(1) * 4),
            pending_chars: 0,
            first_token_sent: false,
            last_flush_at: None,
            flush_interval,
            flush_chars: flush_chars.max(1),
        }
    }

    pub(super) fn push_with<F: FnMut(&str)>(&mut self, delta: &str, now: Instant, mut emit: F) {
        if delta.is_empty() {
            return;
        }
        if !self.first_token_sent {
            self.first_token_sent = true;
            self.last_flush_at = Some(now);
            emit(delta);
            return;
        }
        self.pending.push_str(delta);
        self.pending_chars += delta.chars().count();
        let elapsed_due = self
            .last_flush_at
            .map(|t| now.saturating_duration_since(t) >= self.flush_interval)
            .unwrap_or(true);
        if self.pending_chars >= self.flush_chars || elapsed_due {
            self.flush_with(now, emit);
        }
    }

    pub(super) fn flush_if_due_with<F: FnMut(&str)>(&mut self, now: Instant, emit: F) {
        if self.pending.is_empty() {
            return;
        }
        let elapsed_due = self
            .last_flush_at
            .map(|t| now.saturating_duration_since(t) >= self.flush_interval)
            .unwrap_or(true);
        if elapsed_due {
            self.flush_with(now, emit);
        }
    }

    pub(super) fn flush_with<F: FnMut(&str)>(&mut self, now: Instant, mut emit: F) {
        if self.pending.is_empty() {
            return;
        }
        emit(&self.pending);
        self.pending.clear();
        self.pending_chars = 0;
        self.last_flush_at = Some(now);
    }
}

/// 流式请求的取消标记。每个 request_id 一个 AtomicBool，前端点「停止」时置 true。
#[derive(Default)]
pub struct StreamCancels(pub Mutex<HashMap<String, Arc<AtomicBool>>>);

fn stream_cancel_flag(state: &tauri::State<'_, StreamCancels>, request_id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(request_id.to_string(), flag.clone());
    flag
}

fn stream_cleanup(state: &tauri::State<'_, StreamCancels>, request_id: &str) {
    state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(request_id);
}

fn emit_stream(app: &tauri::AppHandle, request_id: &str, kind: &str, payload: serde_json::Value) {
    let _ = app.emit(
        "ai-chat-stream",
        serde_json::json!({
            "request_id": request_id,
            "type": kind,
            "payload": payload,
        }),
    );
}

/// 流式聊天：把 OpenAI 兼容 SSE 转成 tauri 事件发给前端，同时返回最终结果。
#[tauri::command]
pub async fn ai_chat_stream(
    app: tauri::AppHandle,
    state: tauri::State<'_, StreamCancels>,
    request_id: String,
    messages: Vec<ChatMessage>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
    web_search: Option<bool>,
) -> Result<serde_json::Value, String> {
    let cfg = load_config(&app)?;
    if cfg.base_url.trim().is_empty() || cfg.model.trim().is_empty() {
        return Err("AI 还没配置：请到 设置 → AI 填入接口地址和模型".to_string());
    }
    if cfg.api_key.is_empty()
        && !cfg.base_url.contains("localhost")
        && !cfg.base_url.contains("127.0.0.1")
    {
        return Err("还没有填 API Key：请到 设置 → AI 配置".to_string());
    }

    let web_search = web_search.unwrap_or(false);
    let mut messages = messages;
    let cancel = stream_cancel_flag(&state, &request_id);
    // 检索来源（Tavily 等）：先告诉前端进入搜索态，再实际检索并把资料合并进最后一条 user 消息。
    // 检索失败不阻断对话——降级为普通回答；若用户在搜索过程中取消，则直接中止不发起 AI 请求。
    let mut web_citations: Vec<serde_json::Value> = Vec::new();
    if web_search {
        if cancel.load(Ordering::SeqCst) {
            stream_cleanup(&state, &request_id);
            emit_stream(&app, &request_id, "cancelled", serde_json::json!({ "content": "" }));
            return Ok(serde_json::json!({
                "content": "",
                "model": cfg.model,
                "usage": serde_json::Value::Null,
                "finish_reason": "cancelled",
                "latency_ms": 0,
                "cancelled": true,
                "citations": [],
            }));
        }
        emit_stream(&app, &request_id, "searching", serde_json::json!({}));
        let query = refine_search_query_with_history(&messages);
        match web_search_call(&cfg, &query, Some(&cancel)).await {
            Ok((hits, material)) => {
                if cancel.load(Ordering::SeqCst) {
                    stream_cleanup(&state, &request_id);
                    emit_stream(&app, &request_id, "cancelled", serde_json::json!({ "content": "" }));
                    return Ok(serde_json::json!({
                        "content": "",
                        "model": cfg.model,
                        "usage": serde_json::Value::Null,
                        "finish_reason": "cancelled",
                        "latency_ms": 0,
                        "cancelled": true,
                        "citations": [],
                    }));
                }
                web_citations = hits.iter().map(|h| serde_json::json!({
                    "url": h.url, "title": if h.title.is_empty() { h.url.clone() } else { h.title.clone() },
                })).collect();
                inject_web_material(&mut messages, &material);
                emit_stream(&app, &request_id, "search_done", serde_json::json!({
                    "n": web_citations.len(),
                }));
            }
            Err(e) => {
                if e == "CANCELLED" || cancel.load(Ordering::SeqCst) {
                    stream_cleanup(&state, &request_id);
                    emit_stream(&app, &request_id, "cancelled", serde_json::json!({ "content": "" }));
                    return Ok(serde_json::json!({
                        "content": "",
                        "model": cfg.model,
                        "usage": serde_json::Value::Null,
                        "finish_reason": "cancelled",
                        "latency_ms": 0,
                        "cancelled": true,
                        "citations": [],
                    }));
                }
                emit_stream(&app, &request_id, "search_error", serde_json::json!({ "message": e }));
            }
        }
    }
    if cancel.load(Ordering::SeqCst) {
        stream_cleanup(&state, &request_id);
        emit_stream(&app, &request_id, "cancelled", serde_json::json!({ "content": "" }));
        return Ok(serde_json::json!({
            "content": "",
            "model": cfg.model,
            "usage": serde_json::Value::Null,
            "finish_reason": "cancelled",
            "latency_ms": 0,
            "cancelled": true,
            "citations": web_citations,
        }));
    }
    let body = build_stream_body(&cfg, messages, max_tokens, temperature)?;

    let mut req = client()?
        .post(endpoint(&cfg, "chat/completions"))
        .timeout(CHAT_REQUEST_TIMEOUT)
        .json(&body);
    if !cfg.api_key.is_empty() {
        req = req.bearer_auth(&cfg.api_key);
    }

    let started = Instant::now();
    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            stream_cleanup(&state, &request_id);
            let msg = friendly_error(&e);
            emit_stream(&app, &request_id, "error", serde_json::json!({ "message": msg }));
            return Err(msg);
        }
    };

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        stream_cleanup(&state, &request_id);
        let msg = format!(
            "接口返回 {} {}{}\n{}",
            status.as_u16(),
            status.canonical_reason().unwrap_or(""),
            sse_error_hint(status),
            truncate(text.trim(), 500)
        );
        emit_stream(&app, &request_id, "error", serde_json::json!({ "message": msg }));
        return Err(msg);
    }

    // 字节缓冲：UTF-8 汉字占 3 字节，TCP 分包可能把一个字切到两个 chunk。
    // 若对每个 chunk 单独 from_utf8_lossy，残缺字节会变成 U+FFFD（菱形问号乱码）。
    // 因此按字节累积，只在完整的事件边界上使用零拷贝切片解码，并在整个包处理完后一次性回收已消费前缀。
    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    let mut content = String::new();
    let mut model = cfg.model.clone();
    let mut usage = serde_json::Value::Null;
    let mut finish_reason = String::new();
    let mut thinking_emitted = false;
    let mut batcher = SseDeltaBatcher::new(SSE_BATCH_FLUSH_INTERVAL, SSE_BATCH_FLUSH_CHARS);
    // 联网检索的来源优先展示；模型若也返回 url_citation，按 URL 去重后置追加。
    let mut citations: Vec<serde_json::Value> = web_citations;
    let mut push_citations = |j: &serde_json::Value| {
        for c in collect_citations(j) {
            let url = c["url"].as_str().unwrap_or("");
            if !citations.iter().any(|x| x["url"].as_str() == Some(url)) {
                citations.push(c);
            }
        }
    };

    let mut stream = resp.bytes_stream();
    while let Some(item) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            batcher.flush_with(Instant::now(), |delta| {
                emit_stream(&app, &request_id, "chunk", serde_json::json!({ "delta": delta }));
            });
            stream_cleanup(&state, &request_id);
            emit_stream(&app, &request_id, "cancelled", serde_json::json!({ "content": content }));
            return Ok(serde_json::json!({
                "content": content,
                "model": model,
                "usage": usage,
                "finish_reason": "cancelled",
                "latency_ms": started.elapsed().as_millis(),
                "cancelled": true,
                "citations": citations,
            }));
        }
        let chunk = match item {
            Ok(c) => c,
            Err(e) => {
                batcher.flush_with(Instant::now(), |delta| {
                    emit_stream(&app, &request_id, "chunk", serde_json::json!({ "delta": delta }));
                });
                stream_cleanup(&state, &request_id);
                let msg = format!("流式读取失败：{}", e);
                emit_stream(&app, &request_id, "error", serde_json::json!({ "message": msg }));
                return Err(msg);
            }
        };
        buf.extend_from_slice(&chunk);
        // 零拷贝扫描完整事件边界；边界后的残缺字节留在缓冲里等下一个 chunk。
        let mut cursor = 0usize;
        let now = Instant::now();
        while let Some((rel_pos, sep_len)) = find_sse_event_boundary(&buf[cursor..]) {
            let event_slice = &buf[cursor..cursor + rel_pos];
            cursor += rel_pos + sep_len;
            // 合法 UTF-8 时 Cow::Borrowed 零堆分配；万一服务端发了非法字节序列，仅影响这一条事件。
            let event = String::from_utf8_lossy(event_slice);
            for line in event.lines() {
                let Some(data) = line.strip_prefix("data:") else { continue };
                let data = data.trim_start();
                if data == "[DONE]" {
                    batcher.flush_with(now, |delta| {
                        emit_stream(&app, &request_id, "chunk", serde_json::json!({ "delta": delta }));
                    });
                    continue;
                }
                let Ok(j) = serde_json::from_str::<serde_json::Value>(data) else { continue };
                push_citations(&j);
                if let Some(m) = j["model"].as_str() {
                    if !m.is_empty() {
                        model = m.to_string();
                    }
                }
                if !j["usage"].is_null() {
                    usage = j["usage"].clone();
                }
                if let Some(f) = j["choices"][0]["finish_reason"].as_str() {
                    if !f.is_empty() {
                        finish_reason = f.to_string();
                    }
                }
                if let Some(delta) = j["choices"][0]["delta"]["content"].as_str() {
                    if !delta.is_empty() {
                        content.push_str(delta);
                        batcher.push_with(delta, now, |batched| {
                            emit_stream(
                                &app,
                                &request_id,
                                "chunk",
                                serde_json::json!({ "delta": batched }),
                            );
                        });
                    }
                } else if let Some(reasoning) = j["choices"][0]["delta"]["reasoning_content"].as_str() {
                    // 推理型模型会先输出 reasoning_content；只发送一次 thinking 状态事件，避免高频轰炸 IPC
                    if !reasoning.is_empty() && !thinking_emitted && content.is_empty() {
                        thinking_emitted = true;
                        emit_stream(&app, &request_id, "thinking", serde_json::json!({}));
                    }
                }
            }
        }
        if cursor > 0 {
            if cursor >= buf.len() {
                buf.clear();
            } else {
                buf.drain(..cursor);
            }
        }
        batcher.flush_if_due_with(Instant::now(), |batched| {
            emit_stream(&app, &request_id, "chunk", serde_json::json!({ "delta": batched }));
        });
    }

    // 流结束后处理残留事件（某些服务端最后一个 data 事件不带结尾空行）
    if !buf.is_empty() {
        let now = Instant::now();
        let event = String::from_utf8_lossy(&buf);
        for line in event.lines() {
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim_start();
                if data == "[DONE]" { continue; }
                if let Ok(j) = serde_json::from_str::<serde_json::Value>(data) {
                    push_citations(&j);
                    if let Some(m) = j["model"].as_str() {
                        if !m.is_empty() {
                            model = m.to_string();
                        }
                    }
                    if !j["usage"].is_null() {
                        usage = j["usage"].clone();
                    }
                    if let Some(f) = j["choices"][0]["finish_reason"].as_str() {
                        if !f.is_empty() {
                            finish_reason = f.to_string();
                        }
                    }
                    if let Some(delta) = j["choices"][0]["delta"]["content"].as_str() {
                        if !delta.is_empty() {
                            content.push_str(delta);
                            batcher.push_with(delta, now, |batched| {
                                emit_stream(&app, &request_id, "chunk", serde_json::json!({ "delta": batched }));
                            });
                        }
                    }
                }
            }
        }
    }

    batcher.flush_with(Instant::now(), |batched| {
        emit_stream(&app, &request_id, "chunk", serde_json::json!({ "delta": batched }));
    });

    stream_cleanup(&state, &request_id);
    let latency_ms = started.elapsed().as_millis();
    emit_stream(
        &app,
        &request_id,
        "done",
        serde_json::json!({
            "content": content,
            "model": model,
            "usage": usage,
            "finish_reason": finish_reason,
            "latency_ms": latency_ms,
            "citations": citations,
        }),
    );
    Ok(serde_json::json!({
        "content": content,
        "model": model,
        "usage": usage,
        "finish_reason": finish_reason,
        "latency_ms": latency_ms,
        "cancelled": false,
        "citations": citations,
    }))
}

/// 停止一个进行中的流式请求。
#[tauri::command]
pub fn ai_chat_stream_cancel(state: tauri::State<'_, StreamCancels>, request_id: String) -> Result<(), String> {
    if let Some(flag) = state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&request_id)
    {
        flag.store(true, Ordering::SeqCst);
    }
    Ok(())
}
