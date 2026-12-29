// Consecutive-failure counter for polled panels: a transient
// miss keeps the last frame, but a persistent failure must not
// leave stale values on screen forever. fail() reports true
// once the threshold is reached (and on every failure after),
// so the panel can swap to its unavailable placeholder;
// succeed() resets the streak.
export class ConsecutiveFailures {
    private count = 0;

    constructor(private readonly threshold = 3) {}

    fail(): boolean {
        this.count++;
        return this.count >= this.threshold;
    }

    succeed(): void {
        this.count = 0;
    }
}
