// LAME 桌面端后端。
//
// 设计取舍（与参考实现 TizuMark 一致）：
// - 前端不做任何文件系统访问，全部经这几个 #[tauri::command] 走 Rust，IPC 入口在前端
//   收敛到 modules/tauri-api.js 一处；权限只申请窗口/对话框，不放开 fs 插件。
// - 读取时自动探测 BOM 与 GB18030，避免中文旧文件在 macOS 上变乱码。
// - 写入前统一过 safe_write_target，拦截系统目录等危险目标。
// - 目录监听用 notify，回调里无锁、无状态，异常只上报不 panic。
use base64::Engine;
use encoding_rs::{GB18030, UTF_16BE, UTF_16LE};
use md5::{Digest, Md5};
use notify::{
    Config as NotifyConfig, Event as NotifyEvent, EventKind as NotifyEventKind, RecommendedWatcher,
    RecursiveMode, Watcher,
};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::ops::Deref;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
mod ai;
mod history;
mod knowledge;
mod menu;

use tauri::{Emitter, Manager};

// ---------------------------------------------------------------- 基础工具

const MAX_READ_FILE_BYTES: u64 = 20 * 1024 * 1024; // 20 MiB
const BINARY_SNIFF_BYTES: usize = 8192;
const MAX_FETCH_IMAGE_BYTES: usize = 25 * 1024 * 1024; // 25 MiB

static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn error_code_for_kind(kind: &str) -> &'static str {
    match kind {
        "NotFound" => "E_NOT_FOUND",
        "PermissionDenied" => "E_PERMISSION",
        "Locked" => "E_LOCKED",
        "Binary" => "E_BINARY",
        "TooLarge" => "E_TOO_LARGE",
        "AlreadyExists" => "E_ALREADY_EXISTS",
        _ => "E_IO",
    }
}

// 结构化错误：前端按 kind 映射到 E_NOT_FOUND / E_PERMISSION / E_LOCKED / E_BINARY /
// E_TOO_LARGE / E_ALREADY_EXISTS / E_IO，给出可行动的提示。
fn io_error_json(kind: &str, path: &str, message: &str) -> String {
    serde_json::json!({
        "kind": kind,
        "code": error_code_for_kind(kind),
        "path": path,
        "message": message,
    })
    .to_string()
}

fn io_err_kind(e: &std::io::Error) -> &'static str {
    match e.kind() {
        std::io::ErrorKind::NotFound => "NotFound",
        std::io::ErrorKind::PermissionDenied => "PermissionDenied",
        std::io::ErrorKind::AlreadyExists => "AlreadyExists",
        _ => match e.raw_os_error() {
            // Windows ERROR_SHARING_VIOLATION；macOS 上是别的码，靠 kind 兜住
            Some(32) => "Locked",
            _ => "Io",
        },
    }
}

// 解码文本：优先识别 UTF-8 / UTF-16 LE / UTF-16 BE BOM，无 BOM 时优先 UTF-8，
// 失败回落 GB18030 —— 覆盖 Windows 上记事本/WordPad 时代留下的中文文档。
fn decode_bytes(raw: &[u8]) -> String {
    if raw.len() >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
        let stripped = &raw[3..];
        if let Ok(s) = String::from_utf8(stripped.to_vec()) {
            return s;
        }
        let (cow, _, _) = GB18030.decode(stripped);
        return cow.into_owned();
    }
    if raw.len() >= 2 && raw[0] == 0xFF && raw[1] == 0xFE {
        let (cow, _) = UTF_16LE.decode_without_bom_handling(&raw[2..]);
        return cow.into_owned();
    }
    if raw.len() >= 2 && raw[0] == 0xFE && raw[1] == 0xFF {
        let (cow, _) = UTF_16BE.decode_without_bom_handling(&raw[2..]);
        return cow.into_owned();
    }
    if let Ok(s) = String::from_utf8(raw.to_vec()) {
        return s;
    }
    let (cow, _enc, _had_errors) = GB18030.decode(raw);
    cow.into_owned()
}

/// 探测二进制文件（NUL 字节）：先排除带 BOM 的 UTF-16 LE/BE 合法文本，避免误判。
fn is_probably_binary(raw: &[u8]) -> bool {
    if raw.is_empty() {
        return false;
    }
    if raw.len() >= 2 && raw[0] == 0xFF && raw[1] == 0xFE {
        // UTF-32 LE BOM (FF FE 00 00) 或紧跟 NUL 码点：视作二进制/不支持编码
        if raw.len() >= 4 && raw[2] == 0x00 && raw[3] == 0x00 {
            return true;
        }
        let end = raw.len().min(BINARY_SNIFF_BYTES);
        let even_end = 2 + ((end - 2) & !1);
        let (cow, _) = UTF_16LE.decode_without_bom_handling(&raw[2..even_end]);
        return cow.contains('\0');
    }
    if raw.len() >= 2 && raw[0] == 0xFE && raw[1] == 0xFF {
        let end = raw.len().min(BINARY_SNIFF_BYTES);
        let even_end = 2 + ((end - 2) & !1);
        let (cow, _) = UTF_16BE.decode_without_bom_handling(&raw[2..even_end]);
        return cow.contains('\0');
    }
    let slice = if raw.len() >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
        &raw[3..]
    } else {
        raw
    };
    slice[..slice.len().min(BINARY_SNIFF_BYTES)].contains(&0)
}

fn strip_windows_verbatim_raw(p: &str) -> String {
    if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", rest)
    } else if let Some(rest) = p.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        p.to_string()
    }
}

/// 归一化成可比较的路径字符串：统一分隔符、剥离 Windows `\\?\` / `\\.\` 前缀、
/// 去掉末尾分隔符、小写（Windows/macOS 大小写不敏感）。
fn normalize_path(p: &str) -> String {
    let mut s = p.replace('\\', "/");
    if let Some(rest) = s
        .strip_prefix("//?/UNC/")
        .or_else(|| s.strip_prefix("//?/unc/"))
    {
        s = format!("//{}", rest);
    } else if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    } else if let Some(rest) = s.strip_prefix("//./") {
        s = rest.to_string();
    }
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s.to_lowercase()
}

