import * as vscode from "vscode";
import type { Filters } from "./filters";
import { hiddenGlob, settingsGlobs } from "./filters";
import { byScore, matchText, mixItems, type Weighted } from "./rank";
import type { Server } from "./server";
import { inAllSymbolsSection, MIXED } from "./taxonomy";
import type { Row } from "./ui";
import type { FileRow, Section, SymbolRow, Tab, TextRow } from "./types";

/** Rows a section shows in the All tab before its own "more" row. */
export const ALL_TAB_LIMIT = 15;
/** Rows a section shows on its own tab. */
export const TAB_LIMIT = 50;
/** What one "more" row adds, per tab. */
export const MORE_STEP_ALL = 15;
export const MORE_STEP_TAB = 50;
const RECENT_LIMIT = 15;
/** A section stops offering "more" once it holds this many rows. */
const SECTION_MAX = 200;
/** Text search needs at least this many characters. */
const MIN_TEXT_QUERY = 2;
/** The sidecar never sends more text rows than this unless the section asks for more. */
const TEXT_FETCH = 500;

export interface ActionRow {
  id: string;
  title: string;
  category?: string;
}

let cachedTitles: Map<string, { title: string; category?: string }> | undefined;

/** Command titles from every extension's manifest; ids without one fall back to the id. */
function commandTitles(): Map<string, { title: string; category?: string }> {
  if (cachedTitles) return cachedTitles;
  const map = new Map<string, { title: string; category?: string }>();
  for (const extension of vscode.extensions.all) {
    const commands = extension.packageJSON?.contributes?.commands;
    if (!Array.isArray(commands)) continue;
    for (const command of commands) {
      if (typeof command?.command !== "string" || typeof command?.title !== "string") continue;
      map.set(command.command, {
        title: command.title,
        category: typeof command.category === "string" ? command.category : undefined,
      });
    }
  }
  cachedTitles = map;
  return map;
}

/** Every command the Actions tab can run. */
export async function collectActions(showInternal: boolean): Promise<ActionRow[]> {
  const ids = new Set(await vscode.commands.getCommands(true));
  if (showInternal) {
    for (const id of await vscode.commands.getCommands(false)) if (id.startsWith("_")) ids.add(id);
  }
  const titles = commandTitles();
  return [...ids].map((id) => {
    const info = titles.get(id);
    return { id, title: info?.title ?? id, category: info?.category };
  });
}

/** The section a single tab shows. */
export function tabSection(tab: Tab): Section {
  switch (tab) {
    case "types":
      return "types";
    case "functions":
      return "functions";
    case "symbols":
      return "symbols";
    case "files":
      return "files";
    case "text":
      return "text";
    case "actions":
      return "actions";
    default:
      return "types";
  }
}

/** One query's results, section by section. */
export class Query {
  readonly sections = new Map<Section, Row[]>();
  readonly hasMore = new Map<Section, boolean>();
  /** Rows each section was asked for beyond its base limit, through its own "more" row. */
  private readonly extra = new Map<Section, number>();
  /** The tab and query the sections answer; a new one forgets every "more". */
  private key = "";
  private generation = 0;
  private textRequestId: string | undefined;
  private disposed = false;
  /** The settings globs of the running query; the funnel filters rows with them. */
  private globs: string[] = [];

