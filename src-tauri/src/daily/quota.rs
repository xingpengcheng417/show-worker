use super::{antigravity, claude, codex, generator, ConversationSource};
use chrono::{DateTime, Duration, Local};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub label: String,
    pub used_percent: f64,
    pub remaining_percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageStat {
    pub model: String,
    pub total_tokens: u64,
    pub calls: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuotaInfo {
    pub source: ConversationSource,
    pub display_name: String,
    pub available: bool,
    pub cli_ready: bool,
    pub plan_label: Option<String>,
    pub windows: Vec<QuotaWindow>,
    pub today_tokens: u64,
    pub week_tokens: u64,
    pub today_calls: usize,
    pub top_models: Vec<ModelUsageStat>,
    pub updated_at: Option<String>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllQuotasSummary {
    pub collected_at: String,
    pub providers: Vec<ProviderQuotaInfo>,
}

fn format_reset_time(epoch_sec: i64) -> Option<String> {
    let dt = DateTime::from_timestamp(epoch_sec, 0)?.with_timezone(&Local);
    let now = Local::now();
    if dt <= now {
        return Some("即将重置".to_string());
    }
    let mins = (dt - now).num_minutes();
    if mins < 60 {
        Some(format!("约 {mins} 分钟后重置"))
    } else if dt.date_naive() == now.date_naive() {
        Some(format!("今日 {} 重置", dt.format("%H:%M")))
    } else {
        Some(format!("{} 重置", dt.format("%m-%d %H:%M")))
    }
}

fn top_models_from_map(map: HashMap<String, (u64, usize)>) -> Vec<ModelUsageStat> {
    let mut items: Vec<ModelUsageStat> = map
        .into_iter()
        .map(|(model, (total_tokens, calls))| ModelUsageStat {
            model,
            total_tokens,
            calls,
        })
        .collect();
    items.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens).then(b.calls.cmp(&a.calls)));
    items.truncate(3);
    items
}

