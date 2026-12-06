import * as vscode from "vscode";
import type { Filters } from "./filters";
import { settingsGlobs, showFunnel } from "./filters";
import { Query } from "./controller";
import type { Server } from "./server";
import { TAB_ICON, TAB_TITLE, TABS } from "./taxonomy";
import { toItem } from "./ui";
import type { Row } from "./ui";
import type { Section, Tab } from "./types";

/** How long typing settles before a search starts. */
const DEBOUNCE_MS = 60;
/** Sections answer one by one; one frame keeps the list from jumping per section. */
const FRAME_MS = 16;

const FUNNEL = { iconPath: new vscode.ThemeIcon("filter"), tooltip: "过滤" };
const MORE = { iconPath: new vscode.ThemeIcon("ellipsis"), tooltip: "更多" };

const NO_RESULTS = "没有匹配的结果";

/** The popup currently on screen; `nextTab` / `previousTab` reach it through here. */
let active: Popup | undefined;
/** The last query that ran; the next popup opens on it, selected, with its results. */
let lastQuery = "";

export function cycleTab(step: number): void {
  if (!active) return;
  const at = TABS.indexOf(active.tab);
  active.setTab(TABS[(at + step + TABS.length) % TABS.length]);
}

/** Re-runs the query of the popup on screen, if there is one. */
export function refreshActive(): void {
  active?.refresh();
}

export class Popup {
  private readonly pick: vscode.QuickPick<vscode.QuickPickItem>;
  private readonly query: Query;
  /** The row behind each item. */
  private slots: Row[] = [];
  private timer: NodeJS.Timeout | undefined;
  private frame: NodeJS.Timeout | undefined;
  /** The rows of the last render request, and whether it closed the query. */
  private pending: { rows: Row[]; settled: boolean } | undefined;
  /** The query the last run answered; a different one starts its results on the top row. */
  private answered = "";
  /** The next render puts the cursor on the first row. */
  private selectFirst = false;
  /** The section whose "more" row the next render puts the cursor back on. */
  private reselect: Section | undefined;
  private disposed = false;
  tab: Tab;

  private constructor(
    private readonly server: Server,
    private readonly filters: Filters,
    private readonly showInternalCommands: boolean,
    private readonly onFilterChange: () => void,
    tab: Tab,
  ) {
    this.tab = tab;
    this.pick = vscode.window.createQuickPick();
    this.query = new Query(server, filters, showInternalCommands);
    // `sortByLabel` is not in the published typings, but the extension host
    // forwards it: without it VS Code re-sorts the rows by its own label match
    // and the index's ranking is lost.
    const internal = this.pick as unknown as { sortByLabel?: boolean };
    if ("sortByLabel" in internal) internal.sortByLabel = false;
    this.pick.matchOnDescription = false;
    this.pick.matchOnDetail = false;
    // Replacing the items must not scroll a list the user has scrolled.
    this.pick.keepScrollPosition = true;
    this.pick.onDidChangeValue(() => this.schedule());
    this.pick.onDidAccept(() => void this.accept());
    this.pick.onDidTriggerButton((button) => void this.button(button));
    this.pick.onDidHide(() => this.dispose());
    this.applyChrome();
  }

  /** Opens the popup; `value` keeps a query the user was in the middle of. */
  static show(
    server: Server,
    filters: Filters,
    showInternalCommands: boolean,
    onFilterChange: () => void,
    tab: Tab,
    value?: string,
  ): Popup {
    // Opening again replaces the window on screen; dispose the old one first so
    // its context reset cannot land after this one's.
    active?.dispose();
    const popup = new Popup(server, filters, showInternalCommands, onFilterChange, tab);
    active = popup;
    // `valueSelection` stays undefined, which selects the whole pre-filled value:
    // typing replaces it.
    popup.pick.value = value ?? (selectedText() || lastQuery);
    popup.pick.show();
    void vscode.commands.executeCommand("setContext", "ideaSearchEverywhereActive", true);
    void popup.run();
    return popup;
  }

  setTab(tab: Tab): void {
    if (tab === this.tab) return;
    this.tab = tab;
    this.applyChrome();
    void this.run();
  }

  /** Runs the query again; the funnel and a finished re-index call it. */
  refresh(): void {
    void this.run();
  }