fn is_windows_style_abs(raw: &str) -> bool {
    let s = raw.trim();
    if s.starts_with(r"\\?\")
        || s.starts_with(r"\\.\")
        || s.starts_with("//?/")
        || s.starts_with("//./")
    {
        return true;
    }
    let bytes = s.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn lexical_normalize_windows_str(raw: &str) -> String {
    let mut s = raw.replace('\\', "/");
    let mut prefix = String::new();
    if let Some(rest) = s
        .strip_prefix("//?/UNC/")
        .or_else(|| s.strip_prefix("//?/unc/"))
    {
        prefix.push_str("//");
        s = rest.to_string();
    } else if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    } else if let Some(rest) = s.strip_prefix("//./") {
        s = rest.to_string();
    }
    let mut parts: Vec<&str> = Vec::new();
    let mut drive: Option<String> = None;
    for (idx, seg) in s.split('/').enumerate() {
        if idx == 0 && seg.len() == 2 && seg.as_bytes()[0].is_ascii_alphabetic() && seg.as_bytes()[1] == b':' {
            drive = Some(seg.to_string());
            continue;
        }
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    let body = parts.join("/");
    if let Some(d) = drive {
        if body.is_empty() {
            d
        } else {
            format!("{}/{}", d, body)
        }
    } else if !prefix.is_empty() {
        format!("{}{}", prefix, body)
    } else {
        body
    }
}

/// 逐段解析路径：对每个已存在的祖先（含符号链接和悬空符号链接）执行 canonicalize，
/// 同时按词法折叠 `.` / `..`，确保新建文件也无法借父目录符号链接或 `..` 绕过拦截。
fn resolve_path_with_ancestors(path: &Path, depth: u8) -> PathBuf {
    if depth > 16 {
        return path.to_path_buf();
    }
    let mut resolved = if path.is_absolute() {
        PathBuf::new()
    } else {
        std::env::current_dir().unwrap_or_default()
    };

    for comp in path.components() {
        match comp {
            Component::Prefix(p) => resolved.push(p.as_os_str()),
            Component::RootDir => resolved.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if let Ok(canon) = resolved.canonicalize() {
                    resolved = canon;
                }
                resolved.pop();
            }
            Component::Normal(seg) => {
                resolved.push(seg);
                if let Ok(meta) = fs::symlink_metadata(&resolved) {
                    if let Ok(canon) = resolved.canonicalize() {
                        resolved = canon;
                    } else if meta.file_type().is_symlink() {
                        if let Ok(link_target) = fs::read_link(&resolved) {
                            let combined = if link_target.is_absolute() {
                                link_target
                            } else {
                                resolved
                                    .parent()
                                    .map(|p| p.join(&link_target))
                                    .unwrap_or(link_target)
                            };
                            resolved = resolve_path_with_ancestors(&combined, depth + 1);
                        }
                    }
                }
            }
        }
    }
    resolved
}

/// 写入目标安全校验：编辑器需要读写用户任意选中的文件，故不做全盘 scope 限制，
/// 只拦截系统关键目录与自启动目录这类「写进去会危害系统或被利用做持久化」的目标。
fn safe_write_target(path: &str) -> Result<PathBuf, String> {
    if path.trim().is_empty() {
        return Err("路径为空".to_string());
    }
    if path.contains('\0') {
        return Err("路径包含非法字符".to_string());
    }
    let (resolved, norm) = if cfg!(not(windows)) && is_windows_style_abs(path) {
        let norm = lexical_normalize_windows_str(path).to_lowercase();
        (PathBuf::from(path), norm)
    } else {
        let clean_input = strip_windows_verbatim_raw(path);
        let resolved = resolve_path_with_ancestors(Path::new(&clean_input), 0);
        let norm = normalize_path(&resolved.to_string_lossy());
        (resolved, norm)
    };

    const BLOCKED_PREFIX: &[&str] = &[
        "/system",
        "/library",
        "/usr",
        "/bin",
        "/sbin",
        "/etc",
        "/private/etc",
        "/private/var/db",
        "/boot",
        "/dev",
        "/proc",
        "/sys",
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/programdata/microsoft/windows/start menu/programs/startup",
    ];
    for b in BLOCKED_PREFIX {
        if norm == *b || norm.starts_with(&format!("{}/", b)) {
            return Err(format!("拒绝写入受保护的系统路径：{}", path));
        }
    }
    Ok(resolved)
}

fn has_parent_traversal(path: &str) -> bool {
    if Path::new(path)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return true;
    }
    path.replace('\\', "/").split('/').any(|seg| seg == "..")
}

fn validate_path_segment(path: &str) -> Result<(), String> {
    if path.trim().is_empty() || path.contains('\0') {
        return Err("路径无效".to_string());
    }
    if has_parent_traversal(path) {
        return Err("路径不能包含上级目录跳转 (..)".to_string());
    }
    let normalized = path.replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    let file_name = trimmed.rsplit('/').next().unwrap_or("");
    if file_name.is_empty() || file_name == "." || file_name == ".." {
        return Err("文件名无效".to_string());
    }
    Ok(())
}

fn is_same_existing_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(ma), Ok(mb)) = (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
            return ma.dev() == mb.dev() && ma.ino() == mb.ino();
        }
        false
    }
    #[cfg(windows)]
    {
        if let (Ok(ca), Ok(cb)) = (a.canonicalize(), b.canonicalize()) {
            return normalize_path(&ca.to_string_lossy()) == normalize_path(&cb.to_string_lossy());
        }
        false
    }
    #[cfg(not(any(unix, windows)))]
    {
        a == b
    }
}

/// 原子写入：在目标目录内创建临时文件 -> write_all -> sync_all -> 保留权限 -> rename 覆盖。
/// 任意一步失败均清理临时文件，确保崩溃或磁盘满时不会把原文件截断为 0 字节。
fn atomic_write_bytes(dest: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    let existing_perms = match fs::metadata(dest) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "target path is a directory",
                ));
            }
            let perms = meta.permissions();
            if perms.readonly() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "target file is read-only",
                ));
            }
            Some(perms)
        }
        Err(_) => None,
    };

    let pid = std::process::id();
    let (mut file, tmp_path) = {
        let mut attempt = 0u32;
        loop {
            let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let candidate = parent.join(format!(".lame-tmp-{}-{}.tmp", pid, seq));
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(f) => break (f, candidate),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && attempt < 32 => {
                    attempt += 1;
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
    };

    let write_res = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    // Windows 要求重命名/删除前先关闭文件句柄
    drop(file);

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    if let Some(perms) = existing_perms {
        let _ = fs::set_permissions(&tmp_path, perms);
    }

    if let Err(e) = fs::rename(&tmp_path, dest) {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    #[cfg(unix)]
    if let Ok(dir_file) = fs::File::open(parent) {
        let _ = dir_file.sync_all();
    }

    Ok(())
}

fn files_from_args(argv: Vec<String>) -> Vec<String> {
    // argv[0] 是可执行文件自身，其余才是「双击/拖到图标上」带进来的文件
    argv.into_iter().skip(1).filter(|a| !a.starts_with('-')).collect()
}

fn app_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

// ---------------------------------------------------------------- 应用 / 窗口

struct WatcherState(Mutex<Option<RecommendedWatcher>>);

#[derive(Default)]
struct SearchCancels(Mutex<HashMap<String, Arc<AtomicBool>>>);

#[derive(Default)]
struct PendingOpenFiles {
    ready: AtomicBool,
    files: Mutex<Vec<String>>,
}

#[tauri::command]
fn open_devtools(app_handle: tauri::AppHandle) {
    if let Some(window) = app_handle.get_webview_window("main") {
        let _ = window.open_devtools();
    }
}

#[tauri::command]
fn get_cli_args(pending: tauri::State<'_, PendingOpenFiles>) -> Vec<String> {
    pending.ready.store(true, Ordering::Release);
    let mut merged = files_from_args(std::env::args().collect());
    if let Ok(mut queued) = pending.files.lock() {
        merged.extend(queued.drain(..));
    }
    let mut seen = HashSet::new();
    merged.retain(|p| seen.insert(p.clone()));
    merged
}

#[tauri::command]
fn platform() -> String {
    app_platform().to_string()
}

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    ALLOW_EXIT.store(true, Ordering::Release);
    app.exit(0);
}

/// 自绘标题栏的窗口按钮（Windows / Linux 用；macOS 走系统红绿灯，前端不调这个）。
#[tauri::command]
fn window_action(action: String, window: tauri::WebviewWindow) -> Result<(), String> {
    match action.as_str() {
        "minimize" => window.minimize().map_err(|e| e.to_string()),
        "toggle-maximize" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize().map_err(|e| e.to_string())
            } else {
                window.maximize().map_err(|e| e.to_string())
            }
        }
        "close" => window.close().map_err(|e| e.to_string()),
        "destroy" => {
            ALLOW_EXIT.store(true, Ordering::Release);
            window.destroy().map_err(|e| e.to_string())
        }
        other => Err(format!("未知的窗口操作：{}", other)),
    }
}

