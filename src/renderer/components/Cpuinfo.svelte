<script lang="ts">
    import { onDestroy, onMount, tick } from "svelte";
    import { loadScriptOnce } from "../../lib/lazyAssetLoader.js";
    import { pollWhileVisible, stopChartsWhenHidden, type PollHandle } from "../../lib/pollWhileVisible.js";
    import { scheduleSmoothieChart, type ScheduledChart } from "../smoothieScheduler.js";

    // Minimal shapes of the lazily loaded smoothie.js objects.
    type TimeSeriesLike = { append: (time: number, value: number) => void };
    type SmoothieChartLike = {
        addTimeSeries: (series: TimeSeriesLike, options: { lineWidth: number; strokeStyle: string }) => void;
        streamTo: (canvas: HTMLElement | null, delay: number) => void;
        stop: () => void;
        render?: () => void;
    };
    const w = window;

    const isWin = w.edexAppInfo.platform === "win32";

    let ready = $state(false);
    let cpuName = $state("");
    let divide = $state(0);
    let cores = $state(0);
    let usage0 = $state("Avg. --%");
    let usage1 = $state("Avg. --%");
    let temp = $state("--°C");
    let speedMin = $state("--GHz");
    let speedMax = $state("--GHz");
    let tasks = $state("---");

    let series: TimeSeriesLike[] = [];
    let rawCharts: SmoothieChartLike[] = [];
    let charts: ScheduledChart[] = [];
    let stopChartsCleanup: (() => void) | undefined;
    let updatingCPUload = false;
    let updatingCPUspeed = false;
    let updatingCPUtasks = false;
    let loadUpdater: PollHandle | undefined;
    let tempUpdater: PollHandle | undefined;
    let speedUpdater: PollHandle | undefined;
    let tasksUpdater: PollHandle | undefined;
    let destroyed = false;
    let initRetryTimer: ReturnType<typeof setTimeout> | undefined;

    export function updateCPUload(): void {
        if (updatingCPUload) return;
        updatingCPUload = true;
        w.si
            .currentLoad()
            .then((data) => {
                const average: [number[], number[]] = [[], []];

                if (!data.cpus) return; // Prevent memleak in rare case where systeminformation takes extra time to retrieve CPU info (see github issue #216)

                data.cpus.forEach((e, i) => {
                    series[i]?.append(new Date().getTime(), e.load);

                    if (i < divide) {
                        average[0].push(e.load);
                    } else {
                        average[1].push(e.load);
                    }
                });
                average.forEach((stats, i) => {
                    if (!stats.length) return; // fallback shape: keep "Avg. --%", never NaN%
                    const avg = Math.round(stats.reduce((a, b) => a + b, 0) / stats.length);
                    if (i === 0) usage0 = `Avg. ${avg}%`;
                    else usage1 = `Avg. ${avg}%`;
                });
            })
            .finally(() => {
                updatingCPUload = false;
            });
    }
    export function updateCPUtemp(): void {
        w.si.cpuTemperature().then((data) => {
            // max: null means no temperature sensor (common on
            // macOS/VMs): keep the "--°C" placeholder instead of
            // rendering "null°C".
            temp = data.max === null || data.max === undefined ? "--°C" : `${data.max}°C`;
        });
    }
    export function updateCPUspeed(): void {
        if (updatingCPUspeed) return;
        updatingCPUspeed = true;
        w.si
            .cpuCurrentSpeed()
            .then((data) => {
                speedMin = data.avg === undefined ? "--GHz" : `${data.avg}GHz`;
                speedMax = data.max === undefined ? "--GHz" : `${data.max}GHz`;
            })
            .finally(() => {
                updatingCPUspeed = false;
            });
    }
    export function updateCPUtasks(): void {
        if (updatingCPUtasks) return;
        updatingCPUtasks = true;
        w.si
            .processesCount()
            .then((data) => {
                tasks = data.all === undefined ? "---" : `${data.all}`;
            })
            .finally(() => {
                updatingCPUtasks = false;
            });
    }

    onMount(() => {
        // Smoothie loads lazily at first chart use, not before
        // first paint; cpu() is async anyway, so this is free.
        // A timed-out cpu() answers the proxy fallback (cores: 0);
        // building on it pins divide/series at 0 for the session,
        // so wait for a real core count instead.
        const loadCpu = async (): Promise<{ cores: number; manufacturer: string; brand: string }> => {
            let data = await w.si.cpu();
            while (!data.cores && !destroyed) {
                await new Promise((resolve) => setTimeout(resolve, 2000));
                data = await w.si.cpu();
            }
            return data;
        };
        // One loadCpu loop shared by retries: a smoothie failure
        // must not stack another cpu() poller per attempt. The
        // loader evicts failed scripts, so retry re-fetches.
        const cpuReady = loadCpu();
        // ready only renders the canvases the charts attach to;
        // built is the retry latch. Setting the latch at ready
        // meant a chart-construction failure after it never
        // retried and left a half-built panel for the session.
        let built = false;
        let building = false;
        const rollback = (): void => {
            loadUpdater?.clear();
            tempUpdater?.clear();
            speedUpdater?.clear();
            tasksUpdater?.clear();
            loadUpdater = tempUpdater = speedUpdater = tasksUpdater = undefined;
            stopChartsCleanup?.();
            stopChartsCleanup = undefined;
            charts.forEach((chart) => chart.dispose());
            charts = [];
            rawCharts = [];
            series = [];
            ready = false;
        };
        const start = (): void => {
            if (building || built) return;
            building = true;
            Promise.all([cpuReady, loadScriptOnce("node_modules/smoothie/smoothie.js")]).then(async ([data]) => {
                if (destroyed) return;
                const TimeSeries = w.TimeSeries as new (options?: { resetBounds?: boolean }) => TimeSeriesLike;
                const SmoothieChart = w.SmoothieChart;
                divide = Math.max(1, Math.floor(data.cores / 2));
                cores = data.cores;

                let name = data.manufacturer + data.brand;
                name = name.slice(0, 30);
                const lastSpace = name.lastIndexOf(" ");
                if (lastSpace > 0) name = name.slice(0, lastSpace);
                cpuName = name;
                if (isWin) temp = String(data.cores);
                ready = true;
                await tick();
                if (destroyed) return;

                const chartCount = data.cores > divide ? 2 : 1;
                for (let i = 0; i < chartCount; i++) {
                    rawCharts.push(
                        new SmoothieChart({
                            limitFPS: 15,
                            responsive: true,
                            millisPerPixel: 50,
                            grid: {
                                fillStyle: "transparent",
                                strokeStyle: "transparent",
                                verticalSections: 0,
                                borderVisible: false,
                            },
                            labels: {
                                disabled: true,
                            },
                            yRangeFunction: () => {
                                return { min: 0, max: 100 };
                            },
                        })
                    );
                }

                for (let i = 0; i < data.cores; i++) {
                    // yRangeFunction pins 0-100, so bounds are never
                    // read: resetBounds:false drops one interval per core.
                    series.push(new TimeSeries({ resetBounds: false }));

                    const serie = series[i] as TimeSeriesLike;
                    const options = {
                        lineWidth: 1.7,
                        strokeStyle: `rgb(${w.theme.r},${w.theme.g},${w.theme.b})`,
                    };

                    if (i < divide) {
                        (rawCharts[0] as SmoothieChartLike).addTimeSeries(serie, options);
                    } else {
                        (rawCharts[1] as SmoothieChartLike).addTimeSeries(serie, options);
                    }
                }

                for (let i = 0; i < chartCount; i++) {
                    charts.push(
                        scheduleSmoothieChart(
                            rawCharts[i] as SmoothieChartLike,
                            document.getElementById(`mod_cpuinfo_canvas_${i}`),
                            500
                        )
                    );
                }
                stopChartsCleanup = stopChartsWhenHidden(charts);

                updatingCPUload = false;
                updateCPUload();
                if (!isWin) {
                    updateCPUtemp();
                }
                updatingCPUspeed = false;
                updateCPUspeed();
                updatingCPUtasks = false;
                updateCPUtasks();
                loadUpdater = pollWhileVisible(() => {
                    updateCPUload();
                }, 1000);
                if (!isWin) {
                    tempUpdater = pollWhileVisible(() => {
                        updateCPUtemp();
                    }, 5000);
                }
                // Speed label at 2s; the load chart above
                // stays 1s. Matches the main poll schedule.
                speedUpdater = pollWhileVisible(() => {
                    updateCPUspeed();
                }, 2000);
                tasksUpdater = pollWhileVisible(() => {
                    updateCPUtasks();
                }, 5000);
                // Construction complete: only now latch built.
                built = true;
            }).catch((err: unknown) => {
                // No unhandled rejection, no dead panel: roll the
                // partial build back and retry until it lands.
                console.warn("Cpuinfo: init failed, retrying", err);
                if (!built) rollback();
                if (!destroyed && !built) initRetryTimer = setTimeout(start, 2000);
            }).finally(() => {
                building = false;
            });
        };
        start();
    });

    onDestroy(() => {
        destroyed = true;
        clearTimeout(initRetryTimer);
        loadUpdater?.clear();
        tempUpdater?.clear();
        speedUpdater?.clear();
        tasksUpdater?.clear();
        stopChartsCleanup?.();
        charts.forEach((chart) => chart.dispose());
    });
