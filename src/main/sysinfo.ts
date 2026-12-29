// Worker pool main side: Bun Workers run systeminformation,
// SysinfoService methods serve RPC calls, a push callback sends
// poll updates. si is imported lazily only for main-process fallback
// (panels update for 60s while respawn backs off); external to the main bundle and copied
// beside it, so its parse/load never touches startup; worker bundle carries its own copy.
import * as fs from "node:fs";
import * as os from "node:os";
import { safeParseSysinfoCall } from "../lib/sysinfoSchema.js";
import { createWorkerBackoff } from "../lib/workerBackoff.js";
import { SI_POLL_SCHEDULE, duePollEntries, diffPushValue, hasCpuTemperature } from "../lib/siPollSchedule.js";
import {
    isProcessViewType,
    processFullBundle,
    processViewsBundle,
    transformSysinfoResult,
} from "../lib/sysinfoViews.js";

// False (or a promise resolving false) = delivery failed; the
// poller resends the diff instead of waiting for the heartbeat.
type SysinfoPush = (channel: string, payload: unknown) => boolean | Promise<boolean> | void;

type SysinfoUpdate = { value: unknown; intervalMs: number };

type SysinfoLogger = Record<"info" | "warn" | "error", (...args: unknown[]) => void>;

interface SysinfoServiceOptions {
    // Test seam: replaces worker dispatch entirely (cache, dedupe,
    // views and poller still run). Receives the dispatch type,
    // including the internal "processesViews"/"processesFull" bundle requests; may
    // return the raw si shape, main transforms it fail-closed.
    // Production leaves it unset.
    execute?: (type: string, args: readonly unknown[]) => Promise<unknown>;
    // Injectable for tests; defaults to the running platform.
    // Drives poll-schedule platform exclusions (win32 cpuTemperature).
    platform?: string;
    // Boot's prefixed console logger (ctx.log); the default keeps
    // the same [level] format for tests/direct use.
    log?: SysinfoLogger;
    // Live GeoIP opt-in (settings.geoIpLookup): entries flagged
    // requiresGeoIp (networkConnections, globe pins only) poll
    // only while it returns true. Read per tick so toggling the
    // setting takes effect without a restart. Default on for
    // tests/direct use; production wires the real setting.
    geoIpLookupEnabled?: () => boolean;
}

const defaultLog: SysinfoLogger = {
    info: (...args) => console.log("[info]", ...args),
    warn: (...args) => console.warn("[warn]", ...args),
    error: (...args) => console.error("[error]", ...args),
};

interface WorkerEntry {
    id: number;
    worker: Worker;
    pending: Set<number>;
    startedAt: number;
    intentionalStop: boolean;
    stopping: boolean;
    exited: boolean;
    firstResponseLogged: boolean;
    lastPendingAt: number;
    busySince: number;
    consecutiveTimeouts: number;
}

interface QueuedRequest {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    workerId: number;
}

type SiModule = Record<string, (...args: unknown[]) => Promise<unknown>>;

export class SysinfoService {
    private readonly push: SysinfoPush;
    private readonly executeOverride: SysinfoServiceOptions["execute"];
    private readonly platform: string;
    private readonly log: SysinfoLogger;
    private readonly geoIpLookupEnabled: () => boolean;

    // At most two workers, spawned lazily on the first
    // systeminformation call; steady state is one.
    private readonly maxWorkers = Math.max(1, Math.min(2, os.cpus().length - 1));
    private static readonly REQUEST_TIMEOUT_MS = 15000;
    // Short-lived result cache + in-flight dedupe: several panels
    // poll the same data. TTLs stay below the fastest poll that
    // must look live.
    private static readonly CACHE_TTL_MS: Record<string, number> = {
        processes: 1900,
        processesTop: 1900,
        processesAggTop: 1900,
        processesCount: 4900,
        battery: 9000,
        // Static identity bounded at 1h, not Infinity, so VM resize/hotplug is eventually seen; live
        // speed uses cpuCurrentSpeed. Matches the 1h poll interval: shorter TTL would re-execute si
        // between polls for data that cannot change. No TTL exceeds this.
        cpu: 3600000,
        system: 3600000,
        chassis: 3600000,
        blockDevices: 30000,
        networkInterfaces: 30000,
        fsSize: 10000,
        currentLoad: 400,
        cpuCurrentSpeed: 900,
        cpuTemperature: 9900,
        networkStats: 900,
        networkConnections: 4900,
        mem: 1400,
    };
    // Cache is bounded: keys are method+args, args are allowlisted
    // (only networkStats takes one), so this is a belt-and-braces cap.
    private static readonly CACHE_MAX_ENTRIES = 64;
    // Workers idle-shutdown: polling stops while hidden, so after
    // 60s without a call the pool exits; the next call re-spawns
    // lazily. 10s made every brief hide/show pay spawn + si parse
    // + first exec (~700ms of stale panels); a minute of one idle
    // worker is cheaper than that respawn on every return.
    private static readonly WORKER_IDLE_MS = 60000;
    // Minimum tick gap: an overrun tick makes the next overdue and a 0ms timer chains ticks
    // back-to-back, saturating the worker. 100ms bounds overload to 10/s with at most 100ms
    // staleness; normal grid delay unaffected. Event-driven refreshes still tick immediately.
    private static readonly POLL_MIN_DELAY_MS = 100;

