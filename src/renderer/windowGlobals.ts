// Side-effect-free window accessors, split from context.ts so
// modules that must not evaluate context's boot-time globals
// (appShortcut is unit-tested with a bare fake window;
// filesystemState test bundles stub window._delay, which
// context would overwrite) can still publish/read globals
// through the one typed site. context.ts re-exports these.
import type { TerminalClientHandle } from "./components/TerminalClient.svelte";

// The one site that writes pre-existing window globals; new
// shared state belongs on window.edexState, not publish().
export function publish<K extends keyof Window>(key: K, value: Window[K]): void {
    Object.assign(window, { [key]: value });
}

// Active terminal handle, or undefined before initUI publishes
// term/currentTerm (or after a tab slot was cleared). Callers
// that run post-boot use ?. instead of non-null assertions.
export function currentTerm(): TerminalClientHandle | undefined {
    return window.term?.[window.currentTerm] ?? undefined;
}
