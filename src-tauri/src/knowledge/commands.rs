#[cfg(test)]
use std::collections::HashMap;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;
use std::time::Instant;

use super::query::{
    early_retrieval_result, finalize_recall_bundle_with_guards, inventory_impl, recall_candidates,
    resolve_impl, RecallOutcome,
};
use super::storage::{
    base_dir, build_scope, cleanup_cancel, cleanup_old_gen_snapshots, emit_progress,
    feedback_path, knowledge_err, load_feedback, load_manifest, load_snapshot, mtime_ms, now_ms,
    register_cancel, root_dir, save_feedback, save_manifest, save_snapshot, short_hash,
    summary_from,
};
use super::sync::run_sync_core;
#[cfg(test)]
use super::types::{CachedBaseIndex, QueryResultCache};
use super::types::{
    default_usage_status, invalidate_query_cache, normalize_profile, BaseMeta,
    KnowledgeBaseSummary, KnowledgeInventory, KnowledgeManifest, KnowledgeQueryInput,
    KnowledgeState, QueryCacheKey, ResolveResult, RetrievalResult, ScopeInput, SourceScope,
    SyncReport,
};
use super::vectors::{
    cleanup_old_vector_indexes, load_cached_vector_index, load_vector_index,
    reconcile_vector_reuse_with_hashes, save_vector_index, vector_bin_path, VectorIndex,
};

// ---------------------------------------------------------------- Tauri Commands

#[tauri::command]
pub fn knowledge_list(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
) -> Result<Vec<KnowledgeBaseSummary>, String> {
    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    let manifest = load_manifest(&root)?;
    let mut out = Vec::with_capacity(manifest.bases.len());
    for meta in &manifest.bases {
        let snap = if meta.generation > 0 {
            load_snapshot(&root, &meta.id, meta.generation).ok()
        } else {
            None
        };
        out.push(summary_from(meta, snap.as_ref()));
    }
    Ok(out)
}

#[tauri::command]
pub fn knowledge_create(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    name: String,
    sources: Option<Vec<ScopeInput>>,
    usage_status: Option<String>,
    profile: Option<String>,
    global_pinned: Option<bool>,
) -> Result<KnowledgeBaseSummary, String> {
    let clean = name.trim().to_string();
    if clean.is_empty() {
        return Err(knowledge_err("INVALID_NAME", "Io", "", "知识库名称不能为空", false));
    }
    let mut scopes = Vec::new();
    for s in sources.unwrap_or_default() {
        let sc = build_scope(&s)?;
        if !scopes.iter().any(|x: &SourceScope| x.canonical_root == sc.canonical_root && x.kind == sc.kind) {
            scopes.push(sc);
        }
    }

    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    let mut manifest = load_manifest(&root)?;
    let id = format!("kb-{}", &short_hash(&format!("{}:{}", clean, now_ms()))[..12]);
    let meta = BaseMeta {
        id,
        name: clean,
        status: "draft".into(),
        usage_status: usage_status.filter(|s| ["enabled", "disabled", "archived"].contains(&s.as_str())).unwrap_or_else(default_usage_status),
        profile: normalize_profile(profile.as_deref()),
        global_pinned: global_pinned.unwrap_or(false),
        generation: 0,
        last_sync_at: None,
        scopes,
        last_error: None,
    };
    manifest.bases.push(meta.clone());
    save_manifest(&root, &manifest)?;
    Ok(summary_from(&meta, None))
}

#[tauri::command]
pub fn knowledge_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    base_id: String,
    name: String,
    usage_status: Option<String>,
    profile: Option<String>,
    global_pinned: Option<bool>,
) -> Result<KnowledgeBaseSummary, String> {
    let clean = name.trim().to_string();
    if clean.is_empty() {
        return Err(knowledge_err("INVALID_NAME", "Io", "", "知识库名称不能为空", false));
    }
    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    let mut manifest = load_manifest(&root)?;
    let meta = manifest
        .bases
        .iter_mut()
        .find(|b| b.id == base_id)
        .ok_or_else(|| knowledge_err("BASE_NOT_FOUND", "NotFound", "", "知识库不存在", false))?;
    meta.name = clean;
    if let Some(status) = usage_status.filter(|s| ["enabled", "disabled", "archived"].contains(&s.as_str())) {
        meta.usage_status = status;
    }
    let mut profile_changed = false;
    if let Some(p) = profile {
        let norm = normalize_profile(Some(&p));
        if meta.profile != norm {
            meta.profile = norm;
            profile_changed = true;
        }
    }
    if let Some(gp) = global_pinned {
        meta.global_pinned = gp;
    }
    let updated = meta.clone();
    save_manifest(&root, &manifest)?;
    if profile_changed {
        if let Ok(mut cache) = state.index_cache.lock() {
            cache.remove(&base_id);
        }
    }
    invalidate_query_cache(&state);
    let snap = load_snapshot(&root, &updated.id, updated.generation).ok();
    Ok(summary_from(&updated, snap.as_ref()))
}