    private readonly workers = new Map<number, WorkerEntry>();
    private readonly queue = new Map<number, QueuedRequest>();
    private readonly cache = new Map<string, { expires: number; value: unknown }>();
    // Process-view transforms memoized per cached value identity,
    // so a cache hit does not re-sort/re-aggregate the full list
    // per view call. WeakMap so expired values take their
    // views with them. Callers get the same object back; it only
    // crosses RPC by structured clone, never mutated in main.
    private readonly transformMemo = new WeakMap<object, Map<string, unknown>>();
    private readonly inflight = new Map<string, Promise<unknown>>();
    private requestID = 0;
    private workerSeq = 0;
    private siExecutions = 0;
    private siInvokes = 0;
    private siPushes = 0;
    private lastCallAt = Date.now();
    // Respawn backoff/fallback: a startup-crashing worker must not spawn-loop; after repeated rapid
    // exits the pool cools down and dispatch runs si in main. Idle stops are per-worker.
    private readonly backoff = createWorkerBackoff();
    private respawnTimer: NodeJS.Timeout | null = null;
    private retireTimer: NodeJS.Timeout | null = null;
    private statsTimer: NodeJS.Timeout | null = null;
    private siFallback: Promise<SiModule> | null = null;
    // Resolved fallback module + whether its persistent win32
    // powershell.exe is started, so dispose/respawn can release it.
    private siFallbackModule: SiModule | null = null;
    private fallbackPowerShellStarted = false;
    // Fallback calls currently running against that powershell.exe.
    // Release (worker respawn/dispose) must wait for the count to
    // reach zero: releasing mid-call kills the shell under a
    // running si command.
    private fallbackInFlight = 0;
    // Rejecters for fallback calls awaiting their result, so
    // dispose settles them instead of leaving callers (and the
    // dedupe entry) hanging on a hung si call.
    private readonly fallbackPending = new Set<(err: Error) => void>();
    private fallbackReleasePending = false;
    private fallbackDrainWaiters: Array<() => void> = [];
    private disposePromise: Promise<void> | null = null;
    // Abnormal terminations (watchdog/onerror) since the last
    // successful worker response. Backoff alone resets on a
    // long-lived worker, so a worker that hangs/crashes after
    // >5s uptime respawned forever, orphaning a powershell.exe
    // per cycle on win32; 3 in a row cools the pool down to
    // main-process fallback for 60s instead.
    private abnormalTerminations = 0;
    private abnormalCooldownUntil = 0;
    private disposed = false;

    private poller = {
        subscribed: false,
        active: false,
        iface: null as string | null,
        timer: null as NodeJS.Timeout | null,
        lastRunAt: new Map<string, number>(),
        // Learned exclusions (cpuTemperature on a sensorless
        // machine): polling stops, direct calls answer the empty
        // shape without spawning si again.
        excludedTypes: new Set<string>(),
        lastPushedValue: new Map<string, unknown>(),
        lastPushedAt: new Map<string, number>(),
        ticking: false,
        pushRetryTimer: null as NodeJS.Timeout | null,
        pushRetryPayload: null as Record<string, SysinfoUpdate> | null,
        pushRetryAttempt: 0,
    };

    constructor(push: SysinfoPush, options: SysinfoServiceOptions = {}) {
        this.push = push;
        this.executeOverride = options.execute;
        this.platform = options.platform ?? process.platform;
        this.log = options.log ?? defaultLog;
        this.geoIpLookupEnabled = options.geoIpLookupEnabled ?? (() => true);
        if (process.env.EDEX_SI_STATS) {
            let last = 0;
            this.statsTimer = setInterval(() => {
                this.log.info(
                    `systeminformation executions: ${this.siExecutions - last} in last 10s (${this.siExecutions} total), ` +
                        `invokes: ${this.siInvokes} total, pushes: ${this.siPushes} total`
                );
                last = this.siExecutions;
            }, 10000);
            this.statsTimer.unref();
        }
        // The retire timer arms with the first worker (spawnWorker)
        // and disarms when the last one exits: an idle service
        // with no pool must not wake every 5s for its whole life.
    }

    private armRetireTimer(): void {
        if (this.retireTimer || this.disposed) return;
        this.retireTimer = setInterval(() => this.retireIdleWorkers(), 5000);
        this.retireTimer.unref();
    }

    private disarmRetireTimer(): void {
        if (this.retireTimer) clearInterval(this.retireTimer);
        this.retireTimer = null;
    }

    // RPC "sysinfo.call": valibot boundary schema; issue messages
    // are the exact strings lib/sysinfoPolicy.js threw
    // (unit-tested parity).
    async call(type: unknown, ...args: unknown[]): Promise<unknown> {
        // After dispose the pool must stay dead: a late call used
        // to re-spawn a worker with no retire timer left to stop
        // it. Reject immediately instead.
        if (this.disposed) throw new Error("systeminformation service disposed");
        this.siInvokes++;
        const parsed = safeParseSysinfoCall(type, args, this.platform);
        if (!parsed.success) {
            this.log.warn(`Illegal request for systeminformation: ${parsed.issues[0].message}`);
            throw new Error(parsed.issues[0].message);
        }
        // GeoIP off: networkConnections has no consumer (globe pins
        // only) and the schedule entry is gated, but the renderer's
        // proxy fallback would still call through every 5s. Answer
        // the empty shape without exec'ing si.
        if (parsed.output.type === "networkConnections" && !this.geoIpLookupEnabled()) return [];
        return this.callSysinfo(parsed.output.type, parsed.output.args);
    }

