use crate::daily::{self, ConversationSource};
use crate::AppState;
use chrono::{Datelike, Local, Timelike};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayReminderConfig {
    #[serde(default)]
    pub reminder_enabled: bool,
    #[serde(default = "default_reminder_time")]
    pub reminder_time: String,
    #[serde(default)]
    pub close_to_tray: bool,
    pub workspace_root: Option<String>,
}

fn default_reminder_time() -> String {
    "17:50".to_string()
}

impl Default for TrayReminderConfig {
    fn default() -> Self {
        Self {
            reminder_enabled: false,
            reminder_time: default_reminder_time(),
            close_to_tray: false,
            workspace_root: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyReminderPayload {
    pub date: String,
    pub project_count: usize,
    pub record_count: usize,
}

pub struct TrayRuntime {
    pub config_path: Mutex<PathBuf>,
    pub config: Mutex<TrayReminderConfig>,
    pub force_quitting: AtomicBool,
    pub last_reminded_date: Mutex<String>,
}

impl Default for TrayRuntime {
    fn default() -> Self {
        Self {
            config_path: Mutex::new(PathBuf::new()),
            config: Mutex::new(TrayReminderConfig::default()),
            force_quitting: AtomicBool::new(false),
            last_reminded_date: Mutex::new(String::new()),
        }
    }
}

pub type SharedTrayState = Arc<TrayRuntime>;

pub fn new_shared_tray_state() -> SharedTrayState {
    Arc::new(TrayRuntime::default())
}

pub fn load_tray_config(config_file: &Path) -> TrayReminderConfig {
    if let Ok(raw) = fs::read_to_string(config_file) {
        if let Ok(cfg) = serde_json::from_str::<TrayReminderConfig>(&raw) {
            return cfg;
        }
    }
    TrayReminderConfig::default()
}

pub fn save_tray_config_to_disk(config_file: &Path, cfg: &TrayReminderConfig) -> Result<(), String> {
    if let Some(parent) = config_file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建托盘配置目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(cfg).map_err(|e| format!("序列化托盘配置失败: {e}"))?;
    fs::write(config_file, json.as_bytes()).map_err(|e| format!("写入托盘配置失败: {e}"))
}

pub fn reveal_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn parse_hhmm_minutes(hhmm: &str) -> Option<u32> {
    let (h_str, m_str) = hhmm.trim().split_once(':')?;
    let h = h_str.parse::<u32>().ok()?;
    let m = m_str.parse::<u32>().ok()?;
    if h < 24 && m < 60 {
        Some(h * 60 + m)
    } else {
        None
    }
}

pub fn setup_desktop_tray_and_scheduler(
    app: &AppHandle,
    tray_state: SharedTrayState,
    data_dir: &Path,
) {
    let cfg_path = data_dir.join("tray-reminder.json");
    let loaded = load_tray_config(&cfg_path);
    if let Ok(mut p) = tray_state.config_path.lock() {
        *p = cfg_path;
    }
    if let Ok(mut c) = tray_state.config.lock() {
        *c = loaded;
    }

    // 构建系统托盘菜单
    let menu_res = (|| -> tauri::Result<Menu<tauri::Wry>> {
        let show_i = MenuItem::with_id(app, "tray_show", "打开 ShowWorker 主窗口", true, None::<&str>)?;
        let memo_i = MenuItem::with_id(app, "tray_memo", "📝 随手记一条（今日速记）", true, None::<&str>)?;
        let daily_i = MenuItem::with_id(app, "tray_daily", "✨ 打开 AI 日报工作台", true, None::<&str>)?;
        let insights_i = MenuItem::with_id(app, "tray_insights", "📊 打开研发复盘看板", true, None::<&str>)?;
        let sep = PredefinedMenuItem::separator(app)?;
        let quit_i = MenuItem::with_id(app, "tray_quit", "彻底退出 ShowWorker", true, None::<&str>)?;
        Menu::with_items(app, &[&show_i, &memo_i, &daily_i, &insights_i, &sep, &quit_i])
    })();

    if let Ok(menu) = menu_res {
        let tray_for_menu = Arc::clone(&tray_state);
        let mut builder = TrayIconBuilder::new()
            .menu(&menu)
            .tooltip("ShowWorker · Markdown 与 AI 日报工作台")
            .show_menu_on_left_click(false)
            .on_menu_event(move |app_handle, event| match event.id().as_ref() {
                "tray_show" => {
                    reveal_main_window(app_handle);
                }
                "tray_memo" => {
                    reveal_main_window(app_handle);
                    let _ = app_handle.emit("showworker://open-quick-memo", ());
                }
                "tray_daily" => {
                    reveal_main_window(app_handle);
                    let _ = app_handle.emit("showworker://open-daily-modal", ());
                }
                "tray_insights" => {
                    reveal_main_window(app_handle);
                    let _ = app_handle.emit("showworker://open-insights-modal", ());
                }
                "tray_quit" => {
                    tray_for_menu.force_quitting.store(true, Ordering::SeqCst);
                    app_handle.exit(0);
                }
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    reveal_main_window(tray.app_handle());
                }
            });

        if let Some(icon) = app.default_window_icon().cloned() {
            builder = builder.icon(icon);
        }
        let _ = builder.build(app);
    }

    // 拦截主窗口关闭事件：当开启「关闭最小化到托盘」或「下班定时提醒」时隐藏到托盘
    if let Some(main_win) = app.get_webview_window("main") {
        let win_clone = main_win.clone();
        let tray_for_close = Arc::clone(&tray_state);
        main_win.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if tray_for_close.force_quitting.load(Ordering::SeqCst) {
                    return;
                }
                let keep_in_tray = tray_for_close
                    .config
                    .lock()
                    .map(|c| c.close_to_tray || c.reminder_enabled)
                    .unwrap_or(false);
                if keep_in_tray {
                    api.prevent_close();
                    let _ = win_clone.hide();
                }
            }
        });
    }

    // 启动后台轻量定时巡检线程（每 25 秒检查一次工作日下班提醒）
    let app_for_timer = app.clone();
    let tray_for_timer = Arc::clone(&tray_state);
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(25));
        if tray_for_timer.force_quitting.load(Ordering::SeqCst) {
            break;
        }

        let cfg = match tray_for_timer.config.lock() {
            Ok(c) => c.clone(),
            Err(_) => continue,
        };
        if !cfg.reminder_enabled {
            continue;
        }

        let now = Local::now();
        // 仅在周一至周五触发提醒
        if now.weekday().number_from_monday() > 5 {
            continue;
        }
        let Some(target_mins) = parse_hhmm_minutes(&cfg.reminder_time) else {
            continue;
        };
        let cur_mins = now.hour() * 60 + now.minute();
        // 落在设定时间后 90 分钟窗口内且今日尚未提醒过
        if cur_mins < target_mins || cur_mins > target_mins + 90 {
            continue;
        }

        let today_str = now.format("%Y-%m-%d").to_string();
        let already_reminded = tray_for_timer
            .last_reminded_date
            .lock()
            .map(|d| *d == today_str)
            .unwrap_or(false);
        if already_reminded {
            continue;
        }

        // 若今日日报文件已生成归档，则自动标记无需打扰
        let ws_path_opt = cfg
            .workspace_root
            .as_deref()
            .map(PathBuf::from)
            .or_else(|| {
                let st = app_for_timer.state::<AppState>();
                st.workspace_roots
                    .lock()
                    .ok()
                    .and_then(|list| list.last().cloned())
            });

        if let Some(ws) = &ws_path_opt {
            let today_report = ws.join("daily").join(format!("{today_str}-日报.md"));
            if today_report.is_file() {
                if let Ok(mut d) = tray_for_timer.last_reminded_date.lock() {
                    *d = today_str;
                }
                continue;
            }
        }

        if let Ok(mut d) = tray_for_timer.last_reminded_date.lock() {
            *d = today_str.clone();
        }

        // 后台静默预扫今日记录数，若有工作记录则唤醒主窗口弹出提醒条
        let gpt_store = app_for_timer
            .state::<AppState>()
            .daily_bridge
            .lock()
            .map(|rt| rt.gpt_store_path.clone())
            .unwrap_or_default();
        let sources = vec![
            ConversationSource::Memo,
            ConversationSource::Antigravity,
            ConversationSource::Codex,
            ConversationSource::Claude,
            ConversationSource::Git,
        ];
        if let Ok(scan_res) = daily::scan_all_sources(
            &today_str,
            &today_str,
            &sources,
            &gpt_store,
            None,
            ws_path_opt.as_deref(),
        ) {
            if !scan_res.conversations.is_empty() {
                let projects: HashSet<&str> = scan_res
                    .conversations
                    .iter()
                    .map(|c| c.project_name.as_str())
                    .collect();
                reveal_main_window(&app_for_timer);
                let _ = app_for_timer.emit(
                    "showworker://daily-reminder-triggered",
                    DailyReminderPayload {
                        date: today_str,
                        project_count: projects.len(),
                        record_count: scan_res.conversations.len(),
                    },
                );
            }
        }
    });
}
