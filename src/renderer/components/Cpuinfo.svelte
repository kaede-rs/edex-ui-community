<script lang="ts">
    import { onDestroy, onMount, tick } from "svelte";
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
    const w = window;

    const isWin = w.edexAppInfo.platform === "win32";

    let ready = $state(false);
    // Persistent init failure (cpu() fallback/rejection or
    // smoothie load) shows UNAVAILABLE instead of the loading
    // placeholder forever; retries continue behind it and a
    // later success clears it.
    let failed = $state(false);
    let cpuName = $state("");
    // Untruncated name for the title tooltip: the visible
    // text is cut to 30 chars at a word boundary.
    let cpuNameFull = $state("");
    let divide = $state(0);
    let cores = $state(0);
    let usage0 = $state("Avg. --%");
    let usage1 = $state("Avg. --%");
    let temp = $state("--°C");
    let speedMin = $state("--GHz");
    let speedMax = $state("--GHz");
    let tasks = $state("---");

    let series: SmoothieTimeSeriesLike[] = [];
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
    // Per-readout streaks: persistent failure swaps stale
    // values for the placeholders, transient misses keep them.
    const loadFailures = new ConsecutiveFailures();
    const tempFailures = new ConsecutiveFailures();
    const speedFailures = new ConsecutiveFailures();
    const tasksFailures = new ConsecutiveFailures();

    export function updateCPUload(): void {
        if (updatingCPUload) return;
        updatingCPUload = true;
        w.si
            .currentLoad()
            .then((data) => {
                const average: [number[], number[]] = [[], []];

                if (!data.cpus) {
                    // Fallback shape = failed read (also the
                    // memleak guard of issue #216: no series
                    // appends without a cpu list).
                    if (loadFailures.fail()) {
                        usage0 = "Avg. --%";
                        usage1 = "Avg. --%";
                    }
                    return;
                }
                loadFailures.succeed();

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
            .catch(() => {
                if (loadFailures.fail()) {
                    usage0 = "Avg. --%";
                    usage1 = "Avg. --%";
                }
            })
            .finally(() => {
                updatingCPUload = false;
            });
    }
    export function updateCPUtemp(): void {
        w.si.cpuTemperature().then((data) => {
            tempFailures.succeed();
            // max: null means no temperature sensor (common on
            // macOS/VMs): keep the "--°C" placeholder instead of
            // rendering "null°C".
            temp = data.max === null || data.max === undefined ? "--°C" : `${data.max}°C`;
        }).catch(() => {
            if (tempFailures.fail()) temp = "--°C";
        });
    }
    export function updateCPUspeed(): void {
        if (updatingCPUspeed) return;
        updatingCPUspeed = true;
        w.si
            .cpuCurrentSpeed()
            .then((data) => {
                speedFailures.succeed();
                speedMin = data.avg === undefined ? "--GHz" : `${data.avg}GHz`;
                speedMax = data.max === undefined ? "--GHz" : `${data.max}GHz`;
            })
            .catch(() => {
                if (speedFailures.fail()) {
                    speedMin = "--GHz";
                    speedMax = "--GHz";
                }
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
                tasksFailures.succeed();
                tasks = data.all === undefined ? "---" : `${data.all}`;
            })
            .catch(() => {
                if (tasksFailures.fail()) tasks = "---";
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
            let failures = 0;
            for (;;) {
                try {
                    const data = await w.si.cpu();
                    if (data.cores || destroyed) return data;
                } catch {
                    // Rejection retries like the cores:0 fallback;
                    // a rejected shared promise would wedge every
                    // start() retry on the same failure.
                }
                failures++;
                if (failures >= 3) failed = true;
                await new Promise((resolve) => setTimeout(resolve, 2000));
                if (destroyed) return { cores: 0, manufacturer: "", brand: "" };
            }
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
        let initFailures = 0;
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
                const TimeSeries = w.TimeSeries;
                const SmoothieChart = w.SmoothieChart;
                divide = Math.max(1, Math.floor(data.cores / 2));
                cores = data.cores;

                cpuNameFull = data.manufacturer + data.brand;
                let name = cpuNameFull.slice(0, 30);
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

                    const serie = series[i] as SmoothieTimeSeriesLike;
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
                loadUpdater = subscribeSecondTicker(() => {
                    updateCPUload();
                });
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
                failed = false;
            }).catch((err: unknown) => {
                // No unhandled rejection, no dead panel: roll the
                // partial build back and retry until it lands.
                console.warn("Cpuinfo: init failed, retrying", err);
                initFailures++;
                if (initFailures >= 3) failed = true;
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
<div id="mod_cpuinfo" aria-busy={!ready && !failed}>{#if ready}<div id="mod_cpuinfo_innercontainer"><h2>CPU USAGE<i title={cpuNameFull}>{cpuName}</i></h2><div><h3>{"# "}<em>1</em>{" - "}<em>{divide}</em><br /><i id="mod_cpuinfo_usagecounter0">{usage0}</i></h3><canvas id="mod_cpuinfo_canvas_0" height="60" role="img" aria-label="CPU usage chart, cores 1 to {divide}"></canvas></div>{#if cores > divide}<div><h3>{"# "}<em>{divide + 1}</em>{" - "}<em>{cores}</em><br /><i id="mod_cpuinfo_usagecounter1">{usage1}</i></h3><canvas id="mod_cpuinfo_canvas_1" height="60" role="img" aria-label="CPU usage chart, cores {divide + 1} to {cores}"></canvas></div>{/if}<div><div><h3>{isWin ? "CORES" : "TEMP"}<br /><i id="mod_cpuinfo_temp">{temp}</i></h3></div><div><h3>SPD<br /><i id="mod_cpuinfo_speed_min">{speedMin}</i></h3></div><div><h3>MAX<br /><i id="mod_cpuinfo_speed_max">{speedMax}</i></h3></div><div><h3>TASKS<br /><i id="mod_cpuinfo_tasks">{tasks}</i></h3></div></div></div>{:else}<div id="mod_cpuinfo_innercontainer"><h2>CPU USAGE<i>--</i></h2><div role="status">{failed ? "UNAVAILABLE" : "--"}</div></div>{/if}</div>
