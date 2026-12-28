use crate::daily::bridge::{self, BridgeTaskProgress, DailyBridgeInfo, PendingGeminiPrompt};
use crate::daily::generator::{
    self, DetectedGeneratorProvider, DirectGeneratePayload, DirectGenerateResult,
};
use crate::daily::im_webhook::{self, ImPublishPayload, ImPublishResult};
use crate::daily::insights::{self, ActivityInsightsSummary, ArchiveReportItem};
use crate::daily::memo::{self, QuickMemoEntry};
use crate::daily::quota::{self, AllQuotasSummary};
use crate::daily::{
    self, BuildDailyPromptPayload, ConversationSource, DailyConversation, DailyPromptResult,
    DailyScanResult,
};
use crate::tray::{self, TrayReminderConfig};
use base64::Engine;
use crate::storage::desktop::DesktopFsAdapter;
use crate::storage::{
    normalize_path_str, AssetPolicy, DocReadPayload, FileNode, OpenFileContextResult, SearchHit,
    StorageAdapter, Workspace, WriteDocPayload, WriteDocResult,
};
use crate::AppState;
use chrono::Local;
use std::fs;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use tauri::{Emitter, Manager, State};

fn make_doc_id(uri: &str) -> String {
    let mut hash: i32 = 0;
    for b in uri.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(b as i32);
    }
    let abs = hash.unsigned_abs();
    format!("doc_{}", radix_36(abs as u64))
}

fn radix_36(mut val: u64) -> String {
    if val == 0 {
        return "0".to_string();
    }
    const CHARS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while val > 0 {
        out.push(CHARS[(val % 36) as usize]);
        val /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_else(|_| "0".to_string())
}

#[tauri::command]
pub fn workspace_default(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Workspace, String> {
    let doc_dir = app
        .path()
        .document_dir()
        .unwrap_or_else(|_| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
        .join("ShowWorkerNotes");
    fs::create_dir_all(&doc_dir).map_err(|e| format!("初始化默认笔记目录失败: {e}"))?;

    let welcome = doc_dir.join("欢迎使用 ShowWorker.md");
    if !welcome.exists() {
        let _ = fs::write(
            &welcome,
            "# 欢迎使用 ShowWorker\n\n这是一个基于 Tauri 2 + Milkdown 构建的跨平台所见即所得 Markdown 编辑器。\n\n- 按下 `Ctrl+/`（macOS 为 `⌘+/`）切换源码视图\n- 支持直接粘贴截图落盘到 `./assets/`\n",
        );
    }

    let ws = DesktopFsAdapter.open_workspace(&doc_dir)?;
    if let Ok(mut roots) = state.workspace_roots.lock() {
        let root_path = PathBuf::from(&ws.root_uri);
        if !roots.contains(&root_path) {
            roots.push(root_path);
        }
    }
    let _ = crate::storage::watcher::watch_workspace(
        &state.workspace_watcher,
        app,
        &PathBuf::from(&ws.root_uri),
    );
    Ok(ws)
}

#[tauri::command]
pub fn workspace_open(
    app: tauri::AppHandle,
    path: String,
    state: State<'_, AppState>,
) -> Result<Workspace, String> {
    let ws = DesktopFsAdapter.open_workspace(&PathBuf::from(&path))?;
    if let Ok(mut roots) = state.workspace_roots.lock() {
        let root_path = PathBuf::from(&ws.root_uri);
        if !roots.contains(&root_path) {
            roots.push(root_path);
        }
    }
    let _ = crate::storage::watcher::watch_workspace(
        &state.workspace_watcher,
        app,
        &PathBuf::from(&ws.root_uri),
    );
    Ok(ws)
}

#[tauri::command]
pub fn workspace_watch(
    app: tauri::AppHandle,
    root_uri: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::storage::watcher::watch_workspace(
        &state.workspace_watcher,
        app,
        &PathBuf::from(&root_uri),
    )
}

#[tauri::command]
pub fn take_pending_open_file(state: State<'_, AppState>) -> Option<String> {
    let mut pending = state.pending_open_file.lock().ok()?;
    pending.take().map(|p| normalize_path_str(&p))
}

#[tauri::command]
pub fn open_file_context(
    app: tauri::AppHandle,
    file_path: String,
    state: State<'_, AppState>,
) -> Result<OpenFileContextResult, String> {
    let raw = PathBuf::from(&file_path);
    let canonical_file = fs::canonicalize(&raw).unwrap_or(raw);
    if !canonical_file.is_file() {
        return Err(format!("文件不存在: {}", canonical_file.display()));
    }
    let parent = canonical_file
        .parent()
        .ok_or_else(|| "无法获取文件所在目录".to_string())?;
    let ws = DesktopFsAdapter.open_workspace(parent)?;
    if let Ok(mut roots) = state.workspace_roots.lock() {
        let root_path = PathBuf::from(&ws.root_uri);
        if !roots.contains(&root_path) {
            roots.push(root_path);
        }
    }
    let _ = crate::storage::watcher::watch_workspace(
        &state.workspace_watcher,
        app,
        &PathBuf::from(&ws.root_uri),
    );
    Ok(OpenFileContextResult {
        workspace: ws,
        file_uri: normalize_path_str(&canonical_file),
    })
}

#[tauri::command]
pub async fn fs_list_tree(root_uri: String) -> Result<Vec<FileNode>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        DesktopFsAdapter.list_tree(&PathBuf::from(root_uri))
    })
    .await
    .map_err(|e| format!("读取目录树失败: {e}"))?
}

