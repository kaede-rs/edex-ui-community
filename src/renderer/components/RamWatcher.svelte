<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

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
                        failed = true;
                        if (!loaded) infoText = "UNAVAILABLE";
                        currentlyUpdating = false;
                        return;
                    }
                    if (data.free + data.used !== data.total) throw new Error("RAM Watcher Error: Bad memory values");

                    const active = Math.round((440 * data.active) / data.total);
                    const available = Math.round((440 * (data.available - data.free)) / data.total);

                    // Update grid (thresholds; template derives
                    // each point's class from its shuffled rank)
                    loaded = true;
                    failed = false;
                    activeCount = active;
                    availableCount = available;

                    const totalGiB = Math.round((data.total / 1073742000) * 10) / 10; // 1073742000 bytes = 1 Gibibyte (GiB), the *10 is to round to .1 decimal
                    const usedGiB = Math.round((data.active / 1073742000) * 10) / 10;
                    infoText = `USING ${usedGiB} OUT OF ${totalGiB} GiB`;

                    const usedSwap = Math.round((100 * data.swapused) / data.swaptotal);
                    swapPercent = usedSwap || 0;

                    const usedSwapGiB = Math.round((data.swapused / 1073742000) * 10) / 10;
                    swapText = `${usedSwapGiB} GiB`;

                    currentlyUpdating = false;
                }
            )
            .catch(() => {
                // Read failed (incl. bad-values throw above):
                // clear aria-busy and show it instead of holding
                // placeholders (a loaded frame stays); next poll retries.
                failed = true;
                if (!loaded) infoText = "UNAVAILABLE";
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

<div id="mod_ramwatcher" role="region" aria-label="Memory" aria-busy={!loaded && !failed}><div id="mod_ramwatcher_inner"><h1>MEMORY<i id="mod_ramwatcher_info">{infoText}</i></h1><div id="mod_ramwatcher_pointmap" aria-hidden="true">{#each shuffledOrder as rank, i (i)}<div class={rank < activeCount ? "mod_ramwatcher_point active" : rank < activeCount + availableCount ? "mod_ramwatcher_point available" : "mod_ramwatcher_point free"}></div>{/each}</div><div id="mod_ramwatcher_swapcontainer"><h1>SWAP</h1><progress id="mod_ramwatcher_swapbar" max="100" value={loaded ? swapPercent : undefined} aria-label="Swap usage" aria-valuetext={loaded ? `${swapPercent}% (${swapText})` : failed ? "Unavailable" : "Loading"}></progress><h3 id="mod_ramwatcher_swaptext">{swapText}</h3></div></div></div>
