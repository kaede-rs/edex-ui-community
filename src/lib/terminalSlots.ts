// Extra-terminal slots: port -> null (free) | {} (reserved) |
// Terminal (live). A spawn throw must return its slot, or four
// failed spawns kill tab creation. Reserve/release here keeps
// the failure path unit-testable without a real terminal.

// A live Terminal is told apart from the {} reservation placeholder
// by its close method; shutdown also clears onclosed so teardown
// does not re-enter the exit path.
export interface TerminalSlotHolder {
    close?: () => void;
    onclosed?: (code: number, signal?: number) => void;
}

export type TerminalSlot = TerminalSlotHolder | null;

export type ExtraTerminals = Record<string, TerminalSlot>;

// Reserve the first free slot not in `exclude` (ports already tried
// and found busy in this spawn attempt). Returns the reserved port,
// or null when no slot is free.
export function reserveExtraTerminalSlot(extraTtys: ExtraTerminals, exclude: Set<number> = new Set()): number | null {
    for (const key of Object.keys(extraTtys)) {
        const port = Number(key);
        if (extraTtys[key] === null && !exclude.has(port)) {
            extraTtys[key] = {};
            return port;
        }
    }
    return null;
}

// Give a reserved slot back. Only a placeholder ({}) is released: a
// live Terminal in the slot is never clobbered by a late failure path.
export function releaseExtraTerminalSlot(extraTtys: ExtraTerminals, port: number): boolean {
    const current = extraTtys[port];
    if (current !== null && typeof current === "object" && typeof current.close !== "function") {
        extraTtys[port] = null;
        return true;
    }
    return false;
}
