// valibot schema for systeminformation calls: only methods the UI calls; networkStats is the
// one with an argument. validateSysinfoCall/NO_ARG_METHODS are the throwing compatibility
// surface; output args normalized as it returns them ([] or [iface]).
// Keep SYSINFO_NO_ARG_METHODS in sync with window.si.* call sites.
import * as v from "valibot";

export const SYSINFO_NO_ARG_METHODS = [
    "battery",
    "blockDevices",
    "chassis",
    "cpu",
    "cpuCurrentSpeed",
    "cpuTemperature",
    "currentLoad",
    "fsSize",
    "mem",
    "networkConnections",
    "networkInterfaces",
    "processes",
    // Internal trimmed views of processes() (main-side transform,
    // never dispatched to systeminformation under these names):
    "processesTop",
    "processesAggTop",
    "processesCount",
    "system",
] as const;

// Iface name rules per platform: systeminformation concatenates the name into POSIX shell
// commands (ifconfig/netstat/cat /sys/class/net/<iface>), so there it is one token never
// starting with "-" or "." ("en0 down" must not reach ifconfig). On Windows it is only
// string-compared against adapter fields, so friendly names with spaces/"*" are inert. Bare
// "*" rejected everywhere (si reads it as all interfaces), as are commas (its separator),
// shell metacharacters and controls; length capped.
const POSIX_IFACE_PATTERN = /^(?=.{1,64}$)[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u;
const WIN32_IFACE_PATTERN = /^(?=.{1,64}$)[\p{L}\p{N}][\p{L}\p{N}_.:()#*-]*(?: [\p{L}\p{N}_.:()#*-]+)*$/u;
const argsMessage = "sysinfo arguments must be an array";
const networkStatsMessage = "sysinfo.networkStats argument must be an interface name";

function buildSysinfoCallSchema(platform: string) {
    const ifacePattern = platform === "win32" ? WIN32_IFACE_PATTERN : POSIX_IFACE_PATTERN;
    return v.variant(
        "type",
        [
            ...SYSINFO_NO_ARG_METHODS.map((method) =>
                v.strictObject({
                    type: v.literal(method),
                    args: v.pipe(
                        v.array(v.unknown(), argsMessage),
                        v.maxLength(0, `sysinfo.${method} takes no arguments`),
                        v.transform((): [] => [])
                    ),
                })
            ),
            v.strictObject({
                type: v.literal("networkStats"),
                args: v.pipe(
                    v.array(v.unknown(), argsMessage),
                    // No argument (or a nullish first argument) means
                    // all interfaces, whatever follows it.
                    v.check(
                        (args) =>
                            args.length === 0 ||
                            args[0] === undefined ||
                            args[0] === null ||
                            (args.length === 1 && typeof args[0] === "string" && ifacePattern.test(args[0])),
                        networkStatsMessage
                    ),
                    v.transform((args): [] | [string] =>
                        args.length === 1 && typeof args[0] === "string" ? [args[0]] : []
                    )
                ),
            }),
        ],
        // A string discriminator that matched no branch is a disallowed
        // method; anything else never was a method name.
        (issue) =>
            typeof issue.input === "string" && issue.path
                ? `sysinfo method not allowed: ${issue.input}`
                : "sysinfo method must be a string"
    );
}

// Built once per platform family (win32 vs POSIX iface rules): safeParseSysinfoCall runs per
// poll and rebuilding the variant schema was allocation churn. Family keying bounds cache at 2.
const sysinfoSchemaCache = new Map<string, ReturnType<typeof buildSysinfoCallSchema>>();

export function createSysinfoCallSchema(platform: string = process.platform) {
    const family = platform === "win32" ? "win32" : "posix";
    let schema = sysinfoSchemaCache.get(family);
    if (!schema) {
        schema = buildSysinfoCallSchema(platform);
        sysinfoSchemaCache.set(family, schema);
    }
    return schema;
}

export const sysinfoCallSchema = createSysinfoCallSchema();

export type SysinfoCall = v.InferOutput<typeof sysinfoCallSchema>;

export function safeParseSysinfoCall(type: unknown, args: unknown, platform: string = process.platform) {
    return v.safeParse(createSysinfoCallSchema(platform), { type, args });
}

export const NO_ARG_METHODS = new Set<string>(SYSINFO_NO_ARG_METHODS);

// Throwing compatibility surface for deleted sysinfoPolicy.js: type/args guards run before the
// schema so a multi-fault call throws the hand-written validator's first message (it checked
// argument shape before allowlisting; the variant schema reports method first).
export function validateSysinfoCall(type: unknown, args: unknown, platform: string = process.platform): [] | [string] {
    if (typeof type !== "string") throw new Error("sysinfo method must be a string");
    if (!Array.isArray(args)) throw new Error("sysinfo arguments must be an array");
    const result = safeParseSysinfoCall(type, args, platform);
    if (!result.success) throw new Error(result.issues[0].message);
    return result.output.args;
}
