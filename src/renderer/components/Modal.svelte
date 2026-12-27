<script module lang="ts">
    import type { ModalButton, ModalHandle, ModalOptions } from "./componentTypes.js";

    // window.modals registry: modal.class.ts initialized it at load;
    // ??= so a still-loaded classic copy is not wiped during the
    // transition.
    if (typeof window !== "undefined") {
        // eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
        window.modals ??= {};
    }

    export type { ModalButton, ModalHandle, ModalOptions };
</script>

<script lang="ts">
    import type { Snippet } from "svelte";
    import { generateId } from "../../lib/generateId.js";

    // Renderer globals produced elsewhere (see context.ts /
    // types/globals.d.ts); structural local view so this component
    // typechecks without depending on declaration merge order.
    const w = window;

    // Svelte port of classes/modal.class.ts. Markup is byte-equivalent
    // to the DOM-API construction: div#modal_<id>.modal_popup appended
    // to body (mount target / parent fragment), h1 title, custom
    // content nodes unwrapped as direct children, buttons container
    // as last child (modal.css targets div:last-child). No <style>:
    // modal.css stays global and untouched.
    //
    // Title/message are untrusted strings and render as text, never
    // HTML. Only options.html / titleHtml / messageHtml / children —
    // app-generated templates whose interpolations callers escape —
    // are parsed as HTML, exactly as before.
    // Props are read once at creation, as in the class constructor;
    // capture them into consts so later references are plain locals.
    let props: {
        options: ModalOptions;
        onclose?: () => void;
        handle: ModalHandle;
        onRemoved?: () => void;
        children?: Snippet;
    } = $props();
    // svelte-ignore state_referenced_locally -- options snapshot at construction, as the class read them
    const { options, onclose, handle, onRemoved, children } = props;

    if (!options || !options.type) throw new Error("Missing parameters");

    const type = options.type;
    // svelte-ignore non_reactive_update -- settled before first render
    let id = generateId();
    while (typeof w.modals[id] !== "undefined") {
        id = generateId();
    }
    const title = options.title || options.type || "Modal window";
    const message = options.message || "Lorem ipsum dolor sit amet.";
    // svelte-ignore non_reactive_update -- settled before first render
    let classes = "modal_popup";
    // svelte-ignore non_reactive_update -- settled before first render
    let buttons: ModalButton[] = [];
    const augs: string[] = [];
    let zindex: number;

    // Reserve a slot in w.modals
    w.modals[id] = {} as ModalHandle;

    switch (type) {
        case "error":
            classes += " error";
            zindex = 1500;
            buttons.push(
                { label: "PANIC", action: () => close() },
                { label: "RELOAD", action: () => window.location.reload() }
            );
            augs.push("tr-clip", "bl-rect", "r-clip");
            break;
        case "warning":
            classes += " warning";
            zindex = 1000;
            buttons.push({ label: "OK", action: () => close() });
            augs.push("bl-clip", "tr-clip", "r-rect", "b-rect");
            break;
        case "custom":
            classes += " info custom";
            zindex = 500;
            // Copy: pushing Close into the caller's array added
            // another Close button on every reopen with it.
            buttons = [...(options.buttons || [])];
            buttons.push({ label: "Close", action: () => close() });
            augs.push("tr-clip", "bl-clip");
            break;
        default:
            classes += " info";
            zindex = 500;
            buttons.push({ label: "OK", action: () => close() });
            augs.push("tr-clip", "bl-clip");
            break;
    }
    const styleZIndex = zindex + Object.keys(w.modals).length;
    // augmented-ui 2 matches only [data-augmented-ui]; "both" enables
    // border + inlay layers (see modal.css for the size variables).
    const augmentedUi = `${augs.join(" ")} both`;

    let element: HTMLElement | null = null;

    function modalElement(): HTMLElement {
        // The setup action normally captures the element at
        // insertion; fall back to the id lookup if close/focus is
        // called before that effect flushes.
        return element ?? (document.getElementById(`modal_${id}`) as HTMLElement);
    }

    let closed = false;

    function close(): void {
        // Idempotent: a second close (double click, teardown
        // racing the button) must not re-blink, re-play the
        // denied sound, schedule a second removal, or re-fire
        // onclose (which unmounts children / re-attaches input).
        if (closed) return;
        closed = true;
        handle.closed = true;
        modalElement()?.setAttribute("class", "modal_popup " + type + " blink");
        // Audio is decoration: a missing/failed sound must not
        // wedge the modal open (closed is already latched).
        w.audioManager?.denied?.play();
        setTimeout(() => {
            modalElement()?.remove();
            delete w.modals[id];
            if (onRemoved) onRemoved();
        }, 100);

        // Read off the handle, not the captured prop: callers may
        // assign/replace onclose after construction (e.g. to unmount
        // a child component mounted into this modal).
        if (typeof handle.onclose === "function") {
            handle.onclose();
        }
    }

    function focus(): void {
        if (closed) return;
        modalElement()?.setAttribute("class", classes + " focus");
        Object.keys(w.modals).forEach((otherId) => {
            if (otherId === id) return;
            // A still-constructing modal is a placeholder {} here.
            w.modals[otherId]?.unfocus?.();
        });
    }

    function unfocus(): void {
        // A closing modal keeps its blink class until removal;
        // another modal's focus sweep must not strip it.
        if (closed) return;
        modalElement()?.setAttribute("class", classes);
    }

    // Publish the imperative handle before insertion so focus()
    // (called from the setup action) and other modals' unfocus
    // sweeps see a complete instance, as the class constructor did.
    handle.type = type;
    handle.id = id;
    handle.title = title;
    handle.message = message;
    handle.onclose = onclose;
    handle.classes = classes;
    handle.closed = false;
    handle.close = close;
    handle.focus = focus;
    handle.unfocus = unfocus;

    // Optional: throwing here would leave the w.modals placeholder
    // registered with no element and no handle to close it.
    switch (type) {
        case "error":
            w.audioManager?.error?.play();
            break;
        case "warning":
            w.audioManager?.alarm?.play();
            break;
        default:
            w.audioManager?.info?.play();
            break;
    }
    w.modals[id] = handle;

    // Drag state stashed on the modal element itself.
    type DraggedModal = HTMLElement & {
        zindex: string | null;
        posX: number;
        posY: number;
        lastMouseX: number;
        lastMouseY: number;
    };

    // Runs at insertion, mirroring the constructor tail: focus,
    // delegated button clicks, drag wiring.
    function setup(node: HTMLElement) {
        element = node;
        node.addEventListener("mousedown", () => {
            focus();
        });
        node.addEventListener("touchstart", () => {
            focus();
        });
        focus();

        // One delegated click listener for the buttons (real
        // functions, no onclick code strings). Async actions are
        // fire-and-forget; a rejection is logged, not swallowed.
        node.addEventListener("click", (e) => {
            const button = (e.target as HTMLElement).closest("button[data-modal-button]") as HTMLElement | null;
            if (!button) return;
            const fn = (buttons[Number(button.dataset.modalButton)] as ModalButton).action;
            if (typeof fn === "function") {
                const result = fn() as { catch?: (onRejected: (err: unknown) => void) => unknown } | undefined;
                if (result && typeof result.catch === "function") {
                    result.catch((err) => console.warn(err));
                }
            }
        });

        // Allow dragging the modal around
        const draggedModal = node as DraggedModal;
        const dragTarget = node.querySelector("h1:first-child") as HTMLElement;

        draggedModal.zindex = draggedModal.getAttribute("style");

        // Wait for correct rendering of medias and such before calculating rect size
        setTimeout(() => {
            const rect = draggedModal.getBoundingClientRect();
            draggedModal.posX = rect.left;
            draggedModal.posY = rect.top;
        }, 500);

        function modalMousedownHandler(e: MouseEvent): void {
            draggedModal.lastMouseX = e.clientX;
            draggedModal.lastMouseY = e.clientY;

            draggedModal.setAttribute(
                "style",
                `${draggedModal.zindex}background: rgba(var(--color_r), var(--color_g), var(--color_b), 0.5);left: ${draggedModal.posX}px;top: ${draggedModal.posY}px;`
            );

            window.addEventListener("mousemove", modalMousemoveHandler);
            window.addEventListener("mouseup", modalMouseupHandler);
        }
        function modalMousemoveHandler(e: MouseEvent): void {
            draggedModal.posX = draggedModal.posX + (e.clientX - draggedModal.lastMouseX);
            draggedModal.posY = draggedModal.posY + (e.clientY - draggedModal.lastMouseY);
            draggedModal.lastMouseX = e.clientX;
            draggedModal.lastMouseY = e.clientY;

            draggedModal.setAttribute(
                "style",
                `${draggedModal.zindex}background: rgba(var(--color_r), var(--color_g), var(--color_b), 0.5);left: ${draggedModal.posX}px;top: ${draggedModal.posY}px;`
            );
        }
        function modalMouseupHandler(): void {
            window.removeEventListener("mousemove", modalMousemoveHandler);
            draggedModal.setAttribute(
                "style",
                `${draggedModal.zindex}left: ${draggedModal.posX}px;top: ${draggedModal.posY}px;`
            );

            window.removeEventListener("mouseup", modalMouseupHandler);
        }
        dragTarget.addEventListener("mousedown", modalMousedownHandler);

        function modalTouchstartHandler(e: TouchEvent): void {
            draggedModal.lastMouseX = (e.changedTouches[0] as Touch).clientX;
            draggedModal.lastMouseY = (e.changedTouches[0] as Touch).clientY;

            draggedModal.setAttribute(
                "style",
                `${draggedModal.zindex}background: rgba(var(--color_r), var(--color_g), var(--color_b), 0.5);left: ${draggedModal.posX}px;top: ${draggedModal.posY}px;`
            );

            window.addEventListener("touchmove", modalTouchmoveHandler);
            window.addEventListener("touchend", modalTouchendHandler);
        }
        function modalTouchmoveHandler(e: TouchEvent): void {
            draggedModal.posX = draggedModal.posX + ((e.changedTouches[0] as Touch).clientX - draggedModal.lastMouseX);
            draggedModal.posY = draggedModal.posY + ((e.changedTouches[0] as Touch).clientY - draggedModal.lastMouseY);
            draggedModal.lastMouseX = (e.changedTouches[0] as Touch).clientX;
            draggedModal.lastMouseY = (e.changedTouches[0] as Touch).clientY;

            draggedModal.setAttribute(
                "style",
                `${draggedModal.zindex}background: rgba(var(--color_r), var(--color_g), var(--color_b), 0.5);left: ${draggedModal.posX}px;top: ${draggedModal.posY}px;`
            );
        }
        function modalTouchendHandler(): void {
            window.removeEventListener("touchmove", modalTouchmoveHandler);
            draggedModal.setAttribute(
                "style",
                `${draggedModal.zindex}left: ${draggedModal.posX}px;top: ${draggedModal.posY}px;`
            );

            window.removeEventListener("touchend", modalTouchendHandler);
        }
        dragTarget.addEventListener("touchstart", modalTouchstartHandler);

        return {
            destroy() {
                dragTarget.removeEventListener("mousedown", modalMousedownHandler);
                dragTarget.removeEventListener("touchstart", modalTouchstartHandler);
                window.removeEventListener("mousemove", modalMousemoveHandler);
                window.removeEventListener("mouseup", modalMouseupHandler);
                window.removeEventListener("touchmove", modalTouchmoveHandler);
                window.removeEventListener("touchend", modalTouchendHandler);
            },
        };
    }
</script>

<div id="modal_{id}" class={classes} style="z-index: {styleZIndex};" data-augmented-ui={augmentedUi} use:setup><h1>{#if typeof options.titleHtml === "string"}{@html options.titleHtml}{:else}{title}{/if}</h1>{#if children}{@render children()}{:else if type === "custom"}{@html options.html || ""}{:else if typeof options.messageHtml === "string"}<h5>{@html options.messageHtml}</h5>{:else}<h5 style="white-space: pre-line;">{message}</h5>{/if}<div>{#each buttons as button, index}<button data-modal-button={index}>{button.label}</button>{/each}</div></div>
