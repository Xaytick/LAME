use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use super::storage::{base_dir, write_atomic};
use super::types::{BaseSnapshot, KnowledgeChunk};
use super::{MAX_VECTOR_COUNT, MAX_VECTOR_DIM, VECTOR_BIN_MAGIC};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct LegacyVectorIndexJson {
    pub(super) generation: u64,
    pub(super) model: String,
    pub(super) dim: usize,
    pub(super) vectors: HashMap<String, Vec<f32>>,
}

/// 紧凑预归一化向量索引：所有向量在入库/加载时统一单位化并连续平铺在 `flat_data` 中，
/// 检索阶段直接用无开方点积线性扫表，支持按 `chunk_id` 或 `chunk_content_hash` 增量复用。
#[derive(Debug, Clone, Default)]
pub struct VectorIndex {
    pub(super) generation: u64,
    pub(super) model: String,
    pub(super) dim: usize,
    pub(super) chunk_ids: Vec<String>,
    pub(super) content_hashes: Vec<String>,
    pub(super) flat_data: Vec<f32>,
    pub(super) id_to_slot: HashMap<String, usize>,
    pub(super) hash_to_slot: HashMap<String, usize>,
}

impl VectorIndex {
    pub(super) fn from_entries(
        generation: u64,
        model: String,
        dim: usize,
        entries: Vec<(String, String, Vec<f32>)>,
    ) -> Self {
        let inferred_dim = if dim > 0 {
            dim
        } else {
            entries.iter().find_map(|(_, _, v)| (!v.is_empty()).then_some(v.len())).unwrap_or(0)
        };
        if inferred_dim == 0 || entries.is_empty() {
            return Self {
                generation,
                model,
                dim: inferred_dim,
                ..Self::default()
            };
        }
        let cap = entries.len();
        let mut chunk_ids = Vec::with_capacity(cap);
        let mut content_hashes = Vec::with_capacity(cap);
        let mut flat_data = Vec::with_capacity(cap.saturating_mul(inferred_dim));
        let mut id_to_slot = HashMap::with_capacity(cap);
        let mut hash_to_slot = HashMap::with_capacity(cap);

        for (cid, chash, mut vec) in entries {
            if vec.len() != inferred_dim {
                continue;
            }
            normalize_vector_in_place(&mut vec);
            let slot = chunk_ids.len();
            id_to_slot.insert(cid.clone(), slot);
            if !chash.is_empty() {
                hash_to_slot.entry(chash.clone()).or_insert(slot);
            }
            chunk_ids.push(cid);
            content_hashes.push(chash);
            flat_data.extend_from_slice(&vec);
        }

        Self {
            generation,
            model,
            dim: inferred_dim,
            chunk_ids,
            content_hashes,
            flat_data,
            id_to_slot,
            hash_to_slot,
        }
    }

    #[cfg(test)]
    pub(super) fn from_map(generation: u64, model: String, dim: usize, vectors: HashMap<String, Vec<f32>>) -> Self {
        let entries = vectors
            .into_iter()
            .map(|(cid, v)| (cid, String::new(), v))
            .collect();
        Self::from_entries(generation, model, dim, entries)
    }

    pub(super) fn is_empty(&self) -> bool {
        self.chunk_ids.is_empty() || self.dim == 0
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.chunk_ids.len()
    }

    #[inline]
    pub(super) fn vector_by_slot(&self, slot: usize) -> Option<&[f32]> {
        let start = slot.checked_mul(self.dim)?;
        let end = start.checked_add(self.dim)?;
        self.flat_data.get(start..end)
    }

    #[inline]
    pub(super) fn vector_by_chunk_id(&self, chunk_id: &str) -> Option<&[f32]> {
        let &slot = self.id_to_slot.get(chunk_id)?;
        self.vector_by_slot(slot)
    }

