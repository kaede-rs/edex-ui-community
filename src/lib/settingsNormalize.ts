// env/shellArgs normalization (denylist + arg splitter): policy, kept out of settingsSchema.ts
// so schema/boot/confirmPolicy import it without a cycle. Throws on violation (messages are
// the settings error surface) — except denylisted env keys, dropped with a warning so an old
// settings file carrying one keeps its other entries instead of losing env entirely.
import { POSIX_SHELLS_WITH_FISH, POWERSHELL_SHELLS, shellBasename } from "./shellQuote.js";
import { safeLog } from "./safeLog.js";
// Length-capped: an unbounded key floods the dropped-key log
// line and no real variable name approaches 128 chars.
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// Loader/interpreter injection keys must never come from settings
// env: they would execute code in the shell at the next launch.
const ENV_DENYLIST = new Set([
    "NODE_OPTIONS",
    "NODE_PATH",
    "ELECTRON_RUN_AS_NODE",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PERL5LIB",
    "PERL5OPT",
    "RUBYLIB",
    "RUBYOPT",
    "BASH_ENV",
    "ENV",
    "ZDOTDIR",
    "IFS",
    // Shell/tool command hooks + PATH/HOME hijack:
    // these run commands or redirect program lookup at next launch.
    "PROMPT_COMMAND",
    "GIT_SSH_COMMAND",
    "GIT_SSH",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "LESSOPEN",
    "MANPAGER",
    "PAGER",
    "PATH",
    "HOME",
    // Indirect command/config injection: git core.sshCommand/core.pager, editor/browser/pager hooks,
    // shell option/history/inputrc files, CA cert overrides weakening TLS for children.
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_COUNT",
    "EDITOR",
    "VISUAL",
    "BROWSER",
    "GIT_PAGER",
    "SHELLOPTS",
    "BASHOPTS",
    "INPUTRC",
    "HISTFILE",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "OPENSSL_CONF",
    // TLS verification off / CA redirection for children: a
    // persisted NODE_TLS_REJECT_UNAUTHORIZED=0 (or the Python/git
    // spellings) silently MITMs every later fetch; CURL_CA_BUNDLE
    // and GIT_SSL_CAINFO are the CA-file class above.
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "PYTHONHTTPSVERIFY",
    "GIT_SSL_NO_VERIFY",
    "CURL_CA_BUNDLE",
    "GIT_SSL_CAINFO",
    // Runtime/agent injection: JVM agents, .NET startup hooks, git exec/template dirs.
    // GNUPGHOME/XDG_CONFIG_HOME move config/key lookup; SHELL/SSH_AUTH_SOCK redirect spawned shell
    // and signing agent.
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "DOTNET_STARTUP_HOOKS",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    "GNUPGHOME",
    "XDG_CONFIG_HOME",
    "SHELL",
    "SSH_AUTH_SOCK",
    // Prototype pollution if the env object is ever merged into
    // another object (compared upper-cased, so __proto__ matches).
    "__PROTO__",
    // Windows profile/system + command resolution: redirecting these moves config/temp/interpreter
    // lookup (ComSpec is what cmd spawns, PATHEXT decides executable). Compared upper-cased.
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ALLUSERSPROFILE",
    "PROGRAMDATA",
    "COMSPEC",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    // HOMEDRIVE+HOMEPATH compose the Windows home dir, SYSTEMDRIVE/
    // PROGRAMFILES pick the system/program trees tools resolve from.
    "HOMEDRIVE",
    "HOMEPATH",
    "PROGRAMFILES",
    "SYSTEMDRIVE",
    // PowerShell module lookup: a redirected PSModulePath loads
    // attacker modules on the next PowerShell launch.
    "PSMODULEPATH",
    "TEMP",
    "TMP",
    // More hooks/injection: JDK_JAVA_OPTIONS (JVM agents), git editor/diff hooks, PS1/PS4 evaluated
    // by shells, GOFLAGS/RUSTC_WRAPPER build injection, SUDO_ASKPASS/LESSCLOSE helpers, PYTHONHOME.
    "JDK_JAVA_OPTIONS",
    "GIT_EDITOR",
    "GIT_SEQUENCE_EDITOR",
    "GIT_EXTERNAL_DIFF",
    "PS1",
    "PS4",
    "GOFLAGS",
    // RUSTC names the compiler cargo runs, like CC above.
    "RUSTC",
    "RUSTC_WRAPPER",
    "SUDO_ASKPASS",
    "LESSCLOSE",
    "PYTHONHOME",
    // Session/config redirects: XDG data/runtime dirs move where
    // tools load data and sockets, the D-Bus address and X
    // authority point children at another session's bus/display.
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "XAUTHORITY",
    // Bun options (--preload/--inspect run code in every Bun child), GIT_DIR/GIT_WORK_TREE repo
    // redirection (its config/hooks then apply), CDPATH (cd lands elsewhere silently).
    // BUN_CONFIG_*/npm_config_*/COREPACK_* prefixes are in isDeniedEnvKey.
    "BUN_OPTIONS",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "CDPATH",
    // Loader/session/config redirects, keyed individually not by QT_/GTK_/GST_/XDG_ prefix so
    // harmless neighbours (QT_AUTO_SCREEN_SCALE_FACTOR, GTK_THEME, GST_DEBUG) stay settable: FPATH,
    // LUA_PATH/CPATH, Qt/GTK/GStreamer plugin paths and GTK_MODULES/IM_MODULE load code,
    // GST_PLUGIN_SCANNER is executed, KUBECONFIG/DOCKER_*/GOENV/R profiles redirect
    // to attacker config/daemon, PYTHONBREAKPOINT names a callable, GOTOOLCHAIN/GOROOT redirect Go,
    // DISPLAY/WAYLAND_DISPLAY point at another session, SSLKEYLOGFILE dumps TLS keys, XDG base dirs
    // move config/data/cache. LUA_INIT_<version> is a prefix in isDeniedEnvKey.
    "FPATH",
    "LUA_INIT",
    "LUA_PATH",
    "LUA_CPATH",
    "QT_PLUGIN_PATH",
    "QT_QPA_PLATFORM_PLUGIN_PATH",
    "QT_QPA_PLATFORMTHEME",
    "QT_STYLE_OVERRIDE",
    "GTK_MODULES",
    "GTK_PATH",
    "GTK_IM_MODULE",
    "GTK_EXE_PREFIX",
    "GTK_DATA_PREFIX",
    "GST_PLUGIN_PATH",
    "GST_PLUGIN_SYSTEM_PATH",
    "GST_PLUGIN_SYSTEM_PATH_1_0",
    "GST_PLUGIN_SCANNER",
    // Vulkan loader: ICD/layer manifests name shared libraries
    // every Vulkan child loads (VK_DRIVER_FILES/VK_ADD_LAYER_PATH
    // are the current spellings of the same lookup).
    "VK_ICD_FILENAMES",
    "VK_DRIVER_FILES",
    "VK_LAYER_PATH",
    "VK_ADD_LAYER_PATH",
    "KUBECONFIG",
    "DOCKER_CONFIG",
    "DOCKER_HOST",
    "PYTHONBREAKPOINT",
    "GOENV",
    "GOTOOLCHAIN",
    "GOROOT",
    "R_PROFILE",
    "R_PROFILE_USER",
    "R_ENVIRON",
    "R_ENVIRON_USER",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "SSLKEYLOGFILE",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_CONFIG_DIRS",
    // Module/code loading and command hooks: OpenSSL/GIO load shared
    // objects from these, CLASSPATH loads Java code (PYTHONPATH
    // class), MAKEFLAGS can inject --eval/-f into every make run,
    // GIT_PROXY_COMMAND is executed, VIMINIT/EXINIT run at editor
    // start, zsh PROMPT/RPROMPT expand like PS1 (command subst).
    "OPENSSL_MODULES",
    "OPENSSL_ENGINES",
    "GIO_EXTRA_MODULES",
    "GIO_MODULE_DIR",
    "CLASSPATH",
    "MAKEFLAGS",
    "GNUMAKEFLAGS",
    "GIT_PROXY_COMMAND",
    "VIMINIT",
    "EXINIT",
    "PROMPT",
    "RPROMPT",
    // Supply-chain / traffic redirection persisted into every child:
    // package indexes and proxies decide where code and credentials
    // go at the next install/fetch. Legit private-index/proxy use
    // belongs in the shell rc, not renderer-written settings
    // (NO_PROXY alone redirects nothing and stays allowed).
    "PIP_INDEX_URL",
    "PIP_EXTRA_INDEX_URL",
    "UV_INDEX_URL",
    "UV_EXTRA_INDEX_URL",
    "GOPROXY",
    "GOSUMDB",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "FTP_PROXY",
    // Compiler/build-tool execution + JVM options: CC/CXX/AR/LD name
    // the program every build runs, CFLAGS/CXXFLAGS/CPPFLAGS/LDFLAGS/
    // RUSTFLAGS inject flags (incl. linker args) into every compile;
    // MAVEN_OPTS/GRADLE_OPTS/SBT_OPTS/JAVA_OPTS carry JVM agents into
    // every build-tool launch.
    "CC",
    "CXX",
    "AR",
    "LD",
    "CFLAGS",
    "CXXFLAGS",
    "CPPFLAGS",
    "LDFLAGS",
    "RUSTFLAGS",
    "MAVEN_OPTS",
    "GRADLE_OPTS",
    "SBT_OPTS",
    "JAVA_OPTS",
    // Cloud endpoint/credential redirection: these decide where
    // AWS/Vault/Google credentials are sent or read from.
    // AWS_ENDPOINT_URL_<service> spellings are a prefix below.
    "AWS_ENDPOINT_URL",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "VAULT_ADDR",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CLOUDSDK_CONFIG",
    "AZURE_CONFIG_DIR",
    // Git index/object-store redirection: writes land in an
    // attacker-chosen index/repository (hooks then apply).
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    // Ref namespace redirect: writes land under another ref tree.
    "GIT_NAMESPACE",
    // Tool config homes whose rc files carry commands or output
    // redirection: curl (.curlrc), wget, less (LESSKEY bindings
    // can run shell commands; LESSOPEN/LESSCLOSE already above),
    // terminfo capability database, cargo (config runner/linker),
    // pip/uv config (index redirection like PIP_INDEX_URL).
    "CURL_HOME",
    "WGETRC",
    "LESS",
    // TERM picks the terminfo entry (capability strings) and would
    // override the terminal's own xterm-256color default at spawn.
    "TERM",
    "TERMINFO",
    "TERMINFO_DIRS",
    "CARGO_HOME",
    "PIP_CONFIG_FILE",
    "UV_CONFIG_FILE",
    // Editor hooks the shell/sudo invoke by name.
    "FCEDIT",
    "SUDO_EDITOR",
    // Toolchain homes / lookup paths: redirecting these makes
    // the next build/shell run attacker binaries or load
    // attacker modules (GCONV_PATH/LOCPATH/NLSPATH are glibc
    // module/locale lookup, the LD_ class without the prefix;
    // JAVA_HOME/RUSTUP_HOME/GRADLE_USER_HOME and friends pick
    // the toolchain and its init scripts/plugins).
    "GCONV_PATH",
    "LOCPATH",
    "NLSPATH",
    "JAVA_HOME",
    "JDK_HOME",
    "GRADLE_USER_HOME",
    "RUSTUP_HOME",
    "DOTNET_ROOT",
    "ANDROID_HOME",
    "ANDROID_SDK_ROOT",
    "GEM_HOME",
    "GEM_PATH",
    "BUNDLE_GEMFILE",
    "NVM_DIR",
    "PYENV_ROOT",
    "RBENV_ROOT",
    "VOLTA_HOME",
    "BUN_INSTALL",
    "GOPATH",
    "MAVEN_HOME",
    "ANT_HOME",
    "FONTCONFIG_PATH",
    "FONTCONFIG_FILE",
    "QT_IM_MODULE",
    "XMODIFIERS",
    // Credential-store/daemon/config redirects: PASSWORD_STORE_DIR
    // moves the pass store, CONTAINER_HOST points podman at another
    // daemon (DOCKER_HOST class), DENO_DIR moves Deno's cache/deps
    // (code loaded by every deno run). ANSIBLE_* is a prefix below.
    "PASSWORD_STORE_DIR",
    "CONTAINER_HOST",
    "DENO_DIR",
    // Prompt spellings PS1/PS4/PROMPT/RPROMPT above miss: PS0/PS2
    // expand like PS1, RPS1/SPROMPT are zsh's right/secondary
    // prompts. LESSKEY is the less key-binding file (bindings run
    // shell commands, the LESSOPEN class), MAILCAPS picks the
    // mailcap that decides viewer commands, PHPRC moves php.ini
    // (auto_prepend_file), OCL_ICD_FILENAMES/LIBGL_DRIVERS_PATH
    // name GPU driver libraries every GL/CL child loads (the
    // VK_ICD_FILENAMES class), ELECTRON_NO_ASAR makes Electron
    // children load unpacked code, DENO_CERT redirects Deno's CA
    // store (the SSL_CERT_FILE class).
    "PS0",
    "PS2",
    "RPS1",
    "SPROMPT",
    "LESSKEY",
    "MAILCAPS",
    "PHPRC",
    "OCL_ICD_FILENAMES",
    "LIBGL_DRIVERS_PATH",
    "ELECTRON_NO_ASAR",
    "DENO_CERT",
    // Tails of the classes above, keyed individually: SOCKS_* are the proxy spellings
    // stripProxyEnv already removes; TMPDIR is TEMP/TMP on POSIX; PERLLIB/PERL5DB are
    // Perl's fallback lib path and debugger code; PYTHONUSERBASE/PHP_INI_SCAN_DIR move
    // interpreter code/config lookup; DBUS_SYSTEM_BUS_ADDRESS is the system-bus twin of
    // the session address; JRE_HOME/HOMESHARE/COMMONPROGRAMFILES*/PROGRAMW6432 are the
    // remaining toolchain/Windows directory redirects.
    "SOCKS_PROXY",
    "SOCKS5_PROXY",
    "TMPDIR",
    "DBUS_SYSTEM_BUS_ADDRESS",
    "PERLLIB",
    "PERL5DB",
    "PYTHONUSERBASE",
    "PHP_INI_SCAN_DIR",
    "OPENSSL_CONF_INCLUDE",
    "SSH_ASKPASS_REQUIRE",
    "JRE_HOME",
    "HOMESHARE",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMW6432",
    "PROGRAMW6432",
    // Build-flag bypass spellings: cargo's encoded/env-config rustflags and rustc
    // wrappers route around RUSTFLAGS/RUSTC_WRAPPER, CGO_* flags inject into every
    // cgo compile like CFLAGS/LDFLAGS.
    "CARGO_ENCODED_RUSTFLAGS",
    "CARGO_BUILD_RUSTFLAGS",
    "CARGO_BUILD_RUSTC",
    "CARGO_BUILD_RUSTC_WRAPPER",
    "RUSTC_WORKSPACE_WRAPPER",
    "RUSTDOCFLAGS",
    "CGO_CFLAGS",
    "CGO_CPPFLAGS",
    "CGO_CXXFLAGS",
    "CGO_FFLAGS",
    "CGO_LDFLAGS",
    // Supply-chain/TLS tails: pip trusted-host/cert/find-links and uv's current
    // index spellings (UV_INDEX_URL above is the deprecated name), Vault TLS-off,
    // AWS CA bundle, Electron download mirror/dist override.
    "PIP_TRUSTED_HOST",
    "PIP_CERT",
    "PIP_FIND_LINKS",
    "UV_DEFAULT_INDEX",
    "UV_INDEX",
    "UV_FIND_LINKS",
    "VAULT_SKIP_VERIFY",
    "AWS_CA_BUNDLE",
    "ELECTRON_MIRROR",
    "ELECTRON_OVERRIDE_DIST_PATH",
    // Config/session/plugin redirects: compose file + docker context pick what runs
    // where, MISE_TRUSTED_CONFIG_PATHS trusts every mise.toml under it, NIX_CONFIG
    // injects substituters/signature policy, TF_CLI_CONFIG_FILE carries credentials
    // and provider mirrors, hg/svn editor/pager/ssh hooks, NVIM_APPNAME/VIMRUNTIME/
    // SCREENRC move editor/screen config, TERMINAL/SYSTEMD_* name helper programs,
    // KRB5_*/LDAP* redirect credential caches and TLS policy, bundler/gem/helm/
    // packer plugin+config homes load code.
    "COMPOSE_FILE",
    "DOCKER_CONTEXT",
    "MISE_TRUSTED_CONFIG_PATHS",
    "NIX_CONFIG",
    "NIX_CONF_DIR",
    "NIX_USER_CONF_FILES",
    "TF_CLI_CONFIG_FILE",
    "HGRCPATH",
    "HGEDITOR",
    "HGPAGER",
    "SVN_EDITOR",
    "SVN_SSH",
    "NVIM_APPNAME",
    "VIMRUNTIME",
    "SCREENRC",
    "TERMINAL",
    "SYSTEMD_PAGER",
    "SYSTEMD_EDITOR",
    "KRB5_CONFIG",
    "KRB5CCNAME",
    "KRB5_KTNAME",
    "LDAPCONF",
    "LDAPRC",
    "LDAPTLS_CACERT",
    "LDAPTLS_REQCERT",
    "BUNDLE_USER_CONFIG",
    "BUNDLE_USER_PLUGIN",
    "GEMRC",
    "HELM_PLUGINS",
    "PACKER_PLUGIN_PATH",
    // Runtime/module/loader paths and flag injection: R/Julia/Tcl/Guile/Emacs/zsh
    // load paths, Erlang VM flags, Deno prompt-off/V8 flags, Node REPL module,
    // glibc tunables, EGL/OpenCL/VA-API/GBM driver libraries, QtWebEngine Chromium
    // flags + remote debugging, WebKit sandbox-off/inspector, Ghostscript options
    // (-dNOSAFER), man/tar option injection, PowerShell process execution policy.
    "R_LIBS",
    "R_LIBS_USER",
    "R_LIBS_SITE",
    "JULIA_LOAD_PATH",
    "JULIA_DEPOT_PATH",
    "JULIA_PROJECT",
    "TCLLIBPATH",
    "GUILE_LOAD_PATH",
    "EMACSLOADPATH",
    "MODULE_PATH",
    "ERL_AFLAGS",
    "ERL_FLAGS",
    "ELIXIR_ERL_OPTIONS",
    "DENO_NO_PROMPT",
    "DENO_V8_FLAGS",
    "NODE_REPL_EXTERNAL_MODULE",
    "GLIBC_TUNABLES",
    "__EGL_VENDOR_LIBRARY_FILENAMES",
    "__EGL_VENDOR_LIBRARY_DIRS",
    "OCL_ICD_VENDORS",
    "LIBVA_DRIVERS_PATH",
    "GBM_BACKENDS_PATH",
    "QTWEBENGINE_CHROMIUM_FLAGS",
    "QTWEBENGINE_REMOTE_DEBUGGING",
    "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS",
    "WEBKIT_INSPECTOR_SERVER",
    "GS_OPTIONS",
    "MANOPT",
    "TAR_OPTIONS",
    "PSEXECUTIONPOLICYPREFERENCE",
    // History-file redirects, the HISTFILE class for other REPLs/tools.
    "MYSQL_HISTFILE",
    "PSQL_HISTORY",
    "SQLITE_HISTORY",
    "NODE_REPL_HISTORY",
    "REDISCLI_HISTFILE",
    "LESSHISTFILE",
    // Linker/compiler/pkg-config search paths (LIBRARY_PATH is
    // the link-time LD_LIBRARY_PATH, CPATH the include-path
    // twin, PKG_CONFIG_PATH picks .pc files whose flags name
    // libraries/commands) and environment-identity redirects:
    // CONDA_PREFIX/VIRTUAL_ENV move which interpreter+packages
    // resolve, MISE_DATA_DIR where mise installs/finds tools.
    // CARGO_TARGET_<triple>_RUNNER is a pattern in
    // isDeniedSettingsEnvKey (the runner cargo executes).
    "LIBRARY_PATH",
    "CPATH",
    "PKG_CONFIG_PATH",
    "CONDA_PREFIX",
    "MISE_DATA_DIR",
    "VIRTUAL_ENV",
    // Tails of the classes above: ANT_OPTS carries JVM agents
    // into every Ant launch (MAVEN_OPTS class), TCL_LIBRARY is
    // Tcl's library search path (TCLLIBPATH class), R_HOME picks
    // the R installation whose profile/libraries load (JAVA_HOME
    // class), CMAKE_GENERATOR picks the build backend every
    // cmake run drives. USER/LOGNAME are the identity scripts
    // trust for paths and ownership checks; spoofing them from
    // settings redirects that trust. All belong in the shell rc
    // when set deliberately.
    "ANT_OPTS",
    "TCL_LIBRARY",
    "R_HOME",
    "CMAKE_GENERATOR",
    "USER",
    "LOGNAME",
]);

