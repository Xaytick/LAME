//! 应用内版本更新检查、流式下载（支持取消与进度事件）、SHA-256 完整性校验与受限安装包拉起。
use crate::path_safety::io_error_json;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/Xaytick/LAME/releases/latest/download/latest.json";
pub const DEFAULT_RELEASES_API: &str =
    "https://api.github.com/repos/Xaytick/LAME/releases/latest";
pub const DEFAULT_RELEASES_PAGE: &str = "https://github.com/Xaytick/LAME/releases";
const MAX_INSTALLER_BYTES: u64 = 250 * 1024 * 1024;
const UPDATES_DIR: &str = "updates";

#[derive(Default)]
pub struct UpdaterState {
    cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAsset {
    pub filename: String,
    pub url: String,
    pub sha256: Option<String>,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub tag: String,
    pub available: bool,
    pub pub_date: Option<String>,
    pub notes: String,
    pub release_url: String,
    pub platform_key: String,
    pub asset: Option<UpdateAsset>,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadResult {
    pub path: String,
    pub filename: String,
    pub bytes: u64,
    pub sha256: String,
    pub verified: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgressPayload {
    operation_id: String,
    downloaded: u64,
    total: Option<u64>,
    percent: Option<u8>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestDoc {
    version: String,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    release_url: Option<String>,
    #[serde(default)]
    platforms: HashMap<String, ManifestAsset>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestAsset {
    filename: String,
    url: String,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    size: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: Option<u64>,
}

pub(crate) fn current_platform_key() -> &'static str {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "macos-arm64"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "macos-x64"
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "windows-x64"
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        "windows-arm64"
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "linux-x64"
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        "linux-arm64"
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64")
    )))]
    {
        "unknown"
    }
}

/// 解析语义版本号 `v0.9.0` / `0.9.0-beta.1` → `(major, minor, patch, is_prerelease)`。
pub(crate) fn parse_semver(raw: &str) -> Option<(u64, u64, u64, bool)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    let no_build = trimmed.split('+').next().unwrap_or(trimmed);
    let mut pre_split = no_build.splitn(2, '-');
    let core = pre_split.next()?;
    let is_pre = pre_split.next().is_some();
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, is_pre))
}

pub(crate) fn is_newer_version(current: &str, latest: &str) -> bool {
    let Some((c_maj, c_min, c_pat, c_pre)) = parse_semver(current) else {
        return false;
    };
    let Some((l_maj, l_min, l_pat, l_pre)) = parse_semver(latest) else {
        return false;
    };
    match (l_maj, l_min, l_pat).cmp(&(c_maj, c_min, c_pat)) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => c_pre && !l_pre,
    }
}

pub(crate) fn normalize_sha256(raw: &str) -> Option<String> {
    let clean = raw.trim().to_ascii_lowercase();
    if clean.len() == 64 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(clean)
    } else {
        None
    }
}

pub(crate) fn parse_sha256_sums(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next().and_then(normalize_sha256) else {
            continue;
        };
        let Some(name_raw) = parts.next() else {
            continue;
        };
        let name = name_raw.trim_start_matches('*');
        let file = Path::new(name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(name);
        if !file.is_empty() {
            map.insert(file.to_string(), hash);
        }
    }
    map
}

/// 下载 URL 安全白名单：仅允许 HTTPS 且域名必须为 GitHub 官方发布域，拒绝降级与任意跳转目标。
pub(crate) fn validate_download_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "更新下载地址格式无效".to_string())?;
    if url.scheme() != "https" {
        return Err("更新下载仅允许 HTTPS 协议".into());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "更新地址缺少主机名".to_string())?
        .to_ascii_lowercase();
    let allowed = host == "github.com"
        || host == "api.github.com"
        || host == "objects.githubusercontent.com"
        || host == "release-assets.githubusercontent.com"
        || host == "github-releases.githubusercontent.com";
    if !allowed {
        return Err(format!("拒绝从非官方发布域下载更新：{host}"));
    }
    Ok(url)
}

/// 严格校验安装包文件名：禁止路径分隔符、目录穿越及非安装包后缀。
pub(crate) fn validate_installer_filename(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty()
        || name.len() > 140
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return Err("安装包文件名包含非法字符".into());
    }
    let lower = name.to_ascii_lowercase();
    let valid_ext = lower.ends_with(".dmg")
        || lower.ends_with(".exe")
        || lower.ends_with(".msi")
        || lower.ends_with(".pkg")
        || lower.ends_with(".appimage")
        || lower.ends_with(".deb")
        || lower.ends_with(".rpm")
        || lower.ends_with(".zip");
    if !valid_ext {
        return Err("不支持的安装包格式".into());
    }
    Ok(name.to_string())
}

