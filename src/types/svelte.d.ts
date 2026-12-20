// Module shape for .svelte imports from plain .ts (bun check). svelte-check checks .ts importers
// against the real exports, so call-site signature drift fails one of the two. Types re-export
// componentTypes.ts (same source as the components); only 4 function signatures are hand-declared.
declare module "*.svelte" {
    import type { Component } from "svelte";

    const component: Component<Record<string, unknown>>;
    export default component;

    export type {
        FuzzyFinderHandle,
        ModalButton,
        ModalHandle,
        ModalOptions,
        TerminalClientHandle,
        TerminalClientOptions,
        XTermLike,
    } from "../renderer/components/componentTypes.js";

    // BootLog.svelte
    export function displayLine(): Promise<boolean | undefined>;
    export function getDisplayName(): Promise<string | null>;

    // SettingsEditor.svelte
    export const writeFile: (path: string, editor: HTMLTextAreaElement, status: HTMLElement) => Promise<void>;
    export const writeSettingsFile: () => Promise<void>;
}
