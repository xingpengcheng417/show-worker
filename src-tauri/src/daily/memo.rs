use super::{truncate_chars, ConversationSource, DailyConversation, DailyTurn};
use chrono::{Local, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickMemoEntry {
    pub id: String,
    pub date: String,
    pub time: String,
    pub project_name: String,
    pub content: String,
}

fn quick_notes_dir(workspace_root: &Path) -> PathBuf {
    workspace_root.join("daily").join("quick-notes")
}

fn quick_note_file_path(workspace_root: &Path, date: &str) -> PathBuf {
    quick_notes_dir(workspace_root).join(format!("{date}-速记.md"))
}

fn parse_memo_line(date: &str, line_idx: usize, raw_line: &str) -> Option<QuickMemoEntry> {
    let trimmed = raw_line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('>') {
        return None;
    }
    let body = trimmed
        .strip_prefix("- [ ] ")
        .or_else(|| trimmed.strip_prefix("- [x] "))
        .or_else(|| trimmed.strip_prefix("- [X] "))
        .or_else(|| trimmed.strip_prefix("- "))
        .or_else(|| trimmed.strip_prefix("* "))
        .unwrap_or(trimmed)
        .trim();
    if body.is_empty() {
        return None;
    }

    let mut rest = body;
    let mut time = "记录".to_string();
    let mut project_name = "通用 / 未归类".to_string();

    // 解析形如 [14:30] [HES2] 事项内容
    if let Some(after_open) = rest.strip_prefix('[') {
        if let Some((first_tag, after_first)) = after_open.split_once(']') {
            let tag = first_tag.trim();
            if tag.len() == 5 && tag.as_bytes().get(2) == Some(&b':') {
                time = tag.to_string();
                rest = after_first.trim();
            }
        }
    }

    if let Some(after_open) = rest.strip_prefix('[') {
        if let Some((proj_tag, after_proj)) = after_open.split_once(']') {
            let p = proj_tag.trim();
            if !p.is_empty() {
                project_name = p.to_string();
                rest = after_proj.trim();
            }
        }
    }

    if rest.is_empty() {
        return None;
    }

    Some(QuickMemoEntry {
        id: format!("memo-{date}-{line_idx}"),
        date: date.to_string(),
        time,
        project_name,
        content: rest.to_string(),
    })
}

fn serialize_memos_markdown(date: &str, entries: &[QuickMemoEntry]) -> String {
    let mut out = format!("# 今日工作速记（{date}）\n\n");
    for item in entries {
        let proj = if item.project_name.trim().is_empty() {
            "通用 / 未归类"
        } else {
            item.project_name.trim()
        };
        let clean_content = item.content.replace(['\r', '\n'], " ").trim().to_string();
        if clean_content.is_empty() {
            continue;
        }
        out.push_str(&format!("- [{}] [{}] {}\n", item.time, proj, clean_content));
    }
    out
}

pub fn list_memos(workspace_root: &Path, date: &str) -> Result<Vec<QuickMemoEntry>, String> {
    let clean_date = date.trim();
    NaiveDate::parse_from_str(clean_date, "%Y-%m-%d")
        .map_err(|_| format!("无效的速记日期格式: {clean_date}"))?;
    let file_path = quick_note_file_path(workspace_root, clean_date);
    if !file_path.is_file() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&file_path).map_err(|e| format!("读取速记文件失败: {e}"))?;
    let mut entries = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        if let Some(entry) = parse_memo_line(clean_date, idx, line) {
            entries.push(entry);
        }
    }
    Ok(entries)
}

