use super::{
    infer_project_from_cwd, infer_project_from_text, make_title_from_text, truncate_chars,
    user_home_dir, ConversationSource, DailyConversation, DailyTurn,
};
use chrono::{DateTime, Duration, Local, NaiveDate};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
struct HistoryEntry {
    session_id: Option<String>,
    ts: Option<i64>,
    text: Option<String>,
}

pub fn default_codex_dir() -> Option<PathBuf> {
    user_home_dir().map(|h| h.join(".codex"))
}

pub fn scan_default(start: NaiveDate, end: NaiveDate) -> (Vec<DailyConversation>, Option<String>) {
    let Some(dir) = default_codex_dir() else {
        return (Vec::new(), Some("未找到用户主目录".to_string()));
    };
    if !dir.is_dir() {
        return (
            Vec::new(),
            Some(format!("未检测到 Codex 目录：{}", dir.display())),
        );
    }
    let items = scan_codex_dir(&dir, start, end);
    (items, None)
}

fn is_codex_injected_prompt(text: &str) -> bool {
    let t = text.trim_start();
    if t.starts_with('[') {
        if let Some(rest) = t.strip_prefix('[') {
            if let Some((digits, after)) = rest.split_once(']') {
                if !digits.is_empty()
                    && digits.chars().all(|c| c.is_ascii_digit())
                    && after.trim_start().starts_with("tool ")
                {
                    return true;
                }
            }
        }
    }
    t.starts_with("# AGENTS.md instructions")
        || t.starts_with("# Files mentioned by the user:")
        || t.starts_with("<environment_context>")
        || t.starts_with("<permissions")
        || t.starts_with("<INSTRUCTIONS>")
        || t.starts_with("<user_instructions>")
        || t.starts_with("<turn_aborted>")
        || t.starts_with("<collaboration_mode>")
        || t.starts_with("<SYSTEM_MESSAGE>")
        || t.starts_with(">>> RETAINED USER INSTRUCTIONS")
        || t.starts_with("The following is the Codex agent history")
        || t.starts_with("Continue the same review conversation")
        || t.starts_with("Host Notice:")
}

fn is_codex_subagent_source(payload: &Value) -> bool {
    match payload.get("source") {
        Some(Value::Object(map)) => map.contains_key("subagent"),
        Some(Value::String(s)) => {
            let low = s.to_ascii_lowercase();
            low == "subagent" || low == "guardian"
        }
        _ => false,
    }
}

fn is_codex_internal_approval_json(text: &str) -> bool {
    let t = text.trim();
    t.starts_with('{')
        && t.contains("\"risk_level\"")
        && (t.contains("\"outcome\"") || t.contains("\"user_authorization\"") || t.contains("\"rationale\""))
}

fn extract_message_content_text(payload: &Value, skip_injected: bool) -> String {
    let mut parts = Vec::new();
    if let Some(arr) = payload.get("content").and_then(Value::as_array) {
        for item in arr {
            if let Some(t) = item.get("text").and_then(Value::as_str) {
                let trimmed = t.trim();
                if trimmed.is_empty() || is_codex_internal_approval_json(trimmed) {
                    continue;
                }
                if skip_injected && is_codex_injected_prompt(trimmed) {
                    continue;
                }
                parts.push(trimmed.to_string());
            }
        }
    } else if let Some(s) = payload.get("text").and_then(Value::as_str) {
        let trimmed = s.trim();
        if !trimmed.is_empty()
            && !is_codex_internal_approval_json(trimmed)
            && (!skip_injected || !is_codex_injected_prompt(trimmed))
        {
            parts.push(trimmed.to_string());
        }
    }
    parts.join("\n")
}

