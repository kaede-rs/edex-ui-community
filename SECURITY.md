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