#[tauri::command]
pub fn doc_read(uri: String, state: State<'_, AppState>) -> Result<DocReadPayload, String> {
    let raw_path = PathBuf::from(&uri);
    let path = fs::canonicalize(&raw_path).unwrap_or(raw_path);
    let payload = DesktopFsAdapter.read_doc(&path)?;
    if let Ok(mut map) = state.doc_paths.lock() {
        map.insert(make_doc_id(&payload.uri), path);
    }
    Ok(payload)
}

#[tauri::command]
pub fn doc_write_atomic(
    payload: WriteDocPayload,
    state: State<'_, AppState>,
) -> Result<WriteDocResult, String> {
    let target = PathBuf::from(&payload.uri);
    crate::storage::watcher::record_self_write(&state.workspace_watcher, &target);
    let res = DesktopFsAdapter.write_doc_atomic(&payload);
    if res.is_ok() {
        crate::storage::watcher::record_self_write(&state.workspace_watcher, &target);
    }
    res
}

#[tauri::command]
pub fn doc_create(
    parent_dir_uri: String,
    file_name: String,
    initial_content: String,
    state: State<'_, AppState>,
) -> Result<FileNode, String> {
    let expected_name = if file_name.ends_with(".md") {
        file_name.clone()
    } else {
        format!("{file_name}.md")
    };
    let expected_path = PathBuf::from(&parent_dir_uri).join(&expected_name);
    crate::storage::watcher::record_self_write(&state.workspace_watcher, &expected_path);
    let node =
        DesktopFsAdapter.create_doc(&PathBuf::from(parent_dir_uri), &file_name, &initial_content)?;
    let p = PathBuf::from(&node.uri);
    crate::storage::watcher::record_self_write(&state.workspace_watcher, &p);
    if let Ok(mut map) = state.doc_paths.lock() {
        map.insert(make_doc_id(&node.uri), fs::canonicalize(&p).unwrap_or(p));
    }
    Ok(node)
}

#[tauri::command]
pub fn fs_delete(uri: String, state: State<'_, AppState>) -> Result<(), String> {
    let p = PathBuf::from(&uri);
    crate::storage::watcher::record_self_write(&state.workspace_watcher, &p);
    DesktopFsAdapter.delete_node(&p)
}

#[tauri::command]
pub fn fs_rename(
    uri: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<FileNode, String> {
    let old_path = PathBuf::from(&uri);
    crate::storage::watcher::record_self_write(&state.workspace_watcher, &old_path);
    let node = DesktopFsAdapter.rename_node(&old_path, &new_name)?;
    let p = PathBuf::from(&node.uri);
    crate::storage::watcher::record_self_write(&state.workspace_watcher, &p);
    if node.kind == "file" {
        if let Ok(mut map) = state.doc_paths.lock() {
            map.insert(make_doc_id(&node.uri), fs::canonicalize(&p).unwrap_or(p));
        }
    }
    Ok(node)
}

#[tauri::command]
pub fn asset_save_image(
    doc_uri: String,
    file_name: String,
    base64_data: String,
    policy: AssetPolicy,
) -> Result<String, String> {
    DesktopFsAdapter.save_image(&PathBuf::from(doc_uri), &file_name, &base64_data, &policy)
}

#[tauri::command]
pub async fn search_workspace(root_uri: String, query: String) -> Result<Vec<SearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        DesktopFsAdapter.search_workspace(&PathBuf::from(root_uri), &query)
    })
    .await
    .map_err(|e| format!("全文搜索执行失败: {e}"))?
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubReleaseInfo {
    pub version: String,
    pub tag_name: String,
    pub date: Option<String>,
    pub body: Option<String>,
    pub release_url: String,
    pub download_url: String,
}

#[derive(Debug, serde::Deserialize)]
struct GithubAssetPayload {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, serde::Deserialize)]
struct GithubReleasePayload {
    tag_name: String,
    published_at: Option<String>,
    body: Option<String>,
    html_url: String,
    #[serde(default)]
    assets: Vec<GithubAssetPayload>,
}

fn pick_release_download_url(assets: &[(String, String)], release_url: &str, os: &str) -> String {
    let find_suffix = |suffix: &str| {
        assets
            .iter()
            .find(|(name, _)| name.to_ascii_lowercase().ends_with(suffix))
            .map(|(_, url)| url.clone())
    };

    match os {
        "windows" => find_suffix("-setup.exe")
            .or_else(|| find_suffix(".exe"))
            .or_else(|| find_suffix(".msi"))
            .unwrap_or_else(|| release_url.to_string()),
        "macos" => find_suffix(".dmg")
            .or_else(|| find_suffix(".app.tar.gz"))
            .unwrap_or_else(|| release_url.to_string()),
        _ => release_url.to_string(),
    }
}