#[tauri::command]
pub fn knowledge_delete(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    base_id: String,
) -> Result<(), String> {
    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    let mut manifest = load_manifest(&root)?;
    let before = manifest.bases.len();
    manifest.bases.retain(|b| b.id != base_id);
    if manifest.bases.len() == before {
        return Err(knowledge_err("BASE_NOT_FOUND", "NotFound", "", "知识库不存在", false));
    }
    save_manifest(&root, &manifest)?;
    if let Ok(mut cache) = state.index_cache.lock() {
        cache.remove(&base_id);
    }
    if let Ok(mut vcache) = state.vector_cache.lock() {
        vcache.remove(&base_id);
    }
    invalidate_query_cache(&state);
    let dir = base_dir(&root, &base_id);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    Ok(())
}

#[tauri::command]
pub fn knowledge_clear_all(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
) -> Result<(), String> {
    if let Ok(map) = state.cancels.lock() {
        for flag in map.values() {
            flag.store(true, Ordering::Relaxed);
        }
    }
    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    if root.exists() {
        fs::remove_dir_all(&root)
            .map_err(|e| knowledge_err("CLEAR_FAILED", "Io", "", &e.to_string(), false))?;
    }
    if let Ok(mut cache) = state.index_cache.lock() {
        cache.clear();
    }
    if let Ok(mut vcache) = state.vector_cache.lock() {
        vcache.clear();
    }
    invalidate_query_cache(&state);
    Ok(())
}

#[tauri::command]
pub fn knowledge_add_sources(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    base_id: String,
    sources: Vec<ScopeInput>,
) -> Result<KnowledgeBaseSummary, String> {
    let mut built = Vec::new();
    for s in &sources {
        built.push(build_scope(s)?);
    }
    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    let mut manifest = load_manifest(&root)?;
    let meta = manifest
        .bases
        .iter_mut()
        .find(|b| b.id == base_id)
        .ok_or_else(|| knowledge_err("BASE_NOT_FOUND", "NotFound", "", "知识库不存在", false))?;
    for sc in built {
        if !meta.scopes.iter().any(|x| x.canonical_root == sc.canonical_root && x.kind == sc.kind) {
            meta.scopes.push(sc);
        }
    }
    let cloned = meta.clone();
    save_manifest(&root, &manifest)?;
    invalidate_query_cache(&state);
    let snap = load_snapshot(&root, &cloned.id, cloned.generation).ok();
    Ok(summary_from(&cloned, snap.as_ref()))
}

