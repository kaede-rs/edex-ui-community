import { Modal } from "./components/modalApi.js";

export class UpdateChecker {
    constructor() {
        // Opt-out gate: settings.updateCheck === false means
        // no update request at all. Read defensively (the
        // setting may be absent on older settings files;
        // anything but explicit false keeps the check).
        if ((window.settings as { updateCheck?: unknown } | undefined)?.updateCheck === false) return;
        // Main owns the GitHub check (edex.update) and returns
        // {status, tag, url} (or {status: "failed"}).
        this._check().catch((e: unknown) => this._fail(e));
    }

    async _check(): Promise<void> {
        let result;
        try {
            result = await window.edex.update.checkForUpdate();
        } catch (e) {
            this._fail(e);
            return;
        }
        if (result.status === "failed") {
            this._fail(result.error || "unknown error");
            return;
        }
        switch (result.status) {
            case "latest":
                window.edex.log.log("info", "UpdateChecker: Running latest version.");
                break;
            case "dev":
                window.edex.log.log("info", "UpdateChecker: Running an unreleased, development version.");
                break;
            case "available": {
                const modal = new Modal({
                    type: "info",
                    // Non-blocking: this lands seconds after
                    // startup, and stealing focus (plus inerting
                    // the terminal) mid-typing loses keystrokes.
                    // It stays clickable/Tab-reachable like the
                    // Toplist modal.
                    focus: false,
                    title: "New version available",
                    messageHtml: `eDEX-UI <strong>${window._escapeHtml(result.tag)}</strong> is now available.<br/>Head over to <a href="#" data-update-url="${window._escapeHtml(result.url)}">github.com</a> to download the latest version.`,
                });
                document.querySelector(`#modal_${modal.id} a[data-update-url]`)?.addEventListener("click", (e) => {
                    e.preventDefault();
                    window.edex.shell.openExternal(result.url as string).catch((err: unknown) => console.warn(err));
                });
                window.edex.log.log("info", `UpdateChecker: New version ${result.tag} available.`);
                break;
            }
            default:
                break;
        }
    }

    _fail(e: unknown): void {
        window.edex.log.log("note", "UpdateChecker: Could not fetch latest release from GitHub's API.");
        window.edex.log.log("debug", `Error: ${e}`);
    }
}
