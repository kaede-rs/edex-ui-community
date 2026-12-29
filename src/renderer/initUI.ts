import { flushSync, mount } from "svelte";
import { loadScriptOnce } from "../lib/lazyAssetLoader.js";
import { _delay, currentTerm, publish, removeIntroSkip, runtime } from "./context.js";
import { initPanels } from "./panels.js";
import { initKeyboard } from "./keyboard.js";
import { UpdateChecker } from "./updateChecker.js";
import { getDisplayName } from "./components/BootLog.svelte";
import Filesystem from "./components/Filesystem.svelte";
import { filesystem } from "./components/filesystemState.js";
import TerminalClient, { type TerminalClientHandle } from "./components/TerminalClient.svelte";
import type { TerminalSpawnResult } from "../shared/rpcSchema.js";

// Tab strip + main terminal at initUI start, so connection overlaps the intro; xterm loads in
// parallel instead of blocking first paint. Core is ESM build (345KB vs UMD 489KB) dynamic-
// imported by path; fit stays UMD (3.2KB, .mjs larger). createMainTerminal waits via
// prepareEarlyTerminal.
const XTERM_SCRIPTS = ["node_modules/@xterm/addon-fit/lib/addon-fit.js"] as const;
const xtermReady = Promise.all([
    import("./node_modules/@xterm/xterm/lib/xterm.mjs").then((mod) => {
        // TerminalClient construction is synchronous and reads the ctor off window (tests stub it).
        publish("Terminal", mod.Terminal as unknown as typeof window.Terminal);
    }),
    ...XTERM_SCRIPTS.map((src) => loadScriptOnce(src)),
]);
xtermReady.catch(() => {}); // awaited in prepareEarlyTerminal
let mainTerminalReady: Promise<void> | null = null;
export function prepareEarlyTerminal(): Promise<void> | null {
    if (document.getElementById("main_shell")) return mainTerminalReady;
    document.body.insertAdjacentHTML(
        "beforeend",
        `<section id="main_shell" aria-label="Terminal" style="height:0%;width:0%;opacity:0;margin-bottom:30vh;" data-augmented-ui="bl-clip tr-clip border">
        <h3 class="title" style="opacity:0;"><p>TERMINAL</p><p>MAIN SHELL</p></h3>
        <h1 id="main_shell_greeting"></h1>
    </section>`
    );
    mainTerminalReady = xtermReady.then(() => createMainTerminal());
    return mainTerminalReady;
}

