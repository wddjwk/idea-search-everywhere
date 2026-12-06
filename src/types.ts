/** Wire types of the sidecar protocol (newline-delimited JSON over stdio). */

export type Tab = "all" | "types" | "functions" | "text" | "symbols" | "files" | "actions";

/** The sections the All tab fuses, in the order ties are broken. */
export type Section = "types" | "files" | "functions" | "symbols" | "actions" | "text";

export type Family = "types" | "functions" | "symbols" | "all";

export interface Config {
  /** Globs the index and the text search leave out entirely. */
  excludeFiles: string[];
  symbolIndexIncludes: string[];
  /** The single size limit (MB): above it a file is name-only — no symbols, no text search. */
  maxIndexFileMb: number;
  /** Prune gitignore-matched files from the index scope (the funnel's gitignore switch). */
  hideIgnored: boolean;
}

export interface InitializeParams extends Config {
  /** The project root first, then the additional content roots. */
  roots: string[];
}

export interface IndexStatus {
  indexing: boolean;
  files: number;
  symbols: number;
}

export interface FileRow {
  path: string;
  relPath: string;
  score: number;
  /** Matched UTF-16 indices within `relPath`. */
  indices: number[];
}

export interface SymbolRow {
  name: string;
  kind: string;
  container: string | null;
  path: string;
  relPath: string;
  line: number;
  column: number;
  score: number;
  /** Matched UTF-16 indices within `name`. */
  indices: number[];
}

export interface TextRow {
  path: string;
  relPath: string;
  /** 0-based line. */
  line: number;
  /** The line, truncated around the match for very long lines. */
  text: string;
  /** UTF-16 column ranges within `text`. */
  ranges: [number, number][];
  /** Column offset of `text` in the real line. */
  textOffset: number;
}

export interface SearchFilesResult {
  items: FileRow[];
  hasMore: boolean;
}

export interface SearchSymbolsResult {
  items: SymbolRow[];
  hasMore: boolean;
}

export interface TextSearchResult {
  started: boolean;
}

export interface TextSearchDone {
  requestId: string;
  summary: {
    files: number;
    /** Every match found, including the ones the sidecar left out. */
    matches: number;
    /** Whether the sidecar cut the matches to the requested limit. */
    hasMore: boolean;
    cancelled: boolean;
  };
}

export interface TextSearchChunk {
  requestId: string;
  items: TextRow[];
}

export interface RpcRequest {
  id: number;
  method: string;
  params?: unknown;
}

export interface RpcResponse {
  id: number;
  result?: unknown;
  error?: { message: string };
}

export interface RpcNotification {
  method: string;
  params?: unknown;
}
