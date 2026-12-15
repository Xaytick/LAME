// 工作区全文搜索与快速文件索引命令。
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::fs_ops::IGNORE_DIRS;
use crate::path_safety::{decode_bytes, is_probably_binary};

#[derive(Default)]
pub struct SearchCancels(Mutex<HashMap<String, Arc<AtomicBool>>>);

#[derive(serde::Serialize, Debug)]
pub struct FileMatch {
    pub path: String,
    pub matches: Vec<LineMatch>,
    pub truncated: bool,
}

#[derive(serde::Serialize, Debug)]
pub struct LineMatch {
    pub line: usize,      // 1-based
    pub col: usize,       // 1-based 字符列
    pub match_len: usize, // 匹配字符长度
    pub line_text: String,
}

pub(crate) const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB 单文件上限

pub(crate) fn search_in_files_impl(
    dir: &str,
    pattern: &str,
    case_sensitive: bool,
    use_regex: bool,
    extensions: &[String],
    cancel: Option<&AtomicBool>,
) -> Result<Vec<FileMatch>, String> {
    if pattern.is_empty() {
        return Ok(Vec::new());
    }
    // 统一走 RegexBuilder 处理正则模式和大小写不敏感字面量，保证匹配偏移始终是原 line 的
    // 合法 UTF-8 字节边界（杜绝 İ / ẞ / K / Ⱥ 等小写后字节长度变化导致的切片 panic）。
    let re: Option<regex::Regex> = if use_regex {
        Some(
            regex::RegexBuilder::new(pattern)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| format!("正则无效：{}", e))?,
        )
    } else if !case_sensitive {
        Some(
            regex::RegexBuilder::new(&regex::escape(pattern))
                .case_insensitive(true)
                .build()
                .map_err(|e| format!("搜索模式无效：{}", e))?,
        )
    } else {
        None
    };

    let allow_all_text = extensions.iter().any(|e| e.trim() == "*");
    let exts: Vec<String> = if extensions.is_empty() {
        vec![
            "md".into(),
            "markdown".into(),
            "mdown".into(),
            "mkd".into(),
            "txt".into(),
        ]
    } else {
        extensions
            .iter()
            .map(|e| e.trim().trim_start_matches('.').to_lowercase())
            .filter(|e| !e.is_empty())
            .collect()
    };

    const MAX_FILES: usize = 2000;
    const MAX_PER_FILE: usize = 500;
    const MAX_TOTAL: usize = 5000;
    const MAX_LINE_TEXT: usize = 300;

    let mut results: Vec<FileMatch> = Vec::new();
    let mut total = 0usize;
    let mut file_count = 0usize;
    let mut stack: Vec<PathBuf> = vec![PathBuf::from(dir)];

    'outer: while let Some(cur) = stack.pop() {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            break 'outer;
        }
        let rd = match fs::read_dir(&cur) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for entry in rd.flatten() {
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed))
                || file_count >= MAX_FILES
                || total >= MAX_TOTAL
            {
                break 'outer;
            }
            let path = entry.path();
            let ftype = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if ftype.is_symlink() {
                continue;
            }
            if ftype.is_dir() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') || IGNORE_DIRS.contains(&name.as_str()) {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !allow_all_text {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if !exts.contains(&ext) {
                    continue;
                }
            }
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if !meta.is_file() || meta.len() > MAX_SEARCH_FILE_BYTES {
                continue;
            }
            let content = match fs::read(&path) {
                Ok(c) => c,
                Err(_) => continue,
            };
            if is_probably_binary(&content) {
                continue;
            }
            let text = decode_bytes(&content);
            let mut file_matches: Vec<LineMatch> = Vec::new();
            let mut file_truncated = false;
            for (i, line) in text.lines().enumerate() {
                if (i & 255) == 0 && cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    break 'outer;
                }
                let span = if let Some(re) = &re {
                    re.find(line).map(|m| (m.start(), m.end()))
                } else {
                    line.find(pattern).map(|s| (s, s + pattern.len()))
                };
                if let Some((start, end)) = span {
                    if file_matches.len() >= MAX_PER_FILE || total >= MAX_TOTAL {
                        file_truncated = true;
                        break;
                    }
                    let char_col = line[..start].chars().count();
                    let match_len = line[start..end].chars().count();
                    file_matches.push(LineMatch {
                        line: i + 1,
                        col: char_col + 1,
                        match_len,
                        line_text: line.chars().take(MAX_LINE_TEXT).collect(),
                    });
                    total += 1;
                }
            }
            if !file_matches.is_empty() {
                results.push(FileMatch {
                    path: path.to_string_lossy().to_string(),
                    matches: file_matches,
                    truncated: file_truncated,
                });
                file_count += 1;
            }
        }
    }
    Ok(results)
}

