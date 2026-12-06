import * as vscode from "vscode";
import { MIXED, SECTION_TITLE } from "./taxonomy";
import type { Config, Section } from "./types";

/** What the funnel panel toggles; persisted per workspace. */
export interface Filters {
  /** Globs of `ideaSearchEverywhere.excludeFiles` the funnel switched off. */
  disabledGlobs: string[];
  /** Leave the files, folders, symbols and text `.gitignore` / `.ignore` exclude out of the results. */
  hideIgnored: boolean;
  /** Sections left out of the All tab; every tab shows its own section. */
  hiddenSections: Section[];
}

const EMPTY: Filters = {
  disabledGlobs: [],
  hideIgnored: true,
  hiddenSections: [],
};

/**
 * Versioned: earlier builds stored the section flags the wrong way round and
 * carried format checkboxes of their own, so whatever they left behind would
 * hide the wrong things again.
 */
const KEY = "ideaSearchEverywhere.filters.v3";

export function loadFilters(context: vscode.ExtensionContext): Filters {
  const stored = context.workspaceState.get<Partial<Filters>>(KEY);
  const sections = Array.isArray(stored?.hiddenSections) ? stored.hiddenSections : [];
  return {
    disabledGlobs: Array.isArray(stored?.disabledGlobs) ? stored.disabledGlobs.filter((glob) => typeof glob === "string") : [],
    hideIgnored: stored?.hideIgnored !== false,
    hiddenSections: MIXED.filter((section) => sections.includes(section)),
  };
}

export async function saveFilters(context: vscode.ExtensionContext, filters: Filters): Promise<void> {
  await context.workspaceState.update(KEY, filters);
}

export function resetFilters(): Filters {
  return { ...EMPTY, disabledGlobs: [] };
}

/** The globs `ideaSearchEverywhere.excludeFiles` lists. */
export function settingsGlobs(): string[] {
  return vscode.workspace.getConfiguration("ideaSearchEverywhere").get<string[]>("excludeFiles") ?? [];
}

const globMatchers = new Map<string, RegExp | null>();

/** One glob as a matcher, read the way the index reads it: a leading `/` anchors at the root, a bare name matches at any depth. */
function globMatcher(raw: string): RegExp | null {
  const cached = globMatchers.get(raw);
  if (cached !== undefined) return cached;
  const trimmed = raw.trim().replace(/\/+$/, "");
  const anchored = trimmed.startsWith("/");
  const body = trimmed.replace(/^\.\//, "").replace(/^\/+/, "");
  let matcher: RegExp | null = null;
  if (body) {
    const patterns = anchored || body.includes("/") ? [body] : [body, `**/${body}`];
    try {
      matcher = new RegExp(`^(?:${patterns.map(globSource).join("|")})$`);
    } catch {
      matcher = null;
    }
  }
  globMatchers.set(raw, matcher);
  return matcher;
}

/** A glob as a regular expression source: `**` crosses folders, `*` and `?` do not. */
function globSource(pattern: string): string {
  let source = "";
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "{") {
      depth++;
      source += "(?:";
    } else if (char === "}" && depth > 0) {
      depth--;
      source += ")";
    } else if (char === "," && depth > 0) {
      source += "|";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return source;
}

/** Whether the funnel hides `relPath` because a settings glob it left on matches it. */
export function hiddenGlob(relPath: string, filters: Filters, globs: readonly string[]): boolean {
  const segments = relPath.replace(/\/+$/, "").split("/");
  for (const glob of globs) {
    if (filters.disabledGlobs.includes(glob)) continue;
    const matcher = globMatcher(glob);
    if (!matcher) continue;
    // The index leaves a path out as soon as one of its folder prefixes matches a
    // glob; hiding rows the same way keeps the two in step.
    for (let end = segments.length; end > 0; end--) {
      if (matcher.test(segments.slice(0, end).join("/"))) return true;
    }
  }
  return false;
}

/**
 * The exclude globs the sidecar applies: the settings globs and the
 * `files.exclude` entries set to `true`. The funnel filters rows in the host
 * instead, so toggling it never changes what the index walks.
 */
export function effectiveExcludes(settings: string[]): string[] {
  const globs = [...settings];
  const filesExclude = vscode.workspace.getConfiguration("files").get<Record<string, boolean>>("exclude") ?? {};
  for (const [glob, on] of Object.entries(filesExclude)) if (on) globs.push(glob);
  return [...new Set(globs)];
}

/** The configuration the sidecar runs with; the globs the funnel switched off stay in the index. */
export function readConfig(disabledGlobs: readonly string[] = []): Config {
  const config = vscode.workspace.getConfiguration("ideaSearchEverywhere");
  return {
    excludeFiles: effectiveExcludes(config.get<string[]>("excludeFiles") ?? []).filter(
      (glob) => !disabledGlobs.includes(glob),
    ),
    symbolIndexIncludes: config.get<string[]>("symbolIndexIncludes") ?? [],
    maxIndexFileMb: config.get<number>("maxIndexFileMb") ?? 2,
  };
}

interface FunnelItem extends vscode.QuickPickItem {
  key?: string;
}

function item(key: string, label: string, description: string, picked: boolean): FunnelItem {
  return { key, label, description, picked };
}

/**
 * The funnel panel: a checklist of what to leave out. `showQuickPick` is the
 * only multi-select the extension API offers that reports what was checked
 * (`createQuickPick().onDidChangeSelection` stays silent while boxes are
 * toggled). A checked box means "hide this"; Enter applies it, Escape keeps the
 * filters as they were. Answers `true` when the user applied the panel.
 */
export async function showFunnel(
  filters: Filters,
  globs: string[],
  onChange: (next: Filters) => void,
): Promise<boolean> {
  const items: FunnelItem[] = [{ label: "排除的文件", kind: vscode.QuickPickItemKind.Separator }];
  if (globs.length === 0) {
    items.push({ label: "未配置 ideaSearchEverywhere.excludeFiles", alwaysShow: true });
  } else {
    for (const glob of globs) {
      items.push(item(`glob:${glob}`, glob, "settings", !filters.disabledGlobs.includes(glob)));
    }
  }
  items.push(item("hideIgnored", "忽略 gitignore 文件", "所有标签页", filters.hideIgnored));
  items.push({ label: "不在全部中显示", kind: vscode.QuickPickItemKind.Separator });
  for (const section of MIXED) {
    items.push(item(`section:${section}`, `不显示「${SECTION_TITLE[section]}」`, "仅「全部」", filters.hiddenSections.includes(section)));
  }

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: "过滤",
    placeHolder: "勾选要隐藏的项，回车生效",
    matchOnDescription: false,
  });
  if (!selected) return false;

  const on = new Set(selected.map((entry) => entry.key).filter((key): key is string => key !== undefined));
  const next: Filters = {
    // A checked glob is one the index applies; an unchecked one is switched off.
    disabledGlobs: globs.filter((glob) => !on.has(`glob:${glob}`)),
    hideIgnored: on.has("hideIgnored"),
    // A checked section is one the All tab leaves out; its own tab still shows it.
    hiddenSections: MIXED.filter((section) => on.has(`section:${section}`)),
  };
  if (JSON.stringify(next) === JSON.stringify(filters)) return true;
  Object.assign(filters, next);
  onChange(next);
  return true;
}
