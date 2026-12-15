use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use super::query::ScoredCandidate;
use super::storage::{feedback_delta, load_snapshot};
use super::types::{
    BaseSnapshot, CachedBaseIndex, FeedbackStore, KnowledgeChunk, KnowledgeSourceRecord,
    Posting, SourceMetaLower,
};
use super::{
    BM25_B, BM25_DELTA, BM25_K1, ENABLE_CJK_SINGLE_FALLBACK, MIN_HIT_SCORE, STOPWORDS,
};

// ---------------------------------------------------------------- 轻量文本检索（倒排索引 + BM25+）

#[inline]
pub(super) const fn is_cjk_char(ch: char) -> bool {
    let cp = ch as u32;
    cp >= 0x4E00 && cp <= 0x9FFF
}

#[inline]
pub(super) const fn is_cjk_stop_char(ch: char) -> bool {
    matches!(
        ch,
        '的' | '了' | '是' | '在' | '我' | '有' | '和' | '就' | '不' | '人' | '都' | '一' | '个'
            | '上' | '也' | '很' | '到' | '说' | '要' | '去' | '你' | '会' | '着' | '没' | '看'
            | '好' | '自' | '己' | '这' | '那' | '与' | '等' | '及' | '或'
    )
}

fn stopword_set() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| STOPWORDS.iter().copied().collect())
}

#[inline]
pub(super) fn is_stop_str(s: &str) -> bool {
    stopword_set().contains(s)
}

/// 单遍零拷贝字段分词扫描器：
/// - 严格保持与 `tokenize_query` / `count_term_matches` 一致的 ASCII 词边界（`[a-z0-9_-]` 完整词）与中文二元组规则；
/// - 相同单字连写（如“天天天”）按非重叠计数，与 `str::matches(term)` 语义完全等价。
pub(super) fn scan_field_tokens(lower: &str, mut on_token: impl FnMut(&str)) {
    let mut ascii_start: Option<usize> = None;
    let mut prev_cjk: Option<char> = None;
    let mut prev_same_pair_consumed = false;
    let mut cjk_buf = [0u8; 8];

    for (idx, ch) in lower.char_indices() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            prev_cjk = None;
            prev_same_pair_consumed = false;
            if ascii_start.is_none() {
                ascii_start = Some(idx);
            }
        } else if is_cjk_char(ch) {
            if let Some(start) = ascii_start.take() {
                let word = &lower[start..idx];
                if word.len() >= 2 && !is_stop_str(word) {
                    on_token(word);
                }
            }
            if is_cjk_stop_char(ch) {
                prev_cjk = None;
                prev_same_pair_consumed = false;
            } else {
                if let Some(prev) = prev_cjk {
                    if prev == ch && prev_same_pair_consumed {
                        prev_same_pair_consumed = false;
                    } else {
                        let l1 = prev.encode_utf8(&mut cjk_buf[..4]).len();
                        let l2 = ch.encode_utf8(&mut cjk_buf[l1..l1 + 4]).len();
                        if let Ok(bg) = std::str::from_utf8(&cjk_buf[..l1 + l2]) {
                            if !is_stop_str(bg) {
                                on_token(bg);
                            }
                        }
                        prev_same_pair_consumed = prev == ch;
                    }
                }
                prev_cjk = Some(ch);
            }
        } else {
            if let Some(start) = ascii_start.take() {
                let word = &lower[start..idx];
                if word.len() >= 2 && !is_stop_str(word) {
                    on_token(word);
                }
            }
            prev_cjk = None;
            prev_same_pair_consumed = false;
        }
    }
    if let Some(start) = ascii_start {
        let word = &lower[start..];
        if word.len() >= 2 && !is_stop_str(word) {
            on_token(word);
        }
    }
}

pub(super) fn tokenize_query(q: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let lower = q.to_lowercase();
    scan_field_tokens(&lower, |tok| {
        if !seen.contains(tok) {
            let owned = tok.to_string();
            seen.insert(owned.clone());
            terms.push(owned);
        }
    });
    if ENABLE_CJK_SINGLE_FALLBACK && terms.is_empty() {
        for ch in lower.chars() {
            if is_cjk_char(ch) && !is_cjk_stop_char(ch) {
                let s = ch.to_string();
                if seen.insert(s.clone()) {
                    terms.push(s);
                }
            }
        }
    }
    terms
}