// ---------------------------------------------------------------- 读写文件

fn read_file_checked(path: &str) -> Result<String, String> {
    let meta = fs::metadata(path)
        .map_err(|e| io_error_json(io_err_kind(&e), path, &e.to_string()))?;
    if meta.len() > MAX_READ_FILE_BYTES {
        return Err(io_error_json(
            "TooLarge",
            path,
            &format!(
                "文件过大（{:.1} MB，上限 20 MB）",
                meta.len() as f64 / (1024.0 * 1024.0)
            ),
        ));
    }
    let raw = fs::read(path)
        .map_err(|e| io_error_json(io_err_kind(&e), path, &e.to_string()))?;
    if raw.len() as u64 > MAX_READ_FILE_BYTES {
        return Err(io_error_json(
            "TooLarge",
            path,
            &format!(
                "文件过大（{:.1} MB，上限 20 MB）",
                raw.len() as f64 / (1024.0 * 1024.0)
            ),
        ));
    }
    if is_probably_binary(&raw) {
        return Err(io_error_json(
            "Binary",
            path,
            "检测到二进制文件（包含 NUL 字节），无法作为文本打开",
        ));
    }
    Ok(decode_bytes(&raw))
}

#[tauri::command]
async fn read_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_file_checked(&path))
        .await
        .map_err(|e| io_error_json("Io", "", &e.to_string()))?
}

/// 读取打包进 App 的资源（首次启动展示的 welcome.md）：dev 模式回落到项目根目录，
/// 生产模式读 Tauri 资源目录。返回真正读到的路径，前端据此解析图片相对路径。
#[tauri::command]
fn read_bundled_file(app: tauri::AppHandle, filename: String) -> Result<serde_json::Value, String> {
    use tauri::path::BaseDirectory;
    if let Ok(p) = app.path().resolve(&filename, BaseDirectory::Resource) {
        if let Ok(bytes) = fs::read(&p) {
            return Ok(serde_json::json!({
                "content": decode_bytes(&bytes),
                "path": p.to_string_lossy().to_string(),
            }));
        }
    }
    let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    if let Some(root) = manifest_dir.parent() {
        let dev_path = root.join(&filename);
        if let Ok(bytes) = fs::read(&dev_path) {
            return Ok(serde_json::json!({
                "content": decode_bytes(&bytes),
                "path": dev_path.to_string_lossy().to_string(),
            }));
        }
        // welcome.md 在 assets/ 下，dev 模式也允许直接给相对路径
        let alt = root.join("assets").join(&filename);
        if let Ok(bytes) = fs::read(&alt) {
            return Ok(serde_json::json!({
                "content": decode_bytes(&bytes),
                "path": alt.to_string_lossy().to_string(),
            }));
        }
    }
    Err(io_error_json("NotFound", &filename, "打包资源不存在"))
}

#[tauri::command]
fn write_file(path: String, content: String) -> Result<(), String> {
    let dest = safe_write_target(&path)?;
    atomic_write_bytes(&dest, content.as_bytes())
        .map_err(|e| io_error_json(io_err_kind(&e), &path, &e.to_string()))
}

/// 排他新建文件（create_new）：若文件已存在返回 AlreadyExists 错误，绝不静默清空旧文件。
fn create_file_exclusive_impl(path: &str, content: Option<&str>) -> Result<(), String> {
    validate_path_segment(path)?;
    let dest = safe_write_target(path)?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dest)
        .map_err(|e| io_error_json(io_err_kind(&e), path, &e.to_string()))?;
    let res = (|| -> std::io::Result<()> {
        if let Some(text) = content {
            if !text.is_empty() {
                file.write_all(text.as_bytes())?;
            }
        }
        file.sync_all()?;
        Ok(())
    })();
    drop(file);
    if let Err(e) = res {
        let _ = fs::remove_file(&dest);
        return Err(io_error_json(io_err_kind(&e), path, &e.to_string()));
    }
    Ok(())
}

#[tauri::command]
fn create_file_exclusive(path: String, content: Option<String>) -> Result<(), String> {
    create_file_exclusive_impl(&path, content.as_deref())
}

/// 导出 PNG / PDF 时前端只有 base64（canvas.toDataURL），比传 Vec<u8> 省一层 JSON 数组展开。
#[tauri::command]
fn save_base64_file(path: String, base64_data: String) -> Result<(), String> {
    let dest = safe_write_target(&path)?;
    let data = base64_data.split(',').next_back().unwrap_or(&base64_data);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("base64 解码失败：{}", e))?;
    atomic_write_bytes(&dest, &bytes).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_binary_file(path: String, contents: Vec<u8>) -> Result<(), String> {
    let dest = safe_write_target(&path)?;
    atomic_write_bytes(&dest, &contents).map_err(|e| e.to_string())
}

#[tauri::command]
fn ensure_dir(path: String) -> Result<(), String> {
    safe_write_target(&path)?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[derive(serde::Serialize, Clone, Copy)]
struct FileMeta {
    mtime: u64,
    size: u64,
}

#[tauri::command]
fn file_meta(path: String) -> Result<Option<FileMeta>, String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(p).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Ok(None);
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(Some(FileMeta { mtime, size: meta.len() }))
}

#[tauri::command]
fn is_directory(path: String) -> bool {
    std::path::Path::new(&path).is_dir()
}

// ---------------------------------------------------------------- 目录树

// 重型/非笔记目录：不进树、不参与搜索，避免 node_modules 之类把树和搜索结果撑爆。
const IGNORE_DIRS: &[&str] = &[
    ".git", ".svn", ".hg", ".idea", ".vscode", "node_modules", "dist", "src-tauri", "target",
    "build", "out", "bin", "obj", "__pycache__", ".venv", "venv",
];

// 单目录条目上限：防止某个上万文件的目录把 DOM 卡死；先扫描排序再截断保证结果稳定。
const MAX_DIR_ENTRIES: usize = 3000;
const MAX_DIR_SCAN: usize = 30_000;

#[derive(serde::Serialize, Clone, Debug)]
struct DirEntryInfo {
    name: String,
    path: String,
    is_dir: bool,
    created: u64,
    mtime: u64,
    size: u64,
}

#[derive(serde::Serialize, Debug)]
struct DirListing {
    entries: Vec<DirEntryInfo>,
    truncated: bool,
}

impl Deref for DirListing {
    type Target = Vec<DirEntryInfo>;
    fn deref(&self) -> &Self::Target {
        &self.entries
    }
}

