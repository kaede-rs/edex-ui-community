// Start-directory migration: upstream default cwd is the config dir; the fork defaults to home.
// Existing installs already carry the old default, so migrate exactly that value to home once;
// any other value was deliberately set and is never touched.
import * as path from "node:path";

export interface CwdSettings {
    cwd?: unknown;
}

// Returns true when settings.cwd was rewritten.
export function migrateSettingsCwd(
    settings: CwdSettings | null | undefined,
    userDataDir: string,
    homeDir: string
): boolean {
    const cwd = settings?.cwd;
    if (!settings || typeof cwd !== "string") return false;
    if (path.resolve(cwd) !== path.resolve(userDataDir)) return false;
    if (path.resolve(homeDir) === path.resolve(userDataDir)) return false;
    settings.cwd = homeDir;
    return true;
}
