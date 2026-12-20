// Panel construction (initPanels) and the settings editor
// surface. Panel CSS load order and the 500ms fade stagger are
// visual contract, unchanged from the Vanilla renderer.
import { flushSync, mount, unmount } from "svelte";
import { loadCssOnce } from "../lib/lazyAssetLoader.js";
import { runtime, type Mods } from "./context.js";
import { Modal } from "./components/modalApi.js";
import Clock from "./components/Clock.svelte";
import Sysinfo from "./components/Sysinfo.svelte";
import HardwareInspector from "./components/HardwareInspector.svelte";
import Cpuinfo from "./components/Cpuinfo.svelte";
import RamWatcher from "./components/RamWatcher.svelte";
import Toplist from "./components/Toplist.svelte";
import Netstat from "./components/Netstat.svelte";
import LocationGlobe from "./components/LocationGlobe.svelte";
import Conninfo from "./components/Conninfo.svelte";
import type { TerminalClientHandle } from "./components/TerminalClient.svelte";
// SettingsEditor is dynamic-imported at first use (modal-only
// surface; parse cost stays out of the boot bundle). The chunk
// load overlaps the option-list IPC at the use site.

// Panel CSS loads lazily parallel with intro/fonts, same order (cascade is visual contract);
// components are bundled, no class chunks. boot() starts it; initUI/initKeyboard await it.
export const PANEL_CSS = [
    "assets/css/media_player.css",
    "assets/css/filesystem.css",
    "assets/css/keyboard.css",
    "assets/css/mod_column.css",
    "assets/css/mod_clock.css",
    "assets/css/mod_sysinfo.css",
    "assets/css/mod_hardwareInspector.css",
    "assets/css/mod_cpuinfo.css",
    "assets/css/mod_netstat.css",
    "assets/css/mod_conninfo.css",
    "assets/css/mod_globe.css",
    "assets/css/mod_ramwatcher.css",
    "assets/css/mod_toplist.css",
    "assets/css/mod_fuzzyFinder.css",
    "assets/css/mod_processlist.css",
] as const;
let panelClassesPromise: Promise<boolean[]> | null = null;
export function loadPanelClasses(): Promise<boolean[]> {
    if (!panelClassesPromise) {
        panelClassesPromise = Promise.all(PANEL_CSS.map((href) => loadCssOnce(href)));
        // boot() starts this long before initUI awaits it; keep an
        // early failure from surfacing as an unhandled rejection.
        // Awaiting the original promise still throws into initUI.
        panelClassesPromise.catch(() => {});
        // A sheet that failed/timed out must not stay cached as
        // loaded: drop the aggregate so the next call retries
        // only the missing sheets (loaded ones stay cached in
        // the loader). Current awaiters still resolve; boot is
        // never gated on panel CSS.
        void panelClassesPromise.then(
            (results) => {
                if (results.some((ok) => !ok)) panelClassesPromise = null;
            },
            () => {
                panelClassesPromise = null;
            }
        );
    }
    return panelClassesPromise;
}
// Settings shortcut can fire during the intro, before the panel
// CSS has loaded; wait for it, then open the real editor.
const openSettingsStub = async () => {
    try {
        await loadPanelClasses();
    } catch (err) {
        console.warn(`Settings editor unavailable: panel CSS failed to load (${(err as Error).message})`);
        return;
    }
    return openSettingsReal();
};
// eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
window.openSettings = openSettingsStub;
// Editor/settings buttons call these as window globals. Lazy wrappers: implementations live in
// the SettingsEditor chunk, loaded on first save (modal already pulled it in; cache hit).
// eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
window.writeFile = async (path: string, editor: HTMLTextAreaElement, status: HTMLElement) =>
    (await import("./components/SettingsEditor.svelte")).writeFile(path, editor, status);
// eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
window.writeSettingsFile = async () => (await import("./components/SettingsEditor.svelte")).writeSettingsFile();