fn list_dir_impl(path: &str, show_hidden: bool, max_entries: usize) -> Result<DirListing, String> {
    let p = Path::new(path);
    let mut entries: Vec<DirEntryInfo> = Vec::new();
    let read = fs::read_dir(p)
        .map_err(|e| io_error_json(io_err_kind(&e), path, &e.to_string()))?;
    let mut hit_scan_cap = false;
    let scan_limit = MAX_DIR_SCAN.max(max_entries.saturating_mul(2));
    for entry in read.flatten() {
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = meta.is_dir();
        let name = entry.file_name().to_string_lossy().to_string();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        if is_dir {
            let is_vcs = matches!(name.as_str(), ".git" | ".svn" | ".hg");
            if is_vcs
                || (!show_hidden && IGNORE_DIRS.contains(&name.as_str()))
                || (show_hidden && !name.starts_with('.') && IGNORE_DIRS.contains(&name.as_str()))
            {
                continue;
            }
        }
        let secs = |t: std::io::Result<std::time::SystemTime>| {
            t.ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0)
        };
        entries.push(DirEntryInfo {
            name,
            path: entry.path().to_string_lossy().to_string(),
            is_dir,
            created: secs(meta.created()),
            mtime: secs(meta.modified()),
            size: if is_dir { 0 } else { meta.len() },
        });
        if entries.len() >= scan_limit {
            hit_scan_cap = true;
            break;
        }
    }
    entries.sort_by(|a, b| {
        if a.is_dir != b.is_dir {
            return if a.is_dir {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        a.name.to_lowercase().cmp(&b.name.to_lowercase())
    });
    let truncated = hit_scan_cap || entries.len() > max_entries;
    if entries.len() > max_entries {
        entries.truncate(max_entries);
    }
    Ok(DirListing { entries, truncated })
}

#[tauri::command]
fn list_dir(path: String, show_hidden: Option<bool>) -> Result<DirListing, String> {
    list_dir_impl(&path, show_hidden.unwrap_or(false), MAX_DIR_ENTRIES)
}

/// 在系统文件管理器里定位文件（macOS `open -R`、Windows `explorer /select,`、Linux 打开父目录）。
#[tauri::command]
fn reveal_in_folder(path: String, is_dir: bool) -> Result<(), String> {
    if path.is_empty() {
        return Err("path is empty".to_string());
    }
    let path = strip_windows_verbatim_raw(&path);
    let spawn_res = if is_dir {
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open").args(["--", &path]).spawn()
        }
        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("explorer").arg(&path).spawn()
        }
        #[cfg(target_os = "linux")]
        {
            std::process::Command::new("gio")
                .args(["open", "--", &path])
                .spawn()
                .or_else(|_| std::process::Command::new("xdg-open").arg(&path).spawn())
        }
    } else {
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open").args(["-R", "--", &path]).spawn()
        }
        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("explorer").args(["/select,", &path]).spawn()
        }
        #[cfg(target_os = "linux")]
        {
            let parent = Path::new(&path)
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| path.clone());
            std::process::Command::new("gio")
                .args(["open", "--", &parent])
                .spawn()
                .or_else(|_| std::process::Command::new("xdg-open").arg(parent).spawn())
        }
    };
    spawn_res.map_err(|e| format!("无法启动文件管理器 ({}): {}", path, e))?;
    Ok(())
}

/// 校验外部打开目标：只允许 http/https/mailto URL 或已存在的非可执行本地文件/目录，
/// 杜绝命令注入（Windows cmd 元字符 / 危险 URI scheme / Unix 选项注入）。
fn validate_open_target(target: &str) -> Result<String, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("target is empty".to_string());
    }
    if trimmed.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("目标包含非法控制字符".to_string());
    }

    // 区分 URL scheme（长度 >= 2 且符合 RFC 3986 scheme 字符）与 Windows 盘符（如 C:\...）
    if let Some(colon_idx) = trimmed.find(':') {
        let maybe_scheme = &trimmed[..colon_idx];
        let is_scheme = maybe_scheme.len() >= 2
            && maybe_scheme
                .as_bytes()
                .first()
                .is_some_and(|b| b.is_ascii_alphabetic())
            && maybe_scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'));
        if is_scheme {
            let scheme = maybe_scheme.to_ascii_lowercase();
            match scheme.as_str() {
                "http" | "https" => {
                    let parsed = tauri::Url::parse(trimmed)
                        .map_err(|e| format!("无效链接：{}", e))?;
                    if parsed.host_str().is_none() {
                        return Err("无效链接：缺少主机名".to_string());
                    }
                    return Ok(parsed.to_string());
                }
                "mailto" => {
                    let parsed = tauri::Url::parse(trimmed)
                        .map_err(|e| format!("无效邮件链接：{}", e))?;
                    return Ok(parsed.to_string());
                }
                "file" => {
                    let parsed = tauri::Url::parse(trimmed)
                        .map_err(|e| format!("无效文件路径链接：{}", e))?;
                    let local = parsed
                        .to_file_path()
                        .map_err(|_| "无法解析 file:// 路径".to_string())?;
                    return validate_local_open_path(&local);
                }
                _ => {
                    return Err(format!("不允许打开该链接协议：{}", scheme));
                }
            }
        }
    }

    let raw = strip_windows_verbatim_raw(trimmed);
    validate_local_open_path(Path::new(&raw))
}

fn validate_local_open_path(path: &Path) -> Result<String, String> {
    let canonical = path
        .canonicalize()
        .map_err(|e| format!("无法打开不存在的路径 ({}): {}", path.display(), e))?;
    if canonical.is_file() {
        const BLOCKED_EXTS: &[&str] = &[
            "exe", "bat", "cmd", "com", "ps1", "vbs", "vbe", "msi", "msp", "scr", "pif", "hta",
            "cpl", "reg", "wsf", "jse", "lnk",
        ];
        if let Some(ext) = canonical.extension().and_then(|e| e.to_str()) {
            let lower = ext.to_ascii_lowercase();
            if BLOCKED_EXTS.contains(&lower.as_str()) {
                return Err(format!("出于安全考虑，拒绝直接启动可执行文件：.{}", lower));
            }
        }
    }
    Ok(strip_windows_verbatim_raw(&canonical.to_string_lossy()))
}

#[cfg(target_os = "windows")]
fn open_on_windows(target: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let file: Vec<u16> = OsStr::new(target).encode_wide().chain(Some(0)).collect();
    const SW_SHOWNORMAL: i32 = 1;
    let ret = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if ret <= 32 {
        return Err(format!("ShellExecuteW 失败 (code={})", ret));
    }
    Ok(())
}

/// 用系统默认程序打开路径/链接（导出后用浏览器看 HTML、点开外部链接）。
#[tauri::command]
fn open_path(target: String) -> Result<(), String> {
    let safe = validate_open_target(&target)?;
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["--", &safe])
            .spawn()
            .map_err(|e| format!("打开失败 ({}): {}", safe, e))?;
    }
    #[cfg(target_os = "windows")]
    {
        open_on_windows(&safe).map_err(|e| format!("打开失败 ({}): {}", safe, e))?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("gio")
            .args(["open", "--", &safe])
            .spawn()
            .or_else(|_| std::process::Command::new("xdg-open").arg(&safe).spawn())
            .map_err(|e| format!("打开失败 ({}): {}", safe, e))?;
    }
    Ok(())
}

fn is_path_within(src: &str, dst: &str) -> bool {
    let s = normalize_path(src);
    let d = normalize_path(dst);
    s == d || d.starts_with(&format!("{}/", s))
}

fn rename_path_impl(from: &str, to: &str, overwrite: bool) -> Result<(), String> {
    validate_path_segment(from)?;
    validate_path_segment(to)?;
    safe_write_target(from)?;
    safe_write_target(to)?;
    let from_p = Path::new(from);
    let to_p = Path::new(to);
    if !overwrite && to_p.symlink_metadata().is_ok() && !is_same_existing_file(from_p, to_p) {
        return Err(io_error_json("AlreadyExists", to, "目标文件已存在"));
    }
    fs::rename(from, to).map_err(|e| io_error_json(io_err_kind(&e), to, &e.to_string()))
}

#[tauri::command]
fn rename_path(from: String, to: String, overwrite: Option<bool>) -> Result<(), String> {
    rename_path_impl(&from, &to, overwrite.unwrap_or(false))
}

