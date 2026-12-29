import { flushSync, mount, unmount } from "svelte";
import ModalComponent, { type ModalButton, type ModalHandle, type ModalOptions } from "./Modal.svelte";
import { publish } from "../windowGlobals.js";

export type { ModalButton, ModalHandle, ModalOptions };

declare global {
    interface Window {
        Modal: typeof Modal;
    }
}

// Mounted on body so div#modal_<id> stays a direct body child;
// unmount after the close blink cleans anchor comments.
export class Modal {
    declare type: string;
    declare id: string;
    declare title: string;
    declare message: string;
    declare classes: string;

    private _handle: ModalHandle;

    // Forwarded to the handle Modal.svelte reads at close time, so
    // post-construction assignment actually takes effect.
    get onclose(): (() => void) | undefined {
        return this._handle.onclose;
    }
    set onclose(fn: (() => void) | undefined) {
        this._handle.onclose = fn;
    }

    // True from the first close() call, including the blink
    // window where the element is still connected.
    get closed(): boolean {
        return this._handle.closed;
    }

    constructor(options: ModalOptions, onclose?: () => void) {
        if (!options || !options.type) throw new Error("Missing parameters");

        const handle = {} as ModalHandle;
        this._handle = handle;
        // flushSync(mount): handle fields, registry, DOM, focus and listeners in place before the
        // constructor returns, as with the class (callers query modal DOM immediately, e.g. FuzzyFinder
        // input; Svelte actions otherwise flush on a microtask).
        let instance: ReturnType<typeof mount>;
        try {
            instance = flushSync(() =>
                mount(ModalComponent, {
                    target: document.body,
                    props: {
                        options,
                        ...(onclose !== undefined ? { onclose } : {}),
                        handle,
                        onRemoved: () => {
                            void unmount(instance);
                        },
                    },
                })
            );
        } catch (err) {
            // A failed mount must not leave its placeholder in
            // the registry (focus sweeps would trip over it).
            if (handle.id) delete window.modals[handle.id];
            throw err;
        }

        this.type = handle.type;
        this.id = handle.id;
        this.title = handle.title;
        this.message = handle.message;
        this.classes = handle.classes;
    }

    close(): void {
        this._handle.close();
    }

    focus(): void {
        this._handle.focus();
    }

    unfocus(): void {
        this._handle.unfocus();
    }
}

// Discard confirmation for dirty editors, stacked over the
// editor modal (blocking stack inerts the editor meanwhile;
// Escape/Keep editing returns focus to it). Discard closes
// this modal first, then runs the caller's real close.
export function confirmDiscardChanges(message: string, onDiscard: () => void): Modal {
    const confirm: Modal = new Modal({
        type: "warning",
        title: "Unsaved changes",
        message,
        buttons: [
            {
                label: "Discard changes",
                action: () => {
                    confirm.close();
                    onDiscard();
                },
            },
            { label: "Keep editing", action: () => confirm.close() },
        ],
    });
    return confirm;
}

// Toplist resolves Modal off window (w.Modal).
if (typeof window !== "undefined") {
    publish("Modal", Modal);
}