export function createMainTerminal(): void {
    if (window.term && window.term[0]) return;
    // xterm loads async (xtermReady); a synchronous call before it
    // resolves (initUI's early create, BootLog sequence) must not
    // mount TerminalClient against an undefined window.Terminal.
    // prepareEarlyTerminal creates the shell and re-runs this once
    // xterm lands; initUI awaits that promise before reveal.
    if (typeof window.Terminal !== "function") {
        prepareEarlyTerminal();
        return;
    }
    const shellContainer = document.getElementById("main_shell") as HTMLElement;
    shellContainer.insertAdjacentHTML(
        "beforeend",
        `
        <ul id="main_shell_tabs" role="tablist" aria-label="Shell tabs">
            <li id="shell_tab0" data-shell-tab="0" class="active" role="tab" tabindex="0" aria-selected="true" aria-controls="terminal0" title="MAIN SHELL"><p>MAIN SHELL</p></li>
            <li id="shell_tab1" data-shell-tab="1" role="tab" tabindex="-1" aria-selected="false" aria-controls="terminal1" title="EMPTY"><p>EMPTY</p></li>
            <li id="shell_tab2" data-shell-tab="2" role="tab" tabindex="-1" aria-selected="false" aria-controls="terminal2" title="EMPTY"><p>EMPTY</p></li>
            <li id="shell_tab3" data-shell-tab="3" role="tab" tabindex="-1" aria-selected="false" aria-controls="terminal3" title="EMPTY"><p>EMPTY</p></li>
            <li id="shell_tab4" data-shell-tab="4" role="tab" tabindex="-1" aria-selected="false" aria-controls="terminal4" title="EMPTY"><p>EMPTY</p></li>
        </ul>
        <div id="main_shell_innercontainer">
            <pre id="terminal0" class="active" role="tabpanel" aria-labelledby="shell_tab0"></pre>
            <pre id="terminal1" role="tabpanel" aria-labelledby="shell_tab1" aria-hidden="true" inert></pre>
            <pre id="terminal2" role="tabpanel" aria-labelledby="shell_tab2" aria-hidden="true" inert></pre>
            <pre id="terminal3" role="tabpanel" aria-labelledby="shell_tab3" aria-hidden="true" inert></pre>
            <pre id="terminal4" role="tabpanel" aria-labelledby="shell_tab4" aria-hidden="true" inert></pre>
        </div>`
    );
    const shellTabs = document.getElementById("main_shell_tabs") as HTMLElement;
    shellTabs.addEventListener("click", (e) => {
        const tab = (e.target as HTMLElement).closest<HTMLElement>("[data-shell-tab]");
        if (tab) window.focusShellTab(Number(tab.dataset.shellTab)).catch((err: unknown) => console.warn(err));
    });
    shellTabs.addEventListener("keydown", (e) => {
        const tab = (e.target as HTMLElement).closest<HTMLElement>("[data-shell-tab]");
        if (!tab) return;
        // Roving tabindex: arrows/Home/End move focus only
        // (manual activation — activating an empty tab spawns
        // a terminal, so arrows must not trigger it).
        const tabs = [...shellTabs.querySelectorAll<HTMLElement>("[data-shell-tab]")];
        const index = tabs.indexOf(tab);
        const next =
            e.key === "ArrowRight"
                ? (index + 1) % tabs.length
                : e.key === "ArrowLeft"
                  ? (index - 1 + tabs.length) % tabs.length
                  : e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? tabs.length - 1
                      : -1;
        if (next !== -1) {
            e.preventDefault();
            tabs.forEach((t, i) => (t.tabIndex = i === next ? 0 : -1));
            (tabs[next] as HTMLElement).focus();
            return;
        }
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        window.focusShellTab(Number(tab.dataset.shellTab)).catch((err: unknown) => console.warn(err));
    });
    const mainTerm = {} as TerminalClientHandle;
    // flushSync mount: handle.term must be usable on return.
    flushSync(() =>
        mount(TerminalClient, {
            target: document.getElementById("terminal0") as HTMLElement,
            props: {
                handle: mainTerm,
                options: {
                    role: "client",
                    parentId: "terminal0",
                    port: runtime.appInfo?.terminalPort || window.settings.port || 3000,
                    // Main may still be starting, or move the terminal to the next port on bind conflict; the
                    // client retries and re-reads the actual port (TerminalClient.svelte).
                    retryConnect: true,
                },
            },
        })
    );
    publish("term", { 0: mainTerm });
    publish("currentTerm", 0);
    mainTerm.onprocesschange = (p: string) => {
        const label = document.createElement("p");
        label.textContent = `MAIN - ${p}`;
        const tab = document.getElementById("shell_tab0") as HTMLElement;
        tab.title = label.textContent;
        tab.replaceChildren(label);
    };
    mainTerm.term.writeln(
        "\x1b[1m" +
            `Welcome to eDEX-UI v${runtime.appInfo?.version ?? ""} - ${runtime.appInfo?.runtimeVersion ?? ""}` +
            "\x1b[0m"
    );
}

// Keyboard creation parallels shell-expand delays; terminal is
// revealed+focused at final shell size, before the
// greeting/keyboard animation finishes.
export function buildShell(): void {
    prepareEarlyTerminal();
    const shell = document.getElementById("main_shell") as HTMLElement;
    shell.insertAdjacentHTML(
        "beforebegin",
        `<section class="mod_column" id="mod_column_left" aria-label="System panel">
        <h3 class="title"><p>PANEL</p><p>SYSTEM</p></h3>
    </section>`
    );
    shell.insertAdjacentHTML(
        "afterend",
        `<section class="mod_column" id="mod_column_right" aria-label="Network panel">
        <h3 class="title"><p>PANEL</p><p>NETWORK</p></h3>
    </section>`
    );
    // Filesystem/keyboard start hidden zero-width: body is a wrapping flex row, so a full-width
    // invisible keyboard (55.5vw) would share the shell's row and push it left of center until
    // wrap. Inline styles cleared at reveal. Filesystem skeleton
    // mounts deferred; keyboard section is a placeholder that
    // Keyboard replaces in place.
    flushSync(() => mount(Filesystem, { target: document.body, props: { deferred: true } }));
    document.body.insertAdjacentHTML(
        "beforeend",
        `
    <section id="keyboard" aria-hidden="true" style="opacity:0; width: 0px; overflow: hidden;">
    </section>`
    );
}

