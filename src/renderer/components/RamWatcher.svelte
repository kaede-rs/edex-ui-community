<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";
    import { ConsecutiveFailures } from "../failureCounter.js";

    const BYTES_PER_GIBIBYTE = 1073741824;

    // Points are assigned active/available/free by shuffled
    // rank; the shuffle is applied to indices, class is state.
    const POINT_COUNT = 440;

    const rankOf: number[] = Array.from({ length: POINT_COUNT }, (_, i) => i);
    shuffleArray(rankOf);
    // rankOf[pointIndex] = position in the shuffled order.
    const shuffledOrder: number[] = [];
    rankOf.forEach((pointIndex, rank) => {
        shuffledOrder[pointIndex] = rank;
    });

    // Point classes derive from two threshold counts instead of a
    // 440-entry $state array replaced every poll: same class
    // strings in the DOM, no deep-proxy array churn.
    let activeCount = $state(0);
    let availableCount = $state(0);
    let loaded = $state(false);
    let failed = $state(false);
    let infoText = $state("USING -- OUT OF -- GiB");
    let swapPercent = $state(0);
    let swapText = $state("-- GiB");

    let currentlyUpdating = false;
    let infoUpdater: PollHandle | undefined;
    const failures = new ConsecutiveFailures();

    // First failure before any frame, or the third in a row
    // after one: show UNAVAILABLE instead of placeholders or
    // stale values. Earlier misses keep the last frame.
    function noteFailure(): void {
        failed = true;
        if (!loaded || failures.fail()) {
            loaded = false;
            infoText = "UNAVAILABLE";
            swapText = "-- GiB";
        }
    }

    function shuffleArray(array: number[]): void {
        for (let i = array.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [array[i], array[j]] = [array[j] as number, array[i] as number];
        }
    }

    export function updateInfo(): void {
        if (currentlyUpdating) return;
        currentlyUpdating = true;
        window.si
            .mem()
            .then(
                (data: {
                    free: number;
                    used: number;
                    total: number;
                    active: number;
                    available: number;
                    swapused: number;
                    swaptotal: number;
                }) => {
                    // total: 0 is the proxy fallback shape; keep the
                    // previous frame instead of NaN point counts.
                    if (!data.total) {
                        // Proxy fallback shape = a failed read:
                        // clear aria-busy and show it, next poll
                        // retries (a later success restores values).
                        noteFailure();
                        currentlyUpdating = false;
                        return;
                    }
                    // free+used need not equal total (kernel
                    // accounting differs per platform): render
                    // from active/available/total and clamp the
                    // point counts instead of discarding the
                    // frame on the invariant.
                    failures.succeed();
                    const active = Math.min(440, Math.max(0, Math.round((440 * data.active) / data.total)));
                    const available = Math.min(
                        440 - active,
                        Math.max(0, Math.round((440 * (data.available - data.free)) / data.total))
                    );

                    // Update grid (thresholds; template derives
                    // each point's class from its shuffled rank)
                    loaded = true;
                    failed = false;
                    activeCount = active;
                    availableCount = available;

                    const totalGiB = Math.round((data.total / BYTES_PER_GIBIBYTE) * 10) / 10; // *10 rounds to .1 decimal
                    const usedGiB = Math.round((data.active / BYTES_PER_GIBIBYTE) * 10) / 10;
                    infoText = `USING ${usedGiB} OUT OF ${totalGiB} GiB`;

                    const usedSwap = Math.round((100 * data.swapused) / data.swaptotal);
                    swapPercent = usedSwap || 0;

                    const usedSwapGiB = Math.round((data.swapused / BYTES_PER_GIBIBYTE) * 10) / 10;
                    swapText = `${usedSwapGiB} GiB`;

                    currentlyUpdating = false;
                }
            )
            .catch(() => {
                // Read failed: clear aria-busy and show it
                // instead of holding placeholders; a loaded
                // frame stays until failures persist.
                noteFailure();
                currentlyUpdating = false;
            });
    }

    onMount(() => {
        updateInfo();
        infoUpdater = pollWhileVisible(() => {
            updateInfo();
        }, 2000);
    });
    onDestroy(() => {
        infoUpdater?.clear();
    });
</script>

<div id="mod_ramwatcher" aria-busy={!loaded && !failed}><div id="mod_ramwatcher_inner"><h2>MEMORY<i id="mod_ramwatcher_info">{infoText}</i></h2><div id="mod_ramwatcher_pointmap" aria-hidden="true">{#each shuffledOrder as rank, i (i)}<div class={rank < activeCount ? "mod_ramwatcher_point active" : rank < activeCount + availableCount ? "mod_ramwatcher_point available" : "mod_ramwatcher_point free"}></div>{/each}</div><div id="mod_ramwatcher_swapcontainer"><h3>SWAP</h3><progress id="mod_ramwatcher_swapbar" max="100" value={loaded ? swapPercent : undefined} aria-label="Swap usage" aria-valuetext={loaded ? `${swapPercent}% (${swapText})` : failed ? "Unavailable" : "Loading"}></progress><p id="mod_ramwatcher_swaptext">{swapText}</p></div></div></div>
