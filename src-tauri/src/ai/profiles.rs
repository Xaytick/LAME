use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use super::clear_ai_caches;
use super::config::{
    config_path, config_view_json, load_config, mask_key_hint, save_config, AiConfig, ModelProfile,
};

fn now_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn next_profile_id(kind: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("prof-{}-{}-{}", kind, now_ms_u64(), seq)
}

fn normalize_profile_kind(kind: &str) -> Result<&'static str, String> {
    match kind.trim().to_ascii_lowercase().as_str() {
        "llm" => Ok("llm"),
        "embedding" => Ok("embedding"),
        "reranker" | "rerank" => Ok("reranker"),
        other => Err(format!("不支持的模型配置类别：{}", other)),
    }
}

pub(super) fn serialize_profile_view(p: &ModelProfile) -> serde_json::Value {
    serde_json::json!({
        "id": p.id,
        "name": p.name,
        "base_url": p.base_url,
        "model": p.model,
        "has_key": !p.api_key.is_empty(),
        "key_hint": mask_key_hint(&p.api_key),
        "updated_at": p.updated_at,
    })
}

pub(super) fn sync_active_profile_ids(cfg: &mut AiConfig) {
    if !cfg.active_llm_profile_id.is_empty() {
        let still_matches = cfg.llm_profiles.iter().any(|p| {
            p.id == cfg.active_llm_profile_id && p.base_url == cfg.base_url && p.model == cfg.model
        });
        if !still_matches {
            cfg.active_llm_profile_id.clear();
        }
    }
    if !cfg.active_embedding_profile_id.is_empty() {
        let still_matches = cfg.embedding_profiles.iter().any(|p| {
            p.id == cfg.active_embedding_profile_id
                && p.base_url == cfg.embedding_base_url
                && p.model == cfg.embedding_model
        });
        if !still_matches {
            cfg.active_embedding_profile_id.clear();
        }
    }
    if !cfg.active_rerank_profile_id.is_empty() {
        let still_matches = cfg.rerank_profiles.iter().any(|p| {
            p.id == cfg.active_rerank_profile_id
                && p.base_url == cfg.rerank_base_url
                && p.model == cfg.rerank_model
        });
        if !still_matches {
            cfg.active_rerank_profile_id.clear();
        }
    }
}

