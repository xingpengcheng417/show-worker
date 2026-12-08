use super::{antigravity, claude, codex, generator, user_home_dir, ConversationSource};
use chrono::{DateTime, Duration, Local};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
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

fn format_reset_countdown_rfc3339(rfc3339: &str) -> Option<String> {
    let trimmed = rfc3339.trim();
    if trimmed.is_empty() {
        return None;
    }
    let dt = DateTime::parse_from_rfc3339(trimmed)
        .ok()?
        .with_timezone(&Local);
    let now = Local::now();
    if dt <= now {
        return Some("已重置".to_string());
    }
    let total_mins = (dt - now).num_minutes();
    let days = total_mins / (60 * 24);
    let hours = (total_mins % (60 * 24)) / 60;
    let mins = total_mins % 60;
    if days > 0 {
        Some(format!("{days}d {hours}h"))
    } else if hours > 0 {
        Some(format!("{hours}h {mins}m"))
    } else {
        Some(format!("{mins}m"))
    }
}

// 严格零凭据结构体：仅反序列化非敏感配额展示字段，自动忽略 token / email / device_profile
#[derive(Debug, Deserialize)]
struct ToolsAccountIndexItem {
    id: Option<String>,
    disabled: Option<bool>,
    last_used: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct ToolsAccountIndex {
    current_account_id: Option<String>,
    current_classic_account_id: Option<String>,
    current_ide_account_id: Option<String>,
    accounts: Option<Vec<ToolsAccountIndexItem>>,
}

#[derive(Debug, Deserialize)]
struct ToolsQuotaBucket {
    bucket_id: Option<String>,
    window: Option<String>,
    remaining_fraction: Option<f64>,
    reset_time: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ToolsQuotaGroup {
    display_name: Option<String>,
    buckets: Option<Vec<ToolsQuotaBucket>>,
}

#[derive(Debug, Deserialize)]
struct ToolsQuotaModel {
    name: Option<String>,
    percentage: Option<f64>,
    reset_time: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ToolsQuotaPayload {
    subscription_tier: Option<String>,
    last_updated: Option<i64>,
    quota_groups: Option<Vec<ToolsQuotaGroup>>,
    models: Option<Vec<ToolsQuotaModel>>,
}

#[derive(Debug, Deserialize)]
struct ToolsAccountQuotaOnlyFile {
    quota: Option<ToolsQuotaPayload>,
}

struct AntigravityToolsCachedQuota {
    tier: Option<String>,
    windows: Vec<QuotaWindow>,
    cached_at_hhmm: Option<String>,
}

fn load_antigravity_tools_quota_from_dir(base_dir: &Path) -> Option<AntigravityToolsCachedQuota> {
    let index_path = base_dir.join("accounts.json");
    let raw_index = fs::read_to_string(&index_path).ok()?;
    let index: ToolsAccountIndex = serde_json::from_str(&raw_index).ok()?;

    let active_id = index
        .current_account_id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| index.current_classic_account_id.filter(|s| !s.trim().is_empty()))
        .or_else(|| index.current_ide_account_id.filter(|s| !s.trim().is_empty()))
        .or_else(|| {
            index.accounts.as_ref().and_then(|list| {
                list.iter()
                    .filter(|a| !a.disabled.unwrap_or(false))
                    .max_by_key(|a| a.last_used.unwrap_or(0))
                    .and_then(|a| a.id.clone())
            })
        })?;

    let account_path = base_dir.join("accounts").join(format!("{active_id}.json"));
    let raw_acc = fs::read_to_string(&account_path).ok()?;
    let parsed: ToolsAccountQuotaOnlyFile = serde_json::from_str(&raw_acc).ok()?;
    let quota = parsed.quota?;

    let mut gemini_5h: Option<QuotaWindow> = None;
    let mut gemini_weekly: Option<QuotaWindow> = None;
    let mut claude_5h: Option<QuotaWindow> = None;
    let mut claude_weekly: Option<QuotaWindow> = None;