pub(crate) fn parse_manifest_result(
    raw: &str,
    current_version: &str,
    platform_key: &str,
) -> Result<UpdateCheckResult, String> {
    let doc: ManifestDoc =
        serde_json::from_str(raw).map_err(|e| format!("更新清单解析失败：{e}"))?;
    let latest_version = doc.version.trim().trim_start_matches(['v', 'V']).to_string();
    if parse_semver(&latest_version).is_none() {
        return Err("更新清单版本号无效".into());
    }
    let tag = doc
        .tag
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| format!("v{latest_version}"));
    let release_url = doc
        .release_url
        .filter(|u| validate_download_url(u).is_ok())
        .unwrap_or_else(|| format!("{DEFAULT_RELEASES_PAGE}/tag/{tag}"));
    let asset = doc.platforms.get(platform_key).and_then(|entry| {
        let filename = validate_installer_filename(&entry.filename).ok()?;
        let url = validate_download_url(&entry.url).ok()?.to_string();
        let sha256 = entry.sha256.as_deref().and_then(normalize_sha256);
        Some(UpdateAsset {
            filename,
            url,
            sha256,
            size: entry.size,
        })
    });
    Ok(UpdateCheckResult {
        current_version: current_version.to_string(),
        available: is_newer_version(current_version, &latest_version),
        latest_version,
        tag,
        pub_date: doc.pub_date,
        notes: doc.notes,
        release_url,
        platform_key: platform_key.to_string(),
        asset,
        source: "manifest".into(),
    })
}

fn match_github_asset<'a>(assets: &'a [GithubAsset], platform_key: &str) -> Option<&'a GithubAsset> {
    assets.iter().find(|a| {
        let lower = a.name.to_ascii_lowercase();
        match platform_key {
            "macos-arm64" => lower.ends_with(".dmg") && (lower.contains("arm64") || lower.contains("aarch64")),
            "macos-x64" => lower.ends_with(".dmg") && (lower.contains("x64") || lower.contains("x86_64")),
            "windows-x64" => lower.ends_with("-setup.exe") || (lower.ends_with(".exe") && lower.contains("windows")),
            "windows-arm64" => lower.ends_with(".exe") && lower.contains("arm64"),
            "linux-x64" => lower.ends_with(".appimage") || lower.ends_with(".deb"),
            _ => false,
        }
    })
}

pub(crate) fn parse_github_release_result(
    raw: &str,
    current_version: &str,
    platform_key: &str,
    checksums: &HashMap<String, String>,
) -> Result<UpdateCheckResult, String> {
    let rel: GithubRelease =
        serde_json::from_str(raw).map_err(|e| format!("GitHub Release 响应解析失败：{e}"))?;
    let tag = rel.tag_name.trim().to_string();
    let latest_version = tag.trim_start_matches(['v', 'V']).to_string();
    if parse_semver(&latest_version).is_none() {
        return Err("GitHub Release 版本标签无效".into());
    }
    let release_url = rel
        .html_url
        .filter(|u| validate_download_url(u).is_ok())
        .unwrap_or_else(|| format!("{DEFAULT_RELEASES_PAGE}/tag/{tag}"));
    let asset = match_github_asset(&rel.assets, platform_key).and_then(|a| {
        let filename = validate_installer_filename(&a.name).ok()?;
        let url = validate_download_url(&a.browser_download_url).ok()?.to_string();
        let sha256 = checksums.get(&filename).cloned();
        Some(UpdateAsset {
            filename,
            url,
            sha256,
            size: a.size,
        })
    });
    Ok(UpdateCheckResult {
        current_version: current_version.to_string(),
        available: is_newer_version(current_version, &latest_version),
        latest_version,
        tag,
        pub_date: rel.published_at,
        notes: rel.body.unwrap_or_default(),
        release_url,
        platform_key: platform_key.to_string(),
        asset,
        source: "github-api".into(),
    })
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("LAME/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(300))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("重定向次数过多");
            }
            if let Err(reason) = validate_download_url(attempt.url().as_str()) {
                return attempt.error(reason);
            }
            attempt.follow()
        }))
        .build()
        .map_err(|e| format!("初始化更新网络客户端失败：{e}"))
}

fn updates_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let dir = base.join(UPDATES_DIR);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

