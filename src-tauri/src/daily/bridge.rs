use super::gpt::{self, BridgeGptConversationInput};
use chrono::Local;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingGeminiPrompt {
    pub prompt_id: String,
    pub target: String,
    pub date_label: String,
    pub prompt: String,
    pub auto_submit: bool,
    #[serde(default)]
    pub auto_return: bool,
    #[serde(default)]
    pub reused_existing_tab: bool,
    #[serde(default)]
    pub task_kind: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineAiBridgeResult {
    pub id: String,
    pub request_id: Option<String>,
    pub markdown: String,
    pub source_url: Option<String>,
    pub received_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingDailyReport {
    pub id: String,
    pub date_label: String,
    pub markdown: String,
    pub source_url: Option<String>,
    #[serde(default)]
    pub auto_save: bool,
    pub received_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskProgress {
    pub target: String,
    #[serde(default)]
    pub prompt_id: Option<String>,
    pub stage: String,
    pub message: String,
    #[serde(default)]
    pub output_chars: Option<usize>,
    #[serde(default)]
    pub matched_tier: Option<String>,
    #[serde(default)]
    pub extension_version: Option<String>,
    #[serde(default)]
    pub diagnostic_summary: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyBridgeInfo {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub extension_dir: Option<String>,
    pub has_pending_prompt: bool,
    pub last_gpt_sync_at: Option<String>,
    pub latest_report: Option<IncomingDailyReport>,
    pub extension_online: bool,
    pub connected_extension_version: Option<String>,
    pub bundled_extension_version: Option<String>,
    pub extension_outdated: bool,
    pub gemini_tab_count: u32,
    pub chatgpt_tab_count: u32,
    pub last_progress: Option<BridgeTaskProgress>,
    pub last_diagnostic_summary: Option<String>,
    pub last_diagnostic_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GptSyncedEvent {
    synced_count: usize,
    synced_at: String,
}

#[derive(Debug, Default)]
pub struct DailyBridgeRuntime {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub gpt_store_path: PathBuf,
    pub extension_dir: Option<PathBuf>,
    pub bundled_extension_version: Option<String>,
    pub connected_extension_version: Option<String>,
    pub gemini_tab_count: u32,
    pub chatgpt_tab_count: u32,
    pub last_progress: Option<BridgeTaskProgress>,
    pub last_diagnostic_summary: Option<String>,
    pub last_diagnostic_at: Option<String>,
    pub pending_prompt: Option<PendingGeminiPrompt>,
    pub last_gpt_sync_at: Option<String>,
    pub latest_report: Option<IncomingDailyReport>,
    pub last_extension_seen_ms: i64,
    pub last_gemini_tab_seen_ms: i64,
    pub last_chatgpt_tab_seen_ms: i64,
    pub active_task_kind: Option<String>,
    pub active_request_id: Option<String>,
}

impl DailyBridgeRuntime {
    pub fn has_live_extension(&self) -> bool {
        let now_ms = Local::now().timestamp_millis();
        self.last_extension_seen_ms > 0
            && now_ms.saturating_sub(self.last_extension_seen_ms) <= 18_000
    }

    pub fn has_live_tab(&self, target: &str) -> bool {
        let now_ms = Local::now().timestamp_millis();
        let last_seen = if target == "chatgpt" {
            self.last_chatgpt_tab_seen_ms
        } else {
            self.last_gemini_tab_seen_ms
        };
        last_seen > 0 && now_ms.saturating_sub(last_seen) <= 18_000
    }
}

pub type SharedBridgeState = Arc<Mutex<DailyBridgeRuntime>>;

pub fn new_shared_state() -> SharedBridgeState {
    Arc::new(Mutex::new(DailyBridgeRuntime::default()))
}

fn generate_random_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let stack_addr = (&nanos as *const u128) as usize;
    let mut hasher = Sha256::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(pid.to_le_bytes());
    hasher.update(stack_addr.to_le_bytes());
    hasher.update(b"showworker-local-bridge-v1");
    let digest = hasher.finalize();
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

pub fn load_or_create_token(data_dir: &Path) -> String {
    let token_path = data_dir.join("token.txt");
    if let Ok(existing) = fs::read_to_string(&token_path) {
        let trimmed = existing.trim();
        if trimmed.len() >= 16 {
            return trimmed.to_string();
        }
    }
    let token = generate_random_token();
    let _ = fs::create_dir_all(data_dir);
    let _ = fs::write(&token_path, &token);
    token
}

pub fn resolve_extension_dir(resource_dir: Option<PathBuf>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(res) = resource_dir {
        candidates.push(res.join("browser-extension"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("browser-extension"));
            if let Some(p1) = exe_dir.parent() {
                candidates.push(p1.join("browser-extension"));
                if let Some(p2) = p1.parent() {
                    candidates.push(p2.join("browser-extension"));
                    if let Some(p3) = p2.parent() {
                        candidates.push(p3.join("browser-extension"));
                    }
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("browser-extension"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("browser-extension"));
        }
    }

    for cand in candidates {
        if cand.join("manifest.json").is_file() {
            return Some(fs::canonicalize(&cand).unwrap_or(cand));
        }
    }
    None
}

pub fn read_bundled_extension_version(dir: Option<&Path>) -> Option<String> {
    let manifest_path = dir?.join("manifest.json");
    let raw = fs::read_to_string(manifest_path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn parse_semver_parts(raw: &str) -> Vec<u64> {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    cleaned
        .split('.')
        .filter_map(|seg| {
            let digits: String = seg.chars().take_while(|c| c.is_ascii_digit()).collect();
            if digits.is_empty() {
                None
            } else {
                digits.parse::<u64>().ok()
            }
        })
        .collect()
}

pub fn compare_semver_older(connected: &str, bundled: &str) -> bool {
    let left = parse_semver_parts(connected);
    let right = parse_semver_parts(bundled);
    if left.is_empty() || right.is_empty() {
        return false;
    }
    let len = left.len().max(right.len());
    for i in 0..len {
        let a = left.get(i).copied().unwrap_or(0);
        let b = right.get(i).copied().unwrap_or(0);
        if a < b {
            return true;
        }
        if a > b {
            return false;
        }
    }
    false
}

pub fn start_bridge_server(
    app_handle: AppHandle,
    state: SharedBridgeState,
    data_dir: PathBuf,
    resource_dir: Option<PathBuf>,
) {
    let _ = fs::create_dir_all(&data_dir);
    let token = load_or_create_token(&data_dir);
    let gpt_store_path = data_dir.join("gpt-sessions.json");
    let extension_dir = resolve_extension_dir(resource_dir);
    let bundled_ext_ver = read_bundled_extension_version(extension_dir.as_deref());

    let mut bound_listener: Option<(TcpListener, u16)> = None;
    for port in 27182u16..=27192u16 {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            bound_listener = Some((listener, port));
            break;
        }
    }

    if let Ok(mut rt) = state.lock() {
        rt.token = token;
        rt.gpt_store_path = gpt_store_path;
        rt.extension_dir = extension_dir;
        rt.bundled_extension_version = bundled_ext_ver;
        if let Some((_, port)) = &bound_listener {
            rt.running = true;
            rt.port = *port;
        }
    }

    let Some((listener, _port)) = bound_listener else {
        return;
    };

    thread::spawn(move || {
        for incoming in listener.incoming() {
            let Ok(stream) = incoming else {
                continue;
            };
            let state_clone = Arc::clone(&state);
            let handle_clone = app_handle.clone();
            thread::spawn(move || {
                handle_connection(stream, state_clone, handle_clone);
            });
        }
    });
}

fn is_allowed_origin(origin: &str) -> bool {
    origin.starts_with("chrome-extension://")
        || origin.starts_with("moz-extension://")
        || origin == "https://gemini.google.com"
        || origin == "https://chatgpt.com"
        || origin == "https://chat.openai.com"
        || origin.starts_with("http://localhost:")
        || origin.starts_with("http://127.0.0.1:")
}

struct HttpRequest {
    method: String,
    path: String,
    query: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn parse_query_u32(query: &str, key: &str) -> Option<u32> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return v.parse::<u32>().ok();
            }
        }
    }
    None
}

fn parse_query_str<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v);
            }
        }
    }
    None
}

