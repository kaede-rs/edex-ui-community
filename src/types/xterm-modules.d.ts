// initUI/TerminalClient load xterm core + webgl addon by runtime path relative to index.html,
// unresolvable by the checker; map specifiers to bundled types (wildcard = relative prefix).
declare module "*/@xterm/xterm/lib/xterm.mjs" {
    export { Terminal } from "@xterm/xterm";
}

declare module "*/@xterm/addon-webgl/lib/addon-webgl.mjs" {
    export { WebglAddon } from "@xterm/addon-webgl";
}