fn collect_antigravity_quota() -> ProviderQuotaInfo {
    let now = Local::now();
    let today = now.date_naive();
    let five_hours_ago = now - Duration::hours(5);
    let week_start = today - Duration::days(6);

    let mut five_hour_tokens: u64 = 0;
    let mut five_hour_calls: usize = 0;
    let mut today_tokens: u64 = 0;
    let mut week_tokens: u64 = 0;
    let mut today_calls: usize = 0;
    let mut model_map: HashMap<String, (u64, usize)> = HashMap::new();
    let mut latest_ts: Option<String> = None;

    let Some(brain_dir) = antigravity::default_brain_dir() else {
        return ProviderQuotaInfo {
            source: ConversationSource::Antigravity,
            display_name: "Antigravity".to_string(),
            available: false,
            cli_ready: false,
            plan_label: None,
            windows: Vec::new(),
            today_tokens: 0,
            week_tokens: 0,
            today_calls: 0,
            top_models: Vec::new(),
            updated_at: None,
            note: Some("未找到本地目录".to_string()),
        };
    };

    if !brain_dir.is_dir() {
        return ProviderQuotaInfo {
            source: ConversationSource::Antigravity,
            display_name: "Antigravity".to_string(),
            available: false,
            cli_ready: false,
            plan_label: None,
            windows: Vec::new(),
            today_tokens: 0,
            week_tokens: 0,
            today_calls: 0,
            top_models: Vec::new(),
            updated_at: None,
            note: Some("未检测到本地对话目录".to_string()),
        };
    }

    if let Ok(entries) = fs::read_dir(&brain_dir) {
        for entry in entries.flatten() {
            let transcript = entry
                .path()
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            if !transcript.is_file() {
                continue;
            }
            if let Ok(meta) = fs::metadata(&transcript) {
                if let Ok(modified) = meta.modified() {
                    if DateTime::<Local>::from(modified).date_naive() < week_start {
                        continue;
                    }
                }
            }
            let Ok(file) = fs::File::open(&transcript) else {
                continue;
            };
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                if !line.contains("\"PLANNER_RESPONSE\"") {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if v.get("type").and_then(Value::as_str) != Some("PLANNER_RESPONSE") {
                    continue;
                }
                let Some(ts_str) = v.get("created_at").and_then(Value::as_str) else {
                    continue;
                };
                let Ok(dt) = DateTime::parse_from_rfc3339(ts_str) else {
                    continue;
                };
                let local_dt = dt.with_timezone(&Local);
                let d = local_dt.date_naive();
                if d < week_start {
                    continue;
                }

                let inp = v.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let out = v.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                let total = inp.saturating_add(out);
                week_tokens = week_tokens.saturating_add(total);
                if local_dt >= five_hours_ago {
                    five_hour_tokens = five_hour_tokens.saturating_add(total);
                    five_hour_calls += 1;
                }
                if d == today {
                    today_tokens = today_tokens.saturating_add(total);
                    today_calls += 1;
                }

                if let Some(model) = v.get("model").and_then(Value::as_str) {
                    if !model.is_empty() {
                        let e = model_map.entry(model.to_string()).or_insert((0, 0));
                        e.0 = e.0.saturating_add(total);
                        e.1 += 1;
                    }
                }

                let formatted = local_dt.format("%Y-%m-%d %H:%M:%S").to_string();
                if latest_ts.as_ref().map(|prev| formatted > *prev).unwrap_or(true) {
                    latest_ts = Some(formatted);
                }
            }
        }
    }

    let five_h_fmt = if five_hour_tokens >= 1_000_000 {
        format!("{:.2}M", five_hour_tokens as f64 / 1_000_000.0)
    } else if five_hour_tokens >= 1_000 {
        format!("{:.1}K", five_hour_tokens as f64 / 1_000.0)
    } else {
        five_hour_tokens.to_string()
    };
    let five_h_note = format!(
        "近 5h 实测 {} ({}次) · 官方剩余百分比仅在 Antigravity 客户端「查看用量」内实时下发",
        five_h_fmt, five_hour_calls
    );

    ProviderQuotaInfo {
        source: ConversationSource::Antigravity,
        display_name: "Antigravity".to_string(),
        available: true,
        cli_ready: generator::detect_gemini_cli_path().is_some(),
        plan_label: Some(format!("近5h {} ({}次)", five_h_fmt, five_hour_calls)),
        windows: Vec::new(),
        today_tokens,
        week_tokens,
        today_calls,
        top_models: top_models_from_map(model_map),
        updated_at: latest_ts,
        note: Some(five_h_note),
    }
}

