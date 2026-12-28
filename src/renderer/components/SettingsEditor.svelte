<script module lang="ts">
    import { MAXMIND_DISPLAY, MAXMIND_UNCHANGED } from "../../shared/settingsSecrets.js";
    import { POSIX_SHELLS_WITH_FISH, POWERSHELL_SHELLS, shellBasename } from "../../lib/shellQuote.js";
    import type { EdexBridgeContract } from "../../shared/rpcSchema.js";

    // The editor builds a settings draft from form fields (shellArgs
    // and env are still strings here; main normalizes on save), so
    // the draft is a plain record, not the valibot Settings shape.
    type SettingsDraft = Record<string, unknown> & { forceFullscreen?: unknown };
    type EditorWindow = Omit<Window, "edex" | "settings"> & { edex: EdexBridgeContract; settings: SettingsDraft };
    // Editor/status elements are passed per modal by the opener:
    // looking them up by fixed id read the first open editor's
    // text when two editors were open, saving it into the wrong
    // file.
    // Single-flight per editor: Save連打 raced two writes of the
    // same file and the older snapshot could land last. A press
    // during a save joins it; text typed meanwhile reports
    // "Unsaved changes." and the next press saves it.
    const writeFileInFlight = new WeakMap<HTMLTextAreaElement, Promise<void>>();
    export const writeFile = (
        path: string,
        editor: HTMLTextAreaElement,
        status: HTMLElement
    ): Promise<void> => {
        const inFlight = writeFileInFlight.get(editor);
        if (inFlight) return inFlight;
        const pending = writeFileOnce(path, editor, status).finally(() => {
            if (writeFileInFlight.get(editor) === pending) writeFileInFlight.delete(editor);
        });
        writeFileInFlight.set(editor, pending);
        return pending;
    };
    const writeFileOnce = async (
        path: string,
        editor: HTMLTextAreaElement,
        status: HTMLElement
    ): Promise<void> => {
        const w = window as EditorWindow;
        const snapshot = editor.value;
        const saving = document.createElement("i");
        saving.textContent = "Saving…";
        status.replaceChildren(saving);
        try {
            await w.edex.fs.writeFile(path, snapshot);
            const saved = document.createElement("i");
            // Typed during the save: the file holds the snapshot,
            // not the current text.
            saved.textContent = editor.value === snapshot ? "File saved." : "Unsaved changes.";
            status.replaceChildren(saved);
        } catch (err) {
            const failed = document.createElement("i");
            failed.textContent = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
            status.replaceChildren(failed);
        }
    };

    // Inverse of main's splitShellArgs (settingsNormalize),
    // shell-kind aware like its shellArgKind: platform alone
    // mis-quotes cmd (single quotes are literal there, not
    // grouping) and Git-Bash on Windows (backslash escapes).
    // Quote only args that need it. PowerShell/cmd: backslash
    // is a path separator, so quote with whichever character
    // the arg lacks; an arg with both quotes concatenates
    // single-quoted runs around double-quoted single quotes
    // (the splitter joins adjacent quoted runs into one arg).
    // cmd has no literal-double-quote form in that splitter:
    // the escaped form fails loudly on save instead of
    // silently dropping the quotes.
    // Basename + shell-name sets are shellQuote's (shared with
    // main's splitter): fish splits args the POSIX way here even
    // though its quoting escapes differ.
    const shellArgKind = (platform?: string, shell?: string): "posix" | "powershell" | "cmd" => {
        const base = shellBasename(shell);
        if (base === "cmd") return "cmd";
        if (POWERSHELL_SHELLS.has(base)) return "powershell";
        if (POSIX_SHELLS_WITH_FISH.has(base)) return "posix";
        return platform === "win32" ? "powershell" : "posix";
    };
    export const joinShellArgs = (args: string[], platform?: string, shell?: string): string => {
        const kind = shellArgKind(platform, shell);
        return args
            .map((arg) => {
                if (arg !== "" && !/[\s"'\\]/.test(arg)) return arg;
                if (kind === "posix") {
                    return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
                }
                if (!arg.includes('"')) return `"${arg}"`;
                if (kind === "powershell") {
                    if (!arg.includes("'")) return `'${arg}'`;
                    return arg
                        .split("'")
                        .map((run) => (run === "" ? "" : `'${run}'`))
                        .join(`"'"`);
                }
                return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
            })
            .join(" ");
    };

    // Single-flight + generation: Save連打 raced two saves (the
    // stale draft could finish last and overwrite w.settings),
    // and closing the modal mid-save removed the status element,
    // so the completion handler threw on null — inside the catch
    // too. A press during a save joins it; a reopened editor's
    // save queues behind it with the draft snapshot taken at
    // that press (re-reading the fields when the queued save
    // finally ran saved edits made after the press, or another
    // reopened editor's values entirely). Completion only
    // touches the status element captured in the snapshot, and
    // only while it is still the latest save.
    type SettingsSaveSnapshot = { draft: SettingsDraft; statusEl: HTMLElement | null };
    let settingsSaveInFlight: Promise<void> | null = null;
    let settingsSaveEditor: Element | null = null;
    let settingsSaveGeneration = 0;
    export const writeSettingsFile = (): Promise<void> => {
        const editorEl = document.getElementById("settingsEditor-shell");
        // Same editor: join the in-flight (or queued) save.
        if (settingsSaveInFlight && editorEl === settingsSaveEditor) return settingsSaveInFlight;
        const snapshot = captureSettingsSnapshot();
        // No editor open (modal already closed): nothing to save,
        // never throw on the missing fields.
        if (!snapshot) return settingsSaveInFlight ?? Promise.resolve();
        // A fresh press supersedes the previous failure marks.
        editorEl
            ?.closest("table")
            ?.querySelectorAll("[aria-invalid]")
            .forEach((field) => field.removeAttribute("aria-invalid"));
        settingsSaveEditor = editorEl;
        const generation = ++settingsSaveGeneration;
        const run = (): Promise<void> => writeSettingsFileOnce(generation, snapshot);
        const pending = (settingsSaveInFlight ? settingsSaveInFlight.then(run, run) : run()).finally(() => {
            if (settingsSaveInFlight === pending) settingsSaveInFlight = null;
        });
        settingsSaveInFlight = pending;
        return pending;
    };
    const captureSettingsSnapshot = (): SettingsSaveSnapshot | null => {
        const w = window as EditorWindow;
        if (!document.getElementById("settingsEditor-shell")) return null;
        const statusEl = document.getElementById("settingsEditorStatus");
        const fieldValue = (id: string): string =>
            (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
        // Draft from the fields only, no spread of current settings:
        // main's strict schema rejects unknown keys (load already
        // drops them), and nointroOverride/nocursorOverride are
        // runtime-only (CLI/hotswitch) and must not persist.
        // theme/keyboard are editor fields: a hotswitched value
        // shown there is saved when the user saves, by design. A
        // failed save leaves in-memory settings matching the file.
        const draft: SettingsDraft = {
            shell: fieldValue("settingsEditor-shell"),
            shellArgs: fieldValue("settingsEditor-shellArgs"),
            cwd: fieldValue("settingsEditor-cwd"),
            env: fieldValue("settingsEditor-env"),
            username: fieldValue("settingsEditor-username"),
            keyboard: fieldValue("settingsEditor-keyboard"),
            theme: fieldValue("settingsEditor-theme"),
            termFontSize: Number(fieldValue("settingsEditor-termFontSize")),
            audio: fieldValue("settingsEditor-audio") === "true",
            audioVolume: Number(fieldValue("settingsEditor-audioVolume")),
            disableFeedbackAudio: fieldValue("settingsEditor-disableFeedbackAudio") === "true",
            pingAddr: fieldValue("settingsEditor-pingAddr"),
            clockHours: Number(fieldValue("settingsEditor-clockHours")),
            port: Number(fieldValue("settingsEditor-port")),
            // Empty option = unset (defaults to primary):
            // Number("") would pin monitor 0 on every save.
            monitor:
                fieldValue("settingsEditor-monitor") === ""
                    ? undefined
                    : Number(fieldValue("settingsEditor-monitor")),
            // Row always renders in the editor; carry the current
            // value through if the field is somehow absent rather
            // than dropping the opt-out on save.
            updateCheck:
                document.getElementById("settingsEditor-updateCheck") === null
                    ? w.settings.updateCheck !== false
                    : fieldValue("settingsEditor-updateCheck") === "true",
            nointro: fieldValue("settingsEditor-nointro") === "true",
            nocursor: fieldValue("settingsEditor-nocursor") === "true",
            iface: fieldValue("settingsEditor-iface") || false,
            allowWindowed: fieldValue("settingsEditor-allowWindowed") === "true",
            forceFullscreen: w.settings.forceFullscreen,
            keepGeometry: fieldValue("settingsEditor-keepGeometry") === "true",
            excludeThreadsFromToplist: fieldValue("settingsEditor-excludeThreadsFromToplist") === "true",
            hideDotfiles: fieldValue("settingsEditor-hideDotfiles") === "true",
            fsListView: fieldValue("settingsEditor-fsListView") === "true",
            experimentalGlobeFeatures: fieldValue("settingsEditor-experimentalGlobeFeatures") === "true",
            experimentalFeatures: fieldValue("settingsEditor-experimentalFeatures") === "true",
            externalIpLookup: fieldValue("settingsEditor-externalIpLookup") === "true",
            geoIpLookup: fieldValue("settingsEditor-geoIpLookup") === "true",
            // "********" is the redacted display of a stored
            // credential; send the sentinel so main keeps it.
            maxmindAccountId:
                fieldValue("settingsEditor-maxmindAccountId").trim() === MAXMIND_DISPLAY
                    ? MAXMIND_UNCHANGED
                    : fieldValue("settingsEditor-maxmindAccountId").trim(),
            maxmindLicenseKey:
                fieldValue("settingsEditor-maxmindLicenseKey").trim() === MAXMIND_DISPLAY
                    ? MAXMIND_UNCHANGED
                    : fieldValue("settingsEditor-maxmindLicenseKey").trim(),
        };
        Object.keys(draft).forEach((key) => {
            if (draft[key] === "undefined" || draft[key] === undefined) {
                delete draft[key];
            }
        });
        return { draft, statusEl };
    };
    const writeSettingsFileOnce = async (
        generation: number,
        snapshot: SettingsSaveSnapshot
    ): Promise<void> => {
        const w = window as EditorWindow;
        const { draft, statusEl } = snapshot;
        try {
            await w.edex.settings.saveSettings(draft);
            // Overrides stay in memory (still in force this session)
            // even though they are not in the persisted draft.
            w.settings = {
                ...draft,
                nointroOverride: w.settings.nointroOverride,
                nocursorOverride: w.settings.nocursorOverride,
            };
            if (generation === settingsSaveGeneration && statusEl?.isConnected) {
                statusEl.innerText = "New values written to settings.json file at " + new Date().toTimeString();
            }
        } catch (err) {
            if (generation === settingsSaveGeneration && statusEl?.isConnected) {
                const message = err instanceof Error ? err.message : String(err);
                statusEl.innerText = `Save failed: ${message}`;
                // Validation errors name the field
                // ("settings.termFontSize must be ..."): mark it
                // and move focus there so keyboard/AT users land
                // on the value to fix, not on a status line.
                const key = /settings\.([A-Za-z]+)/.exec(message)?.[1];
                const field = key ? document.getElementById(`settingsEditor-${key}`) : null;
                if (field?.isConnected) {
                    field.setAttribute("aria-invalid", "true");
                    field.focus();
                } else {
                    statusEl.tabIndex = -1;
                    statusEl.focus();
                }
            }
        }
    };
</script>

<script lang="ts">
    // Aliased: module script imports the same names and Svelte
    // rejects duplicate declarations across the two scripts.
    import {
        MAXMIND_DISPLAY as MAXMIND_DISPLAY_VALUE,
        MAXMIND_UNCHANGED as MAXMIND_UNCHANGED_VALUE,
    } from "../../shared/settingsSecrets.js";

    // Option lists arrive from openSettings with the current
    // value excluded; each row renders it first. Mounted into
    // the modal before its last child (buttons container).
    let {
        keyboards,
        themes,
        monitors,
        ifaces,
    }: { keyboards: string[]; themes: string[]; monitors: number[]; ifaces: string[] } = $props();

    const w = window;
    const s = w.settings;
    // Stored credentials arrive redacted (sentinel); display the
    // mask, never the secret (the renderer never receives it).
    const credentialDisplay = (value: unknown): string =>
        value === MAXMIND_UNCHANGED_VALUE ? MAXMIND_DISPLAY_VALUE : (value as string) || "";

    type Row =
        | {
              key: string;
              desc: string;
              kind: "text" | "number" | "password";
              value: string;
              min?: number;
              max?: number;
              step?: number;
          }
        | { key: string; desc: string; kind: "select"; options: string[]; value?: string };

    const bool = (v: unknown): string[] => [String(v), String(!v)];

    // svelte-ignore state_referenced_locally -- editor snapshot at open; props never change while mounted
    const rows: Row[] = [
        { key: "shell", desc: "The program to run as a terminal emulator", kind: "text", value: s.shell },
        {
            key: "shellArgs",
            desc: "Arguments to pass to the shell",
            kind: "text",
            value: Array.isArray(s.shellArgs)
                ? joinShellArgs(s.shellArgs, w.edexAppInfo?.platform, s.shell)
                : s.shellArgs || "",
        },
        { key: "cwd", desc: "Working Directory to start in", kind: "text", value: s.cwd || "" },
        {
            key: "env",
            desc: "Custom shell environment override",
            kind: "text",
            value: s.env ? (typeof s.env === "string" ? s.env : JSON.stringify(s.env)) : "",
        },
        { key: "username", desc: "Custom username to display at boot", kind: "text", value: s.username || "" },
        {
            key: "keyboard",
            desc: "On-screen keyboard layout code",
            kind: "select",
            options: [s.keyboard, ...keyboards],
        },
        { key: "theme", desc: "Name of the theme to load", kind: "select", options: [s.theme, ...themes] },
        {
            key: "termFontSize",
            desc: "Size of the terminal text in pixels",
            kind: "number",
            value: String(s.termFontSize),
            min: 6,
            max: 72,
            step: 1,
        },
        { key: "audio", desc: "Activate audio sound effects", kind: "select", options: bool(s.audio) },
        {
            key: "audioVolume",
            desc: "Set default volume for sound effects (0.0 - 1.0)",
            kind: "number",
            value: String(s.audioVolume ?? "1.0"),
            min: 0,
            max: 1,
            step: 0.05,
        },
        {
            key: "disableFeedbackAudio",
            desc: "Disable recurring feedback sound FX (input/output, mostly)",
            kind: "select",
            options: bool(s.disableFeedbackAudio),
        },
        {
            key: "port",
            desc: "Local port to use for UI-shell connection",
            kind: "number",
            value: String(s.port),
            min: 1024,
            max: 65529,
            step: 1,
        },
        {
            key: "pingAddr",
            desc: "IPv4 address to test Internet connectivity",
            kind: "text",
            value: s.pingAddr || "1.1.1.1",
        },
        {
            key: "clockHours",
            desc: "Clock format (12/24 hours)",
            kind: "select",
            options: s.clockHours === 12 ? ["12", "24"] : ["24", "12"],
        },
        {
            key: "monitor",
            desc: "Which monitor to spawn the UI in (defaults to primary display)",
            kind: "select",
            // Empty option always present: unset must stay unset
            // (the first display option used to become the select
            // value and every save pinned monitor 0), and a set
            // monitor can be unset again. value carries the
            // current selection since empty now renders first.
            options: ["", ...(typeof s.monitor !== "undefined" ? [String(s.monitor)] : []), ...monitors.map(String)],
            value: typeof s.monitor !== "undefined" ? String(s.monitor) : "",
        },
        {
            key: "nointro",
            desc: `Skip the intro boot log and logo${s.nointroOverride ? " (Currently overridden by CLI flag)" : ""}`,
            kind: "select",
            options: bool(s.nointro),
        },
        {
            key: "nocursor",
            desc: `Hide the mouse cursor${s.nocursorOverride ? " (Currently overridden by CLI flag)" : ""}`,
            kind: "select",
            options: bool(s.nocursor),
        },
        {
            key: "iface",
            desc: "Override the interface used for network monitoring",
            kind: "select",
            // Configured value first (blank = auto-detect, so a
            // save never pins the detected iface), then the
            // detected iface, then the rest; each once. ifaces
            // excludes the detected iface, not the configured one.
            options: [
                typeof s.iface === "string" ? s.iface : "",
                ...(w.mods.netstat.iface && w.mods.netstat.iface !== s.iface ? [w.mods.netstat.iface] : []),
                ...ifaces.filter((iface) => iface !== s.iface && iface !== w.mods.netstat.iface),
            ],
        },
        {
            key: "allowWindowed",
            desc: "Allow using F11 key to set the UI in windowed mode",
            kind: "select",
            options: bool(s.allowWindowed),
        },
        {
            key: "keepGeometry",
            desc: "Try to keep a 16:9 aspect ratio in windowed mode",
            kind: "select",
            options: s.keepGeometry === false ? ["false", "true"] : ["true", "false"],
        },
        {
            key: "excludeThreadsFromToplist",
            desc: "Display threads in the top processes list",
            kind: "select",
            options: bool(s.excludeThreadsFromToplist),
        },
        {
            key: "hideDotfiles",
            desc: "Hide files and directories starting with a dot in file display",
            kind: "select",
            options: bool(s.hideDotfiles),
        },
        {
            key: "fsListView",
            desc: "Show files in a more detailed list instead of an icon grid",
            kind: "select",
            options: bool(s.fsListView),
        },
        {
            key: "experimentalGlobeFeatures",
            desc: "Toggle experimental features for the network globe",
            kind: "select",
            options: bool(s.experimentalGlobeFeatures),
        },
        {
            key: "externalIpLookup",
            desc: "Query myexternalip.com for the external IP / GeoIP display",
            kind: "select",
            options: [String(s.externalIpLookup !== false), String(s.externalIpLookup === false)],
        },
        {
            key: "geoIpLookup",
            desc: "Opt in to GeoIP: download the GeoLite2-City database from MaxMind with your own account (below) and look up the external IP location. Off by default; this product includes GeoLite Data created by MaxMind, available from https://www.maxmind.com, under the GeoLite EULA (https://www.maxmind.com/en/geolite/eula)",
            kind: "select",
            options: [String(s.geoIpLookup === true), String(s.geoIpLookup !== true)],
        },
        {
            key: "updateCheck",
            desc: "Check for a newer version on startup",
            kind: "select",
            options: [String(s.updateCheck !== false), String(s.updateCheck === false)],
        },
        {
            key: "maxmindAccountId",
            desc: "Your MaxMind account ID (required for GeoIP; free account at maxmind.com)",
            kind: "text",
            value: credentialDisplay(s.maxmindAccountId),
        },
        {
            key: "maxmindLicenseKey",
            desc: "Your MaxMind license key. Secret: stored in settings.json, never logged; deleting it deletes the downloaded database",
            kind: "password",
            value: credentialDisplay(s.maxmindLicenseKey),
        },
        {
            key: "experimentalFeatures",
            desc: "Toggle Chrome's experimental web features (DANGEROUS)",
            kind: "select",
            options: bool(s.experimentalFeatures),
        },
    ];
</script>

<!-- svelte-ignore a11y_no_redundant_roles -- tbody is display:block; explicit roles restore table semantics -->
<table id="settingsEditor" role="table" aria-label="Settings"><tbody role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Key</th><th scope="col" role="columnheader">Description</th><th scope="col" role="columnheader">Value</th></tr>{#each rows as row (row.key)}<tr role="row"><td role="cell"><label for="settingsEditor-{row.key}">{row.key}</label></td><td role="cell" id="settingsEditor-{row.key}-desc">{row.desc}</td><td role="cell">{#if row.kind === "select"}<select id="settingsEditor-{row.key}" aria-describedby="settingsEditor-{row.key}-desc" disabled={row.options.length <= 1}>{#if row.options.length === 0}<option value="">--</option>{/if}{#each row.options as option}<option value={option} selected={row.value !== undefined && option === row.value}>{option === "" && row.key === "monitor" ? "--" : option}</option>{/each}</select>{:else}<input type={row.kind} id="settingsEditor-{row.key}" aria-describedby="settingsEditor-{row.key}-desc" value={row.value} min={row.min} max={row.max} step={row.step} />{/if}</td></tr>{/each}</tbody></table><h6 id="settingsEditorStatus" aria-live="polite">Loaded values from memory</h6><br />