pub fn add_memo(
    workspace_root: &Path,
    date: &str,
    project_name: &str,
    content: &str,
) -> Result<Vec<QuickMemoEntry>, String> {
    let clean_content = content.replace(['\r', '\n'], " ").trim().to_string();
    if clean_content.is_empty() {
        return Err("速记内容不能为空".to_string());
    }
    let mut entries = list_memos(workspace_root, date)?;
    let now_hhmm = Local::now().format("%H:%M").to_string();
    let clean_proj = project_name
        .trim()
        .replace(['[', ']', '\r', '\n'], "")
        .trim()
        .to_string();
    let final_proj = if clean_proj.is_empty() {
        "通用 / 未归类".to_string()
    } else {
        clean_proj
    };

    entries.push(QuickMemoEntry {
        id: format!("memo-{date}-{}", entries.len() + 1),
        date: date.trim().to_string(),
        time: now_hhmm,
        project_name: final_proj,
        content: clean_content,
    });

    let dir = quick_notes_dir(workspace_root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建速记目录失败: {e}"))?;
    let file_path = quick_note_file_path(workspace_root, date.trim());
    let md = serialize_memos_markdown(date.trim(), &entries);
    fs::write(&file_path, md.as_bytes()).map_err(|e| format!("保存速记文件失败: {e}"))?;

    list_memos(workspace_root, date.trim())
}

pub fn delete_memo(
    workspace_root: &Path,
    date: &str,
    entry_id: &str,
) -> Result<Vec<QuickMemoEntry>, String> {
    let entries = list_memos(workspace_root, date)?;
    let filtered: Vec<QuickMemoEntry> = entries
        .into_iter()
        .filter(|e| e.id != entry_id)
        .collect();

    let file_path = quick_note_file_path(workspace_root, date.trim());
    if filtered.is_empty() {
        if file_path.is_file() {
            let _ = fs::remove_file(&file_path);
        }
        return Ok(Vec::new());
    }

    let md = serialize_memos_markdown(date.trim(), &filtered);
    fs::write(&file_path, md.as_bytes()).map_err(|e| format!("更新速记文件失败: {e}"))?;
    list_memos(workspace_root, date.trim())
}

pub fn scan_memos_as_conversations(
    workspace_root: Option<&Path>,
    start: NaiveDate,
    end: NaiveDate,
) -> (Vec<DailyConversation>, Option<String>) {
    let Some(root) = workspace_root else {
        return (Vec::new(), None);
    };
    let dir = quick_notes_dir(root);
    if !dir.is_dir() {
        return (Vec::new(), None);
    }

    let Ok(rd) = fs::read_dir(&dir) else {
        return (Vec::new(), None);
    };

    let mut grouped: BTreeMap<(String, String), Vec<QuickMemoEntry>> = BTreeMap::new();

    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(fname) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !fname.ends_with(".md") || fname.len() < 10 || !fname.is_char_boundary(10) {
            continue;
        }
        let date_prefix = &fname[..10];
        let Ok(d) = NaiveDate::parse_from_str(date_prefix, "%Y-%m-%d") else {
            continue;
        };
        if d < start || d > end {
            continue;
        }
        if let Ok(list) = list_memos(root, date_prefix) {
            for item in list {
                grouped
                    .entry((date_prefix.to_string(), item.project_name.clone()))
                    .or_default()
                    .push(item);
            }
        }
    }

    let mut out = Vec::new();
    for ((date_str, project_name), items) in grouped {
        if items.is_empty() {
            continue;
        }
        let first_time = items
            .first()
            .map(|i| {
                if i.time.len() == 5 {
                    format!("{date_str} {}:00", i.time)
                } else {
                    format!("{date_str} 09:00:00")
                }
            })
            .unwrap_or_else(|| format!("{date_str} 09:00:00"));
        let last_time = items
            .last()
            .map(|i| {
                if i.time.len() == 5 {
                    format!("{date_str} {}:00", i.time)
                } else {
                    format!("{date_str} 18:00:00")
                }
            })
            .unwrap_or_else(|| format!("{date_str} 18:00:00"));

        let latest_text = items.last().map(|i| i.content.as_str()).unwrap_or("");
        let lines: Vec<String> = items
            .iter()
            .map(|i| format!("- [{}] {}", i.time, i.content))
            .collect();
        let preview_joined: Vec<&str> = items.iter().take(4).map(|i| i.content.as_str()).collect();
        let body_text = format!(
            "【本人亲手记录的关键工作事实（最高优先级，必须逐条纳入该项目日报）】\n{}",
            lines.join("\n")
        );
        let char_count = body_text.chars().count();
        let proj_slug: String = project_name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();

        out.push(DailyConversation {
            id: format!("memo:{date_str}:{proj_slug}"),
            source: ConversationSource::Memo,
            title: truncate_chars(
                &format!("今日速记（{}条）：{}", items.len(), latest_text),
                48,
            ),
            project_name,
            started_at: first_time,
            updated_at: last_time.clone(),
            turn_count: items.len(),
            char_count,
            preview: truncate_chars(&preview_joined.join("；"), 130),
            turns: vec![DailyTurn {
                role: "user".to_string(),
                text: body_text,
                timestamp: last_time,
            }],
        });
    }

    (out, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn add_list_delete_and_scan_quick_memos_by_project() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let ws = std::env::temp_dir().join(format!("sw_memo_test_{stamp}"));
        fs::create_dir_all(&ws).unwrap();

        let after_first = add_memo(
            &ws,
            "2026-12-08",
            "HES2",
            "参加摩洛哥电表规约评审会，确认补召超时调整为 90s",
        )
        .unwrap();
        assert_eq!(after_first.len(), 1);
        assert_eq!(after_first[0].project_name, "HES2");

        let after_second = add_memo(&ws, "2026-12-08", "AMI", "协助现场排查网关离线重连").unwrap();
        assert_eq!(after_second.len(), 2);

        let d = NaiveDate::from_ymd_opt(2026, 12, 8).unwrap();
        let (convs, _) = scan_memos_as_conversations(Some(&ws), d, d);
        assert_eq!(convs.len(), 2);
        assert!(convs.iter().any(|c| c.project_name == "HES2" && c.source == ConversationSource::Memo));

        let id_to_del = after_second[0].id.clone();
        let remaining = delete_memo(&ws, "2026-12-08", &id_to_del).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].project_name, "AMI");

        let _ = fs::remove_dir_all(&ws);
    }
}
