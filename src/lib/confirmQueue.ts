// Serializes main-side confirm dialogs: renderer loops stacking modals are a flooding +
// click-through risk. One at a time in request order; pending requests coalesce only on a
// caller-supplied contentKey identifying the exact operation (the detail alone is not the
// content, so one Allow must not approve a different save to the same path); after Cancel,
// identical requests auto-cancel within the cooldown; global pending/rate bounds cannot be
// defeated by varying the detail; excess and dialog errors fail closed as Cancel, with
// confirmDetailed distinguishing a user Cancel from a queue refusal. No approval cache (the
// detail is not the approved content) and no dialog timeout (the native dialog cannot be
// withdrawn, so a late Allow could land on a stale request).
import { createHash } from "node:crypto";

interface ConfirmQueueOptions {
    now?: () => number;
    cancelCooldownMs?: number;
    maxPending?: number;
    maxPerWindow?: number;
    rateWindowMs?: number;
}

// Total dialog budget: confirmPolicy caps each detail section at
// 16384 chars, but callers concatenate sections (shortcuts shell +
// app) and framing headers, so the assembled detail gets its own
// cap here — the one layer every dialog passes. 512 covers the
// framing; past it the request refuses instead of showing a
// ~32KiB dialog no one can actually review.
export const MAX_CONFIRM_DETAIL_CHARS = 16384 + 512;

type ConfirmRefusalReason =
    "cancelled" | "rate-limited" | "queue-full" | "cancel-cooldown" | "dialog-error" | "detail-too-large";

export interface ConfirmResult {
    allowed: boolean;
    // Present only when allowed is false.
    reason?: ConfirmRefusalReason;
}

// Reject text for a refused confirmation: a user Cancel keeps the
// long-standing "<action> cancelled by user"; queue refusals say
// so instead of blaming the user for a dialog they never saw.
export function confirmRefusalMessage(action: string, result: ConfirmResult): string {
    switch (result.reason) {
        case "rate-limited":
            return `${action} denied: too many confirmation dialogs, try again shortly`;
        case "queue-full":
            return `${action} denied: too many pending confirmation dialogs`;
        case "cancel-cooldown":
            return `${action} denied: this confirmation was just cancelled, try again shortly`;
        case "dialog-error":
            return `${action} denied: confirmation dialog failed`;
        case "detail-too-large":
            return `${action} denied: confirmation detail is too large to show in full, split it into smaller changes`;
        default:
            return `${action} cancelled by user`;
    }
}

// One judged confirmation: dialog text plus a key identifying
// the exact diff shown, so a baseline that moved during the
// dialog (fresh key) re-confirms instead of riding the approval.
interface BaselineConfirmation {
    title: string;
    detail: string;
    // Action named in the refusal message ("settings save", ...).
    refusalAction: string;
    key: string;
}

interface ConfirmBaselineChangeOptions {
    // Read the current baseline and judge it: null = nothing to
    // confirm. May throw via reject (detail too large, ...).
    // Called again after every dialog; side effects that must
    // track the freshest baseline belong here.
    judge: () => BaselineConfirmation | null;
    confirm: (title: string, detail: string, contentKey?: string) => Promise<ConfirmResult>;
    reject: (message: string) => never;
    changedMessage: string;
    contentKey?: string;
    // Superseded while the dialog was open (e.g. shortcut
    // unregister on blur): discard quietly instead of acting on
    // the answer. Checked after every dialog await.
    isStale?: () => boolean;
}

// Baseline TOCTOU loop shared by saveSettings/registerAll: the
// dialog is an await window where the on-disk baseline can
// change under the diff the user approved, so re-read and
// re-judge after every dialog; a changed diff re-confirms, and
// the final check runs with no await before the caller acts.
// Bounded: a baseline that keeps moving fails closed. Returns
// false only when isStale discarded the request.
export async function confirmBaselineChange(options: ConfirmBaselineChangeOptions): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
        const confirmation = options.judge();
        if (!confirmation) return true;
        const verdict = await options.confirm(confirmation.title, confirmation.detail, options.contentKey);
        if (options.isStale?.()) return false;
        if (!verdict.allowed) {
            options.reject(confirmRefusalMessage(confirmation.refusalAction, verdict));
        }
        const fresh = options.judge();
        if (!fresh || fresh.key === confirmation.key) return true;
    }
    return options.reject(options.changedMessage);
}

