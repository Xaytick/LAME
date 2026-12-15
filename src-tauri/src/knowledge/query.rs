use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use super::chunking::push_unique_capped;
use super::index::{
    build_contextual_excerpt, build_excerpt, fuse_rrf, load_or_build_cached_index,
    score_base_inverted, sources_linked, tokenize_query,
};
use super::storage::{
    bytes_hash, feedback_delta, is_symlink, knowledge_err, load_feedback, load_manifest,
    load_snapshot, mtime_ms, now_ms, path_authorized, short_hash, summary_from,
};
use super::types::{
    default_retrieval_mode, BaseSnapshot, CachedBaseIndex, InventoryChunk, InventoryHeading,
    InventorySource, KnowledgeChunk, KnowledgeHit, KnowledgeInventory, KnowledgeQueryInput,
    KnowledgeSourceRecord, RelatedHit, ResolveResult, RetrievalResult, SkippedSource,
};
use super::vectors::{dot_product_unit, load_cached_vector_index, normalized_vector, VectorIndex};
use super::{
    HYBRID_LEXICAL_ONLY_REL_RATIO, HYBRID_PURE_SEMANTIC_MIN_SIM, HYBRID_PURE_SEMANTIC_REL_RATIO,
    HYBRID_SEMANTIC_ONLY_MIN_SIM, HYBRID_SEMANTIC_REL_RATIO, MIN_HIT_SCORE, MIN_SEMANTIC_SIM,
    RERANK_MIN_PROB_SCORE, RERANK_RELATIVE_RATIO, RERANK_SEMANTIC_ONLY_FLOOR,
    RERANK_STRONG_TOP_SCORE, RRF_K,
};

#[cfg(test)]
pub(super) fn query_impl(
    root: &Path,
    input: &KnowledgeQueryInput,
    cancel: &AtomicBool,
) -> Result<RetrievalResult, String> {
    query_impl_with_index(root, input, cancel, None, None, None, None)
}

pub(super) struct LoadedBase {
    pub(super) base_id: String,
    pub(super) profile: String,
    pub(super) cached: Arc<CachedBaseIndex>,
    pub(super) source_status: Vec<Option<&'static str>>,
}

impl LoadedBase {
    #[inline]
    pub(super) fn source_for_chunk(&self, chunk_idx: usize) -> Option<(&KnowledgeSourceRecord, &'static str)> {
        let sidx = *self.cached.chunk_source_idx.get(chunk_idx)?;
        let freshness = self.source_status.get(sidx).copied().flatten()?;
        let src = self.cached.snapshot.sources.get(sidx)?;
        Some((src, freshness))
    }
}

pub(super) struct ScoredCandidate {
    pub(super) score: f64,
    pub(super) bm25_score: f64,
    pub(super) vec_sim: f32,
    pub(super) matched: Vec<String>,
    pub(super) base_idx: usize,
    pub(super) chunk_idx: usize,
    pub(super) freshness: String,
}

pub(super) struct RecallBundle {
    pub(super) trace_id: String,
    pub(super) started: Instant,
    pub(super) max_hits: usize,
    pub(super) char_budget: usize,
    pub(super) is_hybrid: bool,
    pub(super) loaded_bases: Vec<LoadedBase>,
    pub(super) candidates: Vec<ScoredCandidate>,
    pub(super) rerank_docs: Vec<String>,
    pub(super) skipped_sources: Vec<SkippedSource>,
    pub(super) warnings: Vec<String>,
}

pub(super) enum RecallOutcome {
    Early(RetrievalResult),
    Ready(RecallBundle),
}

pub(super) fn early_retrieval_result(status: &str, trace_id: String, started: Instant) -> RetrievalResult {
    RetrievalResult {
        status: status.into(),
        hits: Vec::new(),
        related_hits: Vec::new(),
        skipped_sources: Vec::new(),
        warnings: Vec::new(),
        trace_id,
        retrieval_mode: default_retrieval_mode(),
        cache_hit: false,
        elapsed_ms: started.elapsed().as_millis() as u64,
        rerank_used: false,
    }
}

fn is_semantic_only_candidate(c: &ScoredCandidate) -> bool {
    c.matched.len() == 1 && c.matched[0] == "语义相关"
}

