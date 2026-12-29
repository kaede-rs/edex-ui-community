<script module lang="ts">
    import type { ModalButton, ModalHandle, ModalOptions } from "./componentTypes.js";
    import { publish } from "../windowGlobals.js";

    // ??= so an existing registry is not wiped on re-load.
    if (typeof window !== "undefined") {
        publish("modals", window.modals ?? {});
    }

    export type { ModalButton, ModalHandle, ModalOptions };

    // Blocking modals (all but focus:false, e.g. Toplist) inert
    // the background: every body child except the topmost
    // blocking modal itself. Recomputed on open/close so a
    // stacked modal closing restores the one below, not the page.
    const blockingModals: HTMLElement[] = [];
    export function syncBackgroundInert(): void {
        const top = blockingModals[blockingModals.length - 1];
        // Teardown can run after the document itself is gone
        // (test harness global teardown, late dispose timer).
        if (typeof document === "undefined") return;
        for (const child of document.body?.children ?? []) {
            const el = child as HTMLElement;
            if (el.classList?.contains("modal_popup") && el !== top && !blockingModals.includes(el)) {
                // Non-blocking modal under a blocking one inerts;
                // with no blocking modal it stays live. A closing
                // modal (blink, removed in 100ms) stays inert:
                // its buttons must not run during the blink.
                el.inert = Boolean(top) || el.classList.contains("blink");
            } else if (blockingModals.includes(el)) {
                el.inert = el !== top;
            } else if (el.tagName !== "SCRIPT" && el.tagName !== "STYLE") {
                el.inert = Boolean(top);
            }
        }
    }
    export function registerBlockingModal(el: HTMLElement): void {
        blockingModals.push(el);
        syncBackgroundInert();
    }
    export function unregisterBlockingModal(el: HTMLElement): void {
        const index = blockingModals.indexOf(el);
        if (index !== -1) blockingModals.splice(index, 1);
        syncBackgroundInert();
    }
</script>

