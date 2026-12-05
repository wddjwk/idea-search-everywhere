// Checks `src/rank.ts` against the algorithm OpenIDEA's `model.ts` uses:
// weights clamped to be non-increasing inside a section, then sorted by weight
// descending, section rank, and original position.
//
//   node scripts/verify-mix.mjs

import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "ise-mix-"));

/** OpenIDEA's `mixItems`, with Search Everywhere's section order. */
const MIXED = ["types", "files", "functions", "symbols", "actions", "text"];

function reference(sections, weightOf, query) {
  const rows = [];
  MIXED.forEach((id, rank) => {
    let cap = Infinity;
    (sections.get(id) ?? []).forEach((item, position) => {
      cap = Math.min(cap, weightOf(item, query, position));
      rows.push({ item, section: id, weight: cap, rank, i: rows.length });
    });
  });
  return rows
    .sort((a, b) => b.weight - a.weight || a.rank - b.rank || a.i - b.i)
    .map(({ item, section, weight }) => ({ item, section, weight }));
}

try {
  await build({
    entryPoints: [join(root, "src/rank.ts")],
    outdir: out,
    bundle: true,
    format: "esm",
    platform: "node",
    logLevel: "warning",
  });
  const { mixItems, weightOf, TEXT_WEIGHT } = await import(pathToFileURL(join(out, "rank.js")).href);

  const sections = new Map([
    [
      "types",
      [
        { section: "types", label: "NavigationIdContext" },
        { section: "types", label: "NavigationDeviationResponseContext" },
      ],
    ],
    ["functions", [{ section: "functions", label: "GetNavigationIdContext" }]],
    ["symbols", [{ section: "symbols", label: "nav_id_context_" }]],
    [
      "files",
      [
        { section: "files", label: "navigation_id_context.h", rel: "src/navigation_id_context.h" },
        { section: "files", label: "navid.h", rel: "src/navid.h" },
      ],
    ],
    ["actions", [{ section: "actions", label: "Go to Navigation Context" }]],
    ["text", [{ section: "text", label: "auto* nav_ctx = ..." }]],
  ]);

  let failures = 0;
  for (const query of ["navictx", "NavigationId", "nav_id"]) {
    const ours = mixItems(sections, query);
    const theirs = reference(sections, weightOf, query);
    const same = ours.length === theirs.length && ours.every((row, i) => row.item.label === theirs[i].item.label && row.section === theirs[i].section);
    console.log(`\n== ${query} == ${same ? "identical" : "DIFFERENT"}`);
    for (const row of ours) console.log(`${String(row.weight).padStart(5)}  ${row.section.padEnd(9)} ${row.item.label}`);
    if (!same) failures++;

    // The clamp is what keeps a section's own order: weights never rise inside one.
    for (const id of MIXED) {
      const weights = ours.filter((row) => row.section === id).map((row) => row.weight);
      for (let i = 1; i < weights.length; i++) {
        if (weights[i] > weights[i - 1]) {
          console.log(`  section ${id} is not non-increasing: ${weights.join(", ")}`);
          failures++;
        }
      }
    }
    if (ours.some((row) => row.section === "text" && row.weight !== TEXT_WEIGHT)) {
      console.log("  a text row does not weigh TEXT_WEIGHT");
      failures++;
    }
  }

  console.log(failures ? `\n${failures} problem(s)` : "\nmixItems matches the reference on all queries");
  if (failures) process.exitCode = 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
