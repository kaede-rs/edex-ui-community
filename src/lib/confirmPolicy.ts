// Which bridge writes prompt in main: renderer script is shell-equivalent, so
// persistence (shell/env/cwd/pingAddr/keyboard/theme, GeoIP credentials, shell shortcuts) confirms
// showing the actual diff (env values shown, secret-looking ones masked; GeoIP
// credential values never shown); ordinary saves never prompt, and an unreadable
// baseline is not "no change".
import { sanitizeConfirmText } from "./confirmText.js";
import { normalizeEnv, normalizeShellArgs } from "./settingsNormalize.js";
import { DEFAULT_SHORTCUTS, darwinCmdTrigger } from "./shortcutsPolicy.js";

// Settings arrive from the renderer/disk boundary: fields stay
// unknown and are compared/displayed defensively below.
interface ConfirmSettings {
    shell?: unknown;
    cwd?: unknown;
    pingAddr?: unknown;
    keyboard?: unknown;
    theme?: unknown;
    geoIpLookup?: unknown;
    externalIpLookup?: unknown;
    connectivityPing?: unknown;
    updateCheck?: unknown;
    port?: unknown;
    maxmindAccountId?: unknown;
    maxmindLicenseKey?: unknown;
    shellArgs?: unknown;
    env?: unknown;
    [key: string]: unknown;
}

interface ShortcutLike {
    type?: unknown;
    enabled?: unknown;
    trigger?: unknown;
    action?: unknown;
    linebreak?: unknown;
}