#[tauri::command]
fn remove_path(path: String) -> Result<(), String> {
    safe_write_target(&path)?;
    let p = Path::new(&path);
    if p.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| e.to_string())
    } else {
        fs::remove_file(&path).map_err(|e| e.to_string())
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    if !dst.exists() {
        fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    }
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_symlink() {
            continue; // 跳过符号链接，避免递归环
        }
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            fs::copy(&src_path, &dst_path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn copy_path(from: String, to: String, overwrite: Option<bool>) -> Result<(), String> {
    validate_path_segment(&from)?;
    validate_path_segment(&to)?;
    safe_write_target(&from)?;
    safe_write_target(&to)?;
    if is_path_within(&from, &to) {
        return Err("不能把路径复制到它自身或子目录里".into());
    }
    if !overwrite.unwrap_or(false) && Path::new(&to).symlink_metadata().is_ok() {
        return Err(io_error_json("AlreadyExists", &to, "目标已存在"));
    }
    let from_p = Path::new(&from);
    if from_p.is_file() {
        fs::copy(&from, &to).map(|_| ()).map_err(|e| e.to_string())
    } else {
        copy_dir_recursive(from_p, Path::new(&to))
    }
}

#[tauri::command]
fn move_path(from: String, to: String, overwrite: Option<bool>) -> Result<(), String> {
    validate_path_segment(&from)?;
    validate_path_segment(&to)?;
    safe_write_target(&from)?;
    safe_write_target(&to)?;
    if is_path_within(&from, &to) {
        return Err("不能把路径移动到它自身或子目录里".into());
    }
    let allow_overwrite = overwrite.unwrap_or(false);
    if !allow_overwrite
        && Path::new(&to).symlink_metadata().is_ok()
        && !is_same_existing_file(Path::new(&from), Path::new(&to))
    {
        return Err(io_error_json("AlreadyExists", &to, "目标已存在"));
    }
    // 同设备 rename 是原子的；跨设备会失败，回退成 copy + remove
    match fs::rename(&from, &to) {
        Ok(()) => Ok(()),
        Err(_) => {
            copy_path(from.clone(), to, Some(allow_overwrite))?;
            remove_path(from)
        }
    }
}

// ---------------------------------------------------------------- 目录监听

const WATCH_IGNORE_SEGMENTS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    ".DS_Store",
];

fn is_ignored_watch_path(watch_root: &Path, path: &Path) -> bool {
    let rel = path.strip_prefix(watch_root).unwrap_or(path);
    for comp in rel.components() {
        if let Component::Normal(os_name) = comp {
            let name = os_name.to_string_lossy();
            if WATCH_IGNORE_SEGMENTS.contains(&name.as_ref()) || name.starts_with(".lame-tmp-") {
                return true;
            }
        }
    }
    false
}

fn should_emit_watch_event(watch_root: &Path, ev: &NotifyEvent) -> bool {
    if matches!(ev.kind, NotifyEventKind::Access(_)) {
        return false;
    }
    if ev.paths.is_empty() {
        return true;
    }
    ev.paths
        .iter()
        .any(|p| !is_ignored_watch_path(watch_root, p))
}

/// 监听整个工作区。前端收到 fs-changed 后防抖：重建文件树 + 检查已打开标签是否被外部改动。
#[tauri::command]
fn watch_folder(path: String, app: tauri::AppHandle) -> Result<(), String> {
    if let Ok(mut state) = app.state::<WatcherState>().0.lock() {
        *state = None;
    }
    let app_handle = app.clone();
    let watch_root = Path::new(&path)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(&path));
    let mut watcher = RecommendedWatcher::new(
        move |res: notify::Result<NotifyEvent>| {
            // 回调在 notify 的线程里跑：保持无锁、无状态。过滤 .git/node_modules/target 与
            // 自身原子写临时文件，避免构建/git 活动刷屏触发 fs-changed。
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if let Ok(ev) = res {
                    if should_emit_watch_event(&watch_root, &ev) {
                        let _ = app_handle.emit("fs-changed", ());
                    }
                }
            }));
        },
        NotifyConfig::default(),
    )
    .map_err(|e| e.to_string())?;
    watcher
        .watch(Path::new(&path), RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    if let Ok(mut state) = app.state::<WatcherState>().0.lock() {
        *state = Some(watcher); // 旧句柄在这里被 drop，监听自动停止
    }
    Ok(())
}

#[tauri::command]
fn stop_watch(app: tauri::AppHandle) -> Result<(), String> {
    if let Ok(mut state) = app.state::<WatcherState>().0.lock() {
        *state = None;
    }
    Ok(())
}

// ---------------------------------------------------------------- 图片

#[derive(serde::Serialize)]
struct ImageAssetInfo {
    filename: String,
    width: u32,
    height: u32,
}

/// 粘贴/拖入的图片落到 assets 目录：文件名取内容 MD5，天然去重（同一张图反复粘贴只存一份）。
#[tauri::command]
fn save_image_to_assets(bytes: Vec<u8>, ext: String, assets_dir: String) -> Result<ImageAssetInfo, String> {
    let hash = format!("{:x}", Md5::digest(&bytes));
    let ext = ext.trim_start_matches('.').to_lowercase();
    let ext = if ext.is_empty() { "png".to_string() } else { ext };
    let filename = format!("{}.{}", hash, ext);
    let safe_dir = safe_write_target(&assets_dir)?;
    let dest = safe_dir.join(&filename);
    fs::create_dir_all(&safe_dir).map_err(|e| e.to_string())?;
    if !dest.exists() {
        atomic_write_bytes(&dest, &bytes).map_err(|e| e.to_string())?;
    }
    let (width, height) = match imagesize::blob_size(&bytes) {
        Ok(size) => (size.width as u32, size.height as u32),
        Err(_) => (0, 0),
    };
    Ok(ImageAssetInfo { filename, width, height })
}

fn strip_url_query_fragment(s: &str) -> &str {
    let cut_q = s.find('?').unwrap_or(s.len());
    let cut_h = s.find('#').unwrap_or(s.len());
    &s[..cut_q.min(cut_h)]
}

/// 读取本地图片或下载网络图片，返回 base64（导出单文件 HTML 时把图片内联进去）。
#[tauri::command]
async fn fetch_image_as_base64(url: String) -> Result<String, String> {
    let bytes = if url.starts_with("http://") || url.starts_with("https://") {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| e.to_string())?;
        let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!(
                "图片下载失败 (HTTP {}): {}",
                resp.status().as_u16(),
                strip_url_query_fragment(&url)
            ));
        }
        if let Some(ct) = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
        {
            let ct_lower = ct.to_ascii_lowercase();
            if ct_lower.starts_with("text/html") || ct_lower.starts_with("application/xhtml") {
                return Err(format!(
                    "远端返回非图片内容 ({}): {}",
                    ct,
                    strip_url_query_fragment(&url)
                ));
            }
        }
        if let Some(len) = resp.content_length() {
            if len as usize > MAX_FETCH_IMAGE_BYTES {
                return Err("图片过大，超出 25 MB 上限".to_string());
            }
        }
        let data = resp.bytes().await.map_err(|e| e.to_string())?;
        if data.len() > MAX_FETCH_IMAGE_BYTES {
            return Err("图片过大，超出 25 MB 上限".to_string());
        }
        data.to_vec()
    } else {
        let local_path: PathBuf = if url.starts_with("file://") {
            let parsed = tauri::Url::parse(&url)
                .map_err(|e| format!("无法解析 file:// 路径 {}: {}", url, e))?;
            parsed
                .to_file_path()
                .map_err(|_| format!("无法转换为本地路径: {}", url))?
        } else {
            let candidate = PathBuf::from(&url);
            if candidate.exists() {
                candidate
            } else {
                PathBuf::from(strip_url_query_fragment(&url))
            }
        };
        let canonical = local_path
            .canonicalize()
            .map_err(|e| format!("无法解析路径 {}: {}", url, e))?;
        let meta = fs::metadata(&canonical)
            .map_err(|e| format!("读取失败 {}: {}", url, e))?;
        if !meta.is_file() {
            return Err(format!("不是普通文件：{}", url));
        }
        if meta.len() as usize > MAX_FETCH_IMAGE_BYTES {
            return Err(format!("图片过大（上限 25 MB）：{}", url));
        }
        fs::read(&canonical).map_err(|e| format!("读取失败 {}: {}", url, e))?
    };
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