fn count_term_matches(haystack: &str, term: &str, cap: usize) -> usize {
    if term.is_empty() || cap == 0 {
        return 0;
    }
    if !term.is_ascii() {
        return haystack.matches(term).count().min(cap);
    }
    let bytes = haystack.as_bytes();
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    let mut count = 0usize;
    for (idx, _) in haystack.match_indices(term) {
        let before_ok = idx == 0 || !is_word(bytes[idx - 1]);
        let after_idx = idx + term.len();
        let after_ok = after_idx >= bytes.len() || !is_word(bytes[after_idx]);
        if before_ok && after_ok {
            count += 1;
            if count >= cap {
                break;
            }
        }
    }
    count
}

#[cfg(test)]
pub(super) fn score_chunk(query_lower: &str, terms: &[String], chunk: &KnowledgeChunk, title: &str) -> (f64, Vec<String>) {
    let text_lower = chunk.text.to_lowercase();
    let heading_lower = chunk.heading_path.to_lowercase();
    let title_lower = title.to_lowercase();

    let mut score = 0.0;
    if query_lower.chars().count() >= 3 && count_term_matches(&text_lower, query_lower, 1) > 0 {
        score += 8.0;
    }
    if query_lower.chars().count() >= 3
        && (count_term_matches(&heading_lower, query_lower, 1) > 0
            || count_term_matches(&title_lower, query_lower, 1) > 0)
    {
        score += 6.0;
    }
    let mut matched: Vec<String> = Vec::new();
    for term in terms {
        let len_weight = if term.chars().count() >= 2 { 2.2 } else { 0.45 };
        let body_hits = count_term_matches(&text_lower, term, 5);
        let head_hits = count_term_matches(&heading_lower, term, 2);
        let title_hits = count_term_matches(&title_lower, term, 2);
        if body_hits > 0 || head_hits > 0 || title_hits > 0 {
            matched.push(term.clone());
            score += (body_hits as f64) * len_weight + (head_hits as f64) * 3.0 + (title_hits as f64) * 2.5;
        }
    }
    if matched.len() > 1 {
        score += (matched.len() as f64) * 1.1;
    }
    (score, matched)
}

