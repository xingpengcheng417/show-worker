use crate::AppState;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::http::{Request, Response, StatusCode};
use tauri::{Manager, UriSchemeContext};

/// 按文件扩展名识别图片 MIME 类型，仅放行白名单图片扩展名，拒绝任意非图片文件读取。
pub fn guess_image_mime(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => Some("image/png"),
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        Some("svg") => Some("image/svg+xml"),
        Some("bmp") => Some("image/bmp"),
        Some("ico") => Some("image/x-icon"),
        Some("avif") => Some("image/avif"),
        Some("tif" | "tiff") => Some("image/tiff"),
        _ => None,
    }
}

fn bad_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// 兼容 Tauri 2 `convertFileSrc` 编码整段路径 (`doc_123%2F.%2Fpic.png`) 与传统段式路径 (`doc_123/./pic.png`)。
/// 注意：`urlencoding::decode` 会原样保留字面量 `+`，不会把文件名中的 `+`（如 `1+4+1.png`）误转为空格。
pub fn parse_asset_request_path(raw_uri_path: &str) -> Option<(String, String)> {
    let trimmed = raw_uri_path.trim_start_matches('/');
    if trimmed.is_empty() {
        return None;
    }

    if let Some((raw_doc, raw_rel)) = trimmed.split_once('/') {
        if !raw_doc.to_ascii_lowercase().contains("%2f") && !raw_doc.is_empty() && !raw_rel.is_empty() {
            let doc_id = urlencoding::decode(raw_doc)
                .map(|s| s.into_owned())
                .unwrap_or_else(|_| raw_doc.to_string());
            return Some((doc_id, raw_rel.to_string()));
        }
    }

    let decoded = urlencoding::decode(trimmed)
        .map(|s| s.into_owned())
        .unwrap_or_else(|_| trimmed.to_string());
    let (doc_id, rel) = decoded.split_once('/')?;
    if doc_id.is_empty() || rel.is_empty() {
        return None;
    }
    Some((doc_id.to_string(), rel.to_string()))
}

fn strip_query_and_fragment(raw: &str) -> &str {
    let q_idx = raw.find('?');
    let h_idx = raw.find('#');
    match (q_idx, h_idx) {
        (Some(q), Some(h)) => &raw[..q.min(h)],
        (Some(q), None) => &raw[..q],
        (None, Some(h)) => &raw[..h],
        (None, None) => raw,
    }
}

fn collect_rel_variants(raw_rel: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push_unique = |s: &str| {
        let t = s.trim();
        if !t.is_empty() && seen.insert(t.to_string()) {
            out.push(t.to_string());
        }
    };

    let base_raw = raw_rel.trim();
    push_unique(base_raw);
    push_unique(strip_query_and_fragment(base_raw));

    if let Ok(decoded) = urlencoding::decode(base_raw) {
        let dec_str = decoded.into_owned();
        push_unique(&dec_str);
        push_unique(strip_query_and_fragment(&dec_str));
    }

    out
}