#[tauri::command]
fn app_data_dir(app: tauri::AppHandle) -> Result<String, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| e.to_string())
        .map(|p| p.to_string_lossy().to_string())
}

/// 系统已安装字体族名（设置里给编辑器/预览/代码块分别选字体，列表要全量可搜索）。
#[tauri::command]
async fn list_system_fonts() -> Result<Vec<String>, String> {
    let result = tauri::async_runtime::spawn_blocking(|| {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        let mut names: std::collections::HashSet<String> = std::collections::HashSet::new();
        for face in db.faces() {
            for (family, _lang) in &face.families {
                let name = family.trim();
                if !name.is_empty() {
                    names.insert(name.to_string());
                }
            }
        }
        let mut list: Vec<String> = names.into_iter().collect();
        list.sort();
        list
    })
    .await;
    match result {
        Ok(list) => Ok(list),
        Err(e) => Err(e.to_string()),
    }
}

// ---------------------------------------------------------------- 搜索

#[derive(serde::Serialize, Debug)]
struct FileMatch {
    path: String,
    matches: Vec<LineMatch>,
    truncated: bool,
}

#[derive(serde::Serialize, Debug)]
struct LineMatch {
    line: usize,      // 1-based
    col: usize,       // 1-based 字符列
    match_len: usize, // 匹配字符长度
    line_text: String,
}

const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB 单文件上限

