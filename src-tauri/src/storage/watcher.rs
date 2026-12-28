use super::{normalize_path_str, now_millis};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

const IGNORED_DIRS: &[&str] = &[".git", "node_modules", "target", "dist", ".DS_Store"];
const SELF_WRITE_SUPPRESS_MS: u64 = 1_800;
const SELF_WRITE_RETENTION_MS: u64 = 10_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFsChangeBatch {
    pub workspace_root: String,
    pub modified_uris: Vec<String>,
    pub removed_uris: Vec<String>,
    pub tree_changed: bool,
    pub timestamp: u64,
}

#[derive(Default)]
pub struct WorkspaceWatcherRuntime {
    pub watched_root: Option<PathBuf>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    watcher: Option<notify::RecommendedWatcher>,
    pub recent_self_writes: Arc<Mutex<HashMap<String, u64>>>,
}

pub type SharedWorkspaceWatcher = Arc<Mutex<WorkspaceWatcherRuntime>>;

pub fn new_shared_watcher() -> SharedWorkspaceWatcher {
    Arc::new(Mutex::new(WorkspaceWatcherRuntime::default()))
}

pub fn canonical_key(path: &Path) -> String {
    let normalized = normalize_path_str(path).replace('\\', "/");
    #[cfg(target_os = "windows")]
    {
        normalized.to_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        normalized
    }
}

pub fn record_self_write(state: &SharedWorkspaceWatcher, path: &Path) {
    let Ok(rt) = state.lock() else {
        return;
    };
    let Ok(mut map) = rt.recent_self_writes.lock() else {
        return;
    };
    let now_ms = now_millis();
    map.retain(|_, ts| now_ms.saturating_sub(*ts) <= SELF_WRITE_RETENTION_MS);
    map.insert(canonical_key(path), now_ms);
    if let Ok(canon) = fs::canonicalize(path) {
        map.insert(canonical_key(&canon), now_ms);
    }
}

pub fn is_recent_self_write(map: &HashMap<String, u64>, key: &str, now_ms: u64) -> bool {
    map.get(key)
        .map(|ts| now_ms.saturating_sub(*ts) <= SELF_WRITE_SUPPRESS_MS)
        .unwrap_or(false)
}

pub fn is_markdown_path(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("md" | "markdown" | "mdx")
    )
}

pub fn should_ignore_path(root: &Path, path: &Path) -> bool {
    let rel = path.strip_prefix(root).unwrap_or(path);
    for comp in rel.components() {
        if let Component::Normal(os) = comp {
            let s = os.to_string_lossy();
            if IGNORED_DIRS.contains(&s.as_ref()) {
                return true;
            }
        }
    }
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if name.starts_with('.') || name.to_ascii_lowercase().ends_with(".tmp") {
            return true;
        }
    }
    false
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn start_watcher_with_callback<F>(
    root: &Path,
    recent_self_writes: Arc<Mutex<HashMap<String, u64>>>,
    on_batch: F,
) -> Result<notify::RecommendedWatcher, String>
where
    F: Fn(WorkspaceFsChangeBatch) + Send + 'static,
{
    use notify::{event::ModifyKind, Event, EventKind, RecursiveMode, Watcher};
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    let canonical_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let root_str = normalize_path_str(&canonical_root);
    let (tx, rx) = mpsc::channel::<Event>();

    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        if let Ok(event) = res {
            let _ = tx.send(event);
        }
    })
    .map_err(|e| format!("初始化目录监听器失败: {e}"))?;

    watcher
        .watch(&canonical_root, RecursiveMode::Recursive)
        .map_err(|e| format!("监听工作区目录失败: {e}"))?;

    let root_for_thread = canonical_root.clone();
    thread::spawn(move || {
        let debounce = Duration::from_millis(250);
        let max_window = Duration::from_millis(800);

        while let Ok(first) = rx.recv() {
            let mut events = vec![first];
            let started = Instant::now();
            loop {
                let elapsed = started.elapsed();
                if elapsed >= max_window {
                    break;
                }
                let wait = debounce.min(max_window.saturating_sub(elapsed));
                match rx.recv_timeout(wait) {
                    Ok(ev) => events.push(ev),
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
            }

            let now_ms = now_millis();
            let mut modified_map: HashMap<String, String> = HashMap::new();
            let mut removed_map: HashMap<String, String> = HashMap::new();
            let mut tree_changed = false;
            let mut seen_structural_self: HashSet<String> = HashSet::new();

            let self_snapshot: HashMap<String, u64> = recent_self_writes
                .lock()
                .map(|m| m.clone())
                .unwrap_or_default();

            for event in events {
                if matches!(event.kind, EventKind::Access(_)) {
                    continue;
                }
                let is_structural = matches!(
                    event.kind,
                    EventKind::Create(_)
                        | EventKind::Remove(_)
                        | EventKind::Modify(ModifyKind::Name(_))
                );

                for path in event.paths {
                    if should_ignore_path(&root_for_thread, &path) {
                        continue;
                    }
                    let key = canonical_key(&path);
                    let is_self = is_recent_self_write(&self_snapshot, &key, now_ms);
                    let uri = normalize_path_str(&path);

                    if is_markdown_path(&path) {
                        if path.is_file() {
                            removed_map.remove(&key);
                            if !is_self {
                                modified_map.insert(key.clone(), uri);
                                if is_structural {
                                    tree_changed = true;
                                }
                            } else if is_structural {
                                seen_structural_self.insert(key);
                            }
                        } else if !is_self {
                            modified_map.remove(&key);
                            removed_map.insert(key, uri);
                            tree_changed = true;
                        } else if is_structural {
                            tree_changed = true;
                        }
                    } else if is_structural && (path.is_dir() || path.extension().is_none()) {
                        if !is_self {
                            tree_changed = true;
                        }
                    }
                }
            }

            let _ = seen_structural_self;
            let mut modified_uris: Vec<String> = modified_map.into_values().collect();
            let mut removed_uris: Vec<String> = removed_map.into_values().collect();
            modified_uris.sort();
            removed_uris.sort();

            if !modified_uris.is_empty() || !removed_uris.is_empty() || tree_changed {
                on_batch(WorkspaceFsChangeBatch {
                    workspace_root: root_str.clone(),
                    modified_uris,
                    removed_uris,
                    tree_changed,
                    timestamp: now_ms,
                });
            }
        }
    });

    Ok(watcher)
}

