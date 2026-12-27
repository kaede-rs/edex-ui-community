// Electrobun launcher injects CEF loader vars (LD_PRELOAD=./libcef.so:..., relative to bin dir)
// + ELECTROBUN_*/COTTONTAIL_* bookkeeping. Inherited into the shell they break (ld.so errors
// once cwd leaves bin dir) and pollute: strip at spawn. Absolute
// user-set loader entries are kept; settings.env cannot set
// LD_*/DYLD_* (denylist), so nothing is lost.
const LOADER_LIST_KEYS = new Set([
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_LIBRARY_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
]);
const CEF_BASENAMES = new Set(["libcef.so", "libvk_swiftshader.so", "libEGL.so", "libGLESv2.so"]);

export function sanitizeTerminalEnv(env: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (key.startsWith("ELECTROBUN_") || key.startsWith("COTTONTAIL_")) continue;
        // Internal relaunch-handoff flag (main/boot.ts consumes
        // it, but the login-shell env read in lib/shellEnv may
        // re-read it from the parent env).
        if (key === "EDEX_RELAUNCH_WAIT") continue;
        if (LOADER_LIST_KEYS.has(key)) {
            const kept = value
                .split(":")
                .filter((entry) => entry.startsWith("/") && !CEF_BASENAMES.has(entry.split("/").pop() ?? ""));
            if (kept.length === 0) continue;
            out[key] = kept.join(":");
            continue;
        }
        out[key] = value;
    }
    return out;
}

// Proxy vars removed from main env at boot (upstream #222: a proxy breaks loopback websockets).
// Case-insensitive over present keys: tools disagree on case, Windows names are insensitive,
// mixed-case Http_Proxy must not survive. ftp/socks included; no_proxy inert alone, left.
const PROXY_ENV_KEYS = new Set(["http_proxy", "https_proxy", "all_proxy", "ftp_proxy", "socks_proxy", "socks5_proxy"]);

export function stripProxyEnv(env: Record<string, string | undefined>): void {
    for (const key of Object.keys(env)) {
        if (PROXY_ENV_KEYS.has(key.toLowerCase())) delete env[key];
    }
}

// Layer env records (login-shell env, app defaults, settings.env)
// into the spawn env. Windows names are case-insensitive, so a
// settings PATH beside a login-shell Path would leave both keys
// in the spawn env and which one the shell reads is undefined:
// on win32 each layer folds over any differently-cased twin,
// later layers winning. POSIX keys stay case-sensitive.
export function mergeTerminalEnv(
    ...layersAndPlatform: [...Array<Record<string, string>>, string]
): Record<string, string> {
    const platform = layersAndPlatform[layersAndPlatform.length - 1] as string;
    const layers = layersAndPlatform.slice(0, -1) as Array<Record<string, string>>;
    const out: Record<string, string> = {};
    for (const layer of layers) {
        for (const [key, value] of Object.entries(layer)) {
            if (platform === "win32") {
                for (const existing of Object.keys(out)) {
                    if (existing !== key && existing.toLowerCase() === key.toLowerCase()) delete out[existing];
                }
            }
            out[key] = value;
        }
    }
    return out;
}
