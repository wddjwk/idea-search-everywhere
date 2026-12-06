//! The IDEA Search Everywhere sidecar.
//!
//! One process per window: it owns the project index and answers the host's
//! queries over newline-delimited JSON on stdio. Requests are
//! `{"id":1,"method":"…","params":{…}}`; answers are `{"id":1,"result":{…}}` or
//! `{"id":1,"error":{"message":"…"}}`; the server also pushes
//! `{"method":"…","params":{…}}` notifications.

mod text;

use ide_core::{CancellationToken, IdeEvent, SymbolKind};
use ide_index::{IndexOptions, IndexRoots, ProjectIndex, SymbolFilter};
use ide_language::{LanguageRegistry, Syntax};
use ise_types::{
    Config, DirsParams, FileRow, FilesChangedParams, IndexStatus, InitializeParams, PathParams, RequestIdParams,
    Rows, SearchParams, SymbolRow, SymbolSearchParams, TextSearchParams,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn main() {
    let writer = Arc::new(Writer::new());
    let server = Arc::new(Server { writer: writer.clone(), open: RwLock::default(), text: Mutex::default() });
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(error) => {
                writer.error(0, &format!("invalid request: {error}"));
                continue;
            }
        };
        let id = request.get("id").and_then(Value::as_u64).unwrap_or(0);
        let method = request.get("method").and_then(Value::as_str).unwrap_or_default().to_owned();
        let params = request.get("params").cloned().unwrap_or(Value::Null);
        server.dispatch(id, &method, params);
    }
}

/// Serializes every message on the single stdout pipe.
struct Writer(Mutex<std::io::Stdout>);

impl Writer {
    fn new() -> Self {
        Self(Mutex::new(std::io::stdout()))
    }

    fn send(&self, value: &Value) {
        let mut out = self.0.lock();
        let _ = writeln!(out, "{value}");
        let _ = out.flush();
    }

    fn result(&self, id: u64, result: Value) {
        self.send(&json!({ "id": id, "result": result }));
    }

    fn error(&self, id: u64, message: &str) {
        self.send(&json!({ "id": id, "error": { "message": message } }));
    }

    fn notify(&self, method: &str, params: Value) {
        self.send(&json!({ "method": method, "params": params }));
    }
}

/// An opened workspace: the index and what it was opened with.
struct Open {
    index: Arc<ProjectIndex>,
    roots: Vec<PathBuf>,
    excludes: Vec<String>,
    options: IndexOptions,
    /// The unified size cap in bytes (same limit as symbol parsing); `None`
    /// searches files of any size.
    max_file_bytes: Option<u64>,
}

struct Server {
    writer: Arc<Writer>,
    open: RwLock<Option<Arc<Open>>>,
    text: Mutex<HashMap<String, CancellationToken>>,
}

impl Server {
    fn dispatch(self: &Arc<Self>, id: u64, method: &str, params: Value) {
        let outcome = match method {
            "initialize" => self.initialize(params),
            "setConfig" => self.set_config(params),
            "status" => self.status(),
            "rebuildIndex" => self.rebuild(),
            "searchFiles" => self.search_files(params),
            "searchDirs" => self.search_dirs(params),
            "recentFiles" => self.recent_files(params),
            "searchSymbols" => self.search_symbols(params),
            "textSearch" => self.text_search(params),
            "cancelTextSearch" => self.cancel_text_search(params),
            "filesChanged" => self.files_changed(params),
            "ignoreRulesChanged" => self.ignore_rules_changed(params),
            "markRecent" => self.mark_recent(params),
            "shutdown" => {
                self.open.write().take();
                std::process::exit(0);
            }
            other => Err(format!("unknown method {other}")),
        };
        match outcome {
            Ok(result) => self.writer.result(id, result),
            Err(message) => self.writer.error(id, &message),
        }
    }

    fn initialize(&self, params: Value) -> Result<Value, String> {
        let params: InitializeParams = parse(params)?;
        if params.roots.is_empty() {
            *self.open.write() = None;
            return Ok(json!({ "version": env!("CARGO_PKG_VERSION") }));
        }
        let open = open_index(&params.roots, &params.config, &self.writer)?;
        let version = env!("CARGO_PKG_VERSION");
        *self.open.write() = Some(open);
        Ok(json!({ "version": version }))
    }

    fn set_config(&self, params: Value) -> Result<Value, String> {
        let config: Config = parse(params)?;
        let Some(open) = self.open.read().clone() else { return Ok(json!({ "changed": false })) };
        let options = options_of(&config);
        let cap = text_cap(&config);
        let mut changed = open.index.set_scope(roots_of(&open.roots), config.exclude_files.clone());
        changed |= open.index.set_options(&options);
        let cap_changed = open.max_file_bytes != cap;
        if changed || cap_changed {
            *self.open.write() = Some(Arc::new(Open {
                index: open.index.clone(),
                roots: open.roots.clone(),
                excludes: config.exclude_files.clone(),
                options,
                max_file_bytes: cap,
            }));
        }
        Ok(json!({ "changed": changed || cap_changed }))
    }