fn validate_external_url(url: &str) -> Result<(), String> {
    if url.is_empty() || (!url.starts_with("https://") && !url.starts_with("http://")) {
        return Err("仅允许打开 http:// 或 https:// 协议的链接".to_string());
    }
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("链接中包含非法空白或控制字符".to_string());
    }
    Ok(())
}

const OFFICIAL_RELEASE_DOWNLOAD_PREFIX: &str =
    "https://github.com/xingpengcheng417/show-worker/releases/download/";

fn validate_release_download_url(url: &str) -> Result<String, String> {
    validate_external_url(url)?;
    if !url.starts_with(OFFICIAL_RELEASE_DOWNLOAD_PREFIX) {
        return Err("仅允许从 ShowWorker 官方 GitHub Releases 下载安装包".to_string());
    }
    let clean_url = url.split('?').next().unwrap_or(url);
    let raw_name = clean_url
        .rsplit('/')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "无法从下载地址解析安装包文件名".to_string())?;
    if raw_name.contains("..") || raw_name.contains('/') || raw_name.contains('\\') {
        return Err("安装包文件名包含非法路径字符".to_string());
    }
    let lower = raw_name.to_ascii_lowercase();
    if !(lower.ends_with(".exe")
        || lower.ends_with(".msi")
        || lower.ends_with(".dmg")
        || lower.ends_with(".tar.gz"))
    {
        return Err(format!("不支持自动安装的资产类型: {raw_name}"));
    }
    Ok(raw_name.to_string())
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateDownloadProgressEvent {
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    percent: u8,
    phase: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectInstallResult {
    pub action: String,
    pub file_path: String,
}

#[tauri::command]
pub async fn download_and_install_release(
    app: tauri::AppHandle,
    download_url: String,
    version: String,
) -> Result<DirectInstallResult, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, download_url, version);
        return Err("移动端暂不支持应用内自动安装".to_string());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let file_name = validate_release_download_url(&download_url)?;
        let updates_dir = std::env::temp_dir().join("showworker-updates");
        fs::create_dir_all(&updates_dir)
            .map_err(|e| format!("创建临时更新目录失败: {e}"))?;

        let safe_ver: String = version
            .trim()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
            .collect();
        let target_name = if !safe_ver.is_empty() && !file_name.contains(&safe_ver) {
            format!("v{safe_ver}_{file_name}")
        } else {
            file_name
        };
        let final_path = updates_dir.join(&target_name);
        let part_path = updates_dir.join(format!("{target_name}.part"));

        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .timeout(std::time::Duration::from_secs(300))
            .user_agent("ShowWorker-Updater")
            .build()
            .map_err(|e| format!("初始化下载客户端失败: {e}"))?;

        let mut resp = client
            .get(&download_url)
            .send()
            .await
            .map_err(|e| format!("下载安装包失败（请检查网络或代理）: {e}"))?;

        if !resp.status().is_success() {
            return Err(format!("下载安装包返回异常状态码: {}", resp.status()));
        }

        let total_bytes = resp.content_length();
        let _ = app.emit(
            "showworker://update-download-progress",
            UpdateDownloadProgressEvent {
                downloaded_bytes: 0,
                total_bytes,
                percent: 0,
                phase: "downloading".to_string(),
            },
        );

        let file = fs::File::create(&part_path)
            .map_err(|e| format!("创建临时安装包文件失败: {e}"))?;
        let mut writer = BufWriter::new(file);
        let mut downloaded_bytes: u64 = 0;
        let mut last_emit = std::time::Instant::now();

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("读取安装包数据流中断: {e}"))?
        {
            writer
                .write_all(&chunk)
                .map_err(|e| format!("写入临时安装包失败: {e}"))?;
            downloaded_bytes = downloaded_bytes.saturating_add(chunk.len() as u64);

            if last_emit.elapsed() >= std::time::Duration::from_millis(80) {
                let percent = total_bytes
                    .filter(|&t| t > 0)
                    .map(|t| ((downloaded_bytes.saturating_mul(100)) / t).min(99) as u8)
                    .unwrap_or(0);
                let _ = app.emit(
                    "showworker://update-download-progress",
                    UpdateDownloadProgressEvent {
                        downloaded_bytes,
                        total_bytes,
                        percent,
                        phase: "downloading".to_string(),
                    },
                );
                last_emit = std::time::Instant::now();
            }
        }

        writer
            .flush()
            .map_err(|e| format!("刷新安装包磁盘缓存失败: {e}"))?;
        drop(writer);

        if downloaded_bytes < 100 * 1024 {
            let _ = fs::remove_file(&part_path);
            return Err("下载到的安装包体积异常过小，可能被网络代理拦截".to_string());
        }

        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
        }
        fs::rename(&part_path, &final_path)
            .map_err(|e| format!("保存安装包文件失败: {e}"))?;

        let _ = app.emit(
            "showworker://update-download-progress",
            UpdateDownloadProgressEvent {
                downloaded_bytes,
                total_bytes: total_bytes.or(Some(downloaded_bytes)),
                percent: 100,
                phase: "installing".to_string(),
            },
        );

        let display_path = normalize_path_str(&final_path);

        #[cfg(target_os = "windows")]
        {
            let lower = display_path.to_ascii_lowercase();
            if lower.ends_with(".exe") {
                std::process::Command::new(&final_path)
                    .args(["/P", "/UPDATE", "/R"])
                    .spawn()
                    .map_err(|e| format!("拉起自动安装程序失败: {e}"))?;
            } else if lower.ends_with(".msi") {
                std::process::Command::new("msiexec")
                    .args(["/i", &display_path, "/passive"])
                    .spawn()
                    .map_err(|e| format!("拉起 MSI 安装程序失败: {e}"))?;
            } else {
                return Err(format!("Windows 不支持自动执行该格式: {display_path}"));
            }

            let app_for_exit = app.clone();
            let tray_for_exit = app.state::<AppState>().tray_state.clone();
            tray_for_exit
                .force_quitting
                .store(true, std::sync::atomic::Ordering::SeqCst);
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(450));
                app_for_exit.exit(0);
            });

            return Ok(DirectInstallResult {
                action: "relaunching".to_string(),
                file_path: display_path,
            });
        }

        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(&final_path)
                .spawn()
                .map_err(|e| format!("无法打开已下载的 macOS 安装包: {e}"))?;
            return Ok(DirectInstallResult {
                action: "opened_installer".to_string(),
                file_path: display_path,
            });
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            std::process::Command::new("xdg-open")
                .arg(&final_path)
                .spawn()
                .map_err(|e| format!("无法打开已下载的安装包: {e}"))?;
            return Ok(DirectInstallResult {
                action: "opened_installer".to_string(),
                file_path: display_path,
            });
        }
    }
}

