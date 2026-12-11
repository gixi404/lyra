use serde::{Deserialize, Serialize};
use spellbook::Dictionary;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpellError {
    pub start: usize,
    pub end: usize,
    pub word: String,
    pub occurrence_index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredOccurrence {
    pub id: String,
    pub note_path: String,
    pub word: String,
    pub occurrence_index: usize,
    pub context: String,
    pub created_at: u64,
}

pub struct SpellcheckState {
    inner: Mutex<SpellcheckManager>,
}

impl SpellcheckState {
    pub fn new(app_data_dir: Option<PathBuf>, resource_dir: Option<PathBuf>) -> Self {
        Self {
            inner: Mutex::new(SpellcheckManager::new(app_data_dir, resource_dir)),
        }
    }
}

struct SpellcheckManager {
    app_data_dir: Option<PathBuf>,
    resource_dir: Option<PathBuf>,
    dictionaries: HashMap<String, Arc<Dictionary>>,
    personal_words: HashSet<String>,
    personal_loaded: bool,
    ignored_words: HashSet<String>,
    ignored_words_loaded: bool,
    ignored_occurrences: Vec<IgnoredOccurrence>,
    occurrences_loaded: bool,
}

impl SpellcheckManager {
    fn new(app_data_dir: Option<PathBuf>, resource_dir: Option<PathBuf>) -> Self {
        Self {
            app_data_dir,
            resource_dir,
            dictionaries: HashMap::new(),
            personal_words: HashSet::new(),
            personal_loaded: false,
            ignored_words: HashSet::new(),
            ignored_words_loaded: false,
            ignored_occurrences: Vec::new(),
            occurrences_loaded: false,
        }
    }

    fn personal_dict_path(&self) -> Option<PathBuf> {
        self.app_data_dir
            .as_ref()
            .map(|dir| dir.join("personal_dictionary.txt"))
    }

    fn ignored_words_path(&self) -> Option<PathBuf> {
        self.app_data_dir
            .as_ref()
            .map(|dir| dir.join("ignored_words.txt"))
    }

    fn ignored_occurrences_path(&self) -> Option<PathBuf> {
        self.app_data_dir
            .as_ref()
            .map(|dir| dir.join("ignored_occurrences.json"))
    }

    fn load_word_set(path: Option<PathBuf>, target: &mut HashSet<String>) {
        let Some(path) = path else {
            return;
        };
        if let Ok(content) = fs::read_to_string(path) {
            for line in content.lines() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    target.insert(trimmed.to_lowercase());
                }
            }
        }
    }

    fn persist_word_set(
        path: Option<PathBuf>,
        words: &HashSet<String>,
        label: &str,
    ) -> Result<(), String> {
        let Some(path) = path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("No se pudo crear carpeta de {label}: {e}"))?;
        }
        let mut sorted: Vec<&str> = words.iter().map(|s| s.as_str()).collect();
        sorted.sort_unstable();
        let mut content = sorted.join("\n");
        if !content.is_empty() {
            content.push('\n');
        }
        crate::workspace::write_file_atomic_durable(&path, content.as_bytes())
            .map_err(|e| format!("No se pudo guardar {label}: {e}"))
    }

    fn ensure_personal_loaded(&mut self) {
        if self.personal_loaded {
            return;
        }
        self.personal_loaded = true;
        Self::load_word_set(self.personal_dict_path(), &mut self.personal_words);
    }

    fn ensure_ignored_words_loaded(&mut self) {
        if self.ignored_words_loaded {
            return;
        }
        self.ignored_words_loaded = true;
        Self::load_word_set(self.ignored_words_path(), &mut self.ignored_words);
    }

    fn ensure_occurrences_loaded(&mut self) {
        if self.occurrences_loaded {
            return;
        }
        self.occurrences_loaded = true;
        let Some(path) = self.ignored_occurrences_path() else {
            return;
        };
        if let Ok(content) = fs::read_to_string(path) {
            if let Ok(parsed) = serde_json::from_str::<Vec<IgnoredOccurrence>>(&content) {
                self.ignored_occurrences = parsed;
            }
        }
    }

    fn persist_personal_dict(&self) -> Result<(), String> {
        Self::persist_word_set(
            self.personal_dict_path(),
            &self.personal_words,
            "diccionario personal",
        )
    }

    fn persist_ignored_words(&self) -> Result<(), String> {
        Self::persist_word_set(
            self.ignored_words_path(),
            &self.ignored_words,
            "palabras ignoradas",
        )
    }

    fn persist_ignored_occurrences(&self) -> Result<(), String> {
        let Some(path) = self.ignored_occurrences_path() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("No se pudo crear carpeta de excepciones: {e}"))?;
        }
        let content = serde_json::to_string_pretty(&self.ignored_occurrences)
            .map_err(|e| format!("Error serializando excepciones: {e}"))?;
        crate::workspace::write_file_atomic_durable(&path, content.as_bytes())
            .map_err(|e| format!("No se pudo guardar ignored_occurrences.json: {e}"))
    }

    fn add_personal_word(&mut self, word: &str) -> Result<(), String> {
        self.ensure_personal_loaded();
        let trimmed = word.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let normalized = trimmed.to_lowercase();
        if !self.personal_words.insert(normalized) {
            return Ok(());
        }
        self.persist_personal_dict()
    }

    fn get_personal_words(&mut self) -> Vec<String> {
        self.ensure_personal_loaded();
        let mut words: Vec<String> = self.personal_words.iter().cloned().collect();
        words.sort_unstable();
        words
    }

    fn remove_personal_word(&mut self, word: &str) -> Result<(), String> {
        self.ensure_personal_loaded();
        let normalized = word.trim().to_lowercase();
        if self.personal_words.remove(&normalized) {
            self.persist_personal_dict()?;
        }
        Ok(())
    }

    fn add_ignored_word(&mut self, word: &str) -> Result<(), String> {
        self.ensure_ignored_words_loaded();
        let trimmed = word.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let normalized = trimmed.to_lowercase();
        if !self.ignored_words.insert(normalized) {
            return Ok(());
        }
        self.persist_ignored_words()
    }

    fn get_ignored_words(&mut self) -> Vec<String> {
        self.ensure_ignored_words_loaded();
        let mut words: Vec<String> = self.ignored_words.iter().cloned().collect();
        words.sort_unstable();
        words
    }

    fn remove_ignored_word(&mut self, word: &str) -> Result<(), String> {
        self.ensure_ignored_words_loaded();
        let normalized = word.trim().to_lowercase();
        if self.ignored_words.remove(&normalized) {
            self.persist_ignored_words()?;
        }
        Ok(())
    }

    fn add_ignored_occurrence(
        &mut self,
        note_path: &str,
        word: &str,
        occurrence_index: usize,
        context: &str,
    ) -> Result<IgnoredOccurrence, String> {
        self.ensure_occurrences_loaded();
        let normalized_word = word.trim().to_lowercase();
        let trimmed_note = note_path.trim().to_string();

        if let Some(existing) = self.ignored_occurrences.iter().find(|item| {
            item.note_path == trimmed_note
                && item.word.eq_ignore_ascii_case(&normalized_word)
                && item.occurrence_index == occurrence_index
        }) {
            return Ok(existing.clone());
        }

        let created_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let id = format!(
            "{}::{}::{}::{}",
            trimmed_note, normalized_word, occurrence_index, created_at
        );
        let entry = IgnoredOccurrence {
            id,
            note_path: trimmed_note,
            word: normalized_word,
            occurrence_index,
            context: context.trim().to_string(),
            created_at,
        };
        self.ignored_occurrences.push(entry.clone());
        self.persist_ignored_occurrences()?;
        Ok(entry)
    }

    fn get_ignored_occurrences(&mut self) -> Vec<IgnoredOccurrence> {
        self.ensure_occurrences_loaded();
        self.ignored_occurrences.clone()
    }

    fn remove_ignored_occurrence(&mut self, id: &str) -> Result<(), String> {
        self.ensure_occurrences_loaded();
        let prev_len = self.ignored_occurrences.len();
        self.ignored_occurrences.retain(|item| item.id != id);
        if self.ignored_occurrences.len() != prev_len {
            self.persist_ignored_occurrences()?;
        }
        Ok(())
    }

    fn remap_note_paths(&mut self, changes: &[(String, String)]) -> Result<(), String> {
        if changes.is_empty() {
            return Ok(());
        }
        self.ensure_occurrences_loaded();
        let mut updated = false;
        for item in &mut self.ignored_occurrences {
            if let Some((_, new_path)) = changes
                .iter()
                .find(|(old_path, _)| old_path == &item.note_path)
            {
                if item.note_path != *new_path {
                    item.note_path = new_path.clone();
                    updated = true;
                }
            }
        }
        if updated {
            self.persist_ignored_occurrences()?;
        }
        Ok(())
    }

    fn resolve_dict_files(&self, lang: &str) -> Result<(PathBuf, PathBuf), String> {
        let base_name = match lang {
            "es" => "es",
            "en" | "en_US" => "en_US",
            other => other,
        };

        let mut search_dirs: Vec<PathBuf> = Vec::new();
        if let Some(data_dir) = &self.app_data_dir {
            search_dirs.push(data_dir.join("dictionaries"));
        }
        if let Some(res_dir) = &self.resource_dir {
            search_dirs.push(res_dir.join("resources").join("dictionaries"));
            search_dirs.push(res_dir.join("dictionaries"));
        }
        search_dirs.push(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("resources")
                .join("dictionaries"),
        );

        let mut inspected: Vec<String> = Vec::with_capacity(search_dirs.len());
        for dir in search_dirs {
            let aff = dir.join(format!("{base_name}.aff"));
            let dic = dir.join(format!("{base_name}.dic"));
            if aff.is_file() && dic.is_file() {
                return Ok((aff, dic));
            }
            inspected.push(dir.display().to_string());
        }

        Err(format!(
            "No se encontraron archivos de diccionario para '{lang}' ({base_name}.aff / {base_name}.dic). Rutas inspeccionadas: {}",
            inspected.join(", ")
        ))
    }

    fn get_or_load_dict(&mut self, lang: &str) -> Result<Arc<Dictionary>, String> {
        let canonical = match lang.trim() {
            "en_US" => "en",
            other => other,
        };

        if let Some(dict) = self.dictionaries.get(canonical) {
            return Ok(Arc::clone(dict));
        }

        let (aff_path, dic_path) = self.resolve_dict_files(canonical)?;

        let aff = fs::read_to_string(&aff_path)
            .map_err(|e| format!("Error leyendo {}: {e}", aff_path.display()))?;
        let dic = fs::read_to_string(&dic_path)
            .map_err(|e| format!("Error leyendo {}: {e}", dic_path.display()))?;

        let dict = Dictionary::new(&aff, &dic)
            .map_err(|e| format!("Error parseando diccionario '{canonical}': {e:?}"))?;
        let arc = Arc::new(dict);
        self.dictionaries
            .insert(canonical.to_string(), Arc::clone(&arc));
        Ok(arc)
    }

    fn active_dicts_for_mode(&mut self, mode: &str) -> Result<Vec<Arc<Dictionary>>, String> {
        let trimmed = mode.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("off") {
            return Ok(Vec::new());
        }

        let mut dicts = Vec::new();
        for part in trimmed.split('+') {
            let lang = part.trim();
            if lang.is_empty() || lang.eq_ignore_ascii_case("off") {
                continue;
            }
            dicts.push(self.get_or_load_dict(lang)?);
        }
        Ok(dicts)
    }

    fn check_text(
        &mut self,
        text: &str,
        mode: &str,
        session_ignored: &[String],
        note_path: Option<&str>,
    ) -> Result<Vec<SpellError>, String> {
        self.ensure_personal_loaded();
        self.ensure_ignored_words_loaded();
        self.ensure_occurrences_loaded();
        let dicts = self.active_dicts_for_mode(mode)?;
        if dicts.is_empty() || text.is_empty() {
            return Ok(Vec::new());
        }

        let ignored_set: HashSet<String> = session_ignored
            .iter()
            .map(|w| w.trim().to_lowercase())
            .filter(|w| !w.is_empty())
            .collect();

        let note_ignored: HashSet<(String, usize)> = match note_path {
            Some(path) if !path.trim().is_empty() => {
                let target = path.trim();
                self.ignored_occurrences
                    .iter()
                    .filter(|item| item.note_path == target)
                    .map(|item| (item.word.to_lowercase(), item.occurrence_index))
                    .collect()
            }
            _ => HashSet::new(),
        };

        Ok(check_text_with_dicts(
            text,
            &dicts,
            &self.personal_words,
            &self.ignored_words,
            &ignored_set,
            &note_ignored,
        ))
    }

    fn suggest_word(&mut self, word: &str, mode: &str) -> Result<Vec<String>, String> {
        let trimmed = word.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let dicts = self.active_dicts_for_mode(mode)?;
        if dicts.is_empty() {
            return Ok(Vec::new());
        }

        let mut suggestions = Vec::new();
        let mut seen = HashSet::new();
        let mut buf = Vec::new();

        for dict in &dicts {
            buf.clear();
            dict.suggest(trimmed, &mut buf);
            for item in &buf {
                if seen.insert(item.clone()) {
                    suggestions.push(item.clone());
                    if suggestions.len() >= 5 {
                        return Ok(suggestions);
                    }
                }
            }
        }

        Ok(suggestions)
    }
}