    #[inline]
    pub(super) fn vector_by_content_hash(&self, content_hash: &str) -> Option<&[f32]> {
        let &slot = self.hash_to_slot.get(content_hash)?;
        self.vector_by_slot(slot)
    }
}
pub(super) fn normalize_vector_in_place(v: &mut [f32]) -> bool {
    if v.is_empty() {
        return false;
    }
    let mut sum_sq = 0.0f64;
    for &x in v.iter() {
        let xf = x as f64;
        sum_sq += xf * xf;
    }
    let norm = sum_sq.sqrt();
    if !norm.is_finite() || norm <= 1e-9 {
        for x in v.iter_mut() {
            *x = 0.0;
        }
        return false;
    }
    let inv = (1.0 / norm) as f32;
    for x in v.iter_mut() {
        *x *= inv;
    }
    true
}

pub(super) fn normalized_vector(v: &[f32]) -> Vec<f32> {
    let mut out = v.to_vec();
    normalize_vector_in_place(&mut out);
    out
}

#[inline]
pub(super) fn dot_product_unit(a: &[f32], b: &[f32]) -> f32 {
    let n = a.len();
    if n == 0 || n != b.len() {
        return 0.0;
    }
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    let pa = a.as_ptr();
    let pb = b.as_ptr();
    let mut i = 0usize;
    let n4 = n & !3usize;
    // Safety: `a.len() == b.len() == n`, `i + 3 < n4 <= n` 在循环内恒成立，消除每元素越界检查并支持 4 路 SIMD 向量化。
    unsafe {
        while i < n4 {
            s0 += *pa.add(i) * *pb.add(i);
            s1 += *pa.add(i + 1) * *pb.add(i + 1);
            s2 += *pa.add(i + 2) * *pb.add(i + 2);
            s3 += *pa.add(i + 3) * *pb.add(i + 3);
            i += 4;
        }
        let mut sum = (s0 + s1) + (s2 + s3);
        while i < n {
            sum += *pa.add(i) * *pb.add(i);
            i += 1;
        }
        sum
    }
}

pub(super) fn chunk_embedding_text(ck: &KnowledgeChunk) -> String {
    if ck.heading_path.is_empty() {
        ck.text.clone()
    } else {
        format!("{}\n{}", ck.heading_path, ck.text)
    }
}

