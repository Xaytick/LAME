use std::path::Path;
use std::sync::OnceLock;

use super::storage::short_hash;
use super::types::KnowledgeChunk;
use super::{CHUNK_OVERLAP_LINES, MAX_CHUNK_CHARS, MAX_CHUNK_LINES};

// ---------------------------------------------------------------- 文本规范化与分块

fn normalize_newlines(s: &str) -> String {
    if !s.contains('\r') {
        return s.to_string();
    }
    s.replace("\r\n", "\n").replace('\r', "\n")
}

pub(super) fn is_markdown_path(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    matches!(ext.as_str(), "md" | "markdown" | "mdown" | "mkd")
}

#[derive(Debug, Default, Clone)]
pub(super) struct DocMetadata {
    pub(super) doc_title: String,
    pub(super) tags: Vec<String>,
    pub(super) aliases: Vec<String>,
    pub(super) links: Vec<String>,
    pub(super) updated_date: String,
}

pub(super) fn push_unique_capped(list: &mut Vec<String>, item: String, cap: usize) {
    let clean = item.trim().to_string();
    if clean.is_empty() || list.len() >= cap {
        return;
    }
    if !list.iter().any(|x| x.eq_ignore_ascii_case(&clean)) {
        list.push(clean);
    }
}

fn strip_quotes(s: &str) -> String {
    let t = s.trim();
    if t.len() >= 2 && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\''))) {
        t[1..t.len() - 1].trim().to_string()
    } else {
        t.to_string()
    }
}

fn parse_yaml_inline_list(val: &str) -> Vec<String> {
    let trimmed = val.trim();
    let inner = if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() >= 2 {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    inner
        .split(|c| c == ',' || c == '，')
        .map(|s| strip_quotes(s).trim_start_matches('#').trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn is_hex_color(s: &str) -> bool {
    matches!(s.len(), 3 | 6 | 8) && s.chars().all(|c| c.is_ascii_hexdigit())
}

fn normalize_link_target(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() || t.starts_with('#') {
        return None;
    }
    let lower = t.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:") {
        return None;
    }
    let no_frag = t.split('#').next().unwrap_or("");
    let no_query = no_frag.split('?').next().unwrap_or("").trim();
    if no_query.is_empty() {
        return None;
    }
    let norm = no_query.replace('\\', "/").trim_start_matches("./").to_string();
    if norm.is_empty() { None } else { Some(norm) }
}

fn tag_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?:^|[\s(（\[])#([\p{L}\p{N}_\-/]{2,32})").unwrap())
}

fn md_link_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"\[[^\]]+\]\(([^)\s]+)\)").unwrap())
}

fn wiki_link_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"\[\[([^\]]+)\]\]").unwrap())
}

