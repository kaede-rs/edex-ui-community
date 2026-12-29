// Directory names that hold credentials. Any path containing one of
// these segments (case-insensitive) is denied for list/read/write/
// open via the bridge.
const SENSITIVE_SEGMENTS = new Set([
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".password-store",
    "keyrings",
    ".kube",
    ".docker",
    ".mozilla",
    ".thunderbird",
    // Zen (Firefox fork) profile: cookies/session store, same
    // class as .mozilla.
    ".zen",
    // LibreWolf/Betterbird profiles: cookies/session store and
    // mail credentials, same class as .mozilla/.thunderbird.
    ".librewolf",
    ".betterbird",
    // Floorp/Waterfox (Firefox forks) home profiles, same class.
    ".floorp",
    ".waterfox",
    // Tor Browser / Mullvad Browser profile trees (cookies,
    // session store; Tor's also holds onion-service state).
    "tor browser",
    "mullvad browser",
    // A credentials directory anywhere (systemd /run/credentials/<service>/, ~/.config/credentials):
    // the segment itself is denied, so everything under it is too.
    "credentials",
    // AI coding-agent homes hold API credentials/session tokens
    // (and prompt history): ~/.codex/auth.json, ~/.claude/.
    ".codex",
    ".claude",
    // NSS certificate/key database (~/.pki/nssdb, Chrome's store).
    ".pki",
    // Gemini CLI home holds OAuth/API credentials, same class as
    // .codex/.claude. NEAR CLI key store (~/.near-credentials).
    ".gemini",
    ".near-credentials",
    // Tor/Mullvad bundle spellings without the space (tor-browser
    // bundle dir, torbrowser-launcher data, ~/.mullvad-browser).
    "tor-browser",
    "torbrowser",
    ".mullvad-browser",
    // Chat/remote-access credential homes: Pidgin accounts.xml,
    // WeeChat sec.conf, Irssi config passwords, VNC passwd,
    // AnyDesk/Parsec config, mitmproxy CA key, Ollama cloud
    // keypair, Codeium/Amazon Q tokens.
    ".purple",
    ".weechat",
    ".irssi",
    ".vnc",
    ".anydesk",
    ".parsec",
    ".mitmproxy",
    ".ollama",
    ".codeium",
    ".amazonq",
    // Cloud/infra CLI homes: OCI config+keys, Supabase access
    // token, Terraform/Vagrant/Chef/Subversion credential stores,
    // Foundry keystores, Monero wallet keys.
    ".oci",
    ".supabase",
    ".terraform.d",
    ".vagrant.d",
    ".chef",
    ".subversion",
    ".foundry",
    ".bitmonero",
    // qutebrowser's non-XDG home (~/.qutebrowser on macOS/older
    // installs): cookies/history, same class as .mozilla.
    ".qutebrowser",
]);
// Credential locations identified by a parent/child segment pair.
export const SENSITIVE_PAIRS = new Set([
    ".config/gh",
    ".config/gcloud",
    ".config/google-chrome",
    ".config/chromium",
    ".config/bravesoftware",
    ".config/microsoft-edge",
    ".config/vivaldi",
    ".config/1password",
    "application support/bravesoftware",
    "application support/microsoft edge",
    "application support/vivaldi",
    "application support/chromium",
    "application support/firefox",
    "application support/github cli",
    "application support/1password",
    ".cargo/credentials.toml",
    // macOS keychain store (~/Library/Keychains).
    "library/keychains",
    // Chrome profile: macOS Application Support/Google/Chrome
    // and Windows AppData/Local/Google/Chrome share this pair.
    "google/chrome",
    // Windows Firefox profile (AppData/Roaming/Mozilla/Firefox).
    "mozilla/firefox",
    // Windows gh config (AppData/Roaming/GitHub CLI).
    "roaming/github cli",
    // Windows credential stores + Edge profile under
    // AppData/{Local,Roaming}/Microsoft/...: Credentials/Vault
    // hold saved secrets, Protect holds the DPAPI master keys.
    "microsoft/credentials",
    "microsoft/vault",
    "microsoft/protect",
    "microsoft/edge",
    // Editor/chat profiles hold session tokens (VS Code storage,
    // Slack/Discord local storage): Linux .config/<app>, macOS
    // Application Support/<app>, Windows AppData/Roaming/<app>.
    ".config/code",
    "application support/code",
    "roaming/code",
    ".config/slack",
    "application support/slack",
    "roaming/slack",
    ".config/discord",
    "application support/discord",
    "roaming/discord",
    // Windows browser/password-manager profiles under
    // AppData/Local (Brave/Vivaldi/Chromium/1Password keep
    // cookies and vaults there, not in Roaming).
    "local/bravesoftware",
    "local/vivaldi",
    "local/chromium",
    "local/1password",
    // Signal/Bitwarden: Linux .config/<app>, macOS Application
    // Support/<app>, Windows AppData/Roaming/<app> — message
    // history and vault data with session keys.
    ".config/signal",
    "application support/signal",
    "roaming/signal",
    ".config/bitwarden",
    "application support/bitwarden",
    "roaming/bitwarden",
    // Telegram Desktop: Linux ~/.local/share/TelegramDesktop,
    // macOS Application Support/Telegram Desktop, Windows
    // AppData/Roaming/Telegram Desktop (tdata holds the session).
    "share/telegramdesktop",
    ".config/telegramdesktop",
    ".config/telegram desktop",
    "application support/telegramdesktop",
    "application support/telegram desktop",
    "roaming/telegramdesktop",
    "roaming/telegram desktop",
    // rclone config holds cloud-storage tokens; the 1Password
    // CLI config dir holds account/session material.
    ".config/rclone",
    ".config/op",
    // Podman/Buildah registry auth (also under the runtime dir,
    // so keyed on containers/ rather than .config/containers/).
    "containers/auth.json",
    // Safari history/cookies and the shared macOS cookie store.
    "library/safari",
    "library/cookies",
    // Arc profile (Chromium: cookies, session, saved logins).
    "application support/arc",
    // Password-hash files: Linux /etc/shadow + /etc/gshadow and
    // macOS /private/etc/master.passwd (any etc/ spelling).
    "etc/shadow",
    "etc/gshadow",
    "etc/master.passwd",
    // Docker registry auth (~/.config/docker/config.json) and Zen profile under XDG config; the
    // ~/.docker / ~/.zen spellings are sensitive segments above.
    ".config/docker",
    ".config/zen",
    // .git/config can embed credential-bearing remote URLs.
    ".git/config",
    // Snap browser profiles (~/snap/<app>/common/...): cookies
    // and saved logins, same class as the .config profiles.
    "snap/chromium",
    "snap/firefox",
    "snap/brave",
    "snap/opera",
    "snap/vivaldi",
    "snap/microsoft-edge",
    // Flatpak browser profiles (~/.var/app/<id>/...).
    "app/org.mozilla.firefox",
    "app/com.google.chrome",
    "app/org.chromium.chromium",
    "app/com.brave.browser",
    "app/com.microsoft.edge",
    "app/com.vivaldi.vivaldi",
    "app/app.zen_browser.zen",
    // Flatpak chat profiles (~/.var/app/<id>/...): message
    // history + session keys, same class as .config/signal etc.
    "app/org.signal.signal",
    "app/org.telegram.desktop",
    "app/com.discordapp.discord",
    // Flatpak password managers: vault + session keys. KeePassXC
    // also keeps its config (recent DB paths, key files) there.
    "app/com.bitwarden.desktop",
    "app/org.keepassxc.keepassxc",
    // Snap Bitwarden (~/snap/bitwarden/current/.config/...).
    "snap/bitwarden",
    // Solana CLI keypair (~/.config/solana/id.json): id.json
    // alone is a plausible project file, the pair is not.
    "solana/id.json",
    "solana/validator-keypair.json",
    "solana/vote-account-keypair.json",
    "solana/stake-account-keypair.json",
    // Crypto wallets / keystores: seed and key material on disk.
    ".electrum/wallets",
    ".bitcoin/wallet.dat",
    ".bitcoin/wallets",
    ".ethereum/keystore",
    ".config/exodus",
    "application support/exodus",
    "roaming/exodus",
    // Browser/chat/FTP/streaming profiles holding cookies, session
    // tokens, saved passwords, or stream keys (obs-studio
    // service.json): Linux .config, macOS Application Support,
    // Windows Roaming spellings where they differ.
    ".config/opera",
    ".config/element",
    "application support/element",
    "roaming/element",
    ".config/filezilla",
    "roaming/filezilla",
    ".config/obs-studio",
    "application support/obs-studio",
    "roaming/obs-studio",
    // OpenCode config/data hold provider API keys (auth.json
    // under ~/.config/opencode or ~/.local/share/opencode).
    ".config/opencode",
    "opencode/auth.json",
    // Claude Desktop profile (session/local storage): the
    // ~/.claude CLI home is a sensitive segment above, the
    // desktop app keeps its profile under these spellings.
    ".config/claude",
    "application support/claude",
    "roaming/claude",
    // VS Code forks keep the same state.vscdb session store as
    // .config/code above, under their own profile dirs.
    ".config/cursor",
    "application support/cursor",
    "roaming/cursor",
    ".config/windsurf",
    "application support/windsurf",
    "roaming/windsurf",
    // Vesktop (Discord client) profile: session token storage,
    // same class as .config/discord. LibreWolf under XDG config
    // (the ~/.librewolf spelling is a sensitive segment above).
    ".config/vesktop",
    "application support/vesktop",
    "roaming/vesktop",
    ".config/librewolf",
    // Token-bearing single files: GitHub Copilot OAuth token,
    // Composer repository credentials, pip index credentials.
    "github-copilot/apps.json",
    "github-copilot/hosts.json",
    "composer/auth.json",
    "pip/pip.conf",
    // KeePassXC config (recent DB paths, key-file locations); the
    // Flatpak spelling is a pair above, this is the native one.
    ".config/keepassxc",
    // Chrome/Edge beta profiles: same cookie/session store as the
    // stable pairs above, under their own profile dirs (Linux
    // .config spellings; macOS/Windows share google/chrome beta
    // and microsoft/edge beta parent/child spellings).
    ".config/google-chrome-beta",
    ".config/microsoft-edge-beta",
    "google/chrome beta",
    "microsoft/edge beta",
    // Firefox-fork/mail profiles under macOS Application Support
    // and Windows Roaming (the ~/.zen-style dot spellings are
    // segments above; these trees carry no dot).
    "application support/zen",
    "roaming/zen",
    "application support/librewolf",
    "roaming/librewolf",
    "application support/floorp",
    "roaming/floorp",
    "application support/waterfox",
    "roaming/waterfox",
    "application support/thunderbird",
    "roaming/thunderbird",
    "application support/betterbird",
    "roaming/betterbird",
    // Opera/Thorium and Chrome/Edge dev/canary/unstable profiles,
    // same cookie/session store under their own dirs.
    "opera software/opera stable",
    "opera software/opera gx stable",
    "application support/com.operasoftware.opera",
    "application support/com.operasoftware.operagx",
    ".config/thorium",
    "application support/thorium",
    "local/thorium",
    "google/chrome canary",
    "google/chrome dev",
    "microsoft/edge dev",
    "microsoft/edge canary",
    ".config/google-chrome-unstable",
    ".config/microsoft-edge-dev",
    // macOS FileZilla and KeePassXC/KeePass spellings the Linux/
    // Windows pairs above miss; Proton Pass vault/session store.
    "application support/filezilla",
    "application support/keepassxc",
    "roaming/keepassxc",
    "roaming/keepass",
    ".config/proton pass",
    "application support/proton pass",
    "roaming/proton pass",
    // Teams/Zoom session stores.
    "microsoft/teams",
    ".config/zoom",
    "application support/zoom.us",
    "roaming/zoom",
    // JetBrains IDEs (database passwords, account tokens) and
    // Postman/Insomnia (request history, auth tokens).
    ".config/jetbrains",
    "application support/jetbrains",
    "roaming/jetbrains",
    ".config/postman",
    "application support/postman",
    "roaming/postman",
    ".config/insomnia",
    "application support/insomnia",
    "roaming/insomnia",
    // More VS Code forks with the state.vscdb session store.
    ".config/vscodium",
    "application support/vscodium",
    "roaming/vscodium",
    ".config/code - oss",
    "application support/code - oss",
    "roaming/code - oss",
    ".config/trae",
    "application support/trae",
    "roaming/trae",
    ".config/positron",
    "application support/positron",
    "roaming/positron",
    ".config/azuredatastudio",
    "application support/azuredatastudio",
    "roaming/azuredatastudio",
    ".config/antigravity",
    "application support/antigravity",
    "roaming/antigravity",
    // Cloud CLI token configs; configstore holds many CLIs'
    // tokens (firebase-tools etc.), .wrangler the Cloudflare
    // OAuth token, fly/railway their config tokens, Syncthing
    // config.xml its API key, RustDesk its config passwords.
    ".config/doctl",
    ".config/hcloud",
    ".config/openstack",
    ".config/netlify",
    ".config/configstore",
    ".config/.wrangler",
    ".fly/config.yml",
    ".railway/config.json",
    ".config/syncthing",
    ".config/rustdesk",
    "application support/rustdesk",
    "roaming/rustdesk",
    // age/SOPS key files, gopass store config, KDE wallet files.
    // (.config/solana stays file-scoped: cli/config.yml is an
    // ordinary neighbour, only the keypair is sensitive.)
    ".config/age",
    ".config/sops",
    ".config/gopass",
    "share/gopass",
    "share/kwalletd",
    // Package-manager credential files: legacy cargo credentials
    // (no .toml), Maven server passwords, NuGet API keys,
    // bundler gem credentials.
    ".cargo/credentials",
    ".m2/settings.xml",
    "nuget/nuget.config",
    ".bundle/config",
    // Apple Mail/iMessage stores (mail + message history).
    "library/mail",
    "library/messages",
    // Flatpak tails of the profile classes above.
    "app/org.mozilla.thunderbird",
    "app/io.gitlab.librewolf-community",
    "app/com.slack.slack",
    "app/im.riot.riot",
    "app/com.obsproject.studio",
    "app/org.filezillaproject.filezilla",
    "app/com.visualstudio.code",
    "app/com.onepassword.onepassword",
    "app/us.zoom.zoom",
    // Snap tails of the same classes.
    "snap/thunderbird",
    "snap/slack",
    "snap/discord",
    "snap/signal-desktop",
    "snap/telegram-desktop",
    "snap/code",
    "snap/obs-studio",
    "snap/keepassxc",
    // GitLab CLI config holds its API token; ~/.config/git/config
    // can embed credential-bearing URLs/helpers like .git/config.
    ".config/glab-cli",
    ".config/git",
    // AI-agent credential files by pair, not segment: project
    // .cursor/.continue/.windsurf rules stay readable, but the
    // MCP/config files carry API keys wherever they sit, and
    // Continue sessions / Cursor projects hold chat history.
    // The whole home dotdir is covered by the home-anchor rule
    // below (HOME_AGENT_DOTDIRS).
    ".continue/config.yaml",
    ".continue/config.json",
    ".continue/config.ts",
    ".continue/sessions",
    ".cursor/mcp.json",
    ".cursor/cli-config.json",
    ".cursor/projects",
    ".windsurf/mcp_config.json",
    // Epiphany (GNOME Web), qutebrowser and Falkon profiles:
    // cookies/history/saved passwords (qutebrowser's config.py
    // also runs at startup), Linux .config, macOS Application
    // Support, Windows Roaming spellings; Epiphany's Flatpak
    // tree. Arc on Windows keeps its Chromium profile under
    // AppData/Local (the macOS spelling is a pair above).
    // Helm registry auth (registry/config.json), Poetry auth
    // (auth.toml: http-basic + PyPI tokens), tea (Gitea token),
    // hub (GitHub OAuth token): Linux .config, macOS Application
    // Support / Preferences (Helm), Windows Roaming spellings.
    ".config/helm",
    "preferences/helm",
    "application support/helm",
    "roaming/helm",
    ".config/pypoetry",
    "application support/pypoetry",
    "roaming/pypoetry",
    ".config/tea",
    "application support/tea",
    "roaming/tea",
    ".config/hub",
    // Vercel CLI auth.json lives under com.vercel.cli on every
    // platform (share/Application Support/Roaming parents vary).
    "share/com.vercel.cli",
    "application support/com.vercel.cli",
    "roaming/com.vercel.cli",
    "local/com.vercel.cli",
    // More browser profiles, same cookie/session store:
    // Yandex, Naver Whale, Iridium, ungoogled-chromium,
    // Sidekick, Wavebox, Pale Moon, Midori, Min.
    ".config/yandex-browser",
    "yandex/yandexbrowser",
    ".config/whale",
    "naver/whale",
    "naver/naver whale",
    ".config/iridium",
    "application support/iridium",
    "local/iridium",
    ".config/ungoogled-chromium",
    "application support/ungoogled-chromium",
    ".config/sidekick",
    "application support/sidekick",
    "local/sidekick",
    ".config/wavebox",
    "application support/wavebox",
    "roaming/wavebox",
    ".config/palemoon",
    ".moonchild productions/pale moon",
    "application support/pale moon",
    "roaming/moonchild productions",
    ".config/midori",
    "application support/midori",
    ".config/min",
    "application support/min",
    "roaming/min",
    ".config/epiphany",
    "app/org.gnome.epiphany",
    ".config/qutebrowser",
    "application support/qutebrowser",
    "roaming/qutebrowser",
    ".config/falkon",
    "application support/falkon",
    "roaming/falkon",
    "local/arc",
]);
// Three-segment anchor: config/sam|security alone are plausible project paths, but under
// System32 they are the SAM/SECURITY hives (account hashes, LSA secrets).
export const SENSITIVE_TRIPLES = new Set(["system32/config/sam", "system32/config/security"]);
// Credential files denied by basename wherever they appear.
const SENSITIVE_FILES = new Set([
    ".netrc",
    ".git-credentials",
    "credentials",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    ".npmrc",
    ".pypirc",
    ".envrc",
    ".yarnrc",
    ".yarnrc.yml",
    // Service-account / registry credential JSON by name
    // (gcloud/docker-style credentials.json, Terraform Cloud
    // ~/.terraform.d/credentials.tfrc.json).
    "credentials.json",
    "credentials.yaml",
    "credentials.yml",
    "credentials.tfrc.json",
    // HashiCorp Vault token (~/.vault-token).
    ".vault-token",
    // curl/wget rc files embed user/password (and curl -K
    // chains), authinfo machine/login/password, sentryclirc
    // the Sentry auth token.
    ".curlrc",
    ".wgetrc",
    ".authinfo",
    ".authinfo.gpg",
    ".sentryclirc",
    // Crypto wallet by bare name (the .bitcoin/ pair above misses
    // copies/backups elsewhere) and the saved-credentials RDP
    // profile, which embeds the target account.
    "wallet.dat",
    "login.rdp",
    // Shell histories routinely contain pasted tokens/commands
    // with credentials; denied by basename wherever they appear.
    ".bash_history",
    ".zsh_history",
    "fish_history",
    // Legacy/service credential files by name: old Docker auth,
    // boto/s3cmd keys, htpasswd hashes, Postgres/MySQL password
    // files, Terraform CLI credentials, Erlang cookie, Dart pub
    // credentials.
    ".dockercfg",
    ".boto",
    ".s3cfg",
    ".htpasswd",
    "htpasswd",
    ".pgpass",
    ".my.cnf",
    ".terraformrc",
    ".erlang.cookie",
    "pub-credentials.json",
    // REPL/tool histories, the shell-history class above
    // (PSReadLine's ConsoleHost_history.txt included).
    ".python_history",
    ".node_repl_history",
    ".psql_history",
    ".mysql_history",
    ".sqlite_history",
    ".rediscli_history",
    ".irb_history",
    ".lesshst",
    ".sh_history",
    ".ksh_history",
    "consolehost_history.txt",
]);

