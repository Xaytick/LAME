use crate::{decode_bytes, IGNORE_DIRS};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use super::chunking::{
    chunk_text_for_profile, is_markdown_path, parse_markdown_metadata, DocMetadata,
};
use super::storage::{
    bytes_hash, cleanup_old_gen_snapshots, emit_progress, extract_path_tags, format_utc_date,
    is_supported_text_file, is_symlink, knowledge_err, load_manifest, load_snapshot, mtime_ms,
    now_ms, path_within_scope, save_manifest, save_snapshot, short_hash,
};
use super::types::{
    BaseSnapshot, KnowledgeChunk, KnowledgeSourceRecord, SkippedSource, SourceScope, SyncReport,
};
use super::{
    MAX_DIR_DEPTH, MAX_FILES_PER_BASE, MAX_FILE_BYTES, MAX_TOTAL_TEXT_BYTES,
    PARALLEL_SYNC_THRESHOLD, SNAPSHOT_SCHEMA_VERSION,
};

// ---------------------------------------------------------------- 文件发现与同步

struct DiscoveredFile {
    canonical_path: String,
    locator: String,
    display_name: String,
    scope_ids: Vec<String>,
    mtime: u64,
    size: u64,
}

fn discover_scope_files(
    scopes: &[SourceScope],
    cancel: &AtomicBool,
    skipped: &mut Vec<SkippedSource>,
) -> Vec<DiscoveredFile> {
    let mut by_canonical: HashMap<String, DiscoveredFile> = HashMap::new();

    for scope in scopes {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let root = Path::new(&scope.canonical_root);
        if is_symlink(root) || !root.exists() {
            skipped.push(SkippedSource {
                path: scope.root_path.clone(),
                reason: "SOURCE_UNAVAILABLE".into(),
            });
            continue;
        }
        if scope.kind == "file" {
            collect_single_file(root, root, scope, &mut by_canonical, skipped);
        } else {
            walk_dir_files(root, root, scope, 0, &mut by_canonical, skipped, cancel);
        }
    }

    let mut list: Vec<DiscoveredFile> = by_canonical.into_values().collect();
    list.sort_by(|a, b| a.canonical_path.cmp(&b.canonical_path));
    list
}

fn collect_single_file(
    file: &Path,
    scope_root: &Path,
    scope: &SourceScope,
    by_canonical: &mut HashMap<String, DiscoveredFile>,
    skipped: &mut Vec<SkippedSource>,
) {
    let lmeta = match fs::symlink_metadata(file) {
        Ok(m) => m,
        Err(_) => {
            skipped.push(SkippedSource {
                path: file.to_string_lossy().to_string(),
                reason: "SOURCE_UNAVAILABLE".into(),
            });
            return;
        }
    };
    if lmeta.file_type().is_symlink() {
        skipped.push(SkippedSource {
            path: file.to_string_lossy().to_string(),
            reason: "SYMLINK_SKIPPED".into(),
        });
        return;
    }
    if !is_supported_text_file(file) {
        skipped.push(SkippedSource {
            path: file.to_string_lossy().to_string(),
            reason: "UNSUPPORTED_FORMAT".into(),
        });
        return;
    }
    let canonical = match fs::canonicalize(file) {
        Ok(c) => c,
        Err(_) => {
            skipped.push(SkippedSource {
                path: file.to_string_lossy().to_string(),
                reason: "SOURCE_UNAVAILABLE".into(),
            });
            return;
        }
    };
    if !path_within_scope(&canonical, scope) {
        skipped.push(SkippedSource {
            path: file.to_string_lossy().to_string(),
            reason: "OUT_OF_SCOPE".into(),
        });
        return;
    }
    let meta = if canonical == file && lmeta.is_file() {
        lmeta
    } else {
        match fs::metadata(&canonical) {
            Ok(m) if m.is_file() => m,
            _ => {
                skipped.push(SkippedSource {
                    path: file.to_string_lossy().to_string(),
                    reason: "SOURCE_UNAVAILABLE".into(),
                });
                return;
            }
        }
    };
    record_discovered_file(file, canonical, &meta, scope_root, scope, by_canonical, skipped);
}