fn check_text_with_dicts(
    text: &str,
    dicts: &[Arc<Dictionary>],
    personal_words: &HashSet<String>,
    ignored_words: &HashSet<String>,
    session_ignored: &HashSet<String>,
    note_ignored: &HashSet<(String, usize)>,
) -> Vec<SpellError> {
    let ignored_ranges = compute_ignored_byte_ranges(text);
    let mut errors = Vec::new();
    let mut occurrence_counts: HashMap<String, usize> = HashMap::new();

    // Precalcular offsets UTF-16 por índice de byte para mapear en O(1) cada token
    let byte_to_utf16 = build_byte_to_utf16_map(text);

    for (byte_start, byte_end, token) in extract_word_tokens(text, &ignored_ranges) {
        if should_skip_word(token) {
            continue;
        }
        let lower = token.to_lowercase();
        if personal_words.contains(&lower)
            || ignored_words.contains(&lower)
            || session_ignored.contains(&lower)
        {
            continue;
        }
        if dicts.iter().any(|d| d.check(token)) {
            continue;
        }

        let occ_idx = {
            let count = occurrence_counts.entry(lower.clone()).or_insert(0);
            let current = *count;
            *count += 1;
            current
        };

        if note_ignored.contains(&(lower, occ_idx)) {
            continue;
        }

        errors.push(SpellError {
            start: byte_to_utf16[byte_start],
            end: byte_to_utf16[byte_end],
            word: token.to_string(),
            occurrence_index: occ_idx,
        });
    }

    errors
}

