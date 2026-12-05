// Installs the versioned hooks into .git/hooks.
//
//   node scripts/install-hooks.mjs

import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hooks = join(root, ".git", "hooks");
if (!existsSync(hooks)) {
  console.error("not a git checkout: .git/hooks is missing");
  process.exit(1);
}

mkdirSync(hooks, { recursive: true });
for (const name of readdirSync(join(root, "scripts", "git-hooks"))) {
  const target = join(hooks, name);
  copyFileSync(join(root, "scripts", "git-hooks", name), target);
  chmodSync(target, 0o755);
  console.log(`installed ${target}`);
}