fn search_in_files_impl(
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
async fn search_in_files(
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
fn search_cancel(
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
struct SearchFileEntry {
    name: String,
    path: String,
    relative_path: String,
}

/// 快速打开用的文件清单：递归遍历工作区（在阻塞线程池执行），按扩展名过滤（None = 全收），带深度与数量上限。
#[tauri::command]
async fn search_files(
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
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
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

// ---------------------------------------------------------------- 入口

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // 重复启动时：聚焦已有窗口，并把新实例带的文件交给它打开
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            let files = files_from_args(argv);
            if !files.is_empty() {
                let _ = app.emit("open-files", files);
            }
        }))
        .manage(WatcherState(Mutex::new(None)))
        .manage(SearchCancels::default())
        .manage(PendingOpenFiles::default())
        .manage(ai::StreamCancels::default())
        .manage(knowledge::KnowledgeState::default())
        // 原生菜单栏（中英双语，语言持久化）。菜单项点击统一转成 menu-action 事件交给前端。
        .menu(|app| menu::build_menu(app, menu::load_locale(app)))
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            if id == "window.close" {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.close();
                }
                return;
            }
            let _ = app.emit("menu-action", id);
        })
        .invoke_handler(tauri::generate_handler![
            menu::set_language,
            menu::get_language,
            open_devtools,
            get_cli_args,
            platform,
            quit_app,
            window_action,
            read_file,
            read_bundled_file,
            write_file,
            create_file_exclusive,
            save_base64_file,
            write_binary_file,
            ensure_dir,
            file_meta,
            is_directory,
            list_dir,
            reveal_in_folder,
            open_path,
            rename_path,
            remove_path,
            copy_path,
            move_path,
            watch_folder,
            stop_watch,
            save_image_to_assets,
            fetch_image_as_base64,
            app_data_dir,
            list_system_fonts,
            search_in_files,
            search_cancel,
            search_files,
            ai::ai_config_get,
            ai::ai_config_set,
            ai::ai_config_clear_key,
            ai::ai_profile_save,
            ai::ai_profile_apply,
            ai::ai_profile_delete,
            ai::ai_chat,
            ai::ai_chat_stream,
            ai::ai_chat_stream_cancel,
            ai::ai_test,
            ai::ai_embedding_test,
            ai::ai_rerank_test,
            ai::ai_models,
            history::history_record,
            history::history_list,
            history::history_doc,
            history::history_rename,
            history::history_clear,
            history::history_clear_all,
            history::history_storage_path,
            knowledge::knowledge_list,
            knowledge::knowledge_inventory,
            knowledge::knowledge_create,
            knowledge::knowledge_update,
            knowledge::knowledge_delete,
            knowledge::knowledge_clear_all,
            knowledge::knowledge_add_sources,
            knowledge::knowledge_remove_source,
            knowledge::knowledge_sync,
            knowledge::knowledge_query,
            knowledge::knowledge_resolve,
            knowledge::knowledge_feedback,
            knowledge::knowledge_cancel,
            knowledge::knowledge_default_memory_dir,
        ])
        .build(tauri::generate_context!())
        .expect("启动 LAME 失败");

    app.run(|app_handle, event| match event {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        tauri::RunEvent::Opened { urls } => {
            let files: Vec<String> = urls
                .into_iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            if !files.is_empty() {
                let pending = app_handle.state::<PendingOpenFiles>();
                if pending.ready.load(Ordering::Acquire) {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                    let _ = app_handle.emit("open-files", files);
                } else if let Ok(mut queue) = pending.files.lock() {
                    queue.extend(files);
                }
            }
        }
        tauri::RunEvent::ExitRequested { api, code, .. } => {
            // 仅在系统发起退出（例如 macOS Dock 右键退出）且尚未确认退出、主窗口仍可见时拦截，
            // 交给前端走统一未保存提示；前端确认后调用 quit_app() 或 window_action("destroy") 置位 ALLOW_EXIT 正常退出。
            if code.is_none() && !ALLOW_EXIT.load(Ordering::Acquire) {
                if let Some(window) = app_handle.get_webview_window("main") {
                    if window.is_visible().unwrap_or(false) {
                        api.prevent_exit();
                        let _ = app_handle.emit("menu-action", "app.quit");
                    }
                }
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "lame-test-{}-{}-{}-{}",
            label,
            std::process::id(),
            nanos,
            seq
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn unicode_case_insensitive_search_does_not_panic() {
        let dir = unique_temp_dir("unicode-search");
        // İ (U+0130, 2 bytes) lowercases to i + combining dot (3 bytes),
        // ẞ (U+1E9E, 3 bytes) lowercases to ß (2 bytes),
        // K (U+212A, 3 bytes) lowercases to k (1 byte),
        // Ⱥ (U+023A, 2 bytes) lowercases to ⱥ (3 bytes).
        let md_path = dir.join("turkish.md");
        fs::write(&md_path, "İSTANBUL ẞTRASSE KELVIN ȺLPHA Hello World\n").unwrap();
        let mdown_path = dir.join("extra.mdown");
        fs::write(&mdown_path, "FindMe in mdown\n").unwrap();
        let mkd_path = dir.join("other.mkd");
        fs::write(&mkd_path, "findme in mkd\n").unwrap();
        let bin_path = dir.join("image.png");
        fs::write(&bin_path, b"\x89PNG\r\n\x1a\n\x00\x00hello").unwrap();

        // Case-insensitive literal search past Unicode byte-length-changing characters
        let hits = search_in_files_impl(
            &dir.to_string_lossy(),
            "hello",
            false,
            false,
            &[],
            None,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].matches.len(), 1);
        let m = &hits[0].matches[0];
        assert_eq!(m.line, 1);
        // "İSTANBUL ẞTRASSE KELVIN ȺLPHA " = 30 chars -> 'H' is 1-based col 31
        assert_eq!(m.col, 31);
        assert_eq!(m.match_len, 5);

        // Regex mode honors case_sensitive flag
        let rx_insensitive = search_in_files_impl(
            &dir.to_string_lossy(),
            "hello\\s+world",
            false,
            true,
            &[],
            None,
        )
        .unwrap();
        assert_eq!(rx_insensitive.len(), 1);
        assert_eq!(rx_insensitive[0].matches[0].match_len, 11);

        let rx_sensitive = search_in_files_impl(
            &dir.to_string_lossy(),
            "hello\\s+world",
            true,
            true,
            &[],
            None,
        )
        .unwrap();
        assert!(rx_sensitive.is_empty());

        // Default extensions include .mdown and .mkd
        let ext_hits = search_in_files_impl(
            &dir.to_string_lossy(),
            "findme",
            false,
            false,
            &[],
            None,
        )
        .unwrap();
        assert_eq!(ext_hits.len(), 2);

        // Wildcard ["*"] searches all text files while skipping binary files and >2 MB files
        let huge_md = dir.join("huge.md");
        fs::write(&huge_md, vec![b'a'; (MAX_SEARCH_FILE_BYTES as usize) + 128]).unwrap();
        let any_hits = search_in_files_impl(
            &dir.to_string_lossy(),
            "hello",
            false,
            false,
            &["*".to_string()],
            None,
        )
        .unwrap();
        assert_eq!(any_hits.len(), 1);
        assert!(any_hits[0].path.ends_with("turkish.md"));

        // Huge file >2 MB is skipped even when it matches pattern
        let huge_hits = search_in_files_impl(
            &dir.to_string_lossy(),
            "aaaa",
            false,
            false,
            &[],
            None,
        )
        .unwrap();
        assert!(huge_hits.iter().all(|f| !f.path.ends_with("huge.md")));

        // Cancellation stops immediately
        let cancel = AtomicBool::new(true);
        let cancelled = search_in_files_impl(
            &dir.to_string_lossy(),
            "hello",
            false,
            false,
            &[],
            Some(&cancel),
        )
        .unwrap();
        assert!(cancelled.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_replaces_preserves_perms_and_leaves_no_tmp() {
        let dir = unique_temp_dir("atomic-write");
        let file_path = dir.join("note.md");

        atomic_write_bytes(&file_path, b"first version").unwrap();
        assert_eq!(fs::read_to_string(&file_path).unwrap(), "first version");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file_path, fs::Permissions::from_mode(0o600)).unwrap();
        }

        atomic_write_bytes(&file_path, b"second version").unwrap();
        assert_eq!(fs::read_to_string(&file_path).unwrap(), "second version");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&file_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // No leftover .lame-tmp-* files
        let entries: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(entries, vec!["note.md".to_string()]);

        // Writing into a non-existent directory fails cleanly without leaking temp files
        let missing = dir.join("no-such-dir").join("a.md");
        assert!(atomic_write_bytes(&missing, b"fail").is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn safe_write_target_blocks_traversal_symlinks_and_windows_verbatim() {
        // Traversal into /etc on non-existent files
        assert!(safe_write_target("/tmp/does-not-exist-xyz/../../etc/evil.txt").is_err());
        assert!(safe_write_target("/tmp/does-not-exist-xyz/../../../etc/evil.txt").is_err());
        // Direct blocked system prefixes
        assert!(safe_write_target("/etc/hosts").is_err());
        assert!(safe_write_target("/System/Library/evil").is_err());
        // Windows verbatim prefix \\?\ and traversal must not bypass C:\Windows blocklist
        assert!(safe_write_target(r"\\?\C:\Windows\System32\evil.dll").is_err());
        assert!(safe_write_target(r"\\?\c:\Program Files\evil.txt").is_err());
        assert!(safe_write_target(r"C:\Users\me\..\..\Windows\evil.txt").is_err());
        // Empty / NUL rejected
        assert!(safe_write_target("   ").is_err());
        assert!(safe_write_target("/tmp/a\0b.md").is_err());

        // Parent symlink pointing to /etc must be caught even for new non-existent child files
        #[cfg(unix)]
        {
            let dir = unique_temp_dir("symlink-guard");
            let link_to_etc = dir.join("etc_link");
            std::os::unix::fs::symlink("/etc", &link_to_etc).unwrap();
            let target_via_link = link_to_etc.join("new_evil_file.md");
            assert!(safe_write_target(&target_via_link.to_string_lossy()).is_err());

            // Dangling symlink pointing to /etc/nonexistent must also be caught
            let dangling = dir.join("dangling_etc");
            std::os::unix::fs::symlink("/etc/nonexistent_lame_probe", &dangling).unwrap();
            assert!(safe_write_target(&dangling.to_string_lossy()).is_err());

            // Safe user file in temp dir is allowed
            let ok_target = dir.join("valid.md");
            assert!(safe_write_target(&ok_target.to_string_lossy()).is_ok());

            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn read_file_binary_too_large_and_utf16_bom_decode() {
        let dir = unique_temp_dir("read-guards");

        // UTF-8 with BOM
        let utf8_bom = dir.join("utf8_bom.md");
        fs::write(&utf8_bom, b"\xEF\xBB\xBFHello \xE4\xB8\x96\xE7\x95\x8C").unwrap();
        assert_eq!(read_file_checked(&utf8_bom.to_string_lossy()).unwrap(), "Hello 世界");

        // UTF-16 LE with BOM (contains NUL bytes in ASCII code units — MUST NOT be rejected as binary!)
        let utf16_le = dir.join("utf16_le.md");
        let mut le_bytes = vec![0xFFu8, 0xFEu8];
        for unit in "Hi 中文".encode_utf16() {
            le_bytes.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(&utf16_le, &le_bytes).unwrap();
        assert_eq!(read_file_checked(&utf16_le.to_string_lossy()).unwrap(), "Hi 中文");

        // UTF-16 BE with BOM
        let utf16_be = dir.join("utf16_be.md");
        let mut be_bytes = vec![0xFEu8, 0xFFu8];
        for unit in "Hi 中文".encode_utf16() {
            be_bytes.extend_from_slice(&unit.to_be_bytes());
        }
        fs::write(&utf16_be, &be_bytes).unwrap();
        assert_eq!(read_file_checked(&utf16_be.to_string_lossy()).unwrap(), "Hi 中文");

        // Binary file with NUL byte -> structured Binary / E_BINARY error
        let bin_file = dir.join("photo.png");
        fs::write(&bin_file, b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR").unwrap();
        let err = read_file_checked(&bin_file.to_string_lossy()).unwrap_err();
        let parsed: serde_json::Value = serde_json::from_str(&err).unwrap();
        assert_eq!(parsed["kind"], "Binary");
        assert_eq!(parsed["code"], "E_BINARY");

        // UTF-32 LE BOM (FF FE 00 00) -> rejected as Binary instead of garbled UTF-16
        let utf32_file = dir.join("utf32.bin");
        fs::write(&utf32_file, b"\xFF\xFE\x00\x00A\x00\x00\x00").unwrap();
        let err32 = read_file_checked(&utf32_file.to_string_lossy()).unwrap_err();
        let parsed32: serde_json::Value = serde_json::from_str(&err32).unwrap();
        assert_eq!(parsed32["kind"], "Binary");

        // Huge file (>20 MB sparse/zeroed or plain 'a') -> structured TooLarge / E_TOO_LARGE
        let big_file = dir.join("huge.txt");
        {
            let f = fs::File::create(&big_file).unwrap();
            f.set_len(MAX_READ_FILE_BYTES + 1).unwrap();
        }
        let err_big = read_file_checked(&big_file.to_string_lossy()).unwrap_err();
        let parsed_big: serde_json::Value = serde_json::from_str(&err_big).unwrap();
        assert_eq!(parsed_big["kind"], "TooLarge");
        assert_eq!(parsed_big["code"], "E_TOO_LARGE");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_exclusive_and_rename_no_silent_overwrite() {
        let dir = unique_temp_dir("rename-exclusive");
        let a = dir.join("a.md");
        let b = dir.join("b.md");

        // Exclusive create succeeds on new file, fails with AlreadyExists on second attempt
        create_file_exclusive_impl(&a.to_string_lossy(), Some("alpha")).unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "alpha");

        let dup_err = create_file_exclusive_impl(&a.to_string_lossy(), Some("wiped")).unwrap_err();
        let dup_json: serde_json::Value = serde_json::from_str(&dup_err).unwrap();
        assert_eq!(dup_json["kind"], "AlreadyExists");
        assert_eq!(dup_json["code"], "E_ALREADY_EXISTS");
        // Original content untouched!
        assert_eq!(fs::read_to_string(&a).unwrap(), "alpha");

        // Traversal rejected in create_file_exclusive and rename_path
        let trav = format!("{}/../escape.md", dir.display());
        assert!(create_file_exclusive_impl(&trav, Some("")).is_err());
        assert!(rename_path_impl(&a.to_string_lossy(), &trav, false).is_err());

        // Rename refuses silent overwrite when destination exists and overwrite=false
        create_file_exclusive_impl(&b.to_string_lossy(), Some("beta")).unwrap();
        let ov_err = rename_path_impl(&a.to_string_lossy(), &b.to_string_lossy(), false).unwrap_err();
        let ov_json: serde_json::Value = serde_json::from_str(&ov_err).unwrap();
        assert_eq!(ov_json["kind"], "AlreadyExists");
        assert_eq!(fs::read_to_string(&a).unwrap(), "alpha");
        assert_eq!(fs::read_to_string(&b).unwrap(), "beta");

        // Explicit overwrite=true succeeds
        rename_path_impl(&a.to_string_lossy(), &b.to_string_lossy(), true).unwrap();
        assert!(!a.exists());
        assert_eq!(fs::read_to_string(&b).unwrap(), "alpha");

        // Case-only rename (b.md -> B.md) succeeds even with overwrite=false (same inode on case-insensitive FS)
        let b_upper = dir.join("B.md");
        rename_path_impl(&b.to_string_lossy(), &b_upper.to_string_lossy(), false).unwrap();
        assert_eq!(fs::read_to_string(&b_upper).unwrap(), "alpha");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_target_validation_and_query_strip() {
        // Allowed URLs
        assert!(validate_open_target("https://example.com/docs?q=1#top").is_ok());
        assert!(validate_open_target("http://localhost:8080/test").is_ok());
        assert!(validate_open_target("mailto:user@example.com").is_ok());

        // Blocked schemes & control chars
        assert!(validate_open_target("javascript:alert(1)").is_err());
        assert!(validate_open_target("cmd://calc").is_err());
        assert!(validate_open_target("data:text/html,<script>alert(1)</script>").is_err());
        assert!(validate_open_target("https://example.com/\r\ncalc").is_err());
        assert!(validate_open_target("   ").is_err());

        // Local executable blocked, normal file allowed
        let dir = unique_temp_dir("open-target");
        let html = dir.join("export.html");
        let bat = dir.join("evil.bat");
        fs::write(&html, "<h1>hi</h1>").unwrap();
        fs::write(&bat, "echo pwned").unwrap();
        assert!(validate_open_target(&html.to_string_lossy()).is_ok());
        assert!(validate_open_target(&bat.to_string_lossy()).is_err());

        // Query & fragment stripping helper
        assert_eq!(
            strip_url_query_fragment("https://cdn.example.com/pic.png?width=800#frag"),
            "https://cdn.example.com/pic.png"
        );
        assert_eq!(
            strip_url_query_fragment("/tmp/pic.webp#hash?q=1"),
            "/tmp/pic.webp"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_dir_sorts_before_truncating_and_respects_show_hidden() {
        let dir = unique_temp_dir("list-dir");
        fs::write(dir.join("zebra.md"), "").unwrap();
        fs::write(dir.join("alpha.md"), "").unwrap();
        fs::write(dir.join("middle.md"), "").unwrap();
        fs::write(dir.join(".gitignore"), "").unwrap();
        fs::create_dir(dir.join("beta_dir")).unwrap();
        fs::create_dir(dir.join(".github")).unwrap();
        fs::create_dir(dir.join(".git")).unwrap();

        // show_hidden=false hides dotfiles, truncating at 2 keeps dirs first then 'alpha.md'
        let listed = list_dir_impl(&dir.to_string_lossy(), false, 2).unwrap();
        assert!(listed.truncated);
        assert_eq!(listed.entries.len(), 2);
        assert_eq!(listed.entries[0].name, "beta_dir");
        assert_eq!(listed.entries[1].name, "alpha.md");

        // show_hidden=true includes .github and .gitignore but still excludes .git
        let listed_hidden = list_dir_impl(&dir.to_string_lossy(), true, 100).unwrap();
        assert!(!listed_hidden.truncated);
        let names: Vec<&str> = listed_hidden.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&".github"));
        assert!(names.contains(&".gitignore"));
        assert!(!names.contains(&".git"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn watch_event_filter_skips_noise_dirs_and_tmp_files() {
        let root = Path::new("/ws/project");
        let make_ev = |kind: NotifyEventKind, paths: Vec<PathBuf>| NotifyEvent {
            kind,
            paths,
            attrs: Default::default(),
        };

        assert!(!should_emit_watch_event(
            root,
            &make_ev(
                NotifyEventKind::Modify(notify::event::ModifyKind::Any),
                vec![root.join(".git/index.lock")],
            )
        ));
        assert!(!should_emit_watch_event(
            root,
            &make_ev(
                NotifyEventKind::Create(notify::event::CreateKind::File),
                vec![root.join("node_modules/pkg/index.js")],
            )
        ));
        assert!(!should_emit_watch_event(
            root,
            &make_ev(
                NotifyEventKind::Modify(notify::event::ModifyKind::Any),
                vec![root.join("target/debug/app")],
            )
        ));
        assert!(!should_emit_watch_event(
            root,
            &make_ev(
                NotifyEventKind::Create(notify::event::CreateKind::File),
                vec![root.join(".lame-tmp-123-0.tmp")],
            )
        ));
        assert!(!should_emit_watch_event(
            root,
            &make_ev(
                NotifyEventKind::Access(notify::event::AccessKind::Any),
                vec![root.join("README.md")],
            )
        ));
        // Real markdown edit passes through even if workspace itself sits under a parent named "target"
        let nested_root = Path::new("/Users/me/target/notes");
        assert!(should_emit_watch_event(
            nested_root,
            &make_ev(
                NotifyEventKind::Modify(notify::event::ModifyKind::Any),
                vec![nested_root.join("chapter1.md")],
            )
        ));
    }
}
