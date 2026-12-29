// Panel CSS load order and the 500ms fade stagger are visual contract.
import { flushSync, mount, unmount } from "svelte";
import { loadCssOnce } from "../lib/lazyAssetLoader.js";
import { currentTerm, publish, runtime, type Mods } from "./context.js";
import { confirmDiscardChanges, Modal } from "./components/modalApi.js";
import Clock from "./components/Clock.svelte";
import Sysinfo from "./components/Sysinfo.svelte";
import HardwareInspector from "./components/HardwareInspector.svelte";
import Cpuinfo from "./components/Cpuinfo.svelte";
import RamWatcher from "./components/RamWatcher.svelte";
import Toplist from "./components/Toplist.svelte";
import Netstat from "./components/Netstat.svelte";
import LocationGlobe from "./components/LocationGlobe.svelte";
import Conninfo from "./components/Conninfo.svelte";
// SettingsEditor is dynamic-imported at first use (modal-only
// surface; parse cost stays out of the boot bundle). The chunk
// load overlaps the option-list bridge calls at the use site.

// Panel CSS loads lazily parallel with intro/fonts; order is
// cascade contract. boot() starts it; initUI/initKeyboard await.
const PANEL_CSS = [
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
// Cascade contract: index.html links extra_ratios.css last and
// _loadTheme appends the theme <style> (injectCSS) after it, but
// loadCssOnce appends panel sheets at the end of <head> — after
// both. Equal-specificity panel rules then overrode extra_ratios
// and theme injectCSS (notype themes lost keyboard{display:none}
// and the full-width filesystem). Move the panel links back
// before extra_ratios, in PANEL_CSS order, and keep the theme
// style last. Runs synchronously after the links are created,
// before any sheet can apply.
function orderPanelCss(): void {
    const head = document.head;
    if (!head) return;
    const links = new Map<string, HTMLLinkElement>();
    for (const link of head.querySelectorAll<HTMLLinkElement>("link[rel='stylesheet']")) {
        const href = link.getAttribute("href") ?? "";
        if ((PANEL_CSS as readonly string[]).includes(href)) links.set(href, link);
    }
    if (links.size === 0) return;
    const extra = [...head.querySelectorAll<HTMLLinkElement>("link[rel='stylesheet']")].find((link) =>
        (link.getAttribute("href") ?? "").endsWith("extra_ratios.css")
    );
    const theming = head.querySelector("style.theming");
    const anchor = extra ?? theming;
    if (anchor) {
        for (const href of PANEL_CSS) {
            const link = links.get(href);
            if (link) head.insertBefore(link, anchor);
        }
    }
    // Theme injectCSS is the final word over panel sheets, even
    // if a retried sheet was appended after it — except the a11y
    // sheet, which stays after the theme (see boot _loadTheme).
    const a11y = head.querySelector("link[href$='assets/css/a11y.css']");
    if (theming && head.lastElementChild !== theming && !(a11y && head.lastElementChild === a11y)) {
        head.appendChild(theming);
    }
    if (a11y && head.lastElementChild !== a11y) head.appendChild(a11y);
}
export function loadPanelClasses(): Promise<boolean[]> {
    if (!panelClassesPromise) {
        panelClassesPromise = Promise.all(PANEL_CSS.map((href) => loadCssOnce(href)));
        orderPanelCss();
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
    // loadCssOnce never rejects: failure arrives as false
    // entries. Opening anyway left the failure invisible (and
    // the old catch dead), so say so and let the next press
    // retry (failed sheets are evicted from the loader cache).
    const results = await loadPanelClasses();
    if (results.some((ok) => !ok)) {
        console.warn("Settings editor unavailable: panel CSS failed to load");
        new Modal({
            type: "warning",
            title: "Settings unavailable",
            message: "Panel styles failed to load, so the settings editor was not opened. Try again.",
        });
        return;
    }
    return openSettingsReal();
};
publish("openSettings", openSettingsStub);
// Editor/settings buttons call these as window globals. Lazy wrappers: implementations live in
// the SettingsEditor chunk, loaded on first save (modal already pulled it in; cache hit).
publish("writeFile", async (path: string, editor: HTMLTextAreaElement, status: HTMLElement) =>
    (await import("./components/SettingsEditor.svelte")).writeFile(path, editor, status)
);
publish("writeSettingsFile", async () => (await import("./components/SettingsEditor.svelte")).writeSettingsFile());

// Shared exclusive-modal guard (Settings / ShortcutsHelp /
// FuzzyFinder): each opener's own flag/DOM check only excluded
// itself, so e.g. FuzzyFinder could open during the Settings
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
// option-list bridge calls and chunk load, so the element check alone let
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
    // Editor chunk loads in parallel with the option-list bridge calls.
    const editorChunk = import("./components/SettingsEditor.svelte");
    // The bridge awaits / modal construction below can throw
    // before editorChunk is awaited; keep its rejection handled
    // meanwhile (awaiting the original still throws there).
    editorChunk.catch(() => {});

    // Modal first, editor second: the option-list IPC + chunk
    // load used to leave no feedback at all, then a modal whose
    // Save silently no-opped until the editor mounted. Loading
    // state shows immediately and Save stays disabled (a11y.css
    // dims it) until the fields exist.
    // Unlink the tactile keyboard from the terminal emulator to
    // allow filling in the settings fields. If Modal construction
    // throws, no onclose will ever re-attach: restore here (the
    // caller frees the open guards).
    window.keyboard.detach();
    // Dirty tracking for the discard confirmation: field values
    // at mount (and after each successful save) are the
    // baseline; Escape/Close with diverged fields asks first.
    // Null until the editor mounts: closing the loading modal
    // needs no confirmation.
    let fieldBaseline: Map<string, string> | null = null;
    let discardConfirmed = false;
    let confirmOpen = false;
    let saveInFlight = false;
    let closeRequested = false;
    const snapshotFields = (): Map<string, string> =>
        new Map(
            [
                ...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
                    "#settingsEditor input, #settingsEditor select"
                ),
            ].map((field) => [field.id, field.value])
        );
    let modal: Modal;
    try {
        modal = new Modal(
            {
                type: "custom",
                titleHtml: `Settings <i>(v${window._escapeHtml(runtime.appInfo?.version ?? "")})</i>`,
                html: '<h6 id="settingsEditorLoading" role="status" aria-busy="true">Loading settings…</h6>',
                beforeClose: () => {
                    if (discardConfirmed || !fieldBaseline) return true;
                    const current = snapshotFields();
                    const dirty = [...fieldBaseline].some(([id, value]) => current.get(id) !== value);
                    if (!dirty) return true;
                    // Close during an in-flight save defers
                    // until it lands and moves the baseline.
                    if (saveInFlight) {
                        closeRequested = true;
                        return false;
                    }
                    if (!confirmOpen) {
                        confirmOpen = true;
                        const confirm = confirmDiscardChanges("Settings have unsaved changes. Discard them?", () => {
                            discardConfirmed = true;
                            modal.close();
                        });
                        confirm.onclose = () => {
                            confirmOpen = false;
                        };
                    }
                    return false;
                },
                buttons: [
                    {
                        label: "Open in External Editor",
                        action: async () => {
                            await window.edex.shell.openPath(`${window.edexPaths.userData}/settings.json`);
                            await window.edex.window.minimize();
                        },
                    },
                    {
                        label: "Save to Disk",
                        disabled: true,
                        action: async () => {
                            saveInFlight = true;
                            try {
                                await window.writeSettingsFile();
                                // Only a landed save moves the
                                // baseline; a failed one stays dirty.
                                const status = document.getElementById("settingsEditorStatus");
                                if (status?.textContent.startsWith("New values written")) {
                                    fieldBaseline = snapshotFields();
                                }
                            } finally {
                                saveInFlight = false;
                                if (closeRequested) {
                                    closeRequested = false;
                                    modal.close();
                                }
                            }
                        },
                    },
                    { label: "Reload UI", action: () => window.location.reload() },
                    {
                        label: "Restart eDEX",
                        // relaunch() quits itself after a successful spawn;
                        // an extra quit() here defeated its abort path.
                        action: () => window.edex.app.relaunch(),
                    },
                ],
            },
            () => {
                settingsOpen = false;
                settingsModalLive = false;
                releaseExclusiveModal(claim);
                window.keyboard.attach();
                currentTerm()?.term.focus();
            }
        );
    } catch (err) {
        window.keyboard.attach();
        throw err;
    }
    settingsModalLive = true;
    const modalEl = document.getElementById(`modal_${modal.id}`) as HTMLElement;
    const loadingEl = modalEl.querySelector("#settingsEditorLoading") as HTMLElement | null;

    let keyboards: string[];
    let themes: string[];
    let monitors: number[];
    let ifaces: string[];
    let SettingsEditor: Awaited<typeof editorChunk>["default"];
    try {
        // Option lists exclude the current value; the component
        // renders it as first option.
        keyboards = (await window.edex.assets.listKeyboards()).filter((kb) => kb !== window.settings.keyboard);
        themes = (await window.edex.assets.listThemes()).filter((th) => th !== window.settings.theme);
        const displays = await window.edex.app.getAllDisplays();
        monitors = [];
        for (let i = 0; i < displays.length; i++) {
            if (i !== window.settings.monitor) monitors.push(i);
        }
        const nets = await window.si.networkInterfaces();
        ifaces = nets.map((net) => net.iface).filter((iface) => iface !== window.mods.netstat.iface);
        ({ default: SettingsEditor } = await editorChunk);
    } catch (err) {
        // Closable modal with the failure in place of the
        // spinner; Save stays disabled, onclose frees the guards.
        if (!modal.closed && loadingEl) {
            loadingEl.setAttribute("role", "alert");
            loadingEl.removeAttribute("aria-busy");
            loadingEl.textContent = `Failed to load settings: ${err instanceof Error ? err.message : String(err)}`;
        }
        return;
    }
    // Closed while loading: mounting would leak a component nothing can unmount (onclose fired,
    // keyboard re-attached). Check handle.closed, not isConnected: during the close blink the
    // element is still connected, so a resolving chunk mounted into a dying modal.
    if (modal.closed) return;
    // Table + status go before the buttons container (modal.css
    // targets div:last-child), where the html template put them.
    const editor = flushSync(() =>
        mount(SettingsEditor, {
            target: modalEl,
            anchor: modalEl.lastElementChild as HTMLElement,
            props: { keyboards, themes, monitors, ifaces },
        })
    );
    loadingEl?.remove();
    fieldBaseline = snapshotFields();
    const saveButton = [...modalEl.querySelectorAll<HTMLButtonElement>("button[data-modal-button]")].find(
        (button) => button.textContent === "Save to Disk"
    );
    if (saveButton) saveButton.disabled = false;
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
    publish("mods", {} as Mods);

    // flushSync mounts: panel DOM must exist synchronously
    // for the fade query below. Mount returns are discarded:
    // these panels poll themselves, nobody calls them through
    // mods (netstat/globe/conninfo below are the exceptions).
    // Left column, fixed construction order.
    const leftCol = document.getElementById("mod_column_left") as HTMLElement;
    const rightCol = document.getElementById("mod_column_right") as HTMLElement;
    flushSync(() => mount(Clock, { target: leftCol }));
    flushSync(() => mount(Sysinfo, { target: leftCol }));
    flushSync(() => mount(HardwareInspector, { target: leftCol }));
    flushSync(() => mount(Cpuinfo, { target: leftCol }));
    flushSync(() => mount(RamWatcher, { target: leftCol }));
    flushSync(() => mount(Toplist, { target: leftCol }));

    // Netstat/LocationGlobe publish their live-getter object into window.mods from onMount (flushSync
    // runs it before mount() returns); assigning mount's return would overwrite it with component
    // exports (no offline/iface/live getters), so returns are deliberately discarded.
    flushSync(() => mount(Netstat, { target: rightCol }));
    flushSync(() => mount(LocationGlobe, { target: rightCol }));
    window.mods.conninfo = flushSync(() => mount(Conninfo, { target: rightCol })) as Mods["conninfo"];

    document.querySelectorAll(".mod_column").forEach((e) => {
        e.setAttribute("class", "mod_column activated");
    });
    const left = document.querySelectorAll("#mod_column_left > div");
    const right = document.querySelectorAll("#mod_column_right > div");
    // Reduced motion skips the 500ms stagger like an intro
    // skip: panels land in the same final state at once.
    const reducedMotion =
        typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (window.edexState.skipAnimation || reducedMotion) {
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
