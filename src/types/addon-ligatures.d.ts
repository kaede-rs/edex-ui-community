// TerminalClient loads the ligatures addon by runtime path relative to index.html, which the
// checker cannot resolve; map the specifier to its bundled types (wildcard = relative prefix).
declare module "*/@xterm/addon-ligatures/lib/addon-ligatures.mjs" {
    export { LigaturesAddon } from "@xterm/addon-ligatures";
}
