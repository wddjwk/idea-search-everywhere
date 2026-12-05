// One command for the universal VSIX of the version in package.json.
//
//   npm run vsix
//
// Builds the release sidecar, packages this platform's VSIX, deletes the
// artifacts of earlier versions and copies the new one to the Windows desktop.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const target = `${process.platform === "win32" ? "win32" : process.platform}-${process.arch}`;
const artifact = "idea-search-everywhere.vsix";
const desktop = process.platform === "win32" ? join(homedir(), "Desktop") : undefined;

/** What cargo needs to link on Windows, taken from a setup batch that is not on PATH. */
function buildEnv() {
  if (process.platform !== "win32" || process.env.INCLUDE) return process.env;
  const setup = [process.env.ISE_MSVC_SETUP, "D:\\env\\MSVC\\msvc-latest\\setup_x64.bat"].find(
    (path) => path && existsSync(path),
  );
  if (!setup) {
    console.warn("no MSVC setup batch found; set ISE_MSVC_SETUP if cargo cannot link");
    return process.env;
  }
  // `windowsVerbatimArguments` hands cmd the line as written; Node's own quoting
  // would turn the inner quotes into `\"`, which cmd does not understand.
  const dump = execFileSync("cmd.exe", ["/d", "/s", "/c", `call "${setup}" && set`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  });
  const env = { ...process.env };
  for (const line of dump.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0) env[line.slice(0, at).toUpperCase()] = line.slice(at + 1);
  }
  return env;
}

/** The VSIX files of other versions lying in `dir`. */
function staleArtifacts(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^idea-search-everywhere.*\.vsix$/.test(name) && name !== artifact)
    .map((name) => join(dir, name));
}

console.log(`building v${pkg.version} for ${target}`);
execFileSync("cargo", ["build", "--release", "-p", "ise-server"], {
  cwd: join(root, "core"),
  stdio: "inherit",
  env: buildEnv(),
});
// The package carries every platform binary this machine has; the extension
// picks its own and deletes the rest when it first runs.
execFileSync(process.execPath, [join(root, "scripts/package.mjs"), "--allow-missing"], { cwd: root, stdio: "inherit" });

const built = join(root, artifact);
if (!existsSync(built)) {
  console.error(`packaging produced no ${artifact}`);
  process.exit(1);
}

for (const path of [...staleArtifacts(root), ...staleArtifacts(desktop)]) {
  rmSync(path, { force: true });
  console.log(`removed ${path}`);
}

if (desktop) {
  copyFileSync(built, join(desktop, artifact));
  console.log(`copied to ${join(desktop, artifact)}`);
}
console.log(`built ${built}`);
