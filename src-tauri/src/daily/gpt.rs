use super::{
    infer_project_from_text, make_title_from_text, truncate_chars, ConversationSource,
    DailyConversation, DailyTurn,
};
use chrono::{DateTime, Local, NaiveDate};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeGptTurnInput {
    pub role: String,
    pub text: String,
    pub timestamp: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeGptConversationInput {
    pub id: String,
    pub title: Option<String>,
    pub project_name: Option<String>,
    pub updated_at: Option<String>,
    pub turns: Vec<BridgeGptTurnInput>,
}

fn load_all_stored(store_path: &Path) -> Vec<DailyConversation> {
    let Ok(raw) = fs::read_to_string(store_path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<DailyConversation>>(&raw).unwrap_or_default()
}

fn write_all_stored(store_path: &Path, items: &[DailyConversation]) -> Result<(), String> {
    if let Some(parent) = store_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 ChatGPT 同步缓存目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(items)
        .map_err(|e| format!("序列化 ChatGPT 对话失败: {e}"))?;
    let tmp = store_path.with_extension("json.tmp");
    fs::write(&tmp, json.as_bytes()).map_err(|e| format!("写入临时文件失败: {e}"))?;
    fs::rename(&tmp, store_path).map_err(|e| format!("保存 ChatGPT 缓存失败: {e}"))?;
    Ok(())
}

pub fn upsert_conversations(
    store_path: &Path,
    incoming: Vec<DailyConversation>,
) -> Result<usize, String> {
    let mut existing = load_all_stored(store_path);
    let mut index: HashMap<String, usize> = existing
        .iter()
        .enumerate()
        .map(|(i, c)| (c.id.clone(), i))
        .collect();

    let count = incoming.len();
    for conv in incoming {
        if let Some(&pos) = index.get(&conv.id) {
            existing[pos] = conv;
        } else {
            index.insert(conv.id.clone(), existing.len());
            existing.push(conv);
        }
    }
    existing.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    write_all_stored(store_path, &existing)?;
    Ok(count)
}

pub fn delete_conversation(store_path: &Path, id: &str) -> Result<bool, String> {
    let mut existing = load_all_stored(store_path);
    let before = existing.len();
    existing.retain(|c| c.id != id);
    if existing.len() == before {
        return Ok(false);
    }
    write_all_stored(store_path, &existing)?;
    Ok(true)
}

pub fn normalize_bridge_inputs(inputs: Vec<BridgeGptConversationInput>) -> Vec<DailyConversation> {
    let now_str = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let mut out = Vec::new();
    for item in inputs {
        let turns: Vec<DailyTurn> = item
            .turns
            .into_iter()
            .filter_map(|t| {
                let text = t.text.trim().to_string();
                if text.is_empty() {
                    return None;
                }
                let role = if t.role.eq_ignore_ascii_case("user") {
                    "user".to_string()
                } else {
                    "assistant".to_string()
                };
                let ts = normalize_timestamp(t.timestamp.as_deref(), item.updated_at.as_deref(), &now_str);
                Some(DailyTurn {
                    role,
                    text,
                    timestamp: ts,
                })
            })
            .collect();
        if turns.is_empty() {
            continue;
        }
        let started_at = turns.first().map(|t| t.timestamp.clone()).unwrap_or_else(|| now_str.clone());
        let updated_at = normalize_timestamp(item.updated_at.as_deref(), turns.last().map(|t| t.timestamp.as_str()), &now_str);
        let char_count: usize = turns.iter().map(|t| t.text.chars().count()).sum();
        let title = item
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 46))
            .unwrap_or_else(|| make_title_from_text(&turns[0].text, "ChatGPT 对话"));
        let project_name = item
            .project_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| turns.iter().find_map(|t| infer_project_from_text(&t.text)))
            .unwrap_or_else(|| "ChatGPT / 未归类".to_string());
        let preview_seed = turns
            .iter()
            .rev()
            .find(|t| t.role == "assistant")
            .or_else(|| turns.first())
            .map(|t| t.text.as_str())
            .unwrap_or("");
        let clean_id = if item.id.starts_with("chatgpt:") {
            item.id
        } else {
            format!("chatgpt:{}", item.id)
        };
        out.push(DailyConversation {
            id: clean_id,
            source: ConversationSource::Chatgpt,
            title,
            project_name,
            started_at,
            updated_at,
            turn_count: turns.len(),
            char_count,
            preview: truncate_chars(&preview_seed.replace(['\r', '\n'], " "), 120),
            turns,
        });
    }
    out
}

