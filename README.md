# IDEA Search Everywhere for VS Code

IntelliJ IDEA's Search Everywhere as a native VS Code quick pick: one floating
window that searches types, functions, symbols, text, files and actions.

The search engine is **OpenIDEA**'s, vendored from
<https://github.com/l0ng-ai/openidea> at `f09d51b` (Apache-2.0): `ide-index`
supplies the matching algorithm and ranking, `ide-search` the text search,
`ide-language` the tree-sitter outlines, and the icons are its JetBrains assets.
Only the crates Search Everywhere needs are kept, under `core/crates/`.

## Layout

```
core/                  Rust workspace
  crates/ide-*         vendored OpenIDEA crates (Apache-2.0, see NOTICE-OpenIDEA)
  crates/ise-types     wire types of the sidecar protocol
  crates/ise-server    the sidecar: stdio JSON-RPC over ide-index / ide-search
  languages/           OpenIDEA's language table
src/                   the VS Code extension
icons/                 JetBrains symbol icons and file-type icons, light and dark
scripts/               build, packaging and verification helpers
```

The extension spawns `ise-server` and talks to it over stdin/stdout, so the
index never occupies the extension host's memory.

## Building

```sh
# 1. the sidecar (needs rustc >= 1.96; core/rust-toolchain.toml pins one)
cd core && cargo build --release -p ise-server

# Linux, statically linked:
cargo build --release -p ise-server --target x86_64-unknown-linux-gnu \
  --config 'target.x86_64-unknown-linux-gnu.rustflags=["-C","target-feature=+crt-static"]'

# 2. the extension bundle and one VSIX per platform
npm install
npm run package -- win32-x64 linux-x64
```

`scripts/package.mjs` copies `core/target/release/ise-server[.exe]` into
`bin/<platform>-<arch>/` and runs `vsce package --target`, so each VSIX carries
only its own binary. The version comes from the newest `vX.Y.Z` git tag when the
sources are a checkout, and from `package.json` otherwise.

On a machine whose MSVC toolchain is not on `PATH`, `scripts/msvc-env.mjs` turns
an environment dump into a shell script cargo can be sourced with.

## Using it

| Tab | Default key | Shows |
|---|---|---|
| 全部 | `shift shift` | the six sections fused |
| 类型 | `ctrl+shift+n` | classes, interfaces, structs, enums, traits, type aliases, type parameters |
| 函数 | | functions, methods, constructors, events, operators |
| 文本 | `ctrl+shift+alt+f` | whole-line matches |
| 符号 | | every other symbol |
| 文件 | `ctrl+alt+shift+p` | files and folders |
| 功能 | `ctrl+shift+alt+a` | commands |

`Tab` / `Shift+Tab` cycle the tabs while the window is open. The funnel button
filters: it toggles each `ideaSearchEverywhere.excludeFiles` glob, hides
markdown / yaml / json, and drops whole sections from the All tab. Every
checkbox applies as it is toggled and is remembered per workspace.

A non-empty editor selection pre-fills the query, already selected, so typing
replaces it. With no selection the window lists the recently opened files.

### Settings

| Setting | Default | Meaning |
|---|---|---|
| `ideaSearchEverywhere.excludeFiles` | `[]` | globs kept out of every tab **and** out of the index |
| `ideaSearchEverywhere.symbolIndexIncludes` | `[]` | globs whose VCS-ignored files still get symbols |
| `ideaSearchEverywhere.maxIndexFileMb` | `2` | larger files are indexed by name only |
| `ideaSearchEverywhere.showInternalCommands` | `false` | list `_`-prefixed commands in the Actions tab |

Excludes reach the index, so an excluded path is never walked and never
text-searched. `files.exclude` entries set to `true` are applied the same way.

## How the results are ordered

The All tab fuses six sections by weight:

* text rows weigh a fixed `350`;
* type, function, symbol and action rows keep the source's order — an exact name
  match weighs `4000`, every other row `3000 − position`;
* file rows are scored by name, then by path with a `-200` penalty.

Weights are clamped to be non-increasing inside a section, so fusing only
interleaves sections and never reorders one. Ties fall back to the fixed
section order: types, files, functions, symbols, actions, text. The rows are
interleaved without separators, and the top row is always the selected one.

`src/rank.ts` is OpenIDEA's `model.ts` `mixItems` with that section order;
`matchText` / `scoreIndices` / `fuzzyMatch` come from its `rank.ts` and
`ui/match.ts`.

## Deliberate differences from OpenIDEA

| | OpenIDEA | Here | Why |
|---|---|---|---|
| `.h` | C | C++ | C++ is a superset of C, so a pure C header keeps its structs and functions while `class Foo {}` is not lost |
| symbol sources | index + LSP | index only | no language server to start or wait for |
| ignored folders | listed by name | skipped whole | matches IDEA: an ignored directory is not part of the project |
| IDL | unsupported | hand-written scanner | DDS IDL has no grammar in OpenIDEA |
| UI | its own | VS Code quick pick | the window must float over the editor, never open a tab |

The IDL scanner (`core/crates/ide-language/src/syntax/dds.rs`) reads modules,
structs, unions, enums and their members, interfaces with attributes and
operations, typedefs, constants and `native` declarations.

## Requirements

VS Code 1.146 or newer: the result rows use `QuickPickItem.resourceUri` for the
native file icons, and the All tab's order needs `sortByLabel` to be settable.

## Notes

* `sortByLabel` is not in the published typings but the extension host forwards
  it. Without it VS Code re-sorts the rows by its own label match, so the
  extension sets it when it is there and marks every item `alwaysShow`.
* Match highlighting is computed by VS Code; `labelHighlights` cannot be
  injected through the extension API.
* The index cache lives in `~/.cache/idea-search-everywhere/<sha256 of the
  project root, 16 hex chars>/`, so a restart only re-reads what changed.
* Text search truncates nothing: every matching line of every file is returned,
  and the host sorts them by path and line, so a query always yields the same
  list. The list itself is capped by the tab's display limit and "显示更多…".
* Nothing is drawn when VS Code starts; the window appears on the first hotkey.
* A text row shows the OpenIDEA icon of the file it sits in; file and folder
  rows keep VS Code's native icons.

## Verification

```sh
cd core && cargo test --workspace   # the vendored suites plus the IDL scanner
npm run verify:icons                # every icon keyword resolves to a file on disk
node scripts/smoke.mjs <project> <query>…   # drive the sidecar without a VS Code host
```

## Licence

Apache-2.0. The vendored OpenIDEA crates and the icon assets keep their original
licence; see `LICENSE-OpenIDEA` and `NOTICE-OpenIDEA`.
