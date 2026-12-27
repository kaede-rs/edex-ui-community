// systeminformation worker as a Bun Worker (main/sysinfo.ts): Electrobun main is Bun, so a
// Worker thread needs no extra process/native module. Protocol: {id,type,args} in,
// {id,ok,result|error} out.
import * as si from "systeminformation";
import { safeParseSysinfoCall } from "../lib/sysinfoSchema.js";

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

self.onmessage = async (event: MessageEvent<SiRequest>) => {
    const msg = event.data;
    if (msg?.type === "__edexReleasePowerShell") {
        powerShell.powerShellRelease?.();
        return;
    }
    try {
        // Defense in depth: re-validate in the worker so a compromised primary message cannot call
        // arbitrary si properties. Schema throws the same messages as main (unit-tested parity).
        const parsed = safeParseSysinfoCall(msg?.type, msg?.args === undefined ? [] : msg.args);
        if (!parsed.success) throw new Error(parsed.issues[0].message);
        const method = (si as unknown as Record<string, unknown>)[parsed.output.type];
        if (typeof method !== "function") {
            // The internal processes* views are allowlisted by the
            // schema but transformed main-side; they are never
            // dispatched under those names.
            throw new Error(`sysinfo method not dispatchable: ${parsed.output.type}`);
        }
        const result = await (method as (...args: unknown[]) => Promise<unknown>)(...parsed.output.args);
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
