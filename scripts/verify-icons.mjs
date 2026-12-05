// Checks that every icon keyword the extension can ask for exists on disk.
//
//   node scripts/verify-icons.mjs

import { build } from "esbuild";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "ise-icons-"));

try {
  await build({
    entryPoints: [join(root, "src/fileIcons.ts"), join(root, "src/taxonomy.ts")],
    outdir: out,
    bundle: true,
    format: "esm",
    platform: "node",
    logLevel: "warning",
  });
  const { fileIconKeyword } = await import(pathToFileURL(join(out, "fileIcons.js")).href);
  const { symbolIcon, TAB_ICON } = await import(pathToFileURL(join(out, "taxonomy.js")).href);

  const onDisk = (dir) =>
    new Set(
      readdirSync(join(root, dir))
        .filter((file) => file.endsWith(".svg"))
        .map((file) => file.replace(/-(light|dark)\.svg$/, "")),
    );
  const symbolKeywords = onDisk("icons");
  const fileKeywords = onDisk("icons/files");

  // Every keyword the tables can produce must have both themes on disk.
  const missingFiles = new Set();
  for (const name of [
    "main.rs",
    "a.h",
    "a.hpp",
    "a.c",
    "a.cpp",
    "a.proto",
    "a.idl",
    "CMakeLists.txt",
    "Makefile",
    "Dockerfile",
    "BUILD",
    "MODULE.bazel",
    "a.bzl",
    "package.json",
    "Cargo.toml",
    "Cargo.lock",
    "go.mod",
    "go.sum",
    "pom.xml",
    "README",
    "LICENSE",
    ".gitignore",
    ".editorconfig",
    ".env",
    "a.json",
    "a.yaml",
    "a.toml",
    "a.xml",
    "a.md",
    "a.txt",
    "a.ini",
    "a.cfg",
    "a.py",
    "a.rs",
    "a.java",
    "a.kt",
    "a.go",
    "a.js",
    "a.ts",
    "a.jsx",
    "a.tsx",
    "a.vue",
    "a.cs",
    "a.swift",
    "a.rb",
    "a.php",
    "a.sh",
    "a.ps1",
    "a.sql",
    "noextension",
    "a.unknownext",
  ]) {
    const keyword = fileIconKeyword(name);
    if (!fileKeywords.has(keyword)) missingFiles.add(`${name} -> ${keyword}`);
  }

  const missingSymbols = new Set();
  for (const kind of [
    "class",
    "interface",
    "struct",
    "enum",
    "trait",
    "typeAlias",
    "typeParameter",
    "function",
    "method",
    "constructor",
    "event",
    "operator",
    "enumMember",
    "field",
    "property",
    "variable",
    "constant",
    "module",
    "namespace",
    "package",
    "macro",
    "key",
    "widget",
    "file",
    "unknown",
  ]) {
    const keyword = symbolIcon(kind);
    if (!symbolKeywords.has(keyword)) missingSymbols.add(`${kind} -> ${keyword}`);
  }

  console.log(`symbol keywords: ${symbolKeywords.size} | missing: ${missingSymbols.size ? [...missingSymbols].join(", ") : "none"}`);
  console.log(`file keywords: ${fileKeywords.size} | missing: ${missingFiles.size ? [...missingFiles].join(", ") : "none"}`);
  console.log(`tab codicons: ${Object.values(TAB_ICON).join(", ")}`);
  if (missingSymbols.size || missingFiles.size) process.exitCode = 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
