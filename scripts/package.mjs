// Builds one VSIX per platform, each carrying only its own sidecar binary.
//
//   node scripts/package.mjs [win32-x64] [linux-x64]
//
// The binary is read from core/target/release (build it with `cargo build
// --release -p ise-server`, or `--target x86_64-unknown-linux-gnu` for Linux).

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targets = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [`${process.platform === "win32" ? "win32" : process.platform}-${process.arch}`];

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// package.json is the version: the commit-msg hook keeps it equal to the `vX.Y.Z`
// a commit message starts with.
const version = pkg.version;

execFileSync(process.execPath, [join(root, "scripts/build.mjs")], { stdio: "inherit", cwd: root });

for (const target of targets) {
  const [os] = target.split("-");
  const name = os === "win32" ? "ise-server.exe" : "ise-server";
  // `ISE_SERVER_BIN` points at a cross-compiled binary (a `--target` build lands
  // in its own directory).
  const source = process.env.ISE_SERVER_BIN ?? join(root, "core/target/release", name);
  if (!existsSync(source)) {
    console.error(`missing ${source}; build the sidecar for ${target} first`);
    process.exit(1);
  }
  // Each VSIX carries only the binary for its own platform.
  rmSync(join(root, "bin"), { recursive: true, force: true });
  const dest = join(root, "bin", target);
  mkdirSync(dest, { recursive: true });
  copyFileSync(source, join(dest, name));

  writeFileSync(join(root, "package.json"), `${JSON.stringify({ ...pkg, version }, null, 2)}\n`);
  const out = `idea-search-everywhere-${version}-${target}.vsix`;
  execFileSync(process.execPath, [join(root, "node_modules/@vscode/vsce/vsce"), "package", "--target", target, "--out", out, "--allow-missing-repository"], {
    stdio: "inherit",
    cwd: root,
  });
  console.log(`packaged ${out}`);
}

writeFileSync(join(root, "package.json"), `${JSON.stringify({ ...pkg, version }, null, 2)}\n`);
