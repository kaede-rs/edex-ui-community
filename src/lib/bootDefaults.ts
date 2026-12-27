import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { shellBasename } from "./shellQuote.js";

export interface DefaultSettings {
    shell: string;
    shellArgs: string;
    cwd: string;
    keyboard: string;
    theme: string;
    termFontSize: number;
    audio: boolean;
    audioVolume: number;
    disableFeedbackAudio: boolean;
    clockHours: number;
    pingAddr: string;
    port: number;
    nointro: boolean;
    nocursor: boolean;
    forceFullscreen: boolean;
    allowWindowed: boolean;
    excludeThreadsFromToplist: boolean;
    hideDotfiles: boolean;
    fsListView: boolean;
    experimentalGlobeFeatures: boolean;
    experimentalFeatures: boolean;
    externalIpLookup: boolean;
    geoIpLookup: boolean;
    updateCheck: boolean;
    maxmindAccountId: string;
    maxmindLicenseKey: string;
}

// Account shells that refuse interactive sessions (service/locked-down): $SHELL naming one is a
// real executable but exits immediately as terminal shell, so fall back to stock. Basename match.
const NON_INTERACTIVE_SHELLS = new Set(["nologin", "false", "true", "git-shell"]);

// Default shell when settings.shell is unset/unresolvable: $SHELL if it names an existing
// executable, else stock (macOS zsh — bash is frozen 3.2, not login default since Catalina;
// Linux bash; Windows PowerShell, $SHELL ignored). A configured settings.shell always wins.
// Executable check accepts absolute paths only, so relative $SHELL cannot resolve against cwd.
export function defaultShell(
    platform: string = process.platform,
    envShell: string | null | undefined = process.env.SHELL,
    isExecutable: (candidate: string) => boolean = isExecutableFile
): string {
    if (platform === "win32") return "powershell.exe";
    if (envShell && !NON_INTERACTIVE_SHELLS.has(path.posix.basename(envShell)) && isExecutable(envShell)) {
        return envShell;
    }
    return platform === "darwin" ? "/bin/zsh" : "bash";
}

function isExecutableFile(candidate: string): boolean {
    if (!path.isAbsolute(candidate)) return false;
    try {
        const stat = fs.statSync(candidate);
        return stat.isFile() && (stat.mode & 0o111) !== 0;
    } catch {
        return false;
    }
}

export function defaultSettings(
    homeDir: string = os.homedir(),
    platform: string = process.platform,
    envShell: string | null | undefined = process.env.SHELL,
    isExecutable?: (candidate: string) => boolean
): DefaultSettings {
    return {
        shell: defaultShell(platform, envShell, isExecutable),
        shellArgs: "",
        // Start in the home directory, not the config dir
        // (upstream default). Existing installs are migrated on load;
        // see lib/migrateCwd.ts.
        cwd: homeDir,
        keyboard: "en-US",
        theme: "tron",
        termFontSize: 15,
        audio: true,
        audioVolume: 1.0,
        disableFeedbackAudio: false,
        clockHours: 24,
        pingAddr: "1.1.1.1",
        port: 3000,
        nointro: false,
        nocursor: false,
        forceFullscreen: true,
        allowWindowed: false,
        excludeThreadsFromToplist: true,
        hideDotfiles: false,
        fsListView: false,
        experimentalGlobeFeatures: false,
        experimentalFeatures: false,
        externalIpLookup: true,
        // GeoIP is opt-in: the database is downloaded
        // from MaxMind with the user's own account ID + license
        // key; the fork does not redistribute it.
        geoIpLookup: false,
        // Update check opt-out: on unless the user disables it.
        updateCheck: true,
        maxmindAccountId: "",
        maxmindLicenseKey: "",
    };
}

// shellArgs belong to the configured shell: when it does not
// resolve and boot falls back to a different shell, its args go
// with it — bash's --login (or fish's -C) handed to powershell.exe
// exits immediately and the terminal never opens. Same basename
// (configured /opt/bash missing, stock bash found) keeps them.
export function shellArgsAfterFallback(
    configuredShell: string,
    fallbackShell: string,
    shellArgs: readonly string[]
): string[] {
    return shellBasename(configuredShell) === shellBasename(fallbackShell) ? [...shellArgs] : [];
}