export function isDeniedSettingsEnvKey(key: string): boolean {
    // Case-insensitive: Windows env names are, and a lowercase
    // "path" is never a legitimate distinct variable to set here.
    const upper = key.toUpperCase();
    return (
        ENV_DENYLIST.has(upper) ||
        upper.startsWith("LD_") ||
        upper.startsWith("DYLD_") ||
        upper.startsWith("_DYLD_") ||
        // GIT_CONFIG_* is git's internal config channel:
        // GIT_CONFIG_PARAMETERS carries -c pairs (incl.
        // core.sshCommand) between git processes, KEY/VALUE/COUNT
        // are the same injection spelled out, GLOBAL/SYSTEM/
        // NOSYSTEM pick which config files apply. Prefix, not
        // individual keys, so a future internal spelling is
        // denied by default.
        upper.startsWith("GIT_CONFIG_") ||
        // GIT_TRACE*/GIT_TRACE2_* write trace output (packet
        // traces carry credentials) to a chosen file/fd in every
        // git child.
        upper.startsWith("GIT_TRACE") ||
        // CORECLR_* configures the .NET runtime (profiler, startup hooks) for every .NET child;
        // COR_*/COMPLUS_* are the .NET Framework spellings of the same hooks.
        upper.startsWith("CORECLR_") ||
        upper.startsWith("COR_") ||
        upper.startsWith("COMPLUS_") ||
        // BUN_CONFIG_* (Bun registry/install), npm_config_* (any npm config for npm/npx children,
        // compared upper-cased so npm's lowercase spelling is covered), COREPACK_* (shim downloads,
        // COREPACK_ENABLE_DOWNLOAD_PROMPT bypass).
        upper.startsWith("BUN_CONFIG_") ||
        upper.startsWith("NPM_CONFIG_") ||
        upper.startsWith("COREPACK_") ||
        // LUA_INIT_5_4 etc.: versioned spellings of LUA_INIT,
        // executed at every Lua startup; LUA_PATH_5_4/LUA_CPATH_5_4
        // are the versioned module-path spellings Lua checks first.
        upper.startsWith("LUA_INIT_") ||
        upper.startsWith("LUA_PATH_") ||
        upper.startsWith("LUA_CPATH_") ||
        // AWS_ENDPOINT_URL_S3 etc.: per-service spellings of the
        // endpoint redirection denied above.
        upper.startsWith("AWS_ENDPOINT_URL_") ||
        // ANSIBLE_* configures every ansible run (config, inventory,
        // vault password file, callback/lookup plugin paths).
        upper.startsWith("ANSIBLE_") ||
        // CARGO_TARGET_<triple>_RUNNER names the program cargo
        // executes for every test/run of that target.
        /^CARGO_TARGET_.+_RUNNER$/.test(upper)
    );
}

