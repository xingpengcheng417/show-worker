mod commands;
mod daily;
mod protocol;
mod storage;
mod tray;

use daily::bridge::{self, SharedBridgeState};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
#[cfg(any(target_os = "macos", target_os = "ios"))]
use tauri::Emitter;
use tauri::Manager;
use tray::SharedTrayState;

pub struct AppState {
    pub workspace_roots: Mutex<Vec<PathBuf>>,
    pub doc_paths: Mutex<HashMap<String, PathBuf>>,
    pub pending_open_file: Mutex<Option<PathBuf>>,
    pub daily_bridge: SharedBridgeState,
    pub tray_state: SharedTrayState,
    pub workspace_watcher: storage::watcher::SharedWorkspaceWatcher,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            workspace_roots: Mutex::new(Vec::new()),
            doc_paths: Mutex::new(HashMap::new()),
            pending_open_file: Mutex::new(None),
            daily_bridge: bridge::new_shared_state(),
            tray_state: tray::new_shared_tray_state(),
            workspace_watcher: storage::watcher::new_shared_watcher(),
        }
    }
}

fn extract_launch_file_from_args() -> Option<PathBuf> {
    for arg in std::env::args_os().skip(1) {
        let s = arg.to_string_lossy();
        if s.starts_with('-') {
            continue;
        }
        let candidate = PathBuf::from(&arg);
        let abs = if candidate.is_absolute() {
            candidate
        } else if let Ok(cwd) = std::env::current_dir() {
            cwd.join(candidate)
        } else {
            candidate
        };
        if abs.is_file() {
            return Some(std::fs::canonicalize(&abs).unwrap_or(abs));
        }
    }
    None
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .manage(AppState::default())
        .register_uri_scheme_protocol("md-asset", protocol::handle_md_asset)
        .setup(|app| {
            if let Some(launch_file) = extract_launch_file_from_args() {
                let state = app.state::<AppState>();
                if let Ok(mut pending) = state.pending_open_file.lock() {
                    *pending = Some(launch_file);
                };
            }

            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;

                let data_dir = app
                    .path()
                    .app_local_data_dir()
                    .unwrap_or_else(|_| std::env::temp_dir().join("show-worker"))
                    .join("daily-bridge");
                let res_dir = app.path().resource_dir().ok();
                let bridge_state = app.state::<AppState>().daily_bridge.clone();
                let tray_state = app.state::<AppState>().tray_state.clone();
                tray::setup_desktop_tray_and_scheduler(app.handle(), tray_state, &data_dir);
                bridge::start_bridge_server(app.handle().clone(), bridge_state, data_dir, res_dir);
            }

            #[cfg(target_os = "macos")]
            {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.set_title_bar_style(tauri::TitleBarStyle::Overlay);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::workspace_default,
            commands::workspace_open,
            commands::workspace_watch,
            commands::take_pending_open_file,
            commands::open_file_context,
            commands::fs_list_tree,
            commands::doc_read,
            commands::doc_write_atomic,
            commands::doc_create,
            commands::fs_delete,
            commands::fs_rename,
            commands::asset_save_image,
            commands::search_workspace,
            commands::doc_export_html,
            commands::doc_export_png,
            commands::check_github_latest_release,
            commands::download_and_install_release,
            commands::open_external_url,
            commands::daily_default_git_roots,
            commands::daily_scan_conversations,
            commands::daily_build_prompt,
            commands::daily_load_saved_reports,
            commands::daily_publish_to_im,
            commands::daily_import_gpt_json,
            commands::daily_add_manual_gpt,
            commands::daily_delete_gpt_session,
            commands::daily_get_bridge_info,
            commands::daily_queue_gemini_prompt,
            commands::daily_get_quotas,
            commands::daily_detect_providers,
            commands::daily_generate_report,
            commands::daily_save_report,
            commands::daily_open_extension_folder,
            commands::daily_list_memos,
            commands::daily_add_memo,
            commands::daily_delete_memo,
            commands::daily_load_period_archives,
            commands::daily_get_activity_insights,
            commands::tray_get_config,
            commands::tray_save_config,
            commands::app_quit_now,
        ])
        .build(tauri::generate_context!())
        .expect("error while building ShowWorker application");

    app.run(|app_handle, event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { ref urls } = event {
            if let Some(path) = urls.iter().find_map(|u| u.to_file_path().ok()) {
                let normalized = storage::normalize_path_str(&path);
                let state = app_handle.state::<AppState>();
                if let Ok(mut pending) = state.pending_open_file.lock() {
                    *pending = Some(path);
                };
                let _ = app_handle.emit("showworker://open-file", normalized);
            }
        }
        let _ = (app_handle, event);
    });
}
