use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};
use tauri::Manager;
use unicode_normalization::char::{decompose_canonical, is_combining_mark};

use crate::workspace;

const DEFAULT_MAX_RESULTS: usize = 80;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SNIPPET_CHARS: usize = 110;
const SNIPPET_CONTEXT_BEFORE: usize = 38;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub relative_path: String,
    pub file_name: String,
    pub line_number: usize,
    pub match_start: usize,
    pub match_end: usize,
    pub snippet: String,
}

fn should_skip_entry(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules"
}

fn is_supported_note_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "md" | "txt"))
        .unwrap_or(false)
}

#[derive(Default)]
struct SearchScratch {
    norm_buf: String,
    char_map_buf: Vec<usize>,
}

fn normalize_into_str(input: &str, out: &mut String) {
    out.clear();
    for ch in input.chars() {
        decompose_canonical(ch, |decomposed| {
            if is_combining_mark(decomposed) {
                return;
            }
            for lower in decomposed.to_lowercase() {
                out.push(lower);
            }
        });
    }
}

fn normalize_text_with_char_map_into(input: &str, norm: &mut String, char_map: &mut Vec<usize>) {
    norm.clear();
    char_map.clear();

    for (orig_char_idx, ch) in input.chars().enumerate() {
        decompose_canonical(ch, |decomposed| {
            if is_combining_mark(decomposed) {
                return;
            }
            for lower in decomposed.to_lowercase() {
                norm.push(lower);
                char_map.push(orig_char_idx);
            }
        });
    }
}

fn normalize_query(query: &str) -> String {
    let mut out = String::new();
    normalize_into_str(query.trim(), &mut out);
    out
}

fn find_normalized_match(
    haystack: &str,
    norm_query: &str,
    scratch: &mut SearchScratch,
) -> Option<(usize, usize)> {
    if norm_query.is_empty() {
        return None;
    }
    normalize_into_str(haystack, &mut scratch.norm_buf);
    if !scratch.norm_buf.contains(norm_query) {
        return None;
    }
    normalize_text_with_char_map_into(haystack, &mut scratch.norm_buf, &mut scratch.char_map_buf);
    let byte_start = scratch.norm_buf.find(norm_query)?;
    let byte_end = byte_start + norm_query.len();

    let norm_char_start = scratch.norm_buf[..byte_start].chars().count();
    let norm_char_end = norm_char_start + scratch.norm_buf[byte_start..byte_end].chars().count();

    if norm_char_end == 0
        || norm_char_start >= scratch.char_map_buf.len()
        || norm_char_end > scratch.char_map_buf.len()
    {
        return None;
    }

    let orig_start = scratch.char_map_buf[norm_char_start];
    let orig_end = scratch.char_map_buf[norm_char_end - 1] + 1;
    Some((orig_start, orig_end))
}

fn build_snippet(line: &str, match_char_start: usize, match_char_end: usize) -> (String, usize, usize) {
    let chars: Vec<char> = line.trim_end_matches('\r').chars().collect();
    if chars.is_empty() {
        return (String::new(), 0, 0);
    }

    let safe_start = match_char_start.min(chars.len());
    let safe_end = match_char_end.min(chars.len()).max(safe_start);

    if chars.len() <= MAX_SNIPPET_CHARS {
        let lead_trim = chars[..safe_start]
            .iter()
            .take_while(|c| c.is_whitespace())
            .count();
        let snippet: String = chars[lead_trim..].iter().collect();
        return (snippet, safe_start - lead_trim, safe_end - lead_trim);
    }

    let mut win_start = safe_start.saturating_sub(SNIPPET_CONTEXT_BEFORE);
    while win_start < safe_start && chars[win_start].is_whitespace() {
        win_start += 1;
    }

    let has_prefix = win_start > 0;
    let prefix_len = usize::from(has_prefix);
    let mut win_end = (win_start + MAX_SNIPPET_CHARS.saturating_sub(prefix_len)).min(chars.len());
    let mut has_suffix = win_end < chars.len();

    if has_suffix {
        win_end = win_end.saturating_sub(1);
        if win_end < safe_end {
            win_end = safe_end.min(chars.len());
            has_suffix = win_end < chars.len();
        }
    }

    let mut snippet = String::with_capacity(MAX_SNIPPET_CHARS + 4);
    if has_prefix {
        snippet.push('…');
    }
    for ch in &chars[win_start..win_end] {
        snippet.push(*ch);
    }
    if has_suffix {
        snippet.push('…');
    }

    let snippet_char_len = snippet.chars().count();
    let rel_start = (prefix_len + safe_start.saturating_sub(win_start)).min(snippet_char_len);
    let rel_end = (prefix_len + safe_end.saturating_sub(win_start)).min(snippet_char_len);
    (snippet, rel_start, rel_end)
}