#[tauri::command]
pub async fn check_github_latest_release() -> Result<Option<GithubReleaseInfo>, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .user_agent("ShowWorker-Updater")
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

        let resp = client
            .get("https://api.github.com/repos/xingpengcheng417/show-worker/releases/latest")
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
            .map_err(|e| format!("请求 GitHub Releases 失败: {e}"))?;

        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }

        if !resp.status().is_success() {
            return Err(format!("GitHub API 返回状态码: {}", resp.status()));
        }

        let payload: GithubReleasePayload = resp
            .json()
            .await
            .map_err(|e| format!("解析 GitHub Release JSON 失败: {e}"))?;

        let version = payload
            .tag_name
            .trim_start_matches(['v', 'V'])
            .to_string();

        let assets: Vec<(String, String)> = payload
            .assets
            .into_iter()
            .map(|a| (a.name, a.browser_download_url))
            .collect();

        let download_url =
            pick_release_download_url(&assets, &payload.html_url, std::env::consts::OS);

        Ok(Some(GithubReleaseInfo {
            version,
            tag_name: payload.tag_name,
            date: payload.published_at,
            body: payload.body,
            release_url: payload.html_url,
            download_url,
        }))
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    validate_external_url(&url)?;

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &url])
            .spawn()
            .map_err(|e| format!("无法在浏览器打开链接: {e}"))?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("无法在浏览器打开链接: {e}"))?;
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("无法在浏览器打开链接: {e}"))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", unix)))]
    {
        Err("当前平台暂不支持打开外部链接".to_string())
    }
}

#[tauri::command]
pub fn doc_export_html(
    app: tauri::AppHandle,
    title: String,
    html_body: String,
    theme_css: String,
) -> Result<String, String> {
    let export_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .map_err(|e| format!("无法获取导出目录: {e}"))?;
    fs::create_dir_all(&export_dir).map_err(|e| format!("创建导出目录失败: {e}"))?;

    let stem = title.trim_end_matches(".md");
    let out_file = export_dir.join(format!("{stem}.html"));
    let html = format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"UTF-8\"/><title>{stem}</title><style>body{{max-width:820px;margin:40px auto;padding:0 24px;font-family:-apple-system,\"PingFang SC\",\"Segoe UI\",sans-serif;line-height:1.75;color:#1f2329;}}{theme_css}</style></head><body>{html_body}</body></html>"
    );
    fs::write(&out_file, html.as_bytes()).map_err(|e| format!("写入 HTML 失败: {e}"))?;
    Ok(out_file.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn doc_export_png(
    app: tauri::AppHandle,
    title: String,
    base64_png: String,
) -> Result<String, String> {
    let export_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .map_err(|e| format!("无法获取导出目录: {e}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        fs::create_dir_all(&export_dir).map_err(|e| format!("创建导出目录失败: {e}"))?;

        let raw_b64 = base64_png
            .trim()
            .strip_prefix("data:image/png;base64,")
            .unwrap_or_else(|| base64_png.trim());
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(raw_b64)
            .map_err(|e| format!("解析长图 PNG 数据失败: {e}"))?;
        if bytes.is_empty() {
            return Err("导出的长图数据为空".to_string());
        }

        let raw_stem = title.trim().trim_end_matches(".md").trim_end_matches(".markdown");
        let safe_stem: String = raw_stem
            .chars()
            .map(|c| {
                if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                    '-'
                } else {
                    c
                }
            })
            .collect();
        let stem = if safe_stem.trim().is_empty() {
            "ShowWorker-分享长图"
        } else {
            safe_stem.trim()
        };
        let out_file = export_dir.join(format!("{stem}-长图.png"));
        fs::write(&out_file, &bytes).map_err(|e| format!("写入长图 PNG 失败: {e}"))?;
        Ok(normalize_path_str(&out_file))
    })
    .await
    .map_err(|e| format!("导出长图任务失败: {e}"))?
}