<script lang="ts">
    import type { Snippet } from "svelte";
    import { generateId } from "../../lib/generateId.js";

    // Renderer globals produced elsewhere (see context.ts /
    // types/globals.d.ts); structural local view so this component
    // typechecks without depending on declaration merge order.
    const w = window;

    // Buttons container must stay the last child (modal.css
    // targets div:last-child); content nodes are direct children.
    // Title/message are untrusted and render as text, never HTML.
    // Only options.html/titleHtml/messageHtml/children —
    // app-generated templates whose interpolations callers
    // escape — are parsed as HTML.
    // Props are read once at creation; capture into consts.
    let props: {
        options: ModalOptions;
        onclose?: () => void;
        handle: ModalHandle;
        onRemoved?: () => void;
        children?: Snippet;
    } = $props();
    // svelte-ignore state_referenced_locally -- options snapshot at construction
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
    const augmentedUiParts: string[] = [];
    let zindex: number;

    w.modals[id] = {} as ModalHandle;

    switch (type) {
        case "error":
            classes += " error";
            zindex = 1500;
            buttons.push(
                { label: "PANIC", action: () => close() },
                { label: "RELOAD", action: () => window.location.reload() }
            );
            augmentedUiParts.push("tr-clip", "bl-rect", "r-clip");
            break;
        case "warning":
            classes += " warning";
            zindex = 1000;
            // Caller buttons replace the default OK (discard
            // confirmation: Discard / Keep editing, no extra
            // Close duplicating Keep editing).
            buttons = options.buttons?.length ? [...options.buttons] : [{ label: "OK", action: () => close() }];
            augmentedUiParts.push("bl-clip", "tr-clip", "r-rect", "b-rect");
            break;
        case "custom":
            classes += " info custom";
            zindex = 500;
            // Copy: pushing Close into the caller's array added
            // another Close button on every reopen with it.
            buttons = [...(options.buttons || [])];
            buttons.push({ label: "Close", action: () => close() });
            augmentedUiParts.push("tr-clip", "bl-clip");
            break;
        default:
            classes += " info";
            zindex = 500;
            buttons.push({ label: "OK", action: () => close() });
            augmentedUiParts.push("tr-clip", "bl-clip");
            break;
    }
    const styleZIndex = zindex + Object.keys(w.modals).length;
    // augmented-ui 2 matches only [data-augmented-ui]; "both" enables
    // border + inlay layers (see modal.css for the size variables).
    const augmentedUi = `${augmentedUiParts.join(" ")} both`;

    let element: HTMLElement | null = null;

    function modalElement(): HTMLElement | null {
        // The setup action normally captures the element at
        // insertion; fall back to the id lookup if close/focus is
        // called before that effect flushes.
        return element ?? (typeof document === "undefined" ? null : (document.getElementById(`modal_${id}`) as HTMLElement));
    }

    let closed = false;
    // Element focused before this modal opened (captured in
    // setup, before initial focus moves inside); restored on
    // close so keyboard users land back where they were.
    let previouslyFocused: HTMLElement | null = null;

    const FOCUSABLE =
        "a[href], button:not([disabled]), input:not([disabled]):not([type='hidden']), " +
        "select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex='-1'])";

    function focusableControls(): HTMLElement[] {
        // Skip controls AT/keyboard cannot reach: hidden attr,
        // display:none on self/ancestor, visibility hidden
        // (computed on the element resolves inheritance and
        // explicit visible overrides).
        return [...(modalElement()?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => {
            if (el.hidden || el.closest("[hidden]")) return false;
            const visibility = getComputedStyle(el).visibility;
            if (visibility === "hidden" || visibility === "collapse") return false;
            for (let node: HTMLElement | null = el; node && node !== modalElement(); node = node.parentElement) {
                if (getComputedStyle(node).display === "none") return false;
            }
            return true;
        });
    }

    function close(): void {
        // Idempotent: a second close (double click, teardown
        // racing the button) must not re-blink, re-play the
        // denied sound, schedule a second removal, or re-fire
        // onclose (which unmounts children / re-attaches input).
        if (closed) return;
        // Unsaved-changes veto: the caller shows its discard
        // confirmation and closes for real from there. A
        // throwing hook must not wedge the modal open forever.
        if (options.beforeClose) {
            let allowed = true;
            try {
                allowed = options.beforeClose();
            } catch (err) {
                console.warn("Modal beforeClose failed", err);
            }
            if (!allowed) return;
        }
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

        // Un-inert before restoring focus: a previously focused
        // element inside an inert background cannot take focus.
        if (options.focus !== false && element) unregisterBlockingModal(element);
        // Inert the closing modal itself (after unregister, whose
        // sync would otherwise clear it): during the 100ms blink
        // its buttons/inputs must not be clickable or focusable.
        const closingEl = modalElement();
        if (closingEl) closingEl.inert = true;

        // Restore focus before onclose: callers that explicitly
        // refocus the terminal (Settings/FuzzyFinder/editor)
        // still win; callers that do not (Toplist, error/info)
        // return focus to wherever it was before opening.
        if (previouslyFocused?.isConnected && !modalElement()?.contains(previouslyFocused)) {
            previouslyFocused.focus();
        }
        previouslyFocused = null;

        // Read off the handle, not the captured prop: callers may
        // assign/replace onclose after construction (e.g. to unmount
        // a child component mounted into this modal).
        if (typeof handle.onclose === "function") {
            // A throwing onclose must not propagate into the
            // click/Escape handler that closed the modal.
            try {
                handle.onclose();
            } catch (err) {
                console.warn("Modal onclose failed", err);
            }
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
    // sweeps see a complete instance.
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
        dragWidth: number;
        dragHeight: number;
    };

    // Runs at insertion, mirroring the constructor tail: focus,
    // delegated button clicks, drag wiring.
    function setup(node: HTMLElement) {
        element = node;
        node.addEventListener("mousedown", () => {
            if (closed) return;
            focus();
        });
        node.addEventListener("touchstart", () => {
            if (closed) return;
            focus();
        });
        node.addEventListener("keydown", (e) => {
            if (closed) return;
            if (e.key === "Escape") {
                e.preventDefault();
                close();
                return;
            }
            // Arrow keys cycle the modal's controls like Tab.
            // Editable targets keep native arrows (FuzzyFinder
            // list navigation, editor caret, select options,
            // sliders): their handlers run first and either
            // preventDefault or the target check below skips.
            if (
                (e.key === "ArrowDown" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowLeft") &&
                !e.defaultPrevented &&
                !(e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")
            ) {
                const controls = focusableControls();
                if (controls.length === 0) return;
                const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
                const current = controls.indexOf(document.activeElement as HTMLElement);
                const next =
                    current === -1
                        ? step > 0
                            ? controls[0]
                            : controls[controls.length - 1]
                        : controls[(current + step + controls.length) % controls.length];
                e.preventDefault();
                (next as HTMLElement).focus();
                return;
            }
            // Tab cycles inside the modal, but only while focus
            // is already inside (this listener): Toplist's modal
            // deliberately returns focus to the terminal after
            // opening, and Tab there must keep reaching xterm.
            if (e.key !== "Tab") return;
            const controls = focusableControls();
            if (controls.length === 0) return;
            const first = controls[0] as HTMLElement;
            const last = controls[controls.length - 1] as HTMLElement;
            const active = document.activeElement;
            if (e.shiftKey && (active === first || !controls.includes(active as HTMLElement))) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && (active === last || !controls.includes(active as HTMLElement))) {
                e.preventDefault();
                first.focus();
            }
        });
        focus();
        // Initial keyboard focus. Non-blocking modals (Toplist)
        // opt out with focus:false. Blocking modals inert the
        // background and focus the first non-button control
        // (FuzzyFinder input / editor textarea); a custom modal
        // whose content mounts async (settings/media/doc) has
        // only buttons at this point, and landing on the first
        // (Restart / Save / Open External) invited an accidental
        // Enter, so it focuses the dialog container instead.
        // Plain info/warning/error modals keep first-button focus.
        if (options.focus !== false) {
            previouslyFocused =
                document.activeElement instanceof HTMLElement && document.activeElement !== document.body
                    ? document.activeElement
                    : null;
            registerBlockingModal(node);
            const controls = focusableControls();
            const target =
                controls.find((el) => el.tagName !== "BUTTON") ??
                (type === "custom" ? node : controls[0]);
            target?.focus();
        }

        // One delegated click listener for the buttons (real
        // functions, no onclick code strings). Async actions are
        // fire-and-forget; a rejection is logged, not swallowed.
        node.addEventListener("click", (e) => {
            if (closed) return;
            const button = (e.target as HTMLElement).closest("button[data-modal-button]") as HTMLButtonElement | null;
            if (!button || button.disabled) return;
            const fn = (buttons[Number(button.dataset.modalButton)] as ModalButton).action;
            if (typeof fn === "function") {
                const result = fn() as { catch?: (onRejected: (err: unknown) => void) => unknown } | undefined;
                if (result && typeof result.catch === "function") {
                    result.catch((err) => console.warn(err));
                }
            }
        });

        const draggedModal = node as DraggedModal;
        const dragTarget = node.querySelector("h1:first-child") as HTMLElement;

        draggedModal.zindex = draggedModal.getAttribute("style");

        function applyDragStyle(dragging: boolean): void {
            // Keep the whole modal reachable: clamp inside the
            // viewport (a modal larger than it pins to 0,0).
            draggedModal.posX = Math.min(
                Math.max(0, draggedModal.posX),
                Math.max(0, window.innerWidth - draggedModal.dragWidth)
            );
            draggedModal.posY = Math.min(
                Math.max(0, draggedModal.posY),
                Math.max(0, window.innerHeight - draggedModal.dragHeight)
            );
            draggedModal.setAttribute(
                "style",
                `${draggedModal.zindex}${dragging ? "background: rgba(var(--color_r), var(--color_g), var(--color_b), 0.5);" : ""}left: ${draggedModal.posX}px;top: ${draggedModal.posY}px;`
            );
        }

        // Wait for correct rendering of medias and such before calculating rect size
        setTimeout(() => {
            const rect = draggedModal.getBoundingClientRect();
            draggedModal.posX = rect.left;
            draggedModal.posY = rect.top;
        }, 500);

        function beginDrag(): void {
            const rect = draggedModal.getBoundingClientRect();
            if (!Number.isFinite(draggedModal.posX)) draggedModal.posX = rect.left;
            if (!Number.isFinite(draggedModal.posY)) draggedModal.posY = rect.top;
            draggedModal.dragWidth = rect.width;
            draggedModal.dragHeight = rect.height;
        }

        // One end path for mouseup/touchend and the exits that
        // never deliver them: touchcancel, window blur (mouseup
        // outside the window), and a move with no button held.
        // Without it the window listeners outlived the drag and
        // the modal followed the pointer on re-entry.
        let dragging = false;
        function endDrag(): void {
            if (!dragging) return;
            dragging = false;
            w.removeEventListener("mousemove", modalMousemoveHandler);
            w.removeEventListener("mouseup", endDrag);
            w.removeEventListener("touchmove", modalTouchmoveHandler);
            w.removeEventListener("touchend", endDrag);
            w.removeEventListener("touchcancel", endDrag);
            w.removeEventListener("blur", endDrag);
            applyDragStyle(false);
        }
        function beginDragListeners(): void {
            dragging = true;
            applyDragStyle(true);
            window.addEventListener("blur", endDrag);
        }

        function modalMousedownHandler(e: MouseEvent): void {
            if (closed) return;
            beginDrag();
            draggedModal.lastMouseX = e.clientX;
            draggedModal.lastMouseY = e.clientY;

            beginDragListeners();
            window.addEventListener("mousemove", modalMousemoveHandler);
            window.addEventListener("mouseup", endDrag);
        }
        function modalMousemoveHandler(e: MouseEvent): void {
            if (closed) {
                endDrag();
                return;
            }
            if (e.buttons === 0) {
                endDrag();
                return;
            }
            draggedModal.posX = draggedModal.posX + (e.clientX - draggedModal.lastMouseX);
            draggedModal.posY = draggedModal.posY + (e.clientY - draggedModal.lastMouseY);
            draggedModal.lastMouseX = e.clientX;
            draggedModal.lastMouseY = e.clientY;

            applyDragStyle(true);
        }
        dragTarget.addEventListener("mousedown", modalMousedownHandler);

        // A dragged modal clamped to the old viewport can sit
        // off-screen after the window shrinks: re-clamp on resize.
        const onWindowResize = (): void => {
            if (!node.style.left) return;
            const rect = draggedModal.getBoundingClientRect();
            draggedModal.dragWidth = rect.width;
            draggedModal.dragHeight = rect.height;
            applyDragStyle(false);
        };
        window.addEventListener("resize", onWindowResize);

        function modalTouchstartHandler(e: TouchEvent): void {
            if (closed) return;
            beginDrag();
            draggedModal.lastMouseX = (e.changedTouches[0] as Touch).clientX;
            draggedModal.lastMouseY = (e.changedTouches[0] as Touch).clientY;

            beginDragListeners();
            window.addEventListener("touchmove", modalTouchmoveHandler);
            window.addEventListener("touchend", endDrag);
            window.addEventListener("touchcancel", endDrag);
        }
        function modalTouchmoveHandler(e: TouchEvent): void {
            if (closed) {
                endDrag();
                return;
            }
            draggedModal.posX = draggedModal.posX + ((e.changedTouches[0] as Touch).clientX - draggedModal.lastMouseX);
            draggedModal.posY = draggedModal.posY + ((e.changedTouches[0] as Touch).clientY - draggedModal.lastMouseY);
            draggedModal.lastMouseX = (e.changedTouches[0] as Touch).clientX;
            draggedModal.lastMouseY = (e.changedTouches[0] as Touch).clientY;

            applyDragStyle(true);
        }
        dragTarget.addEventListener("touchstart", modalTouchstartHandler);

        return {
            destroy() {
                // External unmount without close() must not leave
                // the background inert (no-op after close()).
                unregisterBlockingModal(node);
                w.removeEventListener("resize", onWindowResize);
                dragTarget.removeEventListener("mousedown", modalMousedownHandler);
                dragTarget.removeEventListener("touchstart", modalTouchstartHandler);
                endDrag();
            },
        };
    }
</script>

<div id="modal_{id}" class={classes} style="z-index: {styleZIndex};" data-augmented-ui={augmentedUi} role={type === "error" || type === "warning" ? "alertdialog" : "dialog"} aria-modal={options.focus !== false} aria-labelledby="modal-title-{id}" aria-describedby={!children && type !== "custom" ? `modal-message-${id}` : undefined} tabindex="-1" use:setup><h1 id="modal-title-{id}">{#if typeof options.titleHtml === "string"}{@html options.titleHtml}{:else}{title}{/if}</h1>{#if children}{@render children()}{:else if type === "custom"}{@html options.html || ""}{:else if typeof options.messageHtml === "string"}<h5 id="modal-message-{id}">{@html options.messageHtml}</h5>{:else}<h5 id="modal-message-{id}" style="white-space: pre-line;">{message}</h5>{/if}<div>{#each buttons as button, index}<button data-modal-button={index} disabled={button.disabled}>{button.label}</button>{/each}</div></div>