fn normalize_timestamp(primary: Option<&str>, secondary: Option<&str>, fallback: &str) -> String {
    for cand in [primary, secondary].into_iter().flatten() {
        let trimmed = cand.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
            return dt.with_timezone(&Local).format("%Y-%m-%d %H:%M:%S").to_string();
        }
        if let Ok(sec) = trimmed.parse::<f64>() {
            if let Some(dt) = DateTime::from_timestamp(sec as i64, 0) {
                return dt.with_timezone(&Local).format("%Y-%m-%d %H:%M:%S").to_string();
            }
        }
        if trimmed.len() >= 10 && NaiveDate::parse_from_str(&trimmed[..10], "%Y-%m-%d").is_ok() {
            if trimmed.len() == 10 {
                return format!("{trimmed} 12:00:00");
            }
            return trimmed.to_string();
        }
    }
    fallback.to_string()
}

pub fn add_manual_note(
    store_path: &Path,
    title: &str,
    project_name: &str,
    date: &str,
    content: &str,
) -> Result<DailyConversation, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("粘贴的 ChatGPT 内容不能为空".to_string());
    }
    let parsed_date = NaiveDate::parse_from_str(date.trim(), "%Y-%m-%d")
        .unwrap_or_else(|_| Local::now().date_naive());
    let now_time = Local::now().format("%H:%M:%S").to_string();
    let ts = format!("{} {now_time}", parsed_date.format("%Y-%m-%d"));
    let id = format!(
        "chatgpt:manual-{}",
        Local::now().timestamp_millis()
    );
    let final_title = if title.trim().is_empty() {
        make_title_from_text(trimmed, "ChatGPT 桌面端摘录")
    } else {
        truncate_chars(title.trim(), 46)
    };
    let final_project = if project_name.trim().is_empty() {
        infer_project_from_text(trimmed).unwrap_or_else(|| "ChatGPT / 未归类".to_string())
    } else {
        project_name.trim().to_string()
    };

    let conv = DailyConversation {
        id,
        source: ConversationSource::Chatgpt,
        title: final_title,
        project_name: final_project,
        started_at: ts.clone(),
        updated_at: ts.clone(),
        turn_count: 1,
        char_count: trimmed.chars().count(),
        preview: truncate_chars(&trimmed.replace(['\r', '\n'], " "), 120),
        turns: vec![DailyTurn {
            role: "user".to_string(),
            text: trimmed.to_string(),
            timestamp: ts,
        }],
    };
    upsert_conversations(store_path, vec![conv.clone()])?;
    Ok(conv)
}

/// 解析 ChatGPT 官方导出的 conversations.json
pub fn parse_chatgpt_export_json(raw: &str) -> Result<Vec<DailyConversation>, String> {
    let list: Vec<Value> =
        serde_json::from_str(raw).map_err(|e| format!("解析 conversations.json 失败: {e}"))?;
    let mut results = Vec::new();

    for (idx, item) in list.iter().enumerate() {
        let conv_id = item
            .get("id")
            .or_else(|| item.get("conversation_id"))
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(|| format!("export-{idx}"));
        let title_raw = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("ChatGPT 对话");
        let conv_ts = item
            .get("update_time")
            .or_else(|| item.get("create_time"))
            .and_then(Value::as_f64)
            .and_then(|sec| DateTime::from_timestamp(sec as i64, 0))
            .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M:%S").to_string())
            .unwrap_or_else(|| Local::now().format("%Y-%m-%d %H:%M:%S").to_string());

        let mut raw_turns: Vec<(f64, DailyTurn)> = Vec::new();
        if let Some(mapping) = item.get("mapping").and_then(Value::as_object) {
            for node in mapping.values() {
                let Some(msg) = node.get("message") else {
                    continue;
                };
                if msg.is_null() {
                    continue;
                }
                let role = msg
                    .pointer("/author/role")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if role != "user" && role != "assistant" {
                    continue;
                }
                let mut text_parts = Vec::new();
                if let Some(parts) = msg.pointer("/content/parts").and_then(Value::as_array) {
                    for p in parts {
                        if let Some(s) = p.as_str() {
                            let st = s.trim();
                            if !st.is_empty() {
                                text_parts.push(st.to_string());
                            }
                        }
                    }
                }
                if text_parts.is_empty() {
                    continue;
                }
                let ct = msg.get("create_time").and_then(Value::as_f64).unwrap_or(0.0);
                let ts_str = if ct > 0.0 {
                    DateTime::from_timestamp(ct as i64, 0)
                        .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M:%S").to_string())
                        .unwrap_or_else(|| conv_ts.clone())
                } else {
                    conv_ts.clone()
                };
                raw_turns.push((
                    ct,
                    DailyTurn {
                        role: role.to_string(),
                        text: text_parts.join("\n"),
                        timestamp: ts_str,
                    },
                ));
            }
        }

        if raw_turns.is_empty() {
            continue;
        }
        raw_turns.sort_by(|a, b| a.0.total_cmp(&b.0));
        let turns: Vec<DailyTurn> = raw_turns.into_iter().map(|(_, t)| t).collect();
        let started_at = turns.first().map(|t| t.timestamp.clone()).unwrap_or_else(|| conv_ts.clone());
        let updated_at = turns.last().map(|t| t.timestamp.clone()).unwrap_or(conv_ts);
        let char_count: usize = turns.iter().map(|t| t.text.chars().count()).sum();
        let project_name = turns
            .iter()
            .find_map(|t| infer_project_from_text(&t.text))
            .unwrap_or_else(|| "ChatGPT / 未归类".to_string());
        let preview_seed = turns
            .iter()
            .rev()
            .find(|t| t.role == "assistant")
            .or_else(|| turns.first())
            .map(|t| t.text.as_str())
            .unwrap_or("");

        results.push(DailyConversation {
            id: format!("chatgpt:{conv_id}"),
            source: ConversationSource::Chatgpt,
            title: truncate_chars(title_raw.trim(), 46),
            project_name,
            started_at,
            updated_at,
            turn_count: turns.len(),
            char_count,
            preview: truncate_chars(&preview_seed.replace(['\r', '\n'], " "), 120),
            turns,
        });
    }

    Ok(results)
}

