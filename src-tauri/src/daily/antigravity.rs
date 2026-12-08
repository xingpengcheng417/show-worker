use super::{
    infer_project_from_text, make_title_from_text, truncate_chars, user_home_dir,
    ConversationSource, DailyConversation, DailyTurn,
};
use chrono::{DateTime, Local, NaiveDate};
use regex::Regex;
use serde::Deserialize;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Deserialize)]
struct TranscriptLine {
    #[serde(rename = "type")]
    line_type: Option<String>,
    created_at: Option<String>,
    content: Option<String>,
}

pub fn default_brain_dir() -> Option<PathBuf> {
    user_home_dir().map(|h| h.join(".gemini").join("antigravity").join("brain"))
}

pub fn scan_default(start: NaiveDate, end: NaiveDate) -> (Vec<DailyConversation>, Option<String>) {
    let Some(dir) = default_brain_dir() else {
        return (Vec::new(), Some("未找到用户主目录".to_string()));
    };
    if !dir.is_dir() {
        return (
            Vec::new(),
            Some(format!("未检测到反重力目录：{}", dir.display())),
        );
    }
    let items = scan_brain_dir(&dir, start, end);
    (items, None)
}

pub fn clean_user_input(raw: &str) -> String {
    static REQ_RE: OnceLock<Regex> = OnceLock::new();
    static STRIP_TAGS_RE: OnceLock<Regex> = OnceLock::new();

    let req_re = REQ_RE.get_or_init(|| {
        Regex::new(r"(?s)<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>").expect("valid req regex")
    });
    if let Some(cap) = req_re.captures(raw) {
        if let Some(inner) = cap.get(1) {
            return inner.as_str().trim().to_string();
        }
    }

    let strip_re = STRIP_TAGS_RE.get_or_init(|| {
        Regex::new(
            r"(?s)<(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>.*?</(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>",
        )
        .expect("valid strip tags regex")
    });
    strip_re.replace_all(raw, "").trim().to_string()
}

pub fn parse_transcript_file(
    conv_id: &str,
    path: &Path,
    start: NaiveDate,
    end: NaiveDate,
) -> Option<DailyConversation> {
    let file = fs::File::open(path).ok()?;
    let reader = BufReader::new(file);

    let mut turns: Vec<DailyTurn> = Vec::new();
    let mut inferred_project: Option<String> = None;
    let mut first_user_text: Option<String> = None;

    for line in reader.lines().map_while(Result::ok) {
        if line.trim().is_empty() {
            continue;
        }
        // 快速跳过占大头的 TOOL_CALL / TOOL_RESULT 行，避免对数十 KB 的工具输出做无意义的 JSON 反序列化
        if !line.contains("\"USER_INPUT\"") && !line.contains("\"PLANNER_RESPONSE\"") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<TranscriptLine>(&line) else {
            continue;
        };
        let Some(kind) = entry.line_type.as_deref() else {
            continue;
        };
        if kind != "USER_INPUT" && kind != "PLANNER_RESPONSE" {
            continue;
        }
        let Some(raw_content) = entry.content.as_deref() else {
            continue;
        };

        if inferred_project.is_none() {
            inferred_project = infer_project_from_text(raw_content);
        }

        let Some(ts_raw) = entry.created_at.as_deref() else {
            continue;
        };
        let Ok(parsed_dt) = DateTime::parse_from_rfc3339(ts_raw) else {
            continue;
        };
        let local_dt = parsed_dt.with_timezone(&Local);
        let local_date = local_dt.date_naive();
        if local_date < start || local_date > end {
            continue;
        }

        let ts_str = local_dt.format("%Y-%m-%d %H:%M:%S").to_string();
        if kind == "USER_INPUT" {
            let cleaned = clean_user_input(raw_content);
            if cleaned.is_empty() {
                continue;
            }
            if first_user_text.is_none() {
                first_user_text = Some(cleaned.clone());
            }
            turns.push(DailyTurn {
                role: "user".to_string(),
                text: cleaned,
                timestamp: ts_str,
            });
        } else {
            let trimmed = raw_content.trim();
            if trimmed.is_empty() {
                continue;
            }
            // 同一轮连续出现多条简短过程播报时，保留较完整的后置总结以减少噪音
            if let Some(last) = turns.last_mut() {
                if last.role == "assistant" {
                    if trimmed.chars().count() >= last.text.chars().count() {
                        last.text = trimmed.to_string();
                        last.timestamp = ts_str;
                    } else if trimmed.chars().count() > 80 {
                        last.text.push_str("\n\n");
                        last.text.push_str(trimmed);
                        last.timestamp = ts_str;
                    }
                    continue;
                }
            }
            turns.push(DailyTurn {
                role: "assistant".to_string(),
                text: trimmed.to_string(),
                timestamp: ts_str,
            });
        }
    }

    if turns.is_empty() {
        return None;
    }

    let started_at = turns.first().map(|t| t.timestamp.clone()).unwrap_or_default();
    let updated_at = turns.last().map(|t| t.timestamp.clone()).unwrap_or_default();
    let char_count: usize = turns.iter().map(|t| t.text.chars().count()).sum();
    let title_seed = first_user_text
        .as_deref()
        .or_else(|| turns.first().map(|t| t.text.as_str()))
        .unwrap_or("反重力会话");
    let title = make_title_from_text(title_seed, "反重力会话");
    let preview_seed = turns
        .iter()
        .rev()
        .find(|t| t.role == "assistant")
        .or_else(|| turns.first())
        .map(|t| t.text.as_str())
        .unwrap_or("");

    Some(DailyConversation {
        id: format!("antigravity:{conv_id}"),
        source: ConversationSource::Antigravity,
        title,
        project_name: inferred_project.unwrap_or_else(|| "通用 / 未归类".to_string()),
        started_at,
        updated_at,
        turn_count: turns.len(),
        char_count,
        preview: truncate_chars(&preview_seed.replace(['\r', '\n'], " "), 120),
        turns,
    })
}

