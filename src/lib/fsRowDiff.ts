// Row diff plan: render() used to rebuild via innerHTML and re-run the reveal animation (30ms +
// sound per entry — 500 files took ~15s). Rows keyed by identity keep their DOM element/scroll;
// only new/changed rows animate, vanished rows are removed.

export interface FsRow {
    key: string;
    html: string;
}

export interface RowDiffPlan {
    create: string[];
    changed: string[];
    remove: string[];
    // Keys of `next`, for the caller's partial-row prune: building
    // a second 20000-entry Set there doubled this one's cost.
    nextKeys: Set<string>;
}

/**
 * @param previous key -> row HTML signature; @param next rows in display order
 * @param yieldSlice frame-slice check (true = superseded, abort with null):
 * a 20000-row plan is one ~3-12ms block, so it shares the caller's
 * slice budget instead of stacking on the rows loop's last slice.
 */
export async function planRowDiff(
    previous: Map<string, string>,
    next: ReadonlyArray<FsRow>,
    yieldSlice?: () => Promise<boolean>
): Promise<RowDiffPlan | null> {
    const create: string[] = [];
    const changed: string[] = [];
    const nextKeys = new Set<string>();
    let sinceCheck = 0;
    for (const row of next) {
        nextKeys.add(row.key);
        const prevHtml = previous.get(row.key);
        if (prevHtml === undefined) create.push(row.key);
        else if (prevHtml !== row.html) changed.push(row.key);
        if (yieldSlice && ++sinceCheck >= 1024) {
            sinceCheck = 0;
            if (await yieldSlice()) return null;
        }
    }
    const remove: string[] = [];
    for (const key of previous.keys()) {
        if (!nextKeys.has(key)) remove.push(key);
        if (yieldSlice && ++sinceCheck >= 1024) {
            sinceCheck = 0;
            if (await yieldSlice()) return null;
        }
    }
    return { create, changed, remove, nextKeys };
}