#[tauri::command]
pub async fn search_in_files(
    dir: String,
    pattern: String,
    case_sensitive: bool,
    use_regex: bool,
    extensions: Vec<String>,
    operation_id: Option<String>,
    state: tauri::State<'_, SearchCancels>,
) -> Result<Vec<FileMatch>, String> {
    let cancel_flag = operation_id.as_ref().map(|op_id| {
        let flag = Arc::new(AtomicBool::new(false));
        state
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(op_id.clone(), flag.clone());
        flag
    });
    let cancel_for_task = cancel_flag.clone();
    let join_res = tauri::async_runtime::spawn_blocking(move || {
        search_in_files_impl(
            &dir,
            &pattern,
            case_sensitive,
            use_regex,
            &extensions,
            cancel_for_task.as_deref(),
        )
    })
    .await;

    if let Some(op_id) = operation_id {
        state.0.lock().unwrap_or_else(|e| e.into_inner()).remove(&op_id);
    }
    join_res.map_err(|e| format!("搜索任务异常：{}", e))?
}

#[tauri::command]
pub fn search_cancel(
    operation_id: String,
    state: tauri::State<'_, SearchCancels>,
) -> Result<(), String> {
    if let Some(flag) = state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&operation_id)
    {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[derive(serde::Serialize)]
pub struct SearchFileEntry {
    pub name: String,
    pub path: String,
    pub relative_path: String,
}

/// 快速打开用的文件清单：递归遍历工作区（在阻塞线程池执行），按扩展名过滤（None = 全收），带深度与数量上限。
#[tauri::command]
pub async fn search_files(
    path: String,
    extensions: Option<Vec<String>>,
    max_results: Option<usize>,
    show_hidden: Option<bool>,
) -> Result<Vec<SearchFileEntry>, String> {
    let hidden = show_hidden.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let exts: Option<Vec<String>> = extensions.map(|v| {
            v.into_iter()
                .map(|e| e.to_lowercase())
                .filter(|e| !e.is_empty())
                .collect()
        });
        let max = max_results.unwrap_or(20000).max(1);
        let root = Path::new(&path);
        let mut results: Vec<SearchFileEntry> = Vec::new();
        let mut dir_count: usize = 0;
        if root.is_dir() {
            search_files_walk(
                root,
                root,
                exts.as_deref(),
                hidden,
                &mut results,
                &mut dir_count,
                0,
                24,
                8000,
                max,
            );
        }
        results
    })
    .await
    .map_err(|e| format!("文件索引失败：{}", e))
}

#[allow(clippy::too_many_arguments)]
fn search_files_walk(
    dir: &Path,
    root: &Path,
    exts: Option<&[String]>,
    show_hidden: bool,
    results: &mut Vec<SearchFileEntry>,
    dir_count: &mut usize,
    depth: usize,
    max_depth: usize,
    max_dirs: usize,
    max_results: usize,
) {
    if depth > max_depth || *dir_count > max_dirs || results.len() >= max_results {
        return;
    }
    *dir_count += 1;
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return, // 权限不足的目录：跳过，不影响其它分支
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let ftype = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if ftype.is_symlink() {
            continue;
        }
        if ftype.is_dir() {
            let is_vcs = matches!(name.as_str(), ".git" | ".svn" | ".hg");
            if is_vcs
                || (!show_hidden && IGNORE_DIRS.contains(&name.as_str()))
                || (show_hidden && !name.starts_with('.') && IGNORE_DIRS.contains(&name.as_str()))
            {
                continue;
            }
            search_files_walk(
                &path,
                root,
                exts,
                show_hidden,
                results,
                dir_count,
                depth + 1,
                max_depth,
                max_dirs,
                max_results,
            );
            continue;
        }
        if let Some(list) = exts {
            if list.is_empty() {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            if !list.contains(&ext) {
                continue;
            }
        }
        let relative = path
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| name.clone());
        results.push(SearchFileEntry {
            name,
            path: path.to_string_lossy().to_string(),
            relative_path: relative,
        });
        if results.len() >= max_results {
            return;
        }
    }
}
