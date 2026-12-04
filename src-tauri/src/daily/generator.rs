use super::user_home_dir;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedGeneratorProvider {
    pub id: String,
    pub label: String,
    pub available: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectGeneratePayload {
    /// "codex_cli" | "claude_cli" | "gemini_cli" | "openai_api" | "gemini_api"
    pub provider: String,
    pub prompt: String,
    pub model: Option<String>,
    pub api_base_url: Option<String>,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectGenerateResult {
    pub provider: String,
    pub markdown: String,
    pub elapsed_ms: u64,
}

fn find_executable(names: &[&str], extra_dirs: &[PathBuf]) -> Option<PathBuf> {
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in names {
                let cand = dir.join(name);
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }
    for dir in extra_dirs {
        for name in names {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn extra_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join("npm"));
    }
    if let Some(home) = user_home_dir() {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".npm-global").join("bin"));
        dirs.push(home.join(".volta").join("bin"));
        dirs.push(home.join(".claude").join("local"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    dirs
}

pub fn detect_codex_cli_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let names = ["codex.exe", "codex.cmd"];
    #[cfg(not(target_os = "windows"))]
    let names = ["codex"];
    find_executable(&names, &extra_bin_dirs())
}

pub fn detect_claude_cli_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let names = ["claude.exe", "claude.cmd"];
    #[cfg(not(target_os = "windows"))]
    let names = ["claude"];
    find_executable(&names, &extra_bin_dirs())
}

pub fn detect_gemini_cli_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let names = ["gemini.exe", "gemini.cmd"];
    #[cfg(not(target_os = "windows"))]
    let names = ["gemini"];
    find_executable(&names, &extra_bin_dirs())
}

pub fn detect_all_providers() -> Vec<DetectedGeneratorProvider> {
    let codex = detect_codex_cli_path();
    let claude = detect_claude_cli_path();
    let gemini = detect_gemini_cli_path();

    vec![
        DetectedGeneratorProvider {
            id: "codex_cli".to_string(),
            label: "本地 Codex (GPT)".to_string(),
            available: codex.is_some(),
            detail: codex
                .map(|p| format!("已就绪（{}），免网页直接生成并回填", p.display()))
                .unwrap_or_else(|| "未检测到 codex CLI".to_string()),
        },
        DetectedGeneratorProvider {
            id: "claude_cli".to_string(),
            label: "本地 Claude Code".to_string(),
            available: claude.is_some(),
            detail: claude
                .map(|p| format!("已就绪（{}），免网页直接生成并回填", p.display()))
                .unwrap_or_else(|| "未检测到 claude CLI".to_string()),
        },
        DetectedGeneratorProvider {
            id: "gemini_cli".to_string(),
            label: "本地 Gemini CLI".to_string(),
            available: gemini.is_some(),
            detail: gemini
                .map(|p| format!("已就绪（{}），免网页直接生成并回填", p.display()))
                .unwrap_or_else(|| "未安装（可执行 npm i -g @google/gemini-cli 后登录使用）".to_string()),
        },
        DetectedGeneratorProvider {
            id: "openai_api".to_string(),
            label: "本地网关 / OpenAI API".to_string(),
            available: true,
            detail: "支持本地反代（如 127.0.0.1:8788/v1）或任意 OpenAI 兼容接口直出".to_string(),
        },
        DetectedGeneratorProvider {
            id: "gemini_api".to_string(),
            label: "Gemini 官方 API".to_string(),
            available: true,
            detail: "填入 Gemini API Key 后直连秒出，无需打开网页".to_string(),
        },
    ]
}

