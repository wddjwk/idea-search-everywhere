//! Text search: literal, case-insensitive, streamed per file.
//!
//! Nothing is truncated: every matching line of every file reaches the host, so
//! the same query always yields the same set. The host sorts the rows and shows
//! as many as its own limit allows.

use crate::{Open, Writer};
use ide_core::CancellationToken;
use ide_search::{FileMatches, SearchContext, SearchQuery, SearchScope, search_filtered};
use ise_types::{TextRow, TextSearchParams, TextSearchSummary};
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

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
        // No match budget: cutting the search short is what made results differ
        // from one run to the next.
        max_matches: u32::MAX,
        context: SearchContext::Any,
        include_excluded: false,
        // No size skip either: a match in a large file is still a match.
        skip_large_files: false,
    };

    let emitted = AtomicUsize::new(0);
    let files = AtomicU32::new(0);
    let matches = AtomicU32::new(0);
    let mut cancelled = false;

    for root in &open.roots {
        if cancel.is_cancelled() {
            cancelled = true;
            break;
        }
        let index = &open.index;
        // The index's own scope decides what is searched: an excluded path is
        // never read, so a large repository's text search stays fast.
        let filter = |rel: &str| !index.is_excluded(&root.join(rel));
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
            matches.fetch_add(items.len() as u32, Ordering::Relaxed);
            emitted.fetch_add(items.len(), Ordering::Relaxed);
            writer.notify("textSearchChunk", json!({ "requestId": params.request_id, "items": items }));
        };
        match search_filtered(root, &query, Some(&filter), &|_| None, cancel, &on_file) {
            Ok(summary) => cancelled |= summary.cancelled,
            Err(error) => {
                writer.notify("textSearchError", json!({ "requestId": params.request_id, "message": error.to_string() }));
            }
        }
    }

    TextSearchSummary {
        files: files.load(Ordering::Relaxed),
        matches: matches.load(Ordering::Relaxed),
        limit_hit: false,
        cancelled: cancelled || cancel.is_cancelled(),
    }
}
