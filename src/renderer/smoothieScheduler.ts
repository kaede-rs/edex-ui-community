// Shared render loop for smoothie charts. Each chart's own
// streamTo() RAF wakes at vsync (60/s) only to be gated by
// limitFPS 15 inside render(): four charts = 240 wakeups/s for
// 60 renders. One 15Hz interval renders every registered chart;
// appearance and effective frame rate are unchanged.
// Minimal shapes of the lazily loaded smoothie.js objects,
// shared by the scheduler, the chart panels and the window
// globals declaration so they cannot drift apart.
export interface SmoothieTimeSeriesLike {
    append: (time: number, value: number) => void;
    maxValue: number;
    minValue: number;
}

export interface SmoothieChartLike {
    addTimeSeries: (series: SmoothieTimeSeriesLike, options: { lineWidth: number; strokeStyle: string }) => void;
    streamTo: (canvas: HTMLElement | null, delay: number) => void;
    stop: () => void;
    start?: () => void;
    render?: () => void;
}

export interface ScheduledChart {
    start: () => void;
    stop: () => void;
    dispose: () => void;
}

type Entry = { chart: SmoothieChartLike; active: boolean; warned?: boolean };
const entries = new Set<Entry>();
let timer: ReturnType<typeof setInterval> | undefined;

// One chart throwing must not starve the others on the shared
// loop; warn once per chart, not every 67ms tick.
function renderEntry(entry: Entry): void {
    try {
        entry.chart.render?.();
    } catch (err) {
        if (!entry.warned) {
            entry.warned = true;
            console.warn("smoothie chart render failed", err);
        }
    }
}

const reducedMotion =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;

function syncTimer(): void {
    const shouldRun = !document.hidden && [...entries].some((entry) => entry.active);
    if (shouldRun && timer === undefined) {
        timer = setInterval(
            () => {
                for (const entry of entries) {
                    if (entry.active) renderEntry(entry);
                }
            },
            // 67, not 1000/15: render() gates on the same 1000/15
            // against integer-ms Date.now(), so an exactly-equal
            // interval can land 66ms after the last render, get
            // gated out, and drop a whole beat. 67 always clears
            // the gate; 14.9fps vs 15 is invisible, wakeups drop.
            // Reduced motion: 1Hz still tracks the data, no scroll.
            reducedMotion?.matches ? 1000 : 67
        );
    } else if (!shouldRun && timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
    }
}

let visibilityBound = false;

export function scheduleSmoothieChart(
    chart: SmoothieChartLike,
    canvas: HTMLElement | null,
    delay: number
): ScheduledChart {
    // streamTo binds canvas/delay and starts the chart's RAF;
    // stop() cancels that RAF immediately, leaving render()
    // for the shared loop. (Tooltip listeners go with it;
    // tooltips are disabled in both chart configs.)
    chart.streamTo(canvas, delay);
    chart.stop();
    const entry = { chart, active: true };
    entries.add(entry);
    if (!visibilityBound) {
        visibilityBound = true;
        document.addEventListener("visibilitychange", syncTimer);
        reducedMotion?.addEventListener?.("change", () => {
            if (timer !== undefined) clearInterval(timer);
            timer = undefined;
            syncTimer();
        });
    }
    syncTimer();
    renderEntry(entry);
    return {
        start: () => {
            entry.active = true;
            syncTimer();
        },
        stop: () => {
            entry.active = false;
            syncTimer();
        },
        dispose: () => {
            entries.delete(entry);
            syncTimer();
        },
    };
}