fn record_discovered_file(
    original_path: &Path,
    canonical: PathBuf,
    meta: &fs::Metadata,
    scope_root: &Path,
    scope: &SourceScope,
    by_canonical: &mut HashMap<String, DiscoveredFile>,
    skipped: &mut Vec<SkippedSource>,
) {
    if meta.len() > MAX_FILE_BYTES {
        skipped.push(SkippedSource {
            path: original_path.to_string_lossy().to_string(),
            reason: "FILE_TOO_LARGE".into(),
        });
        return;
    }
    let canon_str = canonical.to_string_lossy().to_string();
    if let Some(existing) = by_canonical.get_mut(&canon_str) {
        if !existing.scope_ids.contains(&scope.id) {
            existing.scope_ids.push(scope.id.clone());
        }
        return;
    }
    if by_canonical.len() >= MAX_FILES_PER_BASE {
        skipped.push(SkippedSource {
            path: original_path.to_string_lossy().to_string(),
            reason: "MAX_FILES_EXCEEDED".into(),
        });
        return;
    }
    let display_name = if scope.kind == "file" {
        canonical
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| canon_str.clone())
    } else {
        canonical
            .strip_prefix(scope_root)
            .map(|rel| rel.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| canon_str.clone())
    };
    by_canonical.insert(
        canon_str.clone(),
        DiscoveredFile {
            canonical_path: canon_str.clone(),
            locator: canon_str,
            display_name,
            scope_ids: vec![scope.id.clone()],
            mtime: mtime_ms(meta),
            size: meta.len(),
        },
    );
}

fn walk_dir_files(
    dir: &Path,
    scope_root: &Path,
    scope: &SourceScope,
    depth: usize,
    by_canonical: &mut HashMap<String, DiscoveredFile>,
    skipped: &mut Vec<SkippedSource>,
    cancel: &AtomicBool,
) {
    if depth > MAX_DIR_DEPTH || cancel.load(Ordering::Relaxed) || by_canonical.len() >= MAX_FILES_PER_BASE {
        return;
    }
    let dir_canon = match fs::canonicalize(dir) {
        Ok(c) if path_within_scope(&c, scope) => c,
        _ => return,
    };
    let dir_is_canonical = dir_canon == dir;
    let entries = match fs::read_dir(&dir_canon) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        if cancel.load(Ordering::Relaxed) {
            return;
        }
        let path = entry.path();
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let Ok(lmeta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if lmeta.file_type().is_symlink() {
            skipped.push(SkippedSource {
                path: path.to_string_lossy().to_string(),
                reason: "SYMLINK_SKIPPED".into(),
            });
            continue;
        }
        if lmeta.is_dir() {
            if IGNORE_DIRS.contains(&name.as_ref()) {
                continue;
            }
            walk_dir_files(&path, scope_root, scope, depth + 1, by_canonical, skipped, cancel);
        } else if lmeta.is_file() && is_supported_text_file(&path) {
            if dir_is_canonical {
                let canonical = dir_canon.join(&file_name);
                if !path_within_scope(&canonical, scope) {
                    skipped.push(SkippedSource {
                        path: path.to_string_lossy().to_string(),
                        reason: "OUT_OF_SCOPE".into(),
                    });
                    continue;
                }
                record_discovered_file(&path, canonical, &lmeta, scope_root, scope, by_canonical, skipped);
            } else {
                collect_single_file(&path, scope_root, scope, by_canonical, skipped);
            }
        }
    }
}
// ---------------------------------------------------------------- 核心操作实现（可单独单测）

#[cfg(test)]
pub(super) fn run_sync_impl(
    root: &Path,
    base_id: &str,
    operation_id: &str,
    cancel: &AtomicBool,
    app: Option<&tauri::AppHandle>,
) -> Result<SyncReport, String> {
    run_sync_core(root, base_id, operation_id, cancel, app, None, true)
}