fn to_relative_slash_path(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        if let Component::Normal(os_str) = comp {
            parts.push(os_str.to_string_lossy().into_owned());
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn search_file(
    root: &Path,
    path: &Path,
    file_name: &str,
    norm_query: &str,
    max_results: usize,
    scratch: &mut SearchScratch,
    results: &mut Vec<SearchMatch>,
) {
    if results.len() >= max_results {
        return;
    }

    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if meta.len() > MAX_FILE_BYTES {
        return;
    }

    let Some(relative_path) = to_relative_slash_path(root, path) else {
        return;
    };

    if let Some((start, end)) = find_normalized_match(file_name, norm_query, scratch) {
        let (snippet, match_start, match_end) = build_snippet(file_name, start, end);
        results.push(SearchMatch {
            relative_path: relative_path.clone(),
            file_name: file_name.to_string(),
            line_number: 0,
            match_start,
            match_end,
            snippet,
        });
        if results.len() >= max_results {
            return;
        }
    }

    let Ok(bytes) = fs::read(path) else {
        return;
    };
    if bytes.contains(&0) {
        return;
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return;
    };

    for (idx, line) in text.lines().enumerate() {
        if results.len() >= max_results {
            break;
        }
        if let Some((start, end)) = find_normalized_match(line, norm_query, scratch) {
            let (snippet, match_start, match_end) = build_snippet(line, start, end);
            results.push(SearchMatch {
                relative_path: relative_path.clone(),
                file_name: file_name.to_string(),
                line_number: idx + 1,
                match_start,
                match_end,
                snippet,
            });
        }
    }
}

fn visit_dir(
    root: &Path,
    current: &Path,
    norm_query: &str,
    max_results: usize,
    scratch: &mut SearchScratch,
    results: &mut Vec<SearchMatch>,
) -> Result<(), String> {
    if results.len() >= max_results {
        return Ok(());
    }

    let read_dir = fs::read_dir(current)
        .map_err(|err| format!("Failed to read directory {}: {err}", current.display()))?;

    let mut entries: Vec<(String, PathBuf, fs::FileType)> = Vec::new();
    for entry_res in read_dir {
        let Ok(entry) = entry_res else { continue };
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if should_skip_entry(&name) {
            continue;
        }
        entries.push((name, entry.path(), ft));
    }

    entries.sort_by_key(|a| a.0.to_lowercase());

    for (name, path, ft) in entries {
        if results.len() >= max_results {
            break;
        }
        if ft.is_dir() {
            visit_dir(root, &path, norm_query, max_results, scratch, results)?;
        } else if ft.is_file() && is_supported_note_file(&path) {
            search_file(root, &path, &name, norm_query, max_results, scratch, results);
        }
    }

    Ok(())
}

pub fn search_workspace_notes_sync(
    workspace_dir: &Path,
    query: &str,
    max_results: Option<usize>,
) -> Result<Vec<SearchMatch>, String> {
    let norm_query = normalize_query(query);
    if norm_query.is_empty() {
        return Ok(Vec::new());
    }

    let limit = max_results.unwrap_or(DEFAULT_MAX_RESULTS);
    if limit == 0 || !workspace_dir.exists() || !workspace_dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut scratch = SearchScratch::default();
    let mut results = Vec::new();
    visit_dir(
        workspace_dir,
        workspace_dir,
        &norm_query,
        limit,
        &mut scratch,
        &mut results,
    )?;
    Ok(results)
}

fn resolve_workspace_path(app: &tauri::AppHandle, workspace_path: &str) -> Result<PathBuf, String> {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() {
        return Err("Empty workspace_path".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    if candidate.is_absolute() {
        return Ok(candidate);
    }

    for comp in candidate.components() {
        if matches!(comp, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
            return Err("Invalid relative workspace_path".to_string());
        }
    }

    let doc_dir = app
        .path()
        .document_dir()
        .map_err(|err| format!("Failed to resolve document_dir: {err}"))?;
    Ok(doc_dir.join(candidate))
}

#[tauri::command]
pub async fn search_workspace_notes(
    app: tauri::AppHandle,
    workspace_path: String,
    query: String,
    max_results: Option<usize>,
) -> Result<Vec<SearchMatch>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }

    let resolved_dir = if workspace_path.trim().is_empty() {
        let ws = workspace::acquire_workspace_read(&app, None).await?;
        ws.workspace_dir.clone()
    } else {
        resolve_workspace_path(&app, &workspace_path)?
    };

    tauri::async_runtime::spawn_blocking(move || {
        search_workspace_notes_sync(&resolved_dir, &query, max_results)
    })
    .await
    .map_err(|err| format!("Search task failed: {err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn extract_highlight(m: &SearchMatch) -> String {
        m.snippet
            .chars()
            .skip(m.match_start)
            .take(m.match_end.saturating_sub(m.match_start))
            .collect()
    }

    #[test]
    fn empty_or_whitespace_query_returns_empty() {
        let tmp = TempDir::new().unwrap();
        fs::write(tmp.path().join("nota.md"), "Hola mundo").unwrap();

        assert!(search_workspace_notes_sync(tmp.path(), "", None).unwrap().is_empty());
        assert!(search_workspace_notes_sync(tmp.path(), "   \t\n ", None).unwrap().is_empty());
    }

    #[test]
    fn case_insensitive_search_in_subfolders_and_exclusions() {
        let tmp = TempDir::new().unwrap();
        fs::create_dir_all(tmp.path().join("Proyectos/Ideas")).unwrap();
        fs::create_dir_all(tmp.path().join(".git")).unwrap();
        fs::create_dir_all(tmp.path().join(".trash")).unwrap();
        fs::create_dir_all(tmp.path().join(".gdrive_cache")).unwrap();
        fs::create_dir_all(tmp.path().join(".lyra_meta")).unwrap();
        fs::create_dir_all(tmp.path().join("node_modules/pkg")).unwrap();

        fs::write(tmp.path().join(".anchor"), "arquitectura secreta").unwrap();
        fs::write(tmp.path().join(".git/HEAD.md"), "arquitectura").unwrap();
        fs::write(tmp.path().join(".trash/old.txt"), "arquitectura").unwrap();
        fs::write(tmp.path().join(".gdrive_state.md"), "arquitectura").unwrap();
        fs::write(tmp.path().join(".lyra_notes.txt"), "arquitectura").unwrap();
        fs::write(tmp.path().join("node_modules/pkg/readme.md"), "arquitectura").unwrap();
        fs::write(tmp.path().join("ignored.json"), "arquitectura").unwrap();

        fs::write(
            tmp.path().join("Proyectos/Ideas/Diseno.md"),
            "Primera línea\nDefinición de ARQUITECTURA modular\nÚltima",
        )
        .unwrap();
        fs::write(
            tmp.path().join("Arquitectura_General.txt"),
            "Resumen del sistema",
        )
        .unwrap();

        let matches = search_workspace_notes_sync(tmp.path(), "arquitectura", None).unwrap();
        assert_eq!(matches.len(), 2);

        let title_match = matches.iter().find(|m| m.line_number == 0).unwrap();
        assert_eq!(title_match.relative_path, "Arquitectura_General.txt");
        assert_eq!(title_match.file_name, "Arquitectura_General.txt");
        assert_eq!(extract_highlight(title_match), "Arquitectura");

        let content_match = matches.iter().find(|m| m.line_number == 2).unwrap();
        assert_eq!(content_match.relative_path, "Proyectos/Ideas/Diseno.md");
        assert_eq!(extract_highlight(content_match), "ARQUITECTURA");
    }

    #[test]
    fn utf8_multibyte_snippet_trimming_is_safe_and_accurate() {
        let tmp = TempDir::new().unwrap();
        let prefix = "🚀 ".repeat(35); // 70 chars with 4-byte emojis
        let suffix = " café con ñ y más texto largo para comprobar el recorte".repeat(2);
        let line = format!("{prefix}Programación en España 🇪🇸{suffix}");
        fs::write(tmp.path().join("diario.md"), &line).unwrap();

        let matches = search_workspace_notes_sync(tmp.path(), "programacion", None).unwrap();
        assert_eq!(matches.len(), 1);
        let m = &matches[0];
        assert_eq!(m.line_number, 1);
        assert!(m.snippet.chars().count() <= MAX_SNIPPET_CHARS);
        assert_eq!(extract_highlight(m), "Programación");
    }

    #[test]
    fn respects_max_results_limit() {
        let tmp = TempDir::new().unwrap();
        let mut content = String::new();
        for i in 1..=25 {
            content.push_str(&format!("Línea {i} con objetivo claro\n"));
        }
        fs::write(tmp.path().join("larga.txt"), content).unwrap();

        let matches = search_workspace_notes_sync(tmp.path(), "objetivo", Some(5)).unwrap();
        assert_eq!(matches.len(), 5);
        assert_eq!(matches[0].line_number, 1);
        assert_eq!(matches[4].line_number, 5);
    }

    #[test]
    fn skips_binary_and_oversized_files() {
        let tmp = TempDir::new().unwrap();
        fs::write(tmp.path().join("bin.txt"), b"texto\0binario oculto").unwrap();
        let big = "a".repeat((MAX_FILE_BYTES as usize) + 128);
        fs::write(tmp.path().join("big.md"), big).unwrap();
        fs::write(tmp.path().join("ok.md"), "texto limpio").unwrap();

        let matches = search_workspace_notes_sync(tmp.path(), "texto", None).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].file_name, "ok.md");
    }

    #[test]
    fn handles_windows_crlf_line_endings_accurately() {
        let tmp = TempDir::new().unwrap();
        fs::write(
            tmp.path().join("crlf.md"),
            "Primera línea\r\nSegunda línea con Objetivo\r\nTercera\r\n",
        )
        .unwrap();

        let matches = search_workspace_notes_sync(tmp.path(), "objetivo", None).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].line_number, 2);
        assert_eq!(extract_highlight(&matches[0]), "Objetivo");
        assert!(!matches[0].snippet.contains('\r'));
    }
}