fn build_byte_to_utf16_map(text: &str) -> Vec<usize> {
    let mut map = vec![0usize; text.len() + 1];
    let mut utf16_pos = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        map[byte_idx] = utf16_pos;
        utf16_pos += ch.len_utf16();
    }
    map[text.len()] = utf16_pos;
    map
}

fn compute_ignored_byte_ranges(text: &str) -> Vec<(usize, usize)> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();

    // 1. Bloques de código Markdown (``` o ~~~)
    let mut in_fence = false;
    let mut fence_marker: &str = "";
    let mut fence_start = 0usize;
    let mut line_start = 0usize;

    for segment in text.split_inclusive('\n') {
        let trimmed = segment.trim_start();
        if !in_fence {
            if trimmed.starts_with("```") {
                in_fence = true;
                fence_marker = "```";
                fence_start = line_start;
            } else if trimmed.starts_with("~~~") {
                in_fence = true;
                fence_marker = "~~~";
                fence_start = line_start;
            }
        } else if trimmed.starts_with(fence_marker) {
            ranges.push((fence_start, line_start + segment.len()));
            in_fence = false;
        }
        line_start += segment.len();
    }
    if in_fence {
        ranges.push((fence_start, text.len()));
    }

    // 2. Código inline (`...`) fuera de bloques
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if is_in_ranges(i, &ranges) {
            i += 1;
            continue;
        }
        if bytes[i] == b'`' {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b'`' && bytes[i] != b'\n' {
                i += 1;
            }
            if i < bytes.len() && bytes[i] == b'`' {
                ranges.push((start, i + 1));
                i += 1;
                continue;
            }
        }
        i += 1;
    }

    // 3. URLs, emails y rutas de archivos (tokens delimitados por espacios)
    let mut tok_start: Option<usize> = None;
    for (idx, ch) in text.char_indices() {
        if ch.is_whitespace() {
            if let Some(start) = tok_start.take() {
                let slice = &text[start..idx];
                if is_url_email_or_path(slice) {
                    ranges.push((start, idx));
                }
            }
        } else if tok_start.is_none() {
            tok_start = Some(idx);
        }
    }
    if let Some(start) = tok_start {
        let slice = &text[start..];
        if is_url_email_or_path(slice) {
            ranges.push((start, text.len()));
        }
    }

    ranges.sort_unstable_by_key(|r| r.0);
    merge_ranges(ranges)
}

