// Worker respawn policy: immediate respawn crash-looped a broken worker at full speed, forking
// ~115MB per iteration. Exponential backoff; after maxRapidExits rapid exits, cooldown with
// dispatch falling back to direct si calls in main. Surviving rapidMs resets the counter
// (crash, not loop); intentional idle-stops never count.

export interface WorkerBackoffOptions {
    baseMs?: number;
    maxMs?: number;
    rapidMs?: number;
    maxRapidExits?: number;
    fallbackCooldownMs?: number;
}

export interface WorkerExit {
    now: number;
    uptimeMs: number;
    intentional?: boolean;
}

export interface WorkerBackoffDecision {
    // "respawn" after delayMs, "fallback" (stop forking, run in
    // main), or "none" (intentional stop).
    action: "respawn" | "fallback" | "none";
    delayMs: number;
    rapidExits: number;
}

export interface WorkerBackoff {
    noteExit(exit: WorkerExit): WorkerBackoffDecision;
    // Forking allowed now.
    canFork(now: number): boolean;
    // Run si in main now.
    inFallback(now: number): boolean;
    // A fork is happening after the cooldown/backoff elapsed:
    // clear the counters so the new worker gets a fresh budget.
    noteFork(now: number): void;
}

export function createWorkerBackoff(opts: WorkerBackoffOptions = {}): WorkerBackoff {
    const baseMs = opts.baseMs ?? 250;
    const maxMs = opts.maxMs ?? 5000;
    const rapidMs = opts.rapidMs ?? 5000;
    const maxRapidExits = opts.maxRapidExits ?? 5;
    const fallbackCooldownMs = opts.fallbackCooldownMs ?? 60000;

    let rapidExits = 0;
    let nextForkAt = 0; // earliest time a (re)fork is allowed
    let fallbackUntil = 0; // direct-main execution until this time

    return {
        noteExit({ now, uptimeMs, intentional = false }) {
            if (intentional) return { action: "none", delayMs: 0, rapidExits };
            if (uptimeMs >= rapidMs) {
                rapidExits = 0;
                nextForkAt = 0;
                return { action: "respawn", delayMs: 0, rapidExits };
            }
            rapidExits++;
            if (rapidExits >= maxRapidExits) {
                fallbackUntil = now + fallbackCooldownMs;
                nextForkAt = fallbackUntil;
                return { action: "fallback", delayMs: fallbackCooldownMs, rapidExits };
            }
            const delayMs = Math.min(maxMs, baseMs * 2 ** (rapidExits - 1));
            nextForkAt = now + delayMs;
            return { action: "respawn", delayMs, rapidExits };
        },
        canFork(now) {
            return now >= nextForkAt;
        },
        inFallback(now) {
            return now < fallbackUntil;
        },
        noteFork(now) {
            if (now >= fallbackUntil && fallbackUntil !== 0) {
                rapidExits = 0;
                fallbackUntil = 0;
                nextForkAt = 0;
            }
        },
    };
}
