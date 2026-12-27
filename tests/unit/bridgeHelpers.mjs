// Shared bridge-test helpers: settings validation verdict and the
// rpcRegistry invoke envelope, previously copy-pasted per test file.
import { safeParseSettings } from "../../src/lib/settingsSchema.ts";
import { dispatchInvoke } from "../../src/main/rpcRegistry.ts";

// First settings-schema issue message, or null when valid.
export function settingsError(input) {
    const result = safeParseSettings(input);
    return result.success ? null : result.issues[0].message;
}

export const invoke = (ns, method, args = []) => dispatchInvoke({ ns, method, args });