function revealTerminal(): void {
    // Shell is at final size: fit + focus now, before the
    // greeting/keyboard animation completes, so the user can
    // type seconds earlier.
    const mainTerm = window.term[0] as TerminalClientHandle;
    mainTerm.fit();
    // Skipped animation: reveal can run while the shell CSS transition still runs and fit() measures
    // a near-zero box (observed 3 columns). Refit once layout settles; harmless when not skipping.
    setTimeout(() => {
        if (window.term && window.term[0]) window.term[0].fit();
    }, 700);
    mainTerm.term.focus();
    // The honest user-facing milestone: "terminal usable" in the
    // main log is the socket connect while the shell was still
    // invisible, seconds before this reveal + focus.
    window.edex.app.bootTiming("terminal visible + focused", performance.now(), performance.timeOrigin);
    publish("onmouseup", () => {
        if (window.keyboard && window.keyboard.linkedToTerm) window.term[window.currentTerm]?.term.focus();
    });
    removeIntroSkip();
}

export async function initUI(): Promise<void> {
    buildShell();

    // Create + connect terminal NOW, parallel with intro delays: shell is invisible until reveal,
    // so appearance is unchanged but socket/shell are ready seconds earlier. Keyboard overlaps too.
    createMainTerminal();
    const keyboardReady = initKeyboard();
    keyboardReady.catch(() => {}); // awaited below; no unhandled rejection meanwhile

    await _delay(10);

    window.audioManager.expand.play();
    (document.getElementById("main_shell") as HTMLElement).setAttribute("style", "height:0%;margin-bottom:30vh;");

    await _delay(500);

    (document.getElementById("main_shell") as HTMLElement).setAttribute("style", "margin-bottom: 30vh;");
    (document.querySelector("#main_shell > h3.title") as HTMLElement).setAttribute("style", "");

    await _delay(700);

    (document.getElementById("main_shell") as HTMLElement).setAttribute("style", "opacity: 0;");
    await keyboardReady;
    await prepareEarlyTerminal();

    await _delay(10);

    (document.getElementById("main_shell") as HTMLElement).setAttribute("style", "");

    await _delay(270);

    const greeter = document.getElementById("main_shell_greeting") as HTMLElement;

    getDisplayName()
        // Name lookup is greeting decoration: failure greets
        // without a name instead of blocking the reveal.
        .catch(() => null)
        .then((user: string | null) => {
            greeter.append(document.createTextNode(user ? "Welcome back, " : "Welcome back"));
            if (user) {
                const em = document.createElement("em");
                em.textContent = user;
                greeter.appendChild(em);
            }
        });

    greeter.setAttribute("style", "opacity: 1;");

    (document.getElementById("filesystem") as HTMLElement).setAttribute("style", "");
    (document.getElementById("keyboard") as HTMLElement).setAttribute("style", "");
    // Reveal also un-hides it from AT (mount keeps aria-hidden
    // while the boot style holds it invisible).
    document.getElementById("keyboard")?.removeAttribute("aria-hidden");
    (document.getElementById("keyboard") as HTMLElement).setAttribute("class", "animation_state_1");
    window.audioManager.keyboard.play();

    // Terminal reveal + focus ahead of the greeting/keyboard
    // animation tail (100+1000+100+400ms) and panel fade.
    revealTerminal();

    await _delay(100);

    (document.getElementById("keyboard") as HTMLElement).setAttribute("class", "animation_state_1 animation_state_2");

    await _delay(1000);

    greeter.setAttribute("style", "opacity: 0;");

    await _delay(100);

    (document.getElementById("keyboard") as HTMLElement).setAttribute("class", "");

    await _delay(400);

    greeter.remove();

    initPanels();

    await _delay(100);

    publish("fsDisp", filesystem);
    filesystem.start();

    await _delay(200);

    (document.getElementById("filesystem") as HTMLElement).setAttribute("style", "opacity: 1;");

    // Sync fsDisp with the terminal cwd (early terminal creation
    // may have reported it before fsDisp existed; also covers
    // hot reload).
    currentTerm()?.resendCWD();

    await _delay(200);

    new UpdateChecker();
    // Final refit at settled layout (skip path especially).
    if (window.term && window.term[0]) window.term[0].fit();
}

// Tab label + tooltip (labels ellipsize in the strip).
function setShellTabLabel(tabIndex: number, text: string): void {
    const tab = document.getElementById("shell_tab" + tabIndex) as HTMLElement;
    const label = document.createElement("p");
    label.textContent = text;
    tab.title = text;
    tab.replaceChildren(label);
}