fn build_cached_index_from_snapshot(generation: u64, snapshot: BaseSnapshot) -> CachedBaseIndex {
    let n_sources = snapshot.sources.len();
    let n_chunks = snapshot.chunks.len();

    let mut src_id_to_idx: HashMap<&str, usize> = HashMap::with_capacity(n_sources);
    let mut source_meta_lower: Vec<SourceMetaLower> = Vec::with_capacity(n_sources);
    let mut tag_to_sources: HashMap<String, Vec<usize>> = HashMap::new();

    // 预分词每个源文件的标题/别名/标签，避免按片段重复扫描源元数据
    #[derive(Default, Clone, Copy)]
    struct SrcFieldTf {
        title: u8,
        alias: u8,
        tag: u8,
    }
    let mut source_meta_tfs: Vec<HashMap<String, SrcFieldTf>> = Vec::with_capacity(n_sources);

    // 用于 O(N_sources + N_links) 构建库内互链图
    let mut suffix_to_sources: HashMap<String, Vec<usize>> = HashMap::with_capacity(n_sources * 2);
    let mut stem_to_sources: HashMap<String, Vec<usize>> = HashMap::with_capacity(n_sources);

    for (sidx, src) in snapshot.sources.iter().enumerate() {
        src_id_to_idx.insert(src.id.as_str(), sidx);

        let disp_lower = src.display_name.to_lowercase();
        suffix_to_sources.entry(disp_lower.clone()).or_default().push(sidx);
        let mut rest = disp_lower.as_str();
        while let Some(pos) = rest.find('/') {
            rest = &rest[pos + 1..];
            if !rest.is_empty() {
                suffix_to_sources.entry(rest.to_string()).or_default().push(sidx);
            }
        }
        if let Some(stem) = Path::new(&src.display_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.to_lowercase())
        {
            if !stem.is_empty() {
                stem_to_sources.entry(stem).or_default().push(sidx);
            }
        }

        let mut title_meta = disp_lower;
        if !src.doc_title.is_empty() {
            title_meta.push(' ');
            title_meta.push_str(&src.doc_title.to_lowercase());
        }
        let aliases_exact: Vec<String> = src
            .aliases
            .iter()
            .map(|a| a.trim().to_lowercase())
            .filter(|a| !a.is_empty())
            .collect();
        let aliases_lower = aliases_exact.join(" ");

        let tags_exact: Vec<String> = src
            .tags
            .iter()
            .map(|t| t.trim().to_lowercase())
            .filter(|t| !t.is_empty())
            .collect();
        for t in &tags_exact {
            tag_to_sources.entry(t.clone()).or_default().push(sidx);
        }
        let tags_lower = src
            .tags
            .iter()
            .chain(src.path_tags.iter())
            .map(|t| t.to_lowercase())
            .collect::<Vec<_>>()
            .join(" ");

        let mut s_tfs: HashMap<String, SrcFieldTf> = HashMap::new();
        scan_field_tokens(&title_meta, |tok| {
            if let Some(e) = s_tfs.get_mut(tok) {
                e.title = e.title.saturating_add(1).min(2);
            } else {
                s_tfs.insert(tok.to_string(), SrcFieldTf { title: 1, alias: 0, tag: 0 });
            }
        });
        if !aliases_lower.is_empty() {
            scan_field_tokens(&aliases_lower, |tok| {
                if let Some(e) = s_tfs.get_mut(tok) {
                    e.alias = e.alias.saturating_add(1).min(2);
                } else {
                    s_tfs.insert(tok.to_string(), SrcFieldTf { title: 0, alias: 1, tag: 0 });
                }
            });
        }
        if !tags_lower.is_empty() {
            scan_field_tokens(&tags_lower, |tok| {
                if let Some(e) = s_tfs.get_mut(tok) {
                    e.tag = e.tag.saturating_add(1).min(2);
                } else {
                    s_tfs.insert(tok.to_string(), SrcFieldTf { title: 0, alias: 0, tag: 1 });
                }
            });
        }

        source_meta_lower.push(SourceMetaLower {
            title_meta,
            aliases_lower,
            aliases_exact,
            tags_lower,
            tags_exact,
        });
        source_meta_tfs.push(s_tfs);
    }

    // 双向互链邻接表
    let mut linked_sets: Vec<HashSet<usize>> = vec![HashSet::new(); n_sources];
    for (sidx, src) in snapshot.sources.iter().enumerate() {
        for link in &src.links {
            let l = link.trim().to_lowercase();
            if l.is_empty() {
                continue;
            }
            if let Some(targets) = suffix_to_sources.get(&l) {
                for &t in targets {
                    if t != sidx {
                        linked_sets[sidx].insert(t);
                        linked_sets[t].insert(sidx);
                    }
                }
            }
            if let Some(targets) = stem_to_sources.get(&l) {
                for &t in targets {
                    if t != sidx {
                        linked_sets[sidx].insert(t);
                        linked_sets[t].insert(sidx);
                    }
                }
            }
            if let Some(link_stem) = Path::new(&l)
                .file_stem()
                .and_then(|s| s.to_str())
                .map(|s| s.to_lowercase())
            {
                if !link_stem.is_empty() && link_stem != l {
                    if let Some(targets) = stem_to_sources.get(&link_stem) {
                        for &t in targets {
                            if t != sidx {
                                linked_sets[sidx].insert(t);
                                linked_sets[t].insert(sidx);
                            }
                        }
                    }
                }
            }
        }
    }
    let linked_sources: Vec<Vec<usize>> = linked_sets
        .into_iter()
        .map(|set| {
            let mut v: Vec<usize> = set.into_iter().collect();
            v.sort_unstable();
            v
        })
        .collect();

    let mut postings: HashMap<String, Vec<Posting>> = HashMap::with_capacity(n_chunks * 8);
    let mut chunk_lens: Vec<usize> = Vec::with_capacity(n_chunks);
    let mut chunk_source_idx: Vec<usize> = Vec::with_capacity(n_chunks);
    let mut chunk_id_to_idx: HashMap<String, usize> = HashMap::with_capacity(n_chunks);
    let mut source_to_chunks: Vec<Vec<usize>> = vec![Vec::new(); n_sources];
    let mut chunk_text_lower: Vec<String> = Vec::with_capacity(n_chunks);
    let mut chunk_heading_lower: Vec<String> = Vec::with_capacity(n_chunks);

    // 复用每片段词频表，避免循环内反复分配 HashMap
    let mut chunk_tf: HashMap<String, (u8, u8)> = HashMap::with_capacity(128);
    let mut total_len = 0usize;

    for (cidx, ck) in snapshot.chunks.iter().enumerate() {
        let len = ck.text.chars().count().max(1);
        chunk_lens.push(len);
        total_len += len;
        chunk_id_to_idx.insert(ck.chunk_id.clone(), cidx);

        let sidx = src_id_to_idx.get(ck.source_id.as_str()).copied().unwrap_or(usize::MAX);
        chunk_source_idx.push(sidx);
        if sidx < n_sources {
            source_to_chunks[sidx].push(cidx);
        }

        let t_low = ck.text.to_lowercase();
        let h_low = ck.heading_path.to_lowercase();

        chunk_tf.clear();
        scan_field_tokens(&t_low, |tok| {
            if let Some(cnt) = chunk_tf.get_mut(tok) {
                cnt.0 = cnt.0.saturating_add(1).min(6);
            } else {
                chunk_tf.insert(tok.to_string(), (1, 0));
            }
        });
        if !h_low.is_empty() {
            scan_field_tokens(&h_low, |tok| {
                if let Some(cnt) = chunk_tf.get_mut(tok) {
                    cnt.1 = cnt.1.saturating_add(1).min(2);
                } else {
                    chunk_tf.insert(tok.to_string(), (0, 1));
                }
            });
        }

        let src_tfs_opt = (sidx < n_sources).then(|| &source_meta_tfs[sidx]);
        let cidx_u32 = cidx as u32;

        // 1) 正文/标题命中的词项（合并源元数据词频）
        for (term, (body_tf, head_tf)) in chunk_tf.drain() {
            let stf = src_tfs_opt
                .and_then(|m| m.get(term.as_str()))
                .copied()
                .unwrap_or_default();
            let posting = Posting::new(cidx_u32, body_tf, head_tf, stf.title, stf.alias, stf.tag);
            postings.entry(term).or_default().push(posting);
        }

        // 2) 仅出现在源元数据（文件名/文档标题/别名/标签）中的词项
        if let Some(src_tfs) = src_tfs_opt {
            for (term, &stf) in src_tfs {
                let already_pushed = postings
                    .get(term.as_str())
                    .and_then(|v| v.last())
                    .map(|p| p.chunk_idx == cidx_u32)
                    .unwrap_or(false);
                if !already_pushed {
                    let posting = Posting::new(cidx_u32, 0, 0, stf.title, stf.alias, stf.tag);
                    if let Some(list) = postings.get_mut(term.as_str()) {
                        list.push(posting);
                    } else {
                        postings.insert(term.clone(), vec![posting]);
                    }
                }
            }
        }

        chunk_text_lower.push(t_low);
        chunk_heading_lower.push(h_low);
    }

    let avg_chunk_len = if chunk_lens.is_empty() {
        1.0
    } else {
        (total_len as f64 / chunk_lens.len() as f64).max(1.0)
    };
    let chunk_dl_norm: Vec<f64> = chunk_lens
        .iter()
        .map(|&len| 1.0 - BM25_B + BM25_B * (len as f64 / avg_chunk_len))
        .collect();

    CachedBaseIndex {
        generation,
        snapshot,
        postings,
        avg_chunk_len,
        chunk_dl_norm,
        chunk_source_idx,
        chunk_id_to_idx,
        source_to_chunks,
        tag_to_sources,
        linked_sources,
        chunk_text_lower,
        chunk_heading_lower,
        source_meta_lower,
    }
}

