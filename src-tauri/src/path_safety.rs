// 路径安全校验、编码探测、结构化 I/O 错误与原子写入原语。
//
// - 读取时自动探测 BOM 与 GB18030，避免中文旧文件在 macOS 上变乱码。
// - 写入前统一过 safe_write_target，拦截系统目录与符号链接逃逸等危险目标。
// - 原子写入通过同目录临时文件 + sync_all + rename，避免崩溃或磁盘满截断原文件。
use encoding_rs::{GB18030, UTF_16BE, UTF_16LE};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const BINARY_SNIFF_BYTES: usize = 8192;

pub(crate) static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn error_code_for_kind(kind: &str) -> &'static str {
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
pub(crate) fn io_error_json(kind: &str, path: &str, message: &str) -> String {
    serde_json::json!({
        "kind": kind,
        "code": error_code_for_kind(kind),
        "path": path,
        "message": message,
    })
    .to_string()
}

pub(crate) fn io_err_kind(e: &std::io::Error) -> &'static str {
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
pub(crate) fn decode_bytes(raw: &[u8]) -> String {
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
pub(crate) fn is_probably_binary(raw: &[u8]) -> bool {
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

pub(crate) fn strip_windows_verbatim_raw(p: &str) -> String {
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
pub(crate) fn normalize_path(p: &str) -> String {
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
pub(crate) fn safe_write_target(path: &str) -> Result<PathBuf, String> {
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

pub(crate) fn validate_path_segment(path: &str) -> Result<(), String> {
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

pub(crate) fn is_same_existing_file(a: &Path, b: &Path) -> bool {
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

pub(crate) fn is_path_within(src: &str, dst: &str) -> bool {
    let s = normalize_path(src);
    let d = normalize_path(dst);
    s == d || d.starts_with(&format!("{}/", s))
}

/// 原子写入：在目标目录内创建临时文件 -> write_all -> sync_all -> 保留权限 -> rename 覆盖。
/// 任意一步失败均清理临时文件，确保崩溃或磁盘满时不会把原文件截断为 0 字节。
pub(crate) fn atomic_write_bytes(dest: &Path, bytes: &[u8]) -> std::io::Result<()> {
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

mod scoped;
pub(crate) use scoped::ScopedFile;

/// 输入可以是工作区相对路径，也可以是原根或真实根下的绝对路径。
pub(crate) struct WorkspaceRoot {
    original: PathBuf,
    real: PathBuf,
}

impl WorkspaceRoot {
    pub fn new(root: &str) -> Result<Self, String> {
        let original = PathBuf::from(root);
        if !original.is_absolute() || has_parent_traversal(root) {
            return Err("工作区根目录必须为绝对路径且不能包含 ..".into());
        }
        let real = original.canonicalize().map_err(|e| e.to_string())?;
        if !real.is_dir() {
            return Err("工作区根目录无效".into());
        }
        Ok(Self { original, real })
    }

    pub fn file(&self, raw: &str, create: bool) -> Result<ScopedFile, String> {
        validate_path_segment(raw)?;
        let path = Path::new(raw);
        let rel = if path.is_absolute() {
            path.strip_prefix(&self.original).or_else(|_| path.strip_prefix(&self.real))
                .map_err(|_| "路径超出工作区")?
        } else {
            path
        };
        if rel.components().any(|c| !matches!(c, Component::Normal(_))) {
            return Err("非法相对路径".into());
        }
        #[cfg(windows)]
        if rel.iter().any(|c| c.to_string_lossy().contains(':')) {
            return Err("不允许备用数据流".into());
        }
        let name = rel.file_name().ok_or("缺少文件名")?;
        let mut parent = self.real.clone();
        for part in rel.parent().ok_or("缺少父目录")?.iter() {
            parent.push(part);
            match fs::symlink_metadata(&parent) {
                Ok(_) => {
                    parent = parent.canonicalize().map_err(|e| e.to_string())?;
                    if !parent.starts_with(&self.real) {
                        return Err("父目录链接超出工作区".into());
                    }
                }
                Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        let dest = parent.join(name);
        safe_write_target(dest.to_str().ok_or("无效路径编码")?)?;
        ScopedFile::open(&parent, name, create)
            .map_err(|e| io_error_json(io_err_kind(&e), raw, &e.to_string()))
    }
}
