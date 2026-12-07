use super::{
    infer_project_from_cwd, truncate_chars, user_home_dir, ConversationSource, DailyConversation,
    DailyTurn,
};
use chrono::NaiveDate;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use walkdir::WalkDir;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn new_git_cmd(repo: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

pub fn default_git_scan_roots() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        candidates.push(PathBuf::from(r"D:\project"));
        candidates.push(PathBuf::from(r"D:\projects"));
        candidates.push(PathBuf::from(r"C:\project"));
        candidates.push(PathBuf::from(r"C:\projects"));
    }
    if let Some(home) = user_home_dir() {
        for name in ["project", "projects", "workspace", "repos", "code"] {
            candidates.push(home.join(name));
        }
    }

    let mut existing = Vec::new();
    let mut seen = HashSet::new();
    for p in candidates {
        if p.is_dir() {
            let canon = std::fs::canonicalize(&p).unwrap_or(p);
            if seen.insert(canon.clone()) {
                existing.push(canon);
            }
        }
    }
    existing
}

fn should_skip_dir_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | "release"
            | ".venv"
            | "venv"
            | "vendor"
            | ".idea"
            | ".vscode"
    )
}

pub fn discover_git_repos(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut repos = Vec::new();
    let mut seen = HashSet::new();

    for root in roots {
        if !root.is_dir() {
            continue;
        }
        if root.join(".git").exists() {
            let canon = std::fs::canonicalize(root).unwrap_or_else(|_| root.clone());
            if seen.insert(canon.clone()) {
                repos.push(canon);
            }
            continue;
        }

        let walker = WalkDir::new(root)
            .max_depth(3)
            .follow_links(false)
            .into_iter()
            .filter_entry(|entry| {
                if entry.depth() == 0 {
                    return true;
                }
                if entry.file_type().is_dir() {
                    let name = entry.file_name().to_string_lossy();
                    return !should_skip_dir_name(&name);
                }
                false
            });

        for entry in walker.flatten() {
            let path = entry.path();
            if path.is_dir() && path.join(".git").exists() {
                let canon = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
                if seen.insert(canon.clone()) {
                    repos.push(canon);
                }
            }
        }
    }

    repos
}

fn read_git_config_value(repo: &Path, key: &str) -> Option<String> {
    let out = new_git_cmd(repo).args(["config", "--get", key]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let val = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if val.is_empty() {
        None
    } else {
        Some(val)
    }
}

#[derive(Debug)]
struct RawCommit {
    short_hash: String,
    timestamp: String,
    subject: String,
}

fn collect_repo_commits(repo: &Path, start: NaiveDate, end: NaiveDate) -> Option<DailyConversation> {
    let my_email = read_git_config_value(repo, "user.email");
    let my_name = read_git_config_value(repo, "user.name");

    let since_arg = format!("{} 00:00:00", start.format("%Y-%m-%d"));
    let until_arg = format!("{} 23:59:59", end.format("%Y-%m-%d"));

    let out = new_git_cmd(repo)
        .args([
            "log",
            "--all",
            "--no-merges",
            &format!("--since={since_arg}"),
            &format!("--until={until_arg}"),
            "--date=format:%Y-%m-%d %H:%M:%S",
            "--pretty=format:%h%x1f%ad%x1f%an%x1f%ae%x1f%s",
        ])
        .output()
        .ok()?;

    if !out.status.success() {
        return None;
    }

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut commits: Vec<RawCommit> = Vec::new();
    let mut seen_hashes = HashSet::new();

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.split('\x1f').collect();
        if parts.len() < 5 {
            continue;
        }
        let short_hash = parts[0].trim();
        let timestamp = parts[1].trim();
        let author_name = parts[2].trim();
        let author_email = parts[3].trim();
        let subject = parts[4].trim();

        if subject.is_empty() {
            continue;
        }

        // 双校验：确保提交本地日期严格落在 [start, end] 内
        if let Some(date_part) = timestamp.split_whitespace().next() {
            if let Ok(d) = NaiveDate::parse_from_str(date_part, "%Y-%m-%d") {
                if d < start || d > end {
                    continue;
                }
            }
        }

        // 仅保留当前开发者本人的提交（避免 git pull 拉下来的同事提交混入个人日报）
        if my_email.is_some() || my_name.is_some() {
            let email_match = my_email
                .as_deref()
                .map(|e| e.eq_ignore_ascii_case(author_email))
                .unwrap_or(false);
            let name_match = my_name
                .as_deref()
                .map(|n| n.eq_ignore_ascii_case(author_name))
                .unwrap_or(false);
            if !email_match && !name_match {
                continue;
            }
        }

        if seen_hashes.insert(short_hash.to_string()) {
            commits.push(RawCommit {
                short_hash: short_hash.to_string(),
                timestamp: timestamp.to_string(),
                subject: subject.to_string(),
            });
        }
    }

    if commits.is_empty() {
        return None;
    }

    // 按时间升序整理
    commits.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));

    let repo_display = repo.to_string_lossy().to_string();
    let project_name = infer_project_from_cwd(&repo_display).unwrap_or_else(|| {
        repo.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "通用 / 未归类".to_string())
    });

    let started_at = commits.first().map(|c| c.timestamp.clone()).unwrap_or_default();
    let updated_at = commits.last().map(|c| c.timestamp.clone()).unwrap_or_default();
    let latest_subject = commits.last().map(|c| c.subject.as_str()).unwrap_or("");

    let mut summary_lines = Vec::with_capacity(commits.len());
    let mut preview_parts = Vec::new();
    for c in &commits {
        let hhmm = c
            .timestamp
            .get(11..16)
            .unwrap_or(c.timestamp.as_str());
        summary_lines.push(format!("- [{}] ({}) {}", hhmm, c.short_hash, c.subject));
        if preview_parts.len() < 4 {
            preview_parts.push(c.subject.clone());
        }
    }

    let body_text = format!(
        "本机 Git 仓库实际提交记录（共 {} 次提交）：\n{}",
        commits.len(),
        summary_lines.join("\n")
    );
    let char_count = body_text.chars().count();
    let repo_id: String = repo_display
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '_' })
        .collect();

    Some(DailyConversation {
        id: format!("git:{repo_id}:{}", start.format("%Y%m%d")),
        source: ConversationSource::Git,
        title: truncate_chars(
            &format!("Git 提交（{}条）：{}", commits.len(), latest_subject),
            48,
        ),
        project_name,
        started_at,
        updated_at: updated_at.clone(),
        turn_count: commits.len(),
        char_count,
        preview: truncate_chars(&preview_parts.join("；"), 130),
        turns: vec![DailyTurn {
            role: "assistant".to_string(),
            text: body_text,
            timestamp: updated_at,
        }],
    })
}

