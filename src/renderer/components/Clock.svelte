<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

    // Svelte port of classes/clock.class.ts. Markup, ids, class
    // strings and the 1s poll are identical; global CSS untouched.
    // Idiomatic-new-code example (see CONTRIBUTING): the tick only
    // replaces `now`; the digit markup is $derived from it. The
    // instance API (updateClock/getLastTime/isTwelveHours) stays
    // for parity callers.
    const twelveHours = window.settings.clockHours === 12;

    let now = $state.raw(new Date());
    let updater: PollHandle | undefined;

    const clockHtml = $derived.by(() => {
        const array: [number, number, number] = [now.getHours(), now.getMinutes(), now.getSeconds()];
        let ampm = "";

        if (twelveHours) {
            ampm = array[0] >= 12 ? "PM" : "AM";
            if (array[0] > 12) array[0] = array[0] - 12;
            if (array[0] === 0) array[0] = 12;
        }

        const parts = array.map((e) => String(e).padStart(2, "0"));
        let clockString = `${parts[0]}:${parts[1]}:${parts[2]}`;
        const chars = clockString.split("");
        clockString = "";
        chars.forEach((e) => {
            if (e === ":") clockString += "<em>" + e + "</em>";
            else clockString += "<span>" + e + "</span>";
        });

        if (twelveHours) clockString += `<span>${ampm}</span>`;

        return clockString;
    });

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
        updater = pollWhileVisible(() => {
            updateClock();
        }, 1000);
    });
    onDestroy(() => {
        updater?.clear();
    });
</script>

<div id="mod_clock" class={twelveHours ? "mod_clock_twelve" : ""}><h1 id="mod_clock_text">{@html clockHtml}</h1></div>
