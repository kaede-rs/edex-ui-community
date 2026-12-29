<script lang="ts">
    // Vendored encom-globe.js loads lazily as a classic script,
    // never bundled: bundling/minifying it produced the
    // __require ReferenceError.
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";
    import { loadScriptOnce } from "../../lib/lazyAssetLoader.js";
    import { createFrameThrottler } from "../../lib/resizeThrottle.js";

    type GlobePin = { remove: () => void };
    type GlobeMarker = { remove: () => void };
    type GlobeLike = {
        domElement: HTMLElement;
        camera: { aspect: number; updateProjectionMatrix: () => void };
        renderer: { setSize: (width: number, height: number) => void };
        markers: GlobeMarker[];
        pins: GlobePin[];
        init: (color: unknown, callback: () => void) => void;
        tick: () => void;
        addPin: (lat: number, lon: number, label: string, scale?: number) => GlobePin;
        addMarker: (lat: number, lon: number, label: string, flag?: boolean, scale?: number) => GlobeMarker;
        addConstellation: (constellation: { lat: number; lon: number; altitude: number }[]) => void;
    };
    const w = window;

    let container: HTMLElement;
    let placeholder: HTMLElement;
    let headerInfo: HTMLElement;
    let rootEl: HTMLElement;
    let offlineEl: HTMLElement;
    const reducedMotion =
        typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

    let ENCOM = w.ENCOM;
    let globe: GlobeLike | undefined;
    let lastgeo: { latitude?: number; longitude?: number } = {};
    let conns: { ip: string; pin: GlobePin }[] = [];
    // False until the observer confirms on-screen (true at once
    // where IntersectionObserver is unavailable): construction
    // waits for visibility, the animate loop already did.
    let globeVisible = typeof IntersectionObserver === "undefined";
    let buildPendingAttempt: number | null = null;
    let resumeBuild: (() => void) | undefined;
    let offlineShown = false;
    let locPin: GlobePin | undefined;
    let locMarker: GlobeMarker | undefined;
    let destroyed = false;
    let observer: IntersectionObserver | undefined;
    let resizeHandler: (() => void) | undefined;
    let resizeThrottler: { request: () => void; cancel: () => void } | undefined;
    let locUpdater: PollHandle | undefined;
    let connsUpdater: PollHandle | undefined;
    let buildTimer: ReturnType<typeof setTimeout> | undefined;
    let updaterTimer: ReturnType<typeof setTimeout> | undefined;
    let tickTimer: ReturnType<typeof setTimeout> | undefined;
    // Set by startAnimate (globe init): visibility resumes only
    // a loop that was started, never ticks before init.
    let animateWanted = false;
    let lastTickAt = 0;
    // Pin generation: bumped whenever pins are cleared, so a
    // geo lookup resolving afterwards cannot revive a stale pin.
    let pinEpoch = 0;
    const pendingConns = new Map<string, number>();
    // IPs with no geo record (private/reserved/unlisted) get no
    // pin, so the 5s connection poll re-looked them up forever.
    // Cache the null for 5 minutes (bounded, oldest evicted);
    // a record appearing later still lands after expiry.
    const nullGeoUntil = new Map<string, number>();
    const NULL_GEO_TTL_MS = 300000;
    function geoEnabled(): boolean {
        return w.settings?.geoIpLookup === true;
    }
    function nullGeoCached(ip: string): boolean {
        const until = nullGeoUntil.get(ip);
        if (until === undefined) return false;
        if (until > Date.now()) return true;
        nullGeoUntil.delete(ip);
        return false;
    }
    function cacheNullGeo(ip: string): void {
        nullGeoUntil.delete(ip);
        nullGeoUntil.set(ip, Date.now() + NULL_GEO_TTL_MS);
        while (nullGeoUntil.size > 512) {
            nullGeoUntil.delete(nullGeoUntil.keys().next().value as string);
        }
    }

    // Via loadScriptOnce: a failed/hung load is evicted, so the
    // build retry below re-fetches instead of re-awaiting a
    // cached rejection and leaving the globe dead all session.
    async function loadEncom(): Promise<void> {
        if (ENCOM) return;
        await loadScriptOnce("assets/vendor/encom-globe.js");
        ENCOM = w.ENCOM;
        if (!ENCOM) throw new Error("encom-globe.js loaded without publishing ENCOM");
    }

    // Adaptive frame rate: tick-cost EMA degrades 30 -> 15 ->
    // 10fps on hardware where a tick eats the frame budget, and
    // recovers when ticks get cheap again (hysteresis bands so
    // it does not flap). Rotation is time-based in encom-globe
    // (renderTime), so spin speed is unchanged at any rate.
    let tickEmaMs = 0;
    let frameIntervalMs = 33;
    function animate(): void {
        tickTimer = undefined;
        // Hidden/off-screen: stop outright, no timer. The
        // visibilitychange listener and IntersectionObserver
        // below restart the loop when the globe is seen again.
        if (destroyed || document.hidden || !globeVisible) return;
        // Reduced motion: no tick loop at all. This call paints
        // the single frame startAnimate/resume asked for; pin
        // updates paint theirs via renderOnce.
        if (reducedMotion?.matches) {
            renderOnce();
            return;
        }
        // 33ms timer tick, not a RAF loop waking at vsync only
        // to be gated: same ~30fps rotation (next tick is
        // scheduled against lastTickAt, so tick cost does not
        // slow the spin).
        const now = performance.now();
        lastTickAt = now;
        globe?.tick();
        const tickMs = performance.now() - now;
        tickEmaMs = tickEmaMs === 0 ? tickMs : tickEmaMs * 0.9 + tickMs * 0.1;
        if (tickEmaMs > 50) frameIntervalMs = 100;
        else if (tickEmaMs > 26) frameIntervalMs = Math.max(frameIntervalMs, 66);
        else if (tickEmaMs < 12) frameIntervalMs = 33;
        else if (tickEmaMs < 20 && frameIntervalMs > 66) frameIntervalMs = 66;
        const intervalMs = frameIntervalMs;
        tickTimer = setTimeout(animate, Math.max(0, lastTickAt + intervalMs - performance.now()));
    }
    function startAnimate(): void {
        animateWanted = true;
        if (destroyed || tickTimer !== undefined) return;
        tickTimer = setTimeout(animate, 0);
    }
    function resumeAnimate(): void {
        if (animateWanted) startAnimate();
    }
    // One frame for a pin/marker/resize change under reduced
    // motion (the loop is stopped there); a no-op otherwise,
    // where the running loop paints it within a frame anyway.
    function renderOnce(): void {
        if (!reducedMotion?.matches) return;
        if (destroyed || document.hidden || !globeVisible || !globe) return;
        globe.tick();
    }
    // Toggling the OS setting mid-session: entering reduced
    // motion stops the loop (next animate would, but a pending
    // 33ms tick still paints one rotating frame); leaving it
    // restarts the loop, which nothing else would.
    function onReducedMotionChange(): void {
        if (reducedMotion?.matches) {
            clearTimeout(tickTimer);
            tickTimer = undefined;
            renderOnce();
        } else {
            resumeAnimate();
        }
    }
    function onVisibilityChange(): void {
        if (!document.hidden) {
            resumeAnimate();
            resumeBuild?.();
        }
    }

    async function addConn(ip: string, count = 1): Promise<void> {
        if (!geoEnabled() || nullGeoCached(ip)) return;
        const epoch = pinEpoch;
        const forGlobe = globe;
        pendingConns.set(ip, (pendingConns.get(ip) ?? 0) + count);
        let geo: { latitude?: number | string; longitude?: number | string } | null = null;
        try {
            geo = (await w.mods.netstat.geoLookup(ip)) as { latitude?: number | string; longitude?: number | string } | null;
        } catch {
            // Lookup failed: geo stays null and the pin is
            // skipped below (null-cached); a decorative pin
            // must not reject the connection poll.
        } finally {
            const left = (pendingConns.get(ip) ?? count) - count;
            if (left > 0) pendingConns.set(ip, left);
            else pendingConns.delete(ip);
        }
        // Offline/destroy/pin-clear may have landed during the
        // lookup; do not revive a pin they already removed.
        if (destroyed || offlineShown || w.mods.netstat.offline || epoch !== pinEpoch || globe !== forGlobe) return;
        if (!geo || geo.latitude == null || geo.longitude == null) {
            cacheNullGeo(ip);
            return;
        }
        if (globe) {
            // One lookup per IP per update, however many
            // connections share it; pin count is unchanged.
            for (let i = 0; i < count; i++) {
                conns.push({ ip, pin: globe.addPin(Number(geo.latitude), Number(geo.longitude), "", 1.2) });
            }
            renderOnce();
        }
    }

    function removeConn(ip: string): void {
        const index = conns.findIndex((x) => x.ip === ip);
        if (index === -1) return;
        (conns[index] as { ip: string; pin: GlobePin }).pin.remove();
        conns.splice(index, 1);
        renderOnce();
    }

    export async function addTemporaryConnectedMarker(ip: string): Promise<void> {
        if (!geoEnabled() || nullGeoCached(ip)) return;
        const epoch = pinEpoch;
        let geo: { latitude?: number | string; longitude?: number | string } = {};
        try {
            geo = ((await w.mods.netstat.geoLookup(ip)) || {}) as typeof geo;
        } catch {
            // Lookup failed: no marker for this IP; the caller
            // (terminal output scan) has nothing to retry with.
            return;
        }
        if (destroyed || offlineShown || w.mods.netstat.offline || epoch !== pinEpoch) return;
        if (geo.latitude == null || geo.longitude == null) {
            cacheNullGeo(ip);
            return;
        }
        if (globe) {
            const lat = Number(geo.latitude);
            const lon = Number(geo.longitude);
            conns.push({ ip, pin: globe.addPin(lat, lon, "", 1.2) });
            const mark = globe.addMarker(lat, lon, "", true);
            renderOnce();
            setTimeout(() => {
                mark.remove();
                renderOnce();
            }, 3000);
        }
    }

    function removeMarkers(): void {
        if (!globe) return;
        globe.markers.forEach((marker) => marker.remove());
        globe.markers = [];
    }

    function removePins(): void {
        if (!globe) return;
        globe.pins.forEach((pin) => pin.remove());
        globe.pins = [];
    }

    // innerText writes force layout; the 2s poll mostly
    // rewrites the same header, so write only on change.
    let lastHeaderText = "";
    function setHeader(text: string): void {
        if (lastHeaderText === text) return;
        lastHeaderText = text;
        headerInfo.innerText = text;
    }

    export function updateLoc(): void {
        if (w.mods.netstat.offline) {
            if (!offlineShown) {
                offlineShown = true;
                rootEl.setAttribute("class", "offline");
                offlineEl?.setAttribute("aria-hidden", "false");
                setHeader("(OFFLINE)");
                pinEpoch++;
                removePins();
                removeMarkers();
                conns = [];
                renderOnce();
                lastgeo = { latitude: 0, longitude: 0 };
            }
        } else if (!geoEnabled()) {
            // GeoIP off: no location pin/header either; clear
            // what an earlier opt-in left behind.
            offlineShown = false;
            offlineEl?.setAttribute("aria-hidden", "true");
            if (rootEl.getAttribute("class") !== "") rootEl.setAttribute("class", "");
            if (locPin || locMarker || conns.length) {
                pinEpoch++;
                removePins();
                removeMarkers();
                conns = [];
                renderOnce();
                locPin = undefined;
                locMarker = undefined;
                lastgeo = {};
            }
            setHeader("UNKNOWN");
        } else {
            offlineShown = false;
            offlineEl?.setAttribute("aria-hidden", "true");
            // Online again: clear the overlay now, like Conninfo,
            // not after the geo lookup — a geo failure (catch
            // below) left OFFLINE painted over a live connection.
            if (rootEl.getAttribute("class") !== "") rootEl.setAttribute("class", "");
            updateConOnlineConnection().catch(() => {
                setHeader("UNKNOWN");
            });
        }
    }

    async function updateConOnlineConnection(): Promise<void> {
        const sharedGeo = (w.mods.netstat.ipinfo as { geo?: unknown } | null)?.geo as {
            latitude: number;
            longitude: number;
        } | null;
        if (!sharedGeo) throw new Error("No geo record for external IP");
        // Copy before rounding: ipinfo.geo is shared with
        // netstat/conninfo, which display the full precision.
        const newgeo = {
            latitude: Math.round(sharedGeo.latitude * 10000) / 10000,
            longitude: Math.round(sharedGeo.longitude * 10000) / 10000,
        };
        if (newgeo.latitude !== lastgeo.latitude || newgeo.longitude !== lastgeo.longitude) {
            setHeader(`${newgeo.latitude}, ${newgeo.longitude}`);
            pinEpoch++;
            removePins();
            removeMarkers();
            conns = [];
            if (globe) {
                locPin = globe.addPin(newgeo.latitude, newgeo.longitude, "", 1.2);
                locMarker = globe.addMarker(newgeo.latitude, newgeo.longitude, "", false, 1.2);
            }
            renderOnce();
        }
        lastgeo = newgeo;
        if (rootEl.getAttribute("class") !== "") rootEl.setAttribute("class", "");
    }

    export function updateConns(): boolean | undefined {
        if (!geoEnabled()) {
            // Opted out (or never in): no connection list, no
            // pin lookups, and pins from an earlier opt-in go.
            if (conns.length) {
                pinEpoch++;
                for (const conn of conns) conn.pin.remove();
                conns = [];
                renderOnce();
            }
            return false;
        }
        if (!globe || w.mods.netstat.offline) return false;
        w.si
            .networkConnections()
            .then((list: { peeraddress: string; state: string }[]) => {
                // Went offline/destroyed while listing: pins were
                // already cleared, do not resurrect them.
                if (destroyed || offlineShown || w.mods.netstat.offline || !globe) return;
                // Multiplicity counts (a scanned list is O(n^2)
                // per 5s poll on a busy host); duplicate IPs keep
                // one pin per connection.
                const wanted = new Map<string, number>();
                for (const conn of list) {
                    const ip = conn.peeraddress;
                    if (conn.state === "ESTABLISHED" && ip !== "0.0.0.0" && ip !== "127.0.0.1" && ip !== "::") {
                        wanted.set(ip, (wanted.get(ip) ?? 0) + 1);
                    }
                }
                const kept: typeof conns = [];
                let removed = false;
                for (const conn of conns) {
                    const count = wanted.get(conn.ip) ?? 0;
                    if (count > 0) {
                        wanted.set(conn.ip, count - 1);
                        kept.push(conn);
                    } else {
                        conn.pin.remove();
                        removed = true;
                    }
                }
                conns = kept;
                if (removed) renderOnce();
                for (const [ip, count] of wanted) {
                    // Pins already in flight count toward wanted:
                    // a slow lookup must not duplicate next poll.
                    const missing = count - (pendingConns.get(ip) ?? 0);
                    if (missing > 0) void addConn(ip, missing);
                }
            })
            .catch(() => {
                // si hiccup: next poll retries; an unhandled
                // rejection here killed nothing but spammed.
            });
    }

    // Imperative surface other code reaches via window.mods.globe
    // (terminalClient addTemporaryConnectedMarker, _animate checks).
    export const api = {
        get globe() {
            return globe;
        },
        get conns() {
            return conns;
        },
        _animate: startAnimate,
        addConn,
        removeConn,
        addTemporaryConnectedMarker,
        updateLoc,
        updateConns,
    };

    onMount(() => {
        if (w.mods) w.mods.globe = api;
        document.addEventListener("visibilitychange", onVisibilityChange);
        reducedMotion?.addEventListener?.("change", onReducedMotionChange);

        // ENCOM/THREE dereferences a null WebGL context
        // (getExtension on null) instead of failing cleanly, so
        // probe the context types it requests before building;
        // release the probe context so it does not count
        // against the browser's live-context cap.
        const webglAvailable = (): boolean => {
            try {
                for (const type of ["webgl", "experimental-webgl"] as const) {
                    const gl = document.createElement("canvas").getContext(type) as WebGLRenderingContext | null;
                    if (gl) {
                        gl.getExtension("WEBGL_lose_context")?.loseContext();
                        return true;
                    }
                }
            } catch {
                // Context creation itself threw: same unavailable.
            }
            return false;
        };
        // No WebGL is a degraded panel, not an error: warn once
        // per attempt, retry once in case the GPU process was
        // still starting, then the existing unavailable fallback.
        const globeUnavailable = (attempt: number): void => {
            console.warn("LocationGlobe: WebGL unavailable; world view disabled");
            w.edex.log.log("warn", `LocationGlobe: WebGL unavailable (attempt ${attempt}); world view disabled`);
            if (attempt < 2 && !destroyed && placeholder.isConnected) {
                buildTimer = setTimeout(() => requestBuild(attempt + 1), 3000);
            } else if (!destroyed) {
                placeholder.querySelector("span")?.replaceChildren("WORLD VIEW UNAVAILABLE");
            }
        };
        const buildGlobe = async (attempt: number): Promise<void> => {
            if (!webglAvailable()) {
                globeUnavailable(attempt);
                return;
            }
            let geodata;
            try {
                await loadEncom();
                // grid.json ships in the view staging; fetching it
                // directly avoids parsing 1.8MB in main and cloning
                // the object over RPC on every boot.
                geodata = await (await fetch("assets/misc/grid.json")).json();
            } catch (e) {
                console.warn("LocationGlobe: failed to load globe assets", e);
                w.edex.log.log("error", `LocationGlobe: failed to load globe assets: ${String(e)}`);
                // Same one retry as construction failure: the
                // loader evicted the failed script, so this
                // re-fetches instead of dying for the session.
                if (attempt < 2 && !destroyed && placeholder.isConnected) {
                    buildTimer = setTimeout(() => requestBuild(attempt + 1), 3000);
                } else if (!destroyed) {
                    placeholder.querySelector("span")?.replaceChildren("WORLD VIEW UNAVAILABLE");
                }
                return;
            }
            if (destroyed) return;
            const themeColor = `rgb(${w.theme.r},${w.theme.g},${w.theme.b})`;
            try {
                globe = new ENCOM.Globe(placeholder.offsetWidth, placeholder.offsetHeight, {
                    font: w.theme.cssvars.font_main,
                    data: [],
                    tiles: geodata.tiles,
                    baseColor: w.theme.globe.base || themeColor,
                    markerColor: w.theme.globe.marker || themeColor,
                    pinColor: w.theme.globe.pin || themeColor,
                    satelliteColor: w.theme.globe.satellite || themeColor,
                    scale: 1.1,
                    viewAngle: 0.63,
                    dayLength: 1000 * 45,
                    introLinesDuration: 2000,
                    introLinesColor: w.theme.globe.marker || themeColor,
                    maxPins: 300,
                    maxMarkers: 100,
                });

            placeholder.remove();
            container.append(globe.domElement);
            const globeCanvas = globe.domElement.querySelector("canvas");
            globeCanvas?.setAttribute("role", "img");
            globeCanvas?.setAttribute("aria-label", "World map of network connections");

            // The observer installed at mount keeps gating the
            // animate loop; nothing to re-create here.
            globe.init(w.theme.colors.light_black, () => {
                startAnimate();
                w.audioManager.scan.play();
            });

            // Frame-throttled like the terminal fit: drag-resize
            // fires per pixel, setSize reallocates the drawing
            // buffer; the throttler reads size at fire time, so
            // the final size always lands.
            resizeThrottler = createFrameThrottler(() => {
                const canvas = rootEl.querySelector("canvas") as HTMLElement;
                if (!canvas || !globe) return;
                globe.camera.aspect = canvas.offsetWidth / canvas.offsetHeight;
                globe.camera.updateProjectionMatrix();
                globe.renderer.setSize(canvas.offsetWidth, canvas.offsetHeight);
                renderOnce();
            });
            resizeHandler = resizeThrottler.request;
            window.addEventListener("resize", resizeHandler);

            const constellation: { lat: number; lon: number; altitude: number }[] = [];
            for (let i = 0; i < 2; i++) {
                for (let j = 0; j < 3; j++) {
                    constellation.push({
                        lat: 50 * i - 30 + 15 * Math.random(),
                        lon: 120 * j - 120 + 30 * i,
                        altitude: Math.random() * (1.7 - 1.3) + 1.3,
                    });
                }
            }
            globe.addConstellation(constellation);
            } catch (e) {
                // Failure can land after placeholder.remove()
                // (init/constellation): undo the partial build
                // and restore the placeholder, or the retry
                // guard below (placeholder.isConnected) can
                // never pass and the panel stays blank.
                const partial = globe;
                globe = undefined;
                animateWanted = false;
                clearTimeout(tickTimer);
                tickTimer = undefined;
                // The mount observer stays: the retry build is
                // visibility-gated through it too.
                if (resizeHandler) window.removeEventListener("resize", resizeHandler);
                resizeHandler = undefined;
                resizeThrottler?.cancel();
                resizeThrottler = undefined;
                partial?.domElement.remove();
                if (!placeholder.isConnected) {
                    container.insertBefore(placeholder, container.querySelector("p"));
                }
                // Probe passed but the context still came back
                // null (GPU process died / context cap between
                // probe and build): same degraded fallback, not
                // a renderer error.
                if (/getExtension|WebGL context/i.test(String(e))) {
                    globeUnavailable(attempt);
                    return;
                }
                console.warn("LocationGlobe: globe construction failed", e);
                w.edex.log.log("error", `LocationGlobe: globe construction failed (attempt ${attempt}): ${String(e)}`);
                if (attempt < 2 && !destroyed && placeholder.isConnected) {
                    buildTimer = setTimeout(() => requestBuild(attempt + 1), 3000);
                } else if (!destroyed) {
                    placeholder.querySelector("span")?.replaceChildren("WORLD VIEW UNAVAILABLE");
                }
            }
        };
        // Construction (script + 1.8MB grid + WebGL) waits until
        // the panel is actually visible: a hidden/off-screen
        // globe (narrow ratio, background tab) must not pay it.
        // The 2s timer still runs from mount, so a normally
        // visible panel builds at the same moment as before —
        // the observer confirms visibility long before it fires.
        const requestBuild = (attempt: number): void => {
            if (destroyed) return;
            if (document.hidden || !globeVisible) {
                buildPendingAttempt = attempt;
                return;
            }
            buildPendingAttempt = null;
            void buildGlobe(attempt);
        };
        resumeBuild = () => {
            if (buildPendingAttempt !== null) requestBuild(buildPendingAttempt);
        };
        if (typeof IntersectionObserver !== "undefined") {
            observer = new IntersectionObserver((entries) => {
                globeVisible = entries.some((e) => e.isIntersecting);
                if (globeVisible) {
                    resumeAnimate();
                    resumeBuild?.();
                }
            });
            observer.observe(container);
        }
        buildTimer = setTimeout(() => requestBuild(1), 2000);

        updaterTimer = setTimeout(() => {
            updateLoc();
            locUpdater = pollWhileVisible(() => updateLoc(), 2000);
            updateConns();
            connsUpdater = pollWhileVisible(() => updateConns(), 5000);
        }, 4000);
    });

    onDestroy(() => {
        destroyed = true;
        resumeBuild = undefined;
        buildPendingAttempt = null;
        pinEpoch++;
        clearTimeout(buildTimer);
        clearTimeout(updaterTimer);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        reducedMotion?.removeEventListener?.("change", onReducedMotionChange);
        clearTimeout(tickTimer);
        locUpdater?.clear();
        connsUpdater?.clear();
        if (observer) observer.disconnect();
        if (resizeHandler) window.removeEventListener("resize", resizeHandler);
        resizeThrottler?.cancel();
    });
</script>

<!-- svelte-ignore a11y_hidden -->
<div id="mod_globe" bind:this={rootEl}><div id="mod_globe_innercontainer" bind:this={container}><h2>WORLD VIEW<i>GLOBAL NETWORK MAP</i></h2><h3>ENDPOINT LAT/LON<i class="mod_globe_headerInfo" bind:this={headerInfo}>--, --</i></h3><div id="mod_globe_canvas_placeholder" role="status" bind:this={placeholder}><span>LOADING WORLD VIEW…</span></div><p aria-hidden="true" bind:this={offlineEl}>OFFLINE</p></div></div>