#[tauri::command]
pub async fn daily_default_git_roots() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        daily::git_commits::default_git_scan_roots()
            .into_iter()
            .map(|p| normalize_path_str(&p))
            .collect()
    })
    .await
    .map_err(|e| format!("探测默认 Git 目录失败: {e}"))
}

#[tauri::command]
pub async fn daily_scan_conversations(
    start_date: String,
    end_date: String,
    sources: Vec<ConversationSource>,
    git_roots: Option<Vec<String>>,
    workspace_root: Option<String>,
    state: State<'_, AppState>,
) -> Result<DailyScanResult, String> {
    let store_path = state
        .daily_bridge
        .lock()
        .map(|rt| rt.gpt_store_path.clone())
        .map_err(|_| "无法访问日报服务状态".to_string())?;
    let ws_buf = workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    tauri::async_runtime::spawn_blocking(move || {
        daily::scan_all_sources(
            &start_date,
            &end_date,
            &sources,
            &store_path,
            git_roots.as_deref(),
            ws_buf.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("后台扫描工作记录失败: {e}"))?
}

#[tauri::command]
pub async fn daily_build_prompt(
    payload: BuildDailyPromptPayload,
) -> Result<DailyPromptResult, String> {
    tauri::async_runtime::spawn_blocking(move || daily::sanitizer::build_daily_prompt(&payload))
        .await
        .map_err(|e| format!("后台拼装脱敏 Prompt 失败: {e}"))
}

#[tauri::command]
pub async fn daily_import_gpt_json(
    file_path: String,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    let store_path = state
        .daily_bridge
        .lock()
        .map(|rt| rt.gpt_store_path.clone())
        .map_err(|_| "无法访问日报服务状态".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        daily::gpt::import_chatgpt_export_file(&store_path, &PathBuf::from(file_path))
    })
    .await
    .map_err(|e| format!("导入对话文件失败: {e}"))?
}

#[tauri::command]
pub fn daily_add_manual_gpt(
    title: String,
    project_name: String,
    date: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<DailyConversation, String> {
    let store_path = state
        .daily_bridge
        .lock()
        .map(|rt| rt.gpt_store_path.clone())
        .map_err(|_| "无法访问日报服务状态".to_string())?;
    daily::gpt::add_manual_note(&store_path, &title, &project_name, &date, &content)
}

#[tauri::command]
pub fn daily_delete_gpt_session(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let store_path = state
        .daily_bridge
        .lock()
        .map(|rt| rt.gpt_store_path.clone())
        .map_err(|_| "无法访问日报服务状态".to_string())?;
    daily::gpt::delete_conversation(&store_path, &session_id)
}

#[tauri::command]
pub fn daily_get_bridge_info(state: State<'_, AppState>) -> Result<DailyBridgeInfo, String> {
    let mut rt = state
        .daily_bridge
        .lock()
        .map_err(|_| "无法访问桥接服务状态".to_string())?;
    if rt.bundled_extension_version.is_none() {
        rt.bundled_extension_version =
            bridge::read_bundled_extension_version(rt.extension_dir.as_deref());
    }
    let extension_online = rt.has_live_extension();
    let extension_outdated = match (
        rt.connected_extension_version.as_deref(),
        rt.bundled_extension_version.as_deref(),
    ) {
        (Some(conn), Some(bundled)) => bridge::compare_semver_older(conn, bundled),
        _ => false,
    };
    Ok(DailyBridgeInfo {
        running: rt.running,
        port: rt.port,
        token: rt.token.clone(),
        extension_dir: rt
            .extension_dir
            .as_ref()
            .map(|p| normalize_path_str(p)),
        has_pending_prompt: rt.pending_prompt.is_some(),
        last_gpt_sync_at: rt.last_gpt_sync_at.clone(),
        latest_report: rt.latest_report.clone(),
        extension_online,
        connected_extension_version: rt.connected_extension_version.clone(),
        bundled_extension_version: rt.bundled_extension_version.clone(),
        extension_outdated,
        gemini_tab_count: rt.gemini_tab_count,
        chatgpt_tab_count: rt.chatgpt_tab_count,
        last_progress: rt.last_progress.clone(),
        last_diagnostic_summary: rt.last_diagnostic_summary.clone(),
        last_diagnostic_at: rt.last_diagnostic_at.clone(),
    })
}

#[tauri::command]
pub fn daily_queue_gemini_prompt(
    app: tauri::AppHandle,
    date_label: String,
    prompt: String,
    auto_submit: bool,
    auto_return: Option<bool>,
    open_browser: bool,
    target: Option<String>,
    task_kind: Option<String>,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<PendingGeminiPrompt, String> {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        return Err("待发送的 Prompt 不能为空".to_string());
    }
    let resolved_target = match target.as_deref().map(str::trim) {
        Some("chatgpt") | Some("gpt") => "chatgpt".to_string(),
        _ => "gemini".to_string(),
    };
    let resolved_kind = task_kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("daily_report")
        .to_string();
    let (has_existing_tab, has_live_ext) = state
        .daily_bridge
        .lock()
        .map(|rt| (rt.has_live_tab(&resolved_target), rt.has_live_extension()))
        .unwrap_or((false, false));
    // 只要检测到已有目标标签页或浏览器扩展在线，就交由扩展复用已有标签页（或仅在 0 标签页时由扩展打开唯一标签页），避免系统强制新开重复标签页
    let extension_delegated = has_existing_tab || has_live_ext;
    let now_str = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let item = PendingGeminiPrompt {
        prompt_id: format!("prompt-{}", Local::now().timestamp_millis()),
        target: resolved_target.clone(),
        date_label,
        prompt: trimmed.to_string(),
        auto_submit,
        auto_return: auto_return.unwrap_or(auto_submit),
        reused_existing_tab: extension_delegated,
        task_kind: Some(resolved_kind.clone()),
        request_id: request_id.clone(),
        created_at: now_str.clone(),
    };
    let queued_progress = BridgeTaskProgress {
        target: resolved_target.clone(),
        prompt_id: Some(item.prompt_id.clone()),
        stage: "queued".to_string(),
        message: "已派发至浏览器伴侣扩展，等待网页端响应...".to_string(),
        output_chars: None,
        matched_tier: None,
        extension_version: None,
        diagnostic_summary: None,
        updated_at: now_str,
    };
    if let Ok(mut rt) = state.daily_bridge.lock() {
        rt.active_task_kind = Some(resolved_kind);
        rt.active_request_id = request_id;
        rt.pending_prompt = Some(item.clone());
        rt.last_progress = Some(queued_progress.clone());
    }
    let _ = app.emit("showworker://bridge-progress", &queued_progress);
    if open_browser && !extension_delegated {
        let url = if resolved_target == "chatgpt" {
            "https://chatgpt.com/"
        } else {
            "https://gemini.google.com/app"
        };
        let _ = open_external_url(url.to_string());
    }
    Ok(item)
}

#[tauri::command]
pub async fn daily_get_quotas() -> Result<AllQuotasSummary, String> {
    tauri::async_runtime::spawn_blocking(quota::collect_all_quotas)
        .await
        .map_err(|e| format!("统计额度信息失败: {e}"))
}

#[tauri::command]
pub async fn daily_detect_providers() -> Result<Vec<DetectedGeneratorProvider>, String> {
    tauri::async_runtime::spawn_blocking(generator::detect_all_providers)
        .await
        .map_err(|e| format!("探测本地生成引擎失败: {e}"))
}

#[tauri::command]
pub async fn daily_generate_report(
    payload: DirectGeneratePayload,
) -> Result<DirectGenerateResult, String> {
    generator::generate_daily_report(payload).await
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedDailyReportItem {
    pub file_name: String,
    pub file_path: String,
    pub date_label: String,
    pub char_count: usize,
    pub markdown: String,
}

#[tauri::command]
pub async fn daily_load_saved_reports(
    workspace_root: String,
    start_date: String,
    end_date: String,
) -> Result<Vec<SavedDailyReportItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (start, end) = daily::parse_date_range(&start_date, &end_date)?;
        let daily_dir = PathBuf::from(&workspace_root).join("daily");
        if !daily_dir.is_dir() {
            return Ok(Vec::new());
        }

        let entries = fs::read_dir(&daily_dir).map_err(|e| format!("读取 daily 目录失败: {e}"))?;
        let mut items: Vec<SavedDailyReportItem> = Vec::new();

        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let Some(fname) = p.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !fname.ends_with(".md") || fname.contains("周报") {
                continue;
            }
            // 匹配形如 2026-12-04-日报.md 的前 10 位 ASCII 日期前缀（先校验 UTF-8 字符边界，避免中文开头文件名触发切片 panic）
            if fname.len() < 10 || !fname.is_char_boundary(10) {
                continue;
            }
            let date_prefix = &fname[..10];
            let Ok(file_date) = chrono::NaiveDate::parse_from_str(date_prefix, "%Y-%m-%d") else {
                continue;
            };
            if file_date < start || file_date > end {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&p) else {
                continue;
            };
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                continue;
            }
            items.push(SavedDailyReportItem {
                file_name: fname.to_string(),
                file_path: normalize_path_str(&p),
                date_label: date_prefix.to_string(),
                char_count: trimmed.chars().count(),
                markdown: trimmed,
            });
        }

        items.sort_by(|a, b| a.date_label.cmp(&b.date_label));
        Ok(items)
    })
    .await
    .map_err(|e| format!("读取历史日报失败: {e}"))?
}

