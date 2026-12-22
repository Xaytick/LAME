// LAME 本地知识库核心模块（阶段 1：只读源文件、显式范围、快照代际发布）。
//
// 设计边界：
// - 只读用户源文件，绝不修改/移动/删除任何原始文档。
// - 派生索引保存在 app_data_dir()/knowledge/，按代际原子写入与切换。
// - 每次导入、检索、回链都重新校验 SourceScope 与规范化路径，拒绝符号链接逃逸。

mod chunking;
mod commands;
mod index;
mod query;
mod storage;
mod sync;
mod types;
mod vectors;

#[cfg(test)]
mod tests;

// Include the Tauri command macros alongside knowledge_relocate_scopes and the other handlers.
pub use commands::*;
pub use types::KnowledgeState;

const KNOWLEDGE_DIR: &str = "knowledge";
const MAX_FILE_BYTES: u64 = 1024 * 1024; // 1 MB 单文件上限
const MAX_FILES_PER_BASE: usize = 2000; // 单库文件数上限
const MAX_TOTAL_TEXT_BYTES: usize = 30 * 1024 * 1024; // 30 MB 单库累计文本上限
const MAX_DIR_DEPTH: usize = 24;
const MAX_CHUNK_CHARS: usize = 1100;
const MAX_CHUNK_LINES: usize = 48;
const CHUNK_OVERLAP_LINES: usize = 6;
const MIN_HIT_SCORE: f64 = 1.5;
const ENABLE_CJK_SINGLE_FALLBACK: bool = false;
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;
const BM25_DELTA: f64 = 0.5;
const RRF_K: f64 = 60.0;
const MIN_SEMANTIC_SIM: f32 = 0.35;
const HYBRID_SEMANTIC_ONLY_MIN_SIM: f32 = 0.50;
const HYBRID_PURE_SEMANTIC_MIN_SIM: f32 = 0.42;
const HYBRID_SEMANTIC_REL_RATIO: f32 = 0.72;
const HYBRID_PURE_SEMANTIC_REL_RATIO: f32 = 0.68;
const HYBRID_LEXICAL_ONLY_REL_RATIO: f64 = 0.25;
const RERANK_MIN_PROB_SCORE: f64 = 0.08;
const RERANK_SEMANTIC_ONLY_FLOOR: f64 = 0.12;
const RERANK_STRONG_TOP_SCORE: f64 = 0.45;
const RERANK_RELATIVE_RATIO: f64 = 0.18;
const SNAPSHOT_SCHEMA_VERSION: u32 = 4;
const VECTOR_BIN_MAGIC: &[u8; 8] = b"LAMEVEC2";
const MAX_VECTOR_DIM: usize = 65_536;
const MAX_VECTOR_COUNT: usize = 1_000_000;
const QUERY_CACHE_CAPACITY: usize = 64;
const QUERY_CACHE_TTL_SECS: u64 = 120;
const QUERY_CACHE_EMPTY_TTL_SECS: u64 = 30;
const PARALLEL_SYNC_THRESHOLD: usize = 8;

// 只用于弱匹配护栏：这些词本身不足以证明片段与问题相关。
const STOPWORDS: &[&str] = &[
    "的", "了", "是", "在", "我", "有", "和", "就", "不", "人", "都", "一", "个", "上", "也",
    "很", "到", "说", "要", "去", "你", "会", "着", "没", "看", "好", "自", "己", "这", "那",
    "与", "等", "及", "或", "一个", "什么", "怎么", "可以", "是否", "如何", "为什么", "哪些",
    "请问", "一下", "介绍", "说明", "the", "and", "for", "with",
    "this", "that", "not", "you", "are", "was", "were", "from", "have", "has", "had",
];

const TEXT_EXTENSIONS: &[&str] = &[
    "md", "markdown", "mdown", "mkd", "txt", "json", "yaml", "yml", "js", "mjs", "cjs", "ts",
    "tsx", "jsx", "css", "html", "htm", "xml", "csv", "log", "ini", "conf", "toml", "sql", "sh",
    "py", "rs", "go", "java", "c", "h", "cpp", "hpp", "rb", "php", "swift", "kt", "scala", "vue",
    "svelte",
];
