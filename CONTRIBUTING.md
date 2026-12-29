# Contributing to eDEX-UI Community

> **Fork status** is stated once, at the top of the [README](README.md): eDEX-UI
> Community is an unofficial fork of the archived upstream, maintained here with
> the look kept unchanged. **Pull requests target this fork's `main` branch, not
> upstream.**

## Quick setup (Linux-first)

This is the canonical setup/build/checks reference; the README links
here instead of duplicating it.

```sh
git clone https://github.com/kaede-rs/edex-ui-community.git
cd edex-ui-community
bun install --frozen-lockfile
hutch electrobun sync        # pinned Electrobun devkit (hutch.config.ts)
bun run build:dev            # Svelte view (Bun.build) + worker + Electrobun dev build
build-output/dev-linux-x64/eDEX-UICommunity-dev/bin/launcher --nointro
```

For day-to-day development, `bun run start` is the shortcut:
it rebuilds the view/worker bundles in dev mode and launches
through `hutch electrobun dev` instead of the packaged
dev-build launcher above.

Prerequisites: Bun (see `.bun-version`), `git`, and Hutch,
Electrobun's build CLI
(`curl -fsSL https://hutch.blackboard.sh/hutch/install.sh | sh` on
Linux/macOS, or in PowerShell on Windows:
`& ([scriptblock]::Create((irm https://hutch.blackboard.sh/hutch/install.ps1)))`,
which installs to `$HOME\.hutch\bin`). On Linux, install the GTK 3, WebKitGTK 4.1, Ayatana
AppIndicator and librsvg development libraries first (Ubuntu:
`libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev
librsvg2-dev`).

No secrets, tokens, or signing certificates are needed to build, run, or test
anything here. Fork builds are unsigned.

Notes:

- No submodule checkout is needed: the file-icon assets are committed as plain
  files (`src/assets/icons/file-icons.json`). `tools/file-icons-generator.js`
  regenerates those assets (needs the upstream file-icons repos cloned
  alongside; see its header). The macOS icon set (`media/icon.iconset/`) is
  likewise committed; regenerate it from `media/logo.svg` with `bun
--install=fallback tools/generate-iconset.js` (sharp is fetched into Bun's
  cache only, never a project dependency; CI does not run this).
- Stack: Electrobun shell (version pinned in `hutch.config.ts`) with a Bun main
  process (`src/bun/index.ts`, `src/main/`), Svelte 5 renderer (`src/renderer/`)
  bundled by Bun.build (`tools/build-view.ts` + `tools/svelte-plugin.ts` — no
  Vite anywhere), terminal on Bun's built-in `Bun.Terminal` (no node-pty, no
  native-module rebuild), CEF bundled on all platforms so rendering stays
  Chromium. Global CSS files under `src/assets/css/` are copied byte-identical
  and components use no scoped `<style>` blocks; both are load-bearing for the
  unchanged look.
- Bun is pinned (`.bun-version`) for installs, tests and build tooling, and the
  app itself runs on Electrobun's bundled Bun — Bun APIs are fair game in
  main-process code. The renderer runs in CEF and gets no Bun/Node access (see
  PR rules).
- Arch/Omarchy equivalents of the Ubuntu CI packages are untested; the README
  says so honestly instead of guessing `pacman` commands. Note CEF runs through
  XWayland on Wayland compositors.
- Disk weight: the installer is large, mostly bundled CEF (size in the README's
  Platform status; roughly 189 MiB for the Linux x64 installer). `build-output/`
  and `artifacts/` are build products, not committed. `bun run checksum` writes
  `artifacts/SHA256SUMS` for a local stable build, covering the same files CI
  sums.

## Dependency and toolchain pins

`bun.lock` (installed with `--frozen-lockfile`) is what makes an
install reproducible; the ranges in `package.json` only decide
what a bump may move. The mix there is deliberate in these cases,
and plain fact in the rest:

- Exact, Dependabot-ignored, bumped manually: `mime-types` and
  `pretty-bytes` are parity oracles (the tests pin behaviour
  against those exact versions), and `@types/bun` tracks the Bun
  pin in `.bun-version` — bump the two together.
- Exact, Dependabot-bumped like everything else: `cson-parser`,
  `color`, `howler`, `smoothie`, `systeminformation`, `valibot`.
  No special reason is recorded for these; treat a bump PR for one
  the same as a caret bump and judge it by the checks.
- Caret ranges (the `@xterm/*` packages, `augmented-ui`,
  `maxmind`, `pdfjs-dist`, `happy-dom`, `svelte`, `svelte-check`):
  Dependabot proposes minor/patch bumps weekly as one grouped PR;
  majors stay separate PRs. `typescript` is `"^6"`
  because svelte-check does not support TypeScript 7 yet.
- Bun itself: `engines.bun` in `package.json` is the floor the
  code requires (the view build's vendor minify is only correct
  at or above it and asserts it), while `.bun-version` is the
  exact version CI installs and `@types/bun` matches. A newer
  local Bun satisfies `engines`; CI still runs the pinned one
  until `.bun-version` and `@types/bun` are bumped together. The
  weekly pin-check workflow reports when the Bun/Electrobun/Hutch
  pins fall behind upstream stable; it never edits them.