pub(crate) fn verify_installer_in_dir(dir: &Path, path: &str) -> Result<PathBuf, String> {
    let root = dir
        .canonicalize()
        .map_err(|e| io_error_json("Io", &dir.to_string_lossy(), &e.to_string()))?;
    let candidate = Path::new(path);
    let meta = fs::symlink_metadata(candidate)
        .map_err(|e| io_error_json("NotFound", path, &e.to_string()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("拒绝打开非普通文件或符号链接安装包".into());
    }
    let real = candidate
        .canonicalize()
        .map_err(|e| io_error_json("Io", path, &e.to_string()))?;
    if !real.starts_with(&root) {
        return Err("安装包不在受信任的更新目录内".into());
    }
    let name = real
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "安装包文件名无效".to_string())?;
    validate_installer_filename(name)?;
    Ok(real)
}

pub(crate) fn finalize_download_file(
    part_path: &Path,
    dest_path: &Path,
    digest_hex: &str,
    expected_sha256: Option<&str>,
) -> Result<bool, String> {
    let mut verified = false;
    if let Some(expected_raw) = expected_sha256 {
        let expected = normalize_sha256(expected_raw)
            .ok_or_else(|| "提供的 SHA-256 校验值格式无效".to_string())?;
        if digest_hex != expected {
            let _ = fs::remove_file(part_path);
            return Err("安装包 SHA-256 校验不匹配，已自动清理损坏文件".into());
        }
        verified = true;
    }
    if dest_path.exists() {
        let _ = fs::remove_file(dest_path);
    }
    fs::rename(part_path, dest_path).map_err(|e| {
        let _ = fs::remove_file(part_path);
        format!("保存安装包失败：{e}")
    })?;
    Ok(verified)
}

fn register_cancel(state: &UpdaterState, op_id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = state.cancels.lock() {
        map.insert(op_id.to_string(), flag.clone());
    }
    flag
}

fn cleanup_cancel(state: &UpdaterState, op_id: &str) {
    if let Ok(mut map) = state.cancels.lock() {
        map.remove(op_id);
    }
}

#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub async fn update_check(manifest_url: Option<String>) -> Result<UpdateCheckResult, String> {
    let current = env!("CARGO_PKG_VERSION");
    let platform = current_platform_key();
    let client = build_http_client()?;

    let primary = manifest_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_MANIFEST_URL);
    let primary_url = validate_download_url(primary)?;

    let manifest_resp = client.get(primary_url).send().await;
    if let Ok(resp) = manifest_resp {
        if resp.status().is_success() {
            let body = resp.text().await.map_err(|e| format!("读取更新清单失败：{e}"))?;
            if let Ok(parsed) = parse_manifest_result(&body, current, platform) {
                return Ok(parsed);
            }
        }
    }

    // 回退至 GitHub Releases API（兼容尚未上传 latest.json 的历史版本）
    let api_resp = client
        .get(DEFAULT_RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("连接 GitHub 检查更新失败：{e}"))?;
    if !api_resp.status().is_success() {
        return Err(format!("检查更新失败（HTTP {}）", api_resp.status().as_u16()));
    }
    let body = api_resp
        .text()
        .await
        .map_err(|e| format!("读取 GitHub Release 数据失败：{e}"))?;

    // 若 Release 附带 SHA256SUMS.txt 则顺带拉取用于校验
    let mut checksums = HashMap::new();
    if let Ok(rel) = serde_json::from_str::<GithubRelease>(&body) {
        if let Some(sums_asset) = rel
            .assets
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
        {
            if let Ok(sums_url) = validate_download_url(&sums_asset.browser_download_url) {
                if let Ok(sums_resp) = client.get(sums_url).send().await {
                    if sums_resp.status().is_success() {
                        if let Ok(sums_text) = sums_resp.text().await {
                            checksums = parse_sha256_sums(&sums_text);
                        }
                    }
                }
            }
        }
    }

    parse_github_release_result(&body, current, platform, &checksums)
}

