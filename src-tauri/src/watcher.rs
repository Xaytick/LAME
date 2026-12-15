// 目录监听：用 notify 监听工作区变化，过滤噪声目录与自身原子写临时文件。
use notify::{
    Config as NotifyConfig, Event as NotifyEvent, EventKind as NotifyEventKind, RecommendedWatcher,
    RecursiveMode, Watcher,
};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager};

#[derive(Default)]
pub struct WatcherState(Mutex<Option<RecommendedWatcher>>);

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

pub(crate) fn should_emit_watch_event(watch_root: &Path, ev: &NotifyEvent) -> bool {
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
pub fn watch_folder(path: String, app: tauri::AppHandle) -> Result<(), String> {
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
pub fn stop_watch(app: tauri::AppHandle) -> Result<(), String> {
    if let Ok(mut state) = app.state::<WatcherState>().0.lock() {
        *state = None;
    }
    Ok(())
}
