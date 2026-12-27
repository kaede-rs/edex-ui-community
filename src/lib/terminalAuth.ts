// Terminal WebSocket token auth: loopback bind + per-launch token via bridge only. Token rides
// Sec-WebSocket-Protocol, not the URL query, so it cannot leak via URL logging/history. Client
// offers ["edex-terminal", token]; server selects "edex-terminal".
import * as crypto from "node:crypto";

const TERMINAL_SUBPROTOCOL = "edex-terminal";

export function generateTerminalToken(): string {
    return crypto.randomBytes(32).toString("hex");
}

export function isLoopbackAddress(address: unknown): boolean {
    return (
        address === "127.0.0.1" ||
        address === "::1" ||
        address === "::ffff:127.0.0.1" ||
        (typeof address === "string" && /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address))
    );
}

function tokenFromProtocols(headerValue: unknown): string | null {
    if (typeof headerValue !== "string") return null;
    const protocols = headerValue.split(",").map((p) => p.trim());
    if (!protocols.includes(TERMINAL_SUBPROTOCOL)) return null;
    const token = protocols.find((p) => p !== TERMINAL_SUBPROTOCOL);
    return token || null;
}

// The subset of the ws verifyClient request this policy needs.
// Fields stay unknown: they arrive from the network boundary and
// are validated here, not trusted from the caller.
export interface TerminalClientInfo {
    remoteAddress?: unknown;
    protocols?: unknown;
}

export function isAuthorizedTerminalClient(
    info: TerminalClientInfo | null | undefined,
    expectedToken: unknown
): boolean {
    if (!info || typeof expectedToken !== "string" || expectedToken.length === 0) return false;
    if (!isLoopbackAddress(info.remoteAddress)) return false;
    const presented = tokenFromProtocols(info.protocols);
    if (typeof presented !== "string") return false;
    // Byte length, not char length: a multibyte token of equal char
    // length made timingSafeEqual throw instead of rejecting.
    const presentedBytes = Buffer.from(presented);
    const expectedBytes = Buffer.from(expectedToken);
    if (presentedBytes.length !== expectedBytes.length) return false;
    return crypto.timingSafeEqual(presentedBytes, expectedBytes);
}