    fn status(&self) -> Result<Value, String> {
        let Some(open) = self.open.read().clone() else {
            return Ok(serde_json::to_value(IndexStatus { indexing: false, files: 0, symbols: 0 }).unwrap());
        };
        let status = open.index.status();
        Ok(serde_json::to_value(IndexStatus {
            indexing: status.indexing,
            files: status.files,
            symbols: status.symbols,
        })
        .unwrap())
    }

    /// Drops the cache and indexes again from scratch.
    fn rebuild(&self) -> Result<Value, String> {
        let Some(open) = self.open.read().clone() else { return Ok(json!({})) };
        let roots: Vec<String> = open.roots.iter().map(|root| root.to_string_lossy().into_owned()).collect();
        let config = Config {
            exclude_files: open.excludes.clone(),
            symbol_index_includes: open.options.symbol_index_includes.clone(),
            max_index_file_mb: open.options.max_symbol_file_bytes.unwrap_or(0) as f64 / (1024.0 * 1024.0),
            hide_ignored: open.options.hide_ignored,
        };
        let cache = cache_dir(&open.roots[0]);
        self.open.write().take();
        drop(open);
        // Without this the store's snapshot would answer the reopen with a warm start.
        let _ = std::fs::remove_dir_all(&cache);
        let reopened = open_index(&roots, &config, &self.writer)?;
        *self.open.write() = Some(reopened);
        Ok(json!({}))
    }

    fn search_files(&self, params: Value) -> Result<Value, String> {
        let params: SearchParams = parse(params)?;
        let Some(open) = self.open.read().clone() else { return Ok(empty_rows()) };
        Ok(file_rows(
            open.index.find_files_with(&params.query, params.limit + 1, params.include_ignored),
            params.limit,
        ))
    }

    fn search_dirs(&self, params: Value) -> Result<Value, String> {
        let params: SearchParams = parse(params)?;
        let Some(open) = self.open.read().clone() else { return Ok(empty_rows()) };
        Ok(file_rows(open.index.find_dirs_with(&params.query, params.limit + 1, params.include_ignored), params.limit))
    }

    fn recent_files(&self, params: Value) -> Result<Value, String> {
        let params: SearchParams = parse(params)?;
        let Some(open) = self.open.read().clone() else { return Ok(empty_rows()) };
        // An empty query answers with the recent files, already filtered by the index.
        Ok(file_rows(open.index.find_files_with("", params.limit, params.include_ignored), params.limit))
    }

    fn search_symbols(&self, params: Value) -> Result<Value, String> {
        let params: SymbolSearchParams = parse(params)?;
        let Some(open) = self.open.read().clone() else { return Ok(empty_rows()) };
        let filter = match params.family.as_str() {
            "types" => SymbolFilter::Types,
            "functions" => SymbolFilter::Functions,
            "symbols" => SymbolFilter::Others,
            _ => SymbolFilter::All,
        };
        let found = open.index.find_symbols_with(&params.query, filter, params.limit + 1, params.include_ignored);
        let has_more = found.len() > params.limit;
        let items = found
            .into_iter()
            .take(params.limit)
            .map(|symbol| SymbolRow {
                name: symbol.name,
                kind: kind_name(symbol.kind),
                container: symbol.container,
                path: symbol.path.to_string_lossy().into_owned(),
                rel_path: symbol.rel_path,
                line: symbol.range.start.line,
                column: symbol.range.start.col,
                score: symbol.score,
            })
            .collect();
        Ok(serde_json::to_value(Rows { items, has_more }).unwrap())
    }

    fn text_search(self: &Arc<Self>, params: Value) -> Result<Value, String> {
        let params: TextSearchParams = parse(params)?;
        let Some(open) = self.open.read().clone() else {
            return Ok(json!({ "files": 0, "matches": 0, "hasMore": false, "cancelled": false }));
        };
        // A newer query for the same popup cancels the one still running.
        let mut running = self.text.lock();
        if let Some(previous) = running.remove(&params.request_id) {
            previous.cancel();
        }
        let cancel = CancellationToken::new();
        running.insert(params.request_id.clone(), cancel.clone());
        drop(running);

        let server = self.clone();
        std::thread::spawn(move || {
            let summary = text::run(&open, &server.writer, &params, &cancel);
            server.text.lock().remove(&params.request_id);
            server.writer.notify("textSearchDone", json!({ "requestId": params.request_id, "summary": summary }));
        });
        Ok(json!({ "started": true }))
    }

