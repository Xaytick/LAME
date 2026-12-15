use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::storage::mtime_ms;
use super::vectors::VectorIndex;
use super::{QUERY_CACHE_CAPACITY, QUERY_CACHE_EMPTY_TTL_SECS, QUERY_CACHE_TTL_SECS};

// ---------------------------------------------------------------- 数据模型

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceScope {
    pub id: String,
    pub kind: String, // "file" | "dir" | "workspace"
    pub root_path: String,
    pub canonical_root: String,
    pub granted_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBaseSummary {
    pub id: String,
    pub name: String,
    pub status: String, // "draft" | "indexing" | "ready" | "partial" | "failed" | "cancelled"
    #[serde(default = "default_usage_status")]
    pub usage_status: String, // "enabled" | "disabled" | "archived"
    #[serde(default = "default_profile")]
    pub profile: String, // "general" | "tech" | "work" | "memory"
    #[serde(default)]
    pub global_pinned: bool,
    pub generation: u64,
    pub last_sync_at: Option<u64>,
    pub source_count: usize,
    pub chunk_count: usize,
    pub scopes: Vec<SourceScope>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeSourceRecord {
    pub id: String,
    pub base_id: String,
    pub scope_ids: Vec<String>,
    pub canonical_path: String,
    pub locator: String,
    pub display_name: String,
    pub revision: String,
    pub mtime: u64,
    pub size: u64,
    pub status: String, // "ready" | "unavailable"
    #[serde(default)]
    pub doc_title: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub links: Vec<String>,
    #[serde(default)]
    pub path_tags: Vec<String>,
    #[serde(default)]
    pub updated_date: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeChunk {
    pub chunk_id: String,
    #[serde(default)]
    pub note_id: String,
    #[serde(default)]
    pub anchor_title: String,
    #[serde(default)]
    pub anchor_hash: String,
    pub source_id: String,
    pub source_revision: String,
    pub text: String,
    pub line_start: usize,
    pub line_end: usize,
    pub heading_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BaseSnapshot {
    pub(super) generation: u64,
    #[serde(default)]
    pub(super) schema_version: u32,
    pub(super) sources: Vec<KnowledgeSourceRecord>,
    pub(super) chunks: Vec<KnowledgeChunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BaseMeta {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) status: String,
    #[serde(default = "default_usage_status")]
    pub(super) usage_status: String,
    #[serde(default = "default_profile")]
    pub(super) profile: String,
    #[serde(default)]
    pub(super) global_pinned: bool,
    pub(super) generation: u64,
    pub(super) last_sync_at: Option<u64>,
    pub(super) scopes: Vec<SourceScope>,
    pub(super) last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct KnowledgeManifest {
    pub(super) bases: Vec<BaseMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct FeedbackEntry {
    pub(super) useful: bool,
    pub(super) irrelevant: bool,
    pub(super) updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct FeedbackStore {
    pub(super) entries: HashMap<String, FeedbackEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeHit {
    pub citation_id: String,
    pub base_id: String,
    pub source_id: String,
    pub revision: String,
    pub title: String,
    pub display_path: String,
    pub excerpt: String,
    pub line_range: [usize; 2],
    pub note_id: String,
    pub anchor_title: String,
    pub anchor_hash: String,
    pub freshness: String, // "fresh" | "stale"
    pub score: f64,
    pub matched_terms: Vec<String>,
    #[serde(default)]
    pub profile: String,
    #[serde(default)]
    pub updated_date: String,
    #[serde(default)]
    pub reranked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedSource {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedHit {
    pub source_id: String,
    pub revision: String,
    pub note_id: String,
    pub anchor_title: String,
    pub anchor_hash: String,
    pub title: String,
    pub display_path: String,
    pub line_range: [usize; 2],
    pub reason: String, // "sameSection" | "sameFile" | "sharedTerm"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryHeading {
    pub title: String,
    pub line_start: usize,
    pub chunk_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventorySource {
    pub id: String,
    pub display_name: String,
    pub canonical_path: String,
    pub size: u64,
    pub mtime: u64,
    pub freshness: String, // "fresh" | "stale" | "unavailable"
    pub chunk_count: usize,
    pub headings: Vec<InventoryHeading>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub path_tags: Vec<String>,
    #[serde(default)]
    pub updated_date: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryChunk {
    pub note_id: String,
    pub source_id: String,
    pub title: String,
    pub heading_path: String,
    pub anchor_title: String,
    pub anchor_hash: String,
    pub excerpt: String,
    pub line_range: [usize; 2],
    pub freshness: String,
    #[serde(default)]
    pub mtime: u64,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeInventory {
    pub base: KnowledgeBaseSummary,
    pub sources: Vec<InventorySource>,
    pub chunks: Vec<InventoryChunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievalResult {
    pub status: String, // "ok" | "empty" | "partial" | "stale" | "failed" | "cancelled"
    pub hits: Vec<KnowledgeHit>,
    pub related_hits: Vec<RelatedHit>,
    pub skipped_sources: Vec<SkippedSource>,
    pub warnings: Vec<String>,
    pub trace_id: String,
    #[serde(default = "default_retrieval_mode")]
    pub retrieval_mode: String, // "bm25" | "hybrid" | "bm25+rerank" | "hybrid+rerank"
    #[serde(default)]
    pub cache_hit: bool,
    #[serde(default)]
    pub elapsed_ms: u64,
    #[serde(default)]
    pub rerank_used: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub operation_id: String,
    pub base_id: String,
    pub status: String,
    pub added: usize,
    pub updated: usize,
    pub removed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub generation: u64,
    pub skipped_sources: Vec<SkippedSource>,
    #[serde(default)]
    pub source_count: usize,
    #[serde(default)]
    pub chunk_count: usize,
    #[serde(default)]
    pub reused_vectors: usize,
    #[serde(default)]
    pub embedded_vectors: usize,
    #[serde(default)]
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveResult {
    pub status: String, // "ok" | "stale" | "unavailable"
    pub path: Option<String>,
    pub line: Option<usize>,
    pub current_revision: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeInput {
    pub kind: Option<String>,
    pub path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeQueryInput {
    pub query: String,
    pub base_ids: Vec<String>,
    pub max_hits: Option<usize>,
    pub token_budget: Option<usize>,
    pub operation_id: Option<String>,
}

// ---------------------------------------------------------------- 运行时状态

/// 8 字节紧凑倒排表项：单条缓存行可容纳 8 条，覆盖正文/标题/文档名/别名/标签五路词频。
#[derive(Debug, Clone, Copy)]
pub(super) struct Posting {
    pub(super) chunk_idx: u32,
    pub(super) body_tf: u8,        // 0..=6
    pub(super) head_tf: u8,        // 0..=2
    pub(super) title_alias_tf: u8, // 低 4 位 title_tf (0..=2)，高 4 位 alias_tf (0..=2)
    pub(super) tag_tf: u8,         // 0..=2
}

impl Posting {
    #[inline]
    pub(super) fn new(chunk_idx: u32, body_tf: u8, head_tf: u8, title_tf: u8, alias_tf: u8, tag_tf: u8) -> Self {
        let packed = (title_tf.min(2) & 0x0F) | ((alias_tf.min(2) & 0x0F) << 4);
        Self {
            chunk_idx,
            body_tf: body_tf.min(6),
            head_tf: head_tf.min(2),
            title_alias_tf: packed,
            tag_tf: tag_tf.min(2),
        }
    }

    #[inline]
    pub(super) fn title_tf(self) -> u8 {
        self.title_alias_tf & 0x0F
    }

    #[inline]
    pub(super) fn alias_tf(self) -> u8 {
        (self.title_alias_tf >> 4) & 0x0F
    }
}

pub(super) struct SourceMetaLower {
    pub(super) title_meta: String,
    pub(super) aliases_lower: String,
    pub(super) aliases_exact: Vec<String>,
    pub(super) tags_lower: String,
    pub(super) tags_exact: Vec<String>,
}

pub struct CachedBaseIndex {
    pub(super) generation: u64,
    pub(super) snapshot: BaseSnapshot,
    pub(super) postings: HashMap<String, Vec<Posting>>,
    #[allow(dead_code)]
    pub(super) avg_chunk_len: f64,
    pub(super) chunk_dl_norm: Vec<f64>,
    pub(super) chunk_source_idx: Vec<usize>,
    pub(super) chunk_id_to_idx: HashMap<String, usize>,
    pub(super) source_to_chunks: Vec<Vec<usize>>,
    pub(super) tag_to_sources: HashMap<String, Vec<usize>>,
    pub(super) linked_sources: Vec<Vec<usize>>,
    pub(super) chunk_text_lower: Vec<String>,
    pub(super) chunk_heading_lower: Vec<String>,
    pub(super) source_meta_lower: Vec<SourceMetaLower>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct QueryCacheKey {
    pub(super) query: String,
    pub(super) max_hits: usize,
    pub(super) token_budget: Option<usize>,
    pub(super) bases_sig: Vec<(String, u64, String, String, String)>,
    pub(super) feedback_sig: (u64, u64, u64),
    pub(super) ai_sig: (bool, String, String, bool, String, String),
}

pub(super) struct QueryCacheEntry {
    pub(super) result: RetrievalResult,
    pub(super) hit_guards: Vec<(String, u64, u64)>,
    pub(super) inserted_at: Instant,
    pub(super) last_used: u64,
    pub(super) ttl_secs: u64,
}

#[derive(Default)]
pub struct QueryResultCache {
    pub(super) entries: HashMap<QueryCacheKey, QueryCacheEntry>,
    pub(super) clock: u64,
}

impl QueryResultCache {
    pub(super) fn get(&mut self, key: &QueryCacheKey) -> Option<RetrievalResult> {
        let valid = match self.entries.get(key) {
            Some(entry) => {
                if entry.inserted_at.elapsed() > Duration::from_secs(entry.ttl_secs) {
                    false
                } else {
                    entry.hit_guards.iter().all(|(path, expected_mtime, expected_size)| {
                        match fs::symlink_metadata(path) {
                            Ok(m) => {
                                !m.file_type().is_symlink()
                                    && m.is_file()
                                    && mtime_ms(&m) == *expected_mtime
                                    && m.len() == *expected_size
                                    && fs::canonicalize(path)
                                        .map(|c| c == Path::new(path))
                                        .unwrap_or(false)
                            }
                            Err(_) => false,
                        }
                    })
                }
            }
            None => return None,
        };
        if !valid {
            self.entries.remove(key);
            return None;
        }
        self.clock = self.clock.wrapping_add(1);
        let clk = self.clock;
        let entry = self.entries.get_mut(key)?;
        entry.last_used = clk;
        Some(entry.result.clone())
    }

    pub(super) fn insert(&mut self, key: QueryCacheKey, result: RetrievalResult, hit_guards: Vec<(String, u64, u64)>) {
        if self.entries.len() >= QUERY_CACHE_CAPACITY && !self.entries.contains_key(&key) {
            if let Some(evict_key) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&evict_key);
            }
        }
        self.clock = self.clock.wrapping_add(1);
        let ttl_secs = if result.hits.is_empty() {
            QUERY_CACHE_EMPTY_TTL_SECS
        } else {
            QUERY_CACHE_TTL_SECS
        };
        self.entries.insert(
            key,
            QueryCacheEntry {
                result,
                hit_guards,
                inserted_at: Instant::now(),
                last_used: self.clock,
                ttl_secs,
            },
        );
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
    }
}

pub struct KnowledgeState {
    pub manifest_lock: Arc<Mutex<()>>,
    pub feedback_lock: Mutex<()>,
    pub active_syncs: Mutex<HashSet<String>>,
    pub cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub index_cache: Arc<Mutex<HashMap<String, Arc<CachedBaseIndex>>>>,
    pub vector_cache: Arc<Mutex<HashMap<String, Arc<VectorIndex>>>>,
    pub query_cache: Arc<Mutex<QueryResultCache>>,
    pub feedback_version: Arc<AtomicU64>,
}

impl Default for KnowledgeState {
    fn default() -> Self {
        Self {
            manifest_lock: Arc::new(Mutex::new(())),
            feedback_lock: Mutex::new(()),
            active_syncs: Mutex::new(HashSet::new()),
            cancels: Mutex::new(HashMap::new()),
            index_cache: Arc::new(Mutex::new(HashMap::new())),
            vector_cache: Arc::new(Mutex::new(HashMap::new())),
            query_cache: Arc::new(Mutex::new(QueryResultCache::default())),
            feedback_version: Arc::new(AtomicU64::new(0)),
        }
    }
}

pub(super) fn default_retrieval_mode() -> String {
    "bm25".to_string()
}

pub(super) fn invalidate_query_cache(state: &KnowledgeState) {
    if let Ok(mut qcache) = state.query_cache.lock() {
        qcache.clear();
    }
}

pub(super) fn default_usage_status() -> String {
    "enabled".to_string()
}

pub(super) fn default_profile() -> String {
    "general".to_string()
}

pub(super) fn normalize_profile(p: Option<&str>) -> String {
    match p.map(|s| s.trim().to_lowercase()).as_deref() {
        Some("tech") => "tech".to_string(),
        Some("work") => "work".to_string(),
        Some("memory") => "memory".to_string(),
        _ => "general".to_string(),
    }
}