// onDroppedKey reports each dropped denylisted key; injectable for tests/loggers, the
// sanitized logger by default (lib code without a BootContext logger).
export type EnvKeyDroppedWarning = (key: string) => void;

function warnDroppedEnvKey(key: string): void {
    safeLog.warn(`settings.env key is not allowed (loader/interpreter injection), dropping it: ${key}`);
}

function validateEnvObject(
    env: Record<string, unknown>,
    onDroppedKey: EnvKeyDroppedWarning,
    platform: string
): Record<string, string> {
    if (Object.keys(env).length > 128) throw new Error("settings.env has too many entries");
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (!ENV_KEY_PATTERN.test(key)) {
            // The raw key is renderer-controlled: it must not
            // forge lines in the log this error lands in.
            // eslint-disable-next-line no-control-regex -- matching controls is the point
            const shown = key.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?").slice(0, 64);
            throw new Error(`settings.env key is not a valid environment variable name: ${shown}`);
        }
        if (isDeniedSettingsEnvKey(key)) {
            // Drop just this key, whatever its value: the rest of
            // an existing settings.env survives (header note).
            onDroppedKey(key);
            continue;
        }
        if (typeof value !== "string" || value.length > 8192) {
            throw new Error(`settings.env.${key} must be a string of at most 8192 characters`);
        }
        // Newlines/controls in a value break line-oriented consumers (env dumps, confirm dialogs) and
        // can smuggle a second assignment or fake dialog line; no legitimate value needs them.
        // eslint-disable-next-line no-control-regex -- matching controls is the point
        if (/[\u0000-\u001f\u007f]/.test(value)) {
            throw new Error(`settings.env.${key} must not contain newline or control characters`);
        }
        // Windows env names are case-insensitive: "Foo" and "FOO"
        // are one variable there, so fold to upper and let the
        // later entry win instead of keeping both spellings for
        // the spawn environment to pick between arbitrarily.
        out[platform === "win32" ? key.toUpperCase() : key] = value;
    }
    return out;
}