fn load_history_map(codex_dir: &Path, start: NaiveDate, end: NaiveDate) -> HashMap<String, Vec<DailyTurn>> {
    let mut map: HashMap<String, Vec<DailyTurn>> = HashMap::new();
    let hist_path = codex_dir.join("history.jsonl");
    let Ok(file) = fs::File::open(hist_path) else {
        return map;
    };
    let reader = BufReader::new(file);
    for line in reader.lines().map_while(Result::ok) {
        let Ok(entry) = serde_json::from_str::<HistoryEntry>(&line) else {
            continue;
        };
        let (Some(sid), Some(ts), Some(text)) = (entry.session_id, entry.ts, entry.text) else {
            continue;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(utc_dt) = DateTime::from_timestamp(ts, 0) else {
            continue;
        };
        let local_dt = utc_dt.with_timezone(&Local);
        let local_date = local_dt.date_naive();
        if local_date < start || local_date > end {
            continue;
        }
        map.entry(sid).or_default().push(DailyTurn {
            role: "user".to_string(),
            text: trimmed.to_string(),
            timestamp: local_dt.format("%Y-%m-%d %H:%M:%S").to_string(),
        });
    }
    map
}

fn parse_rfc3339_local(ts: &str) -> Option<DateTime<Local>> {
    DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|dt| dt.with_timezone(&Local))
}

pub fn parse_session_file(
    path: &Path,
    history_map: &HashMap<String, Vec<DailyTurn>>,
    start: NaiveDate,
    end: NaiveDate,
) -> Option<DailyConversation> {
    let file = fs::File::open(path).ok()?;
    let reader = BufReader::new(file);

    let fallback_id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("codex-session")
        .to_string();

    let mut session_id = fallback_id.clone();
    let mut project_name: Option<String> = None;
    let mut turns: Vec<DailyTurn> = Vec::new();
    let mut task_complete_messages: Vec<(String, String)> = Vec::new();
    let mut assistant_fallback: Vec<DailyTurn> = Vec::new();
    let mut user_texts_seen: HashSet<String> = HashSet::new();

    for line in reader.lines().map_while(Result::ok) {
        if line.trim().is_empty() {
            continue;
        }
        // 快速跳过 function_call_output / reasoning / token_count 等大体积事件行，避免构建庞大的 serde_json::Value 树
        let likely_needed = line.contains("\"session_meta\"")
            || line.contains("\"user_message\"")
            || line.contains("\"task_complete\"")
            || line.contains("\"agent_message\"")
            || (line.contains("\"response_item\"") && line.contains("\"message\""));
        if !likely_needed {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
        let payload = match val.get("payload") {
            Some(p) => p,
            None => continue,
        };

        if kind == "session_meta" {
            // 跳过 Codex 内部子代理（如 guardian 安全审批、thread_spawn 辅助子线程）
            if is_codex_subagent_source(payload) {
                return None;
            }
            if let Some(sid) = payload
                .get("id")
                .or_else(|| payload.get("session_id"))
                .and_then(Value::as_str)
            {
                if !sid.is_empty() {
                    session_id = sid.to_string();
                }
            }
            if project_name.is_none() {
                if let Some(cwd) = payload.get("cwd").and_then(Value::as_str) {
                    project_name = infer_project_from_cwd(cwd).or_else(|| infer_project_from_text(cwd));
                }
            }
            continue;
        }

        let line_dt = val
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_rfc3339_local);

        let in_range = match line_dt {
            Some(dt) => {
                let d = dt.date_naive();
                d >= start && d <= end
            }
            None => true,
        };
        if !in_range {
            continue;
        }

        let ts_str = line_dt
            .map(|dt| dt.format("%Y-%m-%d %H:%M:%S").to_string())
            .unwrap_or_else(|| start.format("%Y-%m-%d 00:00:00").to_string());

        if kind == "event_msg" {
            let ptype = payload.get("type").and_then(Value::as_str).unwrap_or("");
            match ptype {
                "user_message" => {
                    let text = payload
                        .get("message")
                        .or_else(|| payload.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if !text.is_empty() && !is_codex_injected_prompt(text) && user_texts_seen.insert(text.to_string()) {
                        turns.push(DailyTurn {
                            role: "user".to_string(),
                            text: text.to_string(),
                            timestamp: ts_str,
                        });
                    }
                }
                "task_complete" => {
                    if let Some(msg) = payload.get("last_agent_message").and_then(Value::as_str) {
                        let trimmed = msg.trim();
                        if !trimmed.is_empty() && !is_codex_internal_approval_json(trimmed) {
                            task_complete_messages.push((ts_str, trimmed.to_string()));
                        }
                    }
                }
                "agent_message" => {
                    if let Some(msg) = payload.get("message").and_then(Value::as_str) {
                        let trimmed = msg.trim();
                        if !trimmed.is_empty() && !is_codex_internal_approval_json(trimmed) {
                            assistant_fallback.push(DailyTurn {
                                role: "assistant".to_string(),
                                text: trimmed.to_string(),
                                timestamp: ts_str,
                            });
                        }
                    }
                }
                _ => {}
            }
        } else if kind == "response_item" {
            let ptype = payload.get("type").and_then(Value::as_str).unwrap_or("");
            if ptype == "message" {
                let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
                if role == "user" {
                    let text = extract_message_content_text(payload, true);
                    if !text.is_empty() && user_texts_seen.insert(text.clone()) {
                        turns.push(DailyTurn {
                            role: "user".to_string(),
                            text,
                            timestamp: ts_str,
                        });
                    }
                } else if role == "assistant" {
                    let text = extract_message_content_text(payload, false);
                    if !text.is_empty() {
                        assistant_fallback.push(DailyTurn {
                            role: "assistant".to_string(),
                            text,
                            timestamp: ts_str,
                        });
                    }
                }
            }
        }
    }

    // 补充 history.jsonl 中的干净用户提问（如会话内未提取到或有遗漏）
    if let Some(hist_turns) = history_map.get(&session_id) {
        for ht in hist_turns {
            if user_texts_seen.insert(ht.text.clone()) {
                turns.push(ht.clone());
            }
        }
    }

    if !task_complete_messages.is_empty() {
        for (ts, text) in task_complete_messages {
            turns.push(DailyTurn {
                role: "assistant".to_string(),
                text,
                timestamp: ts,
            });
        }
    } else if !assistant_fallback.is_empty() {
        turns.extend(assistant_fallback);
    }

    if turns.is_empty() {
        return None;
    }

    turns.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));

    if project_name.is_none() {
        for t in &turns {
            if let Some(p) = infer_project_from_text(&t.text) {
                project_name = Some(p);
                break;
            }
        }
    }

    let started_at = turns.first().map(|t| t.timestamp.clone()).unwrap_or_default();
    let updated_at = turns.last().map(|t| t.timestamp.clone()).unwrap_or_default();
    let char_count: usize = turns.iter().map(|t| t.text.chars().count()).sum();
    let title_seed = turns
        .iter()
        .find(|t| t.role == "user")
        .or_else(|| turns.first())
        .map(|t| t.text.as_str())
        .unwrap_or("Codex 会话");
    let preview_seed = turns
        .iter()
        .rev()
        .find(|t| t.role == "assistant")
        .or_else(|| turns.first())
        .map(|t| t.text.as_str())
        .unwrap_or("");

    Some(DailyConversation {
        id: format!("codex:{session_id}"),
        source: ConversationSource::Codex,
        title: make_title_from_text(title_seed, "Codex 会话"),
        project_name: project_name.unwrap_or_else(|| "通用 / 未归类".to_string()),
        started_at,
        updated_at,
        turn_count: turns.len(),
        char_count,
        preview: truncate_chars(&preview_seed.replace(['\r', '\n'], " "), 120),
        turns,
    })
}

