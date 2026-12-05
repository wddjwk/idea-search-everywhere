import * as vscode from "vscode";
import type { Filters } from "./filters";
import { showFunnel } from "./filters";
import { Query } from "./controller";
import type { Server } from "./server";
import { TAB_ICON, TAB_TITLE, TABS } from "./taxonomy";
import { toItem } from "./ui";
import type { Row } from "./ui";
import type { Tab } from "./types";

/** How long typing settles before a search starts. */
const DEBOUNCE_MS = 60;

const FUNNEL = { iconPath: new vscode.ThemeIcon("filter"), tooltip: "过滤" };
const MORE = { iconPath: new vscode.ThemeIcon("ellipsis"), tooltip: "更多" };

const NO_RESULTS = "没有匹配的结果";
const SHOW_MORE = "显示更多…";

/** The popup currently on screen; `nextTab` / `previousTab` reach it through here. */
let active: Popup | undefined;

export function cycleTab(step: number): void {
  if (!active) return;
  const at = TABS.indexOf(active.tab);
  active.setTab(TABS[(at + step + TABS.length) % TABS.length]);
}

export class Popup {
  private readonly pick: vscode.QuickPick<vscode.QuickPickItem>;
  private readonly query: Query;
  /** The row behind each item, `undefined` for headers and the trailing rows. */
  private slots: Array<Row | undefined> = [];
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;
  tab: Tab;

  private constructor(
    private readonly server: Server,
    private readonly filters: Filters,
    showInternalCommands: boolean,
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
    this.pick.onDidChangeValue(() => this.schedule());
    this.pick.onDidAccept(() => void this.accept());
    this.pick.onDidTriggerButton((button) => void this.button(button));
    this.pick.onDidHide(() => this.dispose());
    this.applyChrome();
  }

  static show(
    server: Server,
    filters: Filters,
    showInternalCommands: boolean,
    onFilterChange: () => void,
    tab: Tab,
  ): Popup {
    // Opening again replaces the window on screen; dispose the old one first so
    // its context reset cannot land after this one's.
    active?.dispose();
    const popup = new Popup(server, filters, showInternalCommands, onFilterChange, tab);
    active = popup;
    // `valueSelection` stays undefined, which selects the whole pre-filled value:
    // typing replaces it.
    popup.pick.value = selectedText();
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

  private async run(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed) return;
    await this.query.run(this.tab, this.pick.value, () => this.render());
  }

  private render(): void {
    if (this.disposed) return;
    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const rows = this.query.entries(this.tab, this.pick.value);
    if (rows.length === 0) {
      this.slots = [];
      this.pick.items = [{ label: NO_RESULTS, alwaysShow: true }];
      return;
    }
    const items = rows.map((row) => ({ ...toItem(row, multiRoot), alwaysShow: true }));
    const slots: Array<Row | undefined> = rows.map((row) => row);
    if (this.query.hasMoreRows) {
      slots.push(undefined);
      items.push({ label: SHOW_MORE, alwaysShow: true });
    }
    this.slots = slots;
    this.pick.items = items;
    // Results always land on the top row.
    this.pick.activeItems = [items[0]];
  }

  private async accept(): Promise<void> {
    const item = this.pick.activeItems[0];
    if (!item || item.label === NO_RESULTS) return;
    if (item.label === SHOW_MORE) {
      if (this.query.showMore()) await this.run();
      return;
    }
    const row = this.slots[this.pick.items.indexOf(item)];
    if (!row) return;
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
    if (icon === "filter") {
      // Tab must not reach the popup while the funnel has the focus.
      await vscode.commands.executeCommand("setContext", "ideaSearchEverywhereActive", false);
      await showFunnel(this.filters, settingsGlobs(), () => {
        this.onFilterChange();
        void this.run();
      });
      await vscode.commands.executeCommand("setContext", "ideaSearchEverywhereActive", true);
      return;
    }    if (icon === "ellipsis") {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "重建索引", command: "ideaSearchEverywhere.rebuildIndex" },
          { label: "重置过滤器", command: "ideaSearchEverywhere.resetFilters" },
        ],
        { placeHolder: "更多" },
      );
      if (choice) await vscode.commands.executeCommand(choice.command);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.query.dispose();
    this.pick.dispose();
    if (active === this) {
      active = undefined;
      void vscode.commands.executeCommand("setContext", "ideaSearchEverywhereActive", false);
    }
  }
}

function settingsGlobs(): string[] {
  return vscode.workspace.getConfiguration("ideaSearchEverywhere").get<string[]>("excludeFiles") ?? [];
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
