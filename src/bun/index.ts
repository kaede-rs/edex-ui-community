// Electrobun main entry: boot() owns settings/window/paths; this wires subsystems behind its
// hooks — bridge registration, sysinfo service, Bun.Terminal terminal servers.
import { boot } from "../main/boot.js";
import type { BootContext, TerminalBootInfo } from "../main/bootContext.js";
import { SysinfoService } from "../main/sysinfo.js";
import { TerminalServer } from "../main/terminalServer.js";
import { attemptPorts } from "../lib/portProbe.js";
import type { ExtraTerminals } from "../lib/terminalSlots.js";
import { registerAppBridge } from "../bridge/app.js";
import { registerAssetsBridge } from "../bridge/assets.js";
import { registerClipboardBridge } from "../bridge/clipboard.js";
import { registerFsBridge } from "../bridge/fs.js";
import { registerGeoBridge } from "../bridge/geo.js";
import { registerLogBridge } from "../bridge/log.js";
import { registerNetBridge } from "../bridge/net.js";
import { registerSettingsBridge, registerSettingsOverrides } from "../bridge/settings.js";
import { registerShellBridge } from "../bridge/shell.js";
import { registerShortcutsBridge } from "../bridge/shortcuts.js";
import { registerSysinfoBridge } from "../bridge/sysinfo.js";
import { registerTerminalBridge, registerTerminalSpawn, terminalRegistry } from "../bridge/terminal.js";
import type { TerminalLike } from "../bridge/terminal.js";
import { registerUpdateBridge } from "../bridge/update.js";
import { registerWindowBridge } from "../bridge/window.js";

let sysinfo: SysinfoService | null = null;
let mainTerminal: TerminalServer | null = null;
let extraTtys: ExtraTerminals = {};

function registerHandlers(ctx: BootContext): void {
    registerAppBridge(ctx);
    registerSettingsBridge(ctx);
    // With the other handlers, not after terminal startup: the
    // renderer calls getThemeOverride/getKbOverride during boot.
    registerSettingsOverrides(ctx);
    registerAssetsBridge(ctx);
    registerLogBridge(ctx);
    registerTerminalBridge(ctx);
    registerWindowBridge(ctx);
    registerShortcutsBridge(ctx);
    registerClipboardBridge(ctx);
    registerShellBridge(ctx);
    registerUpdateBridge(ctx);
    registerGeoBridge(ctx);
    registerNetBridge(ctx);
    registerFsBridge(ctx);
}

async function startTerminal(ctx: BootContext, info: TerminalBootInfo): Promise<void> {
    const { log } = ctx;
    // Port probe vs bind is a TOCTOU window: await the actual bind, retry next ports (bounded) on
    // conflict; renderer re-reads getAppInfo per connect, learning the bound port.
    const candidatePorts = Array.from({ length: 10 }, (_, i) => info.configuredPort + i).filter(
        (port) => port <= 65535
    );
    const bound = await attemptPorts(candidatePorts, async (port) => {
        log.pending(`Creating new terminal process on port ${port}`);
        const candidate = new TerminalServer({
            shell: info.shell,
            params: info.shellArgs,
            cwd: info.cwd,
            env: info.env,
            port,
            onCwdChange: info.onCwdChange,
            onPush: (channel, ...args) => ctx.pushToRenderer(`terminal_channel-${port}`, channel, ...args),
        });
        // A superseded candidate (bind conflict, being torn down
        // for the retry) must not quit the app when its shell dies.
        let superseded = false;
        candidate.onclosed = (code, signal) => {
            if (superseded) return;
            candidate.ondisconnected = () => {};
            info.onMainTerminalExit(code, signal);
        };
        try {
            await candidate.whenListening;
        } catch (err) {
            superseded = true;
            candidate.close();
            throw err;
        }
        return candidate;
    });
    if (!bound.value) {
        throw new Error(
            `No free terminal port in ${candidatePorts[0]}-${candidatePorts[candidatePorts.length - 1]} ` +
                `(${bound.error ? bound.error.message : "all busy"}); ` +
                'free one or change "port" in settings.json, then restart eDEX-UI Community.'
        );
    }
    mainTerminal = bound.value;
    if (bound.port !== info.configuredPort) {
        log.warn(
            `Terminal port ${info.configuredPort} was taken before bind; using ${bound.port} for this session ` +
                "(settings.json unchanged)."
        );
        ctx.setActualTerminalPort(bound.port);
    }
    terminalRegistry.set(mainTerminal.port, mainTerminal as unknown as TerminalLike);
    mainTerminal.onopened = () => info.onFrontendConnected();
    mainTerminal.onresized = (cols, rows) => log.info("Resized TTY to ", cols, rows);
    mainTerminal.ondisconnected = () => info.onFrontendDisconnected();

    // Extra terminals for tabs (max 4), ports mainPort+2..+5.
    // Near 65535 the tail slots would be unbindable ports; omit
    // them so spawn reports max-ttys instead of probing dead ports.
    extraTtys = {};
    const basePort = bound.port + 2;
    for (let i = 0; i < 4 && basePort + i <= 65535; i++) extraTtys[basePort + i] = null;
    registerTerminalSpawn(ctx, {
        Terminal: TerminalServer as never,
        settings: { shell: info.shell, shellArgs: info.shellArgs, cwd: info.cwd },
        cleanEnv: info.env,
        extraTtys,
        getMainTty: () => mainTerminal as unknown as TerminalLike,
    });
}

await boot({
    registerHandlers,
    hooks: {
        startTerminal,
        startSysinfo: (ctx) => {
            sysinfo = new SysinfoService((channel, payload) => ctx.pushToRenderer(channel, payload), {
                log: ctx.log,
                // networkConnections only feeds globe GeoIP pins;
                // don't exec it every 5s while GeoIP is off.
                geoIpLookupEnabled: () => ctx.readSettingsSync().geoIpLookup === true,
            });
            registerSysinfoBridge(ctx, sysinfo);
        },
        shutdown: () => {
            if (mainTerminal) {
                mainTerminal.onclosed = () => {};
                mainTerminal.close();
                mainTerminal = null;
            }
            for (const entry of Object.values(extraTtys)) {
                const term = entry as TerminalServer | null;
                if (term && typeof term.close === "function") {
                    term.onclosed = () => {};
                    term.close();
                }
            }
            extraTtys = {};
            terminalRegistry.clear();
            const disposing = sysinfo?.dispose();
            sysinfo = null;
            return disposing;
        },
    },
});
