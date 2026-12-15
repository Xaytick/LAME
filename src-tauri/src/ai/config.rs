use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::Manager;

use super::clear_ai_caches;
use super::profiles::{serialize_profile_view, sync_active_profile_ids};

/// 已保存的模型配置记录：绑定地址、模型名、API Key 与用户备注名。
/// 仅存在本机 `0600` 权限配置文件中，前端永远只收到脱敏视图（`has_key` / `key_hint`）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ModelProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct AiConfig {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_temperature")]
    pub temperature: f32,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
    /// 服务商特有参数，存 JSON 对象文本；会在请求体最后合并（如 thinking / reasoning_effort）
    #[serde(default = "default_extra_body")]
    pub extra_body: String,
    /// 有些模型（Kimi K3、GLM-5.3 等）固定温度或拒绝 temperature，必须整个字段不发
    #[serde(default)]
    pub skip_temperature: bool,
    /// 联网检索用的搜索 API Key（Tavily），只存本机，不进 WebView 明文
    #[serde(default)]
    pub search_api_key: String,
    /// 搜索 API 端点（默认 Tavily），可改自建 SearXNG 等兼容端点
    #[serde(default = "default_search_api_url")]
    pub search_api_url: String,
    /// 可选语义向量检索（Embedding）：兼容 OpenAI / Ollama /v1/embeddings，默认关闭
    #[serde(default)]
    pub embedding_enabled: bool,
    #[serde(default)]
    pub embedding_base_url: String,
    #[serde(default)]
    pub embedding_model: String,
    #[serde(default)]
    pub embedding_api_key: String,
    /// 可选交叉重排（Rerank）：兼容 Cohere / SiliconFlow / Jina / BGE / vLLM / TEI /rerank，默认关闭
    #[serde(default)]
    pub rerank_enabled: bool,
    #[serde(default)]
    pub rerank_base_url: String,
    #[serde(default)]
    pub rerank_model: String,
    #[serde(default)]
    pub rerank_api_key: String,
    /// 三类模型独立保存的配置记录（llm / embedding / reranker 互不混用）
    #[serde(default)]
    pub llm_profiles: Vec<ModelProfile>,
    #[serde(default)]
    pub embedding_profiles: Vec<ModelProfile>,
    #[serde(default)]
    pub rerank_profiles: Vec<ModelProfile>,
    #[serde(default)]
    pub active_llm_profile_id: String,
    #[serde(default)]
    pub active_embedding_profile_id: String,
    #[serde(default)]
    pub active_rerank_profile_id: String,
}

fn default_search_api_url() -> String {
    "https://api.tavily.com/search".to_string()
}

fn default_temperature() -> f32 {
    0.3
}
fn default_max_tokens() -> u32 {
    4096
}
fn default_extra_body() -> String {
    "{}".to_string()
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            provider: "custom".into(),
            base_url: String::new(),
            model: String::new(),
            api_key: String::new(),
            temperature: default_temperature(),
            max_tokens: default_max_tokens(),
            extra_body: default_extra_body(),
            skip_temperature: false,
            search_api_key: String::new(),
            search_api_url: default_search_api_url(),
            embedding_enabled: false,
            embedding_base_url: String::new(),
            embedding_model: String::new(),
            embedding_api_key: String::new(),
            rerank_enabled: false,
            rerank_base_url: String::new(),
            rerank_model: String::new(),
            rerank_api_key: String::new(),
            llm_profiles: Vec::new(),
            embedding_profiles: Vec::new(),
            rerank_profiles: Vec::new(),
            active_llm_profile_id: String::new(),
            active_embedding_profile_id: String::new(),
            active_rerank_profile_id: String::new(),
        }
    }
}

pub fn load_config_for_knowledge(app: &tauri::AppHandle) -> Option<AiConfig> {
    load_config(app).ok()
}

pub(super) fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录：{}", e))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败：{}", e))?;
    Ok(dir.join("ai-config.json"))
}

pub(super) fn load_config(app: &tauri::AppHandle) -> Result<AiConfig, String> {
    let path = config_path(app)?;
    if !path.exists() {
        return Ok(AiConfig::default());
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("读取 AI 配置失败：{}", e))?;
    // 配置损坏时不要炸掉整个功能，回落到默认值让用户重填。
    // 不做模型名自动迁移：用户自己填什么就用什么，避免绕过他们的选择。
    Ok(serde_json::from_str(&raw).unwrap_or_default())
}

pub(super) fn save_config(app: &tauri::AppHandle, cfg: &AiConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("写入 AI 配置失败：{}", e))?;
    // 只有当前用户可读：密钥是本机敏感信息
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub(super) fn mask_key_hint(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() >= 4 {
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("••••{}", tail)
    } else if chars.is_empty() {
        String::new()
    } else {
        "••••".to_string()
    }
}

