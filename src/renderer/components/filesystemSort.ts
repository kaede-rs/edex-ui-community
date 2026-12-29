// Entry ordering for filesystem listings, split from
// filesystemState: pure category-then-name sort (frame-
// sliced past 4096 entries) plus the shared frame yield.
import type { FsEntry } from "./filesystemRows.js";

// Reused across listings: constructing Intl objects per
// comparison (name sort) dominated large dirs. Default locale,
// matching localeCompare().
const NAME_COLLATOR = new Intl.Collator();

// Frame yield for sliced DOM work (20000-row listings): rAF so
// slices land between paints, timer fallback where rAF is absent.
export const nextFrame = (): Promise<void> =>
    new Promise((resolve) => {
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
        else setTimeout(resolve, 0);
    });

const ENTRY_ORDERING: Record<string, number> = { dir: 0, symlink: 1, file: 2, other: 3 };

// Category-then-name sort, frame-sliced past 4096 entries: a sync
// Intl.Collator sort of 20000 blocked the renderer ~25ms (measured);
// sorted 2048-runs merged pairwise on the same 8ms budget cap the
// block at one slice, order identical (stable, left run wins ties).
export async function sortEntriesSliced(entries: FsEntry[]): Promise<FsEntry[]> {
    const compare = (a: FsEntry, b: FsEntry): number =>
        ENTRY_ORDERING[a.category as string]! - ENTRY_ORDERING[b.category as string]! ||
        NAME_COLLATOR.compare(a.name, b.name);
    if (entries.length <= 4096) {
        entries.sort(compare);
        return entries;
    }
    let sliceStart = performance.now();
    const maybeYield = async (): Promise<void> => {
        if (performance.now() - sliceStart < 8) return;
        await nextFrame();
        sliceStart = performance.now();
    };
    let runs: FsEntry[][] = [];
    for (let i = 0; i < entries.length; i += 2048) {
        const run = entries.slice(i, i + 2048);
        run.sort(compare);
        runs.push(run);
        await maybeYield();
    }
    while (runs.length > 1) {
        const next: FsEntry[][] = [];
        for (let i = 0; i < runs.length; i += 2) {
            const left = runs[i] as FsEntry[];
            const right = runs[i + 1];
            if (!right) {
                next.push(left);
                continue;
            }
            const out = new Array<FsEntry>(left.length + right.length);
            let x = 0;
            let y = 0;
            let k = 0;
            while (x < left.length && y < right.length) {
                out[k++] =
                    compare(left[x] as FsEntry, right[y] as FsEntry) <= 0
                        ? (left[x++] as FsEntry)
                        : (right[y++] as FsEntry);
                if (k % 512 === 0) await maybeYield();
            }
            while (x < left.length) out[k++] = left[x++] as FsEntry;
            while (y < right.length) out[k++] = right[y++] as FsEntry;
            next.push(out);
        }
        runs = next;
    }
    return runs[0] as FsEntry[];
}
