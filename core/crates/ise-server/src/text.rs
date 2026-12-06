//! Text search: literal, case-insensitive, over every file of the index scope.
//!
//! All roots are searched in parallel. The result is ordered by
//! `(rel path, line, column)` and only then cut to the host's limit: cutting a
//! parallel walk short is what made the results differ from one run to the next,
//! while cutting an ordered list keeps them identical. A bounded heap keeps just
//! the top-N rows as they arrive, so a query with tens of thousands of matches
//! never materialises them all.

use crate::{Open, Writer};
use ide_core::CancellationToken;
use ide_search::{FileMatches, SearchContext, SearchQuery, SearchScope, search_filtered};
use ise_types::{TextRow, TextSearchParams, TextSearchSummary};
use parking_lot::Mutex;
use serde_json::json;
use std::cmp::{Ordering, Reverse};
use std::collections::BinaryHeap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering as AtomicOrdering};

/// Rows per notification; the host renders them as they arrive.
const CHUNK: usize = 200;

/// One collected row, ordered exactly as the final list: `(rel path, line, column)`.
struct Row {
    key: (String, u32, u32),
    row: TextRow,
}

impl PartialEq for Row {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key
    }
}
impl Eq for Row {}
impl PartialOrd for Row {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Row {
    fn cmp(&self, other: &Self) -> Ordering {
        self.key.cmp(&other.key)
    }
}

/// The top-`limit` rows by `(rel path, line, column)`, plus the counts the summary
/// reports. Holding only the rows that can survive the cut keeps peak memory at
/// the limit instead of the whole match set.
#[derive(Default)]
struct Collector {
    heap: BinaryHeap<Reverse<Row>>,
    /// Every match found, before deduplication (what `matches` reports).
    matches: u64,
    /// Distinct rows seen, for `has_more`.
    unique: u64,
    limit: usize,
}

impl Collector {
    fn push_file(&mut self, mut items: Vec<TextRow>) {
        self.matches += items.len() as u64;
        items.sort_by(|a, b| a.line.cmp(&b.line).then(a.text_offset.cmp(&b.text_offset)));
        items.dedup_by(|a, b| a.line == b.line && a.text_offset == b.text_offset);
        for row in items {
            self.unique += 1;
            let key = (row.rel_path.clone(), row.line, row.text_offset);
            self.heap.push(Reverse(Row { key, row }));
            if self.heap.len() > self.limit {
                self.heap.pop();
            }
        }
    }
}

pub(crate) fn run(
    open: &Arc<Open>,
    writer: &Arc<Writer>,
    params: &TextSearchParams,
    cancel: &CancellationToken,
) -> TextSearchSummary {
    let cap = open.max_file_bytes;
    let collector = Arc::new(Mutex::new(Collector { limit: params.limit, ..Default::default() }));
    let files = AtomicU32::new(0);
    let cancelled = AtomicBool::new(false);

    // Every root searches at once; each root's walk is parallel in turn.
    std::thread::scope(|scope| {
        for root in &open.roots {
            let collector = collector.clone();
            let files = &files;
            let cancelled = &cancelled;
            let index = &open.index;
            let request_id = &params.request_id;
            scope.spawn(move || {
                let query = SearchQuery {
                    pattern: params.query.clone(),
                    is_regex: false,
                    case_sensitive: false,
                    whole_word: false,
                    include: Vec::new(),
                    exclude: Vec::new(),
                    scope: SearchScope::Project,
                    // No match budget: the cut is made on the ordered top-N.
                    max_matches: u32::MAX,
                    context: SearchContext::Any,
                    // Unchecked gitignore searches ignored files too; checked, the
                    // walker prunes them natively (no per-file classification).
                    include_excluded: params.include_ignored,
                    skip_large_files: cap.is_some(),
                    max_file_bytes: cap,
                };
                // The index's own scope decides what is searched: an excluded path
                // is never read, so a large repository's text search stays fast.
                let filter = |rel: &str| !index.is_excluded(&root.join(rel));
                let on_file = |file: FileMatches| {
                    if cancel.is_cancelled() {
                        return;
                    }
                    let rel_path = index.rel_of(&file.path).unwrap_or_else(|| file.rel_path.clone());
                    let items: Vec<TextRow> = file
                        .matches
                        .iter()
                        .filter(|line| !line.text.trim().is_empty())
                        .map(|line| TextRow {
                            path: file.path.to_string_lossy().into_owned(),
                            rel_path: rel_path.clone(),
                            line: line.line,
                            text: line.text.clone(),
                            text_offset: line.text_offset,
                        })
                        .collect();
                    if items.is_empty() {
                        return;
                    }
                    files.fetch_add(1, AtomicOrdering::Relaxed);
                    collector.lock().push_file(items);
                };
                match search_filtered(root, &query, Some(&filter), &|_| None, cancel, &on_file) {
                    Ok(summary) => {
                        if summary.cancelled {
                            cancelled.store(true, AtomicOrdering::Relaxed);
                        }
                    }
                    Err(error) => {
                        writer.notify("textSearchError", json!({ "requestId": request_id, "message": error.to_string() }));
                    }
                }
            });
        }
    });

    let mut collected = collector.lock();
    let mut rows: Vec<TextRow> = collected.heap.drain().map(|Reverse(row)| row.row).collect();
    rows.sort_by(|a, b| {
        a.rel_path.cmp(&b.rel_path).then(a.line.cmp(&b.line)).then(a.text_offset.cmp(&b.text_offset))
    });
    let has_more = collected.unique > params.limit as u64;
    let matches = collected.matches.min(u32::MAX as u64) as u32;
    rows.truncate(params.limit);

    for chunk in rows.chunks(CHUNK) {
        writer.notify("textSearchChunk", json!({ "requestId": params.request_id, "items": chunk }));
    }

    TextSearchSummary {
        files: files.load(AtomicOrdering::Relaxed),
        matches,
        has_more,
        cancelled: cancelled.load(AtomicOrdering::Relaxed) || cancel.is_cancelled(),
    }
}