fn collect_codex_quota() -> ProviderQuotaInfo {
    let today = Local::now().date_naive();
    let week_start = today - Duration::days(6);
    let cli_ready = generator::detect_codex_cli_path().is_some();

    let Some(codex_dir) = codex::default_codex_dir() else {
        return ProviderQuotaInfo {
            source: ConversationSource::Codex,
            display_name: "Codex".to_string(),
            available: false,
            cli_ready,
            plan_label: None,
            windows: Vec::new(),
            today_tokens: 0,
            week_tokens: 0,
            today_calls: 0,
            top_models: Vec::new(),
            updated_at: None,
            note: Some("未找到 ~/.codex 目录".to_string()),
        };
    };

    let sessions_root = codex_dir.join("sessions");
    if !sessions_root.is_dir() {
        return ProviderQuotaInfo {
            source: ConversationSource::Codex,
            display_name: "Codex".to_string(),
            available: cli_ready,
            cli_ready,
            plan_label: None,
            windows: Vec::new(),
            today_tokens: 0,
            week_tokens: 0,
            today_calls: 0,
            top_models: Vec::new(),
            updated_at: None,
            note: Some("尚无 Codex 会话日志".to_string()),
        };
    }

    // 收集所有近期 jsonl（按修改时间降序），找最新的 rate_limits 并汇总近 7 天用量
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in WalkDir::new(&sessions_root).max_depth(5).into_iter().flatten() {
        let p = entry.path();
        if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if let Ok(meta) = fs::metadata(p) {
            if let Ok(modified) = meta.modified() {
                files.push((modified, p.to_path_buf()));
            }
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));

    let mut latest_rl_ts: Option<String> = None;
    let mut plan_label: Option<String> = None;
    let mut windows: Vec<QuotaWindow> = Vec::new();
    let mut today_tokens: u64 = 0;
    let mut week_tokens: u64 = 0;
    let mut today_calls: usize = 0;

    for (idx, (modified, path)) in files.iter().enumerate() {
        let mod_date = DateTime::<Local>::from(*modified).date_naive();
        if idx > 25 && mod_date < week_start - Duration::days(1) {
            break;
        }

        let Ok(file) = fs::File::open(path) else {
            continue;
        };

        let mut file_last_rl: Option<(String, Value)> = None;

        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if !line.contains("\"token_count\"") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let Some(payload) = v.get("payload") else {
                continue;
            };
            if payload.get("type").and_then(Value::as_str) != Some("token_count") {
                continue;
            }

            let line_dt = v
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&Local));

            if let Some(dt) = line_dt {
                let d = dt.date_naive();
                if d >= week_start {
                    let last_total = payload
                        .pointer("/info/last_token_usage/total_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    week_tokens = week_tokens.saturating_add(last_total);
                    if d == today {
                        today_tokens = today_tokens.saturating_add(last_total);
                        if last_total > 0 {
                            today_calls += 1;
                        }
                    }
                }
            }

            if let Some(rl) = payload.get("rate_limits") {
                if !rl.is_null() {
                    let ts_key = line_dt
                        .map(|dt| dt.format("%Y-%m-%d %H:%M:%S").to_string())
                        .unwrap_or_default();
                    file_last_rl = Some((ts_key, rl.clone()));
                }
            }
        }

        if let Some((ts_key, rl)) = file_last_rl {
            if latest_rl_ts.as_ref().map(|prev| ts_key > *prev).unwrap_or(true) {
                latest_rl_ts = Some(ts_key);
                plan_label = rl
                    .get("plan_type")
                    .and_then(Value::as_str)
                    .map(|s| {
                        let mut c = s.chars();
                        match c.next() {
                            Some(first) => format!("{}{}", first.to_uppercase(), c.as_str()),
                            None => s.to_string(),
                        }
                    });
                windows.clear();
                for (key, default_label) in [("primary", "5小时窗口"), ("secondary", "7天窗口")] {
                    if let Some(w) = rl.get(key) {
                        if let Some(used) = w.get("used_percent").and_then(Value::as_f64) {
                            let win_mins = w.get("window_minutes").and_then(Value::as_i64).unwrap_or(0);
                            let label = if win_mins >= 1440 {
                                format!("{}天窗口", win_mins / 1440)
                            } else if win_mins >= 60 {
                                format!("{}小时窗口", win_mins / 60)
                            } else {
                                default_label.to_string()
                            };
                            let resets_at = w
                                .get("resets_at")
                                .and_then(Value::as_i64)
                                .and_then(format_reset_time);
                            let clamped = used.clamp(0.0, 100.0);
                            windows.push(QuotaWindow {
                                label,
                                used_percent: clamped,
                                remaining_percent: (100.0 - clamped).max(0.0),
                                resets_at,
                            });
                        }
                    }
                }
            }
        }
    }

    ProviderQuotaInfo {
        source: ConversationSource::Codex,
        display_name: "Codex".to_string(),
        available: true,
        cli_ready,
        plan_label,
        windows,
        today_tokens,
        week_tokens,
        today_calls,
        top_models: Vec::new(),
        updated_at: latest_rl_ts,
        note: if cli_ready {
            Some("官方窗口额度来自最新 Codex 会话快照；支持本地直连一键生成".to_string())
        } else {
            Some("官方窗口额度来自最新 Codex 会话快照".to_string())
        },
    }
}