    fn cancel_text_search(&self, params: Value) -> Result<Value, String> {
        let params: RequestIdParams = parse(params)?;
        if let Some(token) = self.text.lock().remove(&params.request_id) {
            token.cancel();
        }
        Ok(json!({}))
    }

    fn files_changed(&self, params: Value) -> Result<Value, String> {
        let params: FilesChangedParams = parse(params)?;
        let Some(open) = self.open.read().clone() else { return Ok(json!({})) };
        let changed: Vec<PathBuf> = params.changed.iter().map(PathBuf::from).collect();
        let removed: Vec<PathBuf> = params.removed.iter().map(PathBuf::from).collect();
        open.index.update(&changed, &removed);
        Ok(json!({}))
    }

    fn ignore_rules_changed(&self, params: Value) -> Result<Value, String> {
        let params: DirsParams = parse(params)?;
        let Some(open) = self.open.read().clone() else { return Ok(json!({})) };
        let dirs: Vec<PathBuf> = params.dirs.iter().map(PathBuf::from).collect();
        open.index.ignore_rules_changed(&dirs);
        Ok(json!({}))
    }

    fn mark_recent(&self, params: Value) -> Result<Value, String> {
        let params: PathParams = parse(params)?;
        let Some(open) = self.open.read().clone() else { return Ok(json!({})) };
        open.index.mark_recent(Path::new(&params.path));
        Ok(json!({}))
    }
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, String> {
    serde_json::from_value(params).map_err(|error| format!("invalid params: {error}"))
}

fn empty_rows() -> Value {
    json!({ "items": [], "hasMore": false })
}

fn file_rows(found: Vec<ide_index::FileMatch>, limit: usize) -> Value {
    let has_more = found.len() > limit;
    let items = found
        .into_iter()
        .take(limit)
        .map(|file| FileRow {
            path: file.path.to_string_lossy().into_owned(),
            rel_path: file.rel_path,
            score: file.score,
        })
        .collect();
    serde_json::to_value(Rows { items, has_more }).unwrap()
}

/// The symbol kind as the host's taxonomy names it.
fn kind_name(kind: SymbolKind) -> String {
    let name = serde_json::to_value(kind).ok().and_then(|value| value.as_str().map(str::to_owned));
    name.unwrap_or_else(|| "unknown".to_owned())
}

fn options_of(config: &Config) -> IndexOptions {
    IndexOptions {
        max_symbol_file_bytes: Some((config.max_index_file_mb.max(0.0) * 1024.0 * 1024.0) as u64),
        symbol_index_includes: config.symbol_index_includes.clone(),
        hide_ignored: config.hide_ignored,
    }
}

/// The unified size cap: `max_index_file_mb` MB governs both symbol parsing and
/// text search; `<= 0` means no limit.
fn text_cap(config: &Config) -> Option<u64> {
    (config.max_index_file_mb > 0.0).then(|| (config.max_index_file_mb * 1024.0 * 1024.0) as u64)
}

fn roots_of(roots: &[PathBuf]) -> IndexRoots {
    IndexRoots { include_root: true, folders: roots.iter().skip(1).cloned().collect(), excludes: Default::default() }
}

/// `~/.cache/idea-search-everywhere/<sha256 of the project root, 16 hex chars>/`.
fn cache_dir(root: &Path) -> PathBuf {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(root.to_string_lossy().as_bytes());
    let key: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    home.join(".cache").join("idea-search-everywhere").join(key)
}

fn open_index(roots: &[String], config: &Config, writer: &Arc<Writer>) -> Result<Arc<Open>, String> {
    let paths: Vec<PathBuf> = roots.iter().map(PathBuf::from).collect();
    let root = paths[0].clone();
    let languages = Arc::new(LanguageRegistry::load(None).map_err(|error| error.to_string())?);
    let syntax = Arc::new(Syntax::new());
    let sink = {
        let writer = writer.clone();
        Arc::new(move |event: IdeEvent| {
            if let IdeEvent::IndexState { indexing, files, symbols } = event {
                writer.notify("indexState", json!({ "indexing": indexing, "files": files, "symbols": symbols }));
            }
        })
    };
    let index = ProjectIndex::open(
        &root,
        &cache_dir(&root),
        roots_of(&paths),
        config.exclude_files.clone(),
        options_of(config),
        languages,
        syntax,
        sink,
    )
    .map_err(|error| error.to_string())?;
    Ok(Arc::new(Open {
        index,
        roots: paths,
        excludes: config.exclude_files.clone(),
        options: options_of(config),
        max_file_bytes: text_cap(config),
    }))
}