pub(super) fn load_or_build_cached_index(
    root: &Path,
    base_id: &str,
    generation: u64,
    cache: Option<&Mutex<HashMap<String, Arc<CachedBaseIndex>>>>,
) -> Result<Arc<CachedBaseIndex>, String> {
    if let Some(c) = cache {
        if let Ok(map) = c.lock() {
            if let Some(entry) = map.get(base_id) {
                if entry.generation == generation {
                    return Ok(Arc::clone(entry));
                }
            }
        }
    }
    let snapshot = load_snapshot(root, base_id, generation)?;
    let built = Arc::new(build_cached_index_from_snapshot(generation, snapshot));
    if let Some(c) = cache {
        if let Ok(mut map) = c.lock() {
            map.insert(base_id.to_string(), Arc::clone(&built));
        }
    }
    Ok(built)
}

fn find_first_term_pos(haystack: &str, term: &str) -> Option<usize> {
    if term.is_empty() {
        return None;
    }
    if !term.is_ascii() {
        return haystack.find(term);
    }
    let bytes = haystack.as_bytes();
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    for (idx, _) in haystack.match_indices(term) {
        let before_ok = idx == 0 || !is_word(bytes[idx - 1]);
        let after_idx = idx + term.len();
        let after_ok = after_idx >= bytes.len() || !is_word(bytes[after_idx]);
        if before_ok && after_ok {
            return Some(idx);
        }
    }
    None
}