// Build/package files whose contents run commands at the next
// build/install/eval (build scripts, package-manager hooks and
// plugins, CI definitions): bridge writes confirm like dotfiles.
// Basenames are lowercased before matching.
export const WRITE_CONFIRM_FILES = new Set([
    "build.rs",
    "cargo.toml",
    "setup.py",
    "pyproject.toml",
    "meson.build",
    "meson_options.txt",
    "pkgbuild",
    "apkbuild",
    "flake.nix",
    "default.nix",
    "shell.nix",
    "gemfile",
    "rakefile",
    "podfile",
    "brewfile",
    "vagrantfile",
    "jenkinsfile",
    "procfile",
    "earthfile",
    "tiltfile",
    "sconstruct",
    "wscript",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "pom.xml",
    "composer.json",
    "deno.json",
    "deno.jsonc",
    "build.bazel",
    "workspace.bazel",
    "tox.ini",
    "noxfile.py",
    "go.mod",
    "go.work",
    "pipfile",
    "guardfile",
    "fastfile",
    "azure-pipelines.yml",
    "bitbucket-pipelines.yml",
    // Compose files run containers (volumes/commands) on up;
    // mise/bunfig/rust-toolchain pick tools, tasks and registry
    // config the next command in the directory executes under.
    "docker-compose.yml",
    "docker-compose.yaml",
    "compose.yml",
    "compose.yaml",
    "mise.toml",
    "bunfig.toml",
    "rust-toolchain.toml",
    "rust-toolchain",
    // Devcontainer definitions run post-create commands on open.
    "devcontainer.json",
    // Shell rc files run at every shell start. They stay
    // readable (the editor's ordinary target; the dot-segment
    // rule already confirms the dot spellings) — named here so
    // fish_variables, which carries no dot, confirms wherever
    // it is written, and the rc set survives dot-rule changes.
    ".zshrc",
    ".bashrc",
    ".zshenv",
    "fish_variables",
]);
// MSBuild project/props/targets and gemspec/ebuild recipes
// execute code by design; matched by suffix.
export const WRITE_CONFIRM_SUFFIXES = [
    ".csproj",
    ".fsproj",
    ".vbproj",
    ".props",
    ".targets",
    ".gemspec",
    ".ebuild",
    ".rake",
    // VS Code workspace files carry tasks/settings that run on
    // open; systemd units and Terraform configs execute/apply.
    ".code-workspace",
    ".service",
    ".tf",
    // Nix expressions evaluate on import (flake.nix above is one
    // spelling), make/cmake fragments and Starlark/Bazel files run
    // at build, MSBuild C++ projects and Xcode project files carry
    // build scripts, Sublime project/workspace files carry build
    // systems, HCL (Packer/Nomad) and Jsonnet evaluate on apply.
    ".nix",
    ".mk",
    ".cmake",
    ".bzl",
    ".bazel",
    ".vcxproj",
    ".pbxproj",
    ".sublime-project",
    ".sublime-workspace",
    ".hcl",
    ".jsonnet",
    ".libsonnet",
];