#[tauri::command]
pub async fn daily_publish_to_im(payload: ImPublishPayload) -> Result<ImPublishResult, String> {
    im_webhook::publish_report_to_im(payload).await
}

#[tauri::command]
pub async fn daily_save_report(
    workspace_root: String,
    date_label: String,
    markdown_content: String,
    report_kind: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let watcher = std::sync::Arc::clone(&state.workspace_watcher);
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = markdown_content.trim();
        if trimmed.is_empty() {
            return Err("报告内容不能为空".to_string());
        }
        let root = PathBuf::from(&workspace_root);
        if !root.is_dir() {
            return Err(format!("工作区目录不存在: {workspace_root}"));
        }

        let kind_lower = report_kind
            .as_deref()
            .map(|k| k.trim().to_ascii_lowercase())
            .unwrap_or_else(|| "daily".to_string());
        let (sub_folder, suffix) = match kind_lower.as_str() {
            "weekly" => ("weekly", "周报"),
            "monthly" => ("monthly", "月报"),
            "review" | "quarterly" => ("reviews", "述职总结"),
            _ => ("daily", "日报"),
        };

        let target_dir = root.join(sub_folder);
        fs::create_dir_all(&target_dir)
            .map_err(|e| format!("创建 {sub_folder} 目录失败: {e}"))?;

        let safe_label: String = date_label
            .trim()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        let base_name = if safe_label.is_empty() {
            daily::today_local_str()
        } else {
            safe_label
        };
        let out_file = target_dir.join(format!("{base_name}-{suffix}.md"));
        crate::storage::watcher::record_self_write(&watcher, &out_file);
        fs::write(&out_file, format!("{trimmed}\n").as_bytes())
            .map_err(|e| format!("保存{suffix}文件失败: {e}"))?;
        crate::storage::watcher::record_self_write(&watcher, &out_file);
        Ok(normalize_path_str(&out_file))
    })
    .await
    .map_err(|e| format!("保存报告任务失败: {e}"))?
}