#[tauri::command]
pub async fn update_download(
    operation_id: String,
    url: String,
    filename: String,
    expected_sha256: Option<String>,
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateDownloadResult, String> {
    let op_id = operation_id.trim().to_string();
    if op_id.is_empty() || op_id.len() > 64 {
        return Err("无效的下载任务编号".into());
    }
    let parsed_url = validate_download_url(&url)?;
    let safe_name = validate_installer_filename(&filename)?;
    if let Some(ref exp) = expected_sha256 {
        normalize_sha256(exp).ok_or_else(|| "SHA-256 校验值格式无效".to_string())?;
    }

    let dir = updates_dir(&app)?;
    let dest_path = dir.join(&safe_name);
    let part_path = dir.join(format!("{safe_name}.{op_id}.part"));

    let cancel = register_cancel(&state, &op_id);
    let client = build_http_client()?;

    let result: Result<UpdateDownloadResult, String> = async {
        let resp = client
            .get(parsed_url)
            .send()
            .await
            .map_err(|e| format!("下载更新包失败：{e}"))?;
        if !resp.status().is_success() {
            return Err(format!("下载更新包失败（HTTP {}）", resp.status().as_u16()));
        }
        let total = resp.content_length();
        if let Some(len) = total {
            if len > MAX_INSTALLER_BYTES {
                return Err("更新包体积超出安全上限（250 MiB）".into());
            }
        }

        let mut file = File::create(&part_path).map_err(|e| format!("创建临时安装包失败：{e}"))?;
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut stream = resp.bytes_stream();

        while let Some(chunk_res) = stream.next().await {
            if cancel.load(Ordering::Acquire) {
                return Err("已取消下载".into());
            }
            let chunk = chunk_res.map_err(|e| format!("下载传输中断：{e}"))?;
            downloaded = downloaded
                .checked_add(chunk.len() as u64)
                .ok_or_else(|| "下载体积溢出".to_string())?;
            if downloaded > MAX_INSTALLER_BYTES {
                return Err("更新包体积超出安全上限（250 MiB）".into());
            }
            file.write_all(&chunk)
                .map_err(|e| format!("写入临时安装包失败：{e}"))?;
            hasher.update(&chunk);

            if last_emit.elapsed() >= Duration::from_millis(80) {
                last_emit = Instant::now();
                let percent = total
                    .filter(|&t| t > 0)
                    .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8);
                let _ = app.emit(
                    "update-progress",
                    UpdateProgressPayload {
                        operation_id: op_id.clone(),
                        downloaded,
                        total,
                        percent,
                    },
                );
            }
        }

        if cancel.load(Ordering::Acquire) {
            return Err("已取消下载".into());
        }
        file.sync_all().map_err(|e| format!("落盘安装包失败：{e}"))?;
        drop(file);

        let digest_hex: String = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let verified =
            finalize_download_file(&part_path, &dest_path, &digest_hex, expected_sha256.as_deref())?;

        let _ = app.emit(
            "update-progress",
            UpdateProgressPayload {
                operation_id: op_id.clone(),
                downloaded,
                total: total.or(Some(downloaded)),
                percent: Some(100),
            },
        );

        Ok(UpdateDownloadResult {
            path: dest_path.to_string_lossy().to_string(),
            filename: safe_name,
            bytes: downloaded,
            sha256: digest_hex,
            verified,
        })
    }
    .await;

    cleanup_cancel(&state, &op_id);
    if result.is_err() {
        let _ = fs::remove_file(&part_path);
    }
    result
}