pub(super) fn config_view_json(cfg: &AiConfig, config_dir: String) -> serde_json::Value {
    let llm_list: Vec<serde_json::Value> = cfg.llm_profiles.iter().map(serialize_profile_view).collect();
    let emb_list: Vec<serde_json::Value> = cfg
        .embedding_profiles
        .iter()
        .map(serialize_profile_view)
        .collect();
    let rr_list: Vec<serde_json::Value> = cfg
        .rerank_profiles
        .iter()
        .map(serialize_profile_view)
        .collect();
    serde_json::json!({
        "provider": cfg.provider,
        "base_url": cfg.base_url,
        "model": cfg.model,
        "temperature": cfg.temperature,
        "max_tokens": cfg.max_tokens,
        "extra_body": cfg.extra_body,
        "skip_temperature": cfg.skip_temperature,
        "has_key": !cfg.api_key.is_empty(),
        "key_hint": mask_key_hint(&cfg.api_key),
        "search_api_url": cfg.search_api_url,
        "has_search_key": !cfg.search_api_key.is_empty(),
        "search_key_hint": mask_key_hint(&cfg.search_api_key),
        "embedding_enabled": cfg.embedding_enabled,
        "embedding_base_url": cfg.embedding_base_url,
        "embedding_model": cfg.embedding_model,
        "has_embedding_key": !cfg.embedding_api_key.is_empty(),
        "embedding_key_hint": mask_key_hint(&cfg.embedding_api_key),
        "rerank_enabled": cfg.rerank_enabled,
        "rerank_base_url": cfg.rerank_base_url,
        "rerank_model": cfg.rerank_model,
        "has_rerank_key": !cfg.rerank_api_key.is_empty(),
        "rerank_key_hint": mask_key_hint(&cfg.rerank_api_key),
        "profiles": {
            "llm": llm_list,
            "embedding": emb_list,
            "reranker": rr_list,
        },
        "active_profiles": {
            "llm": cfg.active_llm_profile_id,
            "embedding": cfg.active_embedding_profile_id,
            "reranker": cfg.active_rerank_profile_id,
        },
        "config_dir": config_dir,
    })
}

/// 给前端看的配置视图：不含 key 明文，只给「有没有」和末四位。
#[tauri::command]
pub fn ai_config_get(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let cfg = load_config(&app)?;
    let dir = config_path(&app)?.to_string_lossy().to_string();
    Ok(config_view_json(&cfg, dir))
}

/// 保存配置。api_key 传空字符串表示「保持原来的 key 不变」（用户的常见操作是只改模型）。
#[tauri::command]
pub fn ai_config_set(
    app: tauri::AppHandle,
    provider: String,
    base_url: String,
    model: String,
    api_key: Option<String>,
    temperature: Option<f32>,
    max_tokens: Option<u32>,
    extra_body: Option<String>,
    skip_temperature: Option<bool>,
    search_api_key: Option<String>,
    search_api_url: Option<String>,
    embedding_enabled: Option<bool>,
    embedding_base_url: Option<String>,
    embedding_model: Option<String>,
    embedding_api_key: Option<String>,
    rerank_enabled: Option<bool>,
    rerank_base_url: Option<String>,
    rerank_model: Option<String>,
    rerank_api_key: Option<String>,
) -> Result<(), String> {
    let mut cfg = load_config(&app)?;
    cfg.provider = provider;
    cfg.base_url = base_url.trim().trim_end_matches('/').to_string();
    cfg.model = model.trim().to_string();
    if let Some(k) = api_key {
        let k = k.trim().to_string();
        if !k.is_empty() {
            cfg.api_key = k;
        }
    }
    if let Some(t) = temperature {
        cfg.temperature = t.clamp(0.0, 1.5);
    }
    if let Some(m) = max_tokens {
        cfg.max_tokens = m.clamp(256, 32000);
    }
    if let Some(extra) = extra_body {
        let extra = extra.trim();
        if !extra.is_empty() {
            // 提前拦掉非法 JSON，避免到了请求时才失败
            let v: serde_json::Value =
                serde_json::from_str(extra).map_err(|e| format!("额外参数不是合法 JSON：{}", e))?;
            if !v.is_object() {
                return Err("额外参数必须是一个 JSON 对象，例如 {\"reasoning_effort\":\"none\"}".to_string());
            }
            cfg.extra_body = extra.to_string();
        }
    }
    if let Some(skip) = skip_temperature {
        cfg.skip_temperature = skip;
    }
    if let Some(k) = search_api_key {
        let k = k.trim().to_string();
        if !k.is_empty() {
            cfg.search_api_key = k;
        }
    }
    if let Some(u) = search_api_url {
        let u = u.trim();
        cfg.search_api_url = if u.is_empty() {
            default_search_api_url()
        } else {
            u.to_string()
        };
    }
    if let Some(enabled) = embedding_enabled {
        cfg.embedding_enabled = enabled;
    }
    if let Some(u) = embedding_base_url {
        cfg.embedding_base_url = u.trim().trim_end_matches('/').to_string();
    }
    if let Some(m) = embedding_model {
        cfg.embedding_model = m.trim().to_string();
    }
    if let Some(k) = embedding_api_key {
        let k = k.trim().to_string();
        if !k.is_empty() {
            cfg.embedding_api_key = k;
        }
    }
    if let Some(enabled) = rerank_enabled {
        cfg.rerank_enabled = enabled;
    }
    if let Some(u) = rerank_base_url {
        cfg.rerank_base_url = u.trim().trim_end_matches('/').to_string();
    }
    if let Some(m) = rerank_model {
        cfg.rerank_model = m.trim().to_string();
    }
    if let Some(k) = rerank_api_key {
        let k = k.trim().to_string();
        if !k.is_empty() {
            cfg.rerank_api_key = k;
        }
    }
    sync_active_profile_ids(&mut cfg);
    save_config(&app, &cfg)?;
    clear_ai_caches();
    Ok(())
}

#[tauri::command]
pub fn ai_config_clear_key(app: tauri::AppHandle) -> Result<(), String> {
    let mut cfg = load_config(&app)?;
    cfg.api_key.clear();
    save_config(&app, &cfg)?;
    clear_ai_caches();
    Ok(())
}
