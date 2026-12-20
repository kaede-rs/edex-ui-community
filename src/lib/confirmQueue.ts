// Serializes main-side confirm dialogs: renderer loops (writeFile/openPath/grantMount) stacking
// modals are a flooding + click-through risk. One at a time in request order; pending requests
// coalesce only when the caller supplies a contentKey identifying the exact operation (the
// detail alone is not the content: a dotfile save confirms by path, so two different saves to
// one path share a detail and one Allow must not approve both); after Cancel, identical
// requests auto-cancel within the cooldown;
// global maxPending/maxPerWindow bounds (varying detail must not defeat them); excess and
// dialog errors fail closed as Cancel. confirmDetailed distinguishes a user Cancel from a
// queue refusal (rate limit / pending cap / cooldown / dialog error) so callers need not
// report every refusal as "cancelled by user". No approval cache: the detail is not the
// approved content (a dotfile save confirms by path only), so reusing an Allow for a later
// identical-looking request would approve content the user never saw. No dialog timeout
// either: the native dialog cannot be withdrawn, so timing out would stack the next dialog
// over the still-open one and let a late Allow land on a stale request.

export interface ConfirmQueueOptions {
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

export type ConfirmRefusalReason =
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

export class ConfirmQueue {
    private readonly showDialog: (title: string, detail: string) => Promise<boolean>;
    private readonly now: () => number;
    private readonly cancelCooldownMs: number;
    private readonly maxPending: number;
    private readonly maxPerWindow: number;
    private readonly rateWindowMs: number;
    // Dialog show times inside the rate window.
    private shownAt: number[] = [];
    private readonly pending = new Map<string, Promise<ConfirmResult>>();
    private pendingSeq = 0;
    // Key -> cancel time.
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
        const detailKey = `${title}\0${detail}`;
        const key = contentKey === undefined ? `\0unique\0${++this.pendingSeq}` : `${detailKey}\0${contentKey}`;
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
        const windowStart = this.now() - this.rateWindowMs;
        this.shownAt = this.shownAt.filter((at) => at > windowStart);
        if (this.shownAt.length >= this.maxPerWindow) {
            return Promise.resolve({ allowed: false, reason: "rate-limited" });
        }
        this.shownAt.push(this.now());
        const result = this.tail.then(async (): Promise<ConfirmResult> => {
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
                // Prune expired entries so the map stays bounded
                // by distinct prompts inside one cooldown window.
                for (const [otherKey, at] of this.recentCancels) {
                    if (this.now() - at >= this.cancelCooldownMs) this.recentCancels.delete(otherKey);
                }
            }
        });
        return result;
    }
}
