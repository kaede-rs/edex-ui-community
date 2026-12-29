> **Unofficial fork:** eDEX-UI Community is an unofficial, community-maintained fork of [GitSquared/edex-ui](https://github.com/GitSquared/edex-ui), which was archived on Oct 18th, 2021 and is no longer maintained upstream. This fork (maintained by [kaede-rs](https://github.com/kaede-rs)) continues it — dependency upgrades, deprecated-API fixes, security hardening, and fork/PR tooling — with the look kept as close to upstream as possible. It is not affiliated with or endorsed by the upstream author. Pull requests target this fork's `main` branch. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

<p align="center">
  <br>
  <img alt="Logo" src="media/logo.png">
  <br><br>
  eDEX-UI Community 4.0.0 — unofficial fork. Build from source
  (below), or use a release artifact if one is published.
  Builds are unsigned; when an artifact is published it comes
  with a SHA256SUMS file (see below for what that does and does
  not prove).
  <br><br>
</p>

eDEX-UI Community is a fullscreen terminal emulator and system
monitor that looks and feels like a sci-fi computer interface.
It is developed cross-platform; which builds are verified on
real hardware is stated once, under "Platform status" in the
Q&A below.

---

<a href="https://youtu.be/BGeY1rK19zA">
  <img align="right" width="400" alt="Demo on YouTube" src="media/youtube-demo-teaser.gif">
</a>

Heavily inspired from the [TRON Legacy movie effects](https://web.archive.org/web/20170511000410/http://jtnimoy.com/blogs/projects/14881671) (especially the [Board Room sequence](https://gmunk.com/TRON-Board-Room)), the eDEX-UI project was originally meant to be _"[DEX-UI](https://github.com/seenaburns/dex-ui) with less « art » and more « distributable software »"_.

While keeping a futuristic look and feel, it strives to maintain a certain level of functionality and to be usable in real-life scenarios, with the larger goal of bringing science-fiction UXs to the mainstream.

<br>

It might or might not be a joke taken too seriously.

---

<p align="center">
  <em>Jump to: <br><a href="#features">Features</a> — <a href="#screenshots">Screenshots</a> — <a href="#qa">Questions & Answers</a> — <strong><a href="#how-do-i-get-it">Download</a></strong> — <a href="#featured-in">Featured In</a> — <a href="#useful-commands-for-the-nerds">Contributor Instructions</a> — <a href="#credits">Credits</a></em>
</p>

## Features

- Fully featured terminal emulator with tabs, colors, mouse events, and support for `curses` and `curses`-like applications.
- Real-time system (CPU, RAM, swap, processes) and network (GeoIP, active connections, transfer rates) monitoring. The external-IP lookup can be disabled in settings (`externalIpLookup`). GeoIP is opt-in and off by default: enable `geoIpLookup` and add your own MaxMind account ID + license key in settings to download the GeoLite2-City database from MaxMind (this fork does not redistribute it); until then the globe simply shows no location pins.
- Touch-enabled displays are supported, including an on-screen
  keyboard — but the on-screen keyboard supplements a physical
  keyboard rather than replacing it: global shortcuts and full
  terminal use assume a physical keyboard, and touch-only
  operation is not verified on real hardware.
- Directory viewer that follows the CWD (current working
  directory) of the terminal (Linux/macOS; on Windows it runs
  in detached mode instead — see the Q&A).
- Advanced customization using themes, on-screen keyboard layouts, CSS injections. Theme files are user-installed trusted customization: color/font values are validated and overwritten with their safe form at load, CSS is purified of breakout/@import/url(), but only install themes you trust. Editing a bundled-name theme/keyboard/font in the config dir is preserved across updates (hash-manifest mirror); delete the file to receive the bundled version again.
- Optional sound effects made by a talented sound designer for maximum hollywood hacking vibe.

## Screenshots

The screenshots below are upstream eDEX-UI 2.2 captures, kept for
reference; this fork's UI is intentionally near-identical, except
the main font is now IBM Plex Sans Condensed (see Third-party).

![Default screenshot](media/screenshot_default.png)

_[neofetch](https://github.com/dylanaraps/neofetch) on upstream eDEX-UI 2.2 with the default "tron" theme & QWERTY keyboard_

![Blade screenshot](media/screenshot_blade.png)

_Checking out available themes in the config dir with [`ranger`](https://github.com/ranger/ranger) on upstream eDEX-UI 2.2 with the "blade" theme_

![Disrupted screenshot](media/screenshot_disrupted.png)

_[cmatrix](https://github.com/abishekvashok/cmatrix) on upstream eDEX-UI 2.2 with the experimental "tron-disrupted" theme, and the user-contributed DVORAK keyboard_

![Horizon screenshot](media/screenshot_horizon.png)

_Editing eDEX-UI source code with `nvim` on upstream eDEX-UI 2.2 with the custom [`horizon-full`](https://github.com/GitSquared/horizon-edex-theme) theme_

## Q&A

#### How do I get it?

Build from source (see "Contributor Instructions" below), or
download a release artifact from [this fork's releases](https://github.com/kaede-rs/edex-ui-community/releases)
if one is published. The upstream v2.2.8 binaries are from 2021
and do not include this fork's changes. Fork builds are unsigned
(no code-signing certificate, no Apple notarization). When a CI
run completes, its artifacts include a `SHA256SUMS` file covering
the installer and its Electrobun update files (`stable-*`:
update.json, the tar.zst update payload, checksum.json). That file only
detects corruption (a truncated or damaged download): it is not
a signature and does not prove who built the artifact, since
anyone who could replace the artifact could replace the sums
with it. Check downloads against it for integrity, not for
authenticity. Release assets are the CI build job's uploaded
files themselves (installer + `stable-*` + `SHA256SUMS`),
published as-is, not rebuilt for the release — so the
attestation check in [SECURITY.md](SECURITY.md) applies to a
release download exactly as to the CI artifact it came from.

Platform status, honestly: **Linux x64 is the CI-verified and
real-machine-tested build.** CI also builds **Windows x64**
(no Windows arm64 build), **macOS arm64** (Apple Silicon; no
Intel build) and **Linux arm64** installers. Those three build
legs ran green in CI on 2026-12-20 — a dated observation about
that run, not a standing guarantee about any later commit —
and none of the three is verified on real hardware yet. Their
launch smoke (dev build + shipped installer booted on the CI
runner) is also **non-gating** on those legs: the smoke job
runs under `continue-on-error`, so a green job conclusion there
does not mean the smoke steps passed, and the exact
bundle/launcher layout on Windows/macOS is still discovered by
search in CI rather than pinned and verified (see "Starting
from source" below). Only the Linux x64 smoke gates; what a
leg needs to become a gate is stated in CONTRIBUTING's
Launch-smoke promotion section. Expect
rough edges on the other three and please report what breaks. Every build
bundles the CEF/Chromium runtime, so installers are large
(~189MiB on Linux x64).

- **Linux x64 / arm64** — a tar.gz installer
  (`linux-x64-eDEX-UICommunity-Setup.tar.gz`, arm64:
  `linux-arm64-eDEX-UICommunity-Setup.tar.gz`), not an AppImage:
  extract it and run `./installer`, which installs the app under
  `~/.local/share/` and creates a desktop shortcut. The system
  GTK 3, WebKitGTK 4.1, Ayatana AppIndicator and librsvg libraries
  must be installed (Electrobun links them even though the UI
  itself renders with the bundled CEF); this applies to arm64
  exactly as to x64. Minimum supported baseline is
  Ubuntu 24.04-equivalent (glibc 2.39, the CI build image):
  distributions with an older glibc (e.g. Ubuntu 22.04,
  Debian 12) are not supported or tested, and the bundled
  binaries may refuse to start there with a `GLIBC_x.y not
found` loader error. musl-based distributions are likewise
  unsupported.
- **Windows x64** — a zip
  (`win-x64-eDEX-UICommunity-Setup.zip`): extract it and run the
  Setup executable inside. The build is
  unsigned, so SmartScreen will warn: choose **More info**, then
  **Run anyway**. On machines with Smart App Control enabled,
  Windows may block the unsigned installer outright with no
  run-anyway option; there is no workaround short of signing,
  which this fork does not do. CI records the Setup
  executable's Authenticode state as a structured
  `authenticode_status=` line in the Windows artifact
  (`authenticode.log`); asserting an expected value is
  pending a CI run that shows the actual state. The minimum
  supported Windows version is not verified: no Windows
  release older than the CI runner's has been tested, and
  none is claimed.
- **macOS arm64** — a disk image
  (`macos-arm64-eDEX-UICommunity.dmg`): open it and drag
  `eDEX-UI Community.app` to Applications.
  The build has no signing certificate and is not notarized;
  whether Electrobun ad-hoc signs the bundle is unverified (CI
  records it as a structured `codesign_status=` line plus the
  raw `codesign -dv` output in the macOS artifact's
  `codesign.log`; asserting an expected value is pending a CI
  run that shows the actual state), so
  Gatekeeper will refuse the first launch either way: try to
  open the app once, then go to **System Settings → Privacy &
  Security** and choose **Open Anyway** for eDEX-UI Community.
  If that option does not appear or the app still will not open,
  and you have verified the download against `SHA256SUMS`, remove
  the quarantine flag in Terminal instead:
  `xattr -dr com.apple.quarantine "/Applications/eDEX-UI Community.app"`.
  The minimum supported macOS version is likewise not
  verified: no macOS release older than the CI runner's has
  been tested, and none is claimed.

The config directory (`settings.json`, `shortcuts.json`, themes,
keyboards, fonts) is Electrobun's per-app userData folder. For a
stable build that is
`~/.local/share/io.github.kaede-rs.edex-ui-community/stable/` on
Linux (`$XDG_DATA_HOME` is respected),
`%LOCALAPPDATA%\io.github.kaede-rs.edex-ui-community\stable\` on
Windows, and
`~/Library/Application Support/io.github.kaede-rs.edex-ui-community/stable/`
on macOS (the Windows/macOS paths follow Electrobun's documented
path rules and are not yet verified on real hardware).

Known limitation: on macOS and Windows, filesystem capability
and disk-mount path matching folds case unconditionally, matching
the usual case-insensitive volumes. On a case-sensitive APFS
volume, or a Windows directory with per-directory case
sensitivity enabled, two entries differing only by case can
therefore be treated as the same path by those checks.

Known limitation: relaunch only re-executes recognized process
shapes (the bundled bun plus its entry file, or the launcher
itself). An unrecognized shape — for example a macOS `.app`
`Contents/MacOS` binary, whose argument layout is unknown —
aborts the relaunch and the app stays running (the shape is
logged) instead of guessing; quit and reopen it manually.

Upgrading from upstream eDEX-UI (or an earlier fork build): the
app identity changed to eDEX-UI Community, so the config directory
moved, and the Electrobun build's config directory (above) differs
again from the Electron-based builds (≤3.0.2), whose config lived
under Electron's appData: `~/.config/` on Linux
(`$XDG_CONFIG_HOME` is respected), `%APPDATA%\` (Roaming) on
Windows, and `~/Library/Application Support/` on macOS. On first
start, your existing `settings.json`, `shortcuts.json`, themes,
keyboards and fonts are copied over once from the newest old
config directory found (`eDEX-UI Community` first, then the
upstream `eDEX-UI` name, in the Electron location before the
Electrobun appData location); existing files are never
overwritten, symlinks are not followed, and the old directory is
left untouched.

#### I have a problem!

Search [this fork's issues](https://github.com/kaede-rs/edex-ui-community/issues) first. Upstream issues
are archived and not monitored for this fork. Security issues:
see [SECURITY.md](SECURITY.md) (private vulnerability reporting,
not a public issue).

#### Can you disable the keyboard/the filesystem display?

You can't disable them (yet) but you can hide them. See the `tron-notype` theme.

#### What display aspect ratio does it need?

Use a fullscreen **16:9** display; that is what the layout is
designed and screenshot-verified for (1920x1080). The stylesheet
also carries exact-ratio adjustments for 16:10 and 21:9 (64/27),
and for 5:4 / 4:3 (`src/assets/css/extra_ratios.css`), but those
rules match only the exact ratio — there is no responsive range
in between — and they are not all verified: 16:10 and 21:9 are
untested in this fork, and at 1280x1024 (5:4) the layout was
measured broken despite the 5:4 rules (the clock wraps and
overlaps the sysinfo panel, side panels overlap the terminal,
and the keyboard's right edge is clipped off-screen). Outside
16:9, expect overlapping or clipped panels.

#### Why is the file browser saying that "Tracking Failed"? (Windows only)

On Linux and macOS, eDEX tracks where you're going in your terminal tab to display the content of the current folder on-screen.
On Windows that tracking is not implemented yet — it is not impossible in principle (shell integration such as OSC 7 working-directory reporting would be one route), it just has not been built — so the file browser reverts back to a "detached" mode. You can still use it to browse files & directories and click on files to input their path in the terminal.

#### Can this run on a Raspberry Pi / ARM device?

Maybe, untested on a Raspberry Pi or any other ARM hardware
(see Platform status above for the Linux arm64 leg). It needs a
64-bit OS with the GTK 3, WebKitGTK 4.1, Ayatana AppIndicator and
librsvg libraries installed, and the bundled CEF/Chromium runtime
makes it heavy for small boards; reports from ARM hardware are
welcome.

#### Is this repo actively maintained?

Yes — see the fork status at the top of this README (upstream
archived, this fork maintained with the look kept unchanged).

#### How was this made?

The original eDEX-UI was created by [Squared](https://github.com/GitSquared);
this fork modernizes it while keeping the look: the shell is
[Electrobun](https://electrobun.dev) 2.0.8 with a Bun main process
(the terminal runs on Bun's built-in `Bun.Terminal`, no native
node-pty module), the renderer is Svelte 5 bundled with Bun.build
(no Vite), and CEF (Chromium) is bundled on every target platform
so rendering matches the pixel-tuned original instead of depending
on the system WebKitGTK (see Platform status above for which
builds are verified). One
consequence on Wayland: CEF runs through XWayland rather than as
a native Wayland client. See
[CHANGELOG.md](CHANGELOG.md) for what changed since upstream v2.2.8.

## Featured in... (upstream coverage)

- [Linux Uprising Blog](https://www.linuxuprising.com/2018/11/edex-ui-fully-functioning-sci-fi.html)
- [Upstream author's post on r/unixporn](https://www.reddit.com/r/unixporn/comments/9ysbx7/oc_a_little_project_that_ive_been_working_on/)
- [Korben article (in french)](https://korben.info/une-interface-futuriste-pour-vos-ecrans-tactiles.html)
- [Hacker News](https://news.ycombinator.com/item?id=18509828)
- [A tweet about upstream eDEX-UI](https://twitter.com/mikemaccana/status/1065615451940667396)
- [BoingBoing article](https://boingboing.net/2018/11/23/simulacrum-sf.html)
- [OReilly 4 short links](https://www.oreilly.com/ideas/four-short-links-23-november-2018)
- [Hackaday](https://hackaday.com/2018/11/23/look-like-a-movie-hacker/)
- [Developpez.com (another french link)](https://www.developpez.com/actu/234808/Une-application-de-bureau-ressemble-a-une-interface-d-ordinateur-de-science-fiction-inspiree-des-effets-du-film-TRON-Legacy/)
- [GitHub Blog's Release Radar November 2018](https://blog.github.com/2018-12-21-release-radar-november-2018/)
- [opensource.com Productive Tools for 2019](https://opensource.com/article/19/1/productivity-tool-edex-ui)
- [O'Reilly 4 short links (again)](https://www.oreilly.com/radar/four-short-links-7-july-2020/)
- [LinuxLinks](https://www.linuxlinks.com/linux-candy-edex-ui-sci-fi-computer-terminal-emulator-system-monitor/)
- [Linux For Everyone (Youtube)](https://www.youtube.com/watch?v=gbzqCAjm--g)
- [BestOfJS Rising Stars 2020](https://risingstars.js.org/2020/en#edex-ui)
- [The Geek Freaks (Youtube/German)](https://youtu.be/TSjMIeLG0Sk)
- [JSNation Open Source Awards 2021](https://osawards.com/javascript/#nominees) (Nominee - Fun Side Project of the Year)

## Useful commands for the nerds

**IMPORTANT NOTE:** the following instructions are meant for running eDEX from the latest unoptimized, unreleased, development version. If you'd like to get stable software instead, refer to [these](#how-do-i-get-it) instructions.

#### Starting from source (this fork):

Setup, prerequisites and the dev build are documented once, in
[CONTRIBUTING.md](CONTRIBUTING.md#quick-setup-linux-first) (clone,
`bun install --frozen-lockfile`, `hutch electrobun sync`,
`bun run build:dev`); the checks a change must pass are in
[CONTRIBUTING.md](CONTRIBUTING.md#checks-your-pr-must-pass). No
secrets or signing certificates are needed; fork builds are
unsigned.

`bun run build:dev` builds a dev app under
`build-output/dev-<os>-<arch>/` for the host platform
(`dev-linux-x64` and its `bin/launcher` layout are verified.
CI builds the dev app on the Windows/macOS/Linux-arm64 legs
too, but their exact bundle/launcher layout is not pinned:
the CI smoke finds the launcher by searching `build-output`
and logs any fallback pick, and that smoke is non-gating on
those legs (see Platform status above). So treat the other
`dev-<os>-<arch>` names and the Windows/macOS bundle/launcher
paths as inferred from the same naming rule, not verified —
look for the `eDEX-UICommunity-dev` bundle, `.app` on macOS,
inside that folder, and check the CI launch log for which
binary actually ran).
On Linux, launch
`build-output/dev-linux-x64/eDEX-UICommunity-dev/bin/launcher`
(add `--nointro` to skip the intro boot log, or set
`"nointro": true` in settings). There is no native-module rebuild
step anymore: the terminal uses Bun's built-in `Bun.Terminal` in
the Electrobun main process. Arch/Omarchy equivalents of the Ubuntu
CI packages are untested — see [CONTRIBUTING.md](CONTRIBUTING.md).

#### Building

Note: you can only build targets for the host OS you are using
(Electrobun's `--arch` switches architecture within the same OS
only). CI is set up to build each platform on its own runner;
see `.github/workflows/ci.yml`.

The build steps themselves are documented once, in
[CONTRIBUTING.md](CONTRIBUTING.md#quick-setup-linux-first)
(`bun run build:stable` for the host OS/arch); what follows is
only where the output lands.

On Linux x64 that produces
`artifacts/linux-x64-eDEX-UICommunity-Setup.tar.gz`
(extract and run `./installer`; installer size is in Platform
status above), plus the
Electrobun update payload (`stable-linux-x64-*.tar.zst`,
`stable-linux-x64-update.json`). Other hosts produce the
corresponding installer in `artifacts/`
(`linux-arm64-…-Setup.tar.gz`, `win-x64-…-Setup.zip`,
`macos-arm64-….dmg`) and its `stable-<os>-<arch>-*` update
files.
There is no AppImage anymore.

#### Getting the bleeding edge

Upstream nightly binaries are gone with the archived upstream
repo. For this fork, a CI run on `main` that completes successfully
publishes the unsigned installers as workflow artifacts —
`Linux-installer` (Linux x64), `Linux-arm64-installer`,
`Windows-x64-installer` and `macOS-arm64-installer` — each with
its `stable-*` update files (update.json, tar.zst payload,
checksum.json) and a `SHA256SUMS` covering them all, kept for
7 days (see `.github/workflows/ci.yml`). The sums detect
download corruption only; they do not authenticate the build
(see Platform status above for which legs are verified).

## Credits

eDEX-UI was originally created by [Squared](https://github.com/GitSquared)
([website](https://gaby.dev)). This unofficial fork is maintained
by [kaede-rs](https://github.com/kaede-rs); please report fork
issues to [this repository](https://github.com/kaede-rs/edex-ui-community/issues),
not to the upstream author.

[PixelyIon](https://github.com/PixelyIon) helped upstream get started with Windows compatibility.

[IceWolf](https://soundcloud.com/iamicewolf) composed the sound effects on v2.1.x and above.

## Thanks

eDEX-UI was inspired by the work of [Seena](https://github.com/seenaburns) on [r/unixporn](https://reddit.com/r/unixporn).

This project uses a bunch of open-source libraries, frameworks and tools, see [the full dependency graph](https://github.com/kaede-rs/edex-ui-community/network/dependencies).

Thanks namely to the developers behind [xterm.js](https://github.com/xtermjs/xterm.js), [systeminformation](https://github.com/sebhildebrandt/systeminformation) and [SmoothieCharts](https://github.com/joewalnes/smoothie).

Huge thanks to [Rob "Arscan" Scanlon](https://github.com/arscan) for making the fantastic [ENCOM Globe](https://github.com/arscan/encom-globe), also inspired by the TRON: Legacy movie, and distributing it freely. His work really puts the icing on the cake.

## Licensing

Licensed under the [GPL-3.0-only](LICENSE). Upstream stated only
"GPL-3.0" without an only/or-later grant; this fork adopts the
conservative `GPL-3.0-only` identifier so it never claims rights
upstream may not have granted (see THIRD-PARTY-NOTICES.md).

## Third-party

Bundled third-party assets (fonts, ENCOM Globe, file icons, sound
effects) keep their own licenses; see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for the full
attribution record. The main UI font is IBM Plex Sans Condensed
(SIL OFL 1.1), replacing upstream's commercial United Sans;
the sound-effect terms remain unverified (kept with attribution;
see THIRD-PARTY-NOTICES.md).

This product includes GeoLite Data created by MaxMind, available
from <https://www.maxmind.com>. (GeoIP is opt-in: the
GeoLite2-City database is downloaded from MaxMind at runtime with
the user's own account, never bundled or redistributed by this
fork; see THIRD-PARTY-NOTICES.md.)
