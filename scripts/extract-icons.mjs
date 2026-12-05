// Extracts the icon assets and the file-icon lookup tables from OpenIDEA
// (https://github.com/l0ng-ai/openidea, Apache-2.0) at the pinned commit.
//
//   node scripts/extract-icons.mjs [path-to-openidea-checkout]
//
// Copies `src/ui/{expui,openidea}/{nodes,fileTypes}/*.svg` into
// `icons/<keyword>-{light,dark}.svg` (symbols) and `icons/files/...` (file types),
// and generates `src/fileIcons.ts` from the `ICONS` / `FILE_NAMES` /
// `NAME_PATTERNS` / `EXT_ICONS` tables plus `fileIconName()` in `src/ui/icons.tsx`.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = resolve(process.argv[2] ?? "/tmp/openidea-analysis");

const iconsTsx = readFileSync(join(src, "src/ui/icons.tsx"), "utf8");

/** `const NAME = { ... };` / `const NAME: T = { ... };` literal block. */
function objectBlock(name) {
  const start = iconsTsx.indexOf(`const ${name}`);
  if (start < 0) throw new Error(`table ${name} not found`);
  const open = iconsTsx.indexOf("{", start);
  // `table({ ... });` and `= { ... };` both close with a line starting at `}`.
  const end = iconsTsx.indexOf("\n}", open);
  return iconsTsx.slice(open + 1, end);
}

/**
 * `{ key: "a b", key2: "c" + "d" }` -> `Map(key -> "a b", key2 -> "c d")`.
 * Values may span lines and be concatenated, so every string literal between a
 * key and the next key belongs to that key.
 */
function parseStringMap(block) {
  const keys = [...block.matchAll(/(?:^|[\s,{])("[^"]+"|[A-Za-z0-9_$-]+)\s*:/g)].map((m) => ({
    key: m[1].replace(/^"|"$/g, ""),
    keyStart: m.index,
    valueStart: m.index + m[0].length,
  }));
  const out = new Map();
  keys.forEach(({ key, valueStart }, i) => {
    const end = i + 1 < keys.length ? keys[i + 1].keyStart : block.length;
    const value = [...block.slice(valueStart, end).matchAll(/"([^"]*)"/g)].map((m) => m[1]).join(" ");
    if (value) out.set(key, value);
  });
  return out;
}

/** OpenIDEA's `table()`: `{ icon: "a b c" }` -> `{ a: icon, b: icon, c: icon }`. */
function invert(groups) {
  const out = new Map();
  for (const [icon, keys] of groups) {
    for (const key of keys.split(/\s+/)) if (key) out.set(key, icon);
  }
  return out;
}

const ICONS = parseStringMap(objectBlock("ICONS"));
const FILE_NAMES = invert(parseStringMap(objectBlock("FILE_NAMES")));
const EXT_ICONS = invert(parseStringMap(objectBlock("EXT_ICONS")));

const patternsBlock = iconsTsx.slice(
  iconsTsx.indexOf("const NAME_PATTERNS"),
  iconsTsx.indexOf("];", iconsTsx.indexOf("const NAME_PATTERNS")) + 2,
);
const NAME_PATTERNS = [...patternsBlock.matchAll(/\[\s*(\/.*?\/)\s*,\s*"([^"]+)"\s*\]/g)].map((m) => [
  m[1],
  m[2],
]);

