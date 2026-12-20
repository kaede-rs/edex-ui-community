<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

    // Svelte port of classes/sysinfo.class.ts. Markup, ids, child
    // order (positional CSS selectors) and poll cadences identical;
    // global CSS untouched.

    // See #255
    const os: string = (() => {
        switch (window.edexAppInfo.platform) {
            case "darwin":
                return "macOS";
            case "win32":
                return "win";
            default:
                return window.edexAppInfo.platform;
        }
    })();

    let year = $state("1970");
    let monthDay = $state("JAN 1");
    let uptimeHtml = $state("0:0:0");
    let power = $state("00%");

    let uptimeUpdater: PollHandle | undefined;
    let batteryUpdater: PollHandle | undefined;
    let dateTimer: ReturnType<typeof setTimeout> | undefined;

    export function updateDate(): void {
        const time = new Date();

        year = String(time.getFullYear());

        let month: number | string = time.getMonth();
        switch (month) {
            case 0:
                month = "JAN";
                break;
            case 1:
                month = "FEB";
                break;
            case 2:
                month = "MAR";
                break;
            case 3:
                month = "APR";
                break;
            case 4:
                month = "MAY";
                break;
            case 5:
                month = "JUN";
                break;
            case 6:
                month = "JUL";
                break;
            case 7:
                month = "AUG";
                break;
            case 8:
                month = "SEP";
                break;
            case 9:
                month = "OCT";
                break;
            case 10:
                month = "NOV";
                break;
            case 11:
                month = "DEC";
                break;
        }
        monthDay = month + " " + time.getDate();

        // Exact ms to next midnight. The old hours/minutes-only
        // formula hit 0 for the whole 23:59 minute (seconds
        // ignored), so updateDate rescheduled itself at 0ms in a
        // busy loop until the day actually rolled over.
        const nextDay = new Date(time);
        nextDay.setHours(24, 0, 0, 0);
        if (dateTimer !== undefined) clearTimeout(dateTimer);
        dateTimer = setTimeout(() => {
            updateDate();
        }, nextDay.getTime() - time.getTime());
    }

    export async function updateUptime(): Promise<void> {
        // hours/minutes become zero-padded strings below.
        const uptime = {
            raw: Math.floor(await window.edex.app.getUptime()),
            days: 0,
            hours: 0 as number | string,
            minutes: 0 as number | string,
        };

        uptime.days = Math.floor(uptime.raw / 86400);
        uptime.raw -= uptime.days * 86400;
        uptime.hours = Math.floor(uptime.raw / 3600);
        uptime.raw -= uptime.hours * 3600;
        uptime.minutes = Math.floor(uptime.raw / 60);

        if (uptime.hours.toString().length !== 2) uptime.hours = "0" + uptime.hours;
        if (uptime.minutes.toString().length !== 2) uptime.minutes = "0" + uptime.minutes;

        uptimeHtml =
            uptime.days +
            '<span style="opacity:0.5;">d</span>' +
            uptime.hours +
            '<span style="opacity:0.5;">:</span>' +
            uptime.minutes;
    }

    export function updateBattery(): void {
        window.si
            .battery()
            .then((bat: { hasBattery: boolean; isCharging: boolean; acConnected: boolean; percent: number }) => {
                if (bat.hasBattery) {
                    if (bat.isCharging) {
                        power = "CHARGE";
                    } else if (bat.acConnected) {
                        power = "WIRED";
                    } else {
                        power = bat.percent + "%";
                    }
                } else {
                    power = "ON";
                }
            });
    }

    // The class ran updateDate synchronously in its constructor;
    // uptime/battery were async there and stay async here.
    updateDate();

    onMount(() => {
        void updateUptime();
        uptimeUpdater = pollWhileVisible(() => {
            void updateUptime();
        }, 60000);
        updateBattery();
        // Battery percent moves slowly; 15s matches the main-side
        // aggregated poll schedule (was 3s).
        batteryUpdater = pollWhileVisible(() => {
            updateBattery();
        }, 15000);
    });
    onDestroy(() => {
        uptimeUpdater?.clear();
        batteryUpdater?.clear();
        if (dateTimer !== undefined) clearTimeout(dateTimer);
    });
</script>

<div id="mod_sysinfo"><div><h1>{year}</h1><h2>{monthDay}</h2></div><div><h1>UPTIME</h1><h2>{@html uptimeHtml}</h2></div><div><h1>TYPE</h1><h2>{os}</h2></div><div><h1>POWER</h1><h2>{power}</h2></div></div>