enum ReadFileOutcome {
    ReadFailed,
    TooLarge,
    UnchangedRev,
    Parsed {
        rev: String,
        decoded_len: usize,
        chunks: Vec<KnowledgeChunk>,
        doc_meta: DocMetadata,
        path_tags: Vec<String>,
        updated_date: String,
    },
}

fn process_sync_file(
    df: &DiscoveredFile,
    source_id: &str,
    prev_rev: Option<&str>,
    needs_metadata_migration: bool,
    profile: &str,
) -> ReadFileOutcome {
    let raw_bytes = match fs::read(&df.canonical_path) {
        Ok(b) => b,
        Err(_) => return ReadFileOutcome::ReadFailed,
    };
    if raw_bytes.len() as u64 > MAX_FILE_BYTES {
        return ReadFileOutcome::TooLarge;
    }
    let rev = bytes_hash(&raw_bytes);
    if !needs_metadata_migration {
        if let Some(pr) = prev_rev {
            if pr == rev {
                return ReadFileOutcome::UnchangedRev;
            }
        }
    }
    let decoded = decode_bytes(&raw_bytes);
    let decoded_len = decoded.len();
    let markdown = is_markdown_path(Path::new(&df.canonical_path));
    let chunks = chunk_text_for_profile(source_id, &rev, &decoded, markdown, profile);
    let doc_meta = if markdown {
        parse_markdown_metadata(&decoded)
    } else {
        DocMetadata::default()
    };
    let path_tags = extract_path_tags(&df.display_name);
    let updated_date = if !doc_meta.updated_date.is_empty() {
        doc_meta.updated_date.clone()
    } else {
        format_utc_date(df.mtime)
    };
    ReadFileOutcome::Parsed {
        rev,
        decoded_len,
        chunks,
        doc_meta,
        path_tags,
        updated_date,
    }
}

