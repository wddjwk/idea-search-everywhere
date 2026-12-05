import * as vscode from "vscode";
import { MIXED, SECTION_TITLE } from "./taxonomy";
import type { Config, Section } from "./types";

/** What the funnel panel toggles; persisted per workspace. */
export interface Filters {
  /** Globs of `ideaSearchEverywhere.excludeFiles` the funnel switched off. */
  disabledGlobs: string[];
  hideMarkdown: boolean;
  hideYaml: boolean;
  hideJson: boolean;
  /** Sections left out of the All tab. */
  hiddenSections: Section[];
}

const EMPTY: Filters = { disabledGlobs: [], hideMarkdown: false, hideYaml: false, hideJson: false, hiddenSections: [] };

const KEY = "ideaSearchEverywhere.filters";

export function loadFilters(context: vscode.ExtensionContext): Filters {
  const stored = context.workspaceState.get<Partial<Filters>>(KEY);
  return { ...EMPTY, ...(stored ?? {}) };
}

export async function saveFilters(context: vscode.ExtensionContext, filters: Filters): Promise<void> {
  await context.workspaceState.update(KEY, filters);
}

export function resetFilters(): Filters {
  return { ...EMPTY, disabledGlobs: [] };
}

/** The glob that keeps a documentation format out of the file and text tabs. */
const FORMAT_GLOBS: Readonly<Record<"hideMarkdown" | "hideYaml" | "hideJson", string[]>> = {
  hideMarkdown: ["**/*.md", "**/*.markdown", "**/*.mdx"],
  hideYaml: ["**/*.yaml", "**/*.yml"],
  hideJson: ["**/*.json", "**/*.jsonc", "**/*.json5"],
};

export const FORMAT_LABEL: Readonly<Record<"hideMarkdown" | "hideYaml" | "hideJson", string>> = {
  hideMarkdown: "不显示 markdown 文件",
  hideYaml: "不显示 yaml 文件",
  hideJson: "不显示 json 文件",
};

export const FORMAT_KEYS = ["hideMarkdown", "hideYaml", "hideJson"] as const;
export type FormatKey = (typeof FORMAT_KEYS)[number];

/**
 * The exclude globs the sidecar applies: the settings globs the funnel left on,
 * the formats the funnel hides, and `files.exclude` entries set to `true`.
 * They reach the index, so nothing excluded is ever walked or text-searched.
 */
export function effectiveExcludes(filters: Filters, settings: string[]): string[] {
  const globs = settings.filter((glob) => !filters.disabledGlobs.includes(glob));
  for (const key of FORMAT_KEYS) if (filters[key]) globs.push(...FORMAT_GLOBS[key]);
  const filesExclude = vscode.workspace.getConfiguration("files").get<Record<string, boolean>>("exclude") ?? {};
  for (const [glob, on] of Object.entries(filesExclude)) if (on) globs.push(glob);
  return [...new Set(globs)];
}

/** The configuration the sidecar runs with. */
export function readConfig(filters: Filters): Config {
  const config = vscode.workspace.getConfiguration("ideaSearchEverywhere");
  return {
    excludeFiles: effectiveExcludes(filters, config.get<string[]>("excludeFiles") ?? []),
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
 * The funnel panel. `showQuickPick` is the only multi-select the extension API
 * offers that reports what was checked: `createQuickPick().onDidChangeSelection`
 * stays silent while boxes are toggled, so a panel built on it would never see
 * a change. Closing the panel applies the selection and persists it.
 */
export async function showFunnel(
  filters: Filters,
  settingsGlobs: string[],
  onChange: (next: Filters) => void,
): Promise<void> {
  const items: FunnelItem[] = [{ label: "排除的文件 glob", kind: vscode.QuickPickItemKind.Separator }];
  if (settingsGlobs.length === 0) {
    items.push({ label: "未配置 ideaSearchEverywhere.excludeFiles", alwaysShow: true });
  } else {
    for (const glob of settingsGlobs) {
      items.push(item(`glob:${glob}`, glob, "settings", !filters.disabledGlobs.includes(glob)));
    }
  }
  items.push({ label: "不显示的内容", kind: vscode.QuickPickItemKind.Separator });
  for (const key of FORMAT_KEYS) {
    items.push(item(key, FORMAT_LABEL[key], "文件与文本页", filters[key]));
  }
  for (const section of MIXED) {
    items.push(item(`section:${section}`, `不显示「${SECTION_TITLE[section]}」`, "整个分组", filters.hiddenSections.includes(section)));
  }

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: "过滤",
    placeHolder: "勾选后回车生效",
    matchOnDescription: false,
  });
  if (!selected) return;

  const on = new Set(selected.map((entry) => entry.key).filter((key): key is string => key !== undefined));
  const next: Filters = {
    disabledGlobs: settingsGlobs.filter((glob) => !on.has(`glob:${glob}`)),
    hideMarkdown: on.has("hideMarkdown"),
    hideYaml: on.has("hideYaml"),
    hideJson: on.has("hideJson"),
    hiddenSections: MIXED.filter((section) => !on.has(`section:${section}`)),
  };
  if (JSON.stringify(next) === JSON.stringify(filters)) return;
  Object.assign(filters, next);
  onChange(next);
}
