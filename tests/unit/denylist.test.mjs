import { test } from "node:test";
import assert from "node:assert/strict";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { settingsChangeConfirmation } from "../../src/lib/confirmPolicy.ts";
import { openPathVerdict } from "../../src/lib/openPathPolicy.ts";

// Round-5 denylist tails: bypass spellings and same-class neighbours
// of entries the lists already carry (SOCKS_* beside the other proxy
// vars stripProxyEnv removes, TMPDIR beside TEMP/TMP, PERLLIB beside
// PERL5LIB, CARGO_ENCODED_RUSTFLAGS beside RUSTFLAGS, ...).
test("env denylist tails: bypass spellings dropped, harmless neighbours kept", () => {
    const denied = [
        "SOCKS_PROXY",
        "SOCKS5_PROXY",
        "socks_proxy",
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
        "PSExecutionPolicyPreference",
        "MYSQL_HISTFILE",
        "PSQL_HISTORY",
        "SQLITE_HISTORY",
        "NODE_REPL_HISTORY",
        "REDISCLI_HISTFILE",
        "LESSHISTFILE",
        "LUA_PATH_5_4",
        "LUA_CPATH_5_4",
    ];
    for (const key of denied) {
        const dropped = [];
        assert.deepEqual(
            normalizeEnv({ [key]: "x", FOO: "bar" }, (k) => dropped.push(k)),
            { FOO: "bar" },
            key
        );
        assert.deepEqual(dropped, [key], key);
    }
    // Neighbours that must stay settable: no prefix overreach.
    const kept = normalizeEnv({
        TZ: "Asia/Tokyo",
        FORCE_COLOR: "1",
        NO_PROXY: "localhost",
        UV_CACHE_DIR: "/tmp/uv-cache",
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
        CARGO_TERM_COLOR: "always",
        MISE_ENV: "dev",
        NIXPKGS_ALLOW_UNFREE: "1",
        HOMEBREW_NO_AUTO_UPDATE: "1",
        FOO: "bar",
    });
    assert.equal(Object.keys(kept).length, 10);
});