    // Aggregated polling + diff push: subscribed+visible, main polls the schedule and pushes changed
    // values per tick; proxy answers from those instead of invoking per poll. Hidden stops the
    // poller (pool idle-stops). call() stays for on-demand and missing/stale fallback.
    subscribe(): void {
        if (this.disposed) return;
        this.poller.subscribed = true;
        // Fresh values immediately, not at the next panel poll.
        this.poller.lastRunAt.clear();
        this.poller.lastPushedValue.clear();
        this.cancelPushRetry();
        this.setPollerActive(this.poller.active);
        void this.pollTick();
    }

    setActive(active: boolean): void {
        if (typeof active !== "boolean" || this.disposed) return;
        const wasActive = this.poller.active;
        this.setPollerActive(active);
        if (active && !wasActive) {
            // Returning from hidden: refresh everything now so
            // panels do not show pre-hide values for an interval.
            this.poller.lastRunAt.clear();
            void this.pollTick();
        }
    }

    setIface(iface: unknown): void {
        if (this.disposed) return;
        const parsed = safeParseSysinfoCall("networkStats", [iface], this.platform);
        if (!parsed.success) {
            this.log.warn(`Illegal sysinfo iface: ${parsed.issues[0].message}`);
            return;
        }
        const normalized = parsed.output.args[0];
        if (normalized && normalized !== this.poller.iface) {
            this.poller.iface = normalized;
            this.poller.lastRunAt.delete("networkStats");
            void this.pollTick();
        }
    }

    // Resolves once every worker's release grace has elapsed and
    // the fallback powershell.exe is released, so quit can await
    // it instead of exiting inside the grace window and orphaning
    // powershell.exe. Bounded: a hung fallback call forces the
    // release after 1s rather than hanging shutdown.
    dispose(): Promise<void> {
        this.disposePromise ??= this.disposeOnce();
        return this.disposePromise;
    }

    private async disposeOnce(): Promise<void> {
        this.disposed = true;
        this.setPollerActive(false);
        this.poller.subscribed = false;
        this.disarmRetireTimer();
        if (this.statsTimer) clearInterval(this.statsTimer);
        if (this.respawnTimer) clearTimeout(this.respawnTimer);
        this.releaseFallbackPowerShell();
        const terminations: Array<Promise<void>> = [];
        for (const entry of this.workers.values()) {
            entry.intentionalStop = true;
            entry.stopping = true;
            // keepAlive: dispose is usually followed by process
            // exit; an unref'd timer let the process die before
            // the release message landed, orphaning powershell.exe.
            terminations.push(this.terminateWorker(entry, true));
        }
        for (const [id, pending] of this.queue) {
            clearTimeout(pending.timer);
            pending.reject(new Error("systeminformation service disposed"));
            this.queue.delete(id);
        }
        for (const rejectPending of this.fallbackPending) {
            rejectPending(new Error("systeminformation service disposed"));
        }
        this.fallbackPending.clear();
        await Promise.all([...terminations, this.awaitFallbackRelease()]);
    }

