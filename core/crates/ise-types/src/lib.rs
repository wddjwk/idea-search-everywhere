//! Wire types of the sidecar protocol: newline-delimited JSON over stdio.

use serde::{Deserialize, Serialize};

/// The knobs the host owns; changing them rescans without re-reading unchanged files.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// Globs the index and the text search leave out entirely.
    #[serde(default)]
    pub exclude_files: Vec<String>,
    #[serde(default)]
    pub symbol_index_includes: Vec<String>,
    /// The single size limit (KB): files above it are name-only — no symbols
    /// parsed and text search skips them. `<= 0` means no limit.
    #[serde(default = "default_max_index_file_kb")]
    pub max_index_file_kb: f64,
    /// When true, `.gitignore` / `.ignore` files are pruned from the index scope
    /// itself: never walked, never listed, never searched. Toggling rescans.
    #[serde(default = "default_hide_ignored")]
    pub hide_ignored: bool,
}

fn default_max_index_file_kb() -> f64 {
    2500.0
}

fn default_hide_ignored() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    /// The project root first, then the additional content roots.
    pub roots: Vec<String>,
    #[serde(flatten)]
    pub config: Config,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchParams {
    pub query: String,
    #[serde(default)]
    pub limit: usize,
    /// Whether files matched by `.gitignore` / `.ignore` may answer.
    #[serde(default)]
    pub include_ignored: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolSearchParams {
    pub query: String,
    pub family: String,
    #[serde(default)]
    pub limit: usize,
    /// Whether symbols of files matched by `.gitignore` / `.ignore` may answer.
    #[serde(default)]
    pub include_ignored: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSearchParams {
    pub request_id: String,
    pub query: String,
    /// How many rows the host wants; the rest is reported through `has_more`.
    #[serde(default = "default_text_limit")]
    pub limit: usize,
    /// Whether files matched by `.gitignore` / `.ignore` are searched too.
    #[serde(default)]
    pub include_ignored: bool,
}

fn default_text_limit() -> usize {
    500
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestIdParams {
    pub request_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesChangedParams {
    #[serde(default)]
    pub changed: Vec<String>,
    #[serde(default)]
    pub removed: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirsParams {
    #[serde(default)]
    pub dirs: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathParams {
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    pub indexing: bool,
    pub files: u32,
    pub symbols: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRow {
    pub path: String,
    pub rel_path: String,
    pub score: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolRow {
    pub name: String,
    pub kind: String,
    pub container: Option<String>,
    pub path: String,
    pub rel_path: String,
    pub line: u32,
    pub column: u32,
    pub score: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRow {
    pub path: String,
    pub rel_path: String,
    /// 0-based line.
    pub line: u32,
    /// The line, truncated around the match for very long lines.
    pub text: String,
    /// Column offset of `text` in the real line.
    pub text_offset: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rows<T> {
    pub items: Vec<T>,
    pub has_more: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSearchSummary {
    pub files: u32,
    /// Every match found, including the ones the cut left out.
    pub matches: u32,
    /// Whether matches were cut to the requested limit.
    pub has_more: bool,
    pub cancelled: bool,
}
