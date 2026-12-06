import { readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import * as vscode from "vscode";
import { loadFilters, readConfig, resetFilters, saveFilters, type Filters } from "./filters";
import { Popup, cycleTab, refreshActive } from "./popup";
import { Server } from "./server";
import { setIconRoot } from "./ui";
import type { Tab } from "./types";

/** Watcher events are batched for this long before they reach the sidecar. */
const BATCH_MS = 200;

/** Files whose content decides what the index walks. */
const IGNORE_RULES = new Set([".gitignore", ".ignore"]);

let server: Server | undefined;
let status: vscode.StatusBarItem | undefined;
let filters: Filters;
/** Nothing is drawn until the first hotkey: opening VS Code must stay silent. */
let uiStarted = false;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // Tab must belong to the editor until a popup is on screen; a key left set by
  // an earlier session would otherwise keep it.
  void vscode.commands.executeCommand("setContext", "ideaSearchEverywhereActive", false);
  setIconRoot(vscode.Uri.joinPath(context.extensionUri, "icons").fsPath);
  pruneOtherPlatforms(context.extensionPath);
  pruneOldVersions(context);
  filters = loadFilters(context);

  const output = vscode.window.createOutputChannel("IDEA Search Everywhere");
  context.subscriptions.push(output);

  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.command = "ideaSearchEverywhere.rebuildIndex";
  status.tooltip = "重建索引";
  context.subscriptions.push(status);

  server = new Server(context.extensionPath, output);
  let indexing = false;
  server.onIndexState((state) => {
    // A finished rescan answers with rows the open popup has not seen yet.
    if (indexing && !state.indexing) refreshActive();
    indexing = state.indexing;
    renderStatus(state.indexing, state.files);
  });
  context.subscriptions.push({ dispose: () => server?.dispose() });
  await startServer(output);

  // The funnel filters rows in the host, so a section or gitignore toggle never
  // touches the index; a glob it switched off leaves the index scope instead.
  const onFilterChange = () => {
    void saveFilters(context, filters);
    pushConfig();
  };

  const open = (tab: Tab) => () => {
    if (!server?.running) {
      void vscode.window.showWarningMessage("IDEA Search Everywhere: 索引服务未运行");
      return;
    }
    uiStarted = true;
    Popup.show(server, filters, showInternalCommands(), onFilterChange, tab);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("ideaSearchEverywhere.open", open("all")),
    ...(["all", "types", "functions", "text", "symbols", "files", "actions"] as const).map((tab) =>
      vscode.commands.registerCommand(`ideaSearchEverywhere.openTab.${tab}`, open(tab)),
    ),
    vscode.commands.registerCommand("ideaSearchEverywhere.nextTab", () => cycleTab(1)),
    vscode.commands.registerCommand("ideaSearchEverywhere.previousTab", () => cycleTab(-1)),
    vscode.commands.registerCommand("ideaSearchEverywhere.resetFilters", async () => {
      Object.assign(filters, resetFilters());
      await saveFilters(context, filters);
      pushConfig();
      refreshActive();
    }),
    vscode.commands.registerCommand("ideaSearchEverywhere.rebuildIndex", () => {
      void server?.rebuildIndex();
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("ideaSearchEverywhere") || event.affectsConfiguration("files.exclude")) {
        pushConfig();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void startServer(output)),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && editor.document.uri.scheme === "file") server?.markRecent(editor.document.uri.fsPath);
    }),
  );

  watch(context);
}

/**
 * The package carries one sidecar per platform so that it installs anywhere;
 * the ones this machine can never run are deleted on the first activation.
 */
function pruneOtherPlatforms(extensionPath: string): void {
  const bin = join(extensionPath, "bin");
  const keep = Server.platformDir();
  try {
    for (const entry of readdirSync(bin, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === keep) continue;
      rmSync(join(bin, entry.name), { recursive: true, force: true });
    }
  } catch {
    // A read-only extension folder is fine: the right binary is picked anyway.
  }
}