pub fn scan_brain_dir(brain_dir: &Path, start: NaiveDate, end: NaiveDate) -> Vec<DailyConversation> {
    let mut results = Vec::new();
    let Ok(entries) = fs::read_dir(brain_dir) else {
        return results;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let transcript = path
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if !transcript.is_file() {
            continue;
        }
        // 快速按文件修改时间跳过明显早于开始日期的会话
        if let Ok(meta) = fs::metadata(&transcript) {
            if let Ok(modified) = meta.modified() {
                let mod_date = DateTime::<Local>::from(modified).date_naive();
                if mod_date < start {
                    continue;
                }
            }
        }
        let conv_id = entry.file_name().to_string_lossy().to_string();
        if let Some(conv) = parse_transcript_file(&conv_id, &transcript, start, end) {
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
    fn extract_clean_user_request_tag() {
        let raw = "<USER_REQUEST>\n修复登录超时\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time: 123</ADDITIONAL_METADATA>";
        assert_eq!(clean_user_input(raw), "修复登录超时");
    }

    #[test]
    fn parse_antigravity_transcript_filters_date_and_infers_project() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp = std::env::temp_dir().join(format!("sw_agy_test_{stamp}.jsonl"));
        let sample = concat!(
            r#"{"type":"USER_INPUT","created_at":"2026-12-04T02:00:00Z","content":"<USER_REQUEST>完善 D:\\project\\show-worker 的日报功能</USER_REQUEST>"}"#,
            "\n",
            r#"{"type":"GENERIC","created_at":"2026-12-04T02:00:05Z","content":"tool output noise"}"#,
            "\n",
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-12-04T02:01:00Z","content":"已完成日报采集与隐私脱敏模块开发。","thinking":"internal thought"}"#,
            "\n"
        );
        fs::write(&tmp, sample).unwrap();

        let date = NaiveDate::from_ymd_opt(2026, 12, 4).unwrap();
        let parsed = parse_transcript_file("conv-1", &tmp, date, date).unwrap();
        let _ = fs::remove_file(&tmp);

        assert_eq!(parsed.source, ConversationSource::Antigravity);
        assert_eq!(parsed.project_name, "show-worker");
        assert_eq!(parsed.turns.len(), 2);
        assert_eq!(parsed.turns[0].text, r"完善 D:\project\show-worker 的日报功能");
        assert!(!parsed.turns[1].text.contains("internal thought"));
    }
}