/// 将 Cross-Encoder Rerank 分数应用到召回候选集：按交叉相关性重排，并在归一化 `[0, 1]` 区间内
/// 交叉剔除低相关纯语义误召回与强命中下的弱相关尾噪声；非归一化 logit 分数则只重排不做概率阈值剪枝。
pub(super) fn apply_rerank_scores(
    candidates: Vec<ScoredCandidate>,
    ranked: &[(usize, f64)],
) -> Vec<ScoredCandidate> {
    if candidates.is_empty() || ranked.is_empty() {
        return candidates;
    }
    let mut slots: Vec<Option<ScoredCandidate>> = candidates.into_iter().map(Some).collect();
    let mut reranked: Vec<ScoredCandidate> = Vec::with_capacity(ranked.len());
    for &(idx, score) in ranked {
        if !score.is_finite() {
            continue;
        }
        if let Some(slot) = slots.get_mut(idx) {
            if let Some(mut cand) = slot.take() {
                cand.score = score;
                reranked.push(cand);
            }
        }
    }
    if reranked.is_empty() {
        return slots.into_iter().flatten().collect();
    }
    reranked.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let top_score = reranked[0].score;
    let min_score = reranked.last().map(|c| c.score).unwrap_or(top_score);
    let is_prob_scale = top_score <= 1.001 && min_score >= -0.001;
    if is_prob_scale {
        // 1) 交叉校验纯向量命中：无词法交集且 Cross-Encoder 判定低相关，直接滤掉防语义幻觉
        reranked.retain(|c| !(is_semantic_only_candidate(c) && c.score < RERANK_SEMANTIC_ONLY_FLOOR));
        if reranked.is_empty() {
            return reranked;
        }
        // 2) 存在明确高相关主命中时，剪枝低分尾噪声
        let new_top = reranked[0].score;
        if new_top >= RERANK_STRONG_TOP_SCORE && reranked.len() > 1 {
            let floor = (new_top * RERANK_RELATIVE_RATIO).max(RERANK_MIN_PROB_SCORE);
            reranked.retain(|c| c.score >= floor);
        }
    }
    reranked
}

