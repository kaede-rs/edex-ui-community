// Directory names that hold credentials. Any path containing one of
// these segments (case-insensitive) is denied for list/read/write/
// open via the bridge.
export const SENSITIVE_SEGMENTS = new Set([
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
    "credentials.tfrc.json",
    // HashiCorp Vault token (~/.vault-token).
    ".vault-token",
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
];

// Pseudo-filesystem roots (/proc, /sys, /dev): process memory/environ, kernel knobs, device
// nodes are never file-browser material. Root-anchored so a project "proc" folder stays
// browsable; also closes grant-"/" -> list /proc -> read environ, which mount filtering cannot.
export const PSEUDO_ROOT_SEGMENTS = new Set(["proc", "sys", "dev"]);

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
        // secrets.* config files (Rails/Django-style secret
        // stores); documentation spellings (secrets.md) stay
        // readable, like the .env template rule above.
        /^secrets?\.(json|ya?ml|toml|env|ini|txt)$/.test(base)
    );
}