fn merge_ranges(ranges: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
    for (s, e) in ranges {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 {
                if e > last.1 {
                    last.1 = e;
                }
                continue;
            }
        }
        merged.push((s, e));
    }
    merged
}

fn is_in_ranges(pos: usize, ranges: &[(usize, usize)]) -> bool {
    let idx = ranges.partition_point(|r| r.0 <= pos);
    idx > 0 && pos < ranges[idx - 1].1
}

fn is_url_email_or_path(token: &str) -> bool {
    let clean = token.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | '<' | '>' | '"' | '\'' | ',' | ';' | '.'));
    if clean.is_empty() {
        return false;
    }
    let lower = clean.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ftp://")
        || lower.starts_with("www.")
    {
        return true;
    }
    // Email
    if let Some(at) = clean.find('@') {
        let after = &clean[at + 1..];
        if at > 0 && after.contains('.') && !after.starts_with('.') && !after.ends_with('.') {
            return true;
        }
    }
    // Rutas Unix o Windows
    if clean.starts_with("~/")
        || clean.starts_with("./")
        || clean.starts_with("../")
        || (clean.starts_with('/') && clean.len() > 1)
    {
        return true;
    }
    let bytes = clean.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return true;
    }
    false
}

fn is_word_char(ch: char) -> bool {
    ch.is_alphabetic() || ch.is_ascii_digit() || ch == '\'' || ch == '’'
}