pub(super) fn recall_candidates(
    root: &Path,
    input: &KnowledgeQueryInput,
    cancel: &AtomicBool,
    cache: Option<&Mutex<HashMap<String, Arc<CachedBaseIndex>>>>,
    vector_cache: Option<&Mutex<HashMap<String, Arc<VectorIndex>>>>,
    query_vec: Option<(&str, &[f32])>,
    extra_warning: Option<String>,
    rerank_pool_limit: Option<usize>,
) -> Result<RecallOutcome, String> {
    let started = Instant::now();
    let trace_id = format!("tr-{}", &short_hash(&format!("{}:{}", input.query, now_ms()))[..14]);
    if cancel.load(Ordering::Relaxed) {
        return Ok(RecallOutcome::Early(early_retrieval_result("cancelled", trace_id, started)));
    }
    if input.base_ids.is_empty() || input.query.trim().is_empty() {
        return Ok(RecallOutcome::Early(early_retrieval_result("empty", trace_id, started)));
    }

    let manifest = load_manifest(root)?;
    let feedback = load_feedback(root).unwrap_or_default();
    let max_hits = input.max_hits.unwrap_or(6).clamp(1, 20);
    let q_lower = input.query.trim().to_lowercase();
    let terms = tokenize_query(&input.query);
    if terms.is_empty() && query_vec.is_none() {
        return Ok(RecallOutcome::Early(early_retrieval_result("empty", trace_id, started)));
    }

    // 查询向量一次性预单位化，后续所有候选片段仅做无开方点积
    let query_vec_unit: Option<(&str, Vec<f32>)> = query_vec.and_then(|(model, raw)| {
        let unit = normalized_vector(raw);
        let non_zero = unit.iter().any(|&x| x != 0.0);
        non_zero.then_some((model, unit))
    });

    let mut skipped_sources: Vec<SkippedSource> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    if let Some(w) = extra_warning {
        warnings.push(w);
    }

    let mut loaded_bases: Vec<LoadedBase> = Vec::new();
    let mut bm25_scored: Vec<ScoredCandidate> = Vec::new();
    let mut vec_scored: Vec<(f32, usize, usize, &'static str)> = Vec::new();
    let query_now_ms = now_ms();
    // 单次查询局部父目录规范路径缓存（绝不跨查询持久化，每次查询实时防符号链接逃逸）
    let mut parent_canon_cache: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();

    for bid in &input.base_ids {
        if cancel.load(Ordering::Relaxed) {
            return Ok(RecallOutcome::Early(early_retrieval_result("cancelled", trace_id, started)));
        }
        let Some(meta) = manifest.bases.iter().find(|b| b.id == *bid) else {
            warnings.push(format!("知识库不存在：{}", bid));
            continue;
        };
        if meta.usage_status != "enabled" {
            continue;
        }
        if meta.generation == 0 {
            warnings.push(format!("知识库「{}」尚未完成同步", meta.name));
            continue;
        }
        let cached = match load_or_build_cached_index(root, bid, meta.generation, cache) {
            Ok(s) => s,
            Err(_) => {
                warnings.push(format!("知识库「{}」索引异常，请重建", meta.name));
                continue;
            }
        };

        let mut source_status: Vec<Option<&'static str>> = vec![None; cached.snapshot.sources.len()];
        for (sidx, src) in cached.snapshot.sources.iter().enumerate() {
            let p = Path::new(&src.canonical_path);
            // 每次查询实时重检 Scope、符号链接与磁盘可用性
            let Ok(lmeta) = fs::symlink_metadata(p) else {
                skipped_sources.push(SkippedSource {
                    path: src.display_name.clone(),
                    reason: "SOURCE_UNAVAILABLE".into(),
                });
                continue;
            };
            if lmeta.file_type().is_symlink() || !lmeta.is_file() {
                skipped_sources.push(SkippedSource {
                    path: src.display_name.clone(),
                    reason: "SOURCE_UNAVAILABLE".into(),
                });
                continue;
            }
            let canon = if let (Some(parent), Some(fname)) = (p.parent(), p.file_name()) {
                let pcanon = parent_canon_cache
                    .entry(parent.to_path_buf())
                    .or_insert_with(|| fs::canonicalize(parent).ok());
                match pcanon {
                    Some(cp) if cp == parent => cp.join(fname),
                    _ => match fs::canonicalize(p) {
                        Ok(c) => c,
                        Err(_) => {
                            skipped_sources.push(SkippedSource {
                                path: src.display_name.clone(),
                                reason: "SOURCE_UNAVAILABLE".into(),
                            });
                            continue;
                        }
                    },
                }
            } else {
                match fs::canonicalize(p) {
                    Ok(c) => c,
                    Err(_) => {
                        skipped_sources.push(SkippedSource {
                            path: src.display_name.clone(),
                            reason: "SOURCE_UNAVAILABLE".into(),
                        });
                        continue;
                    }
                }
            };
            if !path_authorized(&canon, &meta.scopes) {
                skipped_sources.push(SkippedSource {
                    path: src.display_name.clone(),
                    reason: "OUT_OF_SCOPE".into(),
                });
                continue;
            }
            let freshness: &'static str = if canon == p {
                if mtime_ms(&lmeta) == src.mtime && lmeta.len() == src.size {
                    "fresh"
                } else {
                    "stale"
                }
            } else {
                match fs::metadata(&canon) {
                    Ok(m) if mtime_ms(&m) == src.mtime && m.len() == src.size => "fresh",
                    _ => "stale",
                }
            };
            source_status[sidx] = Some(freshness);
        }

        let base_idx = loaded_bases.len();

        // 1) 内存倒排索引 BM25+ 召回（O(sum(df_t))）
        if !terms.is_empty() {
            score_base_inverted(
                &cached,
                &source_status,
                &q_lower,
                &terms,
                &meta.profile,
                query_now_ms,
                &feedback,
                base_idx,
                &mut bm25_scored,
            );
        }

        // 2) 连续平铺预归一化向量扫表（纯 4 路点积，零开方、零逐片 HashMap 查找）
        if let Some((model, ref qv_unit)) = query_vec_unit {
            if let Some(vidx) = load_cached_vector_index(root, bid, meta.generation, model, vector_cache) {
                if vidx.dim > 0 && vidx.dim == qv_unit.len() {
                    let dim = vidx.dim;
                    for (slot, cv) in vidx.flat_data.chunks_exact(dim).enumerate() {
                        let sim = dot_product_unit(qv_unit, cv);
                        if sim >= MIN_SEMANTIC_SIM {
                            if let Some(&cidx) = cached.chunk_id_to_idx.get(&vidx.chunk_ids[slot]) {
                                let sidx = cached.chunk_source_idx[cidx];
                                if let Some(freshness) = source_status.get(sidx).copied().flatten() {
                                    vec_scored.push((sim, base_idx, cidx, freshness));
                                }
                            }
                        }
                    }
                }
            }
        }

        loaded_bases.push(LoadedBase {
            base_id: bid.clone(),
            profile: meta.profile.clone(),
            cached,
            source_status,
        });
    }

    if cancel.load(Ordering::Relaxed) {
        return Ok(RecallOutcome::Early(early_retrieval_result("cancelled", trace_id, started)));
    }

    bm25_scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));

    let is_hybrid = !vec_scored.is_empty();
    let mut final_candidates: Vec<ScoredCandidate> = if is_hybrid {
        vec_scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        let bm25_ids: Vec<String> = bm25_scored
            .iter()
            .map(|c| loaded_bases[c.base_idx].cached.snapshot.chunks[c.chunk_idx].chunk_id.clone())
            .collect();
        let vec_ids: Vec<String> = vec_scored
            .iter()
            .map(|c| loaded_bases[c.1].cached.snapshot.chunks[c.2].chunk_id.clone())
            .collect();
        let rrf_scores = fuse_rrf(&bm25_ids, &vec_ids, RRF_K);

        let mut merged: HashMap<String, ScoredCandidate> = HashMap::new();
        for cand in bm25_scored {
            let ck = &loaded_bases[cand.base_idx].cached.snapshot.chunks[cand.chunk_idx];
            let rrf = *rrf_scores.get(&ck.chunk_id).unwrap_or(&0.0)
                + feedback_delta(&feedback, &ck.note_id) * 0.0015;
            merged.insert(
                ck.chunk_id.clone(),
                ScoredCandidate {
                    score: rrf,
                    ..cand
                },
            );
        }
        for (sim, base_idx, chunk_idx, freshness) in vec_scored {
            let ck = &loaded_bases[base_idx].cached.snapshot.chunks[chunk_idx];
            let sim_bonus = (sim as f64) * 0.002;
            if let Some(existing) = merged.get_mut(&ck.chunk_id) {
                existing.vec_sim = existing.vec_sim.max(sim);
                existing.score += sim_bonus;
            } else {
                let rrf = *rrf_scores.get(&ck.chunk_id).unwrap_or(&0.0)
                    + sim_bonus
                    + feedback_delta(&feedback, &ck.note_id) * 0.0015;
                merged.insert(
                    ck.chunk_id.clone(),
                    ScoredCandidate {
                        score: rrf,
                        bm25_score: 0.0,
                        vec_sim: sim,
                        matched: vec!["语义相关".to_string()],
                        base_idx,
                        chunk_idx,
                        freshness: freshness.to_string(),
                    },
                );
            }
        }
        let mut list: Vec<ScoredCandidate> = merged.into_values().collect();
        list.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
        list
    } else {
        bm25_scored
    };

    // 1) 跨库物理文件去重：同一规范路径 + 行范围仅保留最高分命中，避免重叠知识库注入重复片段
    let mut seen_phys: HashSet<(String, usize, usize)> = HashSet::new();
    final_candidates.retain(|c| {
        let lb = &loaded_bases[c.base_idx];
        let ck = &lb.cached.snapshot.chunks[c.chunk_idx];
        let canon = lb
            .source_for_chunk(c.chunk_idx)
            .map(|(s, _)| s.canonical_path.clone())
            .unwrap_or_else(|| ck.source_id.clone());
        seen_phys.insert((canon, ck.line_start, ck.line_end))
    });

    let mut rerank_docs: Vec<String> = Vec::new();
    if let Some(limit) = rerank_pool_limit {
        let cap = limit.max(max_hits);
        final_candidates.truncate(cap);
        rerank_docs.reserve(final_candidates.len());
        for cand in &final_candidates {
            let lb = &loaded_bases[cand.base_idx];
            let ck = &lb.cached.snapshot.chunks[cand.chunk_idx];
            let display = lb
                .source_for_chunk(cand.chunk_idx)
                .map(|(s, _)| s.display_name.as_str())
                .unwrap_or("");
            let header = if ck.heading_path.is_empty() {
                display.to_string()
            } else {
                format!("{} · {}", display, ck.heading_path)
            };
            let body = build_contextual_excerpt(&lb.cached.snapshot.chunks, cand.chunk_idx, 900);
            rerank_docs.push(format!("{}\n{}", header, body));
        }
    }

    let char_budget = input.token_budget.map(|t| t.saturating_mul(2)).unwrap_or(usize::MAX);
    Ok(RecallOutcome::Ready(RecallBundle {
        trace_id,
        started,
        max_hits,
        char_budget,
        is_hybrid,
        loaded_bases,
        candidates: final_candidates,
        rerank_docs,
        skipped_sources,
        warnings,
    }))
}