  private applyChrome(): void {
    this.pick.title = `搜索 · ${TAB_TITLE[this.tab]}`;
    this.pick.buttons = [
      ...TABS.map((tab) => ({ iconPath: new vscode.ThemeIcon(TAB_ICON[tab]), tooltip: TAB_TITLE[tab] })),
      FUNNEL,
      MORE,
    ];
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), DEBOUNCE_MS);
  }

  private async run(only?: readonly Section[]): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed) return;
    // A query still in flight must not paint over this one's rows.
    if (this.frame) {
      clearTimeout(this.frame);
      this.frame = undefined;
    }
    this.pending = undefined;
    const key = `${this.tab}\u0000${this.pick.value}`;
    this.selectFirst = key !== this.answered;
    this.answered = key;
    if (this.pick.value.trim()) lastQuery = this.pick.value.trim();
    this.pick.busy = true;
    await this.query.run(this.tab, this.pick.value, (settled) => this.render(settled), only);
  }

  private render(settled: boolean): void {
    if (this.disposed) return;
    this.pending = { rows: this.query.entries(this.tab, this.pick.value), settled };
    if (this.frame) clearTimeout(this.frame);
    this.frame = setTimeout(() => {
      this.frame = undefined;
      this.flush();
    }, FRAME_MS);
  }

  private flush(): void {
    const pending = this.pending;
    if (this.disposed || !pending) return;
    this.pending = undefined;
    const { rows, settled } = pending;
    if (settled) this.pick.busy = false;
    // Between two sections an empty list reads as "no results": keep the old
    // one until the query has settled.
    if (rows.length === 0 && this.pick.busy) return;
    if (rows.length === 0) {
      this.slots = [];
      this.pick.items = [{ label: NO_RESULTS, alwaysShow: true }];
      return;
    }
    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const items = rows.map((row) => ({ ...toItem(row, multiRoot), alwaysShow: true }));
    this.slots = rows;
    this.pick.items = items;
    // A new query lands on its top row; the sections arriving behind it must
    // not drag the cursor back while the user is moving through the list.
    if (this.selectFirst) {
      this.selectFirst = false;
      this.pick.activeItems = [items[0]];
    }
    // After "more" the cursor stays on that section's row, which moved down.
    if (this.reselect) {
      const section = this.reselect;
      this.reselect = undefined;
      const at = rows.findIndex((row) => row.kind === "more" && row.section === section);
      if (at >= 0) this.pick.activeItems = [items[at]];
    }
  }

  private async accept(): Promise<void> {
    const item = this.pick.activeItems[0];
    if (!item || item.label === NO_RESULTS) return;
    const row = this.slots[this.pick.items.indexOf(item)];
    if (!row) return;
    if (row.kind === "more") {
      // Only the section that asked for more is fetched again.
      if (this.query.showMore(row.section, this.tab)) {
        this.reselect = row.section;
        await this.run([row.section]);
      }
      return;
    }
    this.pick.hide();
    await open(row, this.server);
  }

  private async button(button: vscode.QuickInputButton): Promise<void> {
    const icon = (button.iconPath as vscode.ThemeIcon | undefined)?.id;
    const tab = TABS.find((candidate) => TAB_ICON[candidate] === icon);
    if (tab) {
      this.setTab(tab);
      return;
    }
    // VS Code shows one quick input at a time: the panel below replaces this
    // popup, which is disposed on the way out. Keep the query and bring the
    // popup back with it, so a filter change is visible the moment it applies.
    // Escape and a click outside close the panel and take the popup with it.
    const { server, filters, showInternalCommands, onFilterChange } = this;
    const current = this.tab;
    const value = this.pick.value;
    const reopen = () => Popup.show(server, filters, showInternalCommands, onFilterChange, current, value);
    if (icon === "filter") {
      const applied = await showFunnel(this.filters, settingsGlobs(), () => this.onFilterChange());
      if (applied) reopen();
      return;
    }
    if (icon === "ellipsis") {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "重建索引", command: "ideaSearchEverywhere.rebuildIndex" },
          { label: "重置过滤器", command: "ideaSearchEverywhere.resetFilters" },
        ],
        { placeHolder: "更多" },
      );
      if (!choice) return;
      await vscode.commands.executeCommand(choice.command);
      reopen();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.frame) clearTimeout(this.frame);
    this.query.dispose();
    this.pick.dispose();
    if (active === this) {
      active = undefined;
      void vscode.commands.executeCommand("setContext", "ideaSearchEverywhereActive", false);
    }
  }
}

/** The active editor's selection, collapsed to one line. */
function selectedText(): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) return "";
  return editor.document.getText(editor.selection).replace(/\s+/g, " ").trim();
}

async function open(row: Row, server: Server): Promise<void> {
  switch (row.kind) {
    case "symbol":
      await showAt(vscode.Uri.file(row.row.path), new vscode.Position(row.row.line, row.row.column), server);
      break;
    case "text":
      await showAt(vscode.Uri.file(row.row.path), new vscode.Position(row.row.line, row.row.textOffset), server);
      break;
    case "file":
      await showAt(vscode.Uri.file(row.row.path), undefined, server);
      break;
    case "dir":
      await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(row.row.path));
      break;
    case "action":
      await vscode.commands.executeCommand(row.id);
      break;
    case "more":
      break;
  }
}

async function showAt(uri: vscode.Uri, position: vscode.Position | undefined, server: Server): Promise<void> {
  const document = await vscode.workspace.openTextDocument(uri);
  server.markRecent(uri.fsPath);
  await vscode.window.showTextDocument(document, {
    selection: position ? new vscode.Range(position, position) : undefined,
    preview: false,
  });
}
