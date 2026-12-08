use super::{
    infer_project_from_cwd, truncate_chars, user_home_dir, ConversationSource, DailyConversation,
    DailyTurn,
};
use chrono::NaiveDate;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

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
    if name.starts_with('.') {
        return true;
    }
    matches!(
        name.to_ascii_lowercase().as_str(),
        "node_modules"
            | "target"
            | "dist"
            | "build"
            | "release"
            | "venv"
            | "vendor"
            | "bin"
            | "obj"
            | "out"
            | "logs"
            | "coverage"
    )
}

fn collect_repos_recursive(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    seen: &mut HashSet<PathBuf>,
    repos: &mut Vec<PathBuf>,
) {
    // 一旦当前目录本身已是 Git 仓库，立即收录并剪枝返回，不再深入遍历其源码子目录
    if dir.join(".git").exists() {
        let canon = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        if seen.insert(canon.clone()) {
            repos.push(canon);
        }
        return;
    }

    if depth >= max_depth {
        return;
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if should_skip_dir_name(&name_str) {
            continue;
        }
        collect_repos_recursive(&entry.path(), depth + 1, max_depth, seen, repos);
    }
}

pub fn discover_git_repos(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut repos = Vec::new();
    let mut seen = HashSet::new();

    for root in roots {
        if !root.is_dir() {
            continue;
        }
        collect_repos_recursive(root, 0, 3, &mut seen, &mut repos);
    }

    repos
}

fn strip_git_config_value(raw: &str) -> String {
    let mut out = String::new();
    let mut in_quotes = false;
    let mut escaped = false;

    for ch in raw.trim().chars() {
        if escaped {
            out.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            in_quotes = !in_quotes;
            continue;
        }
        if !in_quotes && (ch == '#' || ch == ';') {
            break;
        }
        out.push(ch);
    }

    out.trim().to_string()
}

pub fn parse_git_config_user_section(content: &str) -> (Option<String>, Option<String>) {
    let mut in_user_section = false;
    let mut email: Option<String> = None;
    let mut name: Option<String> = None;

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        if trimmed.starts_with('[') {
            if let Some(end_bracket) = trimmed.find(']') {
                let section_header = trimmed[1..end_bracket].trim();
                in_user_section = section_header.eq_ignore_ascii_case("user");
            }
            continue;
        }
        if !in_user_section {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim();
            let val = strip_git_config_value(v);
            if val.is_empty() {
                continue;
            }
            if key.eq_ignore_ascii_case("email") {
                email = Some(val);
            } else if key.eq_ignore_ascii_case("name") {
                name = Some(val);
            }
        }
    }

    (email, name)
}

fn read_global_git_identity() -> (Option<String>, Option<String>) {
    let mut email: Option<String> = None;
    let mut name: Option<String> = None;

    if let Some(home) = user_home_dir() {
        for candidate in [
            home.join(".config").join("git").join("config"),
            home.join(".gitconfig"),
        ] {
            if let Ok(content) = fs::read_to_string(&candidate) {
                let (e, n) = parse_git_config_user_section(&content);
                if e.is_some() {
                    email = e;
                }
                if n.is_some() {
                    name = n;
                }
            }
        }
    }

    if email.is_none() && name.is_none() {
        let mut cmd_e = Command::new("git");
        #[cfg(target_os = "windows")]
        cmd_e.creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd_e.args(["config", "--global", "--get", "user.email"]).output() {
            if out.status.success() {
                let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !v.is_empty() {
                    email = Some(v);
                }
            }
        }
        let mut cmd_n = Command::new("git");
        #[cfg(target_os = "windows")]
        cmd_n.creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd_n.args(["config", "--global", "--get", "user.name"]).output() {
            if out.status.success() {
                let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !v.is_empty() {
                    name = Some(v);
                }
            }
        }
    }

    (email, name)
}

fn resolve_repo_git_dir(repo: &Path) -> Option<PathBuf> {
    let dot_git = repo.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    if dot_git.is_file() {
        let raw = fs::read_to_string(&dot_git).ok()?;
        for line in raw.lines() {
            if let Some(rest) = line.trim().strip_prefix("gitdir:") {
                let p = PathBuf::from(rest.trim());
                return Some(if p.is_absolute() { p } else { repo.join(p) });
            }
        }
    }
    None
}

fn resolve_repo_identity(
    repo: &Path,
    global_email: Option<&str>,
    global_name: Option<&str>,
) -> (Option<String>, Option<String>) {
    let mut email = global_email.map(ToOwned::to_owned);
    let mut name = global_name.map(ToOwned::to_owned);

    if let Some(git_dir) = resolve_repo_git_dir(repo) {
        let cfg_path = git_dir.join("config");
        if let Ok(content) = fs::read_to_string(cfg_path) {
            let (local_email, local_name) = parse_git_config_user_section(&content);
            if local_email.is_some() {
                email = local_email;
            }
            if local_name.is_some() {
                name = local_name;
            }
        }
    }

    (email, name)
}

#[derive(Debug)]
struct RawCommit {
    short_hash: String,
    timestamp: String,
    subject: String,
}

fn collect_repo_commits(
    repo: &Path,
    start: NaiveDate,
    end: NaiveDate,
    global_email: Option<&str>,
    global_name: Option<&str>,
) -> Option<DailyConversation> {
    let (my_email, my_name) = resolve_repo_identity(repo, global_email, global_name);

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

    let (global_email, global_name) = read_global_git_identity();
    let global_email_ref = global_email.as_deref();
    let global_name_ref = global_name.as_deref();

    let worker_count = repos.len().min(6).max(1);
    let next_idx = AtomicUsize::new(0);
    let collected: Mutex<Vec<DailyConversation>> = Mutex::new(Vec::new());

    std::thread::scope(|s| {
        for _ in 0..worker_count {
            s.spawn(|| {
                let mut local_batch = Vec::new();
                loop {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= repos.len() {
                        break;
                    }
                    if let Some(conv) = collect_repo_commits(
                        &repos[idx],
                        start,
                        end,
                        global_email_ref,
                        global_name_ref,
                    ) {
                        local_batch.push(conv);
                    }
                }
                if !local_batch.is_empty() {
                    if let Ok(mut guard) = collected.lock() {
                        guard.extend(local_batch);
                    }
                }
            });
        }
    });

    let mut out = collected.into_inner().unwrap_or_default();
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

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

    #[test]
    fn parse_git_config_extracts_user_name_and_email_without_spawning_git() {
        let sample = r#"
[core]
    repositoryformatversion = 0
[user]
    name = "Zhang San" ; inline comment
    email = zhangsan@company.com # trailing comment
[user "signing"]
    name = IgnoredSubSection
"#;
        let (email, name) = parse_git_config_user_section(sample);
        assert_eq!(email.as_deref(), Some("zhangsan@company.com"));
        assert_eq!(name.as_deref(), Some("Zhang San"));
    }

    #[test]
    fn discover_git_repos_prunes_nested_directories_inside_repo() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("sw_git_prune_test_{stamp}"));
        let parent_repo = root.join("parent-repo");
        let nested_fake = parent_repo.join("sub").join("nested-repo");
        fs::create_dir_all(parent_repo.join(".git")).unwrap();
        fs::create_dir_all(nested_fake.join(".git")).unwrap();

        let found = discover_git_repos(&[root.clone()]);
        let _ = fs::remove_dir_all(&root);

        assert_eq!(found.len(), 1);
    }
}