const setBlock = (name) => {
  const start = iconsTsx.indexOf(`const ${name}`);
  const end = iconsTsx.indexOf("]);", start);
  return [...iconsTsx.slice(start, end).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
};
const CODE_EXT = new Set(setBlock("CODE_EXT"));
const JINJA_EXT = new Set(setBlock("JINJA_EXT"));

/** Icon name -> the keyword its SVG is stored under (the asset's file name). */
function keywordOf(iconName) {
  const asset = ICONS.get(iconName);
  if (!asset) throw new Error(`icon ${iconName} has no asset`);
  return basename(asset);
}

/** Asset path (`nodes/class`, `openidea/fileTypes/goTest`) -> `[light svg, dark svg]`. */
function assetPair(asset) {
  const dir = asset.startsWith("openidea/") || asset.startsWith("brands/") ? "" : "expui/";
  return [join(src, "src/ui", `${dir}${asset}.svg`), join(src, "src/ui", `${dir}${asset}_dark.svg`)];
}

function copyAsset(asset, targetDir) {
  const keyword = basename(asset);
  const [light, dark] = assetPair(asset);
  if (!existsSync(light)) throw new Error(`missing asset ${light}`);
  // Monochrome icons ship a single file (OpenIDEA recolours them at render time);
  // the light file then serves both themes.
  cpSync(light, join(targetDir, `${keyword}-light.svg`));
  cpSync(existsSync(dark) ? dark : light, join(targetDir, `${keyword}-dark.svg`));
  return keyword;
}

const copyIcon = (iconName, targetDir) => copyAsset(ICONS.get(iconName), targetDir);

// --- symbol icons -----------------------------------------------------------
const SYMBOL_ICONS = parseStringMap(objectBlock("SYMBOL_ICONS"));

rmSync(join(root, "icons"), { recursive: true, force: true });
mkdirSync(join(root, "icons/files"), { recursive: true });

const symbolKeywords = new Set();
for (const asset of SYMBOL_ICONS.values()) {
  symbolKeywords.add(copyAsset(asset, join(root, "icons")));
}

// --- file-type icons --------------------------------------------------------
const fileIconNames = new Set([
  ...FILE_NAMES.values(),
  ...EXT_ICONS.values(),
  ...NAME_PATTERNS.map(([, icon]) => icon),
  "file-go-test",
  "file-code",
  "file-unknown",
  "file-text",
]);
const fileKeywords = new Set();
for (const iconName of fileIconNames) fileKeywords.add(copyIcon(iconName, join(root, "icons/files")));

// --- src/fileIcons.ts -------------------------------------------------------
const quote = (s) => JSON.stringify(s);
const mapLiteral = (map) =>
  [...map].map(([k, v]) => `  ${quote(k)}: ${quote(v)},`).join("\n");

const ts = `// Generated by scripts/extract-icons.mjs from OpenIDEA's src/ui/icons.tsx (Apache-2.0).
// Do not edit by hand: re-run the script instead.

/** Lower-case file name -> icon keyword. */
export const BY_NAME: Readonly<Record<string, string>> = {
${mapLiteral(new Map([...FILE_NAMES].map(([k, v]) => [k, keywordOf(v)])))}
};

/** Name patterns, tried in order (lower-case names). */
export const NAME_PATTERNS: readonly (readonly [RegExp, string])[] = [
${NAME_PATTERNS.map(([re, icon]) => `  [${re}, ${quote(keywordOf(icon))}],`).join("\n")}
];

/** Lower-case extensions, including two-part ones (\`gradle.kts\`). */
export const BY_EXTENSION: Readonly<Record<string, string>> = {
${mapLiteral(new Map([...EXT_ICONS].map(([k, v]) => [k, keywordOf(v)])))}
};

const CODE_EXT: ReadonlySet<string> = new Set(${JSON.stringify([...CODE_EXT])});
const JINJA_EXT: ReadonlySet<string> = new Set(${JSON.stringify([...JINJA_EXT])});
const GENERIC: ReadonlySet<string> = new Set(${JSON.stringify(["file-text", "file-unknown", "file-code"].map(keywordOf))});
const TEXT = ${quote(keywordOf("file-text"))};
const UNKNOWN = ${quote(keywordOf("file-unknown"))};
const CODE = ${quote(keywordOf("file-code"))};
const GO_TEST = ${quote(keywordOf("file-go-test"))};

/** The icon keyword for a file, mirroring OpenIDEA's \`fileIconName()\`. */
export function fileIconKeyword(relPath: string): string {
  const slash = relPath.replace(/\\\\/g, "/").lastIndexOf("/");
  const fileName = relPath.slice(slash + 1);
  if (/^[^._].*_test\\.go$/.test(fileName)) return GO_TEST;
  const lower = fileName.toLowerCase();
  const named = BY_NAME[lower] ?? NAME_PATTERNS.find(([re]) => re.test(lower))?.[1];
  if (named) return named;
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return TEXT;
  const ext = lower.slice(dot + 1);
  if (JINJA_EXT.has(ext)) {
    const inner = fileIconKeyword(fileName.slice(0, dot));
    if (!GENERIC.has(inner)) return inner;
  }
  const prev = lower.lastIndexOf(".", dot - 1);
  const ext2 = prev > 0 ? lower.slice(prev + 1) : undefined;
  const icon = (ext2 && BY_EXTENSION[ext2]) || BY_EXTENSION[ext];
  if (icon) return icon;
  if (CODE_EXT.has(ext)) return CODE;
  return UNKNOWN;
}
`;

mkdirSync(join(root, "src"), { recursive: true });
writeFileSync(join(root, "src/fileIcons.ts"), ts);

// --- reconciliation ---------------------------------------------------------
const onDisk = (dir) =>
  new Set(
    readdirSync(dir)
      .filter((f) => f.endsWith(".svg"))
      .map((f) => f.replace(/-(light|dark)\.svg$/, "")),
  );
const missing = (used, dir) => [...used].filter((k) => !onDisk(dir).has(k));

const missingSymbols = missing(symbolKeywords, join(root, "icons"));
const missingFiles = missing(fileKeywords, join(root, "icons/files"));

console.log(`symbol keywords: ${symbolKeywords.size} | svg on disk: ${onDisk(join(root, "icons")).size} | missing: ${missingSymbols.length ? missingSymbols.join(",") : "none"}`);
console.log(`file keywords: ${fileKeywords.size} | svg on disk: ${onDisk(join(root, "icons/files")).size} | missing: ${missingFiles.length ? missingFiles.join(",") : "none"}`);
console.log(`BY_EXTENSION: ${EXT_ICONS.size} | BY_NAME: ${FILE_NAMES.size} | patterns: ${NAME_PATTERNS.length}`);
if (missingSymbols.length || missingFiles.length) process.exit(1);