// Compare components instead of slicing strings by folded byte lengths.
// The old path normally no longer exists when the move notification arrives.
fn scope_path(raw: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let path = raw.replace('/', "\\");
        if let Some(rest) = path
            .strip_prefix(r"\\?\")
            .or_else(|| path.strip_prefix(r"\\.\"))
        {
            if rest
                .get(..4)
                .is_some_and(|head| head.eq_ignore_ascii_case("UNC\\"))
            {
                return PathBuf::from(format!(r"\\{}", &rest[4..]));
            }
            return PathBuf::from(rest);
        }
        PathBuf::from(path)
    }
    #[cfg(not(windows))]
    PathBuf::from(raw)
}

fn scope_suffix(raw: &str, prefix: &Path) -> Option<PathBuf> {
    let path = scope_path(raw);
    let mut parts = path.components();
    for expected in prefix.components() {
        let actual = parts.next()?;
        if actual == expected {
            continue;
        }
        if !cfg!(any(windows, target_os = "macos"))
            || actual.as_os_str().to_str()?.to_lowercase()
                != expected.as_os_str().to_str()?.to_lowercase()
        {
            return None;
        }
    }
    Some(parts.as_path().to_path_buf())
}

fn relocated_scope(
    scope: &SourceScope,
    dest: &Path,
    suffix: &Path,
) -> Result<Option<SourceScope>, String> {
    let next = if suffix.as_os_str().is_empty() {
        dest.to_path_buf()
    } else {
        dest.join(suffix)
    };
    // Check every newly traversed component, including a moved directory
    // whose only explicit sources are descendants.
    for path in next.ancestors().take_while(|path| path.starts_with(dest)) {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(knowledge_err(
                    "SYMLINK_REJECTED",
                    "PermissionDenied",
                    &path.to_string_lossy(),
                    "迁移路径包含符号链接",
                    false,
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                eprintln!("知识库来源 {} 暂不可用，保留原授权路径: {error}", scope.id);
                return Ok(None);
            }
            Err(error) => {
                return Err(knowledge_err(
                    "SOURCE_UNAVAILABLE",
                    "Io",
                    &path.to_string_lossy(),
                    &error.to_string(),
                    true,
                ))
            }
        }
    }
    let rebuilt = build_scope(&ScopeInput {
        kind: Some(scope.kind.clone()),
        path: next.to_string_lossy().into_owned(),
    })?;
    if rebuilt.kind != scope.kind {
        return Err(knowledge_err(
            "INVALID_SOURCE",
            "Io",
            &rebuilt.root_path,
            "迁移前后来源类型不同",
            false,
        ));
    }
    Ok(Some(rebuilt))
}

pub(super) fn relocate_scopes_in_dir(
    root: &Path,
    from_path: &str,
    to_path: &str,
) -> Result<Vec<String>, String> {
    let from = scope_path(from_path);
    let to = scope_path(to_path);
    for path in [&from, &to] {
        if !path.is_absolute()
            || path
                .components()
                .any(|part| part == std::path::Component::ParentDir)
        {
            return Err(knowledge_err(
                "INVALID_SOURCE",
                "Io",
                &path.to_string_lossy(),
                "来源迁移需要无上级跳转的绝对路径",
                false,
            ));
        }
    }
    let mut manifest = load_manifest(root)?;
    let mut changed = Vec::new();
    for base in &mut manifest.bases {
        let mut touched = false;
        for scope in &mut base.scopes {
            let Some(suffix) = scope_suffix(&scope.root_path, &from)
                .or_else(|| scope_suffix(&scope.canonical_root, &from))
            else {
                continue;
            };
            if suffix
                .components()
                .any(|part| part == std::path::Component::ParentDir)
            {
                return Err(knowledge_err(
                    "INVALID_SOURCE",
                    "Io",
                    &scope.root_path,
                    "来源路径包含上级跳转",
                    false,
                ));
            }
            let Some(next) = relocated_scope(scope, &to, &suffix)? else {
                continue;
            };
            if scope.root_path != next.root_path || scope.canonical_root != next.canonical_root {
                *scope = next;
                touched = true;
            }
        }
        if touched {
            let mut seen = HashSet::new();
            base.scopes.retain(|scope| {
                let key = if cfg!(any(windows, target_os = "macos")) {
                    scope.canonical_root.to_lowercase()
                } else {
                    scope.canonical_root.clone()
                };
                seen.insert((scope.kind.clone(), key))
            });
            changed.push(base.id.clone());
        }
    }
    if !changed.is_empty() {
        save_manifest(root, &manifest)?;
    }
    Ok(changed)
}

#[tauri::command]
pub fn knowledge_relocate_scopes(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    from_path: String,
    to_path: String,
) -> Result<Vec<String>, String> {
    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let changed = relocate_scopes_in_dir(&root_dir(&app)?, &from_path, &to_path)?;
    if !changed.is_empty() {
        let mut cache = state.index_cache.lock().map_err(|e| e.to_string())?;
        for id in &changed {
            cache.remove(id);
        }
        drop(cache);
        invalidate_query_cache(&state);
    }
    Ok(changed)
}

#[tauri::command]
pub fn knowledge_remove_source(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    base_id: String,
    scope_id: String,
) -> Result<KnowledgeBaseSummary, String> {
    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    let mut manifest = load_manifest(&root)?;
    let meta = manifest
        .bases
        .iter_mut()
        .find(|b| b.id == base_id)
        .ok_or_else(|| knowledge_err("BASE_NOT_FOUND", "NotFound", "", "知识库不存在", false))?;
    meta.scopes.retain(|s| s.id != scope_id);

    // 同步清理已发布快照中仅属于该 scope 的条目，防止移除后还能查到或回链
    if meta.generation > 0 {
        if let Ok(mut snap) = load_snapshot(&root, &meta.id, meta.generation) {
            let mut removed_src_ids: HashSet<String> = HashSet::new();
            for src in &mut snap.sources {
                src.scope_ids.retain(|id| id != &scope_id);
                if src.scope_ids.is_empty() {
                    removed_src_ids.insert(src.id.clone());
                }
            }
            if !removed_src_ids.is_empty() {
                snap.sources.retain(|s| !removed_src_ids.contains(&s.id));
                snap.chunks.retain(|c| !removed_src_ids.contains(&c.source_id));
                let next_gen = meta.generation + 1;
                snap.generation = next_gen;
                save_snapshot(&root, &meta.id, &snap)?;
                cleanup_old_gen_snapshots(&root, &meta.id, next_gen);
                cleanup_old_vector_indexes(&root, &meta.id, next_gen);
                if let Ok(mut cache) = state.index_cache.lock() {
                    cache.remove(&meta.id);
                }
                if let Ok(mut vcache) = state.vector_cache.lock() {
                    vcache.remove(&meta.id);
                }
                meta.generation = next_gen;
            }
        }
    }
    let cloned = meta.clone();
    save_manifest(&root, &manifest)?;
    invalidate_query_cache(&state);
    let snap = load_snapshot(&root, &cloned.id, cloned.generation).ok();
    Ok(summary_from(&cloned, snap.as_ref()))
}

#[tauri::command]
pub async fn knowledge_sync(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    base_id: String,
    operation_id: Option<String>,
) -> Result<SyncReport, String> {
    let sync_started = Instant::now();
    let op_id = operation_id.unwrap_or_else(|| format!("op-{}", now_ms()));
    let root = root_dir(&app)?;
    {
        let mut active = state.active_syncs.lock().map_err(|e| e.to_string())?;
        if !active.insert(base_id.clone()) {
            return Err(knowledge_err(
                "SYNC_IN_PROGRESS",
                "Locked",
                "",
                "该知识库正在同步中，请稍候或先取消当前同步",
                true,
            ));
        }
    }
    let cancel = register_cancel(&state, &op_id);
    let app_clone = app.clone();
    let root_clone = root.clone();
    let bid_clone = base_id.clone();
    let op_clone = op_id.clone();
    let cancel_clone = cancel.clone();
    let lock_clone = Arc::clone(&state.manifest_lock);

    // 同步快照阶段暂不发送 "done"，待可选向量增量更新完成后统一发送，防止进度条提前关闭。
    let res = tauri::async_runtime::spawn_blocking(move || {
        run_sync_core(
            &root_clone,
            &bid_clone,
            &op_clone,
            &cancel_clone,
            Some(&app_clone),
            Some(lock_clone.as_ref()),
            false,
        )
    })
    .await;

    let mut report_res = res.map_err(|e| knowledge_err("SYNC_FAILED", "Io", "", &e.to_string(), true))?;

    // 可选语义向量增量更新：按 chunk_id 与 chunk_content_hash 复用未改动片段向量，
    // 缺失片段按 64 条波次调用并发 Embedding API，支持取消与进度上报；失败时静默保留 BM25+。
    if let Ok(ref mut report) = report_res {
        if report.status != "cancelled" && report.status != "failed" && report.generation > 0 {
            let emb_cfg = crate::ai::load_config_for_knowledge(&app)
                .filter(|c| crate::ai::embedding_configured(c));
            if let Some(cfg) = emb_cfg {
                if !cancel.load(Ordering::Relaxed) {
                    if let Ok(snap) = load_snapshot(&root, &base_id, report.generation) {
                        let prev_gen = report.generation.checked_sub(1);
                        let prev_vec = load_vector_index(&root, &base_id, report.generation)
                            .or_else(|| prev_gen.and_then(|g| load_vector_index(&root, &base_id, g)))
                            .filter(|v| v.model == cfg.embedding_model);
                        // 仅当旧向量索引不含 content_hashes（旧版 JSON 迁移）时加载旧快照反查内容哈希
                        let prev_snap = prev_vec
                            .as_ref()
                            .filter(|v| v.hash_to_slot.is_empty() && v.generation > 0 && v.generation != report.generation)
                            .and_then(|v| load_snapshot(&root, &base_id, v.generation).ok());

                        let plan = reconcile_vector_reuse_with_hashes(&snap, prev_vec.as_ref(), prev_snap.as_ref());
                        let reused_count = plan.reused_entries.len();
                        let had_missing = !plan.missing_ids.is_empty();
                        let mut all_entries = plan.reused_entries;
                        let mut embedded_count = 0usize;
                        let mut ok_to_save = !had_missing && prev_vec.is_some();

                        if !plan.missing_unique_texts.is_empty() && !cancel.load(Ordering::Relaxed) {
                            let total_missing = plan.missing_unique_texts.len();
                            emit_progress(&app, &op_id, &base_id, "embedding", 0, total_missing, None);
                            // 直接调用并发批量 Embedding（4 路并发 16 条批次 + 实时进度回调，不污染单条查询缓存）
                            if let Ok(unique_vecs) = crate::ai::embed_texts_with_progress(
                                &cfg,
                                &plan.missing_unique_texts,
                                Some(&cancel),
                                |done, total| {
                                    emit_progress(&app, &op_id, &base_id, "embedding", done, total, None);
                                },
                            )
                            .await
                            {
                                if unique_vecs.len() == total_missing {
                                    for ((cid, chash), &tidx) in plan
                                        .missing_ids
                                        .into_iter()
                                        .zip(plan.missing_hashes.into_iter())
                                        .zip(plan.missing_text_idx.iter())
                                    {
                                        all_entries.push((cid, chash, unique_vecs[tidx].clone()));
                                    }
                                    embedded_count = total_missing;
                                    ok_to_save = true;
                                }
                            }
                        }

                        let already_current_bin = !had_missing
                            && prev_vec
                                .as_ref()
                                .map(|v| v.generation == report.generation)
                                .unwrap_or(false)
                            && vector_bin_path(&root, &base_id, report.generation).exists();

                        if already_current_bin {
                            report.reused_vectors = reused_count;
                            report.embedded_vectors = 0;
                        } else if ok_to_save && !all_entries.is_empty() {
                            let dim = all_entries.iter().find_map(|(_, _, v)| (!v.is_empty()).then_some(v.len())).unwrap_or(0);
                            let idx = VectorIndex::from_entries(
                                report.generation,
                                cfg.embedding_model.clone(),
                                dim,
                                all_entries,
                            );
                            if !idx.is_empty() && save_vector_index(&root, &base_id, &idx).is_ok() {
                                if let Ok(mut vcache) = state.vector_cache.lock() {
                                    vcache.insert(base_id.clone(), Arc::new(idx));
                                }
                                cleanup_old_vector_indexes(&root, &base_id, report.generation);
                                report.reused_vectors = reused_count;
                                report.embedded_vectors = embedded_count;
                            }
                        }
                    }
                }
            } else {
                cleanup_old_vector_indexes(&root, &base_id, report.generation);
            }
            invalidate_query_cache(&state);
        }
        report.elapsed_ms = sync_started.elapsed().as_millis() as u64;
        if report.status != "cancelled" {
            emit_progress(&app, &op_id, &base_id, "done", report.source_count, report.source_count, None);
        }
    }

    if let Ok(mut active) = state.active_syncs.lock() {
        active.remove(&base_id);
    }
    cleanup_cancel(&state, &op_id);
    report_res
}

fn scopes_fingerprint(scopes: &[SourceScope]) -> String {
    let mut parts: Vec<String> = scopes
        .iter()
        .map(|s| format!("{}:{}", s.kind, s.canonical_root))
        .collect();
    parts.sort();
    short_hash(&parts.join("|"))
}

fn feedback_file_sig(root: &Path, in_mem_ver: u64) -> (u64, u64, u64) {
    let p = feedback_path(root);
    match fs::metadata(&p) {
        Ok(m) => (in_mem_ver, mtime_ms(&m), m.len()),
        Err(_) => (in_mem_ver, 0, 0),
    }
}

fn ai_cache_sig(ai_cfg: Option<&crate::ai::AiConfig>) -> (bool, String, String, bool, String, String) {
    let Some(cfg) = ai_cfg else {
        return (false, String::new(), String::new(), false, String::new(), String::new());
    };
    let emb_en = crate::ai::embedding_configured(cfg);
    let emb_url = if cfg.embedding_base_url.trim().is_empty() {
        cfg.base_url.trim().to_string()
    } else {
        cfg.embedding_base_url.trim().to_string()
    };
    let rr_en = crate::ai::rerank_configured(cfg);
    let rr_url = if cfg.rerank_base_url.trim().is_empty() {
        cfg.base_url.trim().to_string()
    } else {
        cfg.rerank_base_url.trim().to_string()
    };
    (
        emb_en,
        if emb_en { emb_url } else { String::new() },
        if emb_en { cfg.embedding_model.trim().to_string() } else { String::new() },
        rr_en,
        if rr_en { rr_url } else { String::new() },
        if rr_en { cfg.rerank_model.trim().to_string() } else { String::new() },
    )
}

fn build_query_cache_key(
    root: &Path,
    manifest: &KnowledgeManifest,
    input: &KnowledgeQueryInput,
    feedback_ver: u64,
    ai_sig: (bool, String, String, bool, String, String),
) -> QueryCacheKey {
    let mut bases_sig = Vec::with_capacity(input.base_ids.len());
    for bid in &input.base_ids {
        if let Some(b) = manifest.bases.iter().find(|x| x.id == *bid) {
            bases_sig.push((
                b.id.clone(),
                b.generation,
                b.usage_status.clone(),
                b.profile.clone(),
                scopes_fingerprint(&b.scopes),
            ));
        } else {
            bases_sig.push((bid.clone(), 0, "missing".into(), String::new(), String::new()));
        }
    }
    QueryCacheKey {
        query: input.query.trim().to_string(),
        max_hits: input.max_hits.unwrap_or(6).clamp(1, 20),
        token_budget: input.token_budget,
        bases_sig,
        feedback_sig: feedback_file_sig(root, feedback_ver),
        ai_sig,
    }
}

#[cfg(test)]
pub(super) fn query_impl_cached(
    root: &Path,
    input: &KnowledgeQueryInput,
    cancel: &AtomicBool,
    index_cache: Option<&Mutex<HashMap<String, Arc<CachedBaseIndex>>>>,
    vector_cache: Option<&Mutex<HashMap<String, Arc<VectorIndex>>>>,
    query_cache: &Mutex<QueryResultCache>,
    feedback_ver: u64,
    ai_sig: (bool, String, String, bool, String, String),
    query_vec: Option<(&str, &[f32])>,
    rerank_scores: Option<&[(usize, f64)]>,
) -> Result<RetrievalResult, String> {
    let started = Instant::now();
    let manifest = load_manifest(root)?;
    let cache_key = build_query_cache_key(root, &manifest, input, feedback_ver, ai_sig);
    if !cancel.load(Ordering::Relaxed) {
        if let Ok(mut qcache) = query_cache.lock() {
            if let Some(mut cached) = qcache.get(&cache_key) {
                cached.cache_hit = true;
                cached.elapsed_ms = started.elapsed().as_millis() as u64;
                cached.trace_id = format!("tr-{}", &short_hash(&format!("{}:{}", input.query, now_ms()))[..14]);
                return Ok(cached);
            }
        }
    }
    let rerank_limit = rerank_scores.map(|_| input.max_hits.unwrap_or(6).clamp(1, 20).saturating_mul(3).clamp(12, 24));
    match recall_candidates(root, input, cancel, index_cache, vector_cache, query_vec, None, rerank_limit)? {
        RecallOutcome::Early(res) => Ok(res),
        RecallOutcome::Ready(bundle) => {
            let (mut res, guards) = finalize_recall_bundle_with_guards(bundle, rerank_scores, None);
            res.elapsed_ms = started.elapsed().as_millis() as u64;
            if (res.status == "ok" || res.status == "empty") && res.warnings.is_empty() {
                if let Ok(mut qcache) = query_cache.lock() {
                    qcache.insert(cache_key, res.clone(), guards);
                }
            }
            Ok(res)
        }
    }
}

#[tauri::command]
pub fn knowledge_inventory(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    base_id: String,
) -> Result<KnowledgeInventory, String> {
    let _guard = state.manifest_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    inventory_impl(&root, &base_id)
}

#[tauri::command]
pub async fn knowledge_query(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    input: KnowledgeQueryInput,
) -> Result<RetrievalResult, String> {
    let query_started = Instant::now();
    let has_explicit_op_id = input.operation_id.is_some();
    let op_id = input
        .operation_id
        .clone()
        .unwrap_or_else(|| format!("q-{}", now_ms()));
    let cancel = register_cancel(&state, &op_id);
    let root = root_dir(&app)?;
    let cancel_clone = cancel.clone();
    let cache_clone = Arc::clone(&state.index_cache);
    let vcache_clone = Arc::clone(&state.vector_cache);
    let qcache_clone = Arc::clone(&state.query_cache);

    // 读取一次 AI 配置，供缓存键构造、可选 Embedding 向量召回与 Rerank 交叉精排共用；接口失败均自动降级。
    let ai_cfg = crate::ai::load_config_for_knowledge(&app);
    let ai_sig = ai_cache_sig(ai_cfg.as_ref());
    let feedback_ver = state.feedback_version.load(Ordering::Relaxed);

    // 代际敏感 LRU 查询结果缓存：命中时跳过 Embedding/召回/Rerank，<1ms 直接返回（且实时校验命中文件磁盘状态防脏读/符号链接逃逸）
    let mut cache_key_opt: Option<QueryCacheKey> = None;
    let manifest_opt = if !input.query.trim().is_empty() && !input.base_ids.is_empty() {
        load_manifest(&root).ok()
    } else {
        None
    };
    if let Some(ref manifest) = manifest_opt {
        let key = build_query_cache_key(&root, manifest, &input, feedback_ver, ai_sig);
        if !cancel.load(Ordering::Relaxed) {
            if let Ok(mut qcache) = qcache_clone.lock() {
                if let Some(mut cached) = qcache.get(&key) {
                    cached.cache_hit = true;
                    cached.elapsed_ms = query_started.elapsed().as_millis() as u64;
                    cached.trace_id = format!("tr-{}", &short_hash(&format!("{}:{}", input.query, now_ms()))[..14]);
                    cleanup_cancel(&state, &op_id);
                    return Ok(cached);
                }
            }
        }
        cache_key_opt = Some(key);
    }

    let mut query_vec_owned: Option<(String, Vec<f32>)> = None;
    let mut vec_warning: Option<String> = None;
    if !input.query.trim().is_empty() && !input.base_ids.is_empty() {
        if let Some(cfg) = ai_cfg.as_ref() {
            if crate::ai::embedding_configured(cfg) {
                let has_any_vec = manifest_opt
                    .as_ref()
                    .map(|m| {
                        input.base_ids.iter().any(|bid| {
                            m.bases
                                .iter()
                                .find(|b| b.id == *bid && b.usage_status == "enabled" && b.generation > 0)
                                .and_then(|b| {
                                    load_cached_vector_index(
                                        &root,
                                        bid,
                                        b.generation,
                                        &cfg.embedding_model,
                                        Some(vcache_clone.as_ref()),
                                    )
                                })
                                .map(|v| !v.is_empty())
                                .unwrap_or(false)
                        })
                    })
                    .unwrap_or(false);
                if has_any_vec && !cancel.load(Ordering::Relaxed) {
                    match crate::ai::embed_texts(cfg, &[input.query.trim().to_string()], Some(&cancel)).await {
                        Ok(mut vecs) => {
                            if let Some(v) = vecs.pop() {
                                query_vec_owned = Some((cfg.embedding_model.clone(), v));
                            }
                        }
                        Err(e) => {
                            if e != "CANCELLED" {
                                vec_warning = Some(format!("语义向量检索不可用，已降级为本地 BM25 检索：{}", e));
                            }
                        }
                    }
                }
            }
        }
    }

    let use_rerank = ai_cfg
        .as_ref()
        .map(crate::ai::rerank_configured)
        .unwrap_or(false);
    let max_hits = input.max_hits.unwrap_or(6).clamp(1, 20);
    let rerank_pool_limit = if use_rerank {
        Some((max_hits * 3).clamp(12, 24))
    } else {
        None
    };

    let query_text = input.query.clone();
    let recall_res = tauri::async_runtime::spawn_blocking(move || {
        let qv_ref = query_vec_owned
            .as_ref()
            .map(|(m, v)| (m.as_str(), v.as_slice()));
        recall_candidates(
            &root,
            &input,
            &cancel_clone,
            Some(cache_clone.as_ref()),
            Some(vcache_clone.as_ref()),
            qv_ref,
            vec_warning,
            rerank_pool_limit,
        )
    })
    .await;

    let outcome = match recall_res {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => {
            cleanup_cancel(&state, &op_id);
            return Err(e);
        }
        Err(e) => {
            cleanup_cancel(&state, &op_id);
            return Err(knowledge_err("QUERY_FAILED", "Io", "", &e.to_string(), true));
        }
    };

    let result = match outcome {
        RecallOutcome::Early(mut res) => {
            res.elapsed_ms = query_started.elapsed().as_millis() as u64;
            Ok(res)
        }
        RecallOutcome::Ready(bundle) => {
            let mut rerank_scores: Option<Vec<(usize, f64)>> = None;
            let mut rerank_warning: Option<String> = None;
            let mut cancelled_in_rerank = false;
            if use_rerank && !bundle.rerank_docs.is_empty() {
                if cancel.load(Ordering::Relaxed) {
                    cancelled_in_rerank = true;
                } else if let Some(cfg) = ai_cfg.as_ref() {
                    if has_explicit_op_id {
                        emit_progress(&app, &op_id, "", "reranking", 0, bundle.rerank_docs.len(), Some("reranking"));
                    }
                    match crate::ai::rerank_documents(
                        cfg,
                        &query_text,
                        &bundle.rerank_docs,
                        Some(bundle.rerank_docs.len()),
                        Some(&cancel),
                    )
                    .await
                    {
                        Ok(ranked) => {
                            rerank_scores = Some(ranked);
                        }
                        Err(e) if e == "CANCELLED" => {
                            cancelled_in_rerank = true;
                        }
                        Err(e) => {
                            rerank_warning = Some(format!("交叉重排不可用，已回退为召回排序：{}", e));
                        }
                    }
                }
            }
            if cancelled_in_rerank {
                Ok(early_retrieval_result("cancelled", bundle.trace_id, query_started))
            } else {
                let finalized = tauri::async_runtime::spawn_blocking(move || {
                    finalize_recall_bundle_with_guards(bundle, rerank_scores.as_deref(), rerank_warning)
                })
                .await
                .map_err(|e| knowledge_err("QUERY_FAILED", "Io", "", &e.to_string(), true));

                match finalized {
                    Ok((mut res, guards)) => {
                        res.elapsed_ms = query_started.elapsed().as_millis() as u64;
                        if let Some(key) = cache_key_opt {
                            if (res.status == "ok" || res.status == "empty") && res.warnings.is_empty() {
                                if let Ok(mut qcache) = qcache_clone.lock() {
                                    qcache.insert(key, res.clone(), guards);
                                }
                            }
                        }
                        Ok(res)
                    }
                    Err(e) => Err(e),
                }
            }
        }
    };
    cleanup_cancel(&state, &op_id);
    result
}

#[tauri::command]
pub fn knowledge_resolve(
    app: tauri::AppHandle,
    source_id: String,
    revision: Option<String>,
    note_id: Option<String>,
    anchor_hash: Option<String>,
    line: Option<usize>,
) -> Result<ResolveResult, String> {
    let root = root_dir(&app)?;
    resolve_impl(
        &root,
        &source_id,
        revision.as_deref().unwrap_or(""),
        note_id.as_deref(),
        anchor_hash.as_deref(),
        line,
    )
}

#[tauri::command]
pub fn knowledge_feedback(
    app: tauri::AppHandle,
    state: tauri::State<'_, KnowledgeState>,
    note_id: String,
    action: String,
) -> Result<(), String> {
    if note_id.trim().is_empty() {
        return Err(knowledge_err("INVALID_NOTE", "Io", "", "片段 ID 不能为空", false));
    }
    let _guard = state.feedback_lock.lock().map_err(|e| e.to_string())?;
    let root = root_dir(&app)?;
    let mut store = load_feedback(&root)?;
    let entry = store.entries.entry(note_id).or_default();
    match action.as_str() {
        "useful" => {
            entry.useful = true;
            entry.irrelevant = false;
        }
        "irrelevant" => {
            entry.irrelevant = true;
            entry.useful = false;
        }
        _ => return Err(knowledge_err("INVALID_ACTION", "Io", "", "未知反馈类型", false)),
    }
    entry.updated_at = now_ms();
    let res = save_feedback(&root, &store);
    if res.is_ok() {
        state.feedback_version.fetch_add(1, Ordering::Relaxed);
        invalidate_query_cache(&state);
    }
    res
}

#[tauri::command]
pub fn knowledge_cancel(
    state: tauri::State<'_, KnowledgeState>,
    operation_id: String,
) -> Result<(), String> {
    if let Ok(map) = state.cancels.lock() {
        if let Some(flag) = map.get(&operation_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn knowledge_default_memory_dir() -> Result<Option<String>, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok();
    let Some(home_dir) = home else {
        return Ok(None);
    };
    let candidate = PathBuf::from(home_dir).join("WorkBuddy").join("knowledge-base");
    if candidate.is_dir() {
        Ok(Some(candidate.to_string_lossy().to_string()))
    } else {
        Ok(None)
    }
}
