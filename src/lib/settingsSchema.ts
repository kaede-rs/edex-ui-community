// env/shellArgs normalization lives in settingsNormalize.ts via rawTransform (messages verbatim);
// parsing also normalizes env to a record, shellArgs to string[]. Every issue message is
// explicit so none echoes a received value; maxmindLicenseKey redacts issue.input. Surface
// issue.message only, never raw issues: valibot path items carry the parent, secret included.
import * as v from "valibot";
import { normalizeEnv, normalizeShellArgs } from "./settingsNormalize.js";

const NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

// pingAddr is an IP literal or hostname, parsed for real: a
// character-class pattern passed ":::" and "999.999.999.999",
// which then failed (or resolved somewhere unintended) at ping
// time. Pure parser, no node:net: this module is type-imported
// by the renderer bundle.
function isIpv4(value: string): boolean {
    const parts = value.split(".");
    return parts.length === 4 && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

function isIpv6(value: string): boolean {
    // Zone ids are not accepted.
    if (value.includes("%")) return false;
    const halves = value.split("::");
    if (halves.length > 2) return false;
    const groups = (half: string): string[] => (half === "" ? [] : half.split(":"));
    const head = groups(halves[0] as string);
    const tail = halves.length === 2 ? groups(halves[1] as string) : [];
    const all = [...head, ...tail];
    // An embedded dotted-quad tail counts as two groups.
    let count = all.length;
    const last = all[all.length - 1];
    if (last !== undefined && last.includes(".")) {
        if (!isIpv4(last)) return false;
        count += 1;
        all.pop();
    }
    if (!all.every((group) => /^[0-9A-Fa-f]{1,4}$/.test(group))) return false;
    return halves.length === 2 ? count < 8 : count === 8;
}

function isHostname(value: string): boolean {
    if (value.length === 0 || value.length > 253) return false;
    const labels = value.split(".");
    // All-numeric labels are a malformed IPv4, not a hostname
    // ("999.999.999.999", "1.2.3" must not reach the resolver).
    if (labels.every((label) => /^[0-9]+$/.test(label))) return false;
    return labels.every(
        (label) => label.length >= 1 && label.length <= 63 && /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)
    );
}

function isPingAddr(value: string): boolean {
    return isIpv4(value) || isIpv6(value) || isHostname(value);
}

function boundedString(key: string, limit: number) {
    const message = `settings.${key} must be a string of at most ${limit} characters`;
    return v.pipe(
        v.string(message),
        v.maxLength(limit, message),
        v.check((value) => !value.includes("\0"), message)
    );
}

function nameString(key: string) {
    const message = `settings.${key} must match /^[A-Za-z0-9._-]+$/`;
    return v.pipe(v.string(message), v.regex(NAME_PATTERN, message));
}

function booleanSetting(key: string) {
    return v.boolean(`settings.${key} must be a boolean`);
}

// number() alone passes Infinity, so finite is always explicit.
function rangedNumber(message: string, min: number, max: number) {
    return v.pipe(v.number(message), v.finite(message), v.minValue(min, message), v.maxValue(max, message));
}

function rangedInteger(message: string, min: number, max: number) {
    return v.pipe(
        v.number(message),
        v.finite(message),
        v.integer(message),
        v.minValue(min, message),
        v.maxValue(max, message)
    );
}

const pingAddrMessage = "settings.pingAddr must be an IP address or hostname";
const ifaceMessage = "settings.iface must be a string or false";
const maxmindAccountIdMessage = "settings.maxmindAccountId must be empty or a numeric MaxMind account ID";
const maxmindLicenseKeyMessage = "settings.maxmindLicenseKey must be empty or a MaxMind license key";

// Per-key schemas so loadSettings keeps per-field fallback: safeParse one key, default on fail.
// env/shellArgs accept undefined/null (normalize* maps to empty); other keys reject present-
// but-undefined via exactOptional below.
export const settingSchemas = {
    shell: boundedString("shell", 512),
    shellArgs: v.pipe(
        v.unknown(),
        v.rawTransform(({ dataset, addIssue }) => {
            try {
                return normalizeShellArgs(dataset.value);
            } catch (err) {
                addIssue({ message: err instanceof Error ? err.message : String(err) });
                return [];
            }
        })
    ),
    cwd: boundedString("cwd", 4096),
    env: v.pipe(
        v.unknown(),
        v.rawTransform(({ dataset, addIssue }) => {
            try {
                return normalizeEnv(dataset.value);
            } catch (err) {
                addIssue({ message: err instanceof Error ? err.message : String(err) });
                return {};
            }
        })
    ),
    username: boundedString("username", 128),
    keyboard: nameString("keyboard"),
    theme: nameString("theme"),
    termFontSize: rangedNumber("settings.termFontSize must be a number 6-72", 6, 72),
    audio: booleanSetting("audio"),
    audioVolume: rangedNumber("settings.audioVolume must be a number 0-1", 0, 1),
    disableFeedbackAudio: booleanSetting("disableFeedbackAudio"),
    pingAddr: v.pipe(
        v.string(pingAddrMessage),
        v.maxLength(253, pingAddrMessage),
        v.check((value) => isPingAddr(value), pingAddrMessage)
    ),
    clockHours: v.picklist([12, 24], "settings.clockHours must be 12 or 24"),
    // Base port; four extra terminals use port+2..port+5.
    port: rangedInteger("settings.port must be an integer 1024-65529", 1024, 65529),
    monitor: rangedInteger("settings.monitor must be an integer 0-15", 0, 15),
    nointro: booleanSetting("nointro"),
    nocursor: booleanSetting("nocursor"),
    nointroOverride: booleanSetting("nointroOverride"),
    nocursorOverride: booleanSetting("nocursorOverride"),
    iface: v.custom<string | false>(
        (input) => input === false || (typeof input === "string" && input.length <= 64 && !/[\s\0]/.test(input)),
        ifaceMessage
    ),
    allowWindowed: booleanSetting("allowWindowed"),
    forceFullscreen: booleanSetting("forceFullscreen"),
    keepGeometry: booleanSetting("keepGeometry"),
    excludeThreadsFromToplist: booleanSetting("excludeThreadsFromToplist"),
    hideDotfiles: booleanSetting("hideDotfiles"),
    fsListView: booleanSetting("fsListView"),
    experimentalGlobeFeatures: booleanSetting("experimentalGlobeFeatures"),
    experimentalFeatures: booleanSetting("experimentalFeatures"),
    externalIpLookup: booleanSetting("externalIpLookup"),
    connectivityPing: booleanSetting("connectivityPing"),
    geoIpLookup: booleanSetting("geoIpLookup"),
    updateCheck: booleanSetting("updateCheck"),
    // MaxMind account IDs are numeric; empty = unset.
    maxmindAccountId: v.pipe(v.string(maxmindAccountIdMessage), v.regex(/^(?:[0-9]{1,20})?$/, maxmindAccountIdMessage)),
    // Secret: fixed message and redacted issue input, never echo it.
    maxmindLicenseKey: v.pipe(
        v.unknown(),
        v.rawCheck(({ dataset, addIssue }) => {
            const value = dataset.value;
            if (
                typeof value !== "string" ||
                value.length > 128 ||
                /[\s\0]/.test(value) ||
                (value !== "" && value.length < 8)
            ) {
                addIssue({ message: maxmindLicenseKeyMessage, input: "[redacted]" });
            }
        }),
        v.transform((value) => value as string)
    ),
};