pub(super) fn run_sync_core(
    root: &Path,
    base_id: &str,
    operation_id: &str,
    cancel: &AtomicBool,
    app: Option<&tauri::AppHandle>,
    manifest_lock: Option<&Mutex<()>>,
    emit_done: bool,
) -> Result<SyncReport, String> {
    let started = Instant::now();
    let manifest = {
        let _guard = manifest_lock.map(|m| m.lock().map_err(|e| e.to_string())).transpose()?;
        load_manifest(root)?
    };
    let meta = manifest
        .bases
        .iter()
        .find(|b| b.id == base_id)
        .cloned()
        .ok_or_else(|| knowledge_err("BASE_NOT_FOUND", "NotFound", "", "知识库不存在", false))?;

    let prev_snap = load_snapshot(root, base_id, meta.generation).unwrap_or(BaseSnapshot {
        generation: meta.generation,
        schema_version: 0,
        sources: Vec::new(),
        chunks: Vec::new(),
    });
    let needs_metadata_migration = meta.generation > 0 && prev_snap.schema_version < SNAPSHOT_SCHEMA_VERSION;

    if let Some(a) = app {
        emit_progress(a, operation_id, base_id, "discovering", 0, 0, None);
    }
    let mut skipped_sources = Vec::new();
    let discovered = discover_scope_files(&meta.scopes, cancel, &mut skipped_sources);

    let make_cancelled = |skipped_list: Vec<SkippedSource>| SyncReport {
        operation_id: operation_id.to_string(),
        base_id: base_id.to_string(),
        status: "cancelled".into(),
        added: 0,
        updated: 0,
        removed: 0,
        skipped: skipped_list.len(),
        failed: 0,
        generation: meta.generation,
        skipped_sources: skipped_list,
        source_count: prev_snap.sources.len(),
        chunk_count: prev_snap.chunks.len(),
        reused_vectors: 0,
        embedded_vectors: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    };

    if cancel.load(Ordering::Relaxed) {
        if let Some(a) = app {
            emit_progress(a, operation_id, base_id, "cancelled", 0, 0, Some("K_CANCELLED"));
        }
        return Ok(make_cancelled(skipped_sources));
    }

    let prev_by_canon: HashMap<&str, &KnowledgeSourceRecord> = prev_snap
        .sources
        .iter()
        .map(|s| (s.canonical_path.as_str(), s))
        .collect();
    let mut prev_chunks_by_source: HashMap<&str, Vec<KnowledgeChunk>> = HashMap::new();
    for ck in &prev_snap.chunks {
        prev_chunks_by_source
            .entry(ck.source_id.as_str())
            .or_default()
            .push(ck.clone());
    }

    let total = discovered.len();
    // 阶段 A：划分快速复用项（mtime+size 未变）与需要磁盘读取/解析/分块的项
    let mut is_fast_reuse: Vec<bool> = vec![false; total];
    let mut source_ids: Vec<String> = Vec::with_capacity(total);
    let mut to_read: Vec<(usize, Option<&str>)> = Vec::new();
    let mut fast_reuse_count = 0usize;

    for (idx, df) in discovered.iter().enumerate() {
        let prev = prev_by_canon.get(df.canonical_path.as_str()).copied();
        let source_id = prev
            .map(|p| p.id.clone())
            .unwrap_or_else(|| format!("src-{}", &short_hash(&format!("{}:{}", base_id, df.canonical_path))[..14]));
        source_ids.push(source_id);

        let can_fast_reuse = !needs_metadata_migration
            && prev
                .map(|p| {
                    p.mtime == df.mtime
                        && p.size == df.size
                        && prev_chunks_by_source.contains_key(p.id.as_str())
                })
                .unwrap_or(false);
        if can_fast_reuse {
            is_fast_reuse[idx] = true;
            fast_reuse_count += 1;
        } else {
            to_read.push((idx, prev.map(|p| p.revision.as_str())));
        }
    }

    // 阶段 B：文件较多时用 std::thread::scope 并发读取、哈希、解析元数据与分块，保持结果严格按发现顺序组装
    let mut read_outcomes: Vec<Option<ReadFileOutcome>> = (0..to_read.len()).map(|_| None).collect();
    if to_read.len() >= PARALLEL_SYNC_THRESHOLD {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 6)
            .min(to_read.len());
        let next_work = AtomicUsize::new(0);
        let done_counter = AtomicUsize::new(fast_reuse_count);
        let progress_step = (total / 20).max(1);
        let to_read_ref = &to_read;
        let discovered_ref = &discovered;
        let source_ids_ref = &source_ids;
        let profile_ref = meta.profile.as_str();

        let worker_batches: Vec<Vec<(usize, ReadFileOutcome)>> = std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(workers);
            for _ in 0..workers {
                let next_ref = &next_work;
                let done_ref = &done_counter;
                handles.push(s.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let wi = next_ref.fetch_add(1, Ordering::Relaxed);
                        if wi >= to_read_ref.len() {
                            break;
                        }
                        let (disc_idx, prev_rev) = to_read_ref[wi];
                        let outcome = process_sync_file(
                            &discovered_ref[disc_idx],
                            &source_ids_ref[disc_idx],
                            prev_rev,
                            needs_metadata_migration,
                            profile_ref,
                        );
                        local.push((wi, outcome));
                        let done_now = done_ref.fetch_add(1, Ordering::Relaxed) + 1;
                        if let Some(a) = app {
                            if done_now % progress_step == 0 || done_now >= total {
                                emit_progress(a, operation_id, base_id, "reading", done_now.min(total), total, None);
                            }
                        }
                    }
                    local
                }));
            }
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_default())
                .collect()
        });
        for batch in worker_batches {
            for (wi, outcome) in batch {
                read_outcomes[wi] = Some(outcome);
            }
        }
    } else {
        for (wi, &(disc_idx, prev_rev)) in to_read.iter().enumerate() {
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            if let Some(a) = app {
                emit_progress(a, operation_id, base_id, "reading", (fast_reuse_count + wi + 1).min(total), total, None);
            }
            read_outcomes[wi] = Some(process_sync_file(
                &discovered[disc_idx],
                &source_ids[disc_idx],
                prev_rev,
                needs_metadata_migration,
                &meta.profile,
            ));
        }
    }

    if cancel.load(Ordering::Relaxed) {
        if let Some(a) = app {
            emit_progress(a, operation_id, base_id, "cancelled", total, total, Some("K_CANCELLED"));
        }
        return Ok(make_cancelled(skipped_sources));
    }

    // 阶段 C：按严格规范路径顺序汇总，确定性校验 MAX_TOTAL_TEXT_BYTES
    let mut new_sources: Vec<KnowledgeSourceRecord> = Vec::with_capacity(total);
    let mut new_chunks: Vec<KnowledgeChunk> = Vec::new();
    let mut total_text_bytes = 0usize;
    let mut added = 0usize;
    let mut updated = 0usize;
    let mut failed = 0usize;
    let mut content_changed = false;
    let mut read_cursor = 0usize;

    for (idx, df) in discovered.iter().enumerate() {
        let prev = prev_by_canon.get(df.canonical_path.as_str()).copied();
        if is_fast_reuse[idx] {
            if let Some(p) = prev {
                if let Some(existing_chunks) = prev_chunks_by_source.get(p.id.as_str()) {
                    let reused_bytes: usize = existing_chunks.iter().map(|c| c.text.len()).sum();
                    if total_text_bytes + reused_bytes > MAX_TOTAL_TEXT_BYTES {
                        skipped_sources.push(SkippedSource {
                            path: df.canonical_path.clone(),
                            reason: "BASE_SIZE_EXCEEDED".into(),
                        });
                        continue;
                    }
                    total_text_bytes += reused_bytes;
                    let mut cloned = p.clone();
                    cloned.scope_ids = df.scope_ids.clone();
                    cloned.display_name = df.display_name.clone();
                    if cloned.scope_ids != p.scope_ids {
                        content_changed = true;
                    }
                    new_sources.push(cloned);
                    new_chunks.extend(existing_chunks.clone());
                    continue;
                }
            }
        }

        let outcome = read_outcomes[read_cursor].take();
        read_cursor += 1;
        match outcome {
            Some(ReadFileOutcome::ReadFailed) | None => {
                failed += 1;
                skipped_sources.push(SkippedSource {
                    path: df.canonical_path.clone(),
                    reason: "READ_FAILED".into(),
                });
            }
            Some(ReadFileOutcome::TooLarge) => {
                skipped_sources.push(SkippedSource {
                    path: df.canonical_path.clone(),
                    reason: "FILE_TOO_LARGE".into(),
                });
            }
            Some(ReadFileOutcome::UnchangedRev) => {
                if let Some(p) = prev {
                    if let Some(existing_chunks) = prev_chunks_by_source.get(p.id.as_str()) {
                        let reused_bytes: usize = existing_chunks.iter().map(|c| c.text.len()).sum();
                        if total_text_bytes + reused_bytes > MAX_TOTAL_TEXT_BYTES {
                            skipped_sources.push(SkippedSource {
                                path: df.canonical_path.clone(),
                                reason: "BASE_SIZE_EXCEEDED".into(),
                            });
                            continue;
                        }
                        total_text_bytes += reused_bytes;
                        let mut cloned = p.clone();
                        cloned.mtime = df.mtime;
                        cloned.size = df.size;
                        cloned.scope_ids = df.scope_ids.clone();
                        cloned.display_name = df.display_name.clone();
                        new_sources.push(cloned);
                        new_chunks.extend(existing_chunks.clone());
                    }
                }
            }
            Some(ReadFileOutcome::Parsed {
                rev,
                decoded_len,
                chunks,
                doc_meta,
                path_tags,
                updated_date,
            }) => {
                if total_text_bytes + decoded_len > MAX_TOTAL_TEXT_BYTES {
                    skipped_sources.push(SkippedSource {
                        path: df.canonical_path.clone(),
                        reason: "BASE_SIZE_EXCEEDED".into(),
                    });
                    continue;
                }
                total_text_bytes += decoded_len;
                if prev.is_some() {
                    updated += 1;
                } else {
                    added += 1;
                }
                content_changed = true;
                new_sources.push(KnowledgeSourceRecord {
                    id: source_ids[idx].clone(),
                    base_id: base_id.to_string(),
                    scope_ids: df.scope_ids.clone(),
                    canonical_path: df.canonical_path.clone(),
                    locator: df.locator.clone(),
                    display_name: df.display_name.clone(),
                    revision: rev,
                    mtime: df.mtime,
                    size: df.size,
                    status: "ready".into(),
                    doc_title: doc_meta.doc_title,
                    tags: doc_meta.tags,
                    aliases: doc_meta.aliases,
                    links: doc_meta.links,
                    path_tags,
                    updated_date,
                });
                new_chunks.extend(chunks);
            }
        }
    }

    let new_canon_set: HashSet<&str> = new_sources.iter().map(|s| s.canonical_path.as_str()).collect();
    let removed = prev_snap
        .sources
        .iter()
        .filter(|s| !new_canon_set.contains(s.canonical_path.as_str()))
        .count();
    if removed > 0 {
        content_changed = true;
    }

    if cancel.load(Ordering::Relaxed) {
        if let Some(a) = app {
            emit_progress(a, operation_id, base_id, "cancelled", total, total, Some("K_CANCELLED"));
        }
        return Ok(make_cancelled(skipped_sources));
    }

    if let Some(a) = app {
        emit_progress(a, operation_id, base_id, "publishing", total, total, None);
    }

    let status = if new_sources.is_empty() && failed > 0 {
        "failed"
    } else if !skipped_sources.is_empty() || failed > 0 {
        "partial"
    } else {
        "ready"
    };

    let (active_source_count, active_chunk_count) = if status == "failed" {
        (prev_snap.sources.len(), prev_snap.chunks.len())
    } else {
        (new_sources.len(), new_chunks.len())
    };

    // 仅当内容变化、首次建立快照或旧快照需要升级 schema 时发布新代际；不在此处删旧 vec 文件，留给向量增量复用
    let next_gen = if status == "failed" {
        meta.generation
    } else if content_changed || meta.generation == 0 || needs_metadata_migration {
        let g = meta.generation + 1;
        let snap = BaseSnapshot {
            generation: g,
            schema_version: SNAPSHOT_SCHEMA_VERSION,
            sources: new_sources,
            chunks: new_chunks,
        };
        save_snapshot(root, base_id, &snap)?;
        cleanup_old_gen_snapshots(root, base_id, g);
        g
    } else {
        meta.generation
    };

    {
        let _guard = manifest_lock.map(|m| m.lock().map_err(|e| e.to_string())).transpose()?;
        let mut latest = load_manifest(root)?;
        if let Some(entry) = latest.bases.iter_mut().find(|b| b.id == base_id) {
            entry.generation = next_gen;
            entry.status = status.into();
            entry.last_sync_at = Some(now_ms());
            entry.last_error = if status == "failed" {
                Some("所有来源读取失败，已保留上一可用代际".into())
            } else {
                None
            };
        }
        save_manifest(root, &latest)?;
    }

    if emit_done {
        if let Some(a) = app {
            emit_progress(a, operation_id, base_id, "done", total, total, None);
        }
    }

    Ok(SyncReport {
        operation_id: operation_id.to_string(),
        base_id: base_id.to_string(),
        status: status.into(),
        added,
        updated,
        removed,
        skipped: skipped_sources.len(),
        failed,
        generation: next_gen,
        skipped_sources,
        source_count: active_source_count,
        chunk_count: active_chunk_count,
        reused_vectors: 0,
        embedded_vectors: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}
