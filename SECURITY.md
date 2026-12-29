# Security Policy

## Supported Versions

eDEX-UI Community is an unofficial fork of the archived
[GitSquared/edex-ui](https://github.com/GitSquared/edex-ui). The
upstream project is no longer maintained and does **not** receive
security reports for this fork.

| Version | Supported                       |
| ------- | ------------------------------- |
| 4.x     | Yes                             |
| < 4.0   | No (upstream / pre-fork builds) |

## Reporting a Vulnerability

Please report vulnerabilities privately through GitHub private
vulnerability reporting on this repository:

<https://github.com/kaede-rs/edex-ui-community/security/advisories/new>

Do not open a public issue for a security problem, and do not send
reports to the upstream author's address — they cannot fix this
fork. No public email contact is published; the private reporting
form above is the contact.

Please include a description of the issue, the version/commit, and
steps to reproduce. You should receive an acknowledgement through
the advisory thread; fixes ship in a new release with the advisory
published alongside it.

Vulnerabilities in the bundled runtime itself (Electrobun, Bun,
CEF/Chromium) should also be reported to those projects; tell us
as well so the pinned versions here can be updated.

## Renderer sandboxing

The main window is created with Electrobun's `sandbox: false`.
That option is not Chromium's process sandbox: in Electrobun it
disables RPC entirely and leaves only event emission, which is
meant for untrusted remote content. The app's own window needs
RPC for its bridge (filesystem, terminal, clipboard), so
enabling it would break the application rather than harden it.

The renderer boundary is instead: navigation rules pinning the
RPC-bearing view to the bundled app page, the page CSP, and
main-side capability checks on bridge operations, with
confirmation dialogs for the persistence-affecting and
otherwise sensitive ones. No `--no-sandbox` Chromium flag is passed, so
CEF's own process sandbox remains at its default.

## Themes and keyboard layouts are trusted customization

Theme and on-screen-keyboard files in the config directory are
user-installed customization with code-equivalent trust; only
install ones you trust, and review a file you did not write
before using it:

- **Themes**: colour/font values are validated and overwritten
  with their safe form at load, and `injectCSS` is purified of
  `</style>` breakout, `@import` and `url()`-style resource
  loads. What remains is still arbitrary CSS inside the app
  page: a theme can restyle, hide or overlay interface elements
  (including visually spoofing prompts), even though it cannot
  load remote resources or break out of its `<style>` element.
- **Keyboard layouts**: each key's `cmd` (and `shift_cmd`,
  `ctrl_cmd` and friends) is a string typed into the terminal
  when the key is pressed. A layout can therefore put arbitrary
  text — including a carriage return, which runs it as a shell
  command — behind an innocent-looking key. Treat a layout file
  like a shell script you are about to run.

Reports that a theme or layout the user installed can do these
things are describing this documented trust, not a vulnerability.
A bundled theme/layout doing so, or a file escaping these bounds
(remote loads, script execution), is a vulnerability — report it
as above.

## Downloads: unsigned installers and SHA256SUMS

Fork builds are unsigned (no code-signing certificate, no Apple
notarization), so SmartScreen/Gatekeeper warnings on first launch
are expected; they are not a reason to bypass those warnings for
a file from anywhere other than this repository's releases/CI
artifacts. The in-app update check only shows a notice (see
below) — it downloads and installs nothing, so updating means
downloading the new installer yourself.

Each CI build leg uploads its installer
(`linux-x64-eDEX-UICommunity-Setup.tar.gz`,
`linux-arm64-eDEX-UICommunity-Setup.tar.gz`,
`win-x64-eDEX-UICommunity-Setup.zip` or
`macos-arm64-eDEX-UICommunity.dmg`), its `stable-*` Electrobun
update files, and a `SHA256SUMS` covering exactly those files.
To verify a download, put the installer and `SHA256SUMS` from the
same release/artifact in one directory and check the installer's
line (the sums also cover the `stable-*` files, which you may
not have downloaded):

```sh
# Linux
grep 'linux-x64-eDEX-UICommunity-Setup.tar.gz' SHA256SUMS | sha256sum --check -
# macOS
grep 'macos-arm64-eDEX-UICommunity.dmg' SHA256SUMS | shasum -a 256 --check -
```

```powershell
# Windows: compare this hash with the installer's line in SHA256SUMS
(Get-FileHash .\win-x64-eDEX-UICommunity-Setup.zip -Algorithm SHA256).Hash
```