pub(super) fn finalize_recall_bundle_with_guards(
    mut bundle: RecallBundle,
    rerank_scores: Option<&[(usize, f64)]>,
    rerank_warning: Option<String>,
) -> (RetrievalResult, Vec<(String, u64, u64)>) {
    if let Some(w) = rerank_warning {
        bundle.warnings.push(w);
    }

    let used_rerank = matches!(rerank_scores, Some(r) if !r.is_empty());
    let mut final_candidates = if let Some(ranked) = rerank_scores.filter(|r| !r.is_empty()) {
        apply_rerank_scores(bundle.candidates, ranked)
    } else {
        bundle.candidates
    };

    let loaded_bases = &bundle.loaded_bases;
    let max_hits = bundle.max_hits;

    // 2) 未启用交叉重排时的质量校准与尾噪声剪枝：
    //    - 纯 BM25+：存在明显强命中时，过滤远低于最高分的弱相关尾项；
    //    - Hybrid（未开 Rerank）：弱纯语义尾剪枝 + 词法/语义交叉校验，显著降低无关语义噪声。
    if !used_rerank {
        if !bundle.is_hybrid && final_candidates.len() > 1 {
            let top_score = final_candidates[0].score;
            if top_score >= 8.0 {
                let floor = (top_score * 0.22).max(MIN_HIT_SCORE);
                final_candidates.retain(|c| c.score >= floor);
            }
        } else if bundle.is_hybrid && !final_candidates.is_empty() {
            let has_lexical = final_candidates.iter().any(|c| !is_semantic_only_candidate(c));
            let top_bm25 = final_candidates
                .iter()
                .map(|c| c.bm25_score)
                .fold(0.0f64, f64::max);
            let top_vec_sim = final_candidates
                .iter()
                .map(|c| c.vec_sim)
                .fold(0.0f32, f32::max);
            let has_dual = final_candidates
                .iter()
                .any(|c| !is_semantic_only_candidate(c) && c.vec_sim >= MIN_SEMANTIC_SIM);

            final_candidates.retain(|c| {
                if is_semantic_only_candidate(c) {
                    if has_lexical {
                        let floor = if top_vec_sim >= 0.65 {
                            (top_vec_sim * HYBRID_SEMANTIC_REL_RATIO).max(HYBRID_SEMANTIC_ONLY_MIN_SIM)
                        } else {
                            HYBRID_SEMANTIC_ONLY_MIN_SIM
                        };
                        c.vec_sim >= floor
                    } else {
                        let floor = if top_vec_sim >= 0.60 {
                            (top_vec_sim * HYBRID_PURE_SEMANTIC_REL_RATIO).max(HYBRID_PURE_SEMANTIC_MIN_SIM)
                        } else {
                            HYBRID_PURE_SEMANTIC_MIN_SIM
                        };
                        c.vec_sim >= floor
                    }
                } else if c.vec_sim < MIN_SEMANTIC_SIM && (has_dual || top_bm25 >= 8.0) {
                    let lex_floor = (top_bm25 * HYBRID_LEXICAL_ONLY_REL_RATIO).max(MIN_HIT_SCORE);
                    c.bm25_score >= lex_floor
                } else {
                    true
                }
            });
        }
    }

    // 3) 多文件多样性软上限：当候选覆盖多个文件且超出 max_hits 时，优先每文件最多 3 条再回填
    if max_hits >= 4 && final_candidates.len() > max_hits {
        let distinct_files: HashSet<&str> = final_candidates
            .iter()
            .map(|c| {
                let lb = &loaded_bases[c.base_idx];
                lb.source_for_chunk(c.chunk_idx)
                    .map(|(s, _)| s.canonical_path.as_str())
                    .unwrap_or_else(|| lb.cached.snapshot.chunks[c.chunk_idx].source_id.as_str())
            })
            .collect();
        if distinct_files.len() >= 2 {
            let mut per_file: HashMap<String, usize> = HashMap::new();
            let mut primary: Vec<ScoredCandidate> = Vec::with_capacity(max_hits);
            let mut deferred: Vec<ScoredCandidate> = Vec::new();
            for c in final_candidates {
                let lb = &loaded_bases[c.base_idx];
                let key = lb
                    .source_for_chunk(c.chunk_idx)
                    .map(|(s, _)| s.canonical_path.clone())
                    .unwrap_or_else(|| lb.cached.snapshot.chunks[c.chunk_idx].source_id.clone());
                let cnt = per_file.entry(key).or_insert(0);
                if *cnt < 3 && primary.len() < max_hits {
                    *cnt += 1;
                    primary.push(c);
                } else {
                    deferred.push(c);
                }
            }
            for c in deferred {
                if primary.len() >= max_hits {
                    break;
                }
                primary.push(c);
            }
            final_candidates = primary;
        }
    }

    // 供「同命中词」相关推荐使用的少量候选索引（无需全库扫描）
    let shared_term_pool: Vec<(usize, usize, Vec<String>)> = final_candidates
        .iter()
        .take(max_hits.saturating_mul(3).max(16))
        .map(|c| (c.base_idx, c.chunk_idx, c.matched.clone()))
        .collect();

    final_candidates.truncate(max_hits);

    let char_budget = bundle.char_budget;
    let mut used_chars = 0usize;
    let mut any_stale = false;
    let mut hits: Vec<KnowledgeHit> = Vec::new();
    let mut hit_meta: Vec<(usize, usize, usize)> = Vec::new(); // (base_idx, chunk_idx, source_idx)
    let mut hit_guards: Vec<(String, u64, u64)> = Vec::new();
    let mut guard_seen: HashSet<String> = HashSet::new();

    for cand in final_candidates {
        let lb = &loaded_bases[cand.base_idx];
        let ck = &lb.cached.snapshot.chunks[cand.chunk_idx];
        let Some((src, _)) = lb.source_for_chunk(cand.chunk_idx) else {
            continue;
        };
        let excerpt = build_contextual_excerpt(&lb.cached.snapshot.chunks, cand.chunk_idx, 900);
        let cost = excerpt.chars().count();
        if !hits.is_empty() && used_chars + cost > char_budget {
            break;
        }
        used_chars += cost;
        if cand.freshness == "stale" {
            any_stale = true;
        }
        if guard_seen.insert(src.canonical_path.clone()) {
            hit_guards.push((src.canonical_path.clone(), src.mtime, src.size));
        }
        let title = if ck.heading_path.is_empty() {
            src.display_name.clone()
        } else {
            format!("{} · {}", src.display_name, ck.heading_path)
        };
        hits.push(KnowledgeHit {
            citation_id: format!("K{}", hits.len() + 1),
            base_id: lb.base_id.clone(),
            source_id: src.id.clone(),
            revision: ck.source_revision.clone(),
            title,
            display_path: src.display_name.clone(),
            excerpt,
            line_range: [ck.line_start, ck.line_end],
            note_id: ck.note_id.clone(),
            anchor_title: ck.anchor_title.clone(),
            anchor_hash: ck.anchor_hash.clone(),
            freshness: cand.freshness,
            score: cand.score,
            matched_terms: cand.matched.iter().take(6).cloned().collect(),
            profile: lb.profile.clone(),
            updated_date: src.updated_date.clone(),
            reranked: used_rerank,
        });
        let sidx = lb.cached.chunk_source_idx[cand.chunk_idx];
        hit_meta.push((cand.base_idx, cand.chunk_idx, sidx));
    }

    // 4) 索引驱动的相关推荐（O(hits * related_degree)，取代 O(hits * N_chunks * N_links) 全表扫描）
    let hit_note_ids: HashSet<&str> = hits.iter().map(|h| h.note_id.as_str()).collect();
    let mut related_hits: Vec<RelatedHit> = Vec::new();
    let mut related_note_ids: HashSet<String> = HashSet::new();

    let build_related = |src: &KnowledgeSourceRecord, ck: &KnowledgeChunk, reason: &str| -> RelatedHit {
        let title = if ck.heading_path.is_empty() {
            src.display_name.clone()
        } else {
            format!("{} · {}", src.display_name, ck.heading_path)
        };
        RelatedHit {
            source_id: src.id.clone(),
            revision: ck.source_revision.clone(),
            note_id: ck.note_id.clone(),
            anchor_title: ck.anchor_title.clone(),
            anchor_hash: ck.anchor_hash.clone(),
            title,
            display_path: src.display_name.clone(),
            line_range: [ck.line_start, ck.line_end],
            reason: reason.into(),
        }
    };

    'outer: for (hit, &(h_base_idx, h_chunk_idx, h_src_idx)) in hits.iter().zip(hit_meta.iter()) {
        let h_lb = &loaded_bases[h_base_idx];
        let Some(hit_src) = h_lb.cached.snapshot.sources.get(h_src_idx) else {
            continue;
        };
        let mut best_by_note: HashMap<String, (u8, RelatedHit)> = HashMap::new();
        let mut push_cand = |priority: u8, src: &KnowledgeSourceRecord, ck: &KnowledgeChunk, reason: &str| {
            if hit_note_ids.contains(ck.note_id.as_str()) || related_note_ids.contains(&ck.note_id) {
                return;
            }
            match best_by_note.get(&ck.note_id) {
                Some((prev_p, _)) if *prev_p >= priority => {}
                _ => {
                    best_by_note.insert(ck.note_id.clone(), (priority, build_related(src, ck, reason)));
                }
            }
        };

        // Priority 5: 同节相邻（仅检查 ±2 片段）
        if !hit.anchor_title.is_empty() {
            let chunks = &h_lb.cached.snapshot.chunks;
            let lo = h_chunk_idx.saturating_sub(2);
            let hi = (h_chunk_idx + 2).min(chunks.len().saturating_sub(1));
            for c_idx in lo..=hi {
                if c_idx == h_chunk_idx {
                    continue;
                }
                let ck = &chunks[c_idx];
                if ck.source_id == hit.source_id
                    && (ck.anchor_title == hit.anchor_title || ck.heading_path == hit.anchor_title)
                {
                    push_cand(5, hit_src, ck, "同节相邻");
                }
            }
        }

        // Priority 4: 互链文档（库内查预计算邻接表，跨库仅扫源文件列表）
        if let Some(linked_sidxs) = h_lb.cached.linked_sources.get(h_src_idx) {
            for &sidx in linked_sidxs {
                if h_lb.source_status.get(sidx).copied().flatten().is_none() {
                    continue;
                }
                let src = &h_lb.cached.snapshot.sources[sidx];
                for &c_idx in h_lb.cached.source_to_chunks[sidx].iter().take(2) {
                    push_cand(4, src, &h_lb.cached.snapshot.chunks[c_idx], "互链文档");
                }
            }
        }
        if loaded_bases.len() > 1 {
            for (b_idx, lb) in loaded_bases.iter().enumerate() {
                if b_idx == h_base_idx {
                    continue;
                }
                for (sidx, src) in lb.cached.snapshot.sources.iter().enumerate() {
                    if lb.source_status.get(sidx).copied().flatten().is_none() {
                        continue;
                    }
                    if sources_linked(hit_src, src) {
                        for &c_idx in lb.cached.source_to_chunks[sidx].iter().take(2) {
                            push_cand(4, src, &lb.cached.snapshot.chunks[c_idx], "互链文档");
                        }
                    }
                }
            }
        }

        // Priority 3: 同标签（通过 tag_to_sources 倒排直接定位同标签文档）
        if !hit_src.tags.is_empty() {
            for tag in &hit_src.tags {
                let tag_low = tag.trim().to_lowercase();
                if tag_low.is_empty() {
                    continue;
                }
                for (b_idx, lb) in loaded_bases.iter().enumerate() {
                    if let Some(sidxs) = lb.cached.tag_to_sources.get(&tag_low) {
                        for &sidx in sidxs {
                            if b_idx == h_base_idx && sidx == h_src_idx {
                                continue;
                            }
                            if lb.source_status.get(sidx).copied().flatten().is_none() {
                                continue;
                            }
                            let src = &lb.cached.snapshot.sources[sidx];
                            if src.id == hit_src.id {
                                continue;
                            }
                            for &c_idx in lb.cached.source_to_chunks[sidx].iter().take(2) {
                                push_cand(3, src, &lb.cached.snapshot.chunks[c_idx], "同标签");
                            }
                        }
                    }
                }
            }
        }

        // Priority 2: 同文件其它片段
        if let Some(same_chunks) = h_lb.cached.source_to_chunks.get(h_src_idx) {
            let mut added_same = 0usize;
            for &c_idx in same_chunks {
                if c_idx == h_chunk_idx {
                    continue;
                }
                let ck = &h_lb.cached.snapshot.chunks[c_idx];
                if hit_note_ids.contains(ck.note_id.as_str()) {
                    continue;
                }
                push_cand(2, hit_src, ck, "同文件");
                added_same += 1;
                if added_same >= 6 {
                    break;
                }
            }
        }

        // Priority 1: 同命中词（仅检查候选池）
        for (b_idx, c_idx, mterms) in &shared_term_pool {
            let lb = &loaded_bases[*b_idx];
            let ck = &lb.cached.snapshot.chunks[*c_idx];
            if hit_note_ids.contains(ck.note_id.as_str()) {
                continue;
            }
            if let Some((src, _)) = lb.source_for_chunk(*c_idx) {
                if mterms.iter().any(|t| hit.matched_terms.contains(t)) {
                    push_cand(1, src, ck, "同命中词");
                }
            }
        }

        let mut candidates: Vec<(u8, RelatedHit)> = best_by_note.into_values().collect();
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.note_id.cmp(&b.1.note_id)));
        for (_, related) in candidates.into_iter().take(3) {
            if related_note_ids.insert(related.note_id.clone()) {
                related_hits.push(related);
                if related_hits.len() >= 3 {
                    break 'outer;
                }
            }
        }
    }

    let status = if hits.is_empty() {
        if !bundle.warnings.is_empty() {
            "partial"
        } else {
            "empty"
        }
    } else if any_stale {
        "stale"
    } else if !bundle.skipped_sources.is_empty() || !bundle.warnings.is_empty() {
        "partial"
    } else {
        "ok"
    };

    let retrieval_mode = match (bundle.is_hybrid, used_rerank) {
        (true, true) => "hybrid+rerank",
        (true, false) => "hybrid",
        (false, true) => "bm25+rerank",
        (false, false) => "bm25",
    };

    let result = RetrievalResult {
        status: status.into(),
        hits,
        related_hits,
        skipped_sources: bundle.skipped_sources,
        warnings: bundle.warnings,
        trace_id: bundle.trace_id,
        retrieval_mode: retrieval_mode.into(),
        cache_hit: false,
        elapsed_ms: bundle.started.elapsed().as_millis() as u64,
        rerank_used: used_rerank,
    };
    (result, hit_guards)
}