</script>

<!-- svelte-ignore a11y_no_interactive_element_to_noninteractive_role -->
<div id="mod_cpuinfo" role="region" aria-label="CPU usage" aria-busy={!ready}>{#if ready}<div id="mod_cpuinfo_innercontainer"><h1 role="presentation">CPU USAGE<i title={cpuName}>{cpuName}</i></h1><div><h1 role="presentation">{"# "}<em>1</em>{" - "}<em>{divide}</em><br /><i id="mod_cpuinfo_usagecounter0">{usage0}</i></h1><canvas id="mod_cpuinfo_canvas_0" height="60" role="img" aria-label="CPU usage chart, cores 1 to {divide}"></canvas></div>{#if cores > divide}<div><h1 role="presentation">{"# "}<em>{divide + 1}</em>{" - "}<em>{cores}</em><br /><i id="mod_cpuinfo_usagecounter1">{usage1}</i></h1><canvas id="mod_cpuinfo_canvas_1" height="60" role="img" aria-label="CPU usage chart, cores {divide + 1} to {cores}"></canvas></div>{/if}<div><div><h1 role="presentation">{isWin ? "CORES" : "TEMP"}<br /><i id="mod_cpuinfo_temp">{temp}</i></h1></div><div><h1 role="presentation">SPD<br /><i id="mod_cpuinfo_speed_min">{speedMin}</i></h1></div><div><h1 role="presentation">MAX<br /><i id="mod_cpuinfo_speed_max">{speedMax}</i></h1></div><div><h1 role="presentation">TASKS<br /><i id="mod_cpuinfo_tasks">{tasks}</i></h1></div></div></div>{:else}<div id="mod_cpuinfo_innercontainer"><h1 role="presentation">CPU USAGE<i>--</i></h1><div role="status">--</div></div>{/if}</div>