// Pseudo-filesystem roots (/proc, /sys, /dev): process memory/environ, kernel knobs, device
// nodes are never file-browser material. Root-anchored so a project "proc" folder stays
// browsable; also closes grant-"/" -> list /proc -> read environ, which mount filtering cannot.
export const PSEUDO_ROOT_SEGMENTS = new Set(["proc", "sys", "dev"]);

// One path segment judged alone: the exact segment set plus
// 1Password vault bundles, whose directory name carries the
// vault's own name (vault.agilekeychain/, vault.opvault/) so no
// exact segment can match; everything under one is denied.
export function isSensitiveSegment(segment: string): boolean {
    return SENSITIVE_SEGMENTS.has(segment) || segment.endsWith(".agilekeychain") || segment.endsWith(".opvault");
}

// AI-agent home dotdirs hold credentials/session history, but
// the same segment inside a project is ordinary rules/config
// the user edits (.cursor/rules), so the segment alone is not
// sensitive: only the copy directly under a home directory is,
// whole-tree. Home shapes: /home/<user>, /Users/<user>,
// /var/home/<user>, <drive>:/Users/<user>, /root.
export const HOME_AGENT_DOTDIRS = new Set([".continue", ".cursor", ".windsurf"]);

// Segment count of the home-directory prefix, or 0 when the
// path does not start with one. Segments arrive lowercased.
function homePrefixLength(segments: readonly string[]): number {
    if (segments[0] === "root") return 1;
    if ((segments[0] === "home" || segments[0] === "users") && segments.length >= 2) return 2;
    if (segments[0] === "var" && segments[1] === "home" && segments.length >= 3) return 3;
    if (/^[a-z]:$/.test(segments[0] ?? "") && segments[1] === "users" && segments.length >= 3) return 3;
    return 0;
}