test("sensitive path tails: profile/credential locations denied, project neighbours kept", () => {
    const caps = new FsCapabilities();
    for (const target of [
        "/home/x/tor-browser/Browser/profile/cookies.sqlite",
        "/home/x/.local/share/torbrowser/tbb/profile/cookies.sqlite",
        "/home/x/.mullvad-browser/profile/cookies.sqlite",
        "/home/x/.purple/accounts.xml",
        "/home/x/.weechat/sec.conf",
        "/home/x/.irssi/config",
        "/home/x/.vnc/passwd",
        "/home/x/.anydesk/system.conf",
        "/home/x/.parsec/config.txt",
        "/home/x/.mitmproxy/mitmproxy-ca.pem",
        "/home/x/.ollama/id_ed25519",
        "/home/x/.codeium/config.json",
        "/home/x/.amazonq/mcp.json",
        "/home/x/.oci/config",
        "/home/x/.supabase/access-token",
        "/home/x/.terraform.d/credentials.tfrc.json",
        "/home/x/.vagrant.d/insecure_private_key",
        "/home/x/.chef/client.pem",
        "/home/x/.subversion/auth/svn.simple/abc",
        "/home/x/.foundry/keystores/main",
        "/home/x/.bitmonero/wallet.keys",
        "/Users/x/Library/Application Support/zen/profile/cookies.sqlite",
        "C:/Users/x/AppData/Roaming/zen/profile/cookies.sqlite",
        "/Users/x/Library/Application Support/LibreWolf/profile/cookies.sqlite",
        "C:/Users/x/AppData/Roaming/Floorp/profile/cookies.sqlite",
        "/Users/x/Library/Application Support/Waterfox/profile/cookies.sqlite",
        "/Users/x/Library/Application Support/Thunderbird/profile/logins.json",
        "C:/Users/x/AppData/Roaming/Betterbird/profile/logins.json",
        "C:/Users/x/AppData/Roaming/Opera Software/Opera Stable/Cookies",
        "/Users/x/Library/Application Support/com.operasoftware.Opera/Cookies",
        "/Users/x/Library/Application Support/Google/Chrome Canary/Default/Cookies",
        "/Users/x/Library/Application Support/Google/Chrome Dev/Default/Cookies",
        "C:/Users/x/AppData/Local/Microsoft/Edge Dev/User Data/Default/Cookies",
        "C:/Users/x/AppData/Local/Microsoft/Edge Canary/User Data/Default/Cookies",
        "/home/x/.config/google-chrome-unstable/Default/Cookies",
        "/home/x/.config/microsoft-edge-dev/Default/Cookies",
        "/home/x/.config/thorium/Default/Cookies",
        "/Users/x/Library/Application Support/FileZilla/recentservers.xml",
        "/Users/x/Library/Application Support/KeePassXC/keepassxc.ini",
        "C:/Users/x/AppData/Roaming/KeePass/KeePass.config.xml",
        "/home/x/.config/Proton Pass/config.json",
        "/Users/x/Library/Application Support/Proton Pass/config.json",
        "C:/Users/x/AppData/Roaming/Microsoft/Teams/settings.json",
        "/home/x/.config/zoom/zoomus.conf",
        "/home/x/.config/JetBrains/IntelliJIdea/options/other.xml",
        "/home/x/.config/Postman/Postman/config.json",
        "/home/x/.config/Insomnia/insomnia.db",
        "/home/x/.config/VSCodium/User/globalStorage/state.vscdb",
        "/home/x/.config/Code - OSS/User/globalStorage/state.vscdb",
        "/home/x/.config/Trae/User/globalStorage/state.vscdb",
        "/home/x/.config/Positron/User/globalStorage/state.vscdb",
        "/home/x/.config/azuredatastudio/User/globalStorage/state.vscdb",
        "/home/x/.config/Antigravity/User/globalStorage/state.vscdb",
        "/home/x/.config/doctl/config.yaml",
        "/home/x/.config/hcloud/cli.toml",
        "/home/x/.config/openstack/clouds.yaml",
        "/home/x/.config/netlify/config.json",
        "/home/x/.config/configstore/firebase-tools.json",
        "/home/x/.config/.wrangler/config/default.toml",
        "/home/x/.fly/config.yml",
        "/home/x/.railway/config.json",
        "/home/x/.config/syncthing/config.xml",
        "/home/x/.config/rustdesk/RustDesk.toml",
        "/home/x/.config/solana/validator-keypair.json",
        "/home/x/.config/age/keys.txt",
        "/home/x/.config/sops/age/keys.txt",
        "/home/x/.config/gopass/config.yml",
        "/home/x/.local/share/kwalletd/kdewallet.kwl",
        "/home/x/.cargo/credentials",
        "/home/x/.m2/settings.xml",
        "/home/x/.nuget/NuGet/NuGet.Config",
        "/home/x/.bundle/config",
        "/Users/x/Library/Mail/V10/MailData/Envelope Index",
        "/Users/x/Library/Messages/chat.db",
        "/home/x/.var/app/org.mozilla.Thunderbird/.thunderbird/profile/logins.json",
        "/home/x/.var/app/io.gitlab.librewolf-community/.librewolf/profile/cookies.sqlite",
        "/home/x/.var/app/com.slack.Slack/config/Slack/storage/root-state.json",
        "/home/x/.var/app/im.riot.Riot/config/Element/storage/root-state.json",
        "/home/x/.var/app/com.obsproject.Studio/config/obs-studio/service.json",
        "/home/x/.var/app/com.visualstudio.code/config/Code/User/globalStorage/state.vscdb",
        "/home/x/.var/app/com.onepassword.OnePassword/config/1Password/settings.json",
        "/home/x/snap/thunderbird/common/.thunderbird/profile/logins.json",
        "/home/x/snap/slack/current/.config/Slack/storage/root-state.json",
        "/home/x/snap/discord/current/.config/discord/Local Storage/leveldb/x.log",
        "/home/x/snap/signal-desktop/current/.config/Signal/config.json",
        "/home/x/snap/telegram-desktop/current/.local/share/TelegramDesktop/tdata/key_datas",
        "/home/x/snap/code/current/.config/Code/User/globalStorage/state.vscdb",
        "/home/x/snap/obs-studio/current/.config/obs-studio/service.json",
        "/home/x/snap/keepassxc/current/.config/keepassxc/keepassxc.ini",
        "/home/x/.dockercfg",
        "/home/x/.boto",
        "/home/x/.s3cfg",
        "/home/x/project/.htpasswd",
        "/home/x/.pgpass",
        "/home/x/.my.cnf",
        "/home/x/.terraformrc",
        "/home/x/.erlang.cookie",
        "/home/x/.config/dart/pub-credentials.json",
        "/home/x/.python_history",
        "/home/x/.node_repl_history",
        "/home/x/.psql_history",
        "/home/x/.mysql_history",
        "/home/x/.sqlite_history",
        "/home/x/.rediscli_history",
        "/home/x/.irb_history",
        "/home/x/.lesshst",
        "/home/x/.sh_history",
        "/home/x/.ksh_history",
        "C:/Users/x/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/ConsoleHost_history.txt",
        "/home/x/project/prod.tfvars.json",
        "/home/x/project/plan.tfplan",
        "/home/x/krb5.keytab",
        "/home/x/kdewallet.kwallet",
        "/home/x/vault.agilekeychain/data/default/encryptionKeys.js",
        "/home/x/vault.opvault/default/profile.js",
        "/home/x/remote.rdp",
        "/home/x/launch.ica",
        "/home/x/profile.mobileconfig",
    ]) {
        assert.equal(caps.isSensitive(target), true, target);
    }
    for (const target of [
        "/home/x/project/.cursor/rules/style.md",
        "/home/x/project/.continue/rules/style.md",
        "/home/x/.config/zed/settings.json",
        "/home/x/project/cert.crt",
        "/home/x/project/release.asc",
        "/home/x/project/notes.txt",
        "/home/x/project/src/index.ts",
    ]) {
        assert.equal(caps.isSensitive(target), false, target);
    }
});