## Checks your PR must pass

CI runs on every push and PR to `main`, and can be started manually
(`workflow_dispatch`) (`.github/workflows/ci.yml`):

1. `bun run lint` — `bun lint` (pinned Bun, see `.bun-version`; rules in
   `bunfig.toml`), `bun check`, `svelte-check` and `bun fmt --check`, run
   concurrently by `tools/lint.ts` (each step's output printed whole under its
   header; any step failing fails the run). The lint job also recomputes the
   vendored `encom-globe.js` sha256 against the record in
   `src/assets/vendor/README.md` (a deliberate bundle replacement updates both
   in one commit), then runs ShellCheck over `.github/scripts/*.sh`, pinned and
   hash-verified in `ci.yml` (not the runner image's copy, whose version moves
   with the image); locally, any ShellCheck of that pinned version gives the
   same verdict. Zero errors **and zero warnings**. `no-unused-vars` is an
   error. New `window.*` globals and new `innerHTML` assignments in linted
   `.ts`/`.js`/`.mjs` trip `no-restricted-syntax` (a warning, and warnings fail:
   `maxWarnings = 0` in `bunfig.toml`): put new shared renderer state on
   `window.edexState`, and build DOM with `textContent`/DOM APIs. The one
   audited `.ts` sink (`src/renderer/components/filesystemState.ts`) carries a
   per-site disable naming why; a new sink needs the same justification, not a
   copied disable. `.svelte` files are outside `bun lint`'s scope, so their
   `{@html}`/`innerHTML` sites are gated differently:
   `tests/unit/svelteSinks.test.mjs` pins every sink to an allowlist, and a new
   or changed site must be justified (static/escaped/trusted input) and the
   allowlist updated in the same change — most existing sites are static markup
   or bundled-icon SVG and carry no disable comment, so do not copy one as
   precedent.
2. `bun run test:unit` — `bun test` over `tests/unit/`. In CI the Linux x64
   `test-unit` job runs it through `.github/scripts/run-unit-tests.sh
--coverage`, which also enforces a coverage floor (a few points under the
   measured values; raise it as coverage rises, never lower it to green a red
   leg without saying so) and a skip budget, and the other legs' unit runs
   enforce the skip budget alone (win32's is far higher: the POSIX-only fixtures
   skip there). A skip-count jump fails the leg until the new skips are
   justified and the budget bumped in the same change. Locally, `bun run
test:coverage` prints the same report the gate reads; coverage is lib-heavy
   by design, so read it as a map of what is _not_ covered.