// The path is exactly a home directory (listing it must not
// record its agent dotdirs as readable children).
export function isHomeDirSegments(segments: readonly string[]): boolean {
    const prefix = homePrefixLength(segments);
    return prefix > 0 && segments.length === prefix;
}

export function hasHomeAgentDotdir(segments: readonly string[]): boolean {
    const prefix = homePrefixLength(segments);
    return prefix > 0 && HOME_AGENT_DOTDIRS.has(segments[prefix] ?? "");
}

export function isSensitiveBasename(base: string): boolean {
    return (
        SENSITIVE_FILES.has(base) ||
        // VS Code-family session store, under any fork's profile.
        base === "state.vscdb" ||
        base.startsWith("state.vscdb.") ||
        base === ".env" ||
        base.startsWith(".env.") ||
        // Named env files (prod.env) hold the same secrets as .env; template spellings (env.example
        // never matches *.env; example/sample/template.env) stay readable.
        (base.endsWith(".env") && !/(^|\.)(example|sample|template)\.env$/.test(base)) ||
        // FIDO-backed SSH private keys (id_ed25519_sk,
        // id_ecdsa_sk): the _sk files are private key material,
        // unlike their .pub halves.
        /^id_[a-z0-9]+_sk$/.test(base) ||
        base.endsWith(".pem") ||
        base.endsWith(".key") ||
        base.endsWith(".tfvars") ||
        // JSON spelling of tfvars and saved plans (plan files embed
        // variable values and state) miss the .tfvars suffix.
        base.endsWith(".tfvars.json") ||
        base.endsWith(".tfplan") ||
        base.endsWith(".tfstate") ||
        base.endsWith(".tfstate.backup") ||
        base.endsWith(".kdbx") ||
        // Private keys / keystores / VPN profiles with embedded
        // credentials (PuTTY, PKCS#12, Java keystores, OpenVPN).
        // Apple push/auth private key (AuthKey_<id>.p8).
        base.endsWith(".p8") ||
        base.endsWith(".ppk") ||
        base.endsWith(".p12") ||
        base.endsWith(".pfx") ||
        base.endsWith(".keystore") ||
        base.endsWith(".jks") ||
        base.endsWith(".ovpn") ||
        // Kerberos keytabs, KDE wallets, 1Password vault bundles,
        // and launch/config payloads embedding accounts, tokens or
        // certificates (any .rdp, not just login.rdp above).
        base.endsWith(".keytab") ||
        base.endsWith(".kwallet") ||
        base.endsWith(".agilekeychain") ||
        base.endsWith(".opvault") ||
        base.endsWith(".rdp") ||
        base.endsWith(".ica") ||
        base.endsWith(".mobileconfig") ||
        // secrets.* config files (Rails/Django-style secret
        // stores); documentation spellings (secrets.md) stay
        // readable, like the .env template rule above.
        /^secrets?\.(json|ya?ml|toml|env|ini|txt)$/.test(base)
    );
}