A mismatch means the file is corrupted or was replaced: do not
run it, download it again. A match only proves the file is the
one the sums were written for — the sums are unsigned, so anyone
who could replace the artifact could replace `SHA256SUMS` with
it. They detect corruption, not authorship.

Release assets are not a separate build: they are the CI build
job's uploaded artifact files (installer, `stable-*`,
`SHA256SUMS`) published as-is. The same verification therefore
applies to a release download and to the CI artifact it came
from, and a file whose hash or attestation does not check out
is not the file CI produced, wherever it was downloaded from.

CI builds (not fork pull requests) also carry a GitHub build
provenance attestation for the installer and `stable-*` files,
which does bind them to this repository's workflow run. Verify
each downloaded file (installer and any `stable-*` file you
keep) against it — this needs the GitHub CLI (`gh`) and network
access to GitHub's attestation store:

```sh
gh attestation verify <installer-file> --repo kaede-rs/edex-ui-community
gh attestation verify stable-linux-x64-eDEX-UICommunity.tar.zst --repo kaede-rs/edex-ui-community
```

A successful verify prints the workflow run that built the
file; check it is this repository's CI workflow. A failure
means the file was not produced by that workflow (or was
modified after): do not run it. `SHA256SUMS` alone cannot give
this guarantee, since it is unsigned.

## Residual renderer risks (accepted, not bugs)

The renderer is shell-equivalent by design: it drives a real
terminal, so code executing in the renderer can already run shell
commands as the user. The bridge checks above limit accidental or
drive-by damage (confirmation dialogs, capability roots, payload
caps); they do not make a compromised renderer safe, and reports
that only re-derive "renderer code can run commands / read files
the user can read" are describing the product, not a vulnerability.

Within that model, these behaviours are deliberate and unconfirmed:

- **Clipboard read/write** (`clipboard.readText` / `writeText`)
  has no confirmation dialog and no user-gesture proof: main
  cannot tie an RPC call to the paste shortcut. Any renderer
  code can read the system clipboard (capped at 1 MiB) and
  replace its contents. Reads are rate-limited (burst of 8, then
  one per second) and audit-logged by length, which bounds
  polling exfiltration but does not prevent a targeted read.
  This is kept for terminal copy/paste and recorded here as
  accepted renderer-compromise impact.
- **Update check**: on every startup the app asks GitHub's API
  (`api.github.com/repos/kaede-rs/edex-ui-community/releases/latest`)
  whether a newer release exists. It sends no user data beyond
  the request itself (source IP, a fixed User-Agent), and only
  shows a notice — nothing is downloaded or installed. It is
  on by default; set `"updateCheck": false` in `settings.json`
  to opt out. (Turning it back on from settings asks for
  confirmation, like the other network-lookup settings.)
- **External IP lookup**: the network panel asks
  `https://myexternalip.com/json` (from the main process, per
  local interface) what the machine's external IP address is,
  for the IPv4/GeoIP display. It is on by default; the request
  necessarily reveals the source IP to that service, and
  results are cached (10 minutes on success, 60-second cooldown
  on failure) so it is not queried per panel refresh. Set
  `"externalIpLookup": false` in `settings.json` to disable it
  (turning it back on from settings asks for confirmation).
  GeoIP location lookup is separate and off by default: it
  downloads the GeoLite2-City database from MaxMind with the
  user's own account ID and license key only after opt-in.
