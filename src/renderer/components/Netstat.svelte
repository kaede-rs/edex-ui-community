<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

    // Child order is load-bearing (positional CSS selectors).
    // Other panels read window.mods.netstat.offline/.iface/
    // .ipinfo and call .geoLookup(), so onMount publishes a
    // live-getter object there.
    type NetworkInterface = {
        iface: string;
        operstate: string;
        internal: boolean;
        ip4: string;
        mac: string;
    };

    // aria-busy until the first update completes (UNKNOWN/--
    // placeholders are not a state yet).
    let loaded = $state(false);
    let iname = $state("");
    let stateText = $state("UNKNOWN");
    let ipv4Text = $state("--.--.--.--");
    let pingText = $state("--ms");

    let offline = false;
    const lastconn = { finished: false }; // Prevent geoip lookup attempt until maxminddb is loaded
    let iface: string | null = null;
    const failedAttempts: Record<string, number> = {};
    let runsBeforeGeoIPUpdate = 0;
    let pollCount = 0;
    let internalIPv4: string | undefined;
    let ipinfo: { ip: string; geo: unknown } | undefined;
    let lastPing: number | undefined;
    let lastPingOffline = false;
    let infoUpdater: PollHandle | undefined;
    // Generation token: overlapping updateInfo runs (slow
    // external-IP/ping vs the 2s poll) resolve out of order;
    // only the latest run may write shared state/display.
    let updateToken = 0;

    export function getIface(): string | null {
        return iface;
    }

    export function isOffline(): boolean {
        return offline;
    }

    export function getIpinfo(): { ip: string; geo: unknown } | undefined {
        return ipinfo;
    }

    // GeoIP lives in main (edex.geo): lookup() returns an IP's
    // location object or null; lastconn.finished means the
    // MaxMind reader is loaded.
    export async function geoLookup(ip: string): Promise<unknown> {
        // GeoIP is opt-in (default off): without it the bridge
        // lookup can only return null, so pin/marker callers
        // polling every few seconds must not reach the bridge
        // at all.
        if (window.settings.geoIpLookup !== true) return null;
        try {
            return await window.edex.geo.lookup(ip);
        } catch {
            // Bridge/DB failure reads as "no geo record": pin
            // callers skip the IP instead of rejecting per poll.
            return null;
        }
    }

    // The one offline display: no interface, OFFLINE, placeholder
    // IPv4/PING. (A failed ping with a live interface keeps the
    // interface name instead, so it does not go through here.)
    function showOffline(): void {
        loaded = true;
        iface = null;
        iname = "Interface: (offline)";
        offline = true;
        stateText = "OFFLINE";
        ipv4Text = "--.--.--.--";
        pingText = "--ms";
        // No stale external IP / ping may survive into the
        // offline display or the globe's ipinfo.
        ipinfo = undefined;
        internalIPv4 = undefined;
        lastPing = undefined;
        lastPingOffline = false;
        pollCount = 0;
        runsBeforeGeoIPUpdate = 0;
    }

    export async function updateInfo(): Promise<void> {
        if (document.hidden) return;
        const token = ++updateToken;
        const isCurrent = (): boolean => token === updateToken;
        // The GeoIP DB loads lazily in main; poll its readiness
        // until the first successful check.
        if (!lastconn.finished) {
            // A rejected readiness probe is "not ready yet":
            // retry next poll instead of rejecting updateInfo
            // and skipping the interface/ping update below.
            const ready = await window.edex.geo.ready().catch(() => false);
            if (!isCurrent()) return;
            lastconn.finished = ready;
        }
        window.si.networkInterfaces().then(async (data: NetworkInterface[]) => {
            if (!isCurrent()) return;
            let offlineNow = false;

            // No interfaces at all: data[0] is undefined and
            // the selection loops below would throw on it,
            // freezing the panel on its last state.
            if (!data || data.length === 0) {
                showOffline();
                return;
            }

            let net = data[0] as NetworkInterface;
            let netID = 0;

            if (typeof window.settings.iface === "string") {
                while (net.iface !== window.settings.iface) {
                    netID++;
                    if (data[netID]) {
                        net = data[netID] as NetworkInterface;
                    } else {
                        // No detected interface has the custom iface name, fallback to automatic detection on next loop
                        window.settings.iface = false;
                        loaded = true;
                        return false;
                    }
                }
            } else {

                while (net.operstate !== "up" || net.internal === true || net.ip4 === "" || net.mac === "") {
                    netID++;
                    if (data[netID]) {
                        net = data[netID] as NetworkInterface;
                    } else {
                        showOffline();
                        // Return, not break: falling through
                        // would re-label this dead interface
                        // as the active one and ping from it.
                        return;
                    }
                }
            }

            if (net.ip4 !== internalIPv4) {
                runsBeforeGeoIPUpdate = 0;
                // Ping result belongs to the old interface.
                lastPing = undefined;
                lastPingOffline = false;
                pollCount = 0;
            }

            iface = net.iface;
            internalIPv4 = net.ip4;
            iname = "Interface: " + net.iface;

            if (net.ip4 !== "127.0.0.1") {
                if (window.settings.externalIpLookup === false) {
                    // Opted out after a lookup already landed:
                    // clear the display and ipinfo instead of
                    // leaving the external IP up indefinitely.
                    // runsBeforeGeoIPUpdate=0 so re-enabling
                    // fetches on the next poll.
                    ipinfo = undefined;
                    ipv4Text = "--.--.--.--";
                    runsBeforeGeoIPUpdate = 0;
                } else if (runsBeforeGeoIPUpdate === 0 && lastconn.finished) {
                    try {
                        const ip = await window.edex.net.getExternalIp(net.ip4);
                        if (!isCurrent()) return;
                        const geo = await geoLookup(ip);
                        if (!isCurrent()) return;
                        // A null geo (private/IPv6-without-record IP)
                        // is not an error: show the IP anyway and back
                        // off like a success, instead of throwing and
                        // retrying (and logging) every poll.
                        ipinfo = { ip, geo };

                        // The cell is labelled IPv4: an IPv6
                        // external address does not belong in it
                        // (truncated or otherwise), so fall back
                        // to the empty placeholder. Label only -
                        // ipinfo keeps the full address for
                        // geo/globe.
                        ipv4Text = /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : "--.--.--.--";

                        runsBeforeGeoIPUpdate = 10;
                    } catch (e) {
                        if (!isCurrent()) return;
                        // Cap distinct error keys (messages embed
                        // varying detail): oldest evicted first,
                        // so the map cannot grow for the session.
                        const errorKey = String(e);
                        if (!(errorKey in failedAttempts)) {
                            const keys = Object.keys(failedAttempts);
                            while (keys.length >= 32) delete failedAttempts[keys.shift() as string];
                        }
                        const attempts = (failedAttempts[errorKey] || 0) + 1;
                        failedAttempts[errorKey] = attempts;
                        // Log the first failures only, but never
                        // return here: that skipped the ping
                        // below, and with runsBeforeGeoIPUpdate
                        // still 0 every later poll retried the
                        // lookup and returned again, freezing
                        // STATE/PING forever. Back off like a
                        // success and fall through to ping.
                        if (attempts <= 2) {
                            console.warn(e);
                            window.edex.log.log("note", "NetStat: Error parsing data from myexternalip.com");
                            window.edex.log.log("debug", `Error: ${e}`);
                        }
                        runsBeforeGeoIPUpdate = 10;
                    }
                } else if (runsBeforeGeoIPUpdate !== 0) {
                    runsBeforeGeoIPUpdate = runsBeforeGeoIPUpdate - 1;
                }

                // Ping at 10s, not every 2s poll: it is a TCP
                // connect + bridge round trip for a label that
                // changes slowly. Offline state still refreshes
                // on the ping cadence; interface/IP at 2s. A
                // failed ping is cached too, or offline hosts
                // would be re-pinged every poll.
                pollCount++;
                let p: number | undefined;
                if (pollCount % 5 !== 1 && (lastPing !== undefined || lastPingOffline)) {
                    offlineNow = lastPingOffline === true;
                    p = lastPing;
                } else {
                    p = (await window.edex.net.ping(window.settings.pingAddr || "1.1.1.1", 80, net.ip4).catch(() => {
                        // Ping failure is the offline signal
                        // itself, not an error to propagate.
                        offlineNow = true;
                    })) as number | undefined;
                    if (!isCurrent()) return;
                    lastPing = p;
                    lastPingOffline = offlineNow;
                }

                offline = offlineNow;
                loaded = true;
                if (offlineNow) {
                    stateText = "OFFLINE";
                    ipv4Text = "--.--.--.--";
                    pingText = "--ms";
                } else {
                    stateText = "ONLINE";
                    pingText = Math.round(p as number) + "ms";
                }
            } else {
                // Loopback-only (pinned iface): no external IP
                // or ping to report. Clear explicitly — falling
                // through left the previous ONLINE state, ping
                // and ipinfo up forever.
                offline = true;
                loaded = true;
                stateText = "OFFLINE";
                ipv4Text = "--.--.--.--";
                pingText = "--ms";
                ipinfo = undefined;
                lastPing = undefined;
                runsBeforeGeoIPUpdate = 0;
            }
        })
        .catch(() => {
            if (!isCurrent()) return;
            // si call itself failed: same offline display as
            // an empty interface list, retried next poll,
            // instead of an unhandled rejection per poll.
            showOffline();
        });
    }

    onMount(() => {
        if (window.mods) {
            // Live getters: conninfo/locationGlobe read these
            // fields off window.mods.netstat.
            window.mods.netstat = {
                get iface() {
                    return iface;
                },
                get offline() {
                    return offline;
                },
                get ipinfo() {
                    return ipinfo;
                },
                geoLookup,
                updateInfo,
            };
        }
        void updateInfo();
        infoUpdater = pollWhileVisible(() => {
            void updateInfo();
        }, 2000);
    });
    onDestroy(() => {
        updateToken++;
        infoUpdater?.clear();
    });
</script>

<div id="mod_netstat" role="region" aria-label="Network status" aria-busy={!loaded}><div id="mod_netstat_inner"><h1>NETWORK STATUS<i id="mod_netstat_iname" title={iname}>{iname}</i></h1><div id="mod_netstat_innercontainer"><div><h1>STATE</h1><h2>{stateText}</h2></div><div><h1>IPv4</h1><h2>{ipv4Text}</h2></div><div><h1>PING</h1><h2>{pingText}</h2></div></div></div></div>
