use md5::{Digest, Md5};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

use super::chunking::{legacy_chunk_identity, push_unique_capped};
use super::types::{
    BaseMeta, BaseSnapshot, FeedbackStore, KnowledgeBaseSummary, KnowledgeManifest,
    KnowledgeState, ScopeInput, SourceScope,
};
use super::{KNOWLEDGE_DIR, TEXT_EXTENSIONS};

pub(super) fn format_utc_date(mtime_ms: u64) -> String {
    if mtime_ms == 0 {
        return String::new();
    }
    let z = (mtime_ms / 86_400_000) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}", y, m, d)
}

pub(super) fn extract_path_tags(display_name: &str) -> Vec<String> {
    const IGNORED: &[&str] = &["docs", "doc", "src", "md", "files", "assets"];
    let normalized = display_name.replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() <= 1 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for seg in &segments[..segments.len() - 1] {
        let clean = seg.trim();
        if clean.chars().count() < 2 {
            continue;
        }
        let lower = clean.to_lowercase();
        if IGNORED.contains(&lower.as_str()) {
            continue;
        }
        push_unique_capped(&mut out, clean.to_string(), 6);
    }
    out
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(super) fn short_hash(input: &str) -> String {
    let mut h = Md5::new();
    h.update(input.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

pub(super) fn bytes_hash(bytes: &[u8]) -> String {
    let mut h = Md5::new();
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

pub(super) fn knowledge_err(code: &str, kind: &str, path: &str, message: &str, retryable: bool) -> String {
    serde_json::json!({
        "domain": "knowledge",
        "code": code,
        "kind": kind,
        "path": path,
        "message": message,
        "retryable": retryable,
    })
    .to_string()
}

pub(super) fn emit_progress(
    app: &tauri::AppHandle,
    operation_id: &str,
    base_id: &str,
    kind: &str,
    done: usize,
    total: usize,
    message_code: Option<&str>,
) {
    let _ = app.emit(
        "knowledge-progress",
        serde_json::json!({
            "operationId": operation_id,
            "baseId": base_id,
            "type": kind,
            "done": done,
            "total": total,
            "messageCode": message_code,
        }),
    );
}

pub(super) fn register_cancel(state: &KnowledgeState, op_id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = state.cancels.lock() {
        map.insert(op_id.to_string(), flag.clone());
    }
    flag
}

pub(super) fn cleanup_cancel(state: &KnowledgeState, op_id: &str) {
    if let Ok(mut map) = state.cancels.lock() {
        map.remove(op_id);
    }
}

pub(super) fn root_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| knowledge_err("STORAGE_UNAVAILABLE", "Io", "", &e.to_string(), false))?;
    Ok(base.join(KNOWLEDGE_DIR))
}

pub(super) fn manifest_path(root: &Path) -> PathBuf {
    root.join("manifest.json")
}

pub(super) fn feedback_path(root: &Path) -> PathBuf {
    root.join("feedback.json")
}

pub(super) fn load_feedback(root: &Path) -> Result<FeedbackStore, String> {
    let p = feedback_path(root);
    if !p.exists() {
        return Ok(FeedbackStore::default());
    }
    let raw = fs::read_to_string(&p)
        .map_err(|e| knowledge_err("FEEDBACK_CORRUPT", "Io", "", &e.to_string(), false))?;
    serde_json::from_str(&raw)
        .map_err(|e| knowledge_err("FEEDBACK_CORRUPT", "Io", "", &e.to_string(), false))
}

pub(super) fn save_feedback(root: &Path, store: &FeedbackStore) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(store)
        .map_err(|e| knowledge_err("SERIALIZE_FAILED", "Io", "", &e.to_string(), false))?;
    write_atomic(&feedback_path(root), &bytes)
}

pub(super) fn feedback_delta(store: &FeedbackStore, note_id: &str) -> f64 {
    match store.entries.get(note_id) {
        Some(entry) if entry.useful && !entry.irrelevant => 1.0,
        Some(entry) if entry.irrelevant && !entry.useful => -1.2,
        _ => 0.0,
    }
}

pub(super) fn base_dir(root: &Path, base_id: &str) -> PathBuf {
    root.join("bases").join(base_id)
}

pub(super) fn snapshot_path(root: &Path, base_id: &str, generation: u64) -> PathBuf {
    base_dir(root, base_id).join(format!("gen-{}.json", generation))
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

pub(super) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| knowledge_err("WRITE_FAILED", "Io", "", &e.to_string(), true))?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp-{}-{}", now_ms(), seq));
    fs::write(&tmp, bytes)
        .map_err(|e| knowledge_err("WRITE_FAILED", "Io", "", &e.to_string(), true))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        knowledge_err("WRITE_FAILED", "Io", "", &e.to_string(), true)
    })
}

pub(super) fn load_manifest(root: &Path) -> Result<KnowledgeManifest, String> {
    let p = manifest_path(root);
    if !p.exists() {
        return Ok(KnowledgeManifest::default());
    }
    let raw = fs::read_to_string(&p)
        .map_err(|e| knowledge_err("MANIFEST_CORRUPT", "Io", "", &e.to_string(), false))?;
    serde_json::from_str(&raw)
        .map_err(|e| knowledge_err("MANIFEST_CORRUPT", "Io", "", &e.to_string(), false))
}

