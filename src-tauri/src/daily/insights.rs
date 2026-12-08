use super::{git_commits, memo, parse_date_range};
use crate::storage::normalize_path_str;
use chrono::{Datelike, Duration, Local, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveReportItem {
    pub file_name: String,
    pub file_path: String,
    /// "daily" | "weekly" | "monthly"
    pub kind: String,
    pub date_label: String,
    pub start_date: String,
    pub end_date: String,
    pub char_count: usize,
    pub covered_by_weekly: bool,
    pub markdown: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarDayActivity {
    pub date: String,
    pub is_weekday: bool,
    pub has_daily_report: bool,
    pub daily_report_path: Option<String>,
    pub daily_char_count: usize,
    pub delivered_items: usize,
    pub memo_count: usize,
    pub git_commit_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEffortStat {
    pub project_name: String,
    pub report_days: usize,
    pub delivered_items: usize,
    pub git_commits: usize,
    pub memo_items: usize,
    pub score: usize,
    pub share_percent: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityInsightsSummary {
    pub start_date: String,
    pub end_date: String,
    pub total_report_days: usize,
    pub weekly_report_count: usize,
    pub missing_workdays: Vec<String>,
    pub calendar_days: Vec<CalendarDayActivity>,
    pub project_efforts: Vec<ProjectEffortStat>,
}

fn parse_archive_filename_dates(fname: &str) -> Option<(NaiveDate, NaiveDate, String)> {
    let stem = fname.strip_suffix(".md")?;
    // 1. 范围型：2026-12-01_2026-12-05-周报.md
    if stem.len() >= 21 && stem.is_char_boundary(10) && stem.is_char_boundary(11) && stem.is_char_boundary(21) {
        let sep = &stem[10..11];
        if sep == "_" || sep == "~" {
            if let (Ok(s), Ok(e)) = (
                NaiveDate::parse_from_str(&stem[..10], "%Y-%m-%d"),
                NaiveDate::parse_from_str(&stem[11..21], "%Y-%m-%d"),
            ) {
                return Some((s, e, stem[..21].to_string()));
            }
        }
    }
    // 2. 单日型：2026-12-04-日报.md
    if stem.len() >= 10 && stem.is_char_boundary(10) {
        if let Ok(d) = NaiveDate::parse_from_str(&stem[..10], "%Y-%m-%d") {
            return Some((d, d, stem[..10].to_string()));
        }
    }
    // 3. 月份型：2026-12-月报.md
    if stem.len() >= 7 && stem.is_char_boundary(7) {
        let ym = &stem[..7];
        let parts: Vec<&str> = ym.split('-').collect();
        if parts.len() == 2 {
            if let (Ok(y), Ok(m)) = (parts[0].parse::<i32>(), parts[1].parse::<u32>()) {
                if let Some(first) = NaiveDate::from_ymd_opt(y, m, 1) {
                    let next_month = if m == 12 {
                        NaiveDate::from_ymd_opt(y + 1, 1, 1)
                    } else {
                        NaiveDate::from_ymd_opt(y, m + 1, 1)
                    };
                    if let Some(nm) = next_month {
                        let last = nm - Duration::days(1);
                        return Some((first, last, ym.to_string()));
                    }
                }
            }
        }
    }
    None
}

pub fn load_period_archives(
    workspace_root: &Path,
    start_date: &str,
    end_date: &str,
) -> Result<Vec<ArchiveReportItem>, String> {
    let (start, end) = parse_date_range(start_date, end_date)?;
    let mut weekly_ranges: Vec<(NaiveDate, NaiveDate)> = Vec::new();
    let mut items: Vec<ArchiveReportItem> = Vec::new();

    for (folder, kind) in [("weekly", "weekly"), ("daily", "daily")] {
        let dir = workspace_root.join(folder);
        if !dir.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let Some(fname) = p.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !fname.ends_with(".md") {
                continue;
            }
            let Some((f_start, f_end, label)) = parse_archive_filename_dates(fname) else {
                continue;
            };
            // 与查询区间存在交集即纳入
            if f_end < start || f_start > end {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&p) else {
                continue;
            };
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                continue;
            }
            if kind == "weekly" {
                weekly_ranges.push((f_start, f_end));
            }
            items.push(ArchiveReportItem {
                file_name: fname.to_string(),
                file_path: normalize_path_str(&p),
                kind: kind.to_string(),
                date_label: label,
                start_date: f_start.format("%Y-%m-%d").to_string(),
                end_date: f_end.format("%Y-%m-%d").to_string(),
                char_count: trimmed.chars().count(),
                covered_by_weekly: false,
                markdown: trimmed,
            });
        }
    }

    for item in &mut items {
        if item.kind == "daily" {
            if let Ok(d) = NaiveDate::parse_from_str(&item.start_date, "%Y-%m-%d") {
                item.covered_by_weekly = weekly_ranges
                    .iter()
                    .any(|(ws, we)| d >= *ws && d <= *we);
            }
        }
    }

    items.sort_by(|a, b| {
        a.start_date
            .cmp(&b.start_date)
            .then_with(|| b.kind.cmp(&a.kind))
    });
    Ok(items)
}

/// 解析一篇已归档日报中的 `## 项目名` 与对应条目数量
pub fn extract_report_project_bullets(markdown: &str) -> Vec<(String, usize)> {
    let mut map: BTreeMap<String, usize> = BTreeMap::new();
    let mut current_project: Option<String> = None;

    for raw_line in markdown.lines() {
        let trimmed = raw_line.trim();
        if let Some(h2) = trimmed.strip_prefix("## ") {
            let proj = h2.trim().trim_matches('*').trim().to_string();
            if !proj.is_empty() {
                map.entry(proj.clone()).or_insert(0);
                current_project = Some(proj);
            }
            continue;
        }
        if trimmed.starts_with("# ") {
            continue;
        }
        if trimmed.starts_with("- ") || trimmed.starts_with("* ") {
            if let Some(proj) = &current_project {
                *map.entry(proj.clone()).or_insert(0) += 1;
            } else {
                *map.entry("通用 / 未归类".to_string()).or_insert(0) += 1;
            }
        }
    }

    map.into_iter().collect()
}

fn is_excluded(project: &str, excluded_lower: &HashSet<String>) -> bool {
    excluded_lower.contains(&project.trim().to_ascii_lowercase())
}

pub fn collect_activity_insights(
    workspace_root: &Path,
    calendar_days_back: i64,
    effort_start_date: &str,
    effort_end_date: &str,
    excluded_projects: &[String],
    git_roots: Option<&[String]>,
) -> Result<ActivityInsightsSummary, String> {
    let today = Local::now().date_naive();
    let cal_days = calendar_days_back.clamp(28, 120);
    let cal_start = today - Duration::days(cal_days - 1);
    let (eff_start, eff_end) = parse_date_range(effort_start_date, effort_end_date)?;

    let excluded_lower: HashSet<String> = excluded_projects
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    // 1. 读取 daily/ 下所有日报
    let mut daily_by_date: HashMap<NaiveDate, (String, usize, usize, Vec<(String, usize)>)> =
        HashMap::new();
    let daily_dir = workspace_root.join("daily");
    if daily_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&daily_dir) {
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
                let Some((d, _, _)) = parse_archive_filename_dates(fname) else {
                    continue;
                };
                if d < cal_start.min(eff_start) || d > today.max(eff_end) {
                    continue;
                }
                if let Ok(raw) = fs::read_to_string(&p) {
                    let trimmed = raw.trim();
                    if !trimmed.is_empty() {
                        let proj_bullets = extract_report_project_bullets(trimmed);
                        let total_bullets: usize = proj_bullets.iter().map(|(_, c)| *c).sum();
                        daily_by_date.insert(
                            d,
                            (
                                normalize_path_str(&p),
                                trimmed.chars().count(),
                                total_bullets,
                                proj_bullets,
                            ),
                        );
                    }
                }
            }
        }
    }

    // 2. 统计区间内周报数量
    let mut weekly_report_count = 0usize;
    let weekly_dir = workspace_root.join("weekly");
    if weekly_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&weekly_dir) {
            for entry in entries.flatten() {
                if let Some(fname) = entry.path().file_name().and_then(|n| n.to_str()) {
                    if fname.ends_with(".md") {
                        if let Some((ws, we, _)) = parse_archive_filename_dates(fname) {
                            if we >= eff_start && ws <= eff_end {
                                weekly_report_count += 1;
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. 统计速记与本人 Git 提交（按日期和按项目）
    let query_min = cal_start.min(eff_start);
    let query_max = today.max(eff_end);
    let (memo_convs, _) =
        memo::scan_memos_as_conversations(Some(workspace_root), query_min, query_max);
    let (git_convs, _) = git_commits::scan_with_roots(query_min, query_max, git_roots);

    let mut memo_by_date: HashMap<NaiveDate, usize> = HashMap::new();
    let mut git_by_date: HashMap<NaiveDate, usize> = HashMap::new();

    #[derive(Default)]
    struct ProjAcc {
        report_days: usize,
        delivered_items: usize,
        git_commits: usize,
        memo_items: usize,
    }
    let mut proj_map: HashMap<String, ProjAcc> = HashMap::new();

    for (&d, (_, _, _, proj_bullets)) in &daily_by_date {
        if d >= eff_start && d <= eff_end {
            for (proj, count) in proj_bullets {
                if is_excluded(proj, &excluded_lower) {
                    continue;
                }
                let acc = proj_map.entry(proj.clone()).or_default();
                acc.report_days += 1;
                acc.delivered_items += *count;
            }
        }
    }

    for mc in &memo_convs {
        if let Some(d_str) = mc.started_at.get(..10) {
            if let Ok(d) = NaiveDate::parse_from_str(d_str, "%Y-%m-%d") {
                *memo_by_date.entry(d).or_insert(0) += mc.turn_count;
                if d >= eff_start
                    && d <= eff_end
                    && !is_excluded(&mc.project_name, &excluded_lower)
                {
                    proj_map
                        .entry(mc.project_name.clone())
                        .or_default()
                        .memo_items += mc.turn_count;
                }
            }
        }
    }

    for gc in &git_convs {
        // Git 聚合卡片里的每一行 `- [HH:MM] (hash) subject` 对应当日提交；started_at..updated_at 覆盖区间
        for turn in &gc.turns {
            for line in turn.text.lines() {
                if line.trim_start().starts_with("- [") {
                    if let Some(d_str) = gc.updated_at.get(..10) {
                        if let Ok(d) = NaiveDate::parse_from_str(d_str, "%Y-%m-%d") {
                            *git_by_date.entry(d).or_insert(0) += 1;
                        }
                    }
                }
            }
        }
        if let Some(d_str) = gc.updated_at.get(..10) {
            if let Ok(d) = NaiveDate::parse_from_str(d_str, "%Y-%m-%d") {
                if d >= eff_start
                    && d <= eff_end
                    && !is_excluded(&gc.project_name, &excluded_lower)
                {
                    proj_map
                        .entry(gc.project_name.clone())
                        .or_default()
                        .git_commits += gc.turn_count;
                }
            }
        }
    }

    // 4. 构建逐日热力图数据与漏写工作日提醒
    let mut calendar_days = Vec::new();
    let mut missing_workdays = Vec::new();
    let mut total_report_days = 0usize;

    let mut cur = cal_start;
    while cur <= today {
        let d_str = cur.format("%Y-%m-%d").to_string();
        let is_weekday = cur.weekday().number_from_monday() <= 5;
        let memo_cnt = memo_by_date.get(&cur).copied().unwrap_or(0);
        let git_cnt = git_by_date.get(&cur).copied().unwrap_or(0);

        if let Some((path, chars, items, _)) = daily_by_date.get(&cur) {
            if cur >= eff_start && cur <= eff_end {
                total_report_days += 1;
            }
            calendar_days.push(CalendarDayActivity {
                date: d_str,
                is_weekday,
                has_daily_report: true,
                daily_report_path: Some(path.clone()),
                daily_char_count: *chars,
                delivered_items: *items,
                memo_count: memo_cnt,
                git_commit_count: git_cnt,
            });
        } else {
            if is_weekday && cur < today && cur >= eff_start && cur <= eff_end {
                missing_workdays.push(d_str.clone());
            }
            calendar_days.push(CalendarDayActivity {
                date: d_str,
                is_weekday,
                has_daily_report: false,
                daily_report_path: None,
                daily_char_count: 0,
                delivered_items: 0,
                memo_count: memo_cnt,
                git_commit_count: git_cnt,
            });
        }
        cur += Duration::days(1);
    }

    // 5. 计算各项目综合精力得分与占比
    let mut efforts: Vec<ProjectEffortStat> = proj_map
        .into_iter()
        .map(|(project_name, acc)| {
            let score = acc.delivered_items * 3
                + acc.report_days * 2
                + acc.git_commits * 2
                + acc.memo_items * 3;
            ProjectEffortStat {
                project_name,
                report_days: acc.report_days,
                delivered_items: acc.delivered_items,
                git_commits: acc.git_commits,
                memo_items: acc.memo_items,
                score: score.max(1),
                share_percent: 0.0,
            }
        })
        .collect();

    efforts.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.project_name.cmp(&b.project_name)));
    let total_score: usize = efforts.iter().map(|e| e.score).sum();
    if total_score > 0 {
        for item in &mut efforts {
            item.share_percent = ((item.score as f64 * 1000.0) / total_score as f64).round() / 10.0;
        }
    }

    Ok(ActivityInsightsSummary {
        start_date: eff_start.format("%Y-%m-%d").to_string(),
        end_date: eff_end.format("%Y-%m-%d").to_string(),
        total_report_days,
        weekly_report_count,
        missing_workdays,
        calendar_days,
        project_efforts: efforts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn extract_project_bullets_and_detect_weekly_coverage() {
        let md = "# 工作日报（2026-12-04）\n\n## HES2\n- 完成月度规则重算\n- 优化仪表盘慢查询\n\n## 摩洛哥项目\n- 确认规约超时阈值\n";
        let stats = extract_report_project_bullets(md);
        assert_eq!(
            stats,
            vec![
                ("HES2".to_string(), 2),
                ("摩洛哥项目".to_string(), 1),
            ]
        );

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let ws = std::env::temp_dir().join(format!("sw_insights_test_{stamp}"));
        fs::create_dir_all(ws.join("daily")).unwrap();
        fs::create_dir_all(ws.join("weekly")).unwrap();

        fs::write(ws.join("daily").join("2026-12-03-日报.md"), md).unwrap();
        fs::write(ws.join("daily").join("2026-12-08-日报.md"), md).unwrap();
        fs::write(
            ws.join("weekly").join("2026-12-01_2026-12-05-周报.md"),
            "# 工作周报\n\n## HES2\n- 本周核心交付\n",
        )
        .unwrap();

        let archives = load_period_archives(&ws, "2026-12-01", "2026-12-10").unwrap();
        let _ = fs::remove_dir_all(&ws);

        assert_eq!(archives.len(), 3);
        let d03 = archives.iter().find(|a| a.date_label == "2026-12-03").unwrap();
        let d08 = archives.iter().find(|a| a.date_label == "2026-12-08").unwrap();
        assert!(d03.covered_by_weekly);
        assert!(!d08.covered_by_weekly);
    }
}
