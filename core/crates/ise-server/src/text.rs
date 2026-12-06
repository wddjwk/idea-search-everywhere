//! Text search: literal, case-insensitive, over every file of the index scope.
//!
//! The whole result is collected, ordered by `(rel path, line, column)` and only
//! then cut to the host's limit: cutting a parallel walk short is what made the
//! results differ from one run to the next, while cutting an ordered list keeps
//! them identical.

use crate::{Open, Writer};
use ide_core::CancellationToken;
use ide_search::{FileMatches, SearchContext, SearchQuery, SearchScope, search_filtered};
use ise_types::{TextRow, TextSearchParams, TextSearchSummary};
use parking_lot::Mutex;
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

/// Rows per notification; the host renders them as they arrive.
const CHUNK: usize = 200;

pub(crate) fn run(
    open: &Arc<Open>,
    writer: &Arc<Writer>,
    params: &TextSearchParams,
    cancel: &CancellationToken,
) -> TextSearchSummary {
    let query = SearchQuery {
        pattern: params.query.clone(),
        is_regex: false,
        case_sensitive: false,
        whole_word: false,
        include: Vec::new(),
        exclude: Vec::new(),
        scope: SearchScope::Project,
        // No match budget: the cut is made below, on the ordered list.
        max_matches: u32::MAX,
        context: SearchContext::Any,
        // The funnel's gitignore switch: unchecked, ignored files are read too.
        include_excluded: params.include_ignored,
        // No size skip either: a match in a large file is still a match.
        skip_large_files: false,
    };

    let files = AtomicU32::new(0);
    let collected: Mutex<Vec<TextRow>> = Mutex::new(Vec::new());
    let mut cancelled = false;
    // The walk prunes ignored folders but still visits ignored files, so the
    // funnel's switch needs the classifier on top.
    let ignored = open.index.ignored_filter();

    for root in &open.roots {
        if cancel.is_cancelled() {
            cancelled = true;
            break;
        }
        let index = &open.index;
        // The index's own scope decides what is searched: an excluded path is
        // never read, so a large repository's text search stays fast.
        let filter = |rel: &str| {
            let path = root.join(rel);
            !index.is_excluded(&path) && (params.include_ignored || !ignored.is_ignored(&path, false))
        };
        let on_file = |file: FileMatches| {
            if cancel.is_cancelled() {
                return;
            }
            let items: Vec<TextRow> = file
                .matches
                .iter()
                .filter(|line| !line.text.trim().is_empty())
                .map(|line| TextRow {
                    path: file.path.to_string_lossy().into_owned(),
                    rel_path: index.rel_of(&file.path).unwrap_or_else(|| file.rel_path.clone()),
                    line: line.line,
                    text: line.text.clone(),
                    text_offset: line.text_offset,
                })
                .collect();
            if items.is_empty() {
                return;
            }
            files.fetch_add(1, Ordering::Relaxed);
            collected.lock().extend(items);
        };
        match search_filtered(root, &query, Some(&filter), &|_| None, cancel, &on_file) {
            Ok(summary) => cancelled |= summary.cancelled,
            Err(error) => {
                writer.notify("textSearchError", json!({ "requestId": params.request_id, "message": error.to_string() }));
            }
        }
    }

    let mut rows = collected.into_inner();
    let matches = rows.len() as u32;
    rows.sort_by(|a, b| {
        a.rel_path.cmp(&b.rel_path).then(a.line.cmp(&b.line)).then(a.text_offset.cmp(&b.text_offset))
    });
    rows.dedup_by(|a, b| a.rel_path == b.rel_path && a.line == b.line && a.text_offset == b.text_offset);
    let has_more = rows.len() > params.limit;
    rows.truncate(params.limit);

    for chunk in rows.chunks(CHUNK) {
        writer.notify("textSearchChunk", json!({ "requestId": params.request_id, "items": chunk }));
    }

    TextSearchSummary {
        files: files.load(Ordering::Relaxed),
        matches,
        has_more,
        cancelled: cancelled || cancel.is_cancelled(),
    }
}
