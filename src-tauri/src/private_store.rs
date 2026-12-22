//! Shared boundaries for app-owned draft and diagnostic files.
use crate::path_safety::{io_err_kind, io_error_json, WorkspaceRoot};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

pub(crate) fn app_dir(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(name))
}

pub(crate) fn now_ms() -> Result<u64, String> {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?;
    u64::try_from(elapsed.as_millis()).map_err(|e| e.to_string())
}

pub(crate) fn io_error(path: &Path, error: io::Error) -> String {
    io_error_json(
        io_err_kind(&error),
        &path.to_string_lossy(),
        &error.to_string(),
    )
}

pub(crate) fn metadata(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_error(path, e)),
    }
}

pub(crate) fn ensure_dir(dir: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).map_err(|e| io_error(dir, e))?;
    let meta = fs::symlink_metadata(dir).map_err(|e| io_error(dir, e))?;
    if !meta.is_dir() {
        return Err(io_error_json(
            "PermissionDenied",
            &dir.to_string_lossy(),
            "私有存储目录不能为链接",
        ));
    }
    Ok(())
}

pub(crate) fn regular_len(path: &Path) -> Result<Option<u64>, String> {
    match metadata(path)? {
        Some(m) if m.is_file() => Ok(Some(m.len())),
        Some(_) => Err(io_error_json(
            "PermissionDenied",
            &path.to_string_lossy(),
            "只允许普通文件",
        )),
        None => Ok(None),
    }
}

pub(crate) fn read_limited(dir: &Path, name: &str, limit: usize) -> Result<Vec<u8>, String> {
    let path = dir.join(name);
    let file = WorkspaceRoot::new(dir.to_str().ok_or("无效目录编码")?)?
        .file(name, false)?
        .reader()
        .map_err(|e| io_error(&path, e))?;
    let mut data = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|e| io_error(&path, e))?;
    if data.len() > limit {
        return Err(io_error_json(
            "TooLarge",
            &path.to_string_lossy(),
            "存储文件超出大小限制",
        ));
    }
    Ok(data)
}

pub(crate) fn remove_if_present(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_error(path, e)),
    }
}