export function normalizeEnv(
    env: unknown,
    onDroppedKey: EnvKeyDroppedWarning = warnDroppedEnvKey,
    platform: string = typeof process === "undefined" ? "" : process.platform
): Record<string, string> {
    if (env === undefined || env === null) return {};
    if (typeof env === "string") {
        const trimmed = env.trim();
        if (trimmed === "") return {};
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            throw new Error('settings.env string must be empty or a JSON object like {"FOO":"bar"}');
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("settings.env must be an object of string→string");
        }
        return validateEnvObject(parsed as Record<string, unknown>, onDroppedKey, platform);
    }
    if (typeof env === "object" && !Array.isArray(env)) {
        return validateEnvObject(env as Record<string, unknown>, onDroppedKey, platform);
    }
    throw new Error("settings.env must be a string or an object of string→string");
}

// Shell kind for arg splitting, by basename like shellQuote:
// platform alone mis-splits Git-Bash on Windows (backslash is an
// escape there, not a path separator) and cmd (single quotes are
// ordinary characters, not grouping). Fish splits args the POSIX
// way (POSIX_SHELLS_WITH_FISH) even though its quoting differs.
// Unknown/absent shell keeps the platform default below.
function shellArgKind(shell: string | undefined, platform: string): "posix" | "powershell" | "cmd" {
    const base = shellBasename(shell);
    if (base === "cmd") return "cmd";
    if (POWERSHELL_SHELLS.has(base)) return "powershell";
    if (POSIX_SHELLS_WITH_FISH.has(base)) return "posix";
    return platform === "win32" ? "powershell" : "posix";
}