pub fn scan_with_roots(
    start: NaiveDate,
    end: NaiveDate,
    custom_roots: Option<&[String]>,
) -> (Vec<DailyConversation>, Option<String>) {
    let roots: Vec<PathBuf> = match custom_roots {
        Some(list) => {
            let parsed: Vec<PathBuf> = list
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .filter(|p| p.is_dir())
                .collect();
            if parsed.is_empty() && list.is_empty() {
                default_git_scan_roots()
            } else {
                parsed
            }
        }
        None => default_git_scan_roots(),
    };

    if roots.is_empty() {
        return (
            Vec::new(),
            Some("未检测到默认代码目录，可在日报设置中添加本地 Git 仓库根目录".to_string()),
        );
    }

    let repos = discover_git_repos(&roots);
    if repos.is_empty() {
        return (
            Vec::new(),
            Some("所选目录下未扫描到 .git 仓库".to_string()),
        );
    }

    let mut out = Vec::new();
    for repo in &repos {
        if let Some(conv) = collect_repo_commits(repo, start, end) {
            out.push(conv);
        }
    }

    let note = if out.is_empty() {
        Some(format!("已扫描 {} 个本地仓库，所选日期暂无本人提交", repos.len()))
    } else {
        None
    };
    (out, note)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Local;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn scan_git_repo_collects_own_commits_and_ignores_others() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("sw_git_scan_test_{stamp}"));
        let repo = root.join("HES2").join("web");
        fs::create_dir_all(&repo).unwrap();

        let init_ok = new_git_cmd(&repo).arg("init").output();
        let Ok(out) = init_ok else {
            let _ = fs::remove_dir_all(&root);
            return;
        };
        if !out.status.success() {
            let _ = fs::remove_dir_all(&root);
            return;
        }

        let _ = new_git_cmd(&repo).args(["config", "user.name", "MeDev"]).output();
        let _ = new_git_cmd(&repo)
            .args(["config", "user.email", "me@example.com"])
            .output();

        fs::write(repo.join("a.txt"), "1").unwrap();
        let _ = new_git_cmd(&repo).args(["add", "a.txt"]).output();
        let _ = new_git_cmd(&repo)
            .args(["commit", "-m", "feat(vee): 补充月度规则联动重算"])
            .output();

        // 模拟同事的提交，确认不会被混入本人日报
        fs::write(repo.join("b.txt"), "2").unwrap();
        let _ = new_git_cmd(&repo).args(["add", "b.txt"]).output();
        let _ = new_git_cmd(&repo)
            .args([
                "-c",
                "user.name=Coworker",
                "-c",
                "user.email=other@example.com",
                "commit",
                "-m",
                "chore: 同事提交不应进入我的日报",
            ])
            .output();

        let today = Local::now().date_naive();
        let root_str = root.to_string_lossy().to_string();
        let (items, _) = scan_with_roots(today, today, Some(&[root_str]));
        let _ = fs::remove_dir_all(&root);

        assert_eq!(items.len(), 1);
        assert_eq!(items[0].source, ConversationSource::Git);
        assert_eq!(items[0].project_name, "HES2");
        assert_eq!(items[0].turn_count, 1);
        assert!(items[0].turns[0].text.contains("补充月度规则联动重算"));
        assert!(!items[0].turns[0].text.contains("同事提交"));
    }
}