fn extract_word_tokens<'a>(
    text: &'a str,
    ignored_ranges: &[(usize, usize)],
) -> Vec<(usize, usize, &'a str)> {
    let mut tokens = Vec::new();
    let mut current_start: Option<usize> = None;

    for (idx, ch) in text.char_indices() {
        if is_in_ranges(idx, ignored_ranges) {
            if let Some(start) = current_start.take() {
                push_trimmed_token(&mut tokens, text, start, idx);
            }
            continue;
        }

        if is_word_char(ch) {
            if current_start.is_none() {
                current_start = Some(idx);
            }
        } else if let Some(start) = current_start.take() {
            push_trimmed_token(&mut tokens, text, start, idx);
        }
    }

    if let Some(start) = current_start {
        push_trimmed_token(&mut tokens, text, start, text.len());
    }

    tokens
}

fn push_trimmed_token<'a>(
    tokens: &mut Vec<(usize, usize, &'a str)>,
    text: &'a str,
    mut start: usize,
    mut end: usize,
) {
    while start < end {
        let ch = text[start..end].chars().next().unwrap();
        if ch == '\'' || ch == '’' {
            start += ch.len_utf8();
        } else {
            break;
        }
    }
    while start < end {
        let ch = text[start..end].chars().next_back().unwrap();
        if ch == '\'' || ch == '’' {
            end -= ch.len_utf8();
        } else {
            break;
        }
    }
    if start < end {
        tokens.push((start, end, &text[start..end]));
    }
}

