// Drives the sidecar over stdio and prints what it answers, so the search
// itself can be checked without a VS Code host.
//
//   node scripts/smoke.mjs <root> [query ...]
//
// With no query it prints the index status once indexing settles.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [target, ...queries] = process.argv.slice(2);
if (!target) {
  console.error("usage: node scripts/smoke.mjs <root> [query ...]");
  process.exit(2);
}

const bin = [
  process.env.ISE_SERVER_BIN,
  join(root, "core/target/debug", process.platform === "win32" ? "ise-server.exe" : "ise-server"),
  join(root, "core/target/release", process.platform === "win32" ? "ise-server.exe" : "ise-server"),
].find((path) => path && existsSync(path));
if (!bin) {
  console.error("ise-server binary not found; run `cargo build -p ise-server` in core/");
  process.exit(2);
}

const child = spawn(bin, [], { stdio: ["pipe", "pipe", "inherit"] });
child.stdout.setEncoding("utf8");

let nextId = 1;
const pending = new Map();
let buffer = "";

child.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if ("id" in message) {
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    } else if (message.method === "indexState") {
      process.stderr.write(`indexState ${JSON.stringify(message.params)}\n`);
    } else if (message.method === "textSearchChunk") {
      for (const row of message.params.items) {
        console.log(`  text  ${row.relPath}:${row.line + 1}  ${row.text.trim().slice(0, 100)}`);
      }
    }
  }
});

const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await request("initialize", {
  roots: [target],
  excludeFiles: [],
  symbolIndexIncludes: [],
  maxIndexFileKb: 2500,
});

for (let i = 0; i < 600; i++) {
  const state = await request("status");
  if (!state.indexing) {
    console.log(`indexed ${state.files} files, ${state.symbols} symbols`);
    break;
  }
  await sleep(250);
}

for (const query of queries) {
  console.log(`\n== ${query} ==`);
  for (const family of ["types", "functions", "symbols"]) {
    const { items } = await request("searchSymbols", { query, family, limit: 5 });
    for (const row of items) {
      console.log(`  ${family.padEnd(9)} ${row.kind.padEnd(12)} ${row.name}${row.container ? `  (${row.container})` : ""}  ${row.relPath}:${row.line + 1}`);
    }
  }
  const files = await request("searchFiles", { query, limit: 5 });
  for (const row of files.items) console.log(`  files     ${row.relPath}`);
  if (query.length >= 2) {
    await request("textSearch", { requestId: `smoke-${query}`, query, limit: 500 });
    await sleep(1500);
  }
}

child.stdin.end();
child.kill();
