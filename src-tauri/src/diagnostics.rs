//! Local diagnostics. No secrets or multi-line events reach the log writer.
use crate::path_safety::{atomic_write_bytes, safe_write_target, validate_path_segment};
use crate::private_store::{
    app_dir, ensure_dir, io_error, now_ms, read_limited, regular_len, remove_if_present,
};
use regex::Regex;
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, OnceLock};

pub(crate) const LOG_LIMIT: usize = 2 * 1024 * 1024;
pub(crate) const LINE_LIMIT: usize = 4096;
const FILES: [&str; 3] = ["lame.log", "lame.log.1", "lame.log.2"];
static LOCK: Mutex<()> = Mutex::new(());
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r#"(?i:authorization["']?\s*[:=]\s*[^\r\n]+|"#,
        r#"(?:api[_-]?key["']?\s*[:=]\s*(?:bearer\s+)?|bearer\s+)"#,
        r#"(?:"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s,"']+))|"#,
        r"sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}"
    ))
    .expect("invalid built-in redaction expression")
});

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagSummary {
    pub log_dir: String,
    pub total_bytes: u64,
    pub file_count: usize,
    pub recent_entries: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagExportResult {
    pub path: String,
    pub bytes: usize,
}

pub(crate) fn redact_sensitive(input: &str) -> String {
    SECRET.replace_all(input, "[REDACTED]").into_owned()
}

fn clean(value: &str) -> String {
    let text = value.replace(
        |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'),
        " ",
    );
    redact_sensitive(&text)
}

fn line(level: &str, source: &str, message: &str, detail: Option<&str>) -> Result<String, String> {
    let mut entry = format!(
        "[{}] [{}] [{}] {}",
        now_ms()?,
        clean(level).to_ascii_uppercase(),
        clean(source),
        clean(message)
    );
    if let Some(extra) = detail {
        entry.push_str(" | ");
        entry.push_str(&clean(extra));
    }
    if entry.len() >= LINE_LIMIT {
        entry.truncate(entry.floor_char_boundary(LINE_LIMIT - 1));
    }
    entry.push('\n');
    Ok(entry)
}

// Caller owns LOCK. Validate all slots before making any changes.
fn append(dir: &Path, entry: &str) -> Result<(), String> {
    ensure_dir(dir)?;
    let main = dir.join(FILES[0]);
    let len = regular_len(&main)?.unwrap_or(0);
    if len + entry.len() as u64 > LOG_LIMIT as u64 {
        let previous = dir.join(FILES[1]);
        let oldest = dir.join(FILES[2]);
        let has_previous = regular_len(&previous)?.is_some();
        if regular_len(&oldest)?.is_some() {
            remove_if_present(&oldest)?;
        }
        if has_previous {
            fs::rename(&previous, &oldest).map_err(|e| io_error(&previous, e))?;
        }
        fs::rename(&main, &previous).map_err(|e| io_error(&main, e))?;
    }
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(&main).map_err(|e| io_error(&main, e))?;
    file.write_all(entry.as_bytes())
        .map_err(|e| io_error(&main, e))
}

pub(crate) fn log(
    dir: &Path,
    level: &str,
    source: &str,
    message: &str,
    detail: Option<&str>,
) -> Result<(), String> {
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    append(dir, &line(level, source, message, detail)?)
}

fn collect(dir: &Path) -> Result<(DiagSummary, String), String> {
    ensure_dir(dir)?;
    let mut text = String::new();
    let mut total_bytes = 0;
    let mut file_count = 0;
    for name in FILES.iter().rev() {
        let path = dir.join(name);
        if regular_len(&path)?.is_none() {
            continue;
        }
        let data = read_limited(dir, name, LOG_LIMIT)?;
        total_bytes += data.len() as u64;
        file_count += 1;
        let contents = std::str::from_utf8(&data).map_err(|e| e.to_string())?;
        // Recheck old log lines before handing them to the UI or exporting.
        for entry in contents.lines() {
            text.push_str(&clean(entry));
            text.push('\n');
        }
    }
    let mut recent_entries: Vec<_> = text.lines().rev().take(80).map(String::from).collect();
    recent_entries.reverse();
    Ok((
        DiagSummary {
            log_dir: dir.to_string_lossy().into_owned(),
            total_bytes,
            file_count,
            recent_entries,
        },
        text,
    ))
}

pub(crate) fn summary(dir: &Path) -> Result<DiagSummary, String> {
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    Ok(collect(dir)?.0)
}

pub(crate) fn export(dir: &Path, dest_path: &str) -> Result<DiagExportResult, String> {
    validate_path_segment(dest_path)?;
    let dest = safe_write_target(dest_path)?;
    regular_len(Path::new(dest_path))?;
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    let (stats, logs) = collect(dir)?;
    let root = dir.canonicalize().map_err(|e| io_error(dir, e))?;
    if dest.starts_with(&root) {
        return Err("不能将诊断报告导出到日志目录".into());
    }
    let report = format!(
        "LAME {} | {} / {}\nExported: {} ms\nFiles: {} | Bytes: {}\n\n{}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
        now_ms()?,
        stats.file_count,
        stats.total_bytes,
        logs
    );
    atomic_write_bytes(&dest, report.as_bytes()).map_err(|e| io_error(&dest, e))?;
    Ok(DiagExportResult {
        path: dest_path.to_owned(),
        bytes: report.len(),
    })
}

pub(crate) fn clear(dir: &Path) -> Result<(), String> {
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    ensure_dir(dir)?;
    for name in FILES {
        remove_if_present(&dir.join(name))?;
    }
    Ok(())
}

pub(crate) fn set_log_dir(path: PathBuf) -> Result<(), std::io::Error> {
    LOG_DIR
        .set(path)
        .map_err(|_| std::io::Error::other("日志目录已初始化"))
}

pub(crate) fn log_panic(dir: &Path, message: &str, location: &str) -> Result<(), String> {
    // A panic might originate in the logger. Never wait on the panicking thread.
    let _guard = LOCK.try_lock().map_err(|e| e.to_string())?;
    let entry = line("panic", "rust", message, Some(location))?;
    append(dir, &entry)
}

pub(crate) fn install_panic_hook() {
    LazyLock::force(&SECRET);
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(dir) = LOG_DIR.get() {
            let location = match info.location() {
                Some(loc) => loc.to_string(),
                None => "unknown location".into(),
            };
            if let Err(e) = log_panic(
                dir,
                info.payload_as_str().unwrap_or("non-string panic"),
                &location,
            ) {
                // Even stderr can be unavailable during a panic.
                let _ = writeln!(
                    std::io::stderr().lock(),
                    "LAME panic log: {}",
                    redact_sensitive(&e)
                );
            }
        }
        previous(info);
    }));
}

#[tauri::command]
pub fn diag_log(
    level: String,
    source: String,
    message: String,
    detail: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    log(
        &app_dir(&app, "logs")?,
        &level,
        &source,
        &message,
        detail.as_deref(),
    )
}

#[tauri::command]
pub fn diag_summary(app: tauri::AppHandle) -> Result<DiagSummary, String> {
    summary(&app_dir(&app, "logs")?)
}

#[tauri::command]
pub fn diag_export(dest_path: String, app: tauri::AppHandle) -> Result<DiagExportResult, String> {
    export(&app_dir(&app, "logs")?, &dest_path)
}

#[tauri::command]
pub fn diag_clear(app: tauri::AppHandle) -> Result<(), String> {
    clear(&app_dir(&app, "logs")?)
}