/**
 * VS Code unpacks every version into its own `<id>-<version>` folder and never
 * removes the one it replaced, so each reinstall leaves a full copy behind.
 * The folders its registry no longer lists are deleted here; the folder it
 * still points at is left alone, because another window may be running it.
 */
function pruneOldVersions(context: vscode.ExtensionContext): void {
  const parent = dirname(context.extensionPath);
  const mine = basename(context.extensionPath);
  const prefix = `${context.extension.id}-`;
  let registered: Set<string>;
  try {
    const entries = JSON.parse(readFileSync(join(parent, "extensions.json"), "utf8")) as Array<{ relativeLocation?: string }>;
    registered = new Set(entries.map((entry) => entry.relativeLocation).filter((name): name is string => typeof name === "string"));
  } catch {
    // Without the registry the folders cannot be told apart from the live ones.
    return;
  }
  try {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      if (entry.name === mine || registered.has(entry.name)) continue;
      rmSync(join(parent, entry.name), { recursive: true, force: true });
    }
  } catch {
    // A locked folder is left for the next activation.
  }
}

export function deactivate(): void {
  server?.dispose();
  server = undefined;
}

function showInternalCommands(): boolean {
  return vscode.workspace.getConfiguration("ideaSearchEverywhere").get<boolean>("showInternalCommands") ?? false;
}

function pushConfig(): void {
  void server?.setConfig(readConfig(filters.disabledGlobs)).catch(() => undefined);
}

async function startServer(output: vscode.OutputChannel): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0 || !server) return;
  server.stop();
  server.start();
  try {
    await server.initialize({ roots: folders.map((folder) => folder.uri.fsPath), ...readConfig(filters.disabledGlobs) });
  } catch (error) {
    output.appendLine(`initialize failed: ${String(error)}`);
    void vscode.window.showWarningMessage(`IDEA Search Everywhere: 索引服务启动失败（${String(error)}）`);
    return;
  }
  const state = await server.status().catch(() => undefined);
  if (state) renderStatus(state.indexing, state.files);
}

/** Watches every root and forwards batched create/change/delete events. */
function watch(context: vscode.ExtensionContext): void {
  const changed = new Set<string>();
  const removed = new Set<string>();
  const ruleDirs = new Set<string>();
  let timer: NodeJS.Timeout | undefined;

  const flush = () => {
    timer = undefined;
    if (!server?.running) return;
    if (ruleDirs.size) {
      server.ignoreRulesChanged([...ruleDirs]);
      ruleDirs.clear();
    }
    if (changed.size || removed.size) {
      server.filesChanged([...changed], [...removed]);
      changed.clear();
      removed.clear();
    }
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, BATCH_MS);
  };
  const note = (uri: vscode.Uri, deleted: boolean) => {
    if (isIgnoreRule(uri)) ruleDirs.add(ruleScope(uri));
    if (deleted) removed.add(uri.fsPath);
    else changed.add(uri.fsPath);
    schedule();
  };

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));
    watcher.onDidCreate((uri) => note(uri, false));
    watcher.onDidChange((uri) => note(uri, false));
    watcher.onDidDelete((uri) => note(uri, true));
    context.subscriptions.push(watcher);
  }
}

function isIgnoreRule(uri: vscode.Uri): boolean {
  const name = uri.path.split("/").pop() ?? "";
  return IGNORE_RULES.has(name) || uri.path.endsWith("/.git/info/exclude");
}

/** The subtree an ignore-rule file governs: its own folder, or the repository for `info/exclude`. */
function ruleScope(uri: vscode.Uri): string {
  const dir = vscode.Uri.joinPath(uri, "..");
  return uri.path.endsWith("/.git/info/exclude") ? vscode.Uri.joinPath(dir, "..", "..").fsPath : dir.fsPath;
}

function renderStatus(indexing: boolean, files: number): void {
  if (!status || !uiStarted) return;
  if (!indexing) {
    status.hide();
    return;
  }
  status.text = `$(sync~spin) 索引中 ${files}`;
  status.show();
}