pub fn watch_workspace(
    state: &SharedWorkspaceWatcher,
    app_handle: AppHandle,
    root: &Path,
) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (state, app_handle, root);
        return Ok(());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let canonical = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let (self_writes, already_watching) = {
            let rt = state
                .lock()
                .map_err(|_| "无法访问工作区监听状态".to_string())?;
            let same = rt.watched_root.as_ref() == Some(&canonical) && rt.watcher.is_some();
            (Arc::clone(&rt.recent_self_writes), same)
        };
        if already_watching {
            return Ok(());
        }

        let new_watcher = start_watcher_with_callback(&canonical, self_writes, move |batch| {
            let _ = app_handle.emit("showworker://workspace-fs-changed", &batch);
        })?;

        let mut rt = state
            .lock()
            .map_err(|_| "无法更新工作区监听状态".to_string())?;
        // 替换旧 watcher，drop 旧 watcher 后其防抖线程自动结束
        rt.watched_root = Some(canonical);
        rt.watcher = Some(new_watcher);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn ignore_noisy_paths_and_temp_files() {
        let root = Path::new("/tmp/workspace");
        assert!(should_ignore_path(root, Path::new("/tmp/workspace/.git/HEAD")));
        assert!(should_ignore_path(
            root,
            Path::new("/tmp/workspace/node_modules/pkg/readme.md")
        ));
        assert!(should_ignore_path(
            root,
            Path::new("/tmp/workspace/target/debug/out.md")
        ));
        assert!(should_ignore_path(
            root,
            Path::new("/tmp/workspace/.note.1234.tmp")
        ));
        assert!(should_ignore_path(
            root,
            Path::new("/tmp/workspace/.hidden.md")
        ));
        assert!(!should_ignore_path(
            root,
            Path::new("/tmp/workspace/daily/2026-12-28-日报.md")
        ));
        // 若父级路径包含隐藏目录，不应误忽略工作区内的正常文档
        let dot_parent_root = Path::new("/home/user/.local/notes");
        assert!(!should_ignore_path(
            dot_parent_root,
            Path::new("/home/user/.local/notes/plan.md")
        ));
    }

    #[test]
    fn detect_markdown_extensions_case_insensitive() {
        assert!(is_markdown_path(Path::new("a.md")));
        assert!(is_markdown_path(Path::new("a.MARKDOWN")));
        assert!(is_markdown_path(Path::new("a.mdx")));
        assert!(!is_markdown_path(Path::new("a.txt")));
        assert!(!is_markdown_path(Path::new("a.png")));
    }

    #[test]
    fn self_write_suppression_window_expires() {
        let mut map = HashMap::new();
        map.insert("c:/notes/a.md".to_string(), 10_000);
        assert!(is_recent_self_write(&map, "c:/notes/a.md", 10_500));
        assert!(is_recent_self_write(&map, "c:/notes/a.md", 11_800));
        assert!(!is_recent_self_write(&map, "c:/notes/a.md", 11_801));
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn notify_detects_external_write_and_suppresses_self_write() {
        use std::sync::mpsc;

        let dir = std::env::temp_dir().join(format!("showworker_watch_test_{}", now_millis()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.md");
        fs::write(&file, "# initial\n").unwrap();

        let self_writes = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = mpsc::channel();
        let _watcher = start_watcher_with_callback(&dir, Arc::clone(&self_writes), move |batch| {
            let _ = tx.send(batch);
        })
        .unwrap();

        std::thread::sleep(Duration::from_millis(200));

        // 1. 模拟自写 -> 应当被抑制，不出现在 modified_uris 中
        {
            let mut m = self_writes.lock().unwrap();
            let now = now_millis();
            m.insert(canonical_key(&file), now);
            if let Ok(canon) = fs::canonicalize(&file) {
                m.insert(canonical_key(&canon), now);
            }
        }
        fs::write(&file, "# self update\n").unwrap();
        if let Ok(batch) = rx.recv_timeout(Duration::from_millis(900)) {
            assert!(
                batch.modified_uris.is_empty(),
                "self write should be suppressed, got {:?}",
                batch.modified_uris
            );
        }

        // 2. 清空自写标记，模拟外部工具修改 -> 应当触发 modified_uris
        self_writes.lock().unwrap().clear();
        std::thread::sleep(Duration::from_millis(120));
        fs::write(&file, "# external update\n").unwrap();

        let target_key = canonical_key(&fs::canonicalize(&file).unwrap_or_else(|_| file.clone()));
        let mut saw_external = false;
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        while std::time::Instant::now() < deadline {
            if let Ok(batch) = rx.recv_timeout(Duration::from_millis(400)) {
                if batch
                    .modified_uris
                    .iter()
                    .any(|u| canonical_key(Path::new(u)) == target_key)
                {
                    saw_external = true;
                    break;
                }
            }
        }

        let _ = fs::remove_dir_all(&dir);
        assert!(saw_external, "expected external modification batch for note.md");
    }
}
