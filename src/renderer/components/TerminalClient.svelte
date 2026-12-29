<script module lang="ts">
    import type { TerminalClientHandle, TerminalClientOptions, XTermLike } from "./componentTypes.js";

    export type { TerminalClientHandle, TerminalClientOptions, XTermLike };
</script>

<script lang="ts">
    import { onDestroy } from "svelte";
    import { sanitizePasteText } from "../../lib/pasteSanitize.js";
    import { terminalFitCorrection } from "../../lib/terminalFit.js";
    import { terminalFontSize } from "../../lib/terminalFontSize.js";
    import { shouldLoadLigatures } from "../../lib/terminalLigatures.js";
    import { sameWindowSize, windowSizeSnapshot, type WindowSize } from "../../lib/resizeThrottle.js";
    import { formatTerminalDimension } from "../../lib/terminalSize.js";
    import { chunkTerminalInput } from "../inputChunk.js";

    // Renders no markup: xterm imperatively owns the
    // pre#terminalN element the shell already created. Init runs
    // synchronously so mount() returns with handle.term usable
    // (callers writeln/focus immediately). Props read once.
    let props: { options: TerminalClientOptions; handle: TerminalClientHandle } = $props();
    // svelte-ignore state_referenced_locally -- handle/props settled at mount, never reassigned
    const { options: opts, handle } = props;

    // Renderer globals produced elsewhere (see context.ts).
    const w = window;

    if (opts.role !== "client") throw new Error("Unknown purpose");
    if (!opts.parentId) throw new Error("Missing options");

    // initUI publishes the xterm ESM export as window.Terminal
    // and loads fit as a UMD classic script, which sets a
    // namespace object (window.FitAddon.FitAddon). The socket is
    // wired manually instead of AttachAddon so each term.write()
    // callback can ack parsed output to the server (flow control:
    // server holds output past 1MiB unacked instead of piling it
    // into xterm's parse queue).
    const xTerm = w.Terminal;
    const { FitAddon } = w.FitAddon;

    let port = opts.port || 3000;
    let cwd = "";
    // Set by destroy() (below): stops re-subscription, any
    // in-flight connect retry, and the addon imports below from
    // resurrecting a torn-down tab. Declared before the addon
    // IIFE so its completion checks read the live value.
    let destroyed = false;
    handle.xTerm = xTerm;
    handle.port = port;
    handle.cwd = cwd;
    handle.oncwdchange = () => {};

    function sendSizeToServer(): void {
        // Clamp to the bridge's 1-1000 range
        // (parseTerminalResize), or validation drops the resize
        // and the PTY keeps a stale size.
        const clamp = (value: number): string => formatTerminalDimension(Math.trunc(value) || 1);
        w.edex.terminal.send(port, "Resize", clamp(term.cols), clamp(term.rows));
    }

    // Terminal palette: computed in main (edex.terminal
    // .computeColors, cached as window.termColors by _loadTheme)
    // because `color` is CJS-only. If the cache is missing (theme
    // load failed), fall back to the unfiltered base colors.
    const termColors = w.termColors || {};

    // Configured size is physical px (upstream/XWayland DPR 1);
    // divide by devicePixelRatio so native-Wayland fractional
    // scaling doesn't enlarge glyphs. See lib/terminalFontSize.js.
    const configuredFontSize = w.theme.terminal.fontSize || w.settings.termFontSize || 15;

    const term = new xTerm({
        cols: 80,
        rows: 24,
        cursorBlink:
            w.theme.terminal.cursorBlink !== false &&
            !(typeof window.matchMedia === "function" &&
                window.matchMedia("(prefers-reduced-motion: reduce)").matches),
        screenReaderMode: true,
        cursorStyle: w.theme.terminal.cursorStyle || "block",
        allowTransparency: w.theme.terminal.allowTransparency || false,
        fontFamily: w.theme.terminal.fontFamily || "Fira Mono",
        fontSize: terminalFontSize(configuredFontSize, window.devicePixelRatio),
        fontWeight: w.theme.terminal.fontWeight || "normal",
        fontWeightBold: w.theme.terminal.fontWeightBold || "bold",
        letterSpacing: w.theme.terminal.letterSpacing || 0,
        lineHeight: w.theme.terminal.lineHeight || 1,
        scrollback: 1500,
        bellStyle: "none",
        // OSC 8 links are terminal output (untrusted): only
        // http(s) reaches the bridge opener (which confirms
        // non-release URLs in main); every other scheme is
        // refused here, never handed to the OS. Explicit
        // handler replaces xterm's default window.open path.
        linkHandler: {
            allowNonHttpProtocols: false,
            activate: (_event: MouseEvent, uri: string) => {
                let parsed: URL;
                try {
                    parsed = new URL(uri);
                } catch {
                    return;
                }
                if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
                if (parsed.username || parsed.password) return;
                w.edex.shell.openExternal(parsed.href).catch((err: unknown) => console.warn(err));
            },
        },
        theme: {
            foreground: w.theme.terminal.foreground,
            background: w.theme.terminal.background,
            cursor: w.theme.terminal.cursor,
            cursorAccent: w.theme.terminal.cursorAccent,
            selection: w.theme.terminal.selection,
            black: w.theme.colors.black || termColors.black || "#2e3436",
            red: w.theme.colors.red || termColors.red || "#cc0000",
            green: w.theme.colors.green || termColors.green || "#4e9a06",
            yellow: w.theme.colors.yellow || termColors.yellow || "#c4a000",
            blue: w.theme.colors.blue || termColors.blue || "#3465a4",
            magenta: w.theme.colors.magenta || termColors.magenta || "#75507b",
            cyan: w.theme.colors.cyan || termColors.cyan || "#06989a",
            white: w.theme.colors.white || termColors.white || "#d3d7cf",
            brightBlack: w.theme.colors.brightBlack || termColors.brightBlack || "#555753",
            brightRed: w.theme.colors.brightRed || termColors.brightRed || "#ef2929",
            brightGreen: w.theme.colors.brightGreen || termColors.brightGreen || "#8ae234",
            brightYellow: w.theme.colors.brightYellow || termColors.brightYellow || "#fce94f",
            brightBlue: w.theme.colors.brightBlue || termColors.brightBlue || "#729fcf",
            brightMagenta: w.theme.colors.brightMagenta || termColors.brightMagenta || "#ad7fa8",
            brightCyan: w.theme.colors.brightCyan || termColors.brightCyan || "#34e2e2",
            brightWhite: w.theme.colors.brightWhite || termColors.brightWhite || "#eeeeec",
        },
    });
    handle.term = term;
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(document.getElementById(opts.parentId));
    // Ligatures first, so the WebGL glyph atlas picks up the
    // font-feature settings (upstream guidance); WebGL layered
    // on top with a DOM-renderer fallback — a failed context
    // must not throw at terminal construction. The ligatures
    // addon ships ESM-only; dynamic import() from the file://
    // page loads it sandboxed. Failure is a quiet
    // no-op, not a warning on every terminal creation.
    (async () => {
        // Start both imports now (fetch/parse in parallel);
        // loadAddon order stays ligatures-then-WebGL, ligatures
        // failure quiet, WebGL failure warned.
        // No-ligature fonts (Fira Mono default) skip the ~195KB
        // addon import; unknown fonts load it. Theme/font change
        // reloads the page (themeChanger), so the gate re-runs.
        const ligaturesImport = shouldLoadLigatures(
            typeof w.theme.terminal.fontFamily === "string" ? w.theme.terminal.fontFamily : "Fira Mono"
        )
            ? import("./node_modules/@xterm/addon-ligatures/lib/addon-ligatures.mjs").then(
                  (module) => module.LigaturesAddon,
                  () => null
              )
            : Promise.resolve(null);
        // ESM build (127KB vs the UMD build's 248KB),
        // dynamic-imported by path like ligatures above.
        const webglImport = import("./node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs").then(
            (module) => ({ WebglAddon: module.WebglAddon, error: null }),
            (error: unknown) => ({ WebglAddon: null, error })
        );
        const LigaturesAddon = await ligaturesImport;
        // Destroyed while importing: loadAddon on a disposed
        // terminal throws / leaks the WebGL context.
        if (destroyed) return;
        if (LigaturesAddon) {
            try {
                term.loadAddon(new LigaturesAddon());
            } catch {
                // Ligatures unavailable; terminal works without.
            }
        }
        const { WebglAddon, error } = await webglImport;
        if (destroyed) return;
        if (WebglAddon) {
            try {
                const webglAddon = new WebglAddon();
                webglAddon.onContextLoss(() => webglAddon.dispose());
                term.loadAddon(webglAddon);
            } catch (e) {
                console.warn("WebGL renderer unavailable, using the DOM renderer.", e);
            }
        } else {
            console.warn("WebGL renderer unavailable, using the DOM renderer.", error);
        }
    })();
    term.attachCustomKeyEventHandler((e) => {
        // Terminal may connect before the on-screen keyboard
        // exists (early creation); hardware keys still work.
        if (w.keyboard) w.keyboard.keydownHandler(e);
        return true;
    });
    // Prevent soft-keyboard on touch devices #733, scoped to
    // this terminal's own textarea (a document-wide query
    // would hit every tab's).
    const parent = document.getElementById(opts.parentId) as HTMLElement;
    parent.querySelectorAll(".xterm-helper-textarea").forEach((textarea) => textarea.setAttribute("readonly", "readonly"));
    term.focus();

    // Announce + subscribe for the current port; re-run when
    // a connect retry learns the main terminal moved ports
    // (bind-conflict retry in main), so cwd/process updates
    // follow the socket to the new channel.
    let unsubscribeMessages: (() => void) | null = null;
    function announceToServer(): void {
        if (destroyed) return;
        if (unsubscribeMessages) unsubscribeMessages();
        w.edex.terminal.send(port, "Renderer startup");
        unsubscribeMessages = w.edex.terminal.onMessage(port, (...args: string[]) => {
            switch (args[0]) {
                case "New cwd":
                    cwd = args[1] as string;
                    handle.cwd = cwd;
                    handle.oncwdchange(cwd);
                    break;
                case "Fallback cwd":
                    cwd = "FALLBACK |-- " + (args[1] as string);
                    handle.cwd = cwd;
                    handle.oncwdchange(cwd);
                    break;
                case "New process":
                    if (handle.onprocesschange) {
                        handle.onprocesschange(args[1] as string);
                    }
                    break;
                default:
                    return;
            }
        });
    }
    announceToServer();
    handle.resendCWD = () => {
        handle.oncwdchange(cwd || null);
    };

    // The terminal socket requires a per-launch token that
    // main delivers only through the bridge; the
    // server binds loopback and rejects tokenless handshakes,
    // so other local processes / web pages cannot get a shell.
    let socket: WebSocket | null = null;
    handle.socket = null;
    // term.onData/onBinary subscriptions, registered once on first
    // socket open (input goes through write(), which queues while
    // disconnected, exactly like handle.write).
    let ioSubscriptions: { dispose: () => void }[] = [];
    function wireTerminalIo(): void {
        if (ioSubscriptions.length) return;
        ioSubscriptions = [
            term.onData((data) => write(data)),
            term.onBinary((data) => {
                if (socket && socket.readyState === WebSocket.OPEN) {
                    const bytes = new Uint8Array(data.length);
                    for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
                    socket.send(bytes);
                }
            }),
        ];
    }
    let socketQueue: string[] = [];
    let socketQueueBytes = 0;
    // Overflow notice is once per disconnect: every keystroke
    // past the cap must not add another line to the terminal.
    let queueDropNotified = false;
    // onclose fires exactly once: the socket close event and
    // a failed connect attempt both lead here, and the tab
    // teardown behind onclose is not idempotent.
    let closeNotified = false;
    function notifyClose(e: unknown): void {
        if (closeNotified) return;
        closeNotified = true;
        // Release listeners/subscription/socket before the tab
        // teardown in onclose wipes the container, or extra tabs
        // leak all three per close.
        if (handle.destroy) handle.destroy();
        if (handle.onclose) handle.onclose(e);
    }
    // Each connect step gets a deadline: a getConnection that
    // never answers or a socket that neither opens nor closes
    // otherwise wedges the retry loop forever.
    const CONNECT_TIMEOUT_MS = 3000;
    function withConnectTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
        let timer: ReturnType<typeof setTimeout>;
        return Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`${label} timed out after ${CONNECT_TIMEOUT_MS}ms`)),
                    CONNECT_TIMEOUT_MS
                );
            }),
        ]).finally(() => clearTimeout(timer));
    }
    // Reconnect budget for post-open drops, same 40 as the
    // connect attempts below: a server that accepts then drops
    // immediately must not loop forever. A connection that lived
    // 10s was stable, so its drop starts a fresh budget.
    let openedAt = 0;
    let reconnectAttempts = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    // One notice per drop episode (the connect loop retries
    // silently behind it), in the same bold bracket style as
    // the final disconnected line; cleared by the reconnected
    // notice on the next open. First connect stays silent:
    // the server simply may not exist yet at boot.
    let reconnectNoticeShown = false;
    function scheduleReconnect(): boolean {
        if (Date.now() - openedAt >= 10000) reconnectAttempts = 0;
        if (reconnectAttempts >= 40) return false;
        reconnectAttempts++;
        // Acks belong to the dead socket; queued input survives
        // and flushes on the next open.
        flushAck();
        socket = null;
        handle.socket = null;
        console.warn(`Terminal socket dropped; reconnecting (attempt ${reconnectAttempts})`);
        if (!reconnectNoticeShown) {
            reconnectNoticeShown = true;
            term.writeln("\x1b[1m[terminal disconnected: reconnecting…]\x1b[0m");
        }
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!destroyed) startConnect();
        }, 250);
        return true;
    }
    async function connectOnce(): Promise<void> {
        const connection = await withConnectTimeout(w.edex.terminal.getConnection(port), "terminal connection");
        if (destroyed) throw new Error("terminal destroyed");
        // Token in the subprotocol header, not the URL.
        const newSocket = new WebSocket(`ws://127.0.0.1:${connection.port}/`, ["edex-terminal", connection.token]);
        socket = newSocket;
        handle.socket = newSocket;
        newSocket.addEventListener("message", onSocketMessage);
        await new Promise<void>((resolve, reject) => {
            let opened = false;
            const openTimer = setTimeout(() => {
                // Neither open nor close arrived: abandon this
                // socket so the retry loop can try again.
                try {
                    newSocket.close();
                } catch {
                    // Already gone.
                }
                if (socket === newSocket) {
                    socket = null;
                    handle.socket = null;
                }
                reject(new Error(`terminal socket open timed out after ${CONNECT_TIMEOUT_MS}ms`));
            }, CONNECT_TIMEOUT_MS);
            newSocket.onopen = () => {
                clearTimeout(openTimer);
                // Any throw here (IO wiring, queue flush, fit)
                // must settle the connect promise: the open timer
                // is already cleared, so an escaping throw left
                // connect pending forever with no retry/close.
                const queued = socketQueue;
                socketQueue = [];
                socketQueueBytes = 0;
                queueDropNotified = false;
                let sent = 0;
                try {
                    opened = true;
                    openedAt = Date.now();
                    if (reconnectNoticeShown) {
                        reconnectNoticeShown = false;
                        term.writeln("\x1b[1m[terminal reconnected]\x1b[0m");
                    }
                    wireTerminalIo();
                    for (const chunk of queued) {
                        newSocket.send(chunk);
                        sent++;
                    }
                    fit();
                    resolve();
                } catch (err) {
                    // Unsent input survives for the retry; sent
                    // chunks are not replayed.
                    const unsent = queued.slice(sent);
                    socketQueue = unsent.concat(socketQueue);
                    socketQueueBytes = socketQueue.reduce((sum, chunk) => sum + chunk.length, 0);
                    opened = false;
                    try {
                        newSocket.close();
                    } catch {
                        // Already gone.
                    }
                    if (socket === newSocket) {
                        socket = null;
                        handle.socket = null;
                    }
                    reject(err instanceof Error ? err : new Error(String(err)));
                }
            };
            newSocket.onerror = (e) => {
                console.warn("Terminal socket error", e);
            };
            newSocket.onclose = (e) => {
                clearTimeout(openTimer);
                if (opened) {
                    // Main terminal: a socket drop is not a shell
                    // exit (main quits the app on shell exit and
                    // waits for the frontend on disconnect), so
                    // re-enter the connect loop instead of tearing
                    // the tab down. Extra tabs have no server left
                    // to reconnect to (bridge tears it down on
                    // disconnect), so their drop stays terminal.
                    if (opts.retryConnect && !destroyed && scheduleReconnect()) return;
                    notifyClose(e);
                } else {
                    reject(new Error(`could not connect on port ${connection.port}`));
                }
            };
        });
    }
    // The main terminal retries for a while: it is created
    // before the server exists, and main may move it to the
    // next port when the probed one is taken in the
    // probe->bind window, so each attempt re-reads the
    // actual port from getAppInfo. Extra tabs spawn only
    // after main confirms the bind, so one attempt is
    // enough there and failure tears the tab down promptly.
    async function connectSocket(): Promise<void> {
        const attempts = opts.retryConnect ? 40 : 1;
        let lastError: Error | null = null;
        for (let attempt = 0; attempt < attempts; attempt++) {
            if (destroyed) return;
            if (opts.retryConnect) {
                try {
                    const info = await withConnectTimeout(w.edex.app.getAppInfo(), "terminal port lookup");
                    if (typeof info.terminalPort === "number" && Number.isInteger(info.terminalPort) && info.terminalPort !== port) {
                        port = info.terminalPort;
                        handle.port = port;
                        announceToServer();
                    }
                } catch {
                    // Keep the current port; connect may still work.
                }
            }
            try {
                await connectOnce();
                return;
            } catch (err) {
                if (destroyed) return;
                lastError = err as Error;
            }
            if (attempt + 1 < attempts) {
                await new Promise<void>((resolve) => setTimeout(resolve, 250));
            }
        }
        throw lastError || new Error("terminal connect failed");
    }

    // Ack coalescing: one ack frame per parsed chunk was a
    // socket send per output burst fragment. Batch to 64KiB or
    // 16ms — far inside the server's 1MiB unacked window, so
    // flow control never stalls waiting for the timer. Pending
    // acks belong to their socket: a reconnect must not inherit
    // credit for output the new connection never sent.
    let pendingAckChars = 0;
    let pendingAckSocket: WebSocket | null = null;
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    function flushAck(): void {
        if (ackTimer !== null) clearTimeout(ackTimer);
        ackTimer = null;
        if (pendingAckChars > 0 && pendingAckSocket && pendingAckSocket.readyState === WebSocket.OPEN) {
            pendingAckSocket.send(`\0edex-ack:${pendingAckChars}`);
        }
        pendingAckChars = 0;
        pendingAckSocket = null;
    }
    function queueAck(ackSocket: WebSocket | null, chars: number): void {
        if (pendingAckSocket !== null && pendingAckSocket !== ackSocket) flushAck();
        pendingAckSocket = ackSocket;
        pendingAckChars += chars;
        if (pendingAckChars >= 65536) flushAck();
        else if (ackTimer === null) ackTimer = setTimeout(flushAck, 16);
    }

    let lastSoundFX = Date.now();
    const recentMarkerIps = new Map<string, number>();
    let lastRefit = Number.NaN; // unset until first fit(), as in the class
    let lastFitSize: WindowSize | null = null;
    function onSocketMessage(e: MessageEvent): void {
        // Output -> xterm, acking parsed chars back to the server
        // (prefix literal must match terminalServer.ts). Acks for
        // a socket that closed mid-parse are dropped with it; the
        // server resets its window on disconnect/timeout.
        if (typeof e.data === "string" && e.data) {
            const ackSocket = socket;
            const ackChars = e.data.length;
            term.write(e.data, () => queueAck(ackSocket, ackChars));
        }
        const d = Date.now();

        if (d - lastSoundFX > 100) {
            if (w.passwordMode === "false") w.audioManager.stdout!.play();
            lastSoundFX = d;
        }
        // Periodic refit only when the window actually changed
        // since the last fit (resize path fits promptly; this is
        // the backstop for a missed resize, not a 10s layout tax).
        if (d - lastRefit > 10000 && !sameWindowSize(windowSizeSnapshot(window), lastFitSize)) {
            fit();
        }

        if (!w.settings.experimentalGlobeFeatures) return;
        // Scan only complete recent lines, bounded: a huge
        // output burst must not regex the whole chunk.
        const text = typeof e.data === "string" ? e.data.slice(-4096) : "";
        let ips: string[] | null = text.match(
            /((25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)/g
        );
        if (ips !== null && ips.length >= 1) {
            // Bounded: output repeating IPs (logs, ping) must not
            // spawn a geo lookup + pin per chunk. Per-IP cooldown
            // covers the marker's 3s life and then some.
            const now = Date.now();
            let added = 0;
            for (const ip of new Set(ips)) {
                if (added >= 8) break;
                if (now - (recentMarkerIps.get(ip) ?? 0) < 10000) continue;
                recentMarkerIps.delete(ip);
                recentMarkerIps.set(ip, now);
                added++;
                w.mods.globe
                    .addTemporaryConnectedMarker(ip)
                    .catch((err: unknown) => console.warn(err));
            }
            // Hard cap, oldest first (Map insertion order, refreshed
            // on re-add above): expiry-only pruning let a burst of
            // fresh IPs grow the map without bound inside the
            // cooldown window.
            while (recentMarkerIps.size > 256) {
                recentMarkerIps.delete(recentMarkerIps.keys().next().value as string);
            }
        }
    }
    function startConnect(): void {
        connectSocket().catch((e) => {
            if (destroyed) return;
            console.warn("Terminal socket connect failed", e);
            term.writeln(`\x1b[1m[terminal disconnected: ${e.message}]\x1b[0m`);
            notifyClose(e);
        });
    }
    startConnect();

    // Named handlers so destroy() can remove them: anonymous
    // listeners on the reused tab container accumulated per
    // extra-terminal open/close cycle.
    const onWheel = (e: WheelEvent): void => {
        term.scrollLines(Math.round(e.deltaY / 10));
    };
    parent.addEventListener("wheel", onWheel);
    let lastTouchY: number | null = null;
    const onTouchStart = (e: TouchEvent): void => {
        lastTouchY = e.targetTouches[0]!.screenY;
    };
    const onTouchMove = (e: TouchEvent): void => {
        if (lastTouchY !== null) {
            const y = e.changedTouches[0]!.screenY;
            const deltaY = y - lastTouchY;
            lastTouchY = y;
            term.scrollLines(-Math.round(deltaY / 10));
        }
    };
    const onTouchEnd = (): void => {
        lastTouchY = null;
    };
    parent.addEventListener("touchstart", onTouchStart);
    parent.addEventListener("touchmove", onTouchMove);
    parent.addEventListener("touchend", onTouchEnd);
    parent.addEventListener("touchcancel", onTouchEnd);

    // Native paste (Ctrl+V, Shift+Insert, context menu) reaches
    // xterm's own handler unsanitized: intercept in capture
    // phase on the container and route through the same
    // sanitization/confirm as the app-shortcut paste below.
    // Cross-source dedupe: a platform that fires both the
    // global shortcut and a paste event for one keypress must
    // not paste twice (same text, other source, <500ms).
    let lastPaste: { text: string; at: number; source: string } | null = null;
    function pasteText(raw: string, source: "shortcut" | "native"): void {
        if (destroyed) return;
        // Strip bracketed-paste escapes/control chars before
        // typing into the shell: a pasted ESC[201~ must not end
        // bracketed paste early and execute the rest.
        const text = sanitizePasteText(raw);
        if (!text) return;
        const now = Date.now();
        if (lastPaste && lastPaste.source !== source && lastPaste.text === text && now - lastPaste.at < 500) {
            return;
        }
        const multiline = /[\r\n]/.test(text);
        const bracketed = term.modes && term.modes.bracketedPasteMode;
        if (multiline && !bracketed && !window.confirm("Paste multiple lines into the terminal?")) {
            // Cancelled: record nothing, or the dedupe window
            // would also swallow the deliberate re-paste.
            return;
        }
        lastPaste = { text, at: now, source };
        if (multiline && bracketed) {
            write("\x1b[200~" + text + "\x1b[201~");
        } else {
            write(text);
        }
    }
    const onNativePaste = (e: ClipboardEvent): void => {
        e.preventDefault();
        e.stopPropagation();
        pasteText(e.clipboardData?.getData("text/plain") ?? "", "native");
    };
    parent.addEventListener("paste", onNativePaste, true);

    const helperTextarea = parent.querySelector(".xterm-helper-textarea") as HTMLElement;
    const onHelperKeydown = (e: KeyboardEvent): void => {
        if (e.key === "F11" && w.settings.allowWindowed) {
            e.preventDefault();
            w.toggleFullScreen();
        }
    };
    helperTextarea.addEventListener("keydown", onHelperKeydown);

    // Single teardown for everything this component registered
    // outside xterm itself (term.dispose stays with the tab
    // teardown in initUI's onclose). Idempotent; called from
    // notifyClose, onDestroy, or directly via the handle.
    // Contract: handle.onclose fires exactly once however the
    // terminal ends — socket close, failed connect, or destroy()
    // at any point, including while a connect attempt is still
    // in flight (getConnection pending, or socket created but
    // not yet open: those paths must not swallow the close, or
    // the tab teardown behind onclose never runs). destroy()
    // therefore ends in notifyClose; its closeNotified guard
    // keeps the socket's own close event (fired by the close()
    // below) and a late connect rejection from re-firing it.
    function destroy(): void {
        if (destroyed) return;
        destroyed = true;
        if (reconnectTimer !== null) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        if (unsubscribeMessages) unsubscribeMessages();
        unsubscribeMessages = null;
        parent.removeEventListener("wheel", onWheel);
        parent.removeEventListener("paste", onNativePaste, true);
        parent.removeEventListener("touchstart", onTouchStart);
        parent.removeEventListener("touchmove", onTouchMove);
        parent.removeEventListener("touchend", onTouchEnd);
        parent.removeEventListener("touchcancel", onTouchEnd);
        helperTextarea.removeEventListener("keydown", onHelperKeydown);
        socketQueue = [];
        socketQueueBytes = 0;
        if (ackTimer !== null) clearTimeout(ackTimer);
        ackTimer = null;
        pendingAckChars = 0;
        pendingAckSocket = null;
        for (const subscription of ioSubscriptions) subscription.dispose();
        ioSubscriptions = [];
        if (socket) {
            socket.removeEventListener("message", onSocketMessage);
            socket.close();
            socket = null;
            handle.socket = null;
        }
        notifyClose(new Error("terminal destroyed"));
    }
    handle.destroy = destroy;
    onDestroy(destroy);

    function fit(): void {
        lastRefit = Date.now();
        lastFitSize = windowSizeSnapshot(window);
        // Re-derive on every fit so moving the window to an
        // output with a different scale keeps physical size.
        const effectiveFontSize = terminalFontSize(configuredFontSize, window.devicePixelRatio);
        if (Math.abs(term.options.fontSize - effectiveFontSize) > 0.01) {
            term.options.fontSize = effectiveFontSize;
        }
        const proposed = fitAddon.proposeDimensions();
        if (!proposed) return;
        let { cols, rows } = proposed;

        // Custom fixes based on window ratio, see #302.
        // Window inner size, not screen.width/height:
        // multi-monitor/windowed terminals are
        // not the size of the display they sit on.
        const { x, y } = terminalFitCorrection(window.innerWidth, window.innerHeight, w.settings.termFontSize);

        cols = cols + x;
        rows = rows + y;

        if (term.cols !== cols || term.rows !== rows) {
            resize(cols, rows);
        }
    }
    handle.fit = fit;

    function resize(cols: number, rows: number): void {
        term.resize(cols, rows);
        sendSizeToServer();
    }
    handle.resize = resize;

    function write(cmd: string): void {
        // Chunked: a >1MiB paste frame exceeds the server's
        // maxPayloadLength and the 1009 close kills the tab.
        // Frames are a byte stream to the PTY (bracketed-paste
        // markers may split across them); ack frames only flow
        // server->client, so nothing here needs ack framing.
        const chunks = chunkTerminalInput(cmd);
        if (socket && socket.readyState === WebSocket.OPEN) {
            for (const chunk of chunks) socket.send(chunk);
            return;
        }
        // Bounded queue: input typed while disconnected must not
        // accumulate without limit. Overflow drops the whole new
        // write (drop-newest at write granularity), never the
        // queued head: drop-oldest cut a bracketed paste's
        // ESC[200~ off and its tail executed on reconnect. The
        // main terminal flushes the queue on reconnect; a closed
        // extra tab is recreated by the tab UI instead.
        const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        if (socketQueue.length + chunks.length > 100 || socketQueueBytes + bytes > 1024 * 1024) {
            if (!queueDropNotified) {
                queueDropNotified = true;
                term.writeln("\x1b[1m[input dropped: terminal disconnected and queue full]\x1b[0m");
            }
            return;
        }
        socketQueue.push(...chunks);
        socketQueueBytes += bytes;
    }
    handle.write = write;

    handle.writelr = (cmd: string) => {
        write(cmd + "\r");
    };

    handle.clipboard = {
        copy: async () => {
            if (!term.hasSelection()) return false;
            await w.edex.clipboard.writeText(term.getSelection());
            term.clearSelection();
            handle.clipboard.didCopy = true;
        },
        paste: async () => {
            pasteText(await w.edex.clipboard.readText(), "shortcut");
            handle.clipboard.didCopy = false;
        },
        didCopy: false,
    };
</script>