pub(super) fn save_profile_in_config(
    cfg: &mut AiConfig,
    kind: &str,
    name: &str,
    base_url: &str,
    model: &str,
    api_key: Option<&str>,
    profile_id: Option<&str>,
) -> Result<ModelProfile, String> {
    let kind = normalize_profile_kind(kind)?;
    let name_clean = name.trim();
    if name_clean.is_empty() {
        return Err("请填写配置备注名称".to_string());
    }
    let model_clean = model.trim();
    if model_clean.is_empty() {
        return Err("请先填写模型名称再保存配置".to_string());
    }

    let raw_url = base_url.trim().trim_end_matches('/');
    let resolved_url = if !raw_url.is_empty() {
        raw_url.to_string()
    } else if kind != "llm" {
        // embedding / reranker 留空地址时绑定当前生效的主 AI 地址，避免日后切换主 LLM 后失效
        cfg.base_url.trim().trim_end_matches('/').to_string()
    } else {
        String::new()
    };
    if resolved_url.is_empty() {
        return Err("请先填写接口地址再保存配置".to_string());
    }

    let explicit_key = api_key.map(|k| k.trim()).filter(|k| !k.is_empty());
    let active_effective_url = match kind {
        "llm" => cfg.base_url.trim().trim_end_matches('/'),
        "embedding" => {
            if !cfg.embedding_base_url.trim().is_empty() {
                cfg.embedding_base_url.trim().trim_end_matches('/')
            } else {
                cfg.base_url.trim().trim_end_matches('/')
            }
        }
        "reranker" => {
            if !cfg.rerank_base_url.trim().is_empty() {
                cfg.rerank_base_url.trim().trim_end_matches('/')
            } else {
                cfg.base_url.trim().trim_end_matches('/')
            }
        }
        _ => "",
    };
    let same_active_url = !active_effective_url.is_empty()
        && active_effective_url.eq_ignore_ascii_case(&resolved_url);
    let fallback_active_key = if same_active_url {
        match kind {
            "llm" => cfg.api_key.clone(),
            "embedding" => {
                if !cfg.embedding_api_key.trim().is_empty() {
                    cfg.embedding_api_key.clone()
                } else {
                    cfg.api_key.clone()
                }
            }
            "reranker" => {
                if !cfg.rerank_api_key.trim().is_empty() {
                    cfg.rerank_api_key.clone()
                } else {
                    cfg.api_key.clone()
                }
            }
            _ => String::new(),
        }
    } else {
        String::new()
    };

    let list = match kind {
        "llm" => &mut cfg.llm_profiles,
        "embedding" => &mut cfg.embedding_profiles,
        "reranker" => &mut cfg.rerank_profiles,
        _ => unreachable!(),
    };

    let target_pos = profile_id
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .and_then(|pid| list.iter().position(|p| p.id == pid))
        .or_else(|| {
            let lower = name_clean.to_lowercase();
            list.iter().position(|p| p.name.trim().to_lowercase() == lower)
        });

    let existing_key = target_pos
        .and_then(|i| list.get(i))
        .filter(|p| p.base_url.trim().trim_end_matches('/').eq_ignore_ascii_case(&resolved_url))
        .map(|p| p.api_key.clone())
        .unwrap_or_default();

    let resolved_key = if let Some(k) = explicit_key {
        k.to_string()
    } else if !existing_key.is_empty() {
        existing_key
    } else {
        fallback_active_key
    };

    let now = now_ms_u64();
    let saved = if let Some(pos) = target_pos {
        let entry = &mut list[pos];
        entry.name = name_clean.to_string();
        entry.base_url = resolved_url.clone();
        entry.model = model_clean.to_string();
        entry.api_key = resolved_key.clone();
        entry.updated_at = now;
        entry.clone()
    } else {
        let entry = ModelProfile {
            id: next_profile_id(kind),
            name: name_clean.to_string(),
            base_url: resolved_url.clone(),
            model: model_clean.to_string(),
            api_key: resolved_key.clone(),
            updated_at: now,
        };
        list.push(entry.clone());
        entry
    };

    match kind {
        "llm" => {
            cfg.base_url = saved.base_url.clone();
            cfg.model = saved.model.clone();
            cfg.api_key = saved.api_key.clone();
            cfg.active_llm_profile_id = saved.id.clone();
        }
        "embedding" => {
            cfg.embedding_enabled = true;
            cfg.embedding_base_url = saved.base_url.clone();
            cfg.embedding_model = saved.model.clone();
            cfg.embedding_api_key = saved.api_key.clone();
            cfg.active_embedding_profile_id = saved.id.clone();
        }
        "reranker" => {
            cfg.rerank_enabled = true;
            cfg.rerank_base_url = saved.base_url.clone();
            cfg.rerank_model = saved.model.clone();
            cfg.rerank_api_key = saved.api_key.clone();
            cfg.active_rerank_profile_id = saved.id.clone();
        }
        _ => unreachable!(),
    }

    Ok(saved)
}