fn collect_recent_jsonl_recursive(dir: &Path, min_modified_date: NaiveDate, out: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_recent_jsonl_recursive(&p, min_modified_date, out, seen);
            continue;
        }
        if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if let Ok(meta) = fs::metadata(&p) {
            if let Ok(modified) = meta.modified() {
                let d = DateTime::<Local>::from(modified).date_naive();
                if d < min_modified_date {
                    continue;
                }
            }
        }
        if seen.insert(p.clone()) {
            out.push(p);
        }
    }
}

pub fn scan_codex_dir(codex_dir: &Path, start: NaiveDate, end: NaiveDate) -> Vec<DailyConversation> {
    let history_map = load_history_map(codex_dir, start, end);
    let mut candidate_files: Vec<PathBuf> = Vec::new();
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();

    // 1. 扫描目标日期目录 sessions/YYYY/MM/DD（前后各扩 1 天兜底 UTC 与本地时区跨天）
    let sessions_root = codex_dir.join("sessions");
    if sessions_root.is_dir() {
        let mut cursor = start - Duration::days(1);
        let limit = end + Duration::days(1);
        while cursor <= limit {
            let day_dir = sessions_root
                .join(cursor.format("%Y").to_string())
                .join(cursor.format("%m").to_string())
                .join(cursor.format("%d").to_string());
            if let Ok(entries) = fs::read_dir(&day_dir) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.extension().and_then(|e| e.to_str()) == Some("jsonl") && seen_paths.insert(p.clone()) {
                        candidate_files.push(p);
                    }
                }
            }
            cursor += Duration::days(1);
        }

        // 2. 递归扫描 sessions 下近期修改过的长会话（如数周前创建、今日继续续聊的线程）
        collect_recent_jsonl_recursive(
            &sessions_root,
            start - Duration::days(1),
            &mut candidate_files,
            &mut seen_paths,
        );
    }

    // 3. 兼顾 archived_sessions 下在日期范围内修改过的 jsonl
    let archived_root = codex_dir.join("archived_sessions");
    if archived_root.is_dir() {
        collect_recent_jsonl_recursive(
            &archived_root,
            start - Duration::days(1),
            &mut candidate_files,
            &mut seen_paths,
        );
    }

    let mut results = Vec::new();
    for path in candidate_files {
        if let Some(conv) = parse_session_file(&path, &history_map, start, end) {
            results.push(conv);
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn parse_codex_session_filters_injected_context_and_reads_task_complete() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp = std::env::temp_dir().join(format!("sw_codex_test_{stamp}.jsonl"));
        let sample = concat!(
            r##"{"timestamp":"2026-12-04T03:10:00Z","type":"session_meta","payload":{"id":"sess-abc","cwd":"D:\\project\\eco-hes"}}"##,
            "\n",
            r##"{"timestamp":"2026-12-04T03:10:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions\nignored"},{"type":"input_text","text":"Host Notice: some original assistant context omitted"},{"type":"input_text","text":"优化导出报表接口慢查询"}]}}"##,
            "\n",
            r##"{"timestamp":"2026-12-04T03:11:00Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"{\"risk_level\":\"low\",\"user_authorization\":\"high\",\"outcome\":\"allow\",\"rationale\":\"safe\"}"}]}}"##,
            "\n",
            r##"{"timestamp":"2026-12-04T03:12:00Z","type":"event_msg","payload":{"type":"task_complete","last_agent_message":"已为报表表增加复合索引并将耗时从 4.2s 降至 180ms。"}}"##,
            "\n"
        );
        fs::write(&tmp, sample).unwrap();

        let date = NaiveDate::from_ymd_opt(2026, 12, 4).unwrap();
        let parsed = parse_session_file(&tmp, &HashMap::new(), date, date).unwrap();
        let _ = fs::remove_file(&tmp);

        assert_eq!(parsed.source, ConversationSource::Codex);
        assert_eq!(parsed.project_name, "eco-hes");
        assert_eq!(parsed.turns.len(), 2);
        assert_eq!(parsed.turns[0].text, "优化导出报表接口慢查询");
        assert!(parsed.turns[1].text.contains("复合索引"));
    }

    #[test]
    fn parse_codex_session_skips_guardian_subagent_and_tool_echoes() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp = std::env::temp_dir().join(format!("sw_codex_guardian_{stamp}.jsonl"));
        let sample = concat!(
            r##"{"timestamp":"2026-12-03T08:46:53Z","type":"session_meta","payload":{"id":"sess-guard","source":{"subagent":{"other":"guardian"}},"cwd":"D:\\project\\HES2\\web"}}"##,
            "\n",
            r##"{"timestamp":"2026-12-03T08:46:54Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":" [455] tool exec call: SELECT 1"}]}}"##,
            "\n"
        );
        fs::write(&tmp, sample).unwrap();

        let date = NaiveDate::from_ymd_opt(2026, 12, 3).unwrap();
        let parsed = parse_session_file(&tmp, &HashMap::new(), date, date);
        let _ = fs::remove_file(&tmp);

        assert!(parsed.is_none());
        assert!(is_codex_injected_prompt("[455] tool exec call: SELECT 1"));
        assert!(is_codex_injected_prompt("# Files mentioned by the user:\n## img.png"));
    }
}