#[cfg(test)]
pub(super) fn finalize_recall_bundle(
    bundle: RecallBundle,
    rerank_scores: Option<&[(usize, f64)]>,
    rerank_warning: Option<String>,
) -> RetrievalResult {
    finalize_recall_bundle_with_guards(bundle, rerank_scores, rerank_warning).0
}

#[cfg(test)]
pub(super) fn query_impl_with_index(
    root: &Path,
    input: &KnowledgeQueryInput,
    cancel: &AtomicBool,
    cache: Option<&Mutex<HashMap<String, Arc<CachedBaseIndex>>>>,
    vector_cache: Option<&Mutex<HashMap<String, Arc<VectorIndex>>>>,
    query_vec: Option<(&str, &[f32])>,
    extra_warning: Option<String>,
) -> Result<RetrievalResult, String> {
    match recall_candidates(root, input, cancel, cache, vector_cache, query_vec, extra_warning, None)? {
        RecallOutcome::Early(res) => Ok(res),
        RecallOutcome::Ready(bundle) => Ok(finalize_recall_bundle(bundle, None, None)),
    }
}

pub(super) fn inventory_impl(root: &Path, base_id: &str) -> Result<KnowledgeInventory, String> {
    let manifest = load_manifest(root)?;
    let meta = manifest
        .bases
        .iter()
        .find(|b| b.id == base_id)
        .ok_or_else(|| knowledge_err("BASE_NOT_FOUND", "NotFound", "", "知识库不存在", false))?;
    let snap = if meta.generation == 0 {
        BaseSnapshot { generation: 0, schema_version: 0, sources: Vec::new(), chunks: Vec::new() }
    } else {
        load_snapshot(root, base_id, meta.generation)?
    };

    let mut freshness_by_source: HashMap<String, String> = HashMap::new();
    let mut sources = Vec::with_capacity(snap.sources.len());
    for src in &snap.sources {
        let p = Path::new(&src.canonical_path);
        let freshness = if is_symlink(p) || !p.is_file() {
            "unavailable".to_string()
        } else {
            match fs::canonicalize(p) {
                Ok(canon) if path_authorized(&canon, &meta.scopes) => match fs::metadata(&canon) {
                    Ok(m) if mtime_ms(&m) == src.mtime && m.len() == src.size => "fresh".to_string(),
                    _ => "stale".to_string(),
                },
                _ => "unavailable".to_string(),
            }
        };
        let mut headings: Vec<InventoryHeading> = Vec::new();
        let mut chunk_count = 0usize;
        for ck in snap.chunks.iter().filter(|c| c.source_id == src.id) {
            chunk_count += 1;
            let title = if ck.heading_path.is_empty() {
                src.display_name.clone()
            } else {
                ck.heading_path.clone()
            };
            if let Some(existing) = headings.iter_mut().find(|h| h.title == title) {
                existing.chunk_count += 1;
                if ck.line_start < existing.line_start {
                    existing.line_start = ck.line_start;
                }
            } else {
                headings.push(InventoryHeading {
                    title,
                    line_start: ck.line_start,
                    chunk_count: 1,
                });
            }
        }
        freshness_by_source.insert(src.id.clone(), freshness.clone());
        sources.push(InventorySource {
            id: src.id.clone(),
            display_name: src.display_name.clone(),
            canonical_path: src.canonical_path.clone(),
            size: src.size,
            mtime: src.mtime,
            freshness,
            chunk_count,
            headings,
            tags: src.tags.clone(),
            path_tags: src.path_tags.clone(),
            updated_date: src.updated_date.clone(),
        });
    }

    let chunks = snap
        .chunks
        .iter()
        .map(|ck| {
            let src = snap.sources.iter().find(|s| s.id == ck.source_id);
            let display_name = src.map(|s| s.display_name.clone()).unwrap_or_default();
            let title = if ck.heading_path.is_empty() {
                display_name.clone()
            } else {
                format!("{} · {}", display_name, ck.heading_path)
            };
            let mut merged_tags: Vec<String> = Vec::new();
            if let Some(s) = src {
                for t in s.tags.iter().chain(s.path_tags.iter()) {
                    push_unique_capped(&mut merged_tags, t.clone(), 38);
                }
            }
            InventoryChunk {
                note_id: ck.note_id.clone(),
                source_id: ck.source_id.clone(),
                title,
                heading_path: ck.heading_path.clone(),
                anchor_title: ck.anchor_title.clone(),
                anchor_hash: ck.anchor_hash.clone(),
                excerpt: build_excerpt(&ck.text, 1600),
                line_range: [ck.line_start, ck.line_end],
                freshness: freshness_by_source.get(&ck.source_id).cloned().unwrap_or_else(|| "unavailable".into()),
                mtime: src.map(|s| s.mtime).unwrap_or(0),
                tags: merged_tags,
            }
        })
        .collect();

    Ok(KnowledgeInventory {
        base: summary_from(meta, Some(&snap)),
        sources,
        chunks,
    })
}