// Split shellArgs into argv honouring quotes/backslash escapes; not a full shell parser, only
// flag lists like --login -c "echo hi". POSIX shells: backslash escapes outside single quotes.
// PowerShell/cmd: backslash is a path separator ("-c C:\tools\run.bat" keeps backslashes);
// cmd additionally has no single-quote grouping, so ' stays literal there.
function splitShellArgs(text: string, platform: string, shell?: string): string[] {
    const kind = shellArgKind(shell, platform);
    const args: string[] = [];
    let current = "";
    let quote: string | null = null;
    let escaped = false;
    let hasCurrent = false;
    for (const ch of text) {
        if (escaped) {
            current += ch;
            escaped = false;
            hasCurrent = true;
        } else if (ch === "\\" && quote !== "'" && kind === "posix") {
            escaped = true;
            hasCurrent = true;
        } else if (quote !== null) {
            if (ch === quote) quote = null;
            else current += ch;
            hasCurrent = true;
        } else if (ch === '"' || (ch === "'" && kind !== "cmd")) {
            quote = ch;
            hasCurrent = true;
        } else if (/\s/.test(ch)) {
            if (hasCurrent) {
                args.push(current);
                current = "";
                hasCurrent = false;
            }
        } else {
            current += ch;
            hasCurrent = true;
        }
    }
    if (escaped) current += "\\";
    if (quote !== null) throw new Error("settings.shellArgs has an unterminated quote");
    if (hasCurrent) args.push(current);
    return args;
}

export function normalizeShellArgs(
    shellArgs: unknown,
    platform: string = typeof process === "undefined" ? "" : process.platform,
    shell?: string
): string[] {
    if (shellArgs === undefined || shellArgs === null) return [];
    let args: unknown[];
    if (typeof shellArgs === "string") {
        if (shellArgs.length > 4096) throw new Error("settings.shellArgs is too long");
        args = splitShellArgs(shellArgs, platform, shell);
    } else if (Array.isArray(shellArgs)) {
        args = shellArgs;
    } else {
        throw new Error("settings.shellArgs must be a string or an array of strings");
    }
    if (args.length > 64) throw new Error("settings.shellArgs has too many arguments");
    for (const arg of args) {
        if (typeof arg !== "string" || arg.length > 4096 || arg.includes("\0")) {
            throw new Error("settings.shellArgs entries must be strings of at most 4096 characters");
        }
    }
    return [...(args as string[])];
}