pub(super) fn apply_profile_in_config(
    cfg: &mut AiConfig,
    kind: &str,
    id: &str,
) -> Result<ModelProfile, String> {
    let kind = normalize_profile_kind(kind)?;
    let target_id = id.trim();
    if target_id.is_empty() {
        return Err("请选择要应用的模型配置".to_string());
    }
    let found = match kind {
        "llm" => cfg.llm_profiles.iter().find(|p| p.id == target_id).cloned(),
        "embedding" => cfg.embedding_profiles.iter().find(|p| p.id == target_id).cloned(),
        "reranker" => cfg.rerank_profiles.iter().find(|p| p.id == target_id).cloned(),
        _ => unreachable!(),
    }
    .ok_or_else(|| "未找到对应的已保存模型配置".to_string())?;

    match kind {
        "llm" => {
            cfg.base_url = found.base_url.clone();
            cfg.model = found.model.clone();
            cfg.api_key = found.api_key.clone();
            cfg.active_llm_profile_id = found.id.clone();
        }
        "embedding" => {
            cfg.embedding_enabled = true;
            cfg.embedding_base_url = found.base_url.clone();
            cfg.embedding_model = found.model.clone();
            cfg.embedding_api_key = found.api_key.clone();
            cfg.active_embedding_profile_id = found.id.clone();
        }
        "reranker" => {
            cfg.rerank_enabled = true;
            cfg.rerank_base_url = found.base_url.clone();
            cfg.rerank_model = found.model.clone();
            cfg.rerank_api_key = found.api_key.clone();
            cfg.active_rerank_profile_id = found.id.clone();
        }
        _ => unreachable!(),
    }

    Ok(found)
}

pub(super) fn delete_profile_in_config(
    cfg: &mut AiConfig,
    kind: &str,
    id: &str,
) -> Result<(), String> {
    let kind = normalize_profile_kind(kind)?;
    let target_id = id.trim();
    if target_id.is_empty() {
        return Err("未指定要删除的配置".to_string());
    }
    let removed = match kind {
        "llm" => {
            let before = cfg.llm_profiles.len();
            cfg.llm_profiles.retain(|p| p.id != target_id);
            if cfg.active_llm_profile_id == target_id {
                cfg.active_llm_profile_id.clear();
            }
            cfg.llm_profiles.len() < before
        }
        "embedding" => {
            let before = cfg.embedding_profiles.len();
            cfg.embedding_profiles.retain(|p| p.id != target_id);
            if cfg.active_embedding_profile_id == target_id {
                cfg.active_embedding_profile_id.clear();
            }
            cfg.embedding_profiles.len() < before
        }
        "reranker" => {
            let before = cfg.rerank_profiles.len();
            cfg.rerank_profiles.retain(|p| p.id != target_id);
            if cfg.active_rerank_profile_id == target_id {
                cfg.active_rerank_profile_id.clear();
            }
            cfg.rerank_profiles.len() < before
        }
        _ => unreachable!(),
    };
    if !removed {
        return Err("未找到要删除的模型配置".to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn ai_profile_save(
    app: tauri::AppHandle,
    kind: String,
    name: String,
    base_url: String,
    model: String,
    api_key: Option<String>,
    profile_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let mut cfg = load_config(&app)?;
    let saved = save_profile_in_config(
        &mut cfg,
        &kind,
        &name,
        &base_url,
        &model,
        api_key.as_deref(),
        profile_id.as_deref(),
    )?;
    save_config(&app, &cfg)?;
    clear_ai_caches();
    let dir = config_path(&app)?.to_string_lossy().to_string();
    Ok(serde_json::json!({
        "profile": serialize_profile_view(&saved),
        "config": config_view_json(&cfg, dir),
    }))
}

#[tauri::command]
pub fn ai_profile_apply(
    app: tauri::AppHandle,
    kind: String,
    id: String,
) -> Result<serde_json::Value, String> {
    let mut cfg = load_config(&app)?;
    let applied = apply_profile_in_config(&mut cfg, &kind, &id)?;
    save_config(&app, &cfg)?;
    clear_ai_caches();
    let dir = config_path(&app)?.to_string_lossy().to_string();
    Ok(serde_json::json!({
        "profile": serialize_profile_view(&applied),
        "config": config_view_json(&cfg, dir),
    }))
}

#[tauri::command]
pub fn ai_profile_delete(
    app: tauri::AppHandle,
    kind: String,
    id: String,
) -> Result<serde_json::Value, String> {
    let mut cfg = load_config(&app)?;
    delete_profile_in_config(&mut cfg, &kind, &id)?;
    save_config(&app, &cfg)?;
    clear_ai_caches();
    let dir = config_path(&app)?.to_string_lossy().to_string();
    Ok(serde_json::json!({
        "config": config_view_json(&cfg, dir),
    }))
}