pub fn import_chatgpt_export_file(store_path: &Path, json_path: &Path) -> Result<usize, String> {
    let raw = fs::read_to_string(json_path)
        .map_err(|e| format!("读取导出文件失败 ({}): {e}", json_path.display()))?;
    let parsed = parse_chatgpt_export_json(&raw)?;
    upsert_conversations(store_path, parsed)
}

pub fn scan_stored(
    store_path: &Path,
    start: NaiveDate,
    end: NaiveDate,
) -> (Vec<DailyConversation>, Option<String>) {
    let all = load_all_stored(store_path);
    if all.is_empty() {
        return (
            Vec::new(),
            Some("可通过伴侣插件从同账号 chatgpt.com 同步桌面端记录，或直接粘贴/导入 conversations.json".to_string()),
        );
    }

    let mut matched = Vec::new();
    for mut conv in all {
        let filtered_turns: Vec<DailyTurn> = conv
            .turns
            .iter()
            .filter(|t| {
                t.timestamp
                    .get(..10)
                    .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
                    .map(|d| d >= start && d <= end)
                    .unwrap_or(false)
            })
            .cloned()
            .collect();

        if !filtered_turns.is_empty() {
            conv.turn_count = filtered_turns.len();
            conv.char_count = filtered_turns.iter().map(|t| t.text.chars().count()).sum();
            conv.started_at = filtered_turns[0].timestamp.clone();
            conv.updated_at = filtered_turns
                .last()
                .map(|t| t.timestamp.clone())
                .unwrap_or(conv.updated_at);
            conv.turns = filtered_turns;
            matched.push(conv);
        } else if let Some(d) = conv
            .updated_at
            .get(..10)
            .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
        {
            if d >= start && d <= end {
                matched.push(conv);
            }
        }
    }

    (matched, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_chatgpt_export_conversations_json() {
        let json = r#"[
          {
            "id": "gpt-1",
            "title": "PostgreSQL 分区表调优",
            "create_time": 1796350000,
            "update_time": 1796350200,
            "mapping": {
              "n1": {
                "message": {
                  "author": { "role": "user" },
                  "create_time": 1796350000,
                  "content": { "parts": ["如何优化 D:\\project\\HES2 的月分区表查询？"] }
                }
              },
              "n2": {
                "message": {
                  "author": { "role": "assistant" },
                  "create_time": 1796350100,
                  "content": { "parts": ["建议在分区键与设备号上建组合索引，并开启分区裁剪。"] }
                }
              }
            }
          }
        ]"#;
        let parsed = parse_chatgpt_export_json(json).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].project_name, "HES2");
        assert_eq!(parsed[0].turns.len(), 2);
        assert_eq!(parsed[0].turns[0].role, "user");
        assert_eq!(parsed[0].turns[1].role, "assistant");
    }
}
