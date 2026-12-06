// Builds the one VSIX every platform installs: it carries one sidecar binary
// per platform, and the extension picks its own at run time and deletes the
// rest on first activation.
//
//   node scripts/package.mjs [--allow-missing]
//
// The binaries are read from core/target/release (build them with `cargo build
// --release -p ise-server`, or `--target x86_64-unknown-linux-gnu` for Linux);
// `ISE_SERVER_BIN` (Windows) and `ISE_LINUX_BIN` (Linux) point at binaries built
// elsewhere. Without `--allow-missing` every platform must be there.

import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const allowMissing = process.argv.slice(2).includes("--allow-missing");
const PLATFORMS = ["win32-x64", "linux-x64"];
const ARTIFACT = "idea-search-everywhere.vsix";

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// package.json is the version: the commit-msg hook keeps it equal to the `vX.Y.Z`
// a commit message starts with.
const version = pkg.version;

/** Where a platform's binary comes from, and what it is called inside the package. */
function binaryOf(target) {
  const windows = target.startsWith("win32");
  const name = windows ? "ise-server.exe" : "ise-server";
  const override = windows ? process.env.ISE_SERVER_BIN : process.env.ISE_LINUX_BIN;
  return { name, source: override ?? join(root, "core/target/release", name) };
}

execFileSync(process.execPath, [join(root, "scripts/build.mjs")], { stdio: "inherit", cwd: root });

rmSync(join(root, "bin"), { recursive: true, force: true });
let packed = 0;
for (const target of PLATFORMS) {
  const { name, source } = binaryOf(target);
  if (!existsSync(source)) {
    if (!allowMissing) {
      console.error(`missing ${source} for ${target}`);
      process.exit(1);
    }
    console.warn(`skipping ${target}: no binary at ${source}`);
    continue;
  }
  const dest = join(root, "bin", target);
  mkdirSync(dest, { recursive: true });
  copyFileSync(source, join(dest, name));
  // `actions/download-artifact` drops the executable bit, and a VSIX without it
  // installs a sidecar Linux cannot spawn.
  chmodSync(join(dest, name), 0o755);
  console.log(`packed ${target} from ${source}`);
  packed++;
}
if (packed === 0) {
  console.error("no sidecar binary to pack");
  process.exit(1);
}

writeFileSync(join(root, "package.json"), `${JSON.stringify({ ...pkg, version }, null, 2)}\n`);
// No `--target`: a package without a TargetPlatform installs everywhere.
execFileSync(
  process.execPath,
  [join(root, "node_modules/@vscode/vsce/vsce"), "package", "--out", ARTIFACT, "--allow-missing-repository"],
  { stdio: "inherit", cwd: root },
);
console.log(`packaged ${ARTIFACT}`);
