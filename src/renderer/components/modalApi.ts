import { flushSync, mount, unmount } from "svelte";
import ModalComponent, { type ModalButton, type ModalHandle, type ModalOptions } from "./Modal.svelte";

export type { ModalButton, ModalHandle, ModalOptions };

declare global {
    interface Window {
        Modal: typeof Modal;
    }
}

// Drop-in for modal.class.ts: same constructor/instance shape/window.Modal. Mounted on body so
// div#modal_<id> stays a direct body child; unmount after the close blink cleans anchor comments.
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

// Interim bridge: classic-script consumers still resolve the bare
// `Modal` global until they import this module; publishing on
// window keeps that working unchanged.
if (typeof window !== "undefined") {
    // eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
    window.Modal = Modal;
}
