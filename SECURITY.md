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
  replace its contents. This is kept for terminal copy/paste and
  recorded here as accepted renderer-compromise impact.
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
- **Connectivity ping**: the network panel measures latency
  with a TCP connect to `pingAddr` port 80 (default
  `1.1.1.1:80`), roughly every 4 seconds while the panel is
  polling. It sends no payload beyond the TCP handshake, and
  the bridge refuses any target other than the configured
  `pingAddr` (or the `1.1.1.1` default) and any port other
  than 80, so it cannot be used as a LAN probe. There is no
  separate off switch; `pingAddr` can be pointed at another
  host in `settings.json` (changing it from settings asks for
  confirmation).
