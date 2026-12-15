use serde::{Deserialize, Serialize};
use std::time::Instant;

use super::client::{
    client, endpoint, error_hint, friendly_error, truncate, CHAT_REQUEST_TIMEOUT,
    MODELS_REQUEST_TIMEOUT,
};
use super::config::{load_config, AiConfig};

/// content 支持两种形态：纯文本字符串，或 OpenAI 多模态数组
/// `[{"type":"text","text":"…"},{"type":"image_url","image_url":{"url":"data:image/png;base64,…"}}]`。
/// 用 Value 原样透传给服务商，编辑器不解释其内容。
#[derive(Deserialize, Serialize, Clone)]
pub struct ChatMessage {
    pub role: String,
    pub content: serde_json::Value,
}

fn merge_extras(mut body: serde_json::Value, cfg: &AiConfig) -> Result<serde_json::Value, String> {
    if !cfg.extra_body.trim().is_empty() {
        let extra: serde_json::Value = serde_json::from_str(cfg.extra_body.trim())
            .map_err(|e| format!("AI 额外参数不是合法 JSON：{}", e))?;
        if let Some(obj) = extra.as_object() {
            const RESERVED: &[&str] = &["model", "messages", "max_tokens", "stream"];
            for (k, v) in obj {
                if RESERVED.contains(&k.as_str()) {
                    continue;
                }
                // skip_temperature 时允许 extra_body 显式指定 temperature（如 GLM 要求 1）
                body[k.as_str()] = v.clone();
            }
        }
    }
    Ok(body)
}

/// 组装请求体：基础字段 + 服务商特有参数。
/// extra_body 里的键不能覆盖核心字段，避免用户误配后把 messages 冲掉。
pub(super) fn build_body(
    cfg: &AiConfig,
    messages: Vec<ChatMessage>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
) -> Result<serde_json::Value, String> {
    let mut body = serde_json::json!({
        "model": cfg.model,
        "messages": messages,
        "max_tokens": max_tokens.unwrap_or(cfg.max_tokens),
        "stream": false,
    });
    if !cfg.skip_temperature {
        body["temperature"] = serde_json::json!(temperature.unwrap_or(cfg.temperature));
    }
    merge_extras(body, cfg)
}

pub(super) fn build_stream_body(
    cfg: &AiConfig,
    messages: Vec<ChatMessage>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
) -> Result<serde_json::Value, String> {
    let mut body = serde_json::json!({
        "model": cfg.model,
        "messages": messages,
        "max_tokens": max_tokens.unwrap_or(cfg.max_tokens),
        "stream": true,
    });
    if !cfg.skip_temperature {
        body["temperature"] = serde_json::json!(temperature.unwrap_or(cfg.temperature));
    }
    merge_extras(body, cfg)
}