#[cfg(target_os = "windows")]
fn resolve_npm_cmd_js_entry(cmd_path: &Path) -> Option<PathBuf> {
    let raw = fs::read_to_string(cmd_path).ok()?;
    let base_dir = cmd_path.parent()?;
    for token in raw.split('"') {
        let trimmed = token.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs") {
            let rel = trimmed
                .trim_start_matches("%dp0%\\")
                .trim_start_matches("%dp0%/")
                .trim_start_matches("%~dp0\\")
                .trim_start_matches("%~dp0/");
            let candidate = base_dir.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn find_node_for_shim(cmd_path: &Path) -> PathBuf {
    if let Some(dir) = cmd_path.parent() {
        let local_node = dir.join("node.exe");
        if local_node.is_file() {
            return local_node;
        }
    }
    find_executable(&["node.exe"], &extra_bin_dirs()).unwrap_or_else(|| PathBuf::from("node.exe"))
}

#[cfg(target_os = "windows")]
fn quote_cmd_arg(s: &str) -> String {
    if s.contains([' ', '\t', '"', '&', '|', '<', '>', '^']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

fn build_cli_command(exe_path: &Path, args: &[&str]) -> Command {
    #[cfg(target_os = "windows")]
    {
        let is_batch = exe_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
            .unwrap_or(false);
        let mut cmd = if is_batch {
            if let Some(js_entry) = resolve_npm_cmd_js_entry(exe_path) {
                let node_exe = find_node_for_shim(exe_path);
                let mut c = Command::new(node_exe);
                c.arg(js_entry);
                c.args(args);
                c
            } else {
                let mut joined = format!("\"{}\"", exe_path.display());
                for a in args {
                    joined.push(' ');
                    joined.push_str(&quote_cmd_arg(a));
                }
                let mut c = Command::new("cmd");
                c.arg("/D").arg("/S").arg("/C").raw_arg(format!("\"{joined}\""));
                c
            }
        } else {
            let mut c = Command::new(exe_path);
            c.args(args);
            c
        };
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut cmd = Command::new(exe_path);
        cmd.args(args);
        cmd
    }
}

#[cfg(target_os = "windows")]
fn detect_windows_system_proxy() -> Option<String> {
    if std::env::var_os("HTTP_PROXY").is_some() || std::env::var_os("HTTPS_PROXY").is_some() {
        return None;
    }
    let mut reg_cmd = Command::new("reg");
    reg_cmd
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            "/v",
            "ProxyEnable",
        ])
        .creation_flags(CREATE_NO_WINDOW);
    let enable_out = reg_cmd.output().ok()?;
    let enable_str = String::from_utf8_lossy(&enable_out.stdout);
    if !enable_str.contains("0x1") {
        return None;
    }

    let mut srv_cmd = Command::new("reg");
    srv_cmd
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            "/v",
            "ProxyServer",
        ])
        .creation_flags(CREATE_NO_WINDOW);
    let srv_out = srv_cmd.output().ok()?;
    let srv_str = String::from_utf8_lossy(&srv_out.stdout);
    for line in srv_str.lines() {
        if line.contains("ProxyServer") {
            let val = line.split_whitespace().last()?.trim();
            if val.is_empty() {
                return None;
            }
            // Handle "http=127.0.0.1:7897;https=127.0.0.1:7897" or "127.0.0.1:7897"
            let raw_host = if val.contains('=') {
                val.split(';')
                    .find_map(|seg| seg.strip_prefix("https=").or_else(|| seg.strip_prefix("http=")))
                    .unwrap_or(val)
            } else {
                val
            };
            if raw_host.starts_with("http://") || raw_host.starts_with("https://") {
                return Some(raw_host.to_string());
            }
            return Some(format!("http://{raw_host}"));
        }
    }
    None
}

fn run_cli_with_stdin(mut cmd: Command, stdin_text: &str) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    if let Some(proxy_url) = detect_windows_system_proxy() {
        cmd.env("HTTP_PROXY", &proxy_url);
        cmd.env("HTTPS_PROXY", &proxy_url);
        cmd.env("ALL_PROXY", &proxy_url);
    }

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动本地 CLI 失败: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(stdin_text.as_bytes())
            .map_err(|e| format!("写入 Prompt 到本地 CLI 失败: {e}"))?;
    }

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let stdout_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut p) = stdout_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut p) = stderr_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_secs(75);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("本地 CLI 响应超时（已超过 75 秒），请检查网络代理、模型名称配置，或改用「网页端 Gemini 一键生成」/「本地网关 API」".to_string());
                }
                std::thread::sleep(Duration::from_millis(120));
            }
            Err(e) => return Err(format!("等待本地 CLI 返回失败: {e}")),
        }
    };

    let stdout_bytes = stdout_thread.join().unwrap_or_default();
    let stderr_bytes = stderr_thread.join().unwrap_or_default();

    let stdout = String::from_utf8_lossy(&stdout_bytes).trim().to_string();
    let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();

    if !status.success() {
        let err_preview: String = stderr.chars().take(420).collect();
        return Err(format!(
            "本地 CLI 执行失败（exit {}）：{}",
            status.code().unwrap_or(-1),
            if err_preview.is_empty() {
                stdout.chars().take(280).collect::<String>()
            } else {
                err_preview
            }
        ));
    }

    Ok(stdout)
}

