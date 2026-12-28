<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

    // Child order is load-bearing (positional CSS selectors).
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

    // aria-busy until the first uptime+battery attempts settle
    // (placeholders "--" are not data yet).
    let loaded = $state(false);
    let year = $state("--");
    let monthDay = $state("--");
    let uptimeHtml = $state("--");
    let power = $state("--");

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

        // Exact ms to next midnight: an hours/minutes-only
        // delay hits 0 for the whole 23:59 minute and busy-loops.
        const nextDay = new Date(time);
        nextDay.setHours(24, 0, 0, 0);
        if (dateTimer !== undefined) clearTimeout(dateTimer);
        dateTimer = setTimeout(() => {
            updateDate();
        }, nextDay.getTime() - time.getTime());
    }

    export async function updateUptime(): Promise<void> {
        let rawUptime: number;
        try {
            rawUptime = await window.edex.app.getUptime();
        } catch {
            return; // keep the "--" placeholder; next poll retries
        }
        // hours/minutes become zero-padded strings below.
        const uptime = {
            raw: Math.floor(rawUptime),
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

    export function updateBattery(): Promise<void> {
        return window.si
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
            })
            .catch(() => {
                // keep the "--" placeholder; next poll retries
            });
    }

    updateDate();

    onMount(() => {
        void Promise.allSettled([updateUptime(), updateBattery()]).then(() => {
            loaded = true;
        });
        uptimeUpdater = pollWhileVisible(() => {
            void updateUptime();
        }, 60000);
        // Battery percent moves slowly; 15s matches the
        // main-side aggregated poll schedule.
        batteryUpdater = pollWhileVisible(() => {
            void updateBattery();
        }, 15000);
    });
    onDestroy(() => {
        uptimeUpdater?.clear();
        batteryUpdater?.clear();
        if (dateTimer !== undefined) clearTimeout(dateTimer);
    });
</script>

<div id="mod_sysinfo" role="region" aria-label="System information" aria-busy={!loaded}><div><h1 role="presentation">{year}</h1><h2 role="presentation" title={monthDay}>{monthDay}</h2></div><div><h1 role="presentation">UPTIME</h1><h2 role="presentation" title={uptimeHtml.replace(/<[^>]*>/g, "")}>{@html uptimeHtml}</h2></div><div><h1 role="presentation">TYPE</h1><h2 role="presentation" title={os}>{os}</h2></div><div><h1 role="presentation">POWER</h1><h2 role="presentation" title={power}>{power}</h2></div></div>