    if let Some(groups) = &quota.quota_groups {
        for group in groups {
            let group_name = group.display_name.as_deref().unwrap_or("").to_ascii_lowercase();
            let is_claude_group = group_name.contains("claude") || group_name.contains("gpt");
            let is_gemini_group = group_name.contains("gemini") && !group_name.contains("argon");

            for bucket in group.buckets.as_deref().unwrap_or(&[]) {
                let bid = bucket.bucket_id.as_deref().unwrap_or("").to_ascii_lowercase();
                let win = bucket.window.as_deref().unwrap_or("").to_ascii_lowercase();
                let Some(rem_frac) = bucket.remaining_fraction else {
                    continue;
                };
                let remaining_percent = (rem_frac * 100.0).clamp(0.0, 100.0);
                let used_percent = (100.0 - remaining_percent).clamp(0.0, 100.0);
                let resets_at = bucket
                    .reset_time
                    .as_deref()
                    .and_then(format_reset_countdown_rfc3339);

                if bid == "gemini-5h" || (is_gemini_group && win == "5h") {
                    gemini_5h = Some(QuotaWindow {
                        label: "Gemini 5h".to_string(),
                        used_percent,
                        remaining_percent,
                        resets_at,
                    });
                } else if bid == "gemini-weekly" || (is_gemini_group && win == "weekly") {
                    gemini_weekly = Some(QuotaWindow {
                        label: "Gemini 周".to_string(),
                        used_percent,
                        remaining_percent,
                        resets_at,
                    });
                } else if bid == "3p-5h" || (is_claude_group && win == "5h") {
                    claude_5h = Some(QuotaWindow {
                        label: "Claude 5h".to_string(),
                        used_percent,
                        remaining_percent,
                        resets_at,
                    });
                } else if bid == "3p-weekly" || (is_claude_group && win == "weekly") {
                    claude_weekly = Some(QuotaWindow {
                        label: "Claude 周".to_string(),
                        used_percent,
                        remaining_percent,
                        resets_at,
                    });
                }
            }
        }
    }

    let mut windows = Vec::new();
    for slot in [gemini_5h, claude_5h, gemini_weekly, claude_weekly] {
        if let Some(w) = slot {
            windows.push(w);
        }
    }

    // 兜底：旧版 Antigravity Tools 无 quota_groups 时，从 models 汇总 Gemini / Claude 最小剩余值
    if windows.is_empty() {
        if let Some(models) = &quota.models {
            let mut gem_min: Option<(f64, Option<String>)> = None;
            let mut claude_min: Option<(f64, Option<String>)> = None;
            for m in models {
                let name = m.name.as_deref().unwrap_or("").to_ascii_lowercase();
                let Some(pct) = m.percentage else { continue };
                let rem = pct.clamp(0.0, 100.0);
                let rst = m.reset_time.as_deref().and_then(format_reset_countdown_rfc3339);
                if name.contains("gemini") {
                    if gem_min.as_ref().map(|(p, _)| rem < *p).unwrap_or(true) {
                        gem_min = Some((rem, rst));
                    }
                } else if name.contains("claude") || name.contains("gpt") {
                    if claude_min.as_ref().map(|(p, _)| rem < *p).unwrap_or(true) {
                        claude_min = Some((rem, rst));
                    }
                }
            }
            if let Some((rem, rst)) = gem_min {
                windows.push(QuotaWindow {
                    label: "Gemini 限额".to_string(),
                    used_percent: (100.0 - rem).clamp(0.0, 100.0),
                    remaining_percent: rem,
                    resets_at: rst,
                });
            }
            if let Some((rem, rst)) = claude_min {
                windows.push(QuotaWindow {
                    label: "Claude/GPT".to_string(),
                    used_percent: (100.0 - rem).clamp(0.0, 100.0),
                    remaining_percent: rem,
                    resets_at: rst,
                });
            }
        }
    }

    if windows.is_empty() {
        return None;
    }

    let cached_at_hhmm = quota.last_updated.and_then(|ts| {
        let dt = DateTime::from_timestamp(ts, 0)?.with_timezone(&Local);
        if dt.date_naive() == Local::now().date_naive() {
            Some(dt.format("%H:%M").to_string())
        } else {
            Some(dt.format("%m-%d %H:%M").to_string())
        }
    });