// Shared exclusive-modal guard (Settings / ShortcutsHelp /
// FuzzyFinder): each opener's own flag/DOM check only excluded
// itself, so e.g. FuzzyFinder could open during the Settings IPC
// wait and stack two modals (double detach, focus fights). The
// claim is taken synchronously before any await and held until
// the modal closes (or opening fails); only the holder releases.
// Owner token: release only frees the claim for its holder, so a
// double release (close handler + caller cleanup) cannot free a
// claim another modal took in between.
let exclusiveModalOwner: object | null = null;
export function claimExclusiveModal(): object | null {
    if (exclusiveModalOwner) return null;
    exclusiveModalOwner = {};
    return exclusiveModalOwner;
}
export function releaseExclusiveModal(owner: object | null | undefined): void {
    if (owner && exclusiveModalOwner === owner) exclusiveModalOwner = null;
}

// Synchronous open guard: #settingsEditor only appears after the
// option-list IPC and chunk load, so the element check alone let
// a double-press stack two modals (and detach twice). The flag is
// set before the first await and cleared on modal close/failure.
let settingsOpen = false;
let settingsModalLive = false;

async function openSettingsReal(): Promise<void> {
    if (settingsOpen || document.getElementById("settingsEditor")) return;
    const claim = claimExclusiveModal();
    if (!claim) return;
    settingsOpen = true;
    try {
        await openSettingsModal(claim);
    } catch (err) {
        // Failure before the modal exists frees the guards; after
        // it, the modal's onclose owns clearing (chunk-load failure
        // leaves a closable modal, not a second open).
        if (!settingsModalLive) {
            settingsOpen = false;
            releaseExclusiveModal(claim);
        }
        throw err;
    }
}

async function openSettingsModal(claim: object): Promise<void> {
    // Editor chunk loads in parallel with the option-list IPC.
    const editorChunk = import("./components/SettingsEditor.svelte");
    // Option lists exclude the current value, as before; the
    // component renders the current value as first option.
    const keyboards = (await window.edex.assets.listKeyboards()).filter((kb) => kb !== window.settings.keyboard);
    const themes = (await window.edex.assets.listThemes()).filter((th) => th !== window.settings.theme);
    const displays = await window.edex.app.getAllDisplays();
    const monitors: number[] = [];
    for (let i = 0; i < displays.length; i++) {
        if (i !== window.settings.monitor) monitors.push(i);
    }
    const nets = await window.si.networkInterfaces();
    const ifaces = nets.map((net) => net.iface).filter((iface) => iface !== window.mods.netstat.iface);

    // Unlink the tactile keyboard from the terminal emulator to
    // allow filling in the settings fields. If Modal construction
    // throws, no onclose will ever re-attach: restore here (the
    // caller frees the open guards).
    window.keyboard.detach();
    let modal: Modal;
    try {
        modal = new Modal(
            {
                type: "custom",
                titleHtml: `Settings <i>(v${window._escapeHtml(runtime.appInfo.version)})</i>`,
                html: "",
                buttons: [
                    {
                        label: "Open in External Editor",
                        action: async () => {
                            await window.edex.shell.openPath(`${window.edexPaths.userData}/settings.json`);
                            await window.edex.window.minimize();
                        },
                    },
                    { label: "Save to Disk", action: () => window.writeSettingsFile() },
                    { label: "Reload UI", action: () => window.location.reload() },
                    {
                        label: "Restart eDEX",
                        action: () => {
                            window.edex.app.relaunch();
                            window.edex.app.quit();
                        },
                    },
                ],
            },
            () => {
                settingsOpen = false;
                settingsModalLive = false;
                releaseExclusiveModal(claim);
                window.keyboard.attach();
                (window.term[window.currentTerm] as TerminalClientHandle).term.focus();
            }
        );
    } catch (err) {
        window.keyboard.attach();
        throw err;
    }
    settingsModalLive = true;
    // Table + status go before the buttons container (modal.css
    // targets div:last-child), where the html template put them.
    const modalEl = document.getElementById(`modal_${modal.id}`) as HTMLElement;
    const { default: SettingsEditor } = await editorChunk;
    // Closed while chunk loaded: mounting would leak a component nothing can unmount (onclose fired,
    // keyboard re-attached). Check handle.closed, not isConnected: during the close blink the
    // element is still connected, so a resolving chunk mounted into a dying modal.
    if (modal.closed) return;
    const editor = flushSync(() =>
        mount(SettingsEditor, {
            target: modalEl,
            anchor: modalEl.lastElementChild as HTMLElement,
            props: { keyboards, themes, monitors, ifaces },
        })
    );
    // Unmount on close, keeping the constructor onclose
    // (keyboard re-attach + terminal focus). Modal close() reads
    // onclose off the handle, so wrapping it here takes effect.
    const prevOnclose = modal.onclose;
    modal.onclose = () => {
        void unmount(editor);
        if (prevOnclose) prevOnclose();
    };
}