    private async awaitFallbackRelease(): Promise<void> {
        if (!this.fallbackPowerShellStarted) return;
        if (this.fallbackInFlight > 0) {
            let timer: NodeJS.Timeout | undefined;
            const drained = new Promise<void>((resolve) => this.fallbackDrainWaiters.push(resolve));
            const timedOut = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 1000);
            });
            await Promise.race([drained, timedOut]);
            clearTimeout(timer);
        }
        // Drained: the last call already released via the pending
        // flag. Timed out: force it; the process is going away.
        this.releaseFallbackPowerShell(true);
    }

    private spawnWorker(): WorkerEntry | null {
        if (Date.now() < this.abnormalCooldownUntil) return null;
        // Packaged: pre-bundled siWorker.js beside the main bundle
        // (tools/build-worker.ts). Source checkout: the .ts next
        // to this file, which Bun Workers load directly.
        const bundled = new URL("./siWorker.js", import.meta.url);
        const workerUrl = fs.existsSync(bundled) ? bundled : new URL("./siWorker.ts", import.meta.url);
        let worker: Worker;
        try {
            worker = new Worker(workerUrl);
        } catch (err) {
            // Spawn itself failed (missing/corrupt bundle): count as rapid exit so backoff engages and
            // dispatch falls back to main-process si, instead of every call rejecting on the same throw.
            this.log.error(
                `systeminformation worker spawn failed: ${err instanceof Error ? err.message : String(err)}`
            );
            this.backoff.noteExit({ now: Date.now(), uptimeMs: 0 });
            return null;
        }
        const entry: WorkerEntry = {
            id: ++this.workerSeq,
            worker,
            pending: new Set(),
            startedAt: Date.now(),
            intentionalStop: false,
            stopping: false,
            exited: false,
            firstResponseLogged: false,
            lastPendingAt: Date.now(),
            busySince: 0,
            consecutiveTimeouts: 0,
        };
        this.backoff.noteFork(Date.now());
        // A live worker holds its own powershell.exe; the main
        // fallback's must not linger beside it.
        this.releaseFallbackPowerShell();
        this.workers.set(entry.id, entry);
        this.armRetireTimer();
        worker.onmessage = (event: MessageEvent<unknown>) => this.onWorkerMessage(entry, event.data);
        // Bun Workers have no exit event; an uncaught error is the
        // crash signal. Terminate so a half-dead worker cannot
        // answer later, then run the exit policy once.
        worker.onerror = (event) => {
            this.log.error(`systeminformation worker error: ${event.message || "unknown"}`);
            this.noteAbnormalTermination(entry, "worker error");
            // Release-then-terminate with the usual grace: an
            // immediate terminate orphans the worker's win32
            // powershell.exe if it could still process the release.
            this.terminateWorker(entry);
            this.onWorkerExit(entry);
        };
        return entry;
    }

    private onWorkerMessage(entry: WorkerEntry, raw: unknown): void {
        if (!raw || typeof raw !== "object") return;
        const parsed = raw as { id: number; ok?: boolean; error?: unknown; result?: unknown };
        // Respawn cost evidence: spawn -> first answered call, the
        // latency a panel sees after the pool idle-stopped.
        if (!entry.firstResponseLogged) {
            entry.firstResponseLogged = true;
            if (process.env.EDEX_SI_STATS) {
                this.log.info(`systeminformation worker first response ${Date.now() - entry.startedAt}ms after spawn`);
            }
        }
        const pending = this.queue.get(parsed.id);
        if (!pending) return;
        this.queue.delete(parsed.id);
        clearTimeout(pending.timer);
        const owner = this.workers.get(pending.workerId);
        if (owner) {
            owner.pending.delete(parsed.id);
            owner.lastPendingAt = Date.now();
            owner.consecutiveTimeouts = 0;
        }
        this.abnormalTerminations = 0;
        if (parsed.ok) pending.resolve(parsed.result);
        else pending.reject(new Error(String(parsed.error ?? "systeminformation worker error")));
    }

    private onWorkerExit(entry: WorkerEntry): void {
        if (entry.exited) return;
        entry.exited = true;
        this.workers.delete(entry.id);
        if (this.workers.size === 0) this.disarmRetireTimer();
        for (const id of entry.pending) {
            const pending = this.queue.get(id);
            if (pending) {
                this.queue.delete(id);
                clearTimeout(pending.timer);
                pending.reject(new Error("systeminformation worker exited"));
            }
        }
        if (this.disposed) return;
        // Respawn per backoff policy. Idle-stop sets
        // intentionalStop before terminating, so it never counts
        // as a crash and never triggers a respawn.
        const verdict = this.backoff.noteExit({
            now: Date.now(),
            uptimeMs: Date.now() - entry.startedAt,
            intentional: entry.intentionalStop,
        });
        if (verdict.action === "fallback") {
            this.log.error(
                `systeminformation worker exited ${verdict.rapidExits} times in a row; ` +
                    "running systeminformation in the main process for 60s instead of respawning."
            );
        } else if (verdict.action === "respawn" && this.liveWorkers().length === 0 && !this.respawnTimer) {
            // Only restore an empty pool; a surviving worker plus
            // dispatch's under-load spawn covers the second slot.
            this.log.warn(`systeminformation worker exited; respawning in ${verdict.delayMs}ms`);
            this.respawnTimer = setTimeout(() => {
                this.respawnTimer = null;
                if (!this.disposed && this.liveWorkers().length === 0 && this.backoff.canFork(Date.now())) {
                    this.spawnWorker();
                }
            }, verdict.delayMs);
            this.respawnTimer.unref();
        }
    }

    private liveWorkers(): WorkerEntry[] {
        return [...this.workers.values()].filter((entry) => !entry.stopping);
    }

    private ensureWorkers(): void {
        // Spawn one worker up front; second only when the first is busy. During backoff/fallback no
        // spawn: dispatch runs si directly in main for that call.
        if (this.liveWorkers().length === 0 && this.backoff.canFork(Date.now())) this.spawnWorker();
    }

    private retireIdleWorkers(): void {
        // Per-worker retirement: a burst-spawned second worker must not linger all session because the
        // pool never idles while visible. Retire surplus idle WORKER_IDLE_MS; intentional, no backoff.
        const surplus = this.liveWorkers()
            .filter(
                (entry) => entry.pending.size === 0 && Date.now() - entry.lastPendingAt > SysinfoService.WORKER_IDLE_MS
            )
            .sort((a, b) => a.lastPendingAt - b.lastPendingAt);
        while (this.liveWorkers().length > 1 && surplus.length) {
            const entry = surplus.shift() as WorkerEntry;
            this.stopWorker(entry);
            this.log.info("systeminformation surplus worker retired (steady state is one worker)");
        }
        const live = this.liveWorkers();
        if (live.length && Date.now() - this.lastCallAt > SysinfoService.WORKER_IDLE_MS && this.queue.size === 0) {
            for (const entry of live) this.stopWorker(entry);
            this.log.info("systeminformation workers idle-stopped (will re-spawn on demand)");
        }
    }

    // On win32 the worker holds a persistent powershell.exe (siWorker powerShellStart);
    // Worker.terminate() alone orphans it (measured: child processes survive worker
    // termination), so ask the worker to release it and give the exit command a beat
    // to land before terminating. Non-win32 workers no-op the message. Crash/watchdog
    // paths terminate immediately: a hung worker cannot process the release anyway.
    private terminateWorker(entry: WorkerEntry, keepAlive = false): Promise<void> {
        try {
            entry.worker.postMessage({ type: "__edexReleasePowerShell" });
        } catch {
            // Worker already gone; terminate below is still safe.
        }
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                entry.worker.terminate();
                resolve();
            }, 250);
            // Bounded wait: ref'd only on the dispose path, where the
            // alternative is exiting inside the 250ms grace window.
            if (!keepAlive) timer.unref();
        });
    }

    private noteAbnormalTermination(entry: WorkerEntry, cause: string): void {
        if (entry.intentionalStop || entry.exited) return;
        this.abnormalTerminations++;
        if (this.platform === "win32") {
            this.log.warn(
                `systeminformation ${cause}: worker terminated abnormally; its powershell.exe ` +
                    "may be orphaned if the release message could not be processed."
            );
        }
        if (this.abnormalTerminations >= 3) {
            this.abnormalCooldownUntil = Date.now() + 60000;
            this.log.error(
                "systeminformation worker terminated abnormally 3 times without a successful " +
                    "response; running systeminformation in the main process for 60s instead of respawning."
            );
        }
    }

    private releaseFallbackPowerShell(force = false): void {
        if (!this.fallbackPowerShellStarted) return;
        if (this.fallbackInFlight > 0 && !force) {
            // A fallback call is using the shell; the last one out
            // releases it (dispatch finally).
            this.fallbackReleasePending = true;
            return;
        }
        this.fallbackReleasePending = false;
        this.fallbackPowerShellStarted = false;
        const powerShell = this.siFallbackModule as unknown as { powerShellRelease?: () => void } | null;
        try {
            powerShell?.powerShellRelease?.();
        } catch {
            // Best effort at teardown/respawn; nothing else can
            // reclaim the child from here.
        }
    }

    private stopWorker(entry: WorkerEntry): void {
        entry.intentionalStop = true;
        entry.stopping = true;
        this.terminateWorker(entry);
        // Bun Workers emit no exit event on terminate(), so run
        // the exit bookkeeping here; intentionalStop keeps it
        // from counting as a crash.
        this.onWorkerExit(entry);
    }

    private leastBusyWorker(): WorkerEntry | null {
        let best: WorkerEntry | null = null;
        for (const entry of this.liveWorkers()) {
            if (!best || entry.pending.size < best.pending.size) best = entry;
        }
        return best;
    }

    private async dispatch(type: string, args: readonly unknown[]): Promise<unknown> {
        if (this.disposed) throw new Error("systeminformation service disposed");
        if (this.executeOverride) return this.executeOverride(type, args);
        this.ensureWorkers();
        let entry = this.leastBusyWorker();
        // Second worker only under sustained load: the startup
        // burst queues >=8 briefly. Queue absorbs bursts; spawn
        // only if still saturated after 2s.
        if (entry && entry.pending.size >= 8) {
            if (!entry.busySince) entry.busySince = Date.now();
            if (
                Date.now() - entry.busySince > 2000 &&
                this.liveWorkers().length < this.maxWorkers &&
                this.backoff.canFork(Date.now())
            ) {
                this.spawnWorker();
                entry = this.leastBusyWorker();
            }
        } else if (entry) {
            entry.busySince = 0;
        }
        if (!entry) {
            // Backoff/fallback: run si in the main process. Loaded
            // lazily so the tree stays out of the startup path. A
            // rejected import must not stay cached: every later
            // fallback call would re-throw the same load error for
            // the whole session instead of retrying the import.
            this.siFallback ??= import("systeminformation") as Promise<unknown> as Promise<SiModule>;
            let si: SiModule;
            try {
                si = await this.siFallback;
            } catch (err) {
                this.siFallback = null;
                throw err;
            }
            if (this.disposed) throw new Error("systeminformation service disposed");
            this.siFallbackModule = si;
            // A new fallback call still needs the shell: cancel any
            // release deferred by a worker respawn that has since
            // died again.
            this.fallbackReleasePending = false;
            // Same persistent powershell.exe the worker starts
            // (siWorker): without it every fallback call on win32
            // spawned a fresh powershell.exe at poll cadence.
            // Released on worker respawn and on dispose, once no
            // fallback call is in flight.
            if (this.platform === "win32" && !this.fallbackPowerShellStarted) {
                const powerShell = si as unknown as { powerShellStart?: () => void };
                powerShell.powerShellStart?.();
                this.fallbackPowerShellStarted = true;
            }
            // Fallback mirrors the worker: bundle/view requests
            // run processes() and trim here, so the cache holds
            // views, never the full list.
            const siType =
                type === "processesViews" || type === "processesFull" || isProcessViewType(type) ? "processes" : type;
            const method = si[siType] as (...args: unknown[]) => Promise<unknown>;
            this.fallbackInFlight++;
            // Same bound as the worker path: a hung si call must
            // reject its caller (clearing the dedupe entry) instead
            // of wedging every later poll on the same key. The
            // in-flight count still tracks the underlying call, so
            // the powershell release waits for it to really settle.
            const call = (async () => method(...args))();
            const drained = (): void => {
                this.fallbackInFlight--;
                if (this.fallbackInFlight === 0) {
                    for (const resolve of this.fallbackDrainWaiters.splice(0)) resolve();
                    if (this.fallbackReleasePending) this.releaseFallbackPowerShell();
                }
            };
            call.then(drained, drained);
            let timer: NodeJS.Timeout | undefined;
            let rejectPending: ((err: Error) => void) | undefined;
            try {
                const raw = await Promise.race([
                    call,
                    new Promise<never>((_resolve, reject) => {
                        rejectPending = reject;
                        this.fallbackPending.add(reject);
                        timer = setTimeout(
                            () =>
                                reject(
                                    new Error(
                                        `systeminformation.${type} timed out after ${SysinfoService.REQUEST_TIMEOUT_MS}ms`
                                    )
                                ),
                            SysinfoService.REQUEST_TIMEOUT_MS
                        );
                        timer.unref();
                    }),
                ]);
                if (type === "processesViews") return processViewsBundle(raw);
                if (type === "processesFull") return processFullBundle(raw);
                // Fallback mirrors the worker trim for every type,
                // so main's cache never holds serial/UUID fields.
                return transformSysinfoResult(type, raw);
            } finally {
                clearTimeout(timer);
                if (rejectPending) this.fallbackPending.delete(rejectPending);
            }
        }
        const dispatchEntry = entry;
        const id = ++this.requestID;
        this.siExecutions++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.queue.delete(id);
                dispatchEntry.pending.delete(id);
                reject(new Error(`systeminformation.${type} timed out after ${SysinfoService.REQUEST_TIMEOUT_MS}ms`));
                // Watchdog: a hung si call (stuck ps/lsof) wedges the pool forever. Two consecutive timeouts =
                // terminate, exit policy respawns/falls back. A single slow call only rejects its caller.
                dispatchEntry.consecutiveTimeouts++;
                if (dispatchEntry.consecutiveTimeouts >= 2 && !dispatchEntry.exited) {
                    this.log.error("systeminformation worker timed out twice in a row; terminating it for respawn.");
                    this.noteAbnormalTermination(dispatchEntry, "watchdog timeout");
                    // A worker hung awaiting a child often still
                    // processes messages, so the release grace can
                    // save its powershell.exe; immediate terminate
                    // could not.
                    this.terminateWorker(dispatchEntry);
                    this.onWorkerExit(dispatchEntry);
                }
            }, SysinfoService.REQUEST_TIMEOUT_MS);
            timer.unref();
            this.queue.set(id, { resolve, reject, timer, workerId: dispatchEntry.id });
            dispatchEntry.pending.add(id);
            dispatchEntry.lastPendingAt = Date.now();
            try {
                dispatchEntry.worker.postMessage({ id, type, args: [...args] });
            } catch (err) {
                // A throwing postMessage (dead worker, uncloneable
                // args) must not leak the queue/pending/timer entry:
                // nothing will ever answer this id.
                clearTimeout(timer);
                this.queue.delete(id);
                dispatchEntry.pending.delete(id);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    // Trimmed views are computed worker-side (lib/sysinfoViews)
    // so the full list never clones into main; this re-transform
    // is the fail-closed check on what arrived, for every type
    // (idempotent on trimmed views, and the path raw
    // execute-seam results take). A bundle value unwraps to the
    // requested view first.
    private transformResult(type: string, value: unknown): unknown {
        if (value !== null && typeof value === "object") {
            let views = this.transformMemo.get(value);
            if (!views) {
                views = new Map();
                this.transformMemo.set(value, views);
            }
            if (!views.has(type)) {
                const record = value as Record<string, unknown>;
                const inner =
                    (isProcessViewType(type) || type === "processes") && type in record && !("list" in record)
                        ? record[type]
                        : value;
                views.set(type, transformSysinfoResult(type, inner));
            }
            return views.get(type);
        }
        return transformSysinfoResult(type, value);
    }

    // One cached/deduped sysinfo call, shared by call() and the
    // aggregated poller.
    private callSysinfo(type: string, normalizedArgs: readonly unknown[]): Promise<unknown> {
        this.lastCallAt = Date.now();
        // Learned sensorless: answer the empty shape directly.
        // Without this the renderer's pushed value expires and
        // its bridge-call fallback respawns si every panel poll,
        // undoing the poll exclusion.
        if (type === "cpuTemperature" && this.poller.excludedTypes.has(type)) {
            return Promise.resolve({ main: null, cores: [], max: null });
        }
        // Views share one bundle dispatch (one worker execution,
        // three trimmed views back), as they shared one
        // processes() execution before the transform moved. The
        // modal's full list dispatches the full bundle instead,
        // which also carries the views: its result seeds the
        // views cache below, and a views request reuses a fresh
        // or in-flight full enumeration rather than paying a
        // second processes() in the same 2s cadence. (The reverse
        // cannot hold: trimmed views cannot rebuild the full list.)
        const siType = isProcessViewType(type) ? "processesViews" : type === "processes" ? "processesFull" : type;
        const key = `${siType}:${JSON.stringify(normalizedArgs)}`;
        const ttl = SysinfoService.CACHE_TTL_MS[type];
        if (ttl !== undefined) {
            const hit = this.cache.get(key);
            if (hit && hit.expires > Date.now()) return Promise.resolve(this.transformResult(type, hit.value));
            if (siType === "processesViews") {
                const full = this.cache.get("processesFull:[]");
                if (full && full.expires > Date.now()) {
                    return Promise.resolve(this.transformResult(type, full.value));
                }
            }
        }
        const existing =
            this.inflight.get(key) ?? (siType === "processesViews" ? this.inflight.get("processesFull:[]") : undefined);
        if (existing) return existing.then((v) => this.transformResult(type, v));
        const promise = this.dispatch(siType, normalizedArgs)
            .then((value) => {
                if (siType === "cpuTemperature" && !hasCpuTemperature(value)) {
                    if (!this.poller.excludedTypes.has(siType)) {
                        this.poller.excludedTypes.add(siType);
                        this.log.info("sysinfo: no CPU temperature sensor; cpuTemperature polling stopped.");
                    }
                }
                if (ttl !== undefined) {
                    if (this.cache.size >= SysinfoService.CACHE_MAX_ENTRIES) {
                        this.cache.delete(this.cache.keys().next().value as string);
                    }
                    // Shared entries (processes views) expire at the shortest view TTL: longest let processesCount's
                    // 4.9s TTL serve stale data to processesTop (1.9s).
                    const sharedCap =
                        siType === "processesViews" ? (SysinfoService.CACHE_TTL_MS.processes as number) : ttl;
                    const entry = { expires: Date.now() + Math.min(ttl, sharedCap), value };
                    this.cache.set(key, entry);
                    // Same expiry: views served from the modal's
                    // enumeration are exactly as fresh as the
                    // modal data itself (the 1.9s TTL both use).
                    if (siType === "processesFull") this.cache.set("processesViews:[]", entry);
                }
                return value;
            })
            .finally(() => this.inflight.delete(key));
        this.inflight.set(key, promise);
        return promise.then((v) => this.transformResult(type, v));
    }

    private async pollTick(): Promise<void> {
        const poller = this.poller;
        if (this.disposed || !poller.subscribed || !poller.active || poller.ticking) return;
        const due = duePollEntries(
            SI_POLL_SCHEDULE,
            poller.lastRunAt,
            Date.now(),
            Boolean(poller.iface),
            this.platform,
            poller.excludedTypes,
            this.geoIpLookupEnabled()
        );
        if (!due.length) {
            this.schedulePollTimer();
            return;
        }
        poller.ticking = true;
        try {
            const updates: Record<string, { value: unknown; intervalMs: number }> = {};
            // Cap concurrency: first tick has every entry due, and 11 concurrent si execs in one worker
            // starve past the request timeout on a loaded machine (panels pin fallbacks). Three at a time
            // drains the burst in ~1s.
            const runEntry = async (entry: (typeof due)[number]): Promise<void> => {
                // Align to the wall-second grid: intervals are whole seconds, so due entries group into one
                // push per second instead of scattering across ticks by start offset.
                const now = Date.now();
                poller.lastRunAt.set(entry.type, now - (now % 1000));
                try {
                    if (entry.type === "processesViews") {
                        // One processes() execution, three views.
                        const [top, aggTop, count] = await Promise.all([
                            this.callSysinfo("processesTop", []),
                            this.callSysinfo("processesAggTop", []),
                            this.callSysinfo("processesCount", []),
                        ]);
                        updates.processesTop = { value: top, intervalMs: entry.intervalMs };
                        updates.processesAggTop = { value: aggTop, intervalMs: entry.intervalMs };
                        updates.processesCount = { value: count, intervalMs: entry.intervalMs };
                    } else if (entry.type === "networkStats") {
                        // Bind iface before the await: setIface
                        // during the call would otherwise label
                        // this value with the new iface's key.
                        const iface = poller.iface;
                        const value = await this.callSysinfo("networkStats", [iface]);
                        updates[`networkStats:${iface}`] = { value, intervalMs: entry.intervalMs };
                    } else {
                        const value = await this.callSysinfo(entry.type, []);
                        updates[entry.type] = { value, intervalMs: entry.intervalMs };
                    }
                } catch (err) {
                    // Failed poll keeps previous pushed value; never kill the tick. Backdate lastRunAt to retry in
                    // ~5s instead of consuming the interval (a failed 1h cpu poll stays silent an hour otherwise).
                    poller.lastRunAt.set(entry.type, now - entry.intervalMs + Math.min(5000, entry.intervalMs));
                    this.log.warn(
                        `sysinfo poll ${entry.type} failed: ${err instanceof Error ? err.message : String(err)}`
                    );
                }
            };
            const queue = [...due];
            await Promise.all(
                Array.from({ length: Math.min(3, queue.length) }, async () => {
                    for (let entry = queue.shift(); entry; entry = queue.shift()) await runEntry(entry);
                })
            );
            // Dispose/unsubscribe/deactivate during the tick's
            // awaits: the results are stale by definition and the
            // push target is tearing down or hidden. Re-check all
            // three immediately before pushing; lastPushed stays
            // untouched so reactivation diffs against what the
            // renderer actually saw.
            if (this.disposed || !poller.subscribed || !poller.active) return;
            this.pushChangedUpdates(updates);
        } finally {
            poller.ticking = false;
            this.schedulePollTimer();
        }
    }

    // Diff-gate one tick's updates and push the changed subset.
    // lastPushed* is recorded before delivery so a concurrent tick
    // diffs against the newest value; a failed delivery rewinds
    // lastPushedAt (heartbeat resends on the next due tick) and
    // retries the same payload shortly, because a static entry
    // (1h interval) would otherwise wait for the 30s heartbeat —
    // or its next poll — with the renderer missing the update.
    private pushChangedUpdates(updates: Record<string, SysinfoUpdate>): void {
        const poller = this.poller;
        const changed: Record<string, SysinfoUpdate> = {};
        for (const [key, update] of Object.entries(updates)) {
            const diff = diffPushValue(poller.lastPushedValue.get(key), update.value);
            // Heartbeat: unchanged values re-push at most every 30s so renderer staleness expiry (fallback
            // to call() if poller dies) does not fire for legitimately static data.
            const heartbeat = Date.now() - (poller.lastPushedAt.get(key) || 0) >= 30000;
            if (diff.changed || heartbeat) {
                poller.lastPushedValue.set(key, diff.value);
                poller.lastPushedAt.set(key, Date.now());
                changed[key] = update;
            }
        }
        if (Object.keys(changed).length) this.deliverPush(changed, 0);
    }

    private deliverPush(payload: Record<string, SysinfoUpdate>, attempt: number): void {
        this.siPushes++;
        let result: boolean | Promise<boolean> | void;
        try {
            result = this.push("edex:sysinfo:update", payload);
        } catch {
            this.onPushFailed(payload, attempt);
            return;
        }
        if (result && typeof (result as Promise<boolean>).then === "function") {
            void Promise.resolve(result).then(
                (delivered) => {
                    if (delivered === false) this.onPushFailed(payload, attempt);
                    else this.onPushDelivered(payload);
                },
                () => this.onPushFailed(payload, attempt)
            );
        } else if (result === false) {
            this.onPushFailed(payload, attempt);
        } else {
            this.onPushDelivered(payload);
        }
    }

    private onPushDelivered(payload: Record<string, SysinfoUpdate>): void {
        // Only keys still holding this payload's value: a newer
        // tick may have superseded some while delivery settled.
        for (const [key, update] of Object.entries(payload)) {
            if (this.poller.lastPushedValue.get(key) === update.value) {
                this.poller.lastPushedAt.set(key, Date.now());
            }
        }
    }

    private onPushFailed(payload: Record<string, SysinfoUpdate>, attempt: number): void {
        for (const [key, update] of Object.entries(payload)) {
            if (this.poller.lastPushedValue.get(key) === update.value) {
                this.poller.lastPushedAt.delete(key);
            }
        }
        // Bounded retry: a permanently gone renderer must not be
        // pushed at forever; after the retries the rewound
        // lastPushedAt lets the next due tick/heartbeat resend,
        // and the renderer's staleness fallback covers static keys.
        if (attempt >= 3 || this.disposed || !this.poller.subscribed || !this.poller.active) return;
        // Merge into the pending retry (newer keys win): a second
        // failed payload must not evict the first one's static
        // keys, which have no near due tick to resend them.
        this.poller.pushRetryPayload = { ...this.poller.pushRetryPayload, ...payload };
        this.poller.pushRetryAttempt = Math.max(this.poller.pushRetryAttempt, attempt);
        if (this.poller.pushRetryTimer) return;
        this.poller.pushRetryTimer = setTimeout(() => {
            this.poller.pushRetryTimer = null;
            const pending = this.poller.pushRetryPayload;
            const pendingAttempt = this.poller.pushRetryAttempt;
            this.poller.pushRetryPayload = null;
            this.poller.pushRetryAttempt = 0;
            if (!pending || this.disposed || !this.poller.subscribed || !this.poller.active) return;
            // Drop keys a newer push superseded; resending the
            // stale value would regress the renderer.
            const current = Object.entries(pending).filter(
                ([key, update]) => this.poller.lastPushedValue.get(key) === update.value
            );
            if (!current.length) return;
            this.deliverPush(
                current.length === Object.keys(pending).length ? pending : Object.fromEntries(current),
                pendingAttempt + 1
            );
        }, 500);
        this.poller.pushRetryTimer.unref();
    }

    private cancelPushRetry(): void {
        if (this.poller.pushRetryTimer) clearTimeout(this.poller.pushRetryTimer);
        this.poller.pushRetryTimer = null;
        this.poller.pushRetryPayload = null;
        this.poller.pushRetryAttempt = 0;
    }

    // Wake at next due entry, not every 250ms: whole-second grid makes due times exact. Recomputed
    // after every tick, so backdated retries and mid-tick-due entries fire on schedule (subject to
    // POLL_MIN_DELAY_MS, which only bites when overdue).
    private schedulePollTimer(): void {
        const poller = this.poller;
        if (poller.timer) {
            clearTimeout(poller.timer);
            poller.timer = null;
        }
        if (this.disposed || !poller.subscribed || !poller.active) return;
        const now = Date.now();
        let delay = Infinity;
        for (const entry of SI_POLL_SCHEDULE) {
            if (entry.needsIface && !poller.iface) continue;
            // Platform-excluded entries never run, so their
            // lastRunAt stays unset and would pin the delay at the
            // 100ms floor forever.
            if (entry.excludePlatforms?.includes(this.platform)) continue;
            if (poller.excludedTypes.has(entry.type)) continue;
            // GeoIP-gated entries never run while disabled; their
            // lastRunAt stays unset and would pin the delay floor.
            if (entry.requiresGeoIp && !this.geoIpLookupEnabled()) continue;
            const last = poller.lastRunAt.get(entry.type);
            delay = Math.min(delay, last === undefined ? 0 : last + entry.intervalMs - now);
        }
        // Cap guards clock skew (lastRunAt in the future); the 1s
        // currentLoad entry bounds the normal delay to <=1s.
        // Floor prevents back-to-back ticks when overdue.
        delay = Math.max(SysinfoService.POLL_MIN_DELAY_MS, Math.min(delay, 60000));
        poller.timer = setTimeout(() => {
            poller.timer = null;
            void this.pollTick();
        }, delay);
        poller.timer.unref();
    }

    private setPollerActive(active: boolean): void {
        if (this.disposed) active = false;
        this.poller.active = active;
        if (active && this.poller.subscribed) {
            void this.pollTick();
        } else if (!active) {
            // Hidden/disposed: no retry pushes; the rewound
            // lastPushedAt resends via heartbeat on reactivation.
            this.cancelPushRetry();
            if (this.poller.timer) {
                clearTimeout(this.poller.timer);
                this.poller.timer = null;
            }
        }
    }
}