fn read_http_request(stream: &mut TcpStream) -> Option<HttpRequest> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    };

    let header_str = String::from_utf8_lossy(&buf[..header_end - 4]);
    let mut lines = header_str.lines();
    let request_line = lines.next()?.trim();
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_uppercase();
    let raw_target = parts.next()?;
    let (path_part, query_part) = raw_target
        .split_once('?')
        .map(|(p, q)| (p.to_string(), q.to_string()))
        .unwrap_or_else(|| (raw_target.to_string(), String::new()));
    let path = path_part;
    let query = query_part;

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_length = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_length > MAX_BODY_BYTES {
        return None;
    }

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let to_read = remaining.min(chunk.len());
        let n = stream.read(&mut chunk[..to_read]).ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    Some(HttpRequest {
        method,
        path,
        query,
        headers,
        body,
    })
}

fn send_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    origin: Option<&str>,
    body: &str,
) {
    let mut resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(orig) = origin {
        if is_allowed_origin(orig) {
            resp.push_str(&format!("Access-Control-Allow-Origin: {orig}\r\n"));
            resp.push_str("Vary: Origin\r\n");
        }
    }
    resp.push_str("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
    resp.push_str("Access-Control-Allow-Headers: Content-Type, X-ShowWorker-Token\r\n");
    resp.push_str("Access-Control-Allow-Private-Network: true\r\n");
    resp.push_str("\r\n");
    resp.push_str(body);
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptConsumedPayload {
    prompt_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GptPushPayload {
    conversations: Vec<BridgeGptConversationInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeProgressPayload {
    target: Option<String>,
    prompt_id: Option<String>,
    stage: String,
    message: String,
    output_chars: Option<usize>,
    matched_tier: Option<String>,
    extension_version: Option<String>,
    diagnostic_summary: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportPushPayload {
    markdown: String,
    date_label: Option<String>,
    source_url: Option<String>,
    #[serde(default)]
    auto_save: bool,
    #[serde(default)]
    task_kind: Option<String>,
    #[serde(default)]
    request_id: Option<String>,
}

fn handle_connection(mut stream: TcpStream, state: SharedBridgeState, app_handle: AppHandle) {
    let Some(req) = read_http_request(&mut stream) else {
        return;
    };
    let origin = req.headers.get("origin").map(String::as_str);

    if req.method == "OPTIONS" {
        send_http_response(&mut stream, 204, "No Content", origin, "");
        return;
    }

    if req.method == "GET" && req.path == "/api/bridge/health" {
        let payload = if let Ok(rt) = state.lock() {
            serde_json::json!({
                "ok": true,
                "app": "ShowWorker",
                "port": rt.port,
                "hasPendingPrompt": rt.pending_prompt.is_some(),
                "lastGptSyncAt": rt.last_gpt_sync_at,
            })
        } else {
            serde_json::json!({ "ok": false })
        };
        send_http_response(&mut stream, 200, "OK", origin, &payload.to_string());
        return;
    }

    // 其余端点必须通过配对 Token 鉴权
    let provided_token = req
        .headers
        .get("x-showworker-token")
        .map(String::as_str)
        .unwrap_or("");
    let expected_token = state
        .lock()
        .map(|rt| rt.token.clone())
        .unwrap_or_default();
    if expected_token.is_empty() || provided_token != expected_token {
        send_http_response(
            &mut stream,
            401,
            "Unauthorized",
            origin,
            r#"{"ok":false,"error":"Token 无效，请在 ShowWorker 日报界面复制配对 Token 并填入扩展设置"}"#,
        );
        return;
    }

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/bridge/pending-prompt") => {
            let now_ms = Local::now().timestamp_millis();
            let gemini_tabs_opt = parse_query_u32(&req.query, "geminiTabs");
            let chatgpt_tabs_opt = parse_query_u32(&req.query, "chatgptTabs");
            let source_hint = parse_query_str(&req.query, "source").unwrap_or("");
            let ext_ver_opt = parse_query_str(&req.query, "extVer")
                .map(|raw| {
                    urlencoding::decode(raw)
                        .map(|c| c.into_owned())
                        .unwrap_or_else(|_| raw.to_string())
                })
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let (pending, bundled_ver) = if let Ok(mut rt) = state.lock() {
                rt.last_extension_seen_ms = now_ms;
                if let Some(ver) = ext_ver_opt {
                    rt.connected_extension_version = Some(ver);
                }
                match gemini_tabs_opt {
                    Some(n) if n > 0 => {
                        rt.gemini_tab_count = n;
                        rt.last_gemini_tab_seen_ms = now_ms;
                    }
                    Some(0) => {
                        rt.gemini_tab_count = 0;
                        rt.last_gemini_tab_seen_ms = 0;
                    }
                    _ if source_hint == "gemini" => {
                        if rt.gemini_tab_count == 0 {
                            rt.gemini_tab_count = 1;
                        }
                        rt.last_gemini_tab_seen_ms = now_ms;
                    }
                    _ => {}
                }
                match chatgpt_tabs_opt {
                    Some(n) if n > 0 => {
                        rt.chatgpt_tab_count = n;
                        rt.last_chatgpt_tab_seen_ms = now_ms;
                    }
                    Some(0) => {
                        rt.chatgpt_tab_count = 0;
                        rt.last_chatgpt_tab_seen_ms = 0;
                    }
                    _ if source_hint == "chatgpt" => {
                        if rt.chatgpt_tab_count == 0 {
                            rt.chatgpt_tab_count = 1;
                        }
                        rt.last_chatgpt_tab_seen_ms = now_ms;
                    }
                    _ => {}
                }
                (rt.pending_prompt.clone(), rt.bundled_extension_version.clone())
            } else {
                (None, None)
            };
            let body = serde_json::json!({
                "ok": true,
                "pendingPrompt": pending,
                "bundledExtensionVersion": bundled_ver,
            })
            .to_string();
            send_http_response(&mut stream, 200, "OK", origin, &body);
        }
        ("POST", "/api/bridge/progress") => {
            let parsed = serde_json::from_slice::<BridgeProgressPayload>(&req.body);
            match parsed {
                Ok(p) => {
                    let now_ms = Local::now().timestamp_millis();
                    let now_str = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
                    let target = match p.target.as_deref().map(str::trim) {
                        Some("chatgpt") | Some("gpt") => "chatgpt".to_string(),
                        _ => "gemini".to_string(),
                    };
                    let ext_ver = p
                        .extension_version
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    let diag = p
                        .diagnostic_summary
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);

                    let progress = BridgeTaskProgress {
                        target,
                        prompt_id: p.prompt_id,
                        stage: p.stage.trim().to_string(),
                        message: p.message.trim().to_string(),
                        output_chars: p.output_chars,
                        matched_tier: p.matched_tier,
                        extension_version: ext_ver.clone(),
                        diagnostic_summary: diag.clone(),
                        updated_at: now_str.clone(),
                    };

                    if let Ok(mut rt) = state.lock() {
                        rt.last_extension_seen_ms = now_ms;
                        if let Some(v) = ext_ver {
                            rt.connected_extension_version = Some(v);
                        }
                        if let Some(d) = diag {
                            rt.last_diagnostic_summary = Some(d);
                            rt.last_diagnostic_at = Some(now_str);
                        }
                        rt.last_progress = Some(progress.clone());
                    }
                    let _ = app_handle.emit("showworker://bridge-progress", &progress);
                    send_http_response(&mut stream, 200, "OK", origin, r#"{"ok":true}"#);
                }
                Err(e) => {
                    let body = serde_json::json!({ "ok": false, "error": format!("JSON 解析失败: {e}") }).to_string();
                    send_http_response(&mut stream, 400, "Bad Request", origin, &body);
                }
            }
        }
        ("POST", "/api/bridge/prompt-consumed") => {
            let parsed = serde_json::from_slice::<PromptConsumedPayload>(&req.body);
            match parsed {
                Ok(p) => {
                    if let Ok(mut rt) = state.lock() {
                        if rt
                            .pending_prompt
                            .as_ref()
                            .map(|cur| cur.prompt_id == p.prompt_id)
                            .unwrap_or(false)
                        {
                            rt.pending_prompt = None;
                        }
                    }
                    send_http_response(&mut stream, 200, "OK", origin, r#"{"ok":true}"#);
                }
                Err(e) => {
                    let body = serde_json::json!({ "ok": false, "error": e.to_string() }).to_string();
                    send_http_response(&mut stream, 400, "Bad Request", origin, &body);
                }
            }
        }
        ("POST", "/api/bridge/gpt-conversations") => {
            let parsed = serde_json::from_slice::<GptPushPayload>(&req.body);
            match parsed {
                Ok(payload) => {
                    let normalized = gpt::normalize_bridge_inputs(payload.conversations);
                    let store_path = state
                        .lock()
                        .map(|rt| rt.gpt_store_path.clone())
                        .unwrap_or_default();
                    match gpt::upsert_conversations(&store_path, normalized) {
                        Ok(count) => {
                            let synced_at = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
                            if let Ok(mut rt) = state.lock() {
                                rt.last_gpt_sync_at = Some(synced_at.clone());
                            }
                            let _ = app_handle.emit(
                                "showworker://daily-gpt-synced",
                                GptSyncedEvent {
                                    synced_count: count,
                                    synced_at: synced_at.clone(),
                                },
                            );
                            let body = serde_json::json!({
                                "ok": true,
                                "syncedCount": count,
                                "syncedAt": synced_at
                            })
                            .to_string();
                            send_http_response(&mut stream, 200, "OK", origin, &body);
                        }
                        Err(e) => {
                            let body = serde_json::json!({ "ok": false, "error": e }).to_string();
                            send_http_response(
                                &mut stream,
                                500,
                                "Internal Server Error",
                                origin,
                                &body,
                            );
                        }
                    }
                }
                Err(e) => {
                    let body = serde_json::json!({ "ok": false, "error": format!("JSON 解析失败: {e}") }).to_string();
                    send_http_response(&mut stream, 400, "Bad Request", origin, &body);
                }
            }
        }
        ("POST", "/api/bridge/daily-report") => {
            let parsed = serde_json::from_slice::<ReportPushPayload>(&req.body);
            match parsed {
                Ok(payload) => {
                    let trimmed = payload.markdown.trim();
                    if trimmed.is_empty() {
                        send_http_response(
                            &mut stream,
                            400,
                            "Bad Request",
                            origin,
                            r#"{"ok":false,"error":"日报内容为空"}"#,
                        );
                        return;
                    }
                    let now_str = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
                    let (effective_kind, effective_req_id) = if let Ok(mut rt) = state.lock() {
                        let kind = payload
                            .task_kind
                            .clone()
                            .or_else(|| rt.active_task_kind.take())
                            .unwrap_or_else(|| "daily_report".to_string());
                        let req_id = payload
                            .request_id
                            .clone()
                            .or_else(|| rt.active_request_id.take());
                        (kind, req_id)
                    } else {
                        (
                            payload.task_kind.unwrap_or_else(|| "daily_report".to_string()),
                            payload.request_id,
                        )
                    };

                    if effective_kind == "inline_ai" {
                        let inline_res = InlineAiBridgeResult {
                            id: format!("inline-{}", Local::now().timestamp_millis()),
                            request_id: effective_req_id,
                            markdown: trimmed.to_string(),
                            source_url: payload.source_url,
                            received_at: now_str,
                        };
                        let _ = app_handle.emit("showworker://inline-ai-received", &inline_res);
                        let body =
                            serde_json::json!({ "ok": true, "reportId": inline_res.id }).to_string();
                        send_http_response(&mut stream, 200, "OK", origin, &body);
                        return;
                    }

                    let date_label = payload
                        .date_label
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| Local::now().format("%Y-%m-%d").to_string());
                    let report = IncomingDailyReport {
                        id: format!("report-{}", Local::now().timestamp_millis()),
                        date_label,
                        markdown: trimmed.to_string(),
                        source_url: payload.source_url.clone(),
                        auto_save: payload.auto_save,
                        received_at: now_str.clone(),
                    };
                    let completed_target = payload
                        .source_url
                        .as_deref()
                        .map(|u| {
                            let lower = u.to_ascii_lowercase();
                            if lower.contains("chatgpt.com") || lower.contains("openai.com") {
                                "chatgpt"
                            } else {
                                "gemini"
                            }
                        })
                        .unwrap_or("gemini")
                        .to_string();
                    let char_count = trimmed.chars().count();
                    let mut completed_progress: Option<BridgeTaskProgress> = None;
                    if let Ok(mut rt) = state.lock() {
                        rt.latest_report = Some(report.clone());
                        let prog = BridgeTaskProgress {
                            target: completed_target,
                            prompt_id: None,
                            stage: "completed".to_string(),
                            message: format!("已自动回传 {char_count} 字，正在保存并打开..."),
                            output_chars: Some(char_count),
                            matched_tier: rt.last_progress.as_ref().and_then(|p| p.matched_tier.clone()),
                            extension_version: rt.connected_extension_version.clone(),
                            diagnostic_summary: None,
                            updated_at: now_str,
                        };
                        rt.last_progress = Some(prog.clone());
                        completed_progress = Some(prog);
                    }
                    if let Some(prog) = completed_progress {
                        let _ = app_handle.emit("showworker://bridge-progress", &prog);
                    }
                    let _ = app_handle.emit("showworker://daily-report-received", &report);
                    let body = serde_json::json!({ "ok": true, "reportId": report.id }).to_string();
                    send_http_response(&mut stream, 200, "OK", origin, &body);
                }
                Err(e) => {
                    let body = serde_json::json!({ "ok": false, "error": format!("JSON 解析失败: {e}") }).to_string();
                    send_http_response(&mut stream, 400, "Bad Request", origin, &body);
                }
            }
        }
        _ => {
            send_http_response(
                &mut stream,
                404,
                "Not Found",
                origin,
                r#"{"ok":false,"error":"Not Found"}"#,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cors_allows_only_expected_origins() {
        assert!(is_allowed_origin("chrome-extension://abcdefghijklmnop"));
        assert!(is_allowed_origin("https://gemini.google.com"));
        assert!(is_allowed_origin("https://chatgpt.com"));
        assert!(!is_allowed_origin("https://evil.example.com"));
    }

    #[test]
    fn token_generation_is_hex_32_chars() {
        let t = generate_random_token();
        assert_eq!(t.len(), 32);
        assert!(t.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn semver_older_comparison_handles_bounds() {
        assert!(compare_semver_older("1.3.2", "1.3.3"));
        assert!(compare_semver_older("v1.3.2", "1.3.3"));
        assert!(compare_semver_older("1.3", "1.3.1"));
        assert!(!compare_semver_older("1.3.3", "1.3.3"));
        assert!(!compare_semver_older("1.10.0", "1.3.3"));
        assert!(!compare_semver_older("2.0.0", "1.9.9"));
        assert!(!compare_semver_older("", "1.3.3"));
    }

    #[test]
    fn reads_bundled_extension_manifest_version() {
        let dir = std::env::temp_dir().join(format!(
            "showworker_ext_ver_{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("manifest.json"), r#"{"version":"1.3.3"}"#).unwrap();
        assert_eq!(
            read_bundled_extension_version(Some(&dir)).as_deref(),
            Some("1.3.3")
        );
        assert_eq!(read_bundled_extension_version(None), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