// Tab-move intent generation: an extra terminal spawning in
// the background auto-focuses 500ms after mount, but only if
// the user has not moved (or re-affirmed the current tab)
// since asking for it — otherwise the late auto-focus yanks
// them away from the tab they chose meanwhile. Re-clicking a
// still-loading tab is the same intent, not a new one.
let tabIntentGeneration = 0;
publish("focusShellTab", async (tabIndex: number): Promise<void> => {
    window.audioManager.folder.play();

    const tabTerm = window.term[tabIndex];
    const intentGeneration = tabTerm === null && tabIndex > 0 ? tabIntentGeneration : ++tabIntentGeneration;
    if (tabIndex !== window.currentTerm && tabTerm) {
        publish("currentTerm", tabIndex);

        document.querySelectorAll(`ul#main_shell_tabs > li:not(:nth-child(${tabIndex + 1}))`).forEach((e) => {
            e.setAttribute("class", "");
            e.setAttribute("aria-selected", "false");
            (e as HTMLElement).tabIndex = -1;
        });
        const activeTab = document.getElementById("shell_tab" + tabIndex) as HTMLElement;
        activeTab.setAttribute("class", "active");
        activeTab.setAttribute("aria-selected", "true");
        activeTab.tabIndex = 0;

        // Inactive panels are opacity:0 only in CSS: inert +
        // aria-hidden keep them out of Tab order and the a11y
        // tree (xterm textareas included).
        document
            .querySelectorAll(`div#main_shell_innercontainer > pre:not(:nth-child(${tabIndex + 1}))`)
            .forEach((e) => {
                e.setAttribute("class", "");
                e.setAttribute("aria-hidden", "true");
                (e as HTMLElement).inert = true;
            });
        const activePanel = document.getElementById("terminal" + tabIndex) as HTMLElement;
        activePanel.setAttribute("class", "active");
        activePanel.removeAttribute("aria-hidden");
        activePanel.inert = false;

        tabTerm.fit();
        tabTerm.term.focus();
        tabTerm.resendCWD();

        window.fsDisp.followTab();
    } else if (tabIndex > 0 && tabIndex <= 4 && tabTerm !== null && typeof tabTerm !== "object") {
        window.term[tabIndex] = null;

        setShellTabLabel(tabIndex, "LOADING...");
        let res: TerminalSpawnResult;
        try {
            res = await window.edex.terminal.spawn();
        } catch (err) {
            res = { ok: false, error: (err as Error).message };
        }
        if (!res.ok) {
            console.warn(`Extra terminal spawn failed: ${res.error || "unknown error"}`);
            setShellTabLabel(tabIndex, "ERROR");
            delete window.term[tabIndex]; // allow retry on next click
        } else {
            const port = res.port;

            const extraTerm = {} as TerminalClientHandle;
            try {
                flushSync(() =>
                    mount(TerminalClient, {
                        target: document.getElementById("terminal" + tabIndex) as HTMLElement,
                        props: {
                            handle: extraTerm,
                            options: {
                                role: "client",
                                parentId: "terminal" + tabIndex,
                                ...(port !== undefined ? { port } : {}),
                            },
                        },
                    })
                );
            } catch (err) {
                // Mount failure must not pin the tab at LOADING/null.
                console.warn("Extra terminal mount failed", err);
                setShellTabLabel(tabIndex, "ERROR");
                delete window.term[tabIndex];
                return;
            }
            window.term[tabIndex] = extraTerm;
            extraTerm.onclose = () => {
                // Double-fire / stale-tab guard: only the terminal
                // still registered for this tab tears it down, once.
                if (window.term[tabIndex] !== extraTerm) return;
                delete window.term[tabIndex];
                extraTerm.onprocesschange = undefined;
                setShellTabLabel(tabIndex, "EMPTY");
                (document.getElementById("terminal" + tabIndex) as HTMLElement).replaceChildren();
                extraTerm.term.dispose();
                // Only a visible tab's disconnect moves focus; a
                // background tab dying must not yank the user away
                // from the tab they are looking at.
                if (window.currentTerm === tabIndex)
                    Promise.resolve(window.useAppShortcut("PREVIOUS_TAB")).catch((err: unknown) => console.warn(err));
            };

            extraTerm.onprocesschange = (p: string) => {
                setShellTabLabel(tabIndex, `#${tabIndex + 1} - ${p}`);
            };

            setShellTabLabel(tabIndex, `::${port}`);
            setTimeout(() => {
                // Closed/replaced meanwhile: focusing would respawn
                // it. Moved meanwhile: the user's later tab choice
                // wins over this spawn's auto-focus.
                if (window.term[tabIndex] === extraTerm && tabIntentGeneration === intentGeneration)
                    window.focusShellTab(tabIndex).catch((err: unknown) => console.warn(err));
            }, 500);
        }
    }
});