    Some(AntigravityToolsCachedQuota {
        tier: quota.subscription_tier.filter(|s| !s.trim().is_empty()),
        windows,
        cached_at_hhmm,
    })
}

fn load_antigravity_tools_cached_quota() -> Option<AntigravityToolsCachedQuota> {
    let dir = user_home_dir()?.join(".antigravity_tools");
    if !dir.is_dir() {
        return None;
    }
    load_antigravity_tools_quota_from_dir(&dir)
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

    let cached_quota = load_antigravity_tools_cached_quota();
    let (plan_label, windows, note) = if let Some(cached) = cached_quota {
        let tier_label = cached.tier.unwrap_or_else(|| "已同步".to_string());
        let label = match &cached.cached_at_hhmm {
            Some(t) => format!("{tier_label} · {t}缓存"),
            None => format!("{tier_label} · 本地缓存"),
        };
        let detail_note = format!(
            "零凭据只读自 Antigravity Tools 本地配额缓存（近5h本地实测 {} / {}次）；如需最新百分比请在 Antigravity Tools 点一次刷新",
            five_h_fmt, five_hour_calls
        );
        (Some(label), cached.windows, Some(detail_note))
    } else {
        let five_h_note = format!(
            "近 5h 实测 {} ({}次) · 未检测到 Antigravity Tools 本地配额缓存，官方剩余百分比可在客户端「查看用量」查看",
            five_h_fmt, five_hour_calls
        );
        (
            Some(format!("近5h {} ({}次)", five_h_fmt, five_hour_calls)),
            Vec::new(),
            Some(five_h_note),
        )
    };

    ProviderQuotaInfo {
        source: ConversationSource::Antigravity,
        display_name: "Antigravity".to_string(),
        available: true,
        cli_ready: generator::detect_gemini_cli_path().is_some(),
        plan_label,
        windows,
        today_tokens,
        week_tokens,
        today_calls,
        top_models: top_models_from_map(model_map),
        updated_at: latest_ts,
        note,
    }
}

fn capitalize_first(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), c.as_str()),
        None => s.to_string(),
    }
}

fn rate_limits_has_windows(rl: &Value) -> bool {
    rl.pointer("/primary/used_percent")
        .and_then(Value::as_f64)
        .is_some()
        || rl
            .pointer("/secondary/used_percent")
            .and_then(Value::as_f64)
            .is_some()
}

struct CodexScannedQuota {
    plan_label: Option<String>,
    windows: Vec<QuotaWindow>,
    today_tokens: u64,
    week_tokens: u64,
    today_calls: usize,
    updated_at: Option<String>,
}