3. `bun audit --audit-level=moderate`.
4. Installer builds (`bun run build:stable`: view + worker bundles, then `hutch
electrobun build --env=stable`, unsigned) as a matrix over Linux x64/arm64,
   Windows x64 and macOS arm64 — the non-Linux-x64 legs also run the unit tests
   on their own OS (Linux x64's run in the dedicated `test-unit` job above,
   which the build job depends on), and each leg uploads its installer with its
   `stable-*` update files (update.json, tar.zst payload, checksum.json) and a
   `SHA256SUMS` covering exactly those files (the macOS leg also uploads a
   `codesign.log` and the Windows leg an `authenticode.log`, each recording the
   signature state as a structured `codesign_status=`/`authenticode_status=`
   line plus the raw tool output; **observation only — unverified and never a
   gate**: no expected value is pinned yet (that waits on a CI run showing the
   actual adhoc/unsigned state), the steps emit a `::warning::` saying so, and a
   green leg proves nothing about signing). Which legs are verified on real
   hardware is stated once, in the README's [Platform
   status](README.md#how-do-i-get-it). The verify step also arch-checks the
   bundled bun/CEF/launcher inside the update payload, not just the installer.
   Plus a launch smoke on the same four legs (gating on Linux x64, non-gating on
   the other legs until promoted per [Launch-smoke
   promotion](#launch-smoke-promotion) below), which needs the installer-build
   job and downloads that leg's uploaded stable artifact instead of rebuilding
   it: it builds the dev app, boots both the dev build and the shipped stable
   installer (Xvfb on Linux), waits for the frontend to connect, and uploads the
   launch logs either way.

Run all of these locally before pushing. **Any PR that changes the UI must
include before/after screenshots** (compare against the current release UI).

### Launch-smoke promotion

This section is the canonical statement of smoke gating, green and promotion;
`ci.yml` only encodes it (the launch-smoke job's `continue-on-error`) and points
here. Linux x64 is a PR gate. The other legs stay `continue-on-error` until
promoted, per leg, in the PR that flips that leg's gating. Promotion requires
citing **3 consecutive green runs of that leg on `main`** (run URLs + dates),
with no fallback-launcher warning and no macOS seed warning in those logs and
screenshot evidence in the artifacts: both screenshots present on Linux/macOS;
on Windows the capture is best-effort (PowerShell CopyFromScreen against the
runner desktop session), so a missing/blank Windows screenshot does not block
promotion if the PR says so and the logs are cited instead. **Green** means both
smoke step outcomes are `success` in one run with no fallback-launcher or macOS
seed warning in either smoke log (the job's step summary prints `smoke verdict:
GREEN`), not the job conclusion, which always reads success under
`continue-on-error`. A successful run carrying either warning prints `smoke
verdict: GREEN WITH WARNINGS` instead, with the warning lines listed in the
summary, so it cannot be mistaken for a clean green. A run whose verdict is `NOT
GREEN`, `NOT RUN` (a smoke step skipped) or `GREEN WITH WARNINGS` breaks the
consecutive count for that leg. The warnings are: a fallback-launcher warning
(any `launcher fallback …`, `installed launcher fallback …` or `installed
launcher not under stable/app/` warning in either smoke log) means the leg
booted a binary found by search rather than the pinned layout, and a macOS seed
warning (`profile seed check: warn`, i.e. `profile seed files not found …`)
means first-run seeding was observed neither in the smoke profile nor fresh in
the real home — in both cases the run does not count toward the 3, even though
the smoke steps themselves stay non-gating on those warnings (they block
promotion counting only, never the run — the summary verdict is what separates
them).

Until a leg is promoted, its green-run count is tracked in one GitHub issue per
leg (title: `Launch-smoke promotion tracking: <slug>`), because the count
otherwise lives nowhere durable. After each `main` run, comment on that leg's
issue with: run URL, date, dev/stable smoke outcomes, the summary verdict, any
fallback-launcher warning, any macOS seed warning, and whether both screenshots
are in the artifacts. The current count is the number of consecutive countable
`GREEN` comments (no fallback-launcher warning, no macOS seed warning) since the
last `NOT GREEN`/`NOT RUN`/warned one; the promotion PR cites the issue and the
3 runs. Do not promote a leg on fewer recorded runs because the missing ones
were probably green — unrecorded is uncounted.

## PR rules

- **Comments state the reason.** Write why the code is the way it is, not how it
  got that way; history lives in git and the changelog. Don't rewrap or reflow
  existing comments in a change of their own, and don't mix comment-only churn
  into a logic change; touch a comment when the code it explains changes.
- **One change per PR.** A dependency bump, a bug fix, and a refactor are three PRs.
- **No drive-by reformatting.** Formatting-only changes go in their own commit,
  never mixed with logic.
- **No behaviour change unless the PR says so.** If behaviour changes, say what
  changed and how you verified it.
- **Keep the look.** Themes, CSS, and layout changes need a screenshot diff
  against the current release UI.
- **No new dependencies for a few lines of code.** Use the standard library or
  an installed dependency first.
- **Renderer code gets no Node/Bun access.** Everything privileged goes through
  the typed Electrobun RPC schema in `src/shared/rpcSchema.ts`, exposed to
  components as `window.edex` by `src/renderer/edexAdapter.ts` and handled in
  the main process (`src/main/rpcRegistry.ts`). New RPC methods need payload
  validation (valibot schemas at the boundary) and, for filesystem access, a
  capability grant (see `src/lib/fsCapabilities.ts`). Untrusted strings (file
  names, process names, file contents) must reach the DOM via
  `textContent`/escaped interpolation only — Svelte escapes interpolations by
  default; `{@html}` needs the same justification an `innerHTML` site did.
- **Keep the DOM/CSS contract.** Components render the same element ids, classes
  and child order the global CSS selectors expect, use no scoped `<style>`
  blocks, and imperative libraries (xterm, smoothie, ENCOM Globe, pdf.js,
  howler) stay behind mount-point components that hand over the placeholder
  element and never re-render it. Vendored bundles under `src/assets/vendor/`
  are minified only the way `tools/build-view.ts` documents (globe: Bun.build
  iife with nothing external — an `external:["*"]` minify broke it once with
  `__require is not defined`).
- **Imperative panels, idiomatic new code.** The migrated panels deliberately
  expose instance APIs (`updateInfo()`, handles, `window.mods`/`window.term`
  publications) and keep some DOM writes imperative: the boot/intro timing
  tables, panel construction order, row-diff reuse and chart/canvas ownership
  are observable behaviour, and reactive re-renders would change timing or node
  identity. That is a parity constraint on the ported code, not a style to copy.
  New UI should be idiomatic Svelte 5 (`$state`/`$derived`/`$effect`, props,
  snippets) inside the same DOM/CSS contract; only reach for instance APIs,
  `innerHTML`/`{@html}`, or new `window.*` globals when a timing, identity, or
  imperative-library constraint forces it, and say which in a comment.

## Project history

This fork continues upstream eDEX-UI v2.2.8 (archived 2021); see
CHANGELOG.md for what changed since. New contributors do not need
to read the history to make a change.

## Issues

Use the YAML issue forms (bug report / feature request). `good first issue` and
`help wanted` labels mark beginner-friendly work. Security issues: see
`SECURITY.md`.