function stableJson(value: unknown): string | undefined {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
        .join(",")}}`;
}

function normalizedOrRaw(fn: (value: unknown) => unknown, value: unknown): unknown {
    try {
        return fn(value);
    } catch {
        return value;
    }
}

// The dialog shows the whole diff or nothing is approved: no
// truncation/line cap may hide part of what Allow covers, so a
// detail past this size fails closed (split the change) instead
// of being cut. 16Ki chars covers every single bounded value
// (env 8192, shellArg/cwd 4096) plus ordinary bulk diffs.
const MAX_DETAIL_CHARS = 16384;

function detailTooLarge(what: string, chars: number): Error {
    return new Error(
        `${what} is too large to show in full in the confirmation dialog (${chars} chars); ` +
            "split it into smaller changes"
    );
}

function assertDetailFits(what: string, detail: string): string {
    if (detail.length > MAX_DETAIL_CHARS) throw detailTooLarge(what, detail.length);
    return detail;
}

function displayValue(value: unknown): string {
    if (value === undefined || value === null || value === "") return "(unset)";
    const text = sanitizeConfirmText(String(value));
    if (text.length > MAX_DETAIL_CHARS) throw detailTooLarge("a value in this change", text.length);
    return text;
}

// Env values are shown so Allow is informed, but secret-looking values are masked: the dialog
// must not be a shoulder-surfing surface. Secret-looking = secret-shaped key, known token shape,
// URL with embedded credentials, or a long unbroken base64/hex run.
const SECRET_ENV_KEY = new RegExp(
    "KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|PRIVATE|COOKIE|SESSION|CERT|WEBHOOK|BEARER|DSN|" +
        "SIGNING|SIGNATURE|JWT|OTP|TOTP|MNEMONIC|SEED|WALLET|SALT|ENCRYPT|CONNECTION",
    "i"
);
// Whole-word key vocabulary: API/PWD as substrings would mask
// neighbours (CAPITAL, OLDPWD), as words they name a credential
// (MY_API, DB_PWD) whose short value must not show in plain text.
const SECRET_ENV_KEY_WORD = /(^|_)(API|PWD|PASSWD|PASSPHRASE|PIN)(_|$)/i;
// Token shapes mask at any length: the prefix alone is distinctive
// enough that even a short/truncated secret stays hidden.
const SECRET_ENV_VALUE = new RegExp(
    "^((?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_\\S+|" +
        "gl(?:pat|rt|dt|soat|agent)-\\S+|sk-[A-Za-z0-9_-]{6,}|(?:sk|rk|pk)_(?:live|test)_\\S+|" +
        "whsec_\\S+|xox[baprs]-\\S+|xapp-\\S+|AIza[0-9A-Za-z_-]{10,}|ya29\\.\\S+|" +
        "npm_[A-Za-z0-9]{8,}|pypi-\\S+|hf_[A-Za-z0-9]{8,}|dop_v1_\\S+|shpat_\\S+|" +
        // Newer provider shapes: xAI/Perplexity/Groq/Replicate/
        // Supabase/Linear/Notion/Figma/Sentry/Pinecone keys, Google
        // OAuth client secrets, age secret keys, Shopify shared
        // secrets, generic sk_/rk_ keys, Telegram bot tokens.
        "xai-\\S+|pplx-\\S+|gsk_\\S+|r8_[A-Za-z0-9]{8,}|sbp_\\S+|lin_api_\\S+|ntn_\\S+|" +
        "figd_\\S+|sntrys_\\S+|pcsk_\\S+|GOCSPX-\\S+|AGE-SECRET-KEY-\\S+|" +
        "shp(?:pa|ss|ca)_\\S+|(?:sk|rk)_[A-Za-z0-9]{8,}|\\d{8,}:[A-Za-z0-9_-]{30,}|" +
        "SG\\.[A-Za-z0-9_-]{8,}\\.|-----BEGIN|eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.|Bearer\\s+\\S+)" +
        "|^[A-Za-z][A-Za-z0-9+.-]*://[^/@\\s]+@|hooks\\.slack\\.com/|discord(?:app)?\\.com/api/webhooks/"
);

function displayEnvValue(key: string, value: unknown): string {
    const text = String(value ?? "");
    if (text === "") return "(empty)";
    if (
        SECRET_ENV_KEY.test(key) ||
        SECRET_ENV_KEY_WORD.test(key) ||
        SECRET_ENV_VALUE.test(text) ||
        /^[A-Za-z0-9+/=_-]{40,}$/.test(text)
    ) {
        return "(masked)";
    }
    return displayValue(text);
}

// Every line is shown; only the total-size budget above bounds
// the detail, and exceeding it refuses instead of hiding lines.
function detailLines(what: string, lines: string[]): string {
    return assertDetailFits(what, lines.join("\n"));
}

function envKeyDiff(currentEnv: Record<string, unknown>, nextEnv: Record<string, unknown>): string {
    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const key of Object.keys(nextEnv).sort()) {
        const shownKey = sanitizeConfirmText(key);
        if (!Object.hasOwn(currentEnv, key)) added.push(`${shownKey}=${displayEnvValue(key, nextEnv[key])}`);
        else if (currentEnv[key] !== nextEnv[key]) {
            changed.push(
                `${shownKey}: ${displayEnvValue(key, currentEnv[key])} -> ${displayEnvValue(key, nextEnv[key])}`
            );
        }
    }
    for (const key of Object.keys(currentEnv).sort()) {
        if (!Object.hasOwn(nextEnv, key))
            removed.push(`${sanitizeConfirmText(key)}=${displayEnvValue(key, currentEnv[key])}`);
    }
    const parts: string[] = [];
    for (const [label, entries] of [
        ["added", added],
        ["changed", changed],
        ["removed", removed],
    ] as const) {
        if (entries.length) parts.push(`${label}: ${entries.join(", ")}`);
    }
    return parts.join("; ");
}

// { reason, detail } when shell/shellArgs/env/cwd/pingAddr/keyboard/theme change vs
// disk, else null: cwd picks the next terminal dir (and FS seed root), pingAddr a
// network target, keyboard/theme pick which userData layout/theme file loads at
// next launch (a keyboard layout remaps what typing sends) — none flips silently.
// Unchanged values never prompt.
export function settingsChangeConfirmation(current: unknown, next: unknown): { reason: string; detail: string } | null {
    if (!next || typeof next !== "object") return null;
    const nextSettings = next as ConfirmSettings;
    const changes: string[] = [];
    const lines: string[] = [];
    const baseline = current && typeof current === "object" ? (current as ConfirmSettings) : null;

    // Omission is deletion: saveSettings writes the object as sent,
    // so a missing key resets to the boot default at next launch.
    // Dropping a meaningful baseline value prompts like changing it
    // (saveSettings({}) must not wipe shell/env/credentials silently).
    const scalarChange = (key: "shell" | "cwd" | "pingAddr" | "keyboard" | "theme", defaultValue?: string): void => {
        if (nextSettings[key] === undefined) {
            const before = baseline?.[key];
            if (typeof before === "string" && before !== "" && before !== defaultValue) {
                changes.push(key);
                lines.push(`${key}: ${displayValue(before)} -> (default)`);
            }
            return;
        }
        if (baseline && nextSettings[key] === baseline[key]) return;
        if (baseline && baseline[key] === undefined && nextSettings[key] === defaultValue) return;
        // No baseline: only a non-empty value counts as "setting" it.
        if (!baseline && (nextSettings[key] === null || nextSettings[key] === "")) return;
        changes.push(key);
        lines.push(`${key}: ${displayValue(baseline && baseline[key])} -> ${displayValue(nextSettings[key])}`);
    };
    scalarChange("shell");
    scalarChange("cwd");
    scalarChange("pingAddr", "1.1.1.1");
    // Boot defaults (bootDefaults): keyboard en-US, theme tron.
    scalarChange("keyboard", "en-US");
    scalarChange("theme", "tron");
    // GeoIP opt-in/credentials enable a network download and store a secret; only key names are shown.
    // Defaults (bootDefaults): geoIpLookup false, externalIpLookup
    // true, port 3000 — omission resets to those, so compare the
    // effective values, not the spelled ones.
    const geoBefore = baseline?.geoIpLookup === true;
    const geoAfter = nextSettings.geoIpLookup === undefined ? false : nextSettings.geoIpLookup === true;
    if (geoBefore !== geoAfter) {
        changes.push("geoIpLookup");
        lines.push(`geoIpLookup: ${geoBefore} -> ${geoAfter}`);
    }
    // Phone-home toggles defaulting true (external-IP lookup,
    // update check): enabling one (incl. omitting a stored false,
    // which resets to the true default) prompts like GeoIP;
    // disabling never does. No baseline: true is the boot
    // default, not an enabling.
    for (const key of ["externalIpLookup", "updateCheck", "connectivityPing"] as const) {
        const before = baseline ? baseline[key] !== false : true;
        // connectivityPing omission preserves the stored value on
        // save (bridge/settings: the editor has no row for it yet),
        // so only an explicit true re-enables it.
        const after =
            nextSettings[key] === undefined ? (key === "connectivityPing" ? before : true) : nextSettings[key] === true;
        if (after && !before) {
            changes.push(key);
            lines.push(`${key}: ${baseline ? before : "(unset)"} -> true`);
        }
    }
    // Port picks the terminal server's listen socket next launch.
    const portBefore = typeof baseline?.port === "number" ? baseline.port : 3000;
    const portAfter = typeof nextSettings.port === "number" ? nextSettings.port : 3000;
    if (portBefore !== portAfter && (baseline || nextSettings.port !== undefined)) {
        changes.push("port");
        lines.push(`port: ${baseline ? portBefore : "(unset)"} -> ${portAfter}`);
    }
    for (const key of ["maxmindAccountId", "maxmindLicenseKey"] as const) {
        const before = baseline ? baseline[key] || "" : "";
        const after = nextSettings[key] === undefined ? "" : nextSettings[key];
        if (after === before) continue;
        if (!baseline && nextSettings[key] === undefined) continue;
        changes.push(key);
        lines.push(`${key}: ${before ? "(set)" : "(unset)"} -> ${after ? "(set)" : "(unset)"} (value not shown)`);
    }

    {
        // Split by each side's own shell kind: the same string is
        // different argv under Git-Bash vs cmd on Windows.
        const nextShell = typeof nextSettings.shell === "string" ? nextSettings.shell : undefined;
        const currentShell = baseline && typeof baseline.shell === "string" ? baseline.shell : nextShell;
        const nextArgs = normalizedOrRaw(
            (value) => normalizeShellArgs(value, undefined, nextShell),
            nextSettings.shellArgs
        );
        const currentArgs = baseline
            ? normalizedOrRaw((value) => normalizeShellArgs(value, undefined, currentShell), baseline.shellArgs)
            : [];
        if (stableJson(nextArgs) !== stableJson(currentArgs)) {
            changes.push("shellArgs");
            const fmt = (args: unknown): string => {
                if (!Array.isArray(args) || !args.length) return "(none)";
                return args.map(displayValue).join(" ");
            };
            lines.push(`shellArgs: ${fmt(currentArgs)} -> ${fmt(nextArgs)}`);
        }
    }
    {
        const nextEnv = normalizedOrRaw(normalizeEnv, nextSettings.env);
        const currentEnv = baseline ? normalizedOrRaw(normalizeEnv, baseline.env) : {};
        if (stableJson(nextEnv) !== stableJson(currentEnv)) {
            changes.push("env");
            const diff =
                nextEnv && typeof nextEnv === "object" && currentEnv && typeof currentEnv === "object"
                    ? envKeyDiff(currentEnv as Record<string, unknown>, nextEnv as Record<string, unknown>)
                    : "env changed";
            lines.push(`env ${diff}`);
        }
    }
    if (changes.length === 0) return null;
    if (!baseline) lines.unshift("Current settings could not be read; treating this as a new configuration.");
    return { reason: changes.join(", "), detail: detailLines("this settings change", lines) };
}

function shellShortcutSet(shortcuts: unknown): Set<string> {
    if (!Array.isArray(shortcuts)) return new Set();
    return new Set(
        (shortcuts as ShortcutLike[])
            .filter((s) => s && s.type === "shell" && s.enabled !== false)
            .map((s) => `${s.trigger}\n${s.action}\n${s.linebreak ? "1" : "0"}`)
    );
}

// Dialog detail for added/changed shell shortcuts (trigger +
// command for each, so the user sees what would run); null when
// the new set adds nothing over the shortcuts file on disk, so
// re-registering the on-disk set at boot never prompts.
export function shellShortcutsConfirmationDetail(onDisk: unknown, next: unknown): string | null {
    const before = shellShortcutSet(onDisk);
    const lines: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(next)) {
        for (const s of next as ShortcutLike[]) {
            if (!s || s.type !== "shell" || s.enabled === false) continue;
            const key = `${s.trigger}\n${s.action}\n${s.linebreak ? "1" : "0"}`;
            if (!before.has(key) && !seen.has(key)) {
                seen.add(key);
                lines.push(`${displayValue(s.trigger)} -> ${displayValue(s.action)}`);
            }
        }
    }
    return lines.length > 0 ? detailLines("this shortcut change", lines) : null;
}

// Trigger+action pairs the user already owns, judged as a pair
// like shell shortcuts: re-pointing a known trigger at another
// action (COPY -> PASTE) or enabling an entry the file/defaults
// keep disabled is a new claim, not a re-registration. TAB_X
// expands to TAB_1..TAB_5 pairs; macOS Cmd twins pair likewise.
// A trigger present in shortcuts.json is governed by the file
// alone, so a default pair cannot bless undoing the user's edit.
function appShortcutPairs(trigger: unknown, action: unknown, platform: string | undefined): [string, string][] {
    if (typeof trigger !== "string" || typeof action !== "string") return [];
    // App actions compare in canonical case, like registerAll:
    // an on-disk "TAB_x" / "Ctrl+x" entry is the same claim as
    // the expanded TAB_1..TAB_5 pairs it registers.
    const canonical = action.toUpperCase();
    const expanded: [string, string][] =
        canonical === "TAB_X"
            ? [1, 2, 3, 4, 5].map((i) => [trigger.replace(/x/i, String(i)), `TAB_${i}`] as [string, string])
            : [[trigger, canonical]];
    const pairs: [string, string][] = [];
    for (const [t, a] of expanded) {
        pairs.push([t, a]);
        const twin = platform ? darwinCmdTrigger(t, platform) : null;
        if (twin) pairs.push([twin, a]);
    }
    return pairs;
}

function knownAppShortcuts(onDisk: unknown, platform: string | undefined): Set<string> {
    const known = new Set<string>();
    const onDiskTriggers = new Set<string>();
    if (Array.isArray(onDisk)) {
        for (const s of onDisk as ShortcutLike[]) {
            if (!s || s.type !== "app") continue;
            for (const [trigger, action] of appShortcutPairs(s.trigger, s.action, platform)) {
                onDiskTriggers.add(trigger.toLowerCase());
                if (s.enabled !== false) known.add(`${trigger.toLowerCase()}\n${action}`);
            }
        }
    }
    // Built-in defaults: a fresh install registers those
    // before/without a file. Disabled defaults (DEV_DEBUG) do
    // not bless enabling them.
    for (const s of DEFAULT_SHORTCUTS) {
        if (s.type !== "app" || s.enabled === false) continue;
        for (const [trigger, action] of appShortcutPairs(s.trigger, s.action, platform)) {
            if (!onDiskTriggers.has(trigger.toLowerCase())) known.add(`${trigger.toLowerCase()}\n${action}`);
        }
    }
    return known;
}

// Dialog detail for app shortcuts claiming a trigger+action pair
// that is in neither shortcuts.json nor the defaults: a global
// shortcut steals the key from every other app (bare keys,
// Ctrl+C), so a renderer-invented claim confirms like a shell
// shortcut does. Re-registering the on-disk/default set at boot
// never prompts.
export function appShortcutsConfirmationDetail(onDisk: unknown, next: unknown, platform?: string): string | null {
    const known = knownAppShortcuts(onDisk, platform);
    const lines: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(next)) {
        for (const s of next as ShortcutLike[]) {
            if (!s || s.type !== "app" || s.enabled === false) continue;
            for (const [trigger, action] of appShortcutPairs(s.trigger, s.action, platform)) {
                const key = `${trigger.toLowerCase()}\n${action}`;
                if (known.has(key) || seen.has(key)) continue;
                seen.add(key);
                lines.push(`${displayValue(trigger)} -> ${displayValue(action)}`);
            }
        }
    }
    return lines.length > 0 ? detailLines("this shortcut change", lines) : null;
}