fn scan_codex_sessions_dir(
    sessions_root: &Path,
    today: chrono::NaiveDate,
) -> CodexScannedQuota {
    let week_start = today - Duration::days(6);

    // 收集所有近期 jsonl（按修改时间降序），找最新的有效 rate_limits 并汇总近 7 天用量
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in WalkDir::new(sessions_root).max_depth(5).into_iter().flatten() {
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

    let mut latest_rl_ms: Option<i64> = None;
    let mut latest_rl_display_ts: Option<String> = None;
    let mut fallback_plan: Option<(i64, String)> = None;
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

        let mut file_last_valid_rl: Option<(i64, String, Value)> = None;
        let mut prev_cumulative_tokens: Option<u64> = None;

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

            // 按单会话累计 total_token_usage 去重，避免 codex + premium 双 token_count 事件把单轮用量算两遍
            let cum_total = payload
                .pointer("/info/total_token_usage/total_tokens")
                .and_then(Value::as_u64);
            let is_duplicate_turn_snapshot =
                cum_total.is_some() && cum_total == prev_cumulative_tokens;
            if cum_total.is_some() {
                prev_cumulative_tokens = cum_total;
            }

            if !is_duplicate_turn_snapshot {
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
            }

            if let Some(rl) = payload.get("rate_limits") {
                if !rl.is_null() {
                    let ts_ms = line_dt.map(|dt| dt.timestamp_millis()).unwrap_or(0);
                    let display_ts = line_dt
                        .map(|dt| dt.format("%Y-%m-%d %H:%M:%S").to_string())
                        .unwrap_or_default();

                    if let Some(pt) = rl.get("plan_type").and_then(Value::as_str) {
                        if !pt.trim().is_empty()
                            && fallback_plan.as_ref().map(|(prev, _)| ts_ms >= *prev).unwrap_or(true)
                        {
                            fallback_plan = Some((ts_ms, capitalize_first(pt.trim())));
                        }
                    }

                    // 仅采纳包含真实 primary/secondary 百分比窗口的快照（跳过 primary/secondary 为 null 的 premium 附加事件）
                    if rate_limits_has_windows(rl) {
                        let is_codex_primary = rl
                            .get("limit_id")
                            .and_then(Value::as_str)
                            .map(|id| id.eq_ignore_ascii_case("codex"))
                            .unwrap_or(true);
                        let should_take = match &file_last_valid_rl {
                            None => true,
                            Some((prev_ms, _, prev_rl)) => {
                                let prev_is_codex = prev_rl
                                    .get("limit_id")
                                    .and_then(Value::as_str)
                                    .map(|id| id.eq_ignore_ascii_case("codex"))
                                    .unwrap_or(true);
                                if is_codex_primary || !prev_is_codex {
                                    ts_ms >= *prev_ms
                                } else {
                                    // 若已拿到同轮 codex 主配额，只有显著更新的时间戳才允许非 codex 覆盖
                                    ts_ms > *prev_ms + 5_000
                                }
                            }
                        };
                        if should_take {
                            file_last_valid_rl = Some((ts_ms, display_ts, rl.clone()));
                        }
                    }
                }
            }
        }

        if let Some((ts_ms, display_ts, rl)) = file_last_valid_rl {
            if latest_rl_ms.map(|prev| ts_ms > prev).unwrap_or(true) {
                latest_rl_ms = Some(ts_ms);
                latest_rl_display_ts = Some(display_ts);
                plan_label = rl
                    .get("plan_type")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| capitalize_first(s.trim()));
                windows.clear();
                for (key, default_label) in [("primary", "5小时窗口"), ("secondary", "7天窗口")] {
                    if let Some(w) = rl.get(key) {
                        if let Some(used) = w.get("used_percent").and_then(Value::as_f64) {
                            let win_mins =
                                w.get("window_minutes").and_then(Value::as_i64).unwrap_or(0);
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

    if plan_label.is_none() {
        plan_label = fallback_plan.map(|(_, p)| p);
    }

    CodexScannedQuota {
        plan_label,
        windows,
        today_tokens,
        week_tokens,
        today_calls,
        updated_at: latest_rl_display_ts,
    }
}

fn collect_codex_quota() -> ProviderQuotaInfo {
    let today = Local::now().date_naive();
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

    let scanned = scan_codex_sessions_dir(&sessions_root, today);

    ProviderQuotaInfo {
        source: ConversationSource::Codex,
        display_name: "Codex".to_string(),
        available: true,
        cli_ready,
        plan_label: scanned.plan_label,
        windows: scanned.windows,
        today_tokens: scanned.today_tokens,
        week_tokens: scanned.week_tokens,
        today_calls: scanned.today_calls,
        top_models: Vec::new(),
        updated_at: scanned.updated_at,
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
    let (ag, codex_q, claude_q) = std::thread::scope(|s| {
        let h_ag = s.spawn(collect_antigravity_quota);
        let h_codex = s.spawn(collect_codex_quota);
        let h_claude = s.spawn(collect_claude_quota);
        (
            h_ag.join().unwrap_or_else(|_| collect_antigravity_quota()),
            h_codex.join().unwrap_or_else(|_| collect_codex_quota()),
            h_claude.join().unwrap_or_else(|_| collect_claude_quota()),
        )
    });

    AllQuotasSummary {
        collected_at: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        providers: vec![ag, codex_q, claude_q],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn parse_antigravity_tools_quota_cache_reads_groups_without_tokens() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("sw_ag_tools_quota_{stamp}"));
        let acc_dir = root.join("accounts");
        fs::create_dir_all(&acc_dir).unwrap();

        fs::write(
            root.join("accounts.json"),
            r##"{"current_account_id":"acc-ultra","accounts":[{"id":"acc-ultra","disabled":false,"last_used":1796386533}]}"##,
        )
        .unwrap();

        fs::write(
            acc_dir.join("acc-ultra.json"),
            r##"{
              "id": "acc-ultra",
              "token": {"access_token": "should-never-be-read", "refresh_token": "ignored"},
              "quota": {
                "subscription_tier": "ULTRA",
                "last_updated": 1796386533,
                "quota_groups": [
                  {
                    "display_name": "Gemini Models",
                    "buckets": [
                      {"bucket_id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.95, "reset_time": "2099-12-11T00:55:36Z"},
                      {"bucket_id": "gemini-5h", "window": "5h", "remaining_fraction": 0.96, "reset_time": "2099-12-04T16:35:55Z"}
                    ]
                  },
                  {
                    "display_name": "Claude and GPT models",
                    "buckets": [
                      {"bucket_id": "3p-weekly", "window": "weekly", "remaining_fraction": 1.0, "reset_time": ""},
                      {"bucket_id": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": ""}
                    ]
                  }
                ]
              }
            }"##,
        )
        .unwrap();

        let parsed = load_antigravity_tools_quota_from_dir(&root).unwrap();
        let _ = fs::remove_dir_all(&root);

        assert_eq!(parsed.tier.as_deref(), Some("ULTRA"));
        assert_eq!(parsed.windows.len(), 4);
        assert_eq!(parsed.windows[0].label, "Gemini 5h");
        assert!((parsed.windows[0].remaining_percent - 96.0).abs() < 0.01);
        assert_eq!(parsed.windows[1].label, "Claude 5h");
        assert!((parsed.windows[1].remaining_percent - 100.0).abs() < 0.01);
        assert_eq!(parsed.windows[2].label, "Gemini 周");
        assert!((parsed.windows[2].remaining_percent - 95.0).abs() < 0.01);
        assert_eq!(parsed.windows[3].label, "Claude 周");
    }

    #[test]
    fn parse_codex_quota_ignores_null_premium_snapshot_and_dedupes_paired_token_counts() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("sw_codex_quota_{stamp}"));
        let day_dir = root.join("2026").join("12").join("08");
        fs::create_dir_all(&day_dir).unwrap();

        let now_local = Local::now();
        let today = now_local.date_naive();
        let ts1 = (now_local - Duration::seconds(2)).to_rfc3339();
        let ts2 = (now_local - Duration::seconds(1)).to_rfc3339();

        let sample_jsonl = format!(
            concat!(
                r#"{{"timestamp":"{ts1}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"total_tokens":132169}},"last_token_usage":{{"total_tokens":132169}}}},"rate_limits":{{"limit_id":"codex","primary":{{"used_percent":95.0,"window_minutes":300,"resets_at":1999999999}},"secondary":{{"used_percent":60.0,"window_minutes":10080,"resets_at":1999999999}},"plan_type":"plus"}}}}}}"#,
                "\n",
                r#"{{"timestamp":"{ts2}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"total_tokens":132169}},"last_token_usage":{{"total_tokens":132169}}}},"rate_limits":{{"limit_id":"premium","primary":null,"secondary":null,"plan_type":"plus"}}}}}}"#,
                "\n"
            ),
            ts1 = ts1,
            ts2 = ts2
        );
        fs::write(day_dir.join("rollout-test.jsonl"), sample_jsonl).unwrap();

        let scanned = scan_codex_sessions_dir(&root, today);
        let _ = fs::remove_dir_all(&root);

        assert_eq!(scanned.plan_label.as_deref(), Some("Plus"));
        assert_eq!(scanned.windows.len(), 2);
        assert_eq!(scanned.windows[0].label, "5小时窗口");
        assert!((scanned.windows[0].remaining_percent - 5.0).abs() < 0.01);
        assert_eq!(scanned.windows[1].label, "7天窗口");
        assert!((scanned.windows[1].remaining_percent - 40.0).abs() < 0.01);
        assert_eq!(scanned.today_tokens, 132169);
        assert_eq!(scanned.today_calls, 1);
    }
}
