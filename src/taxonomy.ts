import type { Family, Section, Tab } from "./types";

/** The tabs, left to right in the title bar. */
export const TABS: readonly Tab[] = ["all", "types", "functions", "text", "symbols", "files", "actions"];

export const TAB_TITLE: Readonly<Record<Tab, string>> = {
  all: "全部",
  types: "类型",
  functions: "函数",
  text: "文本",
  symbols: "符号",
  files: "文件",
  actions: "功能",
};

/** Title-bar codicons: magnifier, class, method, text, field, file, play. */
export const TAB_ICON: Readonly<Record<Tab, string>> = {
  all: "search",
  types: "symbol-class",
  functions: "symbol-method",
  text: "symbol-text",
  symbols: "symbol-field",
  files: "file",
  actions: "play",
};

/** The All tab's sections; the order breaks weight ties. */
export const MIXED: readonly Section[] = ["types", "files", "functions", "symbols", "actions", "text"];

export const SECTION_TITLE: Readonly<Record<Section, string>> = {
  types: "类型",
  files: "文件",
  functions: "函数",
  symbols: "符号",
  actions: "功能",
  text: "文本",
};

/** The single tab that shows a section on its own. */
export const SECTION_TAB: Readonly<Record<Section, Tab>> = {
  types: "types",
  files: "files",
  functions: "functions",
  symbols: "symbols",
  actions: "actions",
  text: "text",
};

/**
 * Which tab a symbol kind belongs to, and the icon keyword it renders with.
 * The icon keywords are OpenIDEA's `SYMBOL_ICONS` assets; `struct` has no
 * asset of its own there and uses its `record` node icon.
 *
 * A `Map` rather than an object literal: TypeScript gives an object literal's
 * `constructor` property no contextual type, so its `family` would widen.
 */
interface KindInfo {
  family: Exclude<Family, "all">;
  icon: string;
}

const KINDS = new Map<string, KindInfo>([
  ["class", { family: "types", icon: "class" }],
  ["interface", { family: "types", icon: "interface" }],
  ["struct", { family: "types", icon: "record" }],
  ["enum", { family: "types", icon: "enum" }],
  ["trait", { family: "types", icon: "interface" }],
  ["typeAlias", { family: "types", icon: "type" }],
  ["typeParameter", { family: "types", icon: "type" }],
  ["function", { family: "functions", icon: "function" }],
  ["method", { family: "functions", icon: "method" }],
  ["constructor", { family: "functions", icon: "constructor" }],
  ["event", { family: "functions", icon: "method" }],
  ["operator", { family: "functions", icon: "function" }],
  ["enumMember", { family: "symbols", icon: "constant" }],
  ["field", { family: "symbols", icon: "field" }],
  ["property", { family: "symbols", icon: "property" }],
  ["variable", { family: "symbols", icon: "variable" }],
  ["constant", { family: "symbols", icon: "constant" }],
  ["module", { family: "symbols", icon: "module" }],
  ["namespace", { family: "symbols", icon: "package" }],
  ["package", { family: "symbols", icon: "package" }],
  ["macro", { family: "symbols", icon: "function" }],
  ["key", { family: "symbols", icon: "property" }],
  ["widget", { family: "symbols", icon: "class" }],
  ["file", { family: "symbols", icon: "text" }],
  ["unknown", { family: "symbols", icon: "type" }],
]);

const UNKNOWN: KindInfo = { family: "symbols", icon: "type" };

export function kindInfo(kind: string): KindInfo {
  return KINDS.get(kind) ?? UNKNOWN;
}

/** The icon keyword of a symbol kind. */
export function symbolIcon(kind: string): string {
  return kindInfo(kind).icon;
}

/** The All tab's symbol section leaves out types and functions; they have sections of their own. */
export function inAllSymbolsSection(kind: string): boolean {
  return kindInfo(kind).family === "symbols";
}
