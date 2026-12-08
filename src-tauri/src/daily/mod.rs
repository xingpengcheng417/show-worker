pub mod antigravity;
pub mod bridge;
pub mod claude;
pub mod codex;
pub mod generator;
pub mod git_commits;
pub mod gpt;
pub mod im_webhook;
pub mod insights;
pub mod memo;
pub mod quota;
pub mod sanitizer;

use chrono::{Local, NaiveDate};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConversationSource {
    Antigravity,
    Codex,
    Claude,
    Chatgpt,
    Git,
    Memo,
}

impl ConversationSource {
    pub fn display_label(self) -> &'static str {
        match self {
            Self::Antigravity => "Antigravity",
            Self::Codex => "Codex",
            Self::Claude => "Claude",
            Self::Chatgpt => "ChatGPT",
            Self::Git => "Git",
            Self::Memo => "今日速记",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyTurn {
    pub role: String,
    pub text: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyConversation {
    pub id: String,
    pub source: ConversationSource,
    pub title: String,
    pub project_name: String,
    pub started_at: String,
    pub updated_at: String,
    pub turn_count: usize,
    pub char_count: usize,
    pub preview: String,
    pub turns: Vec<DailyTurn>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceScanStat {
    pub source: ConversationSource,
    pub count: usize,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyScanResult {
    pub start_date: String,
    pub end_date: String,
    pub conversations: Vec<DailyConversation>,
    pub stats: Vec<SourceScanStat>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub mask_secrets: bool,
    #[serde(default = "default_true")]
    pub mask_internal_ips: bool,
    #[serde(default = "default_true")]
    pub mask_contacts: bool,
    #[serde(default)]
    pub custom_keywords: Vec<String>,
}

fn default_true() -> bool {
    true
}

impl Default for RedactionConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            mask_secrets: true,
            mask_internal_ips: true,
            mask_contacts: true,
            custom_keywords: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionBreakdown {
    pub category: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildDailyPromptPayload {
    pub date_label: String,
    pub template_id: String,
    pub max_chars: usize,
    pub custom_instruction: Option<String>,
    pub redaction: RedactionConfig,
    pub conversations: Vec<DailyConversation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyPromptResult {
    pub prompt: String,
    pub char_count: usize,
    pub project_count: usize,
    pub conversation_count: usize,
    pub total_redactions: usize,
    pub redaction_breakdown: Vec<RedactionBreakdown>,
    pub truncated: bool,
}

pub fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

pub fn parse_date_range(
    start_date: &str,
    end_date: &str,
) -> Result<(NaiveDate, NaiveDate), String> {
    let start = NaiveDate::parse_from_str(start_date.trim(), "%Y-%m-%d")
        .map_err(|_| format!("无效的开始日期格式（应为 YYYY-MM-DD）: {start_date}"))?;
    let end = NaiveDate::parse_from_str(end_date.trim(), "%Y-%m-%d")
        .map_err(|_| format!("无效的结束日期格式（应为 YYYY-MM-DD）: {end_date}"))?;
    if start > end {
        return Ok((end, start));
    }
    Ok((start, end))
}

pub fn today_local_str() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub fn truncate_chars(input: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut iter = input.chars();
    let collected: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

pub fn make_title_from_text(text: &str, fallback: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("```"))
        .unwrap_or(fallback);
    let cleaned = line.trim_start_matches(['#', '-', '*', '>', ' ']).trim();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        truncate_chars(cleaned, 46)
    }
}

pub fn infer_project_from_text(text: &str) -> Option<String> {
    use regex::Regex;
    use std::sync::OnceLock;

    static WIN_PROJ_RE: OnceLock<Regex> = OnceLock::new();
    static UNIX_PROJ_RE: OnceLock<Regex> = OnceLock::new();

    let win_re = WIN_PROJ_RE.get_or_init(|| {
        Regex::new(r#"(?i)[A-Za-z]:\\(?:[^\\:*?"<>|\r\n]+\\)*?(?:project|projects|workspace|repos|eclipse-workspace)\\([^\\/\s`"'<>()]+)"#)
            .expect("valid win project regex")
    });
    let unix_re = UNIX_PROJ_RE.get_or_init(|| {
        Regex::new(r#"(?i)/(?:project|projects|workspace|repos|code)/([^\\/\s`"'<>()]+)"#)
            .expect("valid unix project regex")
    });

    let skip = [
        "src",
        "docs",
        "node_modules",
        "target",
        "dist",
        "release",
        "scripts",
        "temp",
        "tmp",
        "base",
    ];

    for cap in win_re.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            let name = m.as_str().trim_matches(['.', ',', ':', ';']);
            if !name.is_empty() && !skip.contains(&name.to_ascii_lowercase().as_str()) {
                return Some(name.to_string());
            }
        }
    }
    for cap in unix_re.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            let name = m.as_str().trim_matches(['.', ',', ':', ';']);
            if !name.is_empty() && !skip.contains(&name.to_ascii_lowercase().as_str()) {
                return Some(name.to_string());
            }
        }
    }
    None
}

pub fn infer_project_from_cwd(cwd: &str) -> Option<String> {
    let trimmed = cwd.trim().trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return None;
    }
    let parts: Vec<&str> = trimmed
        .split(['\\', '/'])
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.ends_with(':'))
        .collect();
    if parts.is_empty() {
        return None;
    }

    let is_generic_leaf = |lower: &str| {
        matches!(
            lower,
            "web"
                | "backend"
                | "frontend"
                | "server"
                | "client"
                | "app"
                | "src"
                | "base"
                | "api"
                | "ui"
                | "admin"
                | "portal"
        )
    };
    let is_root_container = |lower: &str| {
        matches!(
            lower,
            "users"
                | "desktop"
                | "documents"
                | "home"
                | "workspace"
                | "project"
                | "projects"
                | "repos"
                | "code"
                | "templates"
                | "person"
                | "chatgpt"
        )
    };

    for seg in parts.iter().rev() {
        let lower = seg.to_ascii_lowercase();
        if is_generic_leaf(&lower) {
            continue;
        }
        if is_root_container(&lower) {
            return None;
        }
        return Some((*seg).to_string());
    }
    None
}

pub fn scan_all_sources(
    start_date: &str,
    end_date: &str,
    sources: &[ConversationSource],
    gpt_store_path: &std::path::Path,
    git_roots: Option<&[String]>,
    workspace_root: Option<&std::path::Path>,
) -> Result<DailyScanResult, String> {
    let (start, end) = parse_date_range(start_date, end_date)?;
    let include = |target: ConversationSource| sources.is_empty() || sources.contains(&target);

    let mut all = Vec::new();
    let mut stats = Vec::new();

    let want_memo = sources.contains(&ConversationSource::Memo);
    let want_ag = include(ConversationSource::Antigravity);
    let want_codex = include(ConversationSource::Codex);
    let want_claude = include(ConversationSource::Claude);
    let want_git = sources.contains(&ConversationSource::Git);
    let want_gpt = sources.contains(&ConversationSource::Chatgpt);

    // 多数据源并发扫描，总耗时取决于最慢的单个源而非所有源串行累加
    let (memo_res, ag_res, codex_res, claude_res, git_res, gpt_res) = std::thread::scope(|s| {
        let h_memo = want_memo
            .then(|| s.spawn(move || memo::scan_memos_as_conversations(workspace_root, start, end)));
        let h_ag = want_ag.then(|| s.spawn(move || antigravity::scan_default(start, end)));
        let h_codex = want_codex.then(|| s.spawn(move || codex::scan_default(start, end)));
        let h_claude = want_claude.then(|| s.spawn(move || claude::scan_default(start, end)));
        let h_git =
            want_git.then(|| s.spawn(move || git_commits::scan_with_roots(start, end, git_roots)));
        let h_gpt =
            want_gpt.then(|| s.spawn(move || gpt::scan_stored(gpt_store_path, start, end)));

        (
            h_memo.and_then(|h| h.join().ok()),
            h_ag.and_then(|h| h.join().ok()),
            h_codex.and_then(|h| h.join().ok()),
            h_claude.and_then(|h| h.join().ok()),
            h_git.and_then(|h| h.join().ok()),
            h_gpt.and_then(|h| h.join().ok()),
        )
    });

    for (src, res) in [
        (ConversationSource::Memo, memo_res),
        (ConversationSource::Antigravity, ag_res),
        (ConversationSource::Codex, codex_res),
        (ConversationSource::Claude, claude_res),
        (ConversationSource::Git, git_res),
        (ConversationSource::Chatgpt, gpt_res),
    ] {
        if let Some((items, note)) = res {
            stats.push(SourceScanStat {
                source: src,
                count: items.len(),
                note,
            });
            all.extend(items);
        }
    }

    all.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

    Ok(DailyScanResult {
        start_date: start.format("%Y-%m-%d").to_string(),
        end_date: end.format("%Y-%m-%d").to_string(),
        conversations: all,
        stats,
    })
}

#[cfg(test)]
mod tests {
    use super::infer_project_from_cwd;

    #[test]
    fn infer_project_from_cwd_merges_generic_subfolders() {
        assert_eq!(
            infer_project_from_cwd(r"D:\project\HES2\web").as_deref(),
            Some("HES2")
        );
        assert_eq!(
            infer_project_from_cwd(r"D:\project\eclipse-workspace\base").as_deref(),
            Some("eclipse-workspace")
        );
        assert_eq!(
            infer_project_from_cwd(r"D:\project\eco-hes").as_deref(),
            Some("eco-hes")
        );
        assert_eq!(
            infer_project_from_cwd(r"C:\Users\79235\Documents\ChatGPT\vpn").as_deref(),
            Some("vpn")
        );
    }
}