pub(super) fn resolve_impl(
    root: &Path,
    source_id: &str,
    expected_revision: &str,
    note_id: Option<&str>,
    anchor_hash: Option<&str>,
    fallback_line: Option<usize>,
) -> Result<ResolveResult, String> {
    let manifest = load_manifest(root)?;
    for meta in &manifest.bases {
        if meta.generation == 0 {
            continue;
        }
        let Ok(snap) = load_snapshot(root, &meta.id, meta.generation) else {
            continue;
        };
        if let Some(src) = snap.sources.iter().find(|s| s.id == source_id) {
            let p = Path::new(&src.canonical_path);
            if is_symlink(p) || !p.is_file() {
                return Ok(ResolveResult {
                    status: "unavailable".into(),
                    path: None,
                    line: None,
                    current_revision: None,
                    message: Some("来源文件不存在或不可访问".into()),
                });
            }
            let Ok(canon) = fs::canonicalize(p) else {
                return Ok(ResolveResult {
                    status: "unavailable".into(),
                    path: None,
                    line: None,
                    current_revision: None,
                    message: Some("无法解析来源路径".into()),
                });
            };
            if !path_authorized(&canon, &meta.scopes) {
                return Ok(ResolveResult {
                    status: "unavailable".into(),
                    path: None,
                    line: None,
                    current_revision: None,
                    message: Some("来源已超出授权范围".into()),
                });
            }
            let raw = fs::read(&canon).map_err(|_| {
                knowledge_err("SOURCE_UNAVAILABLE", "Io", "", "读取来源失败", false)
            })?;
            let current_rev = bytes_hash(&raw);
            // 只有快照已追上磁盘内容时，才信任快照里的锚点做新行号定位。
            let snapshot_is_current = src.revision == current_rev;
            let mut resolved_line = fallback_line;
            let mut relocated = false;
            if snapshot_is_current {
                if let Some(nid) = note_id.filter(|s| !s.is_empty()) {
                    if let Some(ck) = snap.chunks.iter().find(|c| c.note_id == nid) {
                        resolved_line = Some(ck.line_start);
                        relocated = true;
                    }
                }
                if !relocated {
                    if let Some(hash) = anchor_hash.filter(|s| !s.is_empty()) {
                        if let Some(ck) = snap.chunks.iter().find(|c| c.anchor_hash == hash) {
                            resolved_line = Some(ck.line_start);
                            relocated = true;
                        }
                    }
                }
            }
            if !snapshot_is_current {
                // 索引未追上磁盘时，行号不可信，不能把旧行号交给调用方。
                resolved_line = None;
            }
            let status = if expected_revision.is_empty() || current_rev == expected_revision {
                "ok"
            } else if relocated && resolved_line.is_some() {
                "ok"
            } else {
                "stale"
            };
            let message = if status == "stale" {
                Some("来源已更新且索引尚未同步，已打开文件但未跳转".into())
            } else if relocated {
                Some("已按稳定锚点定位到新位置".into())
            } else {
                None
            };
            return Ok(ResolveResult {
                status: status.into(),
                path: Some(canon.to_string_lossy().to_string()),
                line: resolved_line,
                current_revision: Some(current_rev),
                message,
            });
        }
    }
    Ok(ResolveResult {
        status: "unavailable".into(),
        path: None,
        line: None,
        current_revision: None,
        message: Some("来源已被移除或知识库已删除".into()),
    })
}