fn should_skip_word(word: &str) -> bool {
    let char_count = word.chars().count();
    if char_count < 2 {
        return true;
    }
    // Saltar números o tokens con dígitos (v2, 2026, UTF8)
    if word.chars().any(|c| c.is_ascii_digit()) {
        return true;
    }
    // Saltar siglas en mayúsculas (PDF, JSON, API, URL)
    let mut has_alpha = false;
    let mut all_upper = true;
    for ch in word.chars() {
        if ch.is_alphabetic() {
            has_alpha = true;
            if !ch.is_uppercase() {
                all_upper = false;
                break;
            }
        }
    }
    if !has_alpha || all_upper {
        return true;
    }
    false
}

#[tauri::command]
pub fn check_text(
    state: State<'_, SpellcheckState>,
    text: String,
    mode: String,
    session_ignored: Vec<String>,
    note_path: Option<String>,
) -> Result<Vec<SpellError>, String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    manager.check_text(&text, &mode, &session_ignored, note_path.as_deref())
}

#[tauri::command]
pub fn suggest_word(
    state: State<'_, SpellcheckState>,
    word: String,
    mode: String,
) -> Result<Vec<String>, String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    manager.suggest_word(&word, &mode)
}

#[tauri::command]
pub fn add_to_personal_dict(
    state: State<'_, SpellcheckState>,
    word: String,
) -> Result<(), String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    manager.add_personal_word(&word)
}

#[tauri::command]
pub fn get_personal_dict(state: State<'_, SpellcheckState>) -> Result<Vec<String>, String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    Ok(manager.get_personal_words())
}

#[tauri::command]
pub fn remove_from_personal_dict(
    state: State<'_, SpellcheckState>,
    word: String,
) -> Result<(), String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    manager.remove_personal_word(&word)
}

#[tauri::command]
pub fn add_to_ignored_words(
    state: State<'_, SpellcheckState>,
    word: String,
) -> Result<(), String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    manager.add_ignored_word(&word)
}

#[tauri::command]
pub fn get_ignored_words(state: State<'_, SpellcheckState>) -> Result<Vec<String>, String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    Ok(manager.get_ignored_words())
}

#[tauri::command]
pub fn remove_from_ignored_words(
    state: State<'_, SpellcheckState>,
    word: String,
) -> Result<(), String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    manager.remove_ignored_word(&word)
}

#[tauri::command]
pub fn add_ignored_occurrence(
    state: State<'_, SpellcheckState>,
    note_path: String,
    word: String,
    occurrence_index: usize,
    context: String,
) -> Result<IgnoredOccurrence, String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    manager.add_ignored_occurrence(&note_path, &word, occurrence_index, &context)
}

#[tauri::command]
pub fn get_ignored_occurrences(
    state: State<'_, SpellcheckState>,
) -> Result<Vec<IgnoredOccurrence>, String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    Ok(manager.get_ignored_occurrences())
}