fn generate_via_codex_cli(prompt: &str, model: Option<&str>) -> Result<String, String> {
    let exe = detect_codex_cli_path().ok_or_else(|| "未检测到本机 codex CLI".to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let out_file = std::env::temp_dir().join(format!("showworker_daily_codex_{stamp}.md"));
    let out_str = out_file.to_string_lossy().to_string();

    let mut args: Vec<&str> = vec![
        "exec",
        "--skip-git-repo-check",
        "--ephemeral",
        "-s",
        "read-only",
        "-c",
        "model_reasoning_effort=\"low\"",
        "--color",
        "never",
        "-o",
        &out_str,
    ];
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-m");
        args.push(m);
    }
    args.push("-");

    let cmd = build_cli_command(&exe, &args);
    let stdout = run_cli_with_stdin(cmd, prompt);
    let file_content = fs::read_to_string(&out_file).ok();
    let _ = fs::remove_file(&out_file);

    let result_text = match (file_content, stdout) {
        (Some(f), _) if !f.trim().is_empty() => f.trim().to_string(),
        (_, Ok(s)) if !s.trim().is_empty() => s.trim().to_string(),
        (_, Err(e)) => return Err(e),
        _ => return Err("Codex CLI 未返回任何内容".to_string()),
    };

    Ok(result_text)
}

fn generate_via_claude_cli(prompt: &str, model: Option<&str>) -> Result<String, String> {
    let exe = detect_claude_cli_path().ok_or_else(|| "未检测到本机 claude CLI".to_string())?;
    let mut args: Vec<&str> = vec!["-p", "--no-session-persistence", "--output-format", "text"];
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--model");
        args.push(m);
    }
    let cmd = build_cli_command(&exe, &args);
    let stdout = run_cli_with_stdin(cmd, prompt)?;
    if stdout.trim().is_empty() {
        return Err("Claude CLI 未返回任何内容".to_string());
    }
    Ok(stdout)
}

