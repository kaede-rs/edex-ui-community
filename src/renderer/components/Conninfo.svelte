<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { formatNetworkBytes } from "../../lib/formatBytes.js";
    import { loadScriptOnce } from "../../lib/lazyAssetLoader.js";
    import { pollWhileVisible, stopChartsWhenHidden, type PollHandle } from "../../lib/pollWhileVisible.js";
    import { subscribeSecondTicker } from "../secondTicker.js";
    import { ConsecutiveFailures } from "../failureCounter.js";
    import {
        scheduleSmoothieChart,
        type ScheduledChart,
        type SmoothieChartLike,
        type SmoothieTimeSeriesLike,
    } from "../smoothieScheduler.js";

    type ChartOptions = {
        limitFPS: number;
        responsive: boolean;
        millisPerPixel: number;
        interpolation: string;
        grid: {
            millisPerLine: number;
            fillStyle: string;
            strokeStyle: string;
            verticalSections: number;
            borderVisible: boolean;
        };
        labels: { fontSize: number; fillStyle: string; precision: number };
        minValue?: number;
        maxValue?: number;
    };
    type NetworkStat = { tx_sec: number; rx_sec: number; tx_bytes: number; rx_bytes: number };
    const w = window;

    // networkStats reports bytes/sec; the chart/labels show Mb/s.
    const BYTES_PER_MEGABIT = 125000;

    // Placeholders, not fake zeros: aria-busy until the first
    // update lands (same pattern as Netstat).
    let current = $state("-- / --");
    let total = $state("-- OUT, -- IN");
    let loaded = $state(false);
    let offline = $state(false);
    let failed = $state(false);


    let series: SmoothieTimeSeriesLike[] = [];
    let charts: ScheduledChart[] = [];
    let stopChartsCleanup: (() => void) | undefined;
    let infoUpdater: PollHandle | undefined;
    const failures = new ConsecutiveFailures();
    let destroyed = false;

    // Persistent stats failure swaps the stale rates for the
    // unavailable readout; a transient miss keeps the frame.
    function noteFailure(): void {
        failed = true;
        if (!loaded || failures.fail()) {
            current = "UNAVAILABLE";
            total = "-- OUT, -- IN";
        }
        loaded = true;
    }
    let initRetryTimer: ReturnType<typeof setTimeout> | undefined;

    function initCharts(): void {
        const TimeSeries = w.TimeSeries;
        const SmoothieChart = w.SmoothieChart;

        const chartOptions: ChartOptions[] = [
            {
                limitFPS: 15,
                responsive: true,
                millisPerPixel: 70,
                interpolation: "linear",
                grid: {
                    millisPerLine: 5000,
                    fillStyle: "transparent",
                    strokeStyle: `rgba(${w.theme.r},${w.theme.g},${w.theme.b},0.4)`,
                    verticalSections: 3,
                    borderVisible: false,
                },
                labels: {
                    fontSize: 10,
                    fillStyle: `rgb(${w.theme.r},${w.theme.g},${w.theme.b})`,
                    precision: 2,
                },
            },
        ];
        chartOptions.push(Object.assign({}, chartOptions[0])); // Deep copy object, see http://jsben.ch/bWfk9
        (chartOptions[0] as ChartOptions).minValue = 0;
        (chartOptions[1] as ChartOptions).maxValue = 0;

        series = [new TimeSeries(), new TimeSeries()];
        const rawCharts = [
            new SmoothieChart(chartOptions[0] as ChartOptions),
            new SmoothieChart(chartOptions[1] as ChartOptions),
        ] as SmoothieChartLike[];

        (rawCharts[0] as SmoothieChartLike).addTimeSeries(series[0] as SmoothieTimeSeriesLike, {
            lineWidth: 1.7,
            strokeStyle: `rgb(${w.theme.r},${w.theme.g},${w.theme.b})`,
        });
        (rawCharts[1] as SmoothieChartLike).addTimeSeries(series[1] as SmoothieTimeSeriesLike, {
            lineWidth: 1.7,
            strokeStyle: `rgb(${w.theme.r},${w.theme.g},${w.theme.b})`,
        });

        charts = [
            scheduleSmoothieChart(rawCharts[0] as SmoothieChartLike, document.getElementById("mod_conninfo_canvas_top"), 1000),
            scheduleSmoothieChart(rawCharts[1] as SmoothieChartLike, document.getElementById("mod_conninfo_canvas_bottom"), 1000),
        ];
        stopChartsCleanup = stopChartsWhenHidden(charts);

        failed = false;
        updateInfo();
        infoUpdater = subscribeSecondTicker(() => {
            updateInfo();
        });
    }

    export function updateInfo(): void {
        if (!series.length) return;
        const time = new Date().getTime();

        if (w.mods.netstat.offline || w.mods.netstat.iface === null) {
            (series[0] as SmoothieTimeSeriesLike).append(time, 0);
            (series[1] as SmoothieTimeSeriesLike).append(time, 0);
            offline = true;
            failed = false;
            failures.succeed();
            loaded = true;
            return;
        } else {
            offline = false;
            w.si.networkStats(w.mods.netstat.iface).then((data) => {
                if (destroyed) return;
                const series0 = series[0] as SmoothieTimeSeriesLike;
                const series1 = series[1] as SmoothieTimeSeriesLike;
                const stat = data[0] as NetworkStat | undefined;
                if (!stat || typeof stat.tx_sec !== "number") {
                    // Empty/fallback shape is a failed read,
                    // not a success that freezes the old rates.
                    noteFailure();
                    return;
                }
                loaded = true;
                failed = false;
                failures.succeed();
                const max0 = series0.maxValue;
                const max1 = -series1.minValue;
                if (max0 > max1) {
                    series1.minValue = -max0;
                } else if (max1 > max0) {
                    series0.maxValue = max1;
                }

                series0.append(time, stat.tx_sec / BYTES_PER_MEGABIT);
                series1.append(time, -stat.rx_sec / BYTES_PER_MEGABIT);

                total = `${formatNetworkBytes(stat.tx_bytes)} OUT, ${formatNetworkBytes(stat.rx_bytes)} IN`.toUpperCase();
                current =
                    "UP " +
                    parseFloat(String(stat.tx_sec / BYTES_PER_MEGABIT)).toFixed(2) +
                    " DOWN " +
                    parseFloat(String(stat.rx_sec / BYTES_PER_MEGABIT)).toFixed(2);
            }).catch(() => {
                // Stats failed: clear aria-busy and say so in the
                // readout instead of spinning on placeholders;
                // the next 1s poll retries and restores values.
                if (destroyed) return;
                noteFailure();
            });
        }
    }

    onMount(() => {
        // Loader evicts failed scripts, so retry re-fetches; no
        // unhandled rejection and no permanently blank panel.
        const start = (): void => {
            loadScriptOnce("node_modules/smoothie/smoothie.js")
                .then(() => {
                    if (!destroyed && charts.length === 0) initCharts();
                })
                .catch((err: unknown) => {
                    console.warn("Conninfo: smoothie load failed, retrying", err);
                    loaded = true;
                    failed = true;
                    current = "UNAVAILABLE";
                    if (!destroyed) initRetryTimer = setTimeout(start, 2000);
                });
        };
        start();
    });

    onDestroy(() => {
        destroyed = true;
        clearTimeout(initRetryTimer);
        infoUpdater?.clear();
        stopChartsCleanup?.();
        charts.forEach((chart) => chart.dispose());
    });
</script>

<!-- svelte-ignore a11y_no_interactive_element_to_noninteractive_role -->
<!-- svelte-ignore a11y_hidden -->
<div id="mod_conninfo" aria-busy={!loaded && !failed} class={offline ? "offline" : ""}><div id="mod_conninfo_innercontainer"><h2>NETWORK TRAFFIC<i>{current}</i></h2><h3>TOTAL<i>{total}</i></h3><canvas id="mod_conninfo_canvas_top" role="img" aria-label="Network upload chart"></canvas><canvas id="mod_conninfo_canvas_bottom" role="img" aria-label="Network download chart"></canvas><p aria-hidden={!offline}>OFFLINE</p></div></div>