#[tauri::command]
pub fn update_cancel(operation_id: String, state: State<'_, UpdaterState>) -> Result<(), String> {
    if let Ok(map) = state.cancels.lock() {
        if let Some(flag) = map.get(operation_id.trim()) {
            flag.store(true, Ordering::Release);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn update_open_installer(path: String, app: AppHandle) -> Result<(), String> {
    let dir = updates_dir(&app)?;
    let real = verify_installer_in_dir(&dir, &path)?;
    let target = real.to_string_lossy().to_string();

    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(&target).status();
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("cmd")
        .args(["/C", "start", "", &target])
        .status();
    #[cfg(target_os = "linux")]
    let status = std::process::Command::new("xdg-open").arg(&target).status();

    let exit = status.map_err(|e| format!("启动安装包失败：{e}"))?;
    if !exit.success() {
        return Err(format!("启动安装包失败（退出码 {:?}）", exit.code()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn semver_comparison_handles_tags_and_prereleases() {
        assert!(is_newer_version("0.8.0", "0.9.0"));
        assert!(is_newer_version("0.8.0", "v0.8.1"));
        assert!(is_newer_version("0.9.9", "0.10.0"));
        assert!(is_newer_version("0.8.0-rc.1", "0.8.0"));
        assert!(!is_newer_version("0.8.0", "0.8.0"));
        assert!(!is_newer_version("0.8.0", "v0.8.0"));
        assert!(!is_newer_version("0.9.0", "0.8.9"));
        assert!(!is_newer_version("0.8.0", "0.8.0-beta.1"));
        assert_eq!(parse_semver("not-a-version"), None);
    }

    #[test]
    fn download_url_whitelist_blocks_untrusted_hosts_and_http() {
        assert!(validate_download_url(
            "https://github.com/Xaytick/LAME/releases/download/v0.9.0/LAME-v0.9.0-macos-arm64.dmg"
        )
        .is_ok());
        assert!(validate_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/123"
        )
        .is_ok());
        assert!(validate_download_url("http://github.com/Xaytick/LAME/releases").is_err());
        assert!(validate_download_url("https://github.com.evil.example/a.dmg").is_err());
        assert!(validate_download_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn installer_filename_validation_blocks_traversal_and_scripts() {
        assert!(validate_installer_filename("LAME-v0.9.0-macos-arm64.dmg").is_ok());
        assert!(validate_installer_filename("LAME-v0.9.0-windows-x64-setup.exe").is_ok());
        assert!(validate_installer_filename("../LAME.dmg").is_err());
        assert!(validate_installer_filename("sub/LAME.dmg").is_err());
        assert!(validate_installer_filename("payload.sh").is_err());
    }

    #[test]
    fn parse_manifest_and_github_fallback_select_platform_asset_and_checksum() {
        let sha = "a".repeat(64);
        let manifest = serde_json::json!({
            "version": "0.9.0",
            "tag": "v0.9.0",
            "pubDate": "2026-12-22T01:00:00Z",
            "notes": "## Highlights\n- In-app updater",
            "releaseUrl": "https://github.com/Xaytick/LAME/releases/tag/v0.9.0",
            "platforms": {
                "macos-arm64": {
                    "filename": "LAME-v0.9.0-macos-arm64.dmg",
                    "url": "https://github.com/Xaytick/LAME/releases/download/v0.9.0/LAME-v0.9.0-macos-arm64.dmg",
                    "sha256": sha,
                    "size": 9721093
                }
            }
        })
        .to_string();

        let res = parse_manifest_result(&manifest, "0.8.0", "macos-arm64").unwrap();
        assert!(res.available);
        assert_eq!(res.latest_version, "0.9.0");
        assert_eq!(res.source, "manifest");
        let asset = res.asset.unwrap();
        assert_eq!(asset.filename, "LAME-v0.9.0-macos-arm64.dmg");
        assert_eq!(asset.sha256.as_deref(), Some(sha.as_str()));

        let sums = parse_sha256_sums(&format!("{sha}  *LAME-v0.9.0-windows-x64-setup.exe\n"));
        let gh = serde_json::json!({
            "tag_name": "v0.9.0",
            "body": "Release notes",
            "html_url": "https://github.com/Xaytick/LAME/releases/tag/v0.9.0",
            "published_at": "2026-12-22T01:00:00Z",
            "assets": [
                {
                    "name": "LAME-v0.9.0-windows-x64-setup.exe",
                    "browser_download_url": "https://github.com/Xaytick/LAME/releases/download/v0.9.0/LAME-v0.9.0-windows-x64-setup.exe",
                    "size": 8123456
                }
            ]
        })
        .to_string();
        let gh_res = parse_github_release_result(&gh, "0.8.0", "windows-x64", &sums).unwrap();
        assert!(gh_res.available);
        assert_eq!(gh_res.source, "github-api");
        assert_eq!(
            gh_res.asset.unwrap().sha256.as_deref(),
            Some(sha.as_str())
        );
    }

    #[test]
    fn finalize_download_verifies_sha256_and_cleans_corrupt_parts() {
        let dir = TempDir::new().unwrap();
        let part = dir.path().join("LAME.dmg.part");
        let dest = dir.path().join("LAME-v0.9.0-macos-arm64.dmg");
        fs::write(&part, b"hello installer").unwrap();
        let good_hash: String = Sha256::digest(b"hello installer")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let bad_hash = "0".repeat(64);

        assert!(finalize_download_file(&part, &dest, &good_hash, Some(&bad_hash)).is_err());
        assert!(!part.exists());
        assert!(!dest.exists());

        fs::write(&part, b"hello installer").unwrap();
        let verified = finalize_download_file(&part, &dest, &good_hash, Some(&good_hash)).unwrap();
        assert!(verified);
        assert!(dest.exists());
        assert!(verify_installer_in_dir(dir.path(), dest.to_str().unwrap()).is_ok());

        let outside = TempDir::new().unwrap();
        let outside_file = outside.path().join("LAME-v0.9.0-macos-arm64.dmg");
        fs::write(&outside_file, b"outside").unwrap();
        assert!(verify_installer_in_dir(dir.path(), outside_file.to_str().unwrap()).is_err());
    }
}