/// 解析 Markdown 元数据：YAML Frontmatter（title/tags/aliases）、正文 #标签 以及相对链接 / [[双链]]。
pub(super) fn parse_markdown_metadata(raw_text: &str) -> DocMetadata {
    let mut meta = DocMetadata::default();
    let normalized = normalize_newlines(raw_text);
    let lines: Vec<&str> = normalized.split('\n').collect();
    if lines.is_empty() {
        return meta;
    }

    let mut body_start = 0usize;
    if lines[0].trim() == "---" {
        let mut active_list_key: Option<&str> = None;
        let max_end = lines.len().min(80);
        for i in 1..max_end {
            let trimmed = lines[i].trim();
            if trimmed == "---" || trimmed == "..." {
                body_start = i + 1;
                break;
            }
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some(item) = trimmed.strip_prefix("- ") {
                let clean = strip_quotes(item).trim_start_matches('#').trim().to_string();
                match active_list_key {
                    Some("tags") => push_unique_capped(&mut meta.tags, clean, 32),
                    Some("aliases") => push_unique_capped(&mut meta.aliases, clean, 32),
                    _ => {}
                }
                continue;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim().to_lowercase();
                let val = v.trim();
                active_list_key = None;
                match key.as_str() {
                    "title" => {
                        let t = strip_quotes(val);
                        if !t.is_empty() {
                            meta.doc_title = t;
                        }
                    }
                    "tags" | "tag" => {
                        if val.is_empty() {
                            active_list_key = Some("tags");
                        } else {
                            for t in parse_yaml_inline_list(val) {
                                push_unique_capped(&mut meta.tags, t, 32);
                            }
                        }
                    }
                    "aliases" | "alias" => {
                        if val.is_empty() {
                            active_list_key = Some("aliases");
                        } else {
                            for a in parse_yaml_inline_list(val) {
                                push_unique_capped(&mut meta.aliases, a, 32);
                            }
                        }
                    }
                    "updated" => {
                        let d = strip_quotes(val);
                        if !d.is_empty() {
                            meta.updated_date = d.chars().take(10).collect();
                        }
                    }
                    "date" => {
                        let d = strip_quotes(val);
                        if !d.is_empty() && meta.updated_date.is_empty() {
                            meta.updated_date = d.chars().take(10).collect();
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    let tag_re = tag_regex();
    let md_link_re = md_link_regex();
    let wiki_link_re = wiki_link_regex();

    let mut in_fence = false;
    let mut fence_char = '`';
    for line in &lines[body_start..] {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let ch = trimmed.chars().next().unwrap_or('`');
            if !in_fence {
                in_fence = true;
                fence_char = ch;
            } else if ch == fence_char {
                in_fence = false;
            }
            continue;
        }
        if in_fence {
            continue;
        }
        if line.contains('#') && parse_atx_heading(trimmed).is_none() {
            for cap in tag_re.captures_iter(line) {
                if let Some(m) = cap.get(1) {
                    let tag = m.as_str();
                    if !is_hex_color(tag) {
                        push_unique_capped(&mut meta.tags, tag.to_string(), 32);
                    }
                }
            }
        }
        if line.contains("](") {
            for cap in md_link_re.captures_iter(line) {
                if let Some(m) = cap.get(1) {
                    if let Some(target) = normalize_link_target(m.as_str()) {
                        push_unique_capped(&mut meta.links, target, 64);
                    }
                }
            }
        }
        if line.contains("[[") {
            for cap in wiki_link_re.captures_iter(line) {
                if let Some(m) = cap.get(1) {
                    let raw_t = m.as_str().split('|').next().unwrap_or("").split('#').next().unwrap_or("").trim();
                    if !raw_t.is_empty() {
                        push_unique_capped(&mut meta.links, raw_t.to_string(), 64);
                    }
                }
            }
        }
    }

    meta
}

/// 片段锚点：优先用标题路径，非 Markdown 或裸文本用首个非空行。
/// 锚点不依赖行号，因此原文前面插入内容后仍可定位。
fn chunk_anchor(lines: &[&str], heading_path: &str) -> (String, String) {
    let first = lines
        .iter()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim())
        .unwrap_or("");
    let title = if heading_path.trim().is_empty() {
        first.chars().take(80).collect()
    } else {
        heading_path.trim().to_string()
    };
    let hash = short_hash(&format!("{}:{}", title, first))[..12].to_string();
    (title, hash)
}

fn chunk_note_id(source_id: &str, anchor_title: &str, anchor_hash: &str, ordinal: usize) -> String {
    format!(
        "nt-{}",
        &short_hash(&format!("{}:{}:{}:{}", source_id, anchor_title, anchor_hash, ordinal))[..14]
    )
}

/// 旧快照迁移用：没有完整锚点时至少给出可追踪的 note_id。
pub(super) fn legacy_chunk_identity(ck: &KnowledgeChunk) -> (String, String, String) {
    let title = if ck.heading_path.trim().is_empty() {
        ck.text.lines().find(|l| !l.trim().is_empty()).unwrap_or("").chars().take(80).collect()
    } else {
        ck.heading_path.clone()
    };
    let hash = short_hash(&format!("legacy:{}:{}", title, ck.text))[..12].to_string();
    let note_id = format!("nt-{}", &short_hash(&format!("{}:{}:{}", ck.source_id, title, hash))[..14]);
    (note_id, title, hash)
}

fn push_windowed_chunks(
    out: &mut Vec<KnowledgeChunk>,
    source_id: &str,
    revision: &str,
    lines: &[&str],
    start_line_1: usize,
    heading_path: &str,
    ordinal: &mut usize,
) {
    if lines.is_empty() {
        return;
    }
    let (anchor_title, anchor_hash) = chunk_anchor(lines, heading_path);
    let mut idx = 0usize;
    while idx < lines.len() {
        let mut end = idx;
        let mut char_count = 0usize;
        while end < lines.len() && (end - idx) < MAX_CHUNK_LINES {
            let line_len = lines[end].chars().count() + 1;
            if end > idx && char_count + line_len > MAX_CHUNK_CHARS {
                break;
            }
            char_count += line_len;
            end += 1;
        }
        if end == idx {
            end += 1;
        }
        let body = lines[idx..end].join("\n");
        if !body.trim().is_empty() {
            let ls = start_line_1 + idx;
            let le = start_line_1 + end - 1;
            let chunk_id = format!("ck-{}", &short_hash(&format!("{}:{}:{}-{}", source_id, revision, ls, le))[..14]);
            let note_id = chunk_note_id(source_id, &anchor_title, &anchor_hash, *ordinal);
            *ordinal += 1;
            out.push(KnowledgeChunk {
                chunk_id,
                note_id,
                anchor_title: anchor_title.clone(),
                anchor_hash: anchor_hash.clone(),
                source_id: source_id.to_string(),
                source_revision: revision.to_string(),
                text: body,
                line_start: ls,
                line_end: le,
                heading_path: heading_path.to_string(),
            });
        }
        if end >= lines.len() {
            break;
        }
        let step_back = if end - idx > CHUNK_OVERLAP_LINES {
            CHUNK_OVERLAP_LINES
        } else {
            0
        };
        idx = end - step_back;
    }
}

fn markdown_body_start_line(lines: &[&str]) -> usize {
    if lines.first().map(|l| l.trim()) != Some("---") {
        return 0;
    }
    let max_end = lines.len().min(80);
    for i in 1..max_end {
        let trimmed = lines[i].trim();
        if trimmed == "---" || trimmed == "..." {
            if lines[1..i].iter().any(|l| l.contains(':')) {
                return i + 1;
            }
            return 0;
        }
    }
    0
}

fn section_has_body_content(section_lines: &[&str]) -> bool {
    let mut skipped_leading_heading = false;
    for line in section_lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !skipped_leading_heading && parse_atx_heading(trimmed).is_some() {
            skipped_leading_heading = true;
            continue;
        }
        return true;
    }
    false
}

/// 纯文本/Markdown 分块：Markdown 按标题与代码围栏切分，超长段或非 Markdown 按滑窗兜底。
#[allow(dead_code)]
pub fn chunk_text(
    source_id: &str,
    revision: &str,
    raw_text: &str,
    markdown: bool,
) -> Vec<KnowledgeChunk> {
    chunk_text_for_profile(source_id, revision, raw_text, markdown, "general")
}

/// 按知识库场景（profile）分块：
/// - `memory` + Markdown：提高单节软上限（80 行 / 1800 字符），尽量保持 `##` 经验条目原子性；
/// - `work` + 纯文本：按空行自然段聚合，避免会议纪要/周报被生硬截断。
pub fn chunk_text_for_profile(
    source_id: &str,
    revision: &str,
    raw_text: &str,
    markdown: bool,
    profile: &str,
) -> Vec<KnowledgeChunk> {
    let normalized = normalize_newlines(raw_text);
    let lines: Vec<&str> = normalized.split('\n').collect();
    if lines.is_empty() {
        return Vec::new();
    }

    let mut chunks = Vec::new();
    if !markdown {
        if profile == "work" {
            flush_markdown_section_with_limits(
                &mut chunks,
                source_id,
                revision,
                &lines,
                1,
                "",
                MAX_CHUNK_LINES,
                MAX_CHUNK_CHARS,
            );
        } else {
            let mut ordinal = 0usize;
            push_windowed_chunks(&mut chunks, source_id, revision, &lines, 1, "", &mut ordinal);
        }
        return chunks;
    }

    let (max_lines, max_chars) = if profile == "memory" {
        (80usize, 1800usize)
    } else {
        (MAX_CHUNK_LINES, MAX_CHUNK_CHARS)
    };

    // Markdown：跳过顶部 YAML Frontmatter，跟踪标题栈与代码围栏，不在代码围栏内部把 `# 注释` 当作标题切开
    let body_start = markdown_body_start_line(&lines);
    let mut headings: Vec<(usize, String)> = Vec::new();
    let mut sec_start = body_start;
    let mut in_fence = false;
    let mut fence_char = '`';

    let format_heading_path = |stack: &[(usize, String)]| -> String {
        stack.iter().map(|(_, t)| t.as_str()).collect::<Vec<_>>().join(" / ")
    };

    for (i, line) in lines.iter().enumerate().skip(body_start) {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let ch = trimmed.chars().next().unwrap_or('`');
            if !in_fence {
                in_fence = true;
                fence_char = ch;
            } else if ch == fence_char {
                in_fence = false;
            }
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some((level, title)) = parse_atx_heading(trimmed) {
            if i > sec_start {
                let slice = &lines[sec_start..i];
                let skip_empty_container = !section_has_body_content(slice)
                    && (headings.is_empty()
                        || headings.last().map(|(l, _)| level > *l).unwrap_or(false));
                if !skip_empty_container {
                    let hp = format_heading_path(&headings);
                    flush_markdown_section_with_limits(
                        &mut chunks,
                        source_id,
                        revision,
                        slice,
                        sec_start + 1,
                        &hp,
                        max_lines,
                        max_chars,
                    );
                }
            }
            while headings.last().map(|(l, _)| *l >= level).unwrap_or(false) {
                headings.pop();
            }
            headings.push((level, title));
            sec_start = i;
        }
    }

    if sec_start < lines.len() {
        let hp = format_heading_path(&headings);
        flush_markdown_section_with_limits(
            &mut chunks,
            source_id,
            revision,
            &lines[sec_start..],
            sec_start + 1,
            &hp,
            max_lines,
            max_chars,
        );
    }

    chunks
}

fn parse_atx_heading(trimmed: &str) -> Option<(usize, String)> {
    let hashes = trimmed.chars().take_while(|c| *c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        return None;
    }
    Some((hashes, title.to_string()))
}

fn flush_markdown_section_with_limits(
    out: &mut Vec<KnowledgeChunk>,
    source_id: &str,
    revision: &str,
    lines: &[&str],
    start_line_1: usize,
    heading_path: &str,
    max_lines: usize,
    max_chars: usize,
) {
    let total_chars: usize = lines.iter().map(|l| l.chars().count() + 1).sum();
    if lines.len() <= max_lines && total_chars <= max_chars {
        let joined = lines.join("\n");
        if !joined.trim().is_empty() {
            let ls = start_line_1;
            let le = start_line_1 + lines.len() - 1;
            let chunk_id = format!("ck-{}", &short_hash(&format!("{}:{}:{}-{}", source_id, revision, ls, le))[..14]);
            let (anchor_title, anchor_hash) = chunk_anchor(lines, heading_path);
            let note_id = chunk_note_id(source_id, &anchor_title, &anchor_hash, 0);
            out.push(KnowledgeChunk {
                chunk_id,
                note_id,
                anchor_title,
                anchor_hash,
                source_id: source_id.to_string(),
                source_revision: revision.to_string(),
                text: joined,
                line_start: ls,
                line_end: le,
                heading_path: heading_path.to_string(),
            });
        }
        return;
    }

    // 尽量按空行段落合并，同时保持代码围栏完整；单个超长块再用滑窗切分
    let mut block_start = 0usize;
    let mut in_fence = false;
    let mut fence_char = '`';
    let mut blocks: Vec<(usize, usize)> = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let ch = trimmed.chars().next().unwrap_or('`');
            if !in_fence {
                in_fence = true;
                fence_char = ch;
            } else if ch == fence_char {
                in_fence = false;
            }
        }
        if !in_fence && line.trim().is_empty() {
            if i > block_start {
                blocks.push((block_start, i));
            }
            block_start = i + 1;
        }
    }
    if block_start < lines.len() {
        blocks.push((block_start, lines.len()));
    }

    let mut ordinal = 0usize;
    let mut acc_start: Option<usize> = None;
    let mut acc_end = 0usize;
    let mut acc_chars = 0usize;
    for (bs, be) in blocks {
        let b_chars: usize = lines[bs..be].iter().map(|l| l.chars().count() + 1).sum();
        let b_lines = be - bs;
        if let Some(s) = acc_start {
            if (be - s) <= max_lines && (acc_chars + b_chars) <= max_chars {
                acc_end = be;
                acc_chars += b_chars;
                continue;
            }
            push_windowed_chunks(
                out,
                source_id,
                revision,
                &lines[s..acc_end],
                start_line_1 + s,
                heading_path,
                &mut ordinal,
            );
            acc_start = None;
            acc_chars = 0;
        }
        if b_lines <= max_lines && b_chars <= max_chars {
            acc_start = Some(bs);
            acc_end = be;
            acc_chars = b_chars;
        } else {
            push_windowed_chunks(
                out,
                source_id,
                revision,
                &lines[bs..be],
                start_line_1 + bs,
                heading_path,
                &mut ordinal,
            );
        }
    }
    if let Some(s) = acc_start {
        push_windowed_chunks(
            out,
            source_id,
            revision,
            &lines[s..acc_end],
            start_line_1 + s,
            heading_path,
            &mut ordinal,
        );
    }
}