test("write-confirm tails: eval/build/script types prompt, plain documents do not", () => {
    const caps = new FsCapabilities();
    for (const target of [
        "/home/x/project/modules/foo.nix",
        "/home/x/project/rules.mk",
        "/home/x/project/cmake/FindFoo.cmake",
        "/home/x/project/tools/lib.bzl",
        "/home/x/project/MODULE.bazel",
        "/home/x/project/app.vcxproj",
        "/home/x/project/app.xcodeproj/project.pbxproj",
        "/home/x/project/app.sublime-project",
        "/home/x/project/app.sublime-workspace",
        "/home/x/project/packer.pkr.hcl",
        "/home/x/project/config.jsonnet",
        "/home/x/project/lib.libsonnet",
        "/home/x/project/devcontainer.json",
        "/home/x/project/script.nu",
        "/home/x/project/init.el",
        "/home/x/project/plugin.dylib",
        "/home/x/project/libfoo.so",
        "/home/x/project/module.ko",
    ]) {
        assert.equal(caps.requiresWriteConfirmation(target), true, target);
    }
    for (const target of ["/home/x/project/README.md", "/home/x/project/notes.txt", "/home/x/project/data.csv"]) {
        assert.equal(caps.requiresWriteConfirmation(target), false, target);
    }
});

test("openPath tails: installer/script/launcher types refuse, documents still allow", () => {
    for (const name of [
        "macro.ahk",
        "macro.au3",
        "script.fish",
        "script.ksh",
        "script.csh",
        "script.tcsh",
        "app.pyz",
        "app.pyzw",
        "app.flatpak",
        "app.snap",
        "ext.crx",
        "ext.xpi",
        "ext.vsix",
        "disk.img",
        "launch.ica",
        "settings.settingcontent-ms",
        "scrap.shs",
        "shortcut.xnk",
        "transform.mst",
        "target.alias",
        "widget.wdgt",
        "installer.air",
        "movie.swf",
    ]) {
        assert.equal(openPathVerdict({ name, isDirectory: false }).action, "deny", name);
    }
    assert.equal(openPathVerdict({ name: "report.docx", isDirectory: false }).action, "allow");
    assert.equal(openPathVerdict({ name: "script.py", isDirectory: false }).action, "confirm");
    assert.equal(openPathVerdict({ name: "script.nu", isDirectory: false }).action, "confirm");
    assert.equal(openPathVerdict({ name: "libfoo.so", isDirectory: false }).action, "confirm");
});

test("env confirmation tails: newer token shapes masked, ordinary values shown", () => {
    const confirmation = settingsChangeConfirmation(
        { env: {} },
        {
            env: {
                NEW: "hello",
                A: "xai-abcdefgh1234",
                B: "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ",
                C: "123456789:AAEfakefakefakefakefakefakefakefake12",
                D: "GOCSPX-abcdefgh1234",
                E: "gsk_abcdefgh1234",
                F: "sbp_abcdefgh1234",
            },
        }
    );
    assert.match(confirmation.detail, /NEW=hello/);
    for (const leaked of ["xai-abcdefgh", "AGE-SECRET-KEY", "AAEfake", "GOCSPX-", "gsk_abcdefgh", "sbp_abcdefgh"]) {
        assert.doesNotMatch(confirmation.detail, new RegExp(leaked), leaked);
    }
});