pub(super) fn chunk_content_hash(ck: &KnowledgeChunk) -> String {
    let mut h = Md5::new();
    if !ck.heading_path.is_empty() {
        h.update(ck.heading_path.as_bytes());
        h.update(b"\n");
    }
    h.update(ck.text.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

pub(super) fn vector_bin_path(root: &Path, base_id: &str, generation: u64) -> PathBuf {
    base_dir(root, base_id).join(format!("vec-{}.bin", generation))
}

pub(super) fn vector_index_path(root: &Path, base_id: &str, generation: u64) -> PathBuf {
    base_dir(root, base_id).join(format!("vec-{}.json", generation))
}

pub(super) fn encode_vector_index_bin(idx: &VectorIndex) -> Vec<u8> {
    let count = idx.chunk_ids.len();
    let dim = idx.dim;
    let model_bytes = idx.model.as_bytes();
    let tensor_bytes = count.saturating_mul(dim).saturating_mul(4);
    let estimated = 32 + model_bytes.len() + count * 48 + tensor_bytes;
    let mut buf = Vec::with_capacity(estimated);
    buf.extend_from_slice(VECTOR_BIN_MAGIC);
    buf.extend_from_slice(&idx.generation.to_le_bytes());
    buf.extend_from_slice(&1u32.to_le_bytes()); // flags bit 0: unit-normalized
    buf.extend_from_slice(&(dim as u32).to_le_bytes());
    buf.extend_from_slice(&(model_bytes.len() as u32).to_le_bytes());
    buf.extend_from_slice(model_bytes);
    buf.extend_from_slice(&(count as u32).to_le_bytes());

    // 先写元数据表（chunk_id + content_hash），再在末尾连续平铺全部单位化 f32 张量，实现单次批量读写
    for slot in 0..count {
        let cid = idx.chunk_ids[slot].as_bytes();
        let chash = idx
            .content_hashes
            .get(slot)
            .map(|s| s.as_bytes())
            .unwrap_or(&[]);
        buf.extend_from_slice(&(cid.len() as u32).to_le_bytes());
        buf.extend_from_slice(cid);
        let chash_len = chash.len().min(u16::MAX as usize);
        buf.extend_from_slice(&(chash_len as u16).to_le_bytes());
        buf.extend_from_slice(&chash[..chash_len]);
    }

    let expected_floats = count.saturating_mul(dim);
    let slice = &idx.flat_data[..expected_floats.min(idx.flat_data.len())];
    #[cfg(target_endian = "little")]
    {
        // Safety: `slice` 指向已初始化连续 `[f32]`，小端架构下其字节表示与小端序列化一致，`u8` 对齐要求为 1。
        let raw = unsafe {
            std::slice::from_raw_parts(
                slice.as_ptr() as *const u8,
                slice.len() * std::mem::size_of::<f32>(),
            )
        };
        buf.extend_from_slice(raw);
    }
    #[cfg(not(target_endian = "little"))]
    {
        for &val in slice {
            buf.extend_from_slice(&val.to_le_bytes());
        }
    }
    buf
}

pub(super) fn decode_vector_index_bin(bytes: &[u8]) -> Option<VectorIndex> {
    if bytes.len() < 28 || &bytes[0..8] != VECTOR_BIN_MAGIC {
        return None;
    }
    let mut cur = 8usize;
    let read_slice = |c: &mut usize, n: usize| -> Option<&[u8]> {
        let end = c.checked_add(n)?;
        if end > bytes.len() {
            return None;
        }
        let s = &bytes[*c..end];
        *c = end;
        Some(s)
    };
    let generation = u64::from_le_bytes(read_slice(&mut cur, 8)?.try_into().ok()?);
    let flags = u32::from_le_bytes(read_slice(&mut cur, 4)?.try_into().ok()?);
    let dim = u32::from_le_bytes(read_slice(&mut cur, 4)?.try_into().ok()?) as usize;
    if dim == 0 || dim > MAX_VECTOR_DIM {
        return None;
    }
    let model_len = u32::from_le_bytes(read_slice(&mut cur, 4)?.try_into().ok()?) as usize;
    if model_len > 1024 {
        return None;
    }
    let model = std::str::from_utf8(read_slice(&mut cur, model_len)?).ok()?.to_string();
    let count = u32::from_le_bytes(read_slice(&mut cur, 4)?.try_into().ok()?) as usize;
    if count > MAX_VECTOR_COUNT {
        return None;
    }

    let is_normalized = (flags & 1) != 0;
    let total_floats = count.checked_mul(dim)?;
    let total_tensor_bytes = total_floats.checked_mul(4)?;

    let mut chunk_ids = Vec::with_capacity(count);
    let mut content_hashes = Vec::with_capacity(count);
    let mut id_to_slot = HashMap::with_capacity(count);
    let mut hash_to_slot = HashMap::with_capacity(count);

    for slot in 0..count {
        let cid_len = u32::from_le_bytes(read_slice(&mut cur, 4)?.try_into().ok()?) as usize;
        if cid_len > 512 {
            return None;
        }
        let cid = std::str::from_utf8(read_slice(&mut cur, cid_len)?).ok()?.to_string();
        let chash_len = u16::from_le_bytes(read_slice(&mut cur, 2)?.try_into().ok()?) as usize;
        let chash = std::str::from_utf8(read_slice(&mut cur, chash_len)?).ok()?.to_string();
        id_to_slot.insert(cid.clone(), slot);
        if !chash.is_empty() {
            hash_to_slot.entry(chash.clone()).or_insert(slot);
        }
        chunk_ids.push(cid);
        content_hashes.push(chash);
    }

    let raw_tensor = read_slice(&mut cur, total_tensor_bytes)?;
    let mut flat_data = vec![0.0f32; total_floats];
    #[cfg(target_endian = "little")]
    {
        // Safety: `flat_data` 为独立分配的 `total_floats` 个 `f32`，`raw_tensor.len() == total_floats * 4`，
        // 小端平台直接批量拷贝字节至对齐后的 `f32` 缓冲区。
        unsafe {
            std::ptr::copy_nonoverlapping(
                raw_tensor.as_ptr(),
                flat_data.as_mut_ptr() as *mut u8,
                total_tensor_bytes,
            );
        }
    }
    #[cfg(not(target_endian = "little"))]
    {
        for (dst, chunk) in flat_data.iter_mut().zip(raw_tensor.chunks_exact(4)) {
            *dst = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
    }
    if !is_normalized {
        for vec_slice in flat_data.chunks_exact_mut(dim) {
            normalize_vector_in_place(vec_slice);
        }
    }

    Some(VectorIndex {
        generation,
        model,
        dim,
        chunk_ids,
        content_hashes,
        flat_data,
        id_to_slot,
        hash_to_slot,
    })
}

pub(super) fn load_vector_index(root: &Path, base_id: &str, generation: u64) -> Option<VectorIndex> {
    if generation == 0 {
        return None;
    }
    let bin_path = vector_bin_path(root, base_id, generation);
    if let Ok(bytes) = fs::read(&bin_path) {
        if let Some(idx) = decode_vector_index_bin(&bytes) {
            return Some(idx);
        }
    }
    // 零破坏自动回退：读取旧版 vec-<gen>.json 并在加载时完成单位化
    let json_path = vector_index_path(root, base_id, generation);
    let raw = fs::read_to_string(&json_path).ok()?;
    let legacy: LegacyVectorIndexJson = serde_json::from_str(&raw).ok()?;
    let entries = legacy
        .vectors
        .into_iter()
        .map(|(cid, v)| (cid, String::new(), v))
        .collect();
    Some(VectorIndex::from_entries(
        legacy.generation,
        legacy.model,
        legacy.dim,
        entries,
    ))
}

pub(super) fn save_vector_index(root: &Path, base_id: &str, idx: &VectorIndex) -> Result<(), String> {
    let bytes = encode_vector_index_bin(idx);
    write_atomic(&vector_bin_path(root, base_id, idx.generation), &bytes)
}

pub(super) fn load_cached_vector_index(
    root: &Path,
    base_id: &str,
    generation: u64,
    model: &str,
    cache: Option<&Mutex<HashMap<String, Arc<VectorIndex>>>>,
) -> Option<Arc<VectorIndex>> {
    if generation == 0 || model.is_empty() {
        return None;
    }
    if let Some(c) = cache {
        if let Ok(map) = c.lock() {
            if let Some(entry) = map.get(base_id) {
                if entry.generation == generation && entry.model == model {
                    return Some(Arc::clone(entry));
                }
            }
        }
    }
    let loaded = load_vector_index(root, base_id, generation).filter(|v| v.model == model)?;
    let arc = Arc::new(loaded);
    if let Some(c) = cache {
        if let Ok(mut map) = c.lock() {
            map.insert(base_id.to_string(), Arc::clone(&arc));
        }
    }
    Some(arc)
}

pub(super) struct VectorReusePlan {
    pub(super) reused_entries: Vec<(String, String, Vec<f32>)>, // (chunk_id, content_hash, unit_vec)
    pub(super) missing_ids: Vec<String>,
    pub(super) missing_hashes: Vec<String>,
    pub(super) missing_unique_texts: Vec<String>,
    pub(super) missing_text_idx: Vec<usize>,
}

/// 增量片段级向量复用：
/// 1) 优先按 `chunk_id` 命中未改文件的旧向量；
/// 2) 其次按 `chunk_content_hash` 命中已修改文件内部未改动片段（甚至跨文件移动/重命名的同内容片段）；
/// 3) 兼容旧版未存 content_hash 的 `vec-<gen>.json`：可借助 `prev_snap` 反查旧片段的内容哈希；
/// 4) 同批次缺失片段内若存在完全相同文本，自动去重，避免重复消耗 Embedding API。
pub(super) fn reconcile_vector_reuse_with_hashes(
    snap: &BaseSnapshot,
    prev_vec: Option<&VectorIndex>,
    prev_snap: Option<&BaseSnapshot>,
) -> VectorReusePlan {
    let mut legacy_hash_to_slot: HashMap<String, usize> = HashMap::new();
    if let (Some(pv), Some(ps)) = (prev_vec, prev_snap) {
        if pv.hash_to_slot.is_empty() && !pv.id_to_slot.is_empty() {
            for old_ck in &ps.chunks {
                if let Some(&slot) = pv.id_to_slot.get(&old_ck.chunk_id) {
                    legacy_hash_to_slot
                        .entry(chunk_content_hash(old_ck))
                        .or_insert(slot);
                }
            }
        }
    }

    let mut reused_entries: Vec<(String, String, Vec<f32>)> = Vec::with_capacity(snap.chunks.len());
    let mut missing_ids: Vec<String> = Vec::new();
    let mut missing_hashes: Vec<String> = Vec::new();
    let mut missing_unique_texts: Vec<String> = Vec::new();
    let mut missing_text_idx: Vec<usize> = Vec::new();
    let mut pending_hash_to_text_idx: HashMap<String, usize> = HashMap::new();

    for ck in &snap.chunks {
        let chash = chunk_content_hash(ck);
        let existing_vec = prev_vec.and_then(|v| {
            v.vector_by_chunk_id(&ck.chunk_id)
                .or_else(|| v.vector_by_content_hash(&chash))
                .or_else(|| legacy_hash_to_slot.get(&chash).and_then(|&slot| v.vector_by_slot(slot)))
        });
        if let Some(existing) = existing_vec {
            reused_entries.push((ck.chunk_id.clone(), chash, existing.to_vec()));
        } else {
            let text_idx = match pending_hash_to_text_idx.get(&chash) {
                Some(&idx) => idx,
                None => {
                    let idx = missing_unique_texts.len();
                    missing_unique_texts.push(chunk_embedding_text(ck));
                    pending_hash_to_text_idx.insert(chash.clone(), idx);
                    idx
                }
            };
            missing_ids.push(ck.chunk_id.clone());
            missing_hashes.push(chash);
            missing_text_idx.push(text_idx);
        }
    }

    VectorReusePlan {
        reused_entries,
        missing_ids,
        missing_hashes,
        missing_unique_texts,
        missing_text_idx,
    }
}

#[cfg(test)]
pub(super) fn reconcile_vector_reuse(
    snap: &BaseSnapshot,
    prev_vec: Option<&VectorIndex>,
) -> (HashMap<String, Vec<f32>>, Vec<String>, Vec<String>) {
    let plan = reconcile_vector_reuse_with_hashes(snap, prev_vec, None);
    let next_vectors = plan
        .reused_entries
        .into_iter()
        .map(|(cid, _, v)| (cid, v))
        .collect();
    let missing_texts = plan
        .missing_text_idx
        .iter()
        .map(|&idx| plan.missing_unique_texts[idx].clone())
        .collect();
    (next_vectors, plan.missing_ids, missing_texts)
}
pub(super) fn cleanup_old_vector_indexes(root: &Path, base_id: &str, keep_gen: u64) {
    let dir = base_dir(root, base_id);
    let has_keep_bin = vector_bin_path(root, base_id, keep_gen).exists();
    if let Ok(entries) = fs::read_dir(&dir) {
        let keep_bin = format!("vec-{}.bin", keep_gen);
        let keep_json = format!("vec-{}.json", keep_gen);
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let is_vec_file = name.starts_with("vec-")
                && (name.ends_with(".bin") || name.ends_with(".json"));
            if !is_vec_file {
                continue;
            }
            let keep = name == keep_bin || (!has_keep_bin && name == keep_json);
            if !keep {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}
#[cfg(test)]
pub(super) fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0f64;
    let mut na = 0.0f64;
    let mut nb = 0.0f64;
    for (x, y) in a.iter().zip(b.iter()) {
        let xf = *x as f64;
        let yf = *y as f64;
        dot += xf * yf;
        na += xf * xf;
        nb += yf * yf;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom <= 1e-9 {
        0.0
    } else {
        (dot / denom) as f32
    }
}