#[tauri::command]
pub async fn daily_list_memos(
    workspace_root: String,
    date: String,
) -> Result<Vec<QuickMemoEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        memo::list_memos(&PathBuf::from(workspace_root), &date)
    })
    .await
    .map_err(|e| format!("读取速记列表失败: {e}"))?
}

#[tauri::command]
pub async fn daily_add_memo(
    workspace_root: String,
    date: String,
    project_name: String,
    content: String,
) -> Result<Vec<QuickMemoEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        memo::add_memo(&PathBuf::from(workspace_root), &date, &project_name, &content)
    })
    .await
    .map_err(|e| format!("保存速记失败: {e}"))?
}

#[tauri::command]
pub async fn daily_delete_memo(
    workspace_root: String,
    date: String,
    entry_id: String,
) -> Result<Vec<QuickMemoEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        memo::delete_memo(&PathBuf::from(workspace_root), &date, &entry_id)
    })
    .await
    .map_err(|e| format!("删除速记失败: {e}"))?
}

#[tauri::command]
pub async fn daily_load_period_archives(
    workspace_root: String,
    start_date: String,
    end_date: String,
) -> Result<Vec<ArchiveReportItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        insights::load_period_archives(&PathBuf::from(workspace_root), &start_date, &end_date)
    })
    .await
    .map_err(|e| format!("读取周期归档报告失败: {e}"))?
}

#[tauri::command]
pub async fn daily_get_activity_insights(
    workspace_root: String,
    calendar_days_back: Option<i64>,
    effort_start_date: String,
    effort_end_date: String,
    excluded_projects: Vec<String>,
    git_roots: Option<Vec<String>>,
) -> Result<ActivityInsightsSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        insights::collect_activity_insights(
            &PathBuf::from(workspace_root),
            calendar_days_back.unwrap_or(84),
            &effort_start_date,
            &effort_end_date,
            &excluded_projects,
            git_roots.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("聚合研发复盘看板失败: {e}"))?
}

#[tauri::command]
pub fn tray_get_config(state: State<'_, AppState>) -> Result<TrayReminderConfig, String> {
    state
        .tray_state
        .config
        .lock()
        .map(|c| c.clone())
        .map_err(|_| "读取托盘配置失败".to_string())
}