export function initPanels(): void {
    // Initialize modules
    // eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
    window.mods = {} as Mods;
    window.edexState.mods = window.mods;

    // flushSync mounts: panel DOM must exist synchronously for
    // the fade query below, as with the class constructors.
    // Left column, same construction order as before.
    const leftCol = document.getElementById("mod_column_left") as HTMLElement;
    const rightCol = document.getElementById("mod_column_right") as HTMLElement;
    window.mods.clock = flushSync(() => mount(Clock, { target: leftCol }));
    window.mods.sysinfo = flushSync(() => mount(Sysinfo, { target: leftCol }));
    window.mods.hardwareInspector = flushSync(() => mount(HardwareInspector, { target: leftCol }));
    window.mods.cpuinfo = flushSync(() => mount(Cpuinfo, { target: leftCol }));
    window.mods.ramwatcher = flushSync(() => mount(RamWatcher, { target: leftCol }));
    window.mods.toplist = flushSync(() => mount(Toplist, { target: leftCol }));

    // Netstat/LocationGlobe publish their compat object into window.mods from onMount (flushSync
    // runs it before mount() returns); assigning mount's return would overwrite it with component
    // exports (no offline/iface/_animate), so returns are deliberately discarded.
    flushSync(() => mount(Netstat, { target: rightCol }));
    flushSync(() => mount(LocationGlobe, { target: rightCol }));
    window.mods.conninfo = flushSync(() => mount(Conninfo, { target: rightCol }));

    // Fade-in animations
    document.querySelectorAll(".mod_column").forEach((e) => {
        e.setAttribute("class", "mod_column activated");
    });
    const left = document.querySelectorAll("#mod_column_left > div");
    const right = document.querySelectorAll("#mod_column_right > div");
    if (window.edexState.skipAnimation) {
        // Skipped: same final state, no staggered fade.
        left.forEach((e) => e.setAttribute("style", "animation-play-state: running;"));
        right.forEach((e) => e.setAttribute("style", "animation-play-state: running;"));
        return;
    }
    let i = 0;
    const x = setInterval(() => {
        if (window.edexState.skipAnimation) {
            // Skipped mid-fade: finish the rest at once.
            left.forEach((e) => e.setAttribute("style", "animation-play-state: running;"));
            right.forEach((e) => e.setAttribute("style", "animation-play-state: running;"));
            clearInterval(x);
        } else if (!left[i] && !right[i]) {
            clearInterval(x);
        } else {
            window.audioManager.panels.play();
            const leftPanel = left[i];
            const rightPanel = right[i];
            if (leftPanel) {
                leftPanel.setAttribute("style", "animation-play-state: running;");
            }
            if (rightPanel) {
                rightPanel.setAttribute("style", "animation-play-state: running;");
            }
            i++;
        }
    }, 500);
}
