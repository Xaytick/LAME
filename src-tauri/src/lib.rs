// LAME 桌面端后端。
//
// 设计取舍（与参考实现 TizuMark 一致）：
// - 前端不做任何文件系统访问，全部经这几个 #[tauri::command] 走 Rust，IPC 入口在前端
//   收敛到 modules/tauri-api.js 一处；权限只申请窗口/对话框，不放开 fs 插件。
// - 读取时自动探测 BOM 与 GB18030，避免中文旧文件在 macOS 上变乱码。
// - 写入前统一过 safe_write_target，拦截系统目录等危险目标。
// - 目录监听用 notify，回调里无锁、无状态，异常只上报不 panic。
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

mod ai;
mod diagnostics;
mod fs_ops;
mod private_store;
mod recovery;
mod history;
mod knowledge;
mod media;
mod menu;
mod path_safety;
mod search;
mod updater;
mod watcher;

#[cfg(test)]
mod lib_tests;

#[cfg(test)]
mod scoped_tests;

#[cfg(test)]
mod safety_tests;

pub(crate) use fs_ops::IGNORE_DIRS;
pub(crate) use path_safety::decode_bytes;

use tauri::{Emitter, Manager};

// ---------------------------------------------------------------- 应用 / 窗口

#[derive(Default)]
struct PendingOpenFiles {
    ready: AtomicBool,
    files: Mutex<Vec<String>>,
}

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);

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

#[tauri::command]
fn app_data_dir(app: tauri::AppHandle) -> Result<String, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| e.to_string())
        .map(|p| p.to_string_lossy().to_string())
}

// ---------------------------------------------------------------- 入口

pub fn run() {
    diagnostics::install_panic_hook();
    let app = tauri::Builder::default()
        .setup(|app| {
            diagnostics::set_log_dir(app.path().app_data_dir()?.join("logs"))?;
            Ok(())
        })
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
        .manage(watcher::WatcherState::default())
        .manage(search::SearchCancels::default())
        .manage(PendingOpenFiles::default())
        .manage(ai::StreamCancels::default())
        .manage(knowledge::KnowledgeState::default())
        .manage(updater::UpdaterState::default())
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
            fs_ops::read_file,
            fs_ops::read_bundled_file,
            fs_ops::write_file,
            fs_ops::move_file_in_root,
            fs_ops::write_file_exclusive_in_root,
            fs_ops::read_image_in_root,
            fs_ops::create_file_exclusive,
            fs_ops::save_base64_file,
            fs_ops::write_binary_file,
            fs_ops::ensure_dir,
            fs_ops::file_meta,
            fs_ops::is_directory,
            fs_ops::list_dir,
            media::reveal_in_folder,
            media::open_path,
            fs_ops::rename_path,
            fs_ops::trash_path,
            fs_ops::remove_path,
            recovery::recovery_save_draft,
            recovery::recovery_delete_draft,
            recovery::recovery_list_drafts,
            recovery::recovery_clear_all,
            recovery::recovery_mark_session_start,
            recovery::recovery_mark_clean_exit,
            diagnostics::diag_log,
            diagnostics::diag_summary,
            diagnostics::diag_export,
            diagnostics::diag_clear,
            fs_ops::copy_path,
            fs_ops::move_path,
            watcher::watch_folder,
            watcher::stop_watch,
            media::save_image_to_assets,
            media::fetch_image_as_base64,
            app_data_dir,
            media::list_system_fonts,
            search::search_in_files,
            search::search_cancel,
            search::search_files,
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
            knowledge::knowledge_relocate_scopes,
            knowledge::knowledge_sync,
            knowledge::knowledge_query,
            knowledge::knowledge_resolve,
            knowledge::knowledge_feedback,
            knowledge::knowledge_cancel,
            knowledge::knowledge_default_memory_dir,
            updater::app_version,
            updater::update_check,
            updater::update_download,
            updater::update_cancel,
            updater::update_open_installer,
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