pub(super) fn save_manifest(root: &Path, m: &KnowledgeManifest) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(m)
        .map_err(|e| knowledge_err("SERIALIZE_FAILED", "Io", "", &e.to_string(), false))?;
    write_atomic(&manifest_path(root), &bytes)
}

pub(super) fn load_snapshot(root: &Path, base_id: &str, generation: u64) -> Result<BaseSnapshot, String> {
    if generation == 0 {
        return Ok(BaseSnapshot {
            generation: 0,
            schema_version: 0,
            sources: Vec::new(),
            chunks: Vec::new(),
        });
    }
    let p = snapshot_path(root, base_id, generation);
    let raw = fs::read_to_string(&p)
        .map_err(|e| knowledge_err("INDEX_CORRUPT", "Io", "", &e.to_string(), false))?;
    let mut snap: BaseSnapshot = serde_json::from_str(&raw)
        .map_err(|e| knowledge_err("INDEX_CORRUPT", "Io", "", &e.to_string(), false))?;
    for ck in &mut snap.chunks {
        if ck.note_id.is_empty() || ck.anchor_hash.is_empty() {
            let (note_id, title, hash) = legacy_chunk_identity(ck);
            if ck.note_id.is_empty() {
                ck.note_id = note_id;
            }
            if ck.anchor_title.is_empty() {
                ck.anchor_title = title;
            }
            if ck.anchor_hash.is_empty() {
                ck.anchor_hash = hash;
            }
        }
    }
    Ok(snap)
}

pub(super) fn save_snapshot(root: &Path, base_id: &str, snap: &BaseSnapshot) -> Result<(), String> {
    let bytes = serde_json::to_vec(snap)
        .map_err(|e| knowledge_err("SERIALIZE_FAILED", "Io", "", &e.to_string(), false))?;
    write_atomic(&snapshot_path(root, base_id, snap.generation), &bytes)
}
pub(super) fn cleanup_old_gen_snapshots(root: &Path, base_id: &str, keep_gen: u64) {
    let dir = base_dir(root, base_id);
    if let Ok(entries) = fs::read_dir(&dir) {
        let keep_name = format!("gen-{}.json", keep_gen);
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("gen-") && name.ends_with(".json") && name != keep_name {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}
pub(super) fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
// ---------------------------------------------------------------- 路径与权限校验

pub(super) fn is_supported_text_file(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    TEXT_EXTENSIONS.contains(&ext.as_str())
}

pub(super) fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(true)
}

pub(super) fn path_within_scope(canonical_file: &Path, scope: &SourceScope) -> bool {
    let root = Path::new(&scope.canonical_root);
    if scope.kind == "file" {
        canonical_file == root
    } else {
        canonical_file == root || canonical_file.starts_with(root)
    }
}

pub(super) fn path_authorized(canonical_file: &Path, scopes: &[SourceScope]) -> bool {
    scopes.iter().any(|s| path_within_scope(canonical_file, s))
}

pub(super) fn build_scope(input: &ScopeInput) -> Result<SourceScope, String> {
    let raw = input.path.trim();
    if raw.is_empty() {
        return Err(knowledge_err(
            "INVALID_SOURCE",
            "NotFound",
            "",
            "来源路径不能为空",
            false,
        ));
    }
    let p = Path::new(raw);
    if is_symlink(p) {
        return Err(knowledge_err(
            "SYMLINK_REJECTED",
            "PermissionDenied",
            raw,
            "安全起见不支持将符号链接直接作为知识来源",
            false,
        ));
    }
    let canonical = fs::canonicalize(p).map_err(|e| {
        let kind = if e.kind() == std::io::ErrorKind::NotFound {
            "NotFound"
        } else if e.kind() == std::io::ErrorKind::PermissionDenied {
            "PermissionDenied"
        } else {
            "Io"
        };
        knowledge_err("SOURCE_UNAVAILABLE", kind, raw, &e.to_string(), false)
    })?;
    let detected_kind = if canonical.is_dir() {
        match input.kind.as_deref() {
            Some("workspace") => "workspace".to_string(),
            _ => "dir".to_string(),
        }
    } else if canonical.is_file() {
        "file".to_string()
    } else {
        return Err(knowledge_err(
            "INVALID_SOURCE",
            "Io",
            raw,
            "来源必须是普通文件或目录",
            false,
        ));
    };
    let canonical_str = canonical.to_string_lossy().to_string();
    Ok(SourceScope {
        id: format!("sc-{}", &short_hash(&format!("{}:{}", detected_kind, canonical_str))[..12]),
        kind: detected_kind,
        root_path: raw.to_string(),
        canonical_root: canonical_str,
        granted_at: now_ms(),
    })
}
pub(super) fn summary_from(meta: &BaseMeta, snap: Option<&BaseSnapshot>) -> KnowledgeBaseSummary {
    KnowledgeBaseSummary {
        id: meta.id.clone(),
        name: meta.name.clone(),
        status: meta.status.clone(),
        usage_status: meta.usage_status.clone(),
        profile: meta.profile.clone(),
        global_pinned: meta.global_pinned,
        generation: meta.generation,
        last_sync_at: meta.last_sync_at,
        source_count: snap.map(|s| s.sources.len()).unwrap_or(0),
        chunk_count: snap.map(|s| s.chunks.len()).unwrap_or(0),
        scopes: meta.scopes.clone(),
        last_error: meta.last_error.clone(),
    }
}
