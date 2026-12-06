import * as vscode from "vscode";
import { fileIconKeyword } from "./fileIcons";
import { SECTION_TITLE, symbolIcon } from "./taxonomy";
import type { FileRow, Section, SymbolRow, TextRow } from "./types";

/** One result row, before it becomes a quick pick item. */
export type Row =
  | { kind: "symbol"; section: Section; row: SymbolRow }
  | { kind: "file"; section: Section; row: FileRow; project?: string }
  | { kind: "dir"; section: Section; row: FileRow }
  | { kind: "text"; section: Section; row: TextRow }
  | { kind: "action"; section: Section; id: string; title: string; category?: string; score?: number }
  | { kind: "more"; section: Section };

let icons: vscode.Uri | undefined;
const iconCache = new Map<string, vscode.Uri>();

/** The extension's `icons/` directory; set once at activation. */
export function setIconRoot(path: string): void {
  icons = vscode.Uri.file(path);
}

/** OpenIDEA's JetBrains icons, light and dark, as an item icon. */
function jetbrainsIcon(subdir: "files" | "", keyword: string): { light: vscode.Uri; dark: vscode.Uri } {
  const at = (theme: "light" | "dark") => {
    const key = `${subdir}/${keyword}/${theme}`;
    let uri = iconCache.get(key);
    if (!uri) {
      const file = `${keyword}-${theme}.svg`;
      uri = subdir ? vscode.Uri.joinPath(icons!, subdir, file) : vscode.Uri.joinPath(icons!, file);
      iconCache.set(key, uri);
    }
    return uri;
  };
  return { light: at("light"), dark: at("dark") };
}

function baseName(relPath: string): string {
  const at = relPath.replace(/\\/g, "/").lastIndexOf("/");
  return relPath.slice(at + 1);
}

function parentOf(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  const at = normalized.lastIndexOf("/");
  return at <= 0 ? "" : normalized.slice(0, at);
}

/** The second line of a file or folder row: its parent directory, `/` at the root. */
export function parentLabel(relPath: string): string {
  return parentOf(relPath.replace(/\/$/, "")) || "/";
}

export function toItem(row: Row, multiRoot: boolean): vscode.QuickPickItem {
  // A non-undefined kind keeps VS Code from filling `description` with the URI label.
  const kind = vscode.QuickPickItemKind.Default;
  switch (row.kind) {
    case "symbol": {
      const { name, container, relPath } = row.row;
      return {
        label: name,
        description: container ?? undefined,
        detail: relPath,
        iconPath: jetbrainsIcon("", symbolIcon(row.row.kind)),
        kind,
      };
    }
    case "text": {
      const { text, relPath, line } = row.row;
      return {
        label: text.trim() === "" ? " " : text,
        detail: `${relPath}:${line + 1}`,
        // A text hit shows the icon of the file it sits in.
        iconPath: jetbrainsIcon("files", fileIconKeyword(relPath)),
        kind,
      };
    }
    case "file": {
      const { relPath, path } = row.row;
      return {
        label: baseName(relPath),
        description: multiRoot ? row.project : undefined,
        detail: parentLabel(relPath),
        iconPath: new vscode.ThemeIcon("file"),
        resourceUri: vscode.Uri.file(path),
        kind,
      };
    }
    case "dir": {
      const { relPath, path } = row.row;
      return {
        label: baseName(relPath.replace(/\/$/, "")),
        detail: parentLabel(relPath),
        iconPath: new vscode.ThemeIcon("folder"),
        resourceUri: vscode.Uri.file(path),
        kind,
      };
    }
    case "action":
      return {
        label: row.title,
        description: row.category,
        detail: row.id,
        iconPath: new vscode.ThemeIcon("play"),
        kind,
      };
    case "more":
      return { label: `… 更多 ${SECTION_TITLE[row.section]}`, kind };
  }
}
