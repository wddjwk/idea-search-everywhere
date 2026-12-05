import * as vscode from "vscode";
import type { Filters } from "./filters";
import { hiddenFormat, hiddenGlob, settingsGlobs } from "./filters";
import { byScore, matchText, mixItems, type Weighted } from "./rank";
import type { Server } from "./server";
import { inAllSymbolsSection, MIXED } from "./taxonomy";
import type { Row } from "./ui";
import type { FileRow, Section, SymbolRow, Tab, TextRow } from "./types";

/** Rows a section shows before "显示更多…". */
const ALL_SECTION_LIMIT = 6;
const TAB_LIMIT = 50;
const RECENT_LIMIT = 15;
const MORE_STEP = 25;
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
  private readonly limits = new Map<Section, number>();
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
    return hiddenFormat(relPath, this.filters) || hiddenGlob(relPath, this.filters, this.globs);
  }

  private limitFor(section: Section, tab: Tab): number {
    const existing = this.limits.get(section);
    if (existing !== undefined) return existing;
    const limit = tab === "all" ? ALL_SECTION_LIMIT : TAB_LIMIT;
    this.limits.set(section, limit);
    return limit;
  }

  /** Raises the limit of every section that still has rows; the caller re-runs the query. */
  showMore(): boolean {
    let grew = false;
    for (const [section, more] of this.hasMore) {
      if (!more) continue;
      this.limits.set(section, (this.limits.get(section) ?? 0) + MORE_STEP);
      grew = true;
    }
    return grew;
  }

  private put(section: Section, rows: Row[], hasMore: boolean): void {
    this.sections.set(section, rows);
    this.hasMore.set(section, hasMore);
  }

  /**
   * Runs `query` for `tab`, calling `onChange` every time a section answers and
   * once more, with `settled`, when the last one has. A newer call cancels the
   * previous one, whose results are then dropped.
   */
  async run(tab: Tab, query: string, onChange: (settled: boolean) => void): Promise<void> {
    const generation = ++this.generation;
    this.cancelText();
    this.sections.clear();
    this.hasMore.clear();
    this.globs = settingsGlobs();
    const live = () => !this.disposed && generation === this.generation;

    const trimmed = query.trim();
    if (!trimmed) {
      if ((tab === "all" || tab === "files") && !this.filters.hiddenSections.includes("files")) {
        try {
          const { items } = await this.server.recentFiles(RECENT_LIMIT, this.includeIgnored);
          if (!live()) return;
          this.put(
            "files",
            items.filter((row) => !this.hidden(row.relPath)).map((row) => this.fileRow(row)),
            false,
          );
        } catch {
          if (live()) this.put("files", [], false);
        }
      }
      onChange(true);
      return;
    }

    const wanted = new Set<Section>();
    if (tab === "all") {
      for (const section of MIXED) if (!this.filters.hiddenSections.includes(section)) wanted.add(section);
    } else {
      // A hidden section stays hidden on its own tab too: the funnel is not tab-specific.
      const section = tabSection(tab);
      if (!this.filters.hiddenSections.includes(section)) wanted.add(section);
    }

    const jobs: Promise<void>[] = [];
    for (const family of ["types", "functions", "symbols"] as const) {
      if (wanted.has(family)) jobs.push(this.symbols(family, trimmed, tab, live, onChange));
    }
    if (wanted.has("files")) jobs.push(this.files(trimmed, tab, live, onChange));
    if (wanted.has("actions")) jobs.push(this.actions(trimmed, tab, live, onChange));
    if (wanted.has("text") && trimmed.length >= MIN_TEXT_QUERY) jobs.push(this.text(trimmed, tab, live, onChange));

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
    try {
      const { items, hasMore } = await this.server.searchSymbols(query, family, allTab ? limit * 2 : limit, this.includeIgnored);
      if (!live()) return;
      const kept = items.filter((item) => !allTab || inAllSymbolsSection(item.kind));
      const rows = kept.slice(0, limit).map<Row>((row: SymbolRow) => ({ kind: "symbol", section: family, row }));
      this.put(family, rows, hasMore || kept.length > rows.length);
      onChange(false);
    } catch {
      if (live()) this.put(family, [], false);
    }
  }

  private async files(query: string, tab: Tab, live: () => boolean, onChange: (settled: boolean) => void): Promise<void> {
    const limit = this.limitFor("files", tab);
    try {
      const [files, dirs] = await Promise.all([
        this.server.searchFiles(query, limit, this.includeIgnored),
        this.server.searchDirs(query, limit),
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
      this.put("files", rows, files.hasMore || dirs.hasMore || merged.length > rows.length);
      onChange(false);
    } catch {
      if (live()) this.put("files", [], false);
    }
  }

  private async actions(query: string, tab: Tab, live: () => boolean, onChange: (settled: boolean) => void): Promise<void> {
    const limit = this.limitFor("actions", tab);
    const all = await collectActions(this.showInternalCommands);
    if (!live()) return;
    const matched: Array<ActionRow & { score: number }> = [];
    for (const action of all) {
      const hit = matchText(action.title, query, { wordAligned: true }) ?? matchText(action.id, query);
      if (hit) matched.push({ ...action, score: hit.score });
    }
    const rows = byScore(matched)
      .slice(0, limit)
      .map<Row>((action) => ({
        kind: "action",
        section: "actions",
        id: action.id,
        title: action.title,
        category: action.category,
      }));
    this.put("actions", rows, matched.length > rows.length);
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
      await this.server.textSearch(requestId, query, Math.max(limit, TEXT_FETCH));
      // A sidecar that goes away mid-search never answers: settle on its exit instead.
      await Promise.race([done, this.server.exited]);
      if (live()) publish();
    } catch {
      if (live()) this.put("text", [], false);
    } finally {
      offChunk();
    }
  }

  /** The rows to show, already ordered. */
  entries(tab: Tab, query: string): Row[] {
    if (!query.trim()) {
      return this.sections.get("files") ?? [];
    }
    if (tab !== "all") {
      return this.sections.get(tabSection(tab)) ?? [];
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
            }) as Row & Weighted,
        ),
      );
    }
    return mixItems(weighted, query.trim()).map((mixed) => mixed.item as Row);
  }

  /** Whether any section still has rows behind "显示更多…". */
  get hasMoreRows(): boolean {
    for (const more of this.hasMore.values()) if (more) return true;
    return false;
  }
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