export type SettingKey = keyof typeof settingSchemas;

// strictObject alone would accept an array as an empty object, so
// the object guard runs first.
export const settingsSchema = v.pipe(
    v.unknown(),
    v.check(
        (input) => typeof input === "object" && input !== null && !Array.isArray(input),
        "settings must be an object"
    ),
    v.strictObject(
        {
            shell: v.exactOptional(settingSchemas.shell),
            shellArgs: v.exactOptional(settingSchemas.shellArgs),
            cwd: v.exactOptional(settingSchemas.cwd),
            env: v.exactOptional(settingSchemas.env),
            username: v.exactOptional(settingSchemas.username),
            keyboard: v.exactOptional(settingSchemas.keyboard),
            theme: v.exactOptional(settingSchemas.theme),
            termFontSize: v.exactOptional(settingSchemas.termFontSize),
            audio: v.exactOptional(settingSchemas.audio),
            audioVolume: v.exactOptional(settingSchemas.audioVolume),
            disableFeedbackAudio: v.exactOptional(settingSchemas.disableFeedbackAudio),
            pingAddr: v.exactOptional(settingSchemas.pingAddr),
            clockHours: v.exactOptional(settingSchemas.clockHours),
            port: v.exactOptional(settingSchemas.port),
            monitor: v.exactOptional(settingSchemas.monitor),
            nointro: v.exactOptional(settingSchemas.nointro),
            nocursor: v.exactOptional(settingSchemas.nocursor),
            nointroOverride: v.exactOptional(settingSchemas.nointroOverride),
            nocursorOverride: v.exactOptional(settingSchemas.nocursorOverride),
            iface: v.exactOptional(settingSchemas.iface),
            allowWindowed: v.exactOptional(settingSchemas.allowWindowed),
            forceFullscreen: v.exactOptional(settingSchemas.forceFullscreen),
            keepGeometry: v.exactOptional(settingSchemas.keepGeometry),
            excludeThreadsFromToplist: v.exactOptional(settingSchemas.excludeThreadsFromToplist),
            hideDotfiles: v.exactOptional(settingSchemas.hideDotfiles),
            fsListView: v.exactOptional(settingSchemas.fsListView),
            experimentalGlobeFeatures: v.exactOptional(settingSchemas.experimentalGlobeFeatures),
            experimentalFeatures: v.exactOptional(settingSchemas.experimentalFeatures),
            externalIpLookup: v.exactOptional(settingSchemas.externalIpLookup),
            connectivityPing: v.exactOptional(settingSchemas.connectivityPing),
            geoIpLookup: v.exactOptional(settingSchemas.geoIpLookup),
            updateCheck: v.exactOptional(settingSchemas.updateCheck),
            maxmindAccountId: v.exactOptional(settingSchemas.maxmindAccountId),
            maxmindLicenseKey: v.exactOptional(settingSchemas.maxmindLicenseKey),
        },
        // expected "never" marks an unknown key (input is its name);
        // anything else here is a non-object input.
        (issue) =>
            issue.expected === "never" ? `unknown settings key: ${String(issue.input)}` : "settings must be an object"
    )
);

export type Settings = v.InferOutput<typeof settingsSchema>;

export function safeParseSettings(input: unknown) {
    return v.safeParse(settingsSchema, input);
}

// One key at a time, for loadSettings' per-field fallback. Unknown
// keys are the caller's problem here (settingsSchema rejects them);
// the key parameter is typed to the known set.
export function safeParseSetting<K extends SettingKey>(key: K, value: unknown) {
    return v.safeParse(settingSchemas[key], value);
}

// Window state as persisted/read back: bridge getWindowState
// falls back to { useFullscreen: true } for anything else.
export interface WindowState {
    useFullscreen: boolean;
}