fn generate_via_gemini_cli(prompt: &str, model: Option<&str>) -> Result<String, String> {
    let exe = detect_gemini_cli_path().ok_or_else(|| {
        "未检测到本机 gemini CLI（可执行 npm install -g @google/gemini-cli 安装后登录使用）"
            .to_string()
    })?;
    let mut args: Vec<&str> = vec!["-p", "请严格按照标准输入中的要求整理并仅输出最终 Markdown 工作日报。"];
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-m");
        args.push(m);
    }
    let cmd = build_cli_command(&exe, &args);
    let stdout = run_cli_with_stdin(cmd, prompt)?;
    if stdout.trim().is_empty() {
        return Err("Gemini CLI 未返回任何内容".to_string());
    }
    Ok(stdout)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn generate_via_openai_api(
    prompt: &str,
    base_url: Option<&str>,
    api_key: Option<&str>,
    model: Option<&str>,
) -> Result<String, String> {
    let base = base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("http://127.0.0.1:8788/v1")
        .trim_end_matches('/');
    let endpoint = if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    };
    let model_name = model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gpt-4o-mini");

    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .user_agent("ShowWorker-Daily");
    if endpoint.starts_with("http://127.0.0.1") || endpoint.starts_with("http://localhost") {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let mut req = client.post(&endpoint).json(&serde_json::json!({
        "model": model_name,
        "temperature": 0.3,
        "messages": [
            { "role": "user", "content": prompt }
        ]
    }));

    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(key);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("请求接口失败 ({endpoint}): {e}"))?;
    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let preview: String = body_text.chars().take(280).collect();
        return Err(format!("接口返回 HTTP {status}：{preview}"));
    }

    let json: Value =
        serde_json::from_str(&body_text).map_err(|e| format!("解析接口 JSON 失败: {e}"))?;
    let content = json
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "接口返回中未找到 choices[0].message.content".to_string())?;

    Ok(content.to_string())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn generate_via_gemini_api(
    prompt: &str,
    api_key: Option<&str>,
    model: Option<&str>,
) -> Result<String, String> {
    let key = api_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "请先填写 Gemini API Key".to_string())?;
    let model_name = model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini-2.5-flash");

    let endpoint = format!(
        "https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"
    );

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .user_agent("ShowWorker-Daily")
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let resp = client
        .post(&endpoint)
        .header("x-goog-api-key", key)
        .json(&serde_json::json!({
            "contents": [
                {
                    "role": "user",
                    "parts": [{ "text": prompt }]
                }
            ],
            "generationConfig": {
                "temperature": 0.3
            }
        }))
        .send()
        .await
        .map_err(|e| format!("请求 Gemini API 失败: {e}"))?;

    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let preview: String = body_text.chars().take(280).collect();
        return Err(format!("Gemini API 返回 HTTP {status}：{preview}"));
    }

    let json: Value =
        serde_json::from_str(&body_text).map_err(|e| format!("解析 Gemini JSON 失败: {e}"))?;
    let parts = json
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
        .ok_or_else(|| "Gemini 返回中未找到有效回复内容".to_string())?;
    let text: String = parts
        .iter()
        .filter_map(|p| p.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string();

    if text.is_empty() {
        return Err("Gemini API 返回文本为空".to_string());
    }
    Ok(text)
}

pub async fn generate_daily_report(payload: DirectGeneratePayload) -> Result<DirectGenerateResult, String> {
    let prompt = payload.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err("日报素材 Prompt 不能为空".to_string());
    }

    let started = std::time::Instant::now();
    let provider = payload.provider.trim().to_string();
    let model = payload.model.clone();

    let markdown = match provider.as_str() {
        "codex_cli" => tauri::async_runtime::spawn_blocking(move || {
            generate_via_codex_cli(&prompt, model.as_deref())
        })
        .await
        .map_err(|e| format!("执行线程异常: {e}"))??,
        "claude_cli" => tauri::async_runtime::spawn_blocking(move || {
            generate_via_claude_cli(&prompt, model.as_deref())
        })
        .await
        .map_err(|e| format!("执行线程异常: {e}"))??,
        "gemini_cli" => tauri::async_runtime::spawn_blocking(move || {
            generate_via_gemini_cli(&prompt, model.as_deref())
        })
        .await
        .map_err(|e| format!("执行线程异常: {e}"))??,
        "openai_api" => {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                generate_via_openai_api(
                    &prompt,
                    payload.api_base_url.as_deref(),
                    payload.api_key.as_deref(),
                    payload.model.as_deref(),
                )
                .await?
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                return Err("移动端暂不支持直接调用 API".to_string());
            }
        }
        "gemini_api" => {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                generate_via_gemini_api(
                    &prompt,
                    payload.api_key.as_deref(),
                    payload.model.as_deref(),
                )
                .await?
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                return Err("移动端暂不支持直接调用 API".to_string());
            }
        }
        other => return Err(format!("不支持的生成引擎: {other}")),
    };

    Ok(DirectGenerateResult {
        provider,
        markdown: strip_outer_markdown_fence(&markdown),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

pub fn strip_outer_markdown_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("```markdown")
        .or_else(|| trimmed.strip_prefix("```md"))
        .or_else(|| trimmed.strip_prefix("```"))
    {
        if let Some(inner) = rest.strip_suffix("```") {
            return inner.trim().to_string();
        }
    }
    trimmed.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_markdown_code_fence_wrapper() {
        assert_eq!(
            strip_outer_markdown_fence("```markdown\n# 工作日报\n- 完成 A\n```"),
            "# 工作日报\n- 完成 A"
        );
        assert_eq!(strip_outer_markdown_fence("# 工作日报"), "# 工作日报");
    }
}