- **MaxMind credentials are stored in plaintext**:
  `maxmindAccountId` / `maxmindLicenseKey` live in
  `settings.json`, not in an OS keychain. The file is written
  atomically with mode `0600` (owner read/write only; on POSIX
  the mode is also re-applied to an existing file at startup,
  while on Windows protection is whatever the user profile
  directory's ACLs provide), and the key is
  redacted from validation errors and never sent anywhere except
  MaxMind's download endpoint over HTTPS. A keychain migration
  was considered and deferred: Electrobun exposes no keychain
  API, so it would mean three platform integrations (DPAPI,
  Keychain, Secret Service) with their own failure modes, for a
  credential whose only power is downloading the free GeoLite2
  database under the user's MaxMind account. Anyone who can read
  your `settings.json` despite `0600` already runs as your user —
  the same trust level as the terminal this app provides. If
  that trade-off does not suit you, leave GeoIP off (the
  default) and no credential is stored at all.
- **Chromium GPU/stack-guard hardening is weakened** by three
  switches in `electrobun.config.ts` (`chromiumFlags`, all
  platforms), kept for rendering parity with the Electron build:
  `--ignore-gpu-blocklist` runs GPU acceleration on drivers
  Chromium blocklisted as buggy/crash-prone, so a driver bug is
  reachable from renderer content that a stock Chromium would
  have kept on the CPU path; `--enable-unsafe-swiftshader`
  allows the SwiftShader software WebGL fallback Chromium
  otherwise refuses without an explicit opt-in, exposing that
  software rasterizer to WebGL content when no usable GPU is
  present; and `--change-stack-guard-on-fork=disable` turns off
  CEF's fork-time stack-guard hardening for helper processes
  because the Electrobun/Bun host binary is not built for it
  (helpers abort with stack-smashing detection otherwise).
  None of these disables CEF's process sandbox (no
  `--no-sandbox` is passed, above), but together they widen the
  GPU/driver and helper-process attack surface relative to a
  default Chromium. They are accepted for the globe/WebGL
  rendering the UI is built around; removing any of them is a
  rendering-behaviour change, not a free hardening win. Which
  machines actually need the two GPU switches (versus rendering
  identically without them) has not been re-verified on real
  hardware per platform, and the stack-guard disable rests on
  the original helper-abort observation against an earlier
  devkit host; both stay until a real-machine check shows the
  rendering/helpers survive without them.
- **Connectivity ping**: the network panel measures latency
  with a TCP connect to `pingAddr` port 80 (default
  `1.1.1.1:80`), roughly every 4 seconds while the panel is
  polling. It sends no payload beyond the TCP handshake, and
  the bridge refuses any target other than the configured
  `pingAddr` (or the `1.1.1.1` default) and any port other
  than 80, so it cannot be used as a LAN probe. Set
  `"connectivityPing": false` in `settings.json` to disable it
  entirely (the bridge then refuses ping calls; re-enabling it
  from settings asks for confirmation, and saving settings
  without the key preserves a stored opt-out). `pingAddr` can
  also be pointed at another host in `settings.json` (changing
  it from settings asks for confirmation).

## Residual build-toolchain trust (accepted, not verified here)

CI installs Hutch through `.github/actions/setup-hutch`: the
installer script itself is pinned by SHA-256 in that action and
verified before it runs, and the Electrobun version is pinned in
`hutch.config.ts`. What this repository does **not** verify is
the authenticity of what the installer and `hutch electrobun
sync` then fetch — the Hutch binary and the Electrobun devkit
artifacts (launcher, Bun runtime, CEF) are trusted as delivered
by Hutch's distribution endpoint over HTTPS, with no
repository-side hash or signature check of those artifacts. The
CI cache of `~/.hutch` / `.hutch` inherits that trust (saving is
restricted to `main`, but a cache hit skips the installer
download entirely). The build-provenance attestation above
therefore binds a release file to this repository's workflow
run; it does not independently vouch for the toolchain that
workflow ran. A compromised Hutch/devkit distribution would
produce attested, checksummed builds containing whatever it
shipped. This is recorded as residual trust in the upstream
toolchain, the same position as trusting the Bun/CEF binaries
themselves; closing it needs upstream-published artifact hashes
or signatures to pin against, which are not currently consumed
here.

## Residual renderer risks, continued

- **Loopback CSP is port-wildcarded**: the page CSP allows
  `ws://127.0.0.1:*` (the terminal WebSocket, whose port is
  chosen per launch) and `http://127.0.0.1:*` for the
  media/font/byte ranges the main process serves. Renderer code
  can therefore also open WebSocket/HTTP connections to _other_
  loopback services on the machine, not only this app's — the
  terminal socket itself still requires its per-launch token,
  but a local service that trusts loopback origin alone is
  reachable from renderer code. This follows from the renderer
  being shell-equivalent (above); it is not a sandbox escape
  beyond that model, and narrowing it needs a fixed port or a
  per-launch CSP, neither currently implemented.
- **Confirmation detail cap**: assembled confirm-dialog detail
  is capped at 16,896 characters (16,384 + 512 framing) in the
  confirm queue; a request past the cap is refused outright
  rather than shown truncated, so Allow never approves text the
  user could not see in full. The cap is unit-tested at the
  queue layer; how each platform's native dialog renders a
  near-cap detail (scrolling, truncation by the OS) has not
  been verified on real Windows/macOS/Linux desktops.
