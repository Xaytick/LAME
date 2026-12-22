//! Each file is the most recent durable draft for one tab, independent of the source path.
use crate::path_safety::{atomic_write_bytes, io_error_json};
use crate::private_store::{
    app_dir, ensure_dir, io_error, metadata, now_ms, read_limited, regular_len, remove_if_present,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

pub(crate) const MAX_DRAFT_BYTES: usize = 20 * 1024 * 1024;
pub(crate) const MAX_DRAFT_FILES: usize = 100;
// A JSON control character can require six bytes (e.g. \u0000).
const MAX_JSON_BYTES: usize = 6 * MAX_DRAFT_BYTES + 65536;
const MARKER: &str = "session.lock.json";
const MARKER_LIMIT: usize = 4096;
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftSnapshotInput {
    pub draft_id: String,
    pub tab_id: String,
    pub path: Option<String>,
    pub name: String,
    pub doc: String,
    pub saved_doc_hash: String,
    pub base_mtime: u64,
    pub updated_at: u64,
}

// Only the backend sets the disk schema and the UTF-8 document length.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftSnapshot {
    pub schema_version: u32,
    pub bytes: usize,
    #[serde(flatten)]
    pub draft: DraftSnapshotInput,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMarker {
    pub session_id: String,
    pub pid: u32,
    pub started_at: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryInventory {
    pub unclean_exit: bool,
    pub previous_session: Option<SessionMarker>,
    pub drafts: Vec<DraftSnapshot>,
    pub corrupt_files: Vec<String>,
}

fn acquire(dir: &Path) -> Result<MutexGuard<'static, ()>, String> {
    let guard = LOCK.lock().map_err(|e| e.to_string())?;
    ensure_dir(dir)?;
    Ok(guard)
}

pub(crate) fn validate_draft_id(id: &str) -> Result<(), String> {
    if !(1..=64).contains(&id.len())
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(io_error_json(
            "InvalidDraftId",
            "",
            "草稿 ID 仅允许 1 至 64 个 ASCII 字母、数字、连字符或下划线",
        ));
    }
    Ok(())
}