fn is_windows_drive_abs(path_str: &str) -> bool {
    let bytes = path_str.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn to_os_separators(path_str: &str) -> String {
    path_str
        .replace('\\', std::path::MAIN_SEPARATOR_STR)
        .replace('/', std::path::MAIN_SEPARATOR_STR)
}

/// 解析文档内图片链接对应的磁盘候选路径，并标记是否属于显式本地绝对路径（如 `file://` 或 `C:\...`）。
pub fn resolve_asset_candidates(
    doc_path: &Path,
    workspace_roots: &[PathBuf],
    raw_rel: &str,
) -> (Vec<PathBuf>, bool) {
    let doc_dir = doc_path.parent().unwrap_or(doc_path);
    let variants = collect_rel_variants(raw_rel);
    let mut candidates = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut is_explicit_abs = false;

    let mut push_candidate = |p: PathBuf| {
        if seen_paths.insert(p.clone()) {
            candidates.push(p);
        }
    };

    for variant in variants {
        let lower = variant.to_ascii_lowercase();
        if lower.starts_with("file://") {
            let mut rest = &variant[7..];
            if rest.to_ascii_lowercase().starts_with("localhost/") {
                rest = &rest["localhost".len()..];
            }
            if rest.starts_with('/') && rest.len() >= 4 && is_windows_drive_abs(&rest[1..]) {
                rest = &rest[1..];
            }
            push_candidate(PathBuf::from(to_os_separators(rest)));
            is_explicit_abs = true;
            continue;
        }

        if is_windows_drive_abs(&variant) || variant.starts_with("\\\\") {
            push_candidate(PathBuf::from(to_os_separators(&variant)));
            is_explicit_abs = true;
            continue;
        }

        if variant.starts_with('/') {
            let trimmed_rel = to_os_separators(variant.trim_start_matches('/'));
            if !trimmed_rel.is_empty() {
                for root in workspace_roots {
                    push_candidate(root.join(&trimmed_rel));
                }
                push_candidate(doc_dir.join(&trimmed_rel));
            }
            if cfg!(unix) {
                push_candidate(PathBuf::from(&variant));
                is_explicit_abs = true;
            }
            continue;
        }

        let os_rel = to_os_separators(&variant);
        push_candidate(doc_dir.join(&os_rel));
        for root in workspace_roots {
            push_candidate(root.join(&os_rel));
        }
    }

    (candidates, is_explicit_abs)
}

/// 校验规范化后的图片路径是否允许访问：
/// - 显式本地绝对路径（`file://` / 盘符路径）在已注册文档与白名单图片后缀的前提下放行；
/// - 工作区根目录内的资源始终放行；
/// - 独立打开的单文件允许回溯最多 3 级父目录（兼容 `../images/` 引用）。
pub fn is_asset_path_allowed(
    canonical: &Path,
    doc_path: &Path,
    workspace_roots: &[PathBuf],
    is_explicit_abs: bool,
) -> bool {
    if is_explicit_abs {
        return true;
    }

    if workspace_roots.iter().any(|root| {
        let canon_root = fs::canonicalize(root).unwrap_or_else(|_| root.clone());
        canonical.starts_with(&canon_root)
    }) {
        return true;
    }

    if let Some(doc_dir) = doc_path.parent() {
        let canon_doc_dir = fs::canonicalize(doc_dir).unwrap_or_else(|_| doc_dir.to_path_buf());
        if canon_doc_dir
            .ancestors()
            .take(4)
            .any(|ancestor| canonical.starts_with(ancestor))
        {
            return true;
        }
    }

    false
}

/// 处理 `md-asset://` 与 `http(s)://md-asset.localhost/` 请求，读取并校验 Markdown 本地图片资源。
pub fn handle_md_asset<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let Some((doc_id, raw_rel)) = parse_asset_request_path(request.uri().path()) else {
        return bad_response(StatusCode::BAD_REQUEST, "invalid asset uri");
    };

    let state = ctx.app_handle().state::<AppState>();
    let doc_path = {
        let Ok(map) = state.doc_paths.lock() else {
            return bad_response(StatusCode::INTERNAL_SERVER_ERROR, "state lock error");
        };
        map.get(&doc_id).cloned()
    };

    let Some(doc_path) = doc_path else {
        return bad_response(StatusCode::NOT_FOUND, "unknown document");
    };

    let workspace_roots = state
        .workspace_roots
        .lock()
        .map(|roots| roots.clone())
        .unwrap_or_default();

    let (candidates, is_explicit_abs) =
        resolve_asset_candidates(&doc_path, &workspace_roots, &raw_rel);

    let Some(canonical) = candidates
        .into_iter()
        .filter_map(|c| fs::canonicalize(&c).ok())
        .find(|p| p.is_file())
    else {
        return bad_response(StatusCode::NOT_FOUND, "asset not found");
    };

    let Some(mime) = guess_image_mime(&canonical) else {
        return bad_response(StatusCode::FORBIDDEN, "unsupported non-image asset type");
    };

    if !is_asset_path_allowed(&canonical, &doc_path, &workspace_roots, is_explicit_abs) {
        return bad_response(StatusCode::FORBIDDEN, "asset outside authorized workspace");
    }

    match fs::read(&canonical) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", mime)
            .header("Access-Control-Allow-Origin", "*")
            .header("Cache-Control", "no-cache")
            .body(bytes)
            .unwrap_or_else(|_| Response::new(Vec::new())),
        Err(_) => bad_response(StatusCode::NOT_FOUND, "unable to read asset"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_asset_path_supports_convert_file_src_and_preserves_plus() {
        let encoded_uri_path =
            "/doc_1a2b3c%2F.%2FHES%E5%90%8E%E7%AB%AF%E5%BE%AE%E6%9C%8D%E5%8A%A1%E6%9E%B6%E6%9E%84%E5%9B%BE_1%2B4%2B1.png";
        let parsed = parse_asset_request_path(encoded_uri_path).expect("should parse encoded path");
        assert_eq!(parsed.0, "doc_1a2b3c");
        assert_eq!(parsed.1, "./HES后端微服务架构图_1+4+1.png");

        let legacy = parse_asset_request_path("/doc_1a2b3c/assets/diagram.svg")
            .expect("should parse legacy path");
        assert_eq!(legacy, ("doc_1a2b3c".to_string(), "assets/diagram.svg".to_string()));
    }

    #[test]
    fn resolve_candidates_and_validate_image_mime_and_scope() {
        let temp_base = std::env::temp_dir().join(format!(
            "showworker_protocol_test_{}",
            std::time::UNIX_EPOCH
                .elapsed()
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let ws_root = temp_base.join("workspace");
        let sub_dir = ws_root.join("chapter1");
        let assets_dir = ws_root.join("assets");
        let img_same_dir = sub_dir.join("图 1+1.png");
        let img_ws_root = assets_dir.join("arch.svg");
        let secret_txt = ws_root.join("secret.txt");

        fs::create_dir_all(&sub_dir).unwrap();
        fs::create_dir_all(&assets_dir).unwrap();
        fs::write(&img_same_dir, b"fake-png").unwrap();
        fs::write(&img_ws_root, b"<svg/>").unwrap();
        fs::write(&secret_txt, b"secret").unwrap();

        let doc_path = sub_dir.join("note.md");
        fs::write(&doc_path, b"# test").unwrap();

        // 1. 百分号空格 + 查询参数/锚点 + 加号文件名解析
        let (cands1, abs1) = resolve_asset_candidates(
            &doc_path,
            std::slice::from_ref(&ws_root),
            "./%E5%9B%BE%201+1.png?v=2#center",
        );
        assert!(!abs1);
        let found1 = cands1
            .into_iter()
            .filter_map(|p| fs::canonicalize(p).ok())
            .find(|p| p.is_file())
            .expect("should resolve encoded space + query + fragment");
        assert_eq!(found1, fs::canonicalize(&img_same_dir).unwrap());
        assert_eq!(guess_image_mime(&found1), Some("image/png"));
        assert!(is_asset_path_allowed(&found1, &doc_path, &[ws_root.clone()], abs1));

        // 2. 工作区根路径 `/assets/arch.svg` 与上级相对路径 `../assets/arch.svg`
        let (cands2, _) =
            resolve_asset_candidates(&doc_path, std::slice::from_ref(&ws_root), "/assets/arch.svg");
        let found2 = cands2
            .into_iter()
            .filter_map(|p| fs::canonicalize(p).ok())
            .find(|p| p.is_file())
            .expect("should resolve workspace-root /assets path");
        assert_eq!(found2, fs::canonicalize(&img_ws_root).unwrap());
        assert_eq!(guess_image_mime(&found2), Some("image/svg+xml"));

        let (cands3, _) =
            resolve_asset_candidates(&doc_path, std::slice::from_ref(&ws_root), "../assets/arch.svg");
        let found3 = cands3
            .into_iter()
            .filter_map(|p| fs::canonicalize(p).ok())
            .find(|p| p.is_file())
            .expect("should resolve ../assets relative path");
        assert_eq!(found3, fs::canonicalize(&img_ws_root).unwrap());

        // 3. file:// 显式本地路径与非图片白名单拦截
        let (cands4, abs4) = resolve_asset_candidates(
            &doc_path,
            std::slice::from_ref(&ws_root),
            "file:///C:/tmp/demo%201.webp",
        );
        assert!(abs4);
        assert!(cands4
            .iter()
            .any(|p| p.to_string_lossy().replace('\\', "/").ends_with("C:/tmp/demo 1.webp")));
        assert_eq!(guess_image_mime(&secret_txt), None);

        let _ = fs::remove_dir_all(&temp_base);
    }
}
