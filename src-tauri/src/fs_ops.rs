// 文件读写与目录树操作命令。
use base64::Engine;
use std::fs;
use std::io::Write;
use std::ops::Deref;
use std::path::Path;
use tauri::Manager;

use crate::path_safety::{
    atomic_write_bytes, decode_bytes, io_err_kind, io_error_json, is_path_within,
    is_probably_binary, is_same_existing_file, safe_write_target, validate_path_segment,
};

pub(crate) const MAX_READ_FILE_BYTES: u64 = 20 * 1024 * 1024; // 20 MiB

// 重型/非笔记目录：不进树、不参与搜索，避免 node_modules 之类把树和搜索结果撑爆。
pub(crate) const IGNORE_DIRS: &[&str] = &[
    ".git", ".svn", ".hg", ".idea", ".vscode", "node_modules", "dist", "src-tauri", "target",
    "build", "out", "bin", "obj", "__pycache__", ".venv", "venv",
];

// 单目录条目上限：防止某个上万文件的目录把 DOM 卡死；先扫描排序再截断保证结果稳定。
const MAX_DIR_ENTRIES: usize = 3000;
const MAX_DIR_SCAN: usize = 30_000;

// ---------------------------------------------------------------- 读写文件

pub(crate) fn read_file_checked(path: &str) -> Result<String, String> {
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
pub async fn read_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_file_checked(&path))
        .await
        .map_err(|e| io_error_json("Io", "", &e.to_string()))?
}