fn files(dir: &Path) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| io_error(dir, e))? {
        let entry = entry.map_err(|e| io_error(dir, e))?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "草稿文件名编码无效")?;
        if name != MARKER && name.ends_with(".json") {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

pub(crate) fn save(dir: &Path, draft: DraftSnapshotInput) -> Result<(), String> {
    validate_draft_id(&draft.draft_id)?;
    let bytes = draft.doc.len();
    if bytes > MAX_DRAFT_BYTES {
        return Err(io_error_json(
            "TooLarge",
            &draft.draft_id,
            "草稿超出 20 MiB",
        ));
    }
    let name = format!("{}.json", draft.draft_id);
    let encoded = serde_json::to_vec(&DraftSnapshot {
        schema_version: 1,
        bytes,
        draft,
    })
    .map_err(|e| e.to_string())?;
    if encoded.len() > MAX_JSON_BYTES {
        return Err(io_error_json("TooLarge", &name, "草稿记录超出限制"));
    }
    let _guard = acquire(dir)?;
    let path = dir.join(&name);
    let names = files(dir)?;
    if regular_len(&path)?.is_some() && !names.contains(&name) {
        // On case-insensitive volumes a different ID can resolve to the same inode.
        return Err(io_error_json("AlreadyExists", &name, "草稿 ID 大小写冲突"));
    }
    if !names.contains(&name) && names.len() >= MAX_DRAFT_FILES {
        return Err(io_error_json(
            "DraftLimit",
            &name,
            "已有 100 份草稿，请先恢复或清理",
        ));
    }
    atomic_write_bytes(&path, &encoded).map_err(|e| io_error(&path, e))
}

pub(crate) fn delete(dir: &Path, id: &str) -> Result<(), String> {
    validate_draft_id(id)?;
    let _guard = acquire(dir)?;
    let name = format!("{id}.json");
    if !files(dir)?.contains(&name) {
        return Ok(());
    }
    remove_if_present(&dir.join(name))
}

// Only malformed records are isolated. Surface permission and device errors to the caller.
fn record<T: serde::de::DeserializeOwned>(
    dir: &Path,
    name: &str,
    limit: usize,
) -> Result<Option<T>, String> {
    let path = dir.join(name);
    let m = fs::symlink_metadata(&path).map_err(|e| io_error(&path, e))?;
    if !m.is_file() || m.len() > limit as u64 {
        return Ok(None);
    }
    let data = read_limited(dir, name, limit)?;
    match serde_json::from_slice(&data) {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.is_io() => Err(e.to_string()),
        Err(_) => Ok(None), // caller reports this filename in corruptFiles
    }
}

fn marker(dir: &Path) -> Result<Option<SessionMarker>, String> {
    Ok(record::<SessionMarker>(dir, MARKER, MARKER_LIMIT)?
        .filter(|m| !m.session_id.trim().is_empty()))
}

pub(crate) fn list(dir: &Path) -> Result<RecoveryInventory, String> {
    let _guard = acquire(dir)?;
    let unclean_exit = metadata(&dir.join(MARKER))?.is_some();
    let previous_session = if unclean_exit { marker(dir)? } else { None };
    let mut corrupt_files = Vec::new();
    if unclean_exit && previous_session.is_none() {
        corrupt_files.push(MARKER.to_string());
    }
    let mut drafts = Vec::new();
    for name in files(dir)? {
        let id = name.strip_suffix(".json").ok_or("草稿文件名无效")?;
        if validate_draft_id(id).is_ok() {
            if let Some(snapshot) = record::<DraftSnapshot>(dir, &name, MAX_JSON_BYTES)? {
                if snapshot.schema_version == 1
                    && snapshot.draft.draft_id == id
                    && snapshot.bytes == snapshot.draft.doc.len()
                    && snapshot.bytes <= MAX_DRAFT_BYTES
                {
                    drafts.push(snapshot);
                    continue;
                }
            }
        }
        corrupt_files.push(name);
    }
    drafts.sort_by_key(|s| std::cmp::Reverse(s.draft.updated_at));
    Ok(RecoveryInventory {
        unclean_exit,
        previous_session,
        drafts,
        corrupt_files,
    })
}

pub(crate) fn clear(dir: &Path) -> Result<(), String> {
    let _guard = acquire(dir)?;
    for name in files(dir)? {
        remove_if_present(&dir.join(name))?;
    }
    Ok(())
}

pub(crate) fn start(dir: &Path, session_id: String) -> Result<bool, String> {
    if session_id.trim().is_empty() {
        return Err("会话 ID 不能为空".into());
    }
    let current = SessionMarker {
        session_id,
        pid: std::process::id(),
        started_at: now_ms()?,
    };
    let data = serde_json::to_vec(&current).map_err(|e| e.to_string())?;
    if data.len() > MARKER_LIMIT {
        return Err("会话标记过长".into());
    }
    let _guard = acquire(dir)?;
    let path = dir.join(MARKER);
    let unclean = regular_len(&path)?.is_some();
    atomic_write_bytes(&path, &data).map_err(|e| io_error(&path, e))?;
    Ok(unclean)
}

pub(crate) fn clean_exit(dir: &Path, session_id: &str) -> Result<(), String> {
    let _guard = acquire(dir)?;
    let path = dir.join(MARKER);
    if regular_len(&path)?.is_none() {
        return Ok(());
    }
    let current = marker(dir)?.ok_or("会话标记已损坏")?;
    if current.session_id != session_id {
        return Err(io_error_json("SessionMismatch", MARKER, "当前会话已更换"));
    }
    remove_if_present(&path)
}

#[tauri::command]
pub fn recovery_save_draft(draft: DraftSnapshotInput, app: tauri::AppHandle) -> Result<(), String> {
    save(&app_dir(&app, "drafts")?, draft)
}

#[tauri::command]
pub fn recovery_delete_draft(draft_id: String, app: tauri::AppHandle) -> Result<(), String> {
    delete(&app_dir(&app, "drafts")?, &draft_id)
}

#[tauri::command]
pub fn recovery_list_drafts(app: tauri::AppHandle) -> Result<RecoveryInventory, String> {
    list(&app_dir(&app, "drafts")?)
}

#[tauri::command]
pub fn recovery_clear_all(app: tauri::AppHandle) -> Result<(), String> {
    clear(&app_dir(&app, "drafts")?)
}

#[tauri::command]
pub fn recovery_mark_session_start(
    session_id: String,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    start(&app_dir(&app, "drafts")?, session_id)
}

#[tauri::command]
pub fn recovery_mark_clean_exit(session_id: String, app: tauri::AppHandle) -> Result<(), String> {
    clean_exit(&app_dir(&app, "drafts")?, &session_id)
}
