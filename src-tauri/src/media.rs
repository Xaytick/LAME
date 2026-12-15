// 桌面打开/定位、图片资源保存与下载、系统字体枚举。
use base64::Engine;
use md5::{Digest, Md5};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::path_safety::{atomic_write_bytes, safe_write_target, strip_windows_verbatim_raw};

const MAX_FETCH_IMAGE_BYTES: usize = 25 * 1024 * 1024; // 25 MiB

// ---------------------------------------------------------------- 文件管理器定位与外部打开

/// 在系统文件管理器里定位文件（macOS `open -R`、Windows `explorer /select,`、Linux 打开父目录）。
#[tauri::command]
pub fn reveal_in_folder(path: String, is_dir: bool) -> Result<(), String> {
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
pub(crate) fn validate_open_target(target: &str) -> Result<String, String> {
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
pub fn open_path(target: String) -> Result<(), String> {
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

// ---------------------------------------------------------------- 图片与字体

#[derive(serde::Serialize)]
pub struct ImageAssetInfo {
    pub filename: String,
    pub width: u32,
    pub height: u32,
}

/// 粘贴/拖入的图片落到 assets 目录：文件名取内容 MD5，天然去重（同一张图反复粘贴只存一份）。
#[tauri::command]
pub fn save_image_to_assets(bytes: Vec<u8>, ext: String, assets_dir: String) -> Result<ImageAssetInfo, String> {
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

pub(crate) fn strip_url_query_fragment(s: &str) -> &str {
    let cut_q = s.find('?').unwrap_or(s.len());
    let cut_h = s.find('#').unwrap_or(s.len());
    &s[..cut_q.min(cut_h)]
}

/// 读取本地图片或下载网络图片，返回 base64（导出单文件 HTML 时把图片内联进去）。
#[tauri::command]
pub async fn fetch_image_as_base64(url: String) -> Result<String, String> {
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

/// 系统已安装字体族名（设置里给编辑器/预览/代码块分别选字体，列表要全量可搜索）。
#[tauri::command]
pub async fn list_system_fonts() -> Result<Vec<String>, String> {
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