/// 基于内存倒排索引的 BM25+ 检索：仅访问包含查询词项的片段，复杂度 O(sum(df_t))，
/// 严格保留精确短语加权、中文二元组与 ASCII 词边界，同时叠加 frontmatter 别名/标签加权与标题邻近度。
pub(super) fn score_base_inverted(
    cached: &CachedBaseIndex,
    source_status: &[Option<&'static str>],
    q_lower: &str,
    terms: &[String],
    profile: &str,
    query_now_ms: u64,
    feedback: &FeedbackStore,
    base_idx: usize,
    out: &mut Vec<ScoredCandidate>,
) {
    let total_docs = cached.snapshot.chunks.len();
    if total_docs == 0 || terms.is_empty() {
        return;
    }

    let (w_head, w_title, w_alias, w_tag) = match profile {
        "tech" => (2.8, 2.5, 3.6, 3.0),
        "memory" => (3.0, 2.5, 3.6, 3.4),
        _ => (2.5, 2.2, 3.4, 3.0),
    };
    let n_docs = total_docs as f64;

    struct ChunkAccum {
        chunk_idx: usize,
        score: f64,
        matched_mask: u64,
        extra_terms: Vec<usize>,
        matched_count: usize,
        head_matched_count: usize,
    }

    let mut slot_map: Vec<u32> = vec![u32::MAX; total_docs];
    let mut touched: Vec<ChunkAccum> = Vec::new();

    for (term_idx, term) in terms.iter().enumerate() {
        let Some(plist) = cached.postings.get(term.as_str()) else {
            continue;
        };
        let df = plist.len().min(total_docs) as f64;
        let idf = (((n_docs - df + 0.5) / (df + 0.5)) + 1.0).ln().max(0.5);

        for &p in plist {
            let cidx = p.chunk_idx as usize;
            let sidx = cached.chunk_source_idx[cidx];
            if sidx >= source_status.len() || source_status[sidx].is_none() {
                continue;
            }
            let tf = (p.body_tf as f64)
                + (p.head_tf as f64) * w_head
                + (p.title_tf() as f64) * w_title
                + (p.alias_tf() as f64) * w_alias
                + (p.tag_tf as f64) * w_tag;
            if tf <= 0.0 {
                continue;
            }
            let dl_norm = cached.chunk_dl_norm[cidx];
            let term_score = idf * (((tf * (BM25_K1 + 1.0)) / (tf + BM25_K1 * dl_norm)) + BM25_DELTA);

            let slot = slot_map[cidx];
            let acc = if slot == u32::MAX {
                let new_slot = touched.len();
                slot_map[cidx] = new_slot as u32;
                touched.push(ChunkAccum {
                    chunk_idx: cidx,
                    score: 0.0,
                    matched_mask: 0,
                    extra_terms: Vec::new(),
                    matched_count: 0,
                    head_matched_count: 0,
                });
                &mut touched[new_slot]
            } else {
                &mut touched[slot as usize]
            };

            acc.score += term_score;
            acc.matched_count += 1;
            if p.head_tf > 0 {
                acc.head_matched_count += 1;
            }
            if term_idx < 64 {
                acc.matched_mask |= 1u64 << term_idx;
            } else {
                acc.extra_terms.push(term_idx);
            }
        }
    }

    if touched.is_empty() {
        return;
    }

    let q_char_len = q_lower.chars().count();
    let mut src_meta_bonus_cache: Vec<Option<(bool, f64)>> = vec![None; cached.snapshot.sources.len()];

    for acc in touched {
        let cidx = acc.chunk_idx;
        let sidx = cached.chunk_source_idx[cidx];
        let Some(freshness) = source_status.get(sidx).copied().flatten() else {
            continue;
        };
        let ck = &cached.snapshot.chunks[cidx];
        let src = &cached.snapshot.sources[sidx];
        let text_lower = &cached.chunk_text_lower[cidx];
        let heading_lower = &cached.chunk_heading_lower[cidx];

        let (src_phrase_in_meta, src_alias_tag_bonus) = if let Some(cached_val) = src_meta_bonus_cache[sidx] {
            cached_val
        } else {
            let sm = &cached.source_meta_lower[sidx];
            let phrase_meta = q_char_len >= 3
                && (count_term_matches(&sm.title_meta, q_lower, 1) > 0
                    || (!sm.aliases_lower.is_empty() && count_term_matches(&sm.aliases_lower, q_lower, 1) > 0)
                    || (!sm.tags_lower.is_empty() && count_term_matches(&sm.tags_lower, q_lower, 1) > 0));

            let mut bonus = 0.0f64;
            if q_char_len >= 2
                && sm
                    .aliases_exact
                    .iter()
                    .any(|a| a == q_lower || count_term_matches(a, q_lower, 1) > 0)
            {
                bonus += 3.5;
            }
            if !sm.tags_exact.is_empty() {
                let mut tag_bonus = 0.0f64;
                if q_char_len >= 2 && sm.tags_exact.iter().any(|t| t == q_lower) {
                    tag_bonus += 2.5;
                } else {
                    for term in terms {
                        if sm.tags_exact.iter().any(|t| t == term) {
                            tag_bonus += 1.5;
                            if tag_bonus >= 3.0 {
                                break;
                            }
                        }
                    }
                }
                bonus += tag_bonus.min(3.5);
            }
            src_meta_bonus_cache[sidx] = Some((phrase_meta, bonus));
            (phrase_meta, bonus)
        };

        let mut s = acc.score + src_alias_tag_bonus;
        if q_char_len >= 3 {
            if count_term_matches(text_lower, q_lower, 1) > 0 {
                s += 6.0;
            }
            if src_phrase_in_meta || count_term_matches(heading_lower, q_lower, 1) > 0 {
                s += 4.5;
            }
        }
        if acc.matched_count > 1 {
            s += (acc.matched_count as f64) * 0.9;
        }

        // 标题多词覆盖与正文词距邻近度加权（仅在已命中的候选片段上计算，开销极低）
        if terms.len() >= 2 && acc.head_matched_count >= 2 {
            s += 1.6 * (acc.head_matched_count as f64 / terms.len() as f64);
        }
        if acc.matched_count >= 2 {
            let mut min_pos = usize::MAX;
            let mut max_pos = 0usize;
            let mut body_found = 0usize;
            let mut mask = acc.matched_mask;
            while mask != 0 && body_found < 8 {
                let bit = mask.trailing_zeros() as usize;
                mask &= mask - 1;
                if let Some(pos) = find_first_term_pos(text_lower, &terms[bit]) {
                    min_pos = min_pos.min(pos);
                    max_pos = max_pos.max(pos);
                    body_found += 1;
                }
            }
            if body_found >= 2 {
                let span = max_pos.saturating_sub(min_pos);
                if span <= 160 {
                    s += 1.2;
                } else if span <= 320 {
                    s += 0.6;
                }
                if min_pos <= 160 {
                    s += 0.4;
                }
            }
        }

        if profile == "work" {
            s += recency_boost(src.mtime, query_now_ms);
        }
        s += feedback_delta(feedback, &ck.note_id);

        if s >= MIN_HIT_SCORE {
            let mut matched = Vec::with_capacity(acc.matched_count);
            let mut mask = acc.matched_mask;
            while mask != 0 {
                let bit = mask.trailing_zeros() as usize;
                mask &= mask - 1;
                matched.push(terms[bit].clone());
            }
            for &extra in &acc.extra_terms {
                matched.push(terms[extra].clone());
            }
            out.push(ScoredCandidate {
                score: s,
                bm25_score: s,
                vec_sim: 0.0,
                matched,
                base_idx,
                chunk_idx: cidx,
                freshness: freshness.to_string(),
            });
        }
    }
}

pub(super) fn recency_boost(mtime_ms: u64, now_ms_val: u64) -> f64 {
    if mtime_ms == 0 {
        return 0.0;
    }
    if now_ms_val <= mtime_ms {
        return 0.9;
    }
    let age_days = (now_ms_val - mtime_ms) / 86_400_000;
    if age_days <= 7 {
        0.9
    } else if age_days <= 30 {
        0.5
    } else if age_days <= 90 {
        0.2
    } else {
        0.0
    }
}

#[cfg(test)]
pub(super) fn score_chunk_bm25(
    query_lower: &str,
    terms: &[String],
    text_lower: &str,
    heading_lower: &str,
    title_meta: &str,
    tags_lower: &str,
    chunk_len: usize,
    avg_chunk_len: f64,
    total_docs: usize,
    doc_freq: &HashMap<String, usize>,
    profile: &str,
) -> (f64, Vec<String>) {
    let mut score = 0.0;
    if query_lower.chars().count() >= 3 && count_term_matches(text_lower, query_lower, 1) > 0 {
        score += 6.0;
    }
    if query_lower.chars().count() >= 3
        && (count_term_matches(heading_lower, query_lower, 1) > 0
            || count_term_matches(title_meta, query_lower, 1) > 0
            || count_term_matches(tags_lower, query_lower, 1) > 0)
    {
        score += 4.5;
    }

    let (w_head, w_title, w_tag) = match profile {
        "tech" => (2.8, 2.5, 2.8),
        "memory" => (3.0, 2.5, 3.2),
        _ => (2.5, 2.2, 2.8),
    };
    let n_docs = total_docs.max(1) as f64;
    let dl_norm = 1.0 - BM25_B + BM25_B * (chunk_len as f64 / avg_chunk_len.max(1.0));
    let mut matched: Vec<String> = Vec::new();
    for term in terms {
        let body_hits = count_term_matches(text_lower, term, 6);
        let head_hits = count_term_matches(heading_lower, term, 2);
        let title_hits = count_term_matches(title_meta, term, 2);
        let tag_hits = count_term_matches(tags_lower, term, 2);
        let tf = body_hits as f64
            + (head_hits as f64) * w_head
            + (title_hits as f64) * w_title
            + (tag_hits as f64) * w_tag;
        if tf > 0.0 {
            let df = (*doc_freq.get(term).unwrap_or(&0)).min(total_docs) as f64;
            let idf = (((n_docs - df + 0.5) / (df + 0.5)) + 1.0).ln().max(0.5);
            let term_score = idf * (((tf * (BM25_K1 + 1.0)) / (tf + BM25_K1 * dl_norm)) + BM25_DELTA);
            matched.push(term.clone());
            score += term_score;
        }
    }
    if matched.len() > 1 {
        score += (matched.len() as f64) * 0.9;
    }
    (score, matched)
}
pub(super) fn fuse_rrf(bm25_ids: &[String], vec_ids: &[String], k: f64) -> HashMap<String, f64> {
    let mut scores: HashMap<String, f64> = HashMap::new();
    for (rank, id) in bm25_ids.iter().enumerate() {
        *scores.entry(id.clone()).or_insert(0.0) += 1.0 / (k + (rank + 1) as f64);
    }
    for (rank, id) in vec_ids.iter().enumerate() {
        *scores.entry(id.clone()).or_insert(0.0) += 1.0 / (k + (rank + 1) as f64);
    }
    scores
}

pub(super) fn build_contextual_excerpt(chunks: &[KnowledgeChunk], chunk_idx: usize, max_chars: usize) -> String {
    let Some(cur) = chunks.get(chunk_idx) else {
        return String::new();
    };
    let base = cur.text.trim();
    if base.chars().count() >= 420 {
        return build_excerpt(base, max_chars);
    }
    let mut parts: Vec<String> = Vec::new();
    if chunk_idx > 0 {
        let prev = &chunks[chunk_idx - 1];
        if prev.source_id == cur.source_id && prev.heading_path == cur.heading_path {
            let prev_tail = build_tail_excerpt(prev.text.trim(), 180);
            if !prev_tail.is_empty() {
                parts.push(prev_tail);
            }
        }
    }
    parts.push(base.to_string());
    if chunk_idx + 1 < chunks.len() {
        let next = &chunks[chunk_idx + 1];
        if next.source_id == cur.source_id && next.heading_path == cur.heading_path {
            let next_head = build_excerpt(next.text.trim(), 180);
            if !next_head.is_empty() {
                parts.push(next_head);
            }
        }
    }
    build_excerpt(&parts.join("\n…\n"), max_chars)
}

fn source_matches_link(src: &KnowledgeSourceRecord, link: &str) -> bool {
    let l = link.trim().to_lowercase();
    if l.is_empty() {
        return false;
    }
    let disp = src.display_name.to_lowercase();
    let stem = Path::new(&src.display_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    let link_stem = Path::new(&l)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    disp == l || disp.ends_with(&format!("/{}", l)) || (!stem.is_empty() && (stem == l || stem == link_stem))
}

pub(super) fn sources_linked(a: &KnowledgeSourceRecord, b: &KnowledgeSourceRecord) -> bool {
    if a.id == b.id {
        return false;
    }
    a.links.iter().any(|l| source_matches_link(b, l)) || b.links.iter().any(|l| source_matches_link(a, l))
}

pub(super) fn build_excerpt(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= max_chars {
        return trimmed.to_string();
    }
    let min_cut = (max_chars * 3) / 4;
    let mut cut = max_chars;
    let mut nl_cut = None;
    let mut punct_cut = None;
    for idx in (min_cut..max_chars).rev() {
        let ch = chars[idx];
        if ch == '\n' && nl_cut.is_none() {
            nl_cut = Some(idx);
            break;
        }
        if matches!(ch, '。' | '！' | '？' | '.' | '!' | '?' | ';' | '；') && punct_cut.is_none() {
            punct_cut = Some(idx + 1);
        }
    }
    if let Some(i) = nl_cut.or(punct_cut) {
        if i > 0 {
            cut = i;
        }
    }
    let mut head: String = chars[..cut].iter().collect::<String>().trim_end().to_string();
    let fence_count = head
        .lines()
        .filter(|l| l.trim_start().starts_with("```"))
        .count();
    if fence_count % 2 == 1 {
        head.push_str("\n```");
    }
    format!("{}\n…", head)
}

pub(super) fn build_tail_excerpt(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= max_chars {
        return trimmed.to_string();
    }
    let start = chars.len() - max_chars;
    let search_end = (start + max_chars / 4).min(chars.len());
    let mut cut = start;
    for idx in start..search_end {
        if chars[idx] == '\n' && idx + 1 < chars.len() {
            cut = idx + 1;
            break;
        }
    }
    let tail: String = chars[cut..].iter().collect::<String>().trim_start().to_string();
    format!("…\n{}", tail)
}