#[tauri::command]
pub fn remove_ignored_occurrence(
    state: State<'_, SpellcheckState>,
    id: String,
) -> Result<(), String> {
    let mut manager = state.inner.lock().map_err(|e| e.to_string())?;
    manager.remove_ignored_occurrence(&id)
}

pub fn init_spellcheck_state(app: &AppHandle) -> SpellcheckState {
    let app_data_dir = app.path().app_data_dir().ok();
    let resource_dir = app.path().resource_dir().ok();
    SpellcheckState::new(app_data_dir, resource_dir)
}

pub fn remap_ignored_note_paths(app: &AppHandle, changes: &[(String, String)]) {
    if changes.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<SpellcheckState>() {
        if let Ok(mut manager) = state.inner.lock() {
            let _ = manager.remap_note_paths(changes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_manager() -> SpellcheckManager {
        SpellcheckManager::new(None, None)
    }

    #[test]
    fn checks_spanish_and_english_together() {
        let mut mgr = test_manager();
        let errors = mgr
            .check_text("Hola mundo hello world palbra wrld", "es+en", &[], None)
            .unwrap();
        let words: Vec<&str> = errors.iter().map(|e| e.word.as_str()).collect();
        assert_eq!(words, vec!["palbra", "wrld"]);
    }

    #[test]
    fn skips_urls_paths_code_numbers_and_acronyms() {
        let mut mgr = test_manager();
        let text = "\
Visita https://example.com/palbra y www.prueba.org o test@example.com.
Revisa /home/user/palbra.txt y C:\\Users\\palbra.md y `palbra_inline`.
```
let palbra_bloque = 123;
```
Versión v2 de PDF y JSON con 2026 y palbra.";

        let errors = mgr.check_text(text, "es", &[], None).unwrap();
        let words: Vec<&str> = errors.iter().map(|e| e.word.as_str()).collect();
        assert_eq!(words, vec!["palbra"]);
    }

    #[test]
    fn computes_utf16_offsets_with_emojis_and_accents() {
        let mut mgr = test_manager();
        let text = "😀 Canción palbra";
        let errors = mgr.check_text(text, "es", &[], None).unwrap();
        assert_eq!(errors.len(), 1);
        let err = &errors[0];
        let utf16: Vec<u16> = text.encode_utf16().collect();
        let extracted = String::from_utf16(&utf16[err.start..err.end]).unwrap();
        assert_eq!(extracted, "palbra");
    }

    #[test]
    fn respects_personal_and_session_ignored_words() {
        let mut mgr = test_manager();
        mgr.add_personal_word("lyranote").unwrap();
        let errors = mgr
            .check_text(
                "lyranote sesionword palbra",
                "es",
                &["SesionWord".to_string()],
                None,
            )
            .unwrap();
        let words: Vec<&str> = errors.iter().map(|e| e.word.as_str()).collect();
        assert_eq!(words, vec!["palbra"]);

        mgr.remove_personal_word("lyranote").unwrap();
        let after_remove = mgr.check_text("lyranote palbra", "es", &[], None).unwrap();
        let words_after: Vec<&str> = after_remove.iter().map(|e| e.word.as_str()).collect();
        assert_eq!(words_after, vec!["lyranote", "palbra"]);
    }

    #[test]
    fn ignores_only_specific_occurrence_in_note() {
        let mut mgr = test_manager();
        let text = "Primera palbra y segunda palbra y tercera palbra.";
        let initial = mgr
            .check_text(text, "es", &[], Some("notas/prueba.md"))
            .unwrap();
        assert_eq!(initial.len(), 3);
        assert_eq!(initial[0].occurrence_index, 0);
        assert_eq!(initial[1].occurrence_index, 1);
        assert_eq!(initial[2].occurrence_index, 2);

        let entry = mgr
            .add_ignored_occurrence("notas/prueba.md", "palbra", 1, "segunda palbra y")
            .unwrap();

        let filtered = mgr
            .check_text(text, "es", &[], Some("notas/prueba.md"))
            .unwrap();
        let occs: Vec<usize> = filtered.iter().map(|e| e.occurrence_index).collect();
        assert_eq!(occs, vec![0, 2]);

        // En otra nota distinta no se ignora
        let other_note = mgr
            .check_text(text, "es", &[], Some("notas/otra.md"))
            .unwrap();
        assert_eq!(other_note.len(), 3);

        mgr.remove_ignored_occurrence(&entry.id).unwrap();
        let restored = mgr
            .check_text(text, "es", &[], Some("notas/prueba.md"))
            .unwrap();
        assert_eq!(restored.len(), 3);
    }

    #[test]
    fn remaps_ignored_occurrence_paths_on_note_rename_or_move() {
        let mut mgr = test_manager();
        let text = "Una palbra aquí.";
        mgr.add_ignored_occurrence("notas/antes.md", "palbra", 0, "Una palbra aquí.")
            .unwrap();

        mgr.remap_note_paths(&[(
            "notas/antes.md".to_string(),
            "archivo/despues.md".to_string(),
        )])
        .unwrap();

        let moved_errors = mgr
            .check_text(text, "es", &[], Some("archivo/despues.md"))
            .unwrap();
        assert!(moved_errors.is_empty());

        let old_path_errors = mgr
            .check_text(text, "es", &[], Some("notas/antes.md"))
            .unwrap();
        assert_eq!(old_path_errors.len(), 1);
    }

    #[test]
    fn missing_dictionary_error_includes_inspected_paths() {
        let mut mgr = SpellcheckManager::new(
            Some(PathBuf::from("/tmp/lyra-data")),
            Some(PathBuf::from("/tmp/lyra-res")),
        );
        let err = mgr.check_text("hola", "xx", &[], None).unwrap_err();
        assert!(err.contains("Rutas inspeccionadas:"));
        assert!(err.contains("dictionaries"));
    }

    #[test]
    fn personal_dictionary_and_ignored_words_are_independent() {
        let temp_dir = std::env::temp_dir().join(format!(
            "lyra-spellcheck-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let mut mgr = SpellcheckManager::new(Some(temp_dir.clone()), None);
        mgr.add_personal_word("lyranote").unwrap();
        mgr.add_ignored_word("ignword").unwrap();

        assert_eq!(mgr.get_personal_words(), vec!["lyranote"]);
        assert_eq!(mgr.get_ignored_words(), vec!["ignword"]);

        let mut mgr_reloaded = SpellcheckManager::new(Some(temp_dir.clone()), None);
        assert_eq!(mgr_reloaded.get_personal_words(), vec!["lyranote"]);
        assert_eq!(mgr_reloaded.get_ignored_words(), vec!["ignword"]);

        let errors = mgr_reloaded
            .check_text("lyranote ignword palbra", "es", &[], None)
            .unwrap();
        let words: Vec<&str> = errors.iter().map(|e| e.word.as_str()).collect();
        assert_eq!(words, vec!["palbra"]);

        mgr_reloaded.remove_ignored_word("ignword").unwrap();
        assert_eq!(mgr_reloaded.get_personal_words(), vec!["lyranote"]);
        assert!(mgr_reloaded.get_ignored_words().is_empty());

        let after_remove = mgr_reloaded
            .check_text("lyranote ignword palbra", "es", &[], None)
            .unwrap();
        let words_after: Vec<&str> = after_remove.iter().map(|e| e.word.as_str()).collect();
        assert_eq!(words_after, vec!["ignword", "palbra"]);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn suggests_up_to_five_corrections() {
        let mut mgr = test_manager();
        let suggestions = mgr.suggest_word("palbra", "es").unwrap();
        assert!(!suggestions.is_empty());
        assert!(suggestions.len() <= 5);
        assert!(suggestions.iter().any(|s| s == "palabra"));
    }
}
