// systeminformation worker as a Bun Worker (main/sysinfo.ts): Electrobun main is Bun, so a
// Worker thread needs no extra process/native module. Protocol: {id,type,args} in,
// {id,ok,result|error} out.
import * as si from "systeminformation";
import { safeParseSysinfoCall } from "../lib/sysinfoSchema.js";
import {
    isProcessViewType,
    processFullBundle,
    processViewsBundle,
    transformSysinfoResult,
} from "../lib/sysinfoViews.js";

interface SiRequest {
    id?: unknown;
    type?: unknown;
    args?: unknown;
}

// win32: every si call otherwise spawns a fresh powershell.exe (~2.3/s at poll cadence).
// si's persistent mode reuses one; sysinfo.ts asks for release before terminating the
// worker, since Worker.terminate() alone orphans the child. The bundled type surface
// (src/untyped-deps.d.ts) does not declare these two, hence the narrow cast.
const powerShell = si as unknown as { powerShellStart?: () => void; powerShellRelease?: () => void };
if (process.platform === "win32") powerShell.powerShellStart?.();

const siCall = (type: string, args: unknown[]): Promise<unknown> => {
    const method = (si as unknown as Record<string, unknown>)[type];
    if (typeof method !== "function") throw new Error(`sysinfo method not dispatchable: ${type}`);
    return (method as (...args: unknown[]) => Promise<unknown>)(...args);
};

self.onmessage = async (event: MessageEvent<SiRequest>) => {
    const msg = event.data;
    if (msg?.type === "__edexReleasePowerShell") {
        powerShell.powerShellRelease?.();
        return;
    }
    try {
        // Internal bundle request from main only (the renderer
        // reaches sysinfo through main's schema, which does not
        // allowlist this name): one processes() execution, the
        // three trimmed views computed here so the full list
        // never crosses the clone boundary to main.
        if (msg?.type === "processesViews" || msg?.type === "processesFull") {
            const raw = await siCall("processes", []);
            const result = msg.type === "processesFull" ? processFullBundle(raw) : processViewsBundle(raw);
            self.postMessage({ id: msg?.id, ok: true, result });
            return;
        }
        // Defense in depth: re-validate in the worker so a compromised primary message cannot call
        // arbitrary si properties. Schema throws the same messages as main (unit-tested parity).
        const parsed = safeParseSysinfoCall(msg?.type, msg?.args === undefined ? [] : msg.args);
        if (!parsed.success) throw new Error(parsed.issues[0].message);
        const { type, args } = parsed.output;
        // Process views and the trimmed full-list/connection
        // shapes are computed worker-side for the same clone
        // reason; main re-transforms idempotently, fail-closed.
        const result = isProcessViewType(type)
            ? transformSysinfoResult(type, await siCall("processes", []))
            : type === "processes" || type === "networkConnections"
              ? transformSysinfoResult(type, await siCall(type, args))
              : await siCall(type, args);
        self.postMessage({ id: msg?.id, ok: true, result });
    } catch (err) {
        if (msg && msg.id !== undefined) {
            self.postMessage({
                id: msg.id,
                ok: false,
                error: String(err instanceof Error ? err.message : err),
            });
        }
    }
};
