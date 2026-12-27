<script lang="ts">
    // Svelte port of classes/locationGlobe.class.ts. Markup, ids,
    // classes, poll cadences and the placeholder->canvas swap are
    // byte-equivalent to the class version; global CSS
    // (assets/css/mod_globe.css) is untouched and no <style> is used.
    // The vendored encom-globe.js is loaded lazily as a classic
    // script from the same unprocessed vendor path (never bundled:
    // bundling/minifying it produced the __require ReferenceError).
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";
    import { loadScriptOnce } from "../../lib/lazyAssetLoader.js";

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

    let ENCOM = w.ENCOM;
    let globe: GlobeLike | undefined;
    let lastgeo: { latitude?: number; longitude?: number } = {};
    let conns: { ip: string; pin: GlobePin }[] = [];
    let globeVisible = true;
    let offlineShown = false;
    let locPin: GlobePin | undefined;
    let locMarker: GlobeMarker | undefined;
    let destroyed = false;
    let observer: IntersectionObserver | undefined;
    let resizeHandler: (() => void) | undefined;
    let locUpdater: PollHandle | undefined;
    let connsUpdater: PollHandle | undefined;
    let buildTimer: ReturnType<typeof setTimeout> | undefined;
    let updaterTimer: ReturnType<typeof setTimeout> | undefined;
    let animateTimer: ReturnType<typeof setTimeout> | undefined;
    let rafId = 0;
    let lastTickAt = 0;
    // Pin generation: bumped whenever pins are cleared, so a
    // geo lookup resolving afterwards cannot revive a stale pin.
    let pinEpoch = 0;
    const pendingConns = new Map<string, number>();

    // Via loadScriptOnce: a failed/hung load is evicted, so the
    // build retry below re-fetches instead of re-awaiting a
    // cached rejection and leaving the globe dead all session.
    async function loadEncom(): Promise<void> {
        if (ENCOM) return;
        await loadScriptOnce("assets/vendor/encom-globe.js");
        ENCOM = w.ENCOM;
        if (!ENCOM) throw new Error("encom-globe.js loaded without publishing ENCOM");
    }

    function animate(): void {
        if (destroyed) return;
        rafId = 0;
        if (document.hidden || !globeVisible) {
            // RAF does not fire while hidden; poll visibility at
            // 2Hz instead of spinning a frame loop off-screen.
            animateTimer = setTimeout(() => {
                animateTimer = undefined;
                rafId = requestAnimationFrame(animate);
            }, 500);
            return;
        }
        // One RAF loop gated to the old ~30fps tick rate: the
        // setTimeout+RAF pair woke the renderer twice per frame.
        const now = performance.now();
        if (globe && now - lastTickAt >= 1000 / 30) {
            lastTickAt = now;
            globe.tick();
        }
        rafId = requestAnimationFrame(animate);
    }
    function startAnimate(): void {
        if (rafId || animateTimer) return;
        rafId = requestAnimationFrame(animate);
    }

    async function addConn(ip: string, count = 1): Promise<void> {
        const epoch = pinEpoch;
        const forGlobe = globe;
        pendingConns.set(ip, (pendingConns.get(ip) ?? 0) + count);
        let geo: { latitude?: number | string; longitude?: number | string } | null = null;
        try {
            geo = (await w.mods.netstat.geoLookup(ip)) as { latitude?: number | string; longitude?: number | string } | null;
        } catch {
            // do nothing
        } finally {
            const left = (pendingConns.get(ip) ?? count) - count;
            if (left > 0) pendingConns.set(ip, left);
            else pendingConns.delete(ip);
        }
        // Offline/destroy/pin-clear may have landed during the
        // lookup; do not revive a pin they already removed.
        if (destroyed || offlineShown || w.mods.netstat.offline || epoch !== pinEpoch || globe !== forGlobe) return;
        if (geo && geo.latitude != null && geo.longitude != null && globe) {
            // One lookup per IP per update, however many
            // connections share it; pin count is unchanged.
            for (let i = 0; i < count; i++) {
                conns.push({ ip, pin: globe.addPin(Number(geo.latitude), Number(geo.longitude), "", 1.2) });
            }
        }
    }

    function removeConn(ip: string): void {
        const index = conns.findIndex((x) => x.ip === ip);
        if (index === -1) return;
        (conns[index] as { ip: string; pin: GlobePin }).pin.remove();
        conns.splice(index, 1);
    }

    export function addRandomConnectedMarkers(): void {
        if (!globe) return;
        const randomLat = getRandomInRange(40, 90, 3);
        const randomLong = getRandomInRange(-180, 0, 3);
        globe.addMarker(randomLat, randomLong, "");
        globe.addMarker(randomLat - 20, randomLong + 150, "", true);
    }

    export async function addTemporaryConnectedMarker(ip: string): Promise<void> {
        const epoch = pinEpoch;
        let geo: { latitude?: number | string; longitude?: number | string } = {};
        try {
            geo = ((await w.mods.netstat.geoLookup(ip)) || {}) as typeof geo;
        } catch {
            return;
        }
        if (destroyed || offlineShown || w.mods.netstat.offline || epoch !== pinEpoch) return;
        if (geo.latitude != null && geo.longitude != null && globe) {
            const lat = Number(geo.latitude);
            const lon = Number(geo.longitude);
            conns.push({ ip, pin: globe.addPin(lat, lon, "", 1.2) });
            const mark = globe.addMarker(lat, lon, "", true);
            setTimeout(() => mark.remove(), 3000);
        }
    }

    export function removeMarkers(): void {
        if (!globe) return;
        globe.markers.forEach((marker) => marker.remove());
        globe.markers = [];
    }

    export function removePins(): void {
        if (!globe) return;
        globe.pins.forEach((pin) => pin.remove());
        globe.pins = [];
    }

    function getRandomInRange(from: number, to: number, fixed: number): number {
        return Number((Math.random() * (to - from) + from).toFixed(fixed));
    }

    export function updateLoc(): void {
        if (w.mods.netstat.offline) {
            if (!offlineShown) {
                offlineShown = true;
                rootEl.setAttribute("class", "offline");
                headerInfo.innerText = "(OFFLINE)";
                pinEpoch++;
                removePins();
                removeMarkers();
                conns = [];
                lastgeo = { latitude: 0, longitude: 0 };
            }
        } else {
            offlineShown = false;
            // Online again: clear the overlay now, like Conninfo,
            // not after the geo lookup — a geo failure (catch
            // below) left OFFLINE painted over a live connection.
            if (rootEl.getAttribute("class") !== "") rootEl.setAttribute("class", "");
            updateConOnlineConnection().catch(() => {
                headerInfo.innerText = "UNKNOWN";
            });
        }
    }

    async function updateConOnlineConnection(): Promise<void> {
        const newgeo = (w.mods.netstat.ipinfo as { geo?: unknown } | null)?.geo as { latitude: number; longitude: number } | null;
        if (!newgeo) throw new Error("No geo record for external IP");
        newgeo.latitude = Math.round(newgeo.latitude * 10000) / 10000;
        newgeo.longitude = Math.round(newgeo.longitude * 10000) / 10000;
        if (newgeo.latitude !== lastgeo.latitude || newgeo.longitude !== lastgeo.longitude) {
            headerInfo.innerText = `${newgeo.latitude}, ${newgeo.longitude}`;
            pinEpoch++;
            removePins();
            removeMarkers();
            conns = [];
            if (globe) {
                locPin = globe.addPin(newgeo.latitude, newgeo.longitude, "", 1.2);
                locMarker = globe.addMarker(newgeo.latitude, newgeo.longitude, "", false, 1.2);
            }
        }
        lastgeo = newgeo;
        if (rootEl.getAttribute("class") !== "") rootEl.setAttribute("class", "");
    }

    export function updateConns(): boolean | undefined {
        if (!globe || w.mods.netstat.offline) return false;
        w.si
            .networkConnections()
            .then((list: { peeraddress: string; state: string }[]) => {
                // Went offline/destroyed while listing: pins were
                // already cleared, do not resurrect them.
                if (destroyed || offlineShown || w.mods.netstat.offline || !globe) return;
                // Multiplicity counts, not a list scanned with
                // indexOf+splice per existing conn (O(n^2) on a busy
                // host, every 3s poll). Duplicate IPs keep one pin
                // per connection, as before.
                const wanted = new Map<string, number>();
                for (const conn of list) {
                    const ip = conn.peeraddress;
                    if (conn.state === "ESTABLISHED" && ip !== "0.0.0.0" && ip !== "127.0.0.1" && ip !== "::") {
                        wanted.set(ip, (wanted.get(ip) ?? 0) + 1);
                    }
                }
                const kept: typeof conns = [];
                for (const conn of conns) {
                    const count = wanted.get(conn.ip) ?? 0;
                    if (count > 0) {
                        wanted.set(conn.ip, count - 1);
                        kept.push(conn);
                    } else {
                        conn.pin.remove();
                    }
                }
                conns = kept;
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
        addRandomConnectedMarkers,
        addTemporaryConnectedMarker,
        removeMarkers,
        removePins,
        updateLoc,
        updateConns,
    };

    onMount(() => {
        if (w.mods) w.mods.globe = api;

        // Globe construction can throw when WebGL is unavailable
        // (ENCOM dereferences a null context). That used to die
        // silently inside the timer, leaving a blank panel with
        // no trace; log it through the bridge and retry once in
        // case the GPU process was still starting.
        const buildGlobe = async (attempt: number): Promise<void> => {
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
                    buildTimer = setTimeout(() => void buildGlobe(attempt + 1), 3000);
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

            globeVisible = true;
            if (typeof IntersectionObserver !== "undefined") {
                observer = new IntersectionObserver((entries) => {
                    globeVisible = entries.some((e) => e.isIntersecting);
                });
                observer.observe(container);
            }
            globe.init(w.theme.colors.light_black, () => {
                startAnimate();
                w.audioManager.scan.play();
            });

            resizeHandler = () => {
                const canvas = rootEl.querySelector("canvas") as HTMLElement;
                if (!canvas || !globe) return;
                globe.camera.aspect = canvas.offsetWidth / canvas.offsetHeight;
                globe.camera.updateProjectionMatrix();
                globe.renderer.setSize(canvas.offsetWidth, canvas.offsetHeight);
            };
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
                globe = undefined;
                console.warn("LocationGlobe: globe construction failed", e);
                w.edex.log.log("error", `LocationGlobe: globe construction failed (attempt ${attempt}): ${String(e)}`);
                if (attempt < 2 && !destroyed && placeholder.isConnected) {
                    buildTimer = setTimeout(() => void buildGlobe(attempt + 1), 3000);
                }
            }
        };
        buildTimer = setTimeout(() => void buildGlobe(1), 2000);

        updaterTimer = setTimeout(() => {
            updateLoc();
            locUpdater = pollWhileVisible(() => updateLoc(), 2000);
            updateConns();
            connsUpdater = pollWhileVisible(() => updateConns(), 3000);
        }, 4000);
    });

    onDestroy(() => {
        destroyed = true;
        pinEpoch++;
        clearTimeout(buildTimer);
        clearTimeout(updaterTimer);
        clearTimeout(animateTimer);
        cancelAnimationFrame(rafId);
        locUpdater?.clear();
        connsUpdater?.clear();
        if (observer) observer.disconnect();
        if (resizeHandler) window.removeEventListener("resize", resizeHandler);
    });
</script>

<div id="mod_globe" bind:this={rootEl}><div id="mod_globe_innercontainer" bind:this={container}><h1>WORLD VIEW<i>GLOBAL NETWORK MAP</i></h1><h2>ENDPOINT LAT/LON<i class="mod_globe_headerInfo" bind:this={headerInfo}>0.0000, 0.0000</i></h2><div id="mod_globe_canvas_placeholder" bind:this={placeholder}></div><h3>OFFLINE</h3></div></div>