  constructor(
    private readonly server: Server,
    private readonly filters: Filters,
    private readonly showInternalCommands: boolean,
  ) {}

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.cancelText();
  }

  private cancelText(): void {
    if (!this.textRequestId) return;
    const id = this.textRequestId;
    this.textRequestId = undefined;
    void this.server.cancelTextSearch(id).catch(() => undefined);
  }

  /** The searches answer with the ignored files only when the funnel asks for them. */
  private get includeIgnored(): boolean {
    return !this.filters.hideIgnored;
  }

  /** Whether the funnel hides a row of this path; the index scope never changes with it. */
  private hidden(relPath: string): boolean {
    return hiddenGlob(relPath, this.filters, this.globs);
  }

  /** Whether rows will be dropped here, so the source has to be over-fetched to fill the section. */
  private get narrowing(): boolean {
    return this.globs.some((glob) => !this.filters.disabledGlobs.includes(glob));
  }

  private limitFor(section: Section, tab: Tab): number {
    return (tab === "all" ? ALL_TAB_LIMIT : TAB_LIMIT) + (this.extra.get(section) ?? 0);
  }

  /** Raises one section's limit; the caller re-runs that section alone. */
  showMore(section: Section, tab: Tab): boolean {
    if (this.limitFor(section, tab) >= SECTION_MAX) return false;
    const step = tab === "all" ? MORE_STEP_ALL : MORE_STEP_TAB;
    this.extra.set(section, (this.extra.get(section) ?? 0) + step);
    return true;
  }

  private put(section: Section, rows: Row[], hasMore: boolean, tab: Tab): void {
    this.sections.set(section, rows);
    this.hasMore.set(section, hasMore && this.limitFor(section, tab) < SECTION_MAX);
  }

  /**
   * Runs `query` for `tab`, calling `onChange` every time a section answers and
   * once more, with `settled`, when the last one has. A newer call cancels the
   * previous one, whose results are then dropped. `only` re-runs just those
   * sections and keeps the rows of the others.
   */
  async run(tab: Tab, query: string, onChange: (settled: boolean) => void, only?: readonly Section[]): Promise<void> {
    const generation = ++this.generation;
    const key = `${tab}\u0000${query}`;
    if (key !== this.key) {
      this.key = key;
      this.extra.clear();
    }
    const trimmed = query.trim();
    // The recent-files list has no "more" row, so it never needs a partial run.
    const partial = only !== undefined && trimmed !== "";
    const wanted = new Set<Section>();
    if (tab === "all") {
      for (const section of MIXED) if (!this.filters.hiddenSections.includes(section)) wanted.add(section);
    } else {
      // The section checkboxes only shape the All tab: a tab of its own always shows.
      wanted.add(tabSection(tab));
    }
    const run = (section: Section) => !partial || only.includes(section);
    // A text search still streaming for the other sections must not be cut off.
    if (run("text")) this.cancelText();
    if (!partial) {
      this.sections.clear();
      this.hasMore.clear();
    }
    this.globs = settingsGlobs();
    const live = () => !this.disposed && generation === this.generation;

    if (!trimmed) {
      if (tab === "files" || (tab === "all" && !this.filters.hiddenSections.includes("files"))) {
        try {
          const { items } = await this.server.recentFiles(RECENT_LIMIT, this.includeIgnored);
          if (!live()) return;
          this.put(
            "files",
            items.filter((row) => !this.hidden(row.relPath)).map((row) => this.fileRow(row)),
            false,
            tab,
          );
        } catch {
          if (live()) this.put("files", [], false, tab);
        }
      }
      onChange(true);
      return;
    }

    const jobs: Promise<void>[] = [];
    for (const family of ["types", "functions", "symbols"] as const) {
      if (wanted.has(family) && run(family)) jobs.push(this.symbols(family, trimmed, tab, live, onChange));
    }
    if (wanted.has("files") && run("files")) jobs.push(this.files(trimmed, tab, live, onChange));
    if (wanted.has("actions") && run("actions")) jobs.push(this.actions(trimmed, tab, live, onChange));
    if (wanted.has("text") && trimmed.length >= MIN_TEXT_QUERY && run("text")) jobs.push(this.text(trimmed, tab, live, onChange));

    await Promise.all(jobs);
    if (live()) onChange(true);
  }

  private fileRow(row: FileRow): Row {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(row.path));
    return { kind: "file", section: "files", row, project: folder?.name };
  }

  private async symbols(
    family: "types" | "functions" | "symbols",
    query: string,
    tab: Tab,
    live: () => boolean,
    onChange: (settled: boolean) => void,
  ): Promise<void> {
    const limit = this.limitFor(family, tab);
    // The All tab's symbol section leaves types and functions out: they have
    // sections of their own, so over-fetch and drop them.
    const allTab = tab === "all" && family === "symbols";
    const fetch = this.narrowing ? limit * 4 + 1 : allTab ? limit * 2 + 1 : limit + 1;
    try {
      const { items, hasMore } = await this.server.searchSymbols(query, family, fetch, this.includeIgnored);
      if (!live()) return;
      const kept = rankSymbols(items, query).filter((item) => !allTab || inAllSymbolsSection(item.kind));
      const rows = kept.slice(0, limit).map<Row>((row: SymbolRow) => ({ kind: "symbol", section: family, row }));
      this.put(family, rows, hasMore || kept.length > rows.length, tab);
      onChange(false);
    } catch {
      if (live()) this.put(family, [], false, tab);
    }
  }

  private async files(query: string, tab: Tab, live: () => boolean, onChange: (settled: boolean) => void): Promise<void> {
    const limit = this.limitFor("files", tab);
    const fetch = this.narrowing ? limit * 4 + 1 : limit + 1;
    try {
      const [files, dirs] = await Promise.all([
        this.server.searchFiles(query, fetch, this.includeIgnored),
        this.server.searchDirs(query, fetch, this.includeIgnored),
      ]);
      if (!live()) return;
      // Folders rank with the files; on equal scores the file comes first.
      const merged = [
        ...files.items.map((row) => ({ score: row.score, folder: false, row: this.fileRow(row) })),
        ...dirs.items.map((row) => ({ score: row.score, folder: true, row: { kind: "dir", section: "files", row } as Row })),
      ]
        .filter((entry) => !this.hidden(relPathOf(entry.row)))
        .sort((a, b) => b.score - a.score || Number(a.folder) - Number(b.folder));
      const rows = merged.slice(0, limit).map((entry) => entry.row);
      this.put("files", rows, files.hasMore || dirs.hasMore || merged.length > rows.length, tab);
      onChange(false);
    } catch {
      if (live()) this.put("files", [], false, tab);
    }
  }

  private async actions(query: string, tab: Tab, live: () => boolean, onChange: (settled: boolean) => void): Promise<void> {
    const limit = this.limitFor("actions", tab);
    const all = await collectActions(this.showInternalCommands);
    if (!live()) return;
    const matched: Array<ActionRow & { score: number }> = [];
    for (const action of all) {
      const score = actionScore(action, query);
      if (score !== undefined) matched.push({ ...action, score });
    }
    const rows = byScore(matched)
      .slice(0, limit)
      .map<Row>((action) => ({
        kind: "action",
        section: "actions",
        id: action.id,
        title: action.title,
        category: action.category,
        score: action.score,
      }));
    this.put("actions", rows, matched.length > rows.length, tab);
    onChange(false);
  }

  private async text(query: string, tab: Tab, live: () => boolean, onChange: (settled: boolean) => void): Promise<void> {
    const limit = this.limitFor("text", tab);
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.textRequestId = requestId;
    const rows: TextRow[] = [];
    const seen = new Set<string>();
    /** The sidecar cut the matches short: there are more than it sent. */
    let truncated = false;
    const publish = () => {
      // Files complete out of order, so sort: the same query then always reads
      // the same, row for row.
      rows.sort((a, b) => a.relPath.localeCompare(b.relPath) || a.line - b.line || a.textOffset - b.textOffset);
      const shown = rows.slice(0, limit);
      this.put(
        "text",
        shown.map<Row>((row) => ({ kind: "text", section: "text", row })),
        truncated || rows.length > shown.length,
        tab,
      );
      onChange(false);
    };
    const offChunk = this.server.onTextChunk((chunk) => {
      if (!live() || chunk.requestId !== requestId) return;
      for (const row of chunk.items) {
        if (this.hidden(row.relPath)) continue;
        const key = `${row.path}:${row.line}:${row.textOffset}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
      }
      publish();
    });
    const done = new Promise<void>((resolve) => {
      const offDone = this.server.onTextSearchDone((finished) => {
        if (finished.requestId !== requestId) return;
        truncated = finished.summary.hasMore;
        offDone();
        resolve();
      });
    });
    try {
      await this.server.textSearch(requestId, query, Math.max(limit, TEXT_FETCH), this.includeIgnored);
      // A sidecar that goes away mid-search never answers: settle on its exit instead.
      await Promise.race([done, this.server.exited]);
      if (live()) publish();
    } catch {
      if (live()) this.put("text", [], false, tab);
    } finally {
      offChunk();
    }
  }

  /** The rows to show, already ordered, each section's "more" row included. */
  entries(tab: Tab, query: string): Row[] {
    if (!query.trim()) {
      return this.sections.get("files") ?? [];
    }
    const more = (section: Section): Row => ({ kind: "more", section });
    if (tab !== "all") {
      const section = tabSection(tab);
      const rows = this.sections.get(section) ?? [];
      return this.hasMore.get(section) ? [...rows, more(section)] : rows;
    }

    const weighted = new Map<Section, Array<Row & Weighted>>();
    for (const section of MIXED) {
      weighted.set(
        section,
        (this.sections.get(section) ?? []).map(
          (row) =>
            ({
              ...row,
              section,
              label: rowLabel(row),
              rel: row.kind === "file" || row.kind === "dir" ? row.row.relPath : undefined,
              score: row.kind === "action" ? row.score : undefined,
              container: row.kind === "symbol" ? row.row.container : undefined,
            }) as Row & Weighted,
        ),
      );
    }
    const mixed = mixItems(weighted, query.trim()).map((entry) => entry.item as Row);
    // One "more" row per section that still has rows, after the interleaved ones.
    return [...mixed, ...MIXED.filter((section) => this.hasMore.get(section)).map(more)];
  }
}

/**
 * Index order is authoritative inside each tier: exact names first, then the
 * rest as the index ranked them. A symbol the index reports twice is one row.
 */
function rankSymbols(items: SymbolRow[], query: string): SymbolRow[] {
  const seen = new Set<string>();
  const exact: SymbolRow[] = [];
  const rest: SymbolRow[] = [];
  const needle = query.trim().toLowerCase();
  for (const item of items) {
    const key = `${item.path}\u0000${item.line}\u0000${item.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    (item.name.toLowerCase() === needle ? exact : rest).push(item);
  }
  return [...exact, ...rest];
}

/** An action's match degree, the way IDEA scores Find Action: the title, then its category and id. */
function actionScore(action: ActionRow, query: string): number | undefined {
  const title = matchText(action.title, query, { wordAligned: true });
  if (title) return title.score;
  const category = action.category ? (matchText(action.category, query, { wordAligned: true })?.score ?? -Infinity) : -Infinity;
  const id = action.id.toLowerCase().includes(query.toLowerCase()) ? 0 : -Infinity;
  const score = Math.max(category, id) - 400;
  return Number.isFinite(score) ? score : undefined;
}

/** The path a row points at, empty for the rows that point at a command. */
function relPathOf(row: Row): string {
  switch (row.kind) {
    case "symbol":
    case "file":
    case "dir":
    case "text":
      return row.row.relPath;
    default:
      return "";
  }
}

function rowLabel(row: Row): string {
  switch (row.kind) {
    case "symbol":
      return row.row.name;
    case "file":
    case "dir":
      return row.row.relPath.replace(/\/$/, "").split("/").pop() ?? row.row.relPath;
    case "text":
      return row.row.text;
    case "action":
      return row.title;
    case "more":
      return "";
  }
}
