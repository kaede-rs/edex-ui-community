# Changelog

All notable changes to this fork are documented here. Upstream history ends at
v2.2.8 (GitSquared/edex-ui, archived Oct 18th, 2021); this file starts there.

## [Unreleased]

- Cross-platform CI builds: the build job is now a matrix
  (Linux x64, Linux arm64, Windows x64, macOS arm64); each leg
  uploads its unsigned installer, its `stable-*` update files
  (update.json, tar.zst payload, checksum.json) and a
  `SHA256SUMS` covering them all as a workflow artifact, and
  the non-Linux-x64 legs run the unit tests on their own OS
  (Linux x64 runs them in the dedicated job). The legs have run
  green in CI (2026-12-20); only Linux x64 is verified on real
  hardware. The verify step asserts each leg's exact installer
  prefix, the exact `stable-*` set for that leg (update.json,
  payload, checksum.json, nothing else), that `SHA256SUMS`
  covers exactly the uploaded installer + `stable-*` files, and
  the installer binary's arch plus the bundled bun/CEF arch
  inside the update payload (judged on `file`'s description
  after the path, so an arch token in the path cannot pass a
  wrong-arch binary), failing closed when `file`/`lipo` is
  missing on the runner. Cache saves (Bun install cache and
  Hutch/devkit alike) are restricted to `main`; PR legs restore
  read-only.
  A per-leg launch-smoke job boots both the dev build and the
  stable installer, waiting for the frontend to connect, the
  launcher to still be alive after, and no renderer error
  (`Uncaught`/`TypeError`/`ReferenceError`-style lines) in the
  log. It starts only after lint/unit/audit pass; the Linux
  x64 leg is a required check, the other legs are non-gating
  (`continue-on-error`) until promoted after 3 consecutive
  green runs of that leg on main (criteria in CONTRIBUTING's
  Launch-smoke promotion section, the canonical statement).
  Green is defined by step outcomes — both smoke steps
  succeeding in the same run — not by the job conclusion, which reads "success" under
  `continue-on-error` even when a smoke step failed.
  Installer/launcher discovery prefers Setup/app-named
  binaries and never picks the bundled bun or a helper; any
  fallback pick is logged by its real name.
  `bun run build:stable` is the platform-neutral build script,
  and app icons are wired up
  for all three OSes, including a macOS `.iconset`
  (`media/icon.iconset`, generated from `media/logo.svg` by
  `tools/generate-iconset.js`; Electrobun does not accept the
  repo's `.icns`). Known limitation: filesystem capability and
  disk-mount path matching folds case unconditionally on
  macOS/Windows, so on case-sensitive APFS volumes or Windows
  directories with per-directory case sensitivity, entries
  differing only by case can be treated as the same path.
- Launch smoke now requires the main-process
  `Global shortcuts registered: N (failed: 0)` line with at
  least the 12 enabled-default shortcuts registered (a
  missing line previously only warned), and the lint job
  runs a pinned, hash-verified ShellCheck over
  `.github/scripts/*.sh`.
- CI hardening: per-job `timeout-minutes`, superseded PR runs
  cancelled via a concurrency group, Hutch pinned (0.31.0) with
  the installer script's sha256 verified before it runs on every
  leg, Windows included (the installer itself verifies the
  release archive against its manifest). Action SHA pins and
  `contents: read` permissions are unchanged.
- Fixed: the PDF reader's pdf.js wasm/ICC decoder assets
  (`wasm/`, `iccs/`) were referenced at runtime but never copied
  into the view staging, so JBIG2/OpenJPEG/QCMS decoding could
  not load; they now ship with the other pdf.js assets.
- Audit bug fixes, each with a regression test: Netstat no
  longer freezes on an empty interface list, a missing external
  connection, or a failed external-IP lookup (OFFLINE shown,
  polling and ping continue); terminal resizes past 999
  columns/rows are kept; failed terminal/sysinfo-worker spawns
  report or fall back instead of throwing; extra-terminal ports
  above 65535 are rejected cleanly; stale or unparseable
  instance locks are reclaimed without touching a live holder;
  the Sysinfo date timer no longer busy-loops at 23:59; boot's
  shell-environment lookup is time-bounded, reads only POSIX
  shells and fish (other shells warn and use `process.env` up
  front), and falls back to `process.env`; the file-icon matcher
  accepts a full 20000-entry listing like `listDir`;
  filesystem capability grants are LRU-capped and re-listing a
  directory revokes its stale entries; the settings editor
  unmounts on modal close and two file editors no longer save
  into each other's files; a failed directory listing keeps its
  skeleton and recovers on retry; `TerminalClient.destroy()`
  unsubscribes and blocks late connects; broken
  `shortcuts.json` entries and keyboard layouts are skipped
  instead of crashing the keyboard mount.
- Cross-platform fixes (unit-tested, not yet verified on real
  Windows/macOS hardware): macOS Cmd shortcut twins no longer
  claim system-reserved combos (Cmd+Tab app switcher,
  Cmd+Space Spotlight, Cmd+backtick window cycling); relaunch only
  re-executes recognized process shapes (bundled bun + entry
  file, or the launcher itself) and otherwise stays running
  with the shape logged, instead of guessing; per-shell drive `cd` on Windows,
  Windows adapter names with spaces or non-ASCII in network
  stats, `$SHELL`-based default shell with zsh on macOS,
  `/Volumes` mount discovery, case-insensitive path matching on
  macOS/Windows, Windows env/shell-args normalization, `--login`
  only for shells that accept it, proxy env stripping, and the
  editor closing its file handle before rename-over.
- Optimizations: the ENCOM Globe vendor bundle is minified at
  build time (1.66MB to ~500KB; verified in happy-dom, real
  globe rendering still needs a real-device check), Howler
  ships its upstream min build and Smoothie is
  transpiler-minified, static system/chassis info polls hourly
  instead of every minute, and Netstat pings every 4s instead
  of on every 2s poll.
- ESLint replaced by `bun lint` (Bun 1.5): the flat config became
  the `[lint]` section in `bunfig.toml`, keeping the `eqeqeq`,
  `prefer-const`, `no-unused-vars` and `window.*`/`innerHTML`
  gates; the ESLint dev dependencies are gone, CI no longer
  sets up Node, and the Bun pin moved to 1.5.0.
- Repository renamed from `kaede-rs/eDEX-UI_community` to
  `kaede-rs/edex-ui-community`; clone URLs and links updated.
- Fixed: typing/feedback sounds never loaded (preload), crash
  when pressing keys during loading, and the update checker
  after the repository rename (it now queries the new name
  directly instead of relying on a redirect).

## [4.0.0] — 2026-12-18

Shell and renderer migration, look unchanged:

- Electron replaced by Electrobun 2.0.8 with a Bun main process.
  The `window.edex` bridge surface is unchanged; its transport is
  now Electrobun RPC instead of a sandboxed preload, typed
  end-to-end by the contract in `src/shared/rpcSchema.ts`.
- The renderer is Svelte 5, bundled with Bun.build (no Vite).
  Global CSS is copied byte-identical and components use no
  scoped styles, so the rendered UI is the same.
- node-pty replaced by Bun's built-in `Bun.Terminal`; there is no
  native module and no electron-rebuild step anymore. The
  loopback websocket + token terminal transport is unchanged.
- CEF (Chromium) is bundled on all platforms so rendering matches the
  original instead of depending on system WebKitGTK; on Wayland
  it runs through XWayland. GTK 3 / WebKitGTK 4.1 / Ayatana
  AppIndicator / librsvg system libraries are still required.
- Linux distribution changed from AppImage to an Electrobun
  tar.gz installer (~189MiB, mostly bundled CEF): extract and run
  `./installer`. Settings, shortcuts, themes, keyboards and fonts
  are copied once from the Electron-era config directory on first
  start; existing files are never overwritten.
- Fixed the ENCOM Globe `ReferenceError: __require is not defined`
  error: the vendored bundle is now copied unprocessed instead of
  being minified into a broken shim. The globe also renders again:
  Electrobun's default `--disable-gpu` CEF flag (which nulls WebGL)
  is turned off, with a SwiftShader fallback.
- Sound works again: CEF's autoplay policy no longer leaves the
  Howler AudioContext suspended (`autoplay-policy:
no-user-gesture-required`, matching Electron's default).

## [3.0.2] — 2026-12-17

- Linux AppImage now uses electron-builder's static runtime
  (no libfuse.so.2 dependency) with zstd squashfs compression,
  replacing the legacy FUSE2 runtime and xz 1MiB blocks that
  could hang or crash startup on current Arch-based systems.
- node-pty is loaded when the terminal is created instead of at
  import time, so a broken native module reports a named error
  after the boot log instead of killing the app silently.
- Packaged `--version` prints the version and exits instead of
  booting the whole app.
- Electron updated to 45.8.1.

- Fixed a startup race where the theme/keyboard override handlers
  were registered after the renderer asked for them, which could
  leave the window blank.
- A shortcuts file with more than 1024 entries no longer blocks
  startup; the list is truncated to the first 1024 with a single
  warning.
- The codebase is now TypeScript (strict) and ESM throughout,
  with Bun for development, build and tests. Settings, shortcuts
  and system-info inputs are validated with valibot schemas.
  No visual changes.

## [3.0.1] — 2026-12-13

Security fixes from the first CodeQL scan of the fork (208 alerts,
almost all in vendored/generated code):

- `_purifyCSS` no longer lets a crafted input re-form a removed
  tag (`<st<styleyle`); removal now repeats until stable, then
  strips any remaining `<`.
- `readCappedFile` stats and reads through the same file handle,
  closing the swap race between check and read.
- Asset mirror hashing takes hash and fingerprint from the same
  fd.
- file-icons generator escapes backslashes as well as dots.
- CodeQL now excludes vendored, generated and test code; the
  remaining by-design alerts (writing user input to the pty is
  the terminal's purpose) are suppressed in source with reasons.

No behavior or look changes.

## [3.0.0] — 2026-12-12, first fork release

First release of eDEX-UI Community, the unofficial fork of
GitSquared/edex-ui v2.2.8. Everything below is part of 3.0.0;
upstream history ends at v2.2.8.

### Security

- The renderer is sandboxed: `nodeIntegration: false`,
  `contextIsolation: true`, `sandbox: true`, and `@electron/remote`
  is deleted entirely. Everything privileged goes through a
  preload bridge (`window.edex`, 14 namespaces / 66 methods /
  5 subscriptions) with sender/payload validation in main.
- Filesystem bridge is capability-based: main grants listed
  directories, displayed entries, and editor-read files; arbitrary
  renderer-chosen paths, symlink escapes, and oversized
  reads/writes are denied. Seed roots are userData + terminal cwd,
  mounts grant only when picked in disk view, ancestor listings
  cannot chain into other directories or leak metadata, and
  credential directories (.ssh, .gnupg, .aws, ...) are denied.
  Settings/shortcuts are unreachable via the FS bridge on every
  platform, and mount grants outside existing roots require main
  confirmation (the renderer cannot self-grant `/`).
- Dotfile/config writes, shell/env settings changes, cwd/pingAddr
  changes, and new shell shortcuts require a main-side
  confirmation dialog showing the actual diff (env values are
  never shown, only key names); ordinary saves do not prompt.
  Confirmation dialogs serialize, coalesce, and are rate-limited,
  with a global pending cap (8) and rate limit (20/minute);
  varying the detail text no longer queues unbounded prompts.
- Loader/interpreter env keys are denylisted in settings env,
  including `GIT_CONFIG_*` (incl. key/value pairs), `EDITOR`,
  `VISUAL`, `BROWSER`, `GIT_PAGER`, `SHELLOPTS`, `BASHOPTS`,
  `INPUTRC`, `HISTFILE`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`.
  Sensitive-file denylist expanded and case-insensitive; control
  characters in filenames cannot inject terminal commands;
  bracketed-paste escape sequences are stripped.
- Terminal websocket binds loopback only and requires a
  per-launch token delivered via the bridge; the token travels in
  the websocket subprotocol header (not the URL) and rotates on
  disconnect. Unauthenticated handshakes are rejected.
- Text-file editor XSS fixed: file data is assigned via the
  textarea value, and modal title/message render as text.
  Renderer-wide XSS sweep (username, disk/process/CPU/keyboard
  names, settings and shortcuts values), shell quoting for
  inserted paths, theme colors sanitized in place, and a tighter
  CSP (no inline scripts, loopback-only connect-src).
- IPC sender/payload validation, sysinfo method allowlist, ping
  target restriction, settings semantic validation, and startup
  fallback for broken settings JSON.
- openPath allowlist: executable/script-bearing types (incl. .app
  bundles) are refused, unknown types prompt. userData seed
  narrowed, theme/keyboard/font writes always confirm,
  window-state sealed, cwd grants capped, write inode pinning.
- Packaged builds flip Electron Fuses (RunAsNode/NODE_OPTIONS/
  inspect off, cookie encryption + ASAR integrity on) and ship
  SHA256SUMS. Sysinfo workers run as utilityProcess.
- Update checker checks the fork's releases, never upstream.

### Changed

- Fork identity: repository kaede-rs/eDEX-UI_community, version
  3.0.0, productName "eDEX-UI Community", appId
  `io.github.kaede-rs.edex-ui-community`, desktopName
  `io.github.kaede-rs.edex-ui-community.desktop`. Manifest
  repository/bugs/homepage point at the fork.
- Settings carry over once: the productName change moves the
  userData/config directory, so on first start
  settings.json/shortcuts.json/themes/keyboards/fonts are copied
  from the old `eDEX-UI` config directory if the new one has no
  settings yet. Existing files are never overwritten, symlinks are
  never followed, the old directory is left untouched, and a
  migration failure never blocks startup.
- GeoIP is opt-in and **off by default**. The database is no
  longer downloaded from the upstream author's redistribution
  mirror; enable `geoIpLookup` and add your own MaxMind account
  ID + license key in Settings to download GeoLite2-City from
  MaxMind directly (the fork does not redistribute it).
  **Migration:** existing settings with `geoIpLookup: true` keep
  the feature enabled but must add MaxMind credentials — until
  then nothing is downloaded and the globe shows no pins. A
  cached database older than 30 days (or of unknown age, e.g.
  from the old mirror path) is deleted; removing the license
  key deletes the database. Refresh is checked at most daily;
  downloads are size-capped while streaming and sha256-verified.
- Terminal and filesystem panel start in the home directory
  instead of the config directory. Existing settings carrying the
  old config-dir default are migrated once; deliberately set `cwd`
  values are untouched.
- Intro is skippable by key/click to the identical final UI;
  `npm start` shows the intro boot log (`--nointro` is available
  as a flag/setting).

### Performance

- Terminal connects during the boot intro instead of after it
  (usable +8.6s → +0.9s intro, +5.9s → ~+1s `--nointro`, measured
  Xvfb); howler/smoothie/xterm-webgl load lazily at first use
  (first paint +1328ms → +727–954ms). Panel CSS and xterm load
  lazily; panel/keyboard/filesystem classes (~186KB) load in
  parallel with the intro instead of blocking first paint.
- One sysinfo worker steady-state (~120MB RSS, was two/~240MB):
  surplus workers retire after 10s idle and the second forks only
  under sustained load; idle-stop no longer counts as a crash.
  Systeminformation polling moved main-side with an aggregated
  schedule and diff push while visible; the renderer answers
  panel polls from pushed values (invoke fallback when
  stale/on-demand). Polling intervals lengthened (networkInterfaces
  10s, networkConnections 5s, ping 4s; battery/cpu-speed/RAM/
  cpu-temp/globe-location likewise) with structural diffing;
  steady state 29-31 executions/10s, invokes boot-only. Panels,
  globe, and charts stop polling/rendering while the window is
  hidden; charts run at 15fps and the globe occlusion-stops
  (globe stays 30fps — 15fps measured no CPU saving).
- Asset mirror (themes/keyboards/fonts) runs async after window
  creation instead of blocking first paint and skips hashing
  unchanged files. Filesystem rows are diffed/reused by field
  tuple instead of full innerHTML rebuilds, and large directories
  no longer trickle in at 30ms per entry without bound.
- Honest boot timing: origin is process start; the log separates
  "terminal usable" (socket connect while invisible) from
  "terminal visible + focused" and reports real
  first-contentful-paint.
- Startup overlaps shell-env with window creation; boot IPC
  batched; globe/icons/audio lazy-loaded; background throttling
  enabled; grid.json via structured clone; locales trimmed to
  en-US+ja, maximum compression.

### Packaging

- Packaged ASAR 56.2 → 17.7MB, AppImage 167MB → 104.9MB:
  @napi-rs/canvas, pdfjs non-legacy builds, and foreign node-pty
  prebuilds pruned; pdfjs-dist pruned to the files the PDF viewer
  actually loads (20.5 → 4.6MB; all CJK cmaps and standard fonts
  kept) and source maps no longer ship. `wasmUrl`/`iccUrl` are
  passed to pdf.js so the shipped WASM/ICC assets are used.
  Duplicate builds in the package are pruned; node-pty src and
  node-addon-api are excluded via files negations because the
  packaged rebuild needs them.
- GeoIP database download needs no dependency chain (~8.6MB of
  got/tar/rimraf/glob removed): a small builtin-only downloader
  fetches the checksum-verified database. Offline launches with a
  cached database keep geo lookup working; load failures are
  logged.
- Windows ia32 target removed; packaging placeholders replaced
  with fork URLs.

### Dependencies and platform

- Electron 12.2.2 → 45.7.0 (bundled Node 24.23.0 / Chromium
  156.0.8078.129), via 20.3.12, 28.3.3, and 35.7.5.
  `@electron/remote` was upgraded for the intermediate versions
  and then deleted with the sandbox flip (see Security).
  `new-window` → `setWindowOpenHandler`, `app.on("ready")` →
  `app.whenReady()`.
- `@electron/rebuild` 2.3.5 -> 4.2.1; `node-pty` 0.10.1 -> 1.1.0
  (N-API), rebuilt for Electron 35+; two 1.x API fixes (`tty.pid`,
  `onExit` single `{exitCode, signal}` object).
- xterm 4.14.1 -> `@xterm/xterm` 6.0.0 + addon-attach 0.12.0 /
  fit 0.11.0 / webgl 0.19.0. WebGL load is try/catch +
  `onContextLoss` dispose. Ligatures addon skipped (ESM-only, no
  module loader in the renderer). xterm 6's new overlay scrollbar
  is hidden to restore the old look.
- pdfjs-dist 2.11.338 -> 6.5.438, `docReader` rewritten:
  `getDocument({data})` with bytes read in main via the
  `edex.fs.readFileBytes` bridge method (not a `file://` URL),
  legacy build via dynamic `import()`, loading-task `destroy()`
  on modal close.
- augmented-ui 1.1.2 -> 2.0.0 (CSS rewrite): v2 matches only
  `[data-augmented-ui]`; the v1 `exe` token is replaced by
  `border` (main shell) / `both` (modals); `--aug-inset` ->
  `--aug-inlay-all`; border size moved `--aug-border` ->
  `--aug-border-all`.
- Dependency bumps, one per commit, each verified:
  systeminformation 5.9.7 -> 5.33.34, mime-types 2.1.33 -> 3.0.2,
  smoothie 1.35.0 -> 1.36.1, tail 2.2.4 -> 2.2.6, howler
  2.2.3 -> 2.2.4, ws 7.5.5 -> 8.23.2, color 3.2.1 -> 5.0.3
  (5.0.1 was compromised, GHSA-qrmh-qg46-72pp; cache purged,
  tarball sha512 verified), pretty-bytes 5.6.0 -> 7.2.0,
  shell-env 3.0.1 -> 4.0.3, username 5.1.0 -> 7.0.0 (both
  named-export only; call sites use dynamic `import()`),
  geolite2-redist 2.0.4 -> 4.0.0 + maxmind 4.3.2 -> 5.1.1
  (superseded by the opt-in download above).
- nanoid dropped entirely: IDs are runtime-only, generated by
  `src/lib/generateId()` as 32 lowercase hex chars from WebCrypto
  `getRandomValues`.
- electron-builder 22.14.5 -> 26.18.0 (`--ia32 --armv7l`
  dropped).

### Fixed

- Fullscreen window no longer derives its size from reported
  display geometry (`bounds + 1` upstream, then workArea — both
  overflowed on Hyprland). No explicit geometry is passed; the
  compositor sizes the fullscreen window. A no-window-manager
  fallback (Xvfb/CI) sizes from the work area when the window is
  stuck at Electron's 800x600 default.
- Terminal color wash: augmented-ui border layer uses a
  half-alpha background instead of group opacity.
- Effective terminal font size is now the configured
  `termFontSize` divided by `devicePixelRatio`. Upstream
  (Electron 12, XWayland) rendered the configured 15 px at 15
  physical px; native Wayland fractional scaling enlarged it
  (device cell 11x27 at scale 1.25). After the fix the physical
  cell is 8x22 at scale 1.25 and unchanged at scale 1. Stored
  settings are not rewritten.
- `waitForFonts()` could hang forever (its `onloadingdone`
  handler was only attached inside a `readystatechange` listener
  that might never fire again), leaving a black screen with zero
  console output. Now `return document.fonts.ready`.
- ws 8 delivers every frame as a Buffer, even text frames; the
  terminal handler decodes Buffer -> string before `tty.write()`.
  `verifyClient` used `wss.clients.length` on a `Set` (`.size`),
  so the 1-client limit never worked.
- Latent upstream bugs: `terminal.class.js` paste used undefined
  `remote`; `keyboard.class.js` shell shortcuts used bare
  `writelr`/`write` instead of strings; `fuzzyFinder.class.js`
  used `path` without requiring it; `docReader.class.js` called
  bare `renderPage` instead of `this.renderPage` (and leaked a
  double `getDocument` task).
- Extra-terminal spawn/close failures no longer leak tab slots;
  sysinfo worker respawn backs off with main-process fallback;
  intro boot failures are caught; terminal port conflicts fall
  back to a free port, with bind-conflict retry; config writes
  are atomic. Editor save, asset manifest/copies and GeoIP DB
  writes are atomic with fdatasync. Renderer boot failures fall
  back instead of hanging; sysinfo rejections no longer freeze
  panels; tab/settings/uncaught latent guards added.
- Geo lookup accepts public IPv6 and returns null quietly for
  private/invalid addresses instead of rejecting on every netstat
  poll. GeoIP absence degrades to null lookup with one attempt
  per run.

### Licensing and attribution

- SPDX: manifests say `GPL-3.0-only`. Upstream stated only
  "GPL-3.0" with no only/or-later grant, so the fork adopts the
  conservative identifier and will follow an upstream or-later
  statement if one appears.
- Main UI font swapped from United Sans (House Industries
  commercial font; embedded license forbids copying/embedding/
  redistribution) to IBM Plex Sans Condensed Regular/Light v1.3
  (SIL OFL 1.1, bundled unrenamed with license text). Measured
  97.4% width / 101.4% cap height vs United Sans Medium at 100px;
  all 21 themes and renderer defaults updated; United Sans files
  deleted from the tree (still in git history). Provenance and
  sha256 in THIRD-PARTY-NOTICES.md.
- Sound effects: no license grant found (composed for eDEX-UI
  v2.1, credit only); kept with attribution and an UNVERIFIED
  note in THIRD-PARTY-NOTICES.md, residual risk accepted.
  DevOpicons: kept under the original Devicons MIT modification
  permission with attribution.
- THIRD-PARTY-NOTICES.md + README attribution (incl. GeoLite2).
  README rewritten with explicit unofficial-fork attribution
  (upstream first-person text, Twitter/Tumblr/wiki/#272 links
  removed or fixed; screenshots captioned as upstream 2.2
  captures). SECURITY.md and CODE_OF_CONDUCT.md use GitHub
  private vulnerability reporting (no public email); issue
  templates link to it.

### Tooling and CI

- Node 24 pinned (`.nvmrc`, `engines >=24 <25`, `.npmrc`
  `engine-strict`). ESLint 10 flat config + Prettier + EditorConfig;
  lint is 0 errors / 0 warnings with `--max-warnings 0`,
  `no-unused-vars` an error, new `window.*` globals and new
  `innerHTML` assignments warning. TypeScript strict `tsconfig.json`
  groundwork; checkJs coverage expanded across lib, bridge,
  preload, and classes.
- CI runs on `main` (`.github/workflows/ci.yml`: lint, unit
  tests, dependency audit, Linux x64 AppImage build on pinned
  ubuntu-24.04); stale `build-binaries.yaml` (Node 14, actions
  v1/v2, ia32/armv7l) removed; CodeQL v1 -> v4, actions
  SHA-pinned, build gated on audit, least-privilege permissions.
  The dependency-audit gate is green: `tar` is pinned to
  `^8.0.2` and `node-gyp` to `^13` via `overrides`, because
  `app-builder-lib` still depends on `tar ^7` and every `tar <8`
  carries high-severity advisories (Dec 2026), while `node-gyp`
  12 calls the tar 7 stream-extract API that tar 8 removed.
- Unit tests (`node:test`, `tests/unit/`) cover matchIcon,
  generateId, normalizeWsMessage, formatBytes parity, bridge
  behaviour and preload/main channel parity, security
  regressions, and keyboard diacritic parity. Coverage script
  added; test files named by subject.
- Bridge IPC handlers split out of `_boot.js` into
  `src/bridge/<namespace>.js`, behavior identical; `_renderer.js`
  split (bootLog/siProxy, initUI); settings editor extracted
  from the renderer; MediaPlayer/Modal prototype conversions;
  keyboard diacritic switches converted to Map tables under an
  exhaustive parity test. Unused deps removed, build tools moved
  to devDependencies, `install-*` scripts removed.
- CONTRIBUTING.md, PR template, YAML issue forms, Dependabot
  (npm for `/` and `/src`, GitHub Actions).
  `npm ci --prefix src --omit=optional` documented as the safe
  ~65MB dev-disk saving; root `--omit=optional` breaks typecheck
  and packaging.

## [2.2.8] — Upstream, archived

- Last upstream release. See the upstream repository for earlier history.