/// 读取打包进 App 的资源（首次启动展示的 welcome.md）：dev 模式回落到项目根目录，
/// 生产模式读 Tauri 资源目录。返回真正读到的路径，前端据此解析图片相对路径。
#[tauri::command]
pub fn read_bundled_file(app: tauri::AppHandle, filename: String) -> Result<serde_json::Value, String> {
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
pub fn write_file(path: String, content: String) -> Result<(), String> {
    let dest = safe_write_target(&path)?;
    atomic_write_bytes(&dest, content.as_bytes())
        .map_err(|e| io_error_json(io_err_kind(&e), &path, &e.to_string()))
}

/// 排他新建文件（create_new）：若文件已存在返回 AlreadyExists 错误，绝不静默清空旧文件。
pub(crate) fn create_file_exclusive_impl(path: &str, content: Option<&str>) -> Result<(), String> {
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
pub fn create_file_exclusive(path: String, content: Option<String>) -> Result<(), String> {
    create_file_exclusive_impl(&path, content.as_deref())
}

/// 导出 PNG / PDF 时前端只有 base64（canvas.toDataURL），比传 Vec<u8> 省一层 JSON 数组展开。
#[tauri::command]
pub fn save_base64_file(path: String, base64_data: String) -> Result<(), String> {
    let dest = safe_write_target(&path)?;
    let data = base64_data.split(',').next_back().unwrap_or(&base64_data);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("base64 解码失败：{}", e))?;
    atomic_write_bytes(&dest, &bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn write_binary_file(path: String, contents: Vec<u8>) -> Result<(), String> {
    let dest = safe_write_target(&path)?;
    atomic_write_bytes(&dest, &contents).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ensure_dir(path: String) -> Result<(), String> {
    safe_write_target(&path)?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[derive(serde::Serialize, Clone, Copy)]
pub struct FileMeta {
    pub mtime: u64,
    pub size: u64,
}

#[tauri::command]
pub fn file_meta(path: String) -> Result<Option<FileMeta>, String> {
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
pub fn is_directory(path: String) -> bool {
    std::path::Path::new(&path).is_dir()
}

// ---------------------------------------------------------------- 目录树与路径变更

#[derive(serde::Serialize, Clone, Debug)]
pub struct DirEntryInfo {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub created: u64,
    pub mtime: u64,
    pub size: u64,
}

#[derive(serde::Serialize, Debug)]
pub struct DirListing {
    pub entries: Vec<DirEntryInfo>,
    pub truncated: bool,
}

impl Deref for DirListing {
    type Target = Vec<DirEntryInfo>;
    fn deref(&self) -> &Self::Target {
        &self.entries
    }
}

pub(crate) fn list_dir_impl(path: &str, show_hidden: bool, max_entries: usize) -> Result<DirListing, String> {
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
pub fn list_dir(path: String, show_hidden: Option<bool>) -> Result<DirListing, String> {
    list_dir_impl(&path, show_hidden.unwrap_or(false), MAX_DIR_ENTRIES)
}

pub(crate) fn rename_path_impl(from: &str, to: &str, overwrite: bool) -> Result<(), String> {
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
pub fn rename_path(from: String, to: String, overwrite: Option<bool>) -> Result<(), String> {
    rename_path_impl(&from, &to, overwrite.unwrap_or(false))
}

// Check the resolved target for protected directories, but trash the original
// directory entry. Passing the canonical path here would trash a link's target.
pub(crate) fn trash_target(path: &str) -> Result<&Path, String> {
    validate_path_segment(path)?;
    safe_write_target(path)?;
    fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            io_error_json("NotFound", path, "目标不存在")
        } else {
            io_error_json(io_err_kind(&e), path, &e.to_string())
        }
    })?;
    Ok(Path::new(path))
}

pub(crate) fn trash_path_impl(path: &str) -> Result<(), String> {
    let target = trash_target(path)?;
    trash::delete(target).map_err(|e| io_error_json("TrashUnavailable", path, &e.to_string()))
}

#[tauri::command]
pub fn trash_path(path: String) -> Result<(), String> {
    trash_path_impl(&path)
}

#[tauri::command]
pub fn remove_path(path: String) -> Result<(), String> {
    validate_path_segment(&path)?;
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
pub fn copy_path(from: String, to: String, overwrite: Option<bool>) -> Result<(), String> {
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
pub fn move_path(from: String, to: String, overwrite: Option<bool>) -> Result<(), String> {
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

#[tauri::command]
pub fn move_file_in_root(root: String, from: String, to: String, create_dir: bool) -> Result<(), String> {
    let scope = crate::path_safety::WorkspaceRoot::new(&root)?;
    let source = scope.file(&from, false)?;
    source.check_source().map_err(|e| io_error_json(io_err_kind(&e), &from, &e.to_string()))?;
    let dest = scope.file(&to, create_dir)?;
    source.move_to(&dest).map_err(|e| {
        if e.kind() == std::io::ErrorKind::CrossesDevices {
            io_error_json("CrossDevice", &to, "拒绝跨卷移动")
        } else {
            io_error_json(io_err_kind(&e), &to, &e.to_string())
        }
    })
}

#[tauri::command]
pub fn write_file_exclusive_in_root(root: String, dest: String, content: String, create_dir: bool) -> Result<(), String> {
    let scope = crate::path_safety::WorkspaceRoot::new(&root)?;
    scope.file(&dest, create_dir)?.write(content.as_bytes())
        .map_err(|e| io_error_json(io_err_kind(&e), &dest, &e.to_string()))
}

/// 自动化导出仅从受限目录读取图片。类型以文件内容为准，禁止把任意文本作为图片打包。
#[tauri::command]
pub fn read_image_in_root(root: String, path: String) -> Result<String, String> {
    use std::io::Read;
    const MAX: u64 = 25 * 1024 * 1024;
    let scoped = crate::path_safety::WorkspaceRoot::new(&root)?.file(&path, false)?;
    let file = scoped.reader().map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(MAX + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX {
        return Err("图片超过 25 MiB".into());
    }
    let mime = match bytes.as_slice() {
        [0x89, b'P', b'N', b'G', 13, 10, 26, 10, ..] => "png",
        [0xff, 0xd8, 0xff, ..] => "jpeg",
        [b'G', b'I', b'F', b'8', ..] => "gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        [b'B', b'M', ..] => "bmp",
        [_, _, _, _, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f', ..] => "avif",
        _ => return Err("不是支持的本地位图".into()),
    };
    Ok(format!("data:image/{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}
