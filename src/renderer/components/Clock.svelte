<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import type { PollHandle } from "../../lib/pollWhileVisible.js";
    import { subscribeSecondTicker } from "../secondTicker.js";

    // The tick only replaces `now`; digit markup derives from it.
    // Digits render as per-character spans updated as text nodes
    // in place — the old HTML string re-parsed the whole
    // heading every second. Instance API stays for parity callers.
    const twelveHours = window.settings.clockHours === 12;

    let now = $state.raw(new Date());
    let updater: PollHandle | undefined;

    const timeParts = $derived.by(() => {
        const array: [number, number, number] = [now.getHours(), now.getMinutes(), now.getSeconds()];
        let ampm = "";

        if (twelveHours) {
            ampm = array[0] >= 12 ? "PM" : "AM";
            if (array[0] > 12) array[0] = array[0] - 12;
            if (array[0] === 0) array[0] = 12;
        }

        const parts = array.map((e) => String(e).padStart(2, "0"));
        const timeText = `${parts[0]}:${parts[1]}:${parts[2]}${ampm ? ` ${ampm}` : ""}`;
        return { chars: timeText.slice(0, 8).split(""), ampm, timeText };
    });
    const chars = $derived(timeParts.chars);
    const ampm = $derived(timeParts.ampm);
    const timeText = $derived(timeParts.timeText);

    export function updateClock(): void {
        now = new Date();
    }

    export function getLastTime(): Date {
        return now;
    }

    export function isTwelveHours(): boolean {
        return twelveHours;
    }

    onMount(() => {
        updater = subscribeSecondTicker(() => {
            updateClock();
        });
    });
    onDestroy(() => {
        updater?.clear();
    });
</script>

<!-- Digit spans are visual only (aria-hidden): the heading's
     aria-label carries the whole time, so AT does not read the
     clock digit by digit. -->
<div id="mod_clock" class={twelveHours ? "mod_clock_twelve" : ""}><h2 id="mod_clock_text" aria-label={`Current time ${timeText}`}>{#each chars as char, i (i)}{#if char === ":"}<em aria-hidden="true">{char}</em>{:else}<span aria-hidden="true">{char}</span>{/if}{/each}{#if ampm}<span aria-hidden="true">{ampm}</span>{/if}</h2></div>