/// 主调用：把 messages 发给模型，返回正文 + 用量 + 耗时。
/// max_tokens / temperature 可按次覆盖：补丁式编辑只需要很短的输出，把上限压小既省钱也更快，
/// 而整篇改写（回退路径）需要更大的空间。
#[tauri::command]
pub async fn ai_chat(
    app: tauri::AppHandle,
    messages: Vec<ChatMessage>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
) -> Result<serde_json::Value, String> {
    let cfg = load_config(&app)?;
    if cfg.base_url.trim().is_empty() || cfg.model.trim().is_empty() {
        return Err("AI 还没配置：请到 设置 → AI 填入接口地址和模型".to_string());
    }
    if cfg.api_key.is_empty() && !cfg.base_url.contains("localhost") && !cfg.base_url.contains("127.0.0.1") {
        return Err("还没有填 API Key：请到 设置 → AI 配置".to_string());
    }

    let body = build_body(&cfg, messages, max_tokens, temperature)?;

    let mut req = client()?
        .post(endpoint(&cfg, "chat/completions"))
        .timeout(CHAT_REQUEST_TIMEOUT)
        .json(&body);
    if !cfg.api_key.is_empty() {
        req = req.bearer_auth(&cfg.api_key);
    }

    let started = Instant::now();
    let resp = req.send().await.map_err(|e| friendly_error(&e))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("读取响应失败：{}", e))?;

    if !status.is_success() {
        // 把服务端的错误结构尽量原样带回（401 是 key 错，429 是限流，402 是欠费）
        let hint = error_hint(status.as_u16());
        return Err(format!(
            "接口返回 {} {}{}",
            status.as_u16(),
            status.canonical_reason().unwrap_or(""),
            hint
        ) + &format!("\n{}", truncate(text.trim(), 500)));
    }

    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("响应不是合法 JSON：{}", e))?;
    let choice = &value["choices"][0];
    let content = choice["message"]["content"].as_str().unwrap_or("").to_string();
    if content.trim().is_empty() {
        let finish = choice["finish_reason"].as_str().unwrap_or("");
        let has_reasoning = choice["message"]["reasoning_content"]
            .as_str()
            .map(|r| !r.trim().is_empty())
            .unwrap_or(false);
        let hint = if finish == "length" && has_reasoning {
            "（输出被 max_tokens 截断：模型先把 token 用在 reasoning_content 上了；请增大 max_tokens，或换一个非推理模型）"
        } else if finish == "length" {
            "（输出被 max_tokens 截断，请增大 max_tokens）"
        } else {
            ""
        };
        return Err(format!("模型没有返回内容{}：{}", hint, truncate(&text, 300)));
    }

    Ok(serde_json::json!({
        "content": content,
        "model": value["model"].as_str().unwrap_or(&cfg.model),
        "usage": value["usage"],
        // length = 撞到 max_tokens 被截断：前端据此判定「补丁不完整」，而不是猜 END 有没有写
        "finish_reason": value["choices"][0]["finish_reason"].as_str().unwrap_or(""),
        "latency_ms": started.elapsed().as_millis(),
    }))
}

/// 配置页的「测试连接」：验证地址/密钥/模型三者都通。
///
/// 注意：不能用 16 token 这种「最短请求」。DeepSeek-V4-Flash、GLM-5.3、Kimi K3
/// 这类推理模型会先输出 reasoning_content，16 token 还没到正文就被截断了。
/// 这里给两档预算，第一档失败且明显是空正文时自动加大一次。
#[tauri::command]
pub async fn ai_test(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let started = Instant::now();
    let mut last_error = String::new();

    for budget in [512u32, 2048u32] {
        let res = ai_chat(
            app.clone(),
            vec![ChatMessage {
                role: "user".into(),
                content: serde_json::json!("只回复两个字：可用"),
            }],
            Some(budget),
            Some(0.0),
        )
        .await;

        match res {
            Ok(r) => {
                return Ok(serde_json::json!({
                    "ok": true,
                    "reply": r["content"],
                    "model": r["model"],
                    "latency_ms": started.elapsed().as_millis(),
                }));
            }
            Err(e) => {
                // 401/404/429 这类错误重试没意义，直接返回
                if !e.contains("模型没有返回内容") {
                    return Err(e);
                }
                last_error = e;
            }
        }
    }

    Err(format!(
        "连接测试失败：{}。这个模型可能把所有输出都用在思考上；请在设置里增大 max_tokens，或换一个非推理模型。",
        last_error
    ))
}

/// 拉取模型列表（GET /models）：选模型时不用手打名字。
#[tauri::command]
pub async fn ai_models(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let cfg = load_config(&app)?;
    if cfg.base_url.trim().is_empty() {
        return Err("先填 Base URL".to_string());
    }
    let mut req = client()?
        .get(endpoint(&cfg, "models"))
        .timeout(MODELS_REQUEST_TIMEOUT);
    if !cfg.api_key.is_empty() {
        req = req.bearer_auth(&cfg.api_key);
    }
    let resp = req.send().await.map_err(|e| friendly_error(&e))?;
    if !resp.status().is_success() {
        return Err(format!("拉取模型失败：HTTP {}", resp.status().as_u16()));
    }
    let value: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let mut list: Vec<String> = value["data"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m["id"].as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    list.sort();
    list.dedup();
    if list.is_empty() {
        return Err("接口没有返回模型列表（可以手动填模型名）".to_string());
    }
    Ok(list)
}