#[tauri::command]
pub fn tray_save_config(
    config: TrayReminderConfig,
    state: State<'_, AppState>,
) -> Result<TrayReminderConfig, String> {
    let cfg_path = state
        .tray_state
        .config_path
        .lock()
        .map(|p| p.clone())
        .map_err(|_| "获取托盘配置路径失败".to_string())?;
    if !cfg_path.as_os_str().is_empty() {
        tray::save_tray_config_to_disk(&cfg_path, &config)?;
    }
    if let Ok(mut guard) = state.tray_state.config.lock() {
        *guard = config.clone();
    }
    Ok(config)
}

#[tauri::command]
pub fn app_quit_now(app: tauri::AppHandle, state: State<'_, AppState>) {
    state
        .tray_state
        .force_quitting
        .store(true, std::sync::atomic::Ordering::SeqCst);
    app.exit(0);
}

#[tauri::command]
pub fn daily_open_extension_folder(state: State<'_, AppState>) -> Result<String, String> {
    let ext_dir = state
        .daily_bridge
        .lock()
        .map_err(|_| "无法访问桥接状态".to_string())?
        .extension_dir
        .clone()
        .ok_or_else(|| "未找到 browser-extension 目录，请确认项目或安装包资源完整".to_string())?;

    let display_path = normalize_path_str(&ext_dir);

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&display_path)
            .spawn()
            .map_err(|e| format!("无法打开资源管理器: {e}"))?;
        Ok(display_path)
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&display_path)
            .spawn()
            .map_err(|e| format!("无法打开 Finder: {e}"))?;
        Ok(display_path)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&display_path)
            .spawn()
            .map_err(|e| format!("无法打开文件管理器: {e}"))?;
        Ok(display_path)
    }

    #[cfg(not(any(target_os = "windows", unix)))]
    {
        Err("当前平台暂不支持打开目录".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::{pick_release_download_url, validate_external_url, validate_release_download_url};
    use crate::storage::normalize_path_str;
    use std::path::Path;

    #[test]
    fn strip_windows_verbatim_prefix() {
        assert_eq!(
            normalize_path_str(Path::new(r"\\?\C:\Users\demo\README.md")),
            r"C:\Users\demo\README.md"
        );
        assert_eq!(
            normalize_path_str(Path::new(r"\\?\UNC\server\share\note.md")),
            r"\\server\share\note.md"
        );
        assert_eq!(
            normalize_path_str(Path::new(r"C:\Users\demo\note.md")),
            r"C:\Users\demo\note.md"
        );
    }

    #[test]
    fn select_platform_installer_asset() {
        let release_url = "https://github.com/xingpengcheng417/show-worker/releases/tag/v0.1.1";
        let assets = vec![
            (
                "ShowWorker_0.1.1_x64_en-US.msi".to_string(),
                "https://example.com/ShowWorker_0.1.1_x64_en-US.msi".to_string(),
            ),
            (
                "ShowWorker_0.1.1_x64-setup.exe".to_string(),
                "https://example.com/ShowWorker_0.1.1_x64-setup.exe".to_string(),
            ),
            (
                "ShowWorker_0.1.1_universal.dmg".to_string(),
                "https://example.com/ShowWorker_0.1.1_universal.dmg".to_string(),
            ),
        ];

        assert_eq!(
            pick_release_download_url(&assets, release_url, "windows"),
            "https://example.com/ShowWorker_0.1.1_x64-setup.exe"
        );
        assert_eq!(
            pick_release_download_url(&assets, release_url, "macos"),
            "https://example.com/ShowWorker_0.1.1_universal.dmg"
        );
        assert_eq!(
            pick_release_download_url(&[], release_url, "windows"),
            release_url
        );
    }

    #[test]
    fn reject_unsafe_external_urls() {
        assert!(validate_external_url("https://github.com/xingpengcheng417/show-worker").is_ok());
        assert!(validate_external_url("http://example.com/setup.exe").is_ok());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("https://example.com/a b").is_err());
        assert!(validate_external_url("").is_err());
    }

    #[test]
    fn validate_release_download_url_only_allows_official_assets() {
        assert_eq!(
            validate_release_download_url(
                "https://github.com/xingpengcheng417/show-worker/releases/download/v0.1.4/ShowWorker_0.1.4_x64-setup.exe"
            )
            .as_deref(),
            Ok("ShowWorker_0.1.4_x64-setup.exe")
        );
        assert_eq!(
            validate_release_download_url(
                "https://github.com/xingpengcheng417/show-worker/releases/download/v0.1.4/ShowWorker_0.1.4_universal.dmg"
            )
            .as_deref(),
            Ok("ShowWorker_0.1.4_universal.dmg")
        );
        assert!(validate_release_download_url(
            "https://github.com/xingpengcheng417/show-worker/releases/tag/v0.1.4"
        )
        .is_err());
        assert!(validate_release_download_url(
            "https://evil.example.com/ShowWorker_0.1.4_x64-setup.exe"
        )
        .is_err());
    }
}