fn collect_claude_quota() -> ProviderQuotaInfo {
    let today = Local::now().date_naive();
    let week_start = today - Duration::days(6);
    let cli_ready = generator::detect_claude_cli_path().is_some();

    let Some(claude_dir) = claude::default_claude_dir() else {
        return ProviderQuotaInfo {
            source: ConversationSource::Claude,
            display_name: "Claude".to_string(),
            available: cli_ready,
            cli_ready,
            plan_label: None,
            windows: Vec::new(),
            today_tokens: 0,
            week_tokens: 0,
            today_calls: 0,
            top_models: Vec::new(),
            updated_at: None,
            note: Some("未检测到 ~/.claude 目录".to_string()),
        };
    };

    let projects_dir = claude_dir.join("projects");
    let mut today_tokens: u64 = 0;
    let mut week_tokens: u64 = 0;
    let mut today_calls: usize = 0;
    let mut model_map: HashMap<String, (u64, usize)> = HashMap::new();
    let mut latest_ts: Option<String> = None;

    if projects_dir.is_dir() {
        for entry in WalkDir::new(&projects_dir).max_depth(3).into_iter().flatten() {
            let p = entry.path();
            if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            if let Ok(meta) = fs::metadata(p) {
                if let Ok(modified) = meta.modified() {
                    if DateTime::<Local>::from(modified).date_naive() < week_start {
                        continue;
                    }
                }
            }
            let Ok(file) = fs::File::open(p) else {
                continue;
            };
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                if !line.contains("\"usage\"") {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let Some(ts_str) = v.get("timestamp").and_then(Value::as_str) else {
                    continue;
                };
                let Ok(dt) = DateTime::parse_from_rfc3339(ts_str) else {
                    continue;
                };
                let local_dt = dt.with_timezone(&Local);
                let d = local_dt.date_naive();
                if d < week_start {
                    continue;
                }

                let Some(usage) = v.pointer("/message/usage") else {
                    continue;
                };
                let inp = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let cache_read = usage
                    .get("cache_read_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let cache_create = usage
                    .get("cache_creation_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let out = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                let total = inp
                    .saturating_add(cache_read)
                    .saturating_add(cache_create)
                    .saturating_add(out);
                if total == 0 {
                    continue;
                }

                week_tokens = week_tokens.saturating_add(total);
                if d == today {
                    today_tokens = today_tokens.saturating_add(total);
                    today_calls += 1;
                }

                if let Some(model) = v.pointer("/message/model").and_then(Value::as_str) {
                    let e = model_map.entry(model.to_string()).or_insert((0, 0));
                    e.0 = e.0.saturating_add(total);
                    e.1 += 1;
                }

                let formatted = local_dt.format("%Y-%m-%d %H:%M:%S").to_string();
                if latest_ts.as_ref().map(|prev| formatted > *prev).unwrap_or(true) {
                    latest_ts = Some(formatted);
                }
            }
        }
    }

    ProviderQuotaInfo {
        source: ConversationSource::Claude,
        display_name: "Claude".to_string(),
        available: cli_ready || projects_dir.is_dir(),
        cli_ready,
        plan_label: Some(if cli_ready {
            "CLI 已就绪".to_string()
        } else {
            "本地统计".to_string()
        }),
        windows: Vec::new(),
        today_tokens,
        week_tokens,
        today_calls,
        top_models: top_models_from_map(model_map),
        updated_at: latest_ts,
        note: Some(if projects_dir.is_dir() {
            "基于 Claude Code 本地会话统计 Token 消耗".to_string()
        } else if cli_ready {
            "已检测到 Claude CLI，支持一键生成日报；尚无本地对话记录".to_string()
        } else {
            "未检测到本地 Claude CLI 或对话目录".to_string()
        }),
    }
}

pub fn collect_all_quotas() -> AllQuotasSummary {
    AllQuotasSummary {
        collected_at: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        providers: vec![
            collect_antigravity_quota(),
            collect_codex_quota(),
            collect_claude_quota(),
        ],
    }
}