export class ConfirmQueue {
    private readonly showDialog: (title: string, detail: string) => Promise<boolean>;
    private readonly now: () => number;
    private readonly cancelCooldownMs: number;
    private readonly maxPending: number;
    private readonly maxPerWindow: number;
    private readonly rateWindowMs: number;
    private shownAt: number[] = [];
    private readonly pending = new Map<string, Promise<ConfirmResult>>();
    private pendingSeq = 0;
    private readonly recentCancels = new Map<string, number>();
    private tail: Promise<unknown> = Promise.resolve();

    constructor(showDialog: (title: string, detail: string) => Promise<boolean>, opts: ConfirmQueueOptions = {}) {
        this.showDialog = showDialog;
        this.now = opts.now || Date.now;
        this.cancelCooldownMs = opts.cancelCooldownMs ?? 2000;
        this.maxPending = opts.maxPending ?? 8;
        this.maxPerWindow = opts.maxPerWindow ?? 20;
        this.rateWindowMs = opts.rateWindowMs ?? 60000;
    }

    // contentKey (e.g. a hash of the exact bytes/settings being approved, never shown) is what
    // makes two pending requests the same operation; without it nothing coalesces.
    confirm(title: string, detail: string, contentKey?: string): Promise<boolean> {
        return this.confirmDetailed(title, detail, contentKey).then((result) => result.allowed);
    }

    confirmDetailed(title: string, detail: string, contentKey?: string): Promise<ConfirmResult> {
        if (detail.length > MAX_CONFIRM_DETAIL_CHARS) {
            return Promise.resolve({ allowed: false, reason: "detail-too-large" });
        }
        this.pruneRecentCancels();
        // Hash, never the detail itself: pending/cooldown maps
        // outlive the dialog, and a detail can carry secrets the
        // queue has no reason to retain (length-prefixed parts so
        // field boundaries cannot collide).
        const hash = createHash("sha256");
        for (const part of contentKey === undefined ? [title, detail] : [title, detail, contentKey]) {
            hash.update(`${part.length}\0`).update(part);
        }
        const detailKey = hash.digest("hex");
        const key = contentKey === undefined ? `\0unique\0${++this.pendingSeq}` : detailKey;
        if (contentKey !== undefined) {
            const existing = this.pending.get(key);
            if (existing) return existing;
        }
        // Cooldown keys on the operation when known, else on the
        // detail (auto-cancel only ever denies, so sharing it
        // across contents fails closed).
        const cooldownKey = contentKey === undefined ? detailKey : key;
        const cancelledAt = this.recentCancels.get(cooldownKey);
        if (cancelledAt !== undefined && this.now() - cancelledAt < this.cancelCooldownMs) {
            return Promise.resolve({ allowed: false, reason: "cancel-cooldown" });
        }
        if (this.pending.size >= this.maxPending) {
            return Promise.resolve({ allowed: false, reason: "queue-full" });
        }
        // No rate check at enqueue: the budget is counted at
        // showDialog start below, so a request queued behind a
        // long dialog neither spends budget before it shows nor
        // is refused for its enqueue time after the window slid.
        // Pending is already bounded by maxPending above, and a
        // queued request past the budget refuses at show time
        // without ever displaying.
        const result = this.tail.then(async (): Promise<ConfirmResult> => {
            const shownWindowStart = this.now() - this.rateWindowMs;
            this.shownAt = this.shownAt.filter((at) => at > shownWindowStart);
            if (this.shownAt.length >= this.maxPerWindow) {
                return { allowed: false, reason: "rate-limited" };
            }
            this.shownAt.push(this.now());
            try {
                return (await this.showDialog(title, detail))
                    ? { allowed: true }
                    : { allowed: false, reason: "cancelled" };
            } catch {
                return { allowed: false, reason: "dialog-error" };
            }
        });
        // Keep the chain alive regardless of this dialog's outcome.
        this.tail = result.then(
            () => undefined,
            () => undefined
        );
        this.pending.set(key, result);
        result.then((outcome) => {
            if (this.pending.get(key) === result) this.pending.delete(key);
            if (!outcome.allowed && outcome.reason === "cancelled") {
                this.recentCancels.set(cooldownKey, this.now());
                this.pruneRecentCancels();
            }
        });
        return result;
    }

    // Expired cooldown entries are dropped on every enqueue and
    // cancel, not only the next cancel: a queue that goes quiet
    // after one Cancel must not retain its entry indefinitely.
    private pruneRecentCancels(): void {
        const now = this.now();
        for (const [key, at] of this.recentCancels) {
            if (now - at >= this.cancelCooldownMs) this.recentCancels.delete(key);
        }
    }
}
