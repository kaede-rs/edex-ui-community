<script lang="ts">
    import { onDestroy } from "svelte";
    import {
        attachKeyboard,
        detachKeyboard,
        DIACRITIC_TABLES,
        keyboardApi,
        resetKeyboardLink,
        type KeyElement,
        type KeyObj,
        type KeyboardLayout,
        type Shortcut,
    } from "./keyboardState.js";
    import { handleShortcutTrigger } from "../appShortcut.js";

    const w = window;

    let {
        layout,
        initialStyle = "opacity:0; width: 0px; overflow: hidden;",
    }: { layout: KeyboardLayout; initialStyle?: string | undefined } = $props();

    const controlSequences = [
        "",
        "\u001b",
        "\u001c",
        "\u001d",
        "\u001e",
        "\u001f",
        "\u0011",
        "\u0017",
        "\u0012",
        "\u0012",
        "\u0019",
        "\u0015",
        "\u0010",
        "\u0001",
        "\u0013",
        "\u0004",
        "\u0006",
        "\u001a",
        "\u0018",
        "\u0003",
        "\u0016",
        "\u0002",
    ];

    // Shortcut trigger names -> the cmd they match (see pressKey).
    const TRIGGER_NAMES: Record<string, string> = {
        plus: "+",
        space: " ",
        tab: "\t",
        backspace: "\b",
        delete: "\b",
        esc: controlSequences[1] as string,
        escape: controlSequences[1] as string,
        return: "\r",
        enter: "\r",
    };

    let container: HTMLElement;

    export function detach(): void {
        detachKeyboard();
    }
    export function attach(): void {
        attachKeyboard();
    }
    const shortcutsByModifier: Record<string, Shortcut[]> = {
        CtrlAltShift: [],
        CtrlAlt: [],
        CtrlShift: [],
        AltShift: [],
        Ctrl: [],
        Alt: [],
        Shift: [],
    };
    // shortcuts.json is user-editable: skip entries that cannot
    // dispatch (non-string trigger/action, unknown or duplicated
    // modifier, empty key) instead of throwing during mount.
    (Array.isArray(w.shortcuts) ? w.shortcuts : []).forEach((shortcut: Shortcut) => {
        if (!shortcut || typeof shortcut.trigger !== "string" || typeof shortcut.action !== "string") return;
        const parsed = Object.assign({}, shortcut);
        const mods = parsed.trigger.split("+");
        parsed.trigger = mods.pop() as string;
        if (!parsed.trigger) return;

        const order = ["Ctrl", "Alt", "Shift"];
        // shortcuts.json is hand-edited: modifier case is not
        // significant ("ctrl+t" == "Ctrl+T"; dispatch already
        // lowercases the key part). Normalise before the
        // unknown/duplicate checks so "Ctrl+ctrl+T" is a
        // duplicate, not two distinct modifiers.
        const canonical: Record<string, string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift" };
        for (let i = 0; i < mods.length; i++) mods[i] = canonical[mods[i]!.trim().toLowerCase()] ?? mods[i]!;
        if (mods.some((mod) => !order.includes(mod)) || new Set(mods).size !== mods.length) return;
        mods.sort((a: string, b: string) => {
            return order.indexOf(a) - order.indexOf(b);
        });

        const modifierCategory = mods.join("");
        if (!(modifierCategory in shortcutsByModifier)) return;

        if (parsed.type === "app" && parsed.action === "TAB_X" && parsed.trigger.toUpperCase() === "X") {
            for (let i = 1; i <= 5; i++) {
                const tabShortcut = Object.assign({}, parsed);
                tabShortcut.trigger = `${i}`;
                tabShortcut.action = `TAB_${i}`;
                shortcutsByModifier[modifierCategory]!.push(tabShortcut);
            }
        } else {
            shortcutsByModifier[modifierCategory]!.push(parsed);
        }
    });

    // Transforms (icon name slice, CTRLSEQ replace) run on a
    // clone so the layout prop is not modified.
    type PreparedKey = {
        kind: "spacebar" | "enter" | "icon" | "normal";
        // Split Enter renders as two elements (L-shape); only
        // the first is a button, the rest are decorative halves
        // (mouse/touch still press them via bindKey).
        duplicateEnter: boolean;
        label: string;
        toggle: boolean;
        order: number;
        name: string;
        altshift_name: string;
        fn_name: string;
        alt_name: string;
        shift_name: string;
        icon: string;
        datasetAttrs: Record<string, string>;
    };

    function iconSvg(name: string): string {
        switch (name) {
            case "ARROW_UP":
                return `<svg viewBox="0 0 24.00 24.00"><path fill-opacity="1" d="m12.00004 7.99999 4.99996 5h-2.99996v4.00001h-4v-4.00001h-3z"/><path stroke-linejoin="round" fill-opacity="0.65" d="m4 3h16c1.1046 0 1-0.10457 1 1v16c0 1.1046 0.1046 1-1 1h-16c-1.10457 0-1 0.1046-1-1v-16c0-1.10457-0.10457-1 1-1zm0 1v16h16v-16z"/></svg>`;
            case "ARROW_LEFT":
                return `<svg viewBox="0 0 24.00 24.00"><path fill-opacity="1" d="m7.500015 12.499975 5-4.99996v2.99996h4.00001v4h-4.00001v3z"/><path stroke-linejoin="round" fill-opacity="0.65" d="m4 3h16c1.1046 0 1-0.10457 1 1v16c0 1.1046 0.1046 1-1 1h-16c-1.10457 0-1 0.1046-1-1v-16c0-1.10457-0.10457-1 1-1zm0 1v16h16v-16z"/></svg>`;
            case "ARROW_DOWN":
                return `<svg viewBox="0 0 24.00 24.00"><path fill-opacity="1" d="m12 17-4.99996-5h2.99996v-4.00001h4v4.00001h3z"/><path stroke-linejoin="round" fill-opacity="0.65" d="m4 3h16c1.1046 0 1-0.10457 1 1v16c0 1.1046 0.1046 1-1 1h-16c-1.10457 0-1 0.1046-1-1v-16c0-1.10457-0.10457-1 1-1zm0 1v16h16v-16z"/></svg>`;
            case "ARROW_RIGHT":
                return `<svg viewBox="0 0 24.00 24.00"><path fill-opacity="1" d="m16.500025 12.500015-5 4.99996v-2.99996h-4.00001v-4h4.00001v-3z"/><path stroke-linejoin="round" fill-opacity="0.65" d="m4 3h16c1.1046 0 1-0.10457 1 1v16c0 1.1046 0.1046 1-1 1h-16c-1.10457 0-1 0.1046-1-1v-16c0-1.10457-0.10457-1 1-1zm0 1v16h16v-16z"/></svg>`;
            default:
                return `<svg viewBox="0 0 24.00 24.00"><path fill="#ff0000" fill-opacity="1" d="M 8.27125,2.9978L 2.9975,8.27125L 2.9975,15.7275L 8.27125,21.0012L 15.7275,21.0012C 17.485,19.2437 21.0013,15.7275 21.0013,15.7275L 21.0013,8.27125L 15.7275,2.9978M 9.10125,5L 14.9025,5L 18.9988,9.10125L 18.9988,14.9025L 14.9025,18.9988L 9.10125,18.9988L 5,14.9025L 5,9.10125M 9.11625,7.705L 7.705,9.11625L 10.5912,12.0025L 7.705,14.8825L 9.11625,16.2937L 12.0025,13.4088L 14.8825,16.2937L 16.2938,14.8825L 13.4087,12.0025L 16.2938,9.11625L 14.8825,7.705L 12.0025,10.5913"/></svg>`;
        }
    }

    function prepareKey(raw: KeyObj): PreparedKey {
        const keyObj: KeyObj = { ...raw };
        let kind: PreparedKey["kind"] = "normal";
        if (keyObj.cmd === " ") {
            kind = "spacebar";
        } else if (keyObj.cmd === "\r") {
            kind = "enter";
        }
        let icon = "";
        if (typeof keyObj.name === "string" && keyObj.name.startsWith("ESCAPED|-- ICON: ")) {
            keyObj.name = (keyObj.name as string).slice(17);
            icon = iconSvg(keyObj.name);
            kind = "icon";
        }
        // Accessible name: visible name, humanised where the
        // cap text is an abbreviation/icon code; toggle keys
        // (modifiers/caps/fn) announce aria-pressed.
        const cmd = keyObj.cmd || "";
        const toggle = /^ESCAPED\|-- (CTRL|SHIFT|ALT|CAPSLCK|FN)/.test(cmd);
        let label = keyObj.name || "";
        if (kind === "spacebar") label = "Space";
        else if (kind === "enter") label = "Enter";
        else if (kind === "icon") label = label.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
        else if (/^ESCAPED\|-- (CTRL|SHIFT|ALT): (LEFT|RIGHT)$/.test(cmd)) {
            const [, mod, side] = /^ESCAPED\|-- (CTRL|SHIFT|ALT): (LEFT|RIGHT)$/.exec(cmd) as RegExpExecArray;
            label = `${(mod as string).charAt(0)}${(mod as string).slice(1).toLowerCase()} ${(side as string).toLowerCase()}`;
        } else if (label === "ESC") label = "Escape";
        else if (label === "BACK") label = "Backspace";
        else if (label === "CAPS") label = "Caps Lock";
        else if (label === "ALT GR") label = "AltGr";
        else if (!label) label = cmd;
        const datasetAttrs: Record<string, string> = {};
        Object.keys(keyObj).forEach((property) => {
            for (let i = 1; i < controlSequences.length; i++) {
                keyObj[property] = keyObj[property]!.replace("~~~CTRLSEQ" + i + "~~~", controlSequences[i] as string);
            }
            if (property.endsWith("cmd")) {
                datasetAttrs["data-" + property] = keyObj[property] as string;
            }
        });
        return {
            kind,
            duplicateEnter: false,
            label,
            toggle,
            order: 0,
            name: keyObj.name || "",
            altshift_name: keyObj.altshift_name || "",
            fn_name: keyObj.fn_name || "",
            alt_name: keyObj.alt_name || "",
            shift_name: keyObj.shift_name || "",
            icon,
            datasetAttrs,
        };
    }

    // Layout is fixed per mount; remakeKeyboard remounts. The
    // layout file is user-editable JSON, so non-array rows and
    // keys without all-string fields are skipped, not thrown on
    // (wholly unusable layouts fall back to en-US in keyboard.ts).
    // svelte-ignore state_referenced_locally -- layout snapshot at mount; remake remounts the component
    const rows = (layout && typeof layout === "object" && !Array.isArray(layout) ? Object.keys(layout) : [])
        .filter((row) => Array.isArray(layout[row]))
        .map((row) => ({
            name: row,
            keys: layout[row]!
                .filter(
                    (key) =>
                        key !== null &&
                        typeof key === "object" &&
                        Object.values(key).every((value) => typeof value === "string")
                )
                .map(prepareKey),
        }));

    // Flat DOM order for the roving tabindex (one Tab stop).
    rows.flatMap((row) => row.keys).forEach((key, i) => (key.order = i));
    let enterSeen = false;
    for (const key of rows.flatMap((row) => row.keys)) {
        if (key.kind !== "enter") continue;
        key.duplicateEnter = enterSeen;
        enterSeen = true;
    }

    // Key element cache for findKey (else up to four
    // querySelector scans per key event). bindKey registers each
    // element under its dataset commands (first in DOM order
    // wins, matching querySelector), unregisters on destroy.
    const keyElements = new Map<string, HTMLElement>();
    const enterKeyElements: HTMLElement[] = [];
    const KEY_ATTRS = ["cmd", "shift_cmd", "ctrl_cmd", "alt_cmd"] as const;
    function registerKey(el: HTMLElement, kind: PreparedKey["kind"]): void {
        for (const attr of KEY_ATTRS) {
            const value = el.dataset[attr];
            if (value !== undefined && !keyElements.has(`${attr}\0${value}`)) {
                keyElements.set(`${attr}\0${value}`, el);
            }
        }
        if (kind === "enter") enterKeyElements.push(el);
    }
    function unregisterKey(el: HTMLElement): void {
        for (const attr of KEY_ATTRS) {
            const cacheKey = `${attr}\0${el.dataset[attr]}`;
            if (keyElements.get(cacheKey) === el) keyElements.delete(cacheKey);
        }
        const enterIndex = enterKeyElements.indexOf(el);
        if (enterIndex !== -1) enterKeyElements.splice(enterIndex, 1);
    }
    function cachedKey(attr: string, value: string): HTMLElement | null {
        return keyElements.get(`${attr}\0${value}`) ?? null;
    }

    // Touch/blur handlers invoke key.onmousedown/onmouseup
    // directly, so these must stay properties, not listeners.
    function clearHold(el: KeyElement): void {
        clearTimeout(el.holdTimeout);
        clearInterval(el.holdInterval);
        el.holdTimeout = undefined;
        el.holdInterval = undefined;
    }
    // A modifier flag is the OR of its holders: physical keys
    // (by code, so the other side counts) and on-screen keys
    // (by element). Releasing one holder — mouseup, drag-off
    // mouseleave, physical keyup — must not clear a modifier
    // another holder still holds; a mouse merely crossing an
    // on-screen modifier holds nothing and clears nothing.
    type Modifier = "CTRL" | "SHIFT" | "ALT";
    const MODIFIER_DATASET = { CTRL: "isCtrlOn", SHIFT: "isShiftOn", ALT: "isAltOn" } as const;
    const MODIFIER_CODES: Record<Modifier, string[]> = {
        CTRL: ["ControlLeft", "ControlRight"],
        SHIFT: ["ShiftLeft", "ShiftRight"],
        ALT: ["AltLeft", "AltRight"],
    };
    const physicalModifiers = new Set<string>();
    const onscreenModifiers = new Map<KeyElement, Modifier>();
    function syncModifier(mod: Modifier): void {
        const held =
            MODIFIER_CODES[mod].some((code) => physicalModifiers.has(code)) ||
            [...onscreenModifiers.values()].includes(mod);
        container.dataset[MODIFIER_DATASET[mod]] = String(held);
        // aria-pressed follows the same OR: a physical press
        // lights both on-screen sides, releasing one holder
        // keeps the other side pressed, blur clears all.
        for (const el of new Set(keyElements.values())) {
            if ((el.dataset.cmd ?? "").startsWith(`ESCAPED|-- ${mod}`)) {
                el.setAttribute("aria-pressed", String(held));
            }
        }
    }
    // Caps/Fn latch keys: same pressed-state sync for the
    // toggle paths (mouse, keyboard activation, physical Caps).
    function syncToggleKey(prefix: string, on: boolean): void {
        for (const el of new Set(keyElements.values())) {
            if ((el.dataset.cmd ?? "").startsWith(prefix)) {
                el.setAttribute("aria-pressed", String(on));
            }
        }
    }
    function pressModifier(el: KeyElement): boolean {
        const match = /^ESCAPED\|-- (CTRL|SHIFT|ALT)/.exec(el.dataset.cmd ?? "");
        if (!match) return false;
        onscreenModifiers.set(el, match[1] as Modifier);
        syncModifier(match[1] as Modifier);
        return true;
    }
    function releaseModifier(el: KeyElement): boolean {
        const mod = onscreenModifiers.get(el);
        if (!mod) return false;
        onscreenModifiers.delete(el);
        syncModifier(mod);
        return true;
    }
    function physicalModifier(code: string, held: boolean): void {
        for (const mod of Object.keys(MODIFIER_CODES) as Modifier[]) {
            if (!MODIFIER_CODES[mod].includes(code)) continue;
            if (held) physicalModifiers.add(code);
            else physicalModifiers.delete(code);
            syncModifier(mod);
        }
    }
    function bindKey(node: HTMLElement, key: PreparedKey) {
        const el = node as KeyElement;
        registerKey(el, key.kind);
        if (key.kind === "enter") {
            // The enter key is divided in two dom elements, so we
            // bind their animations together via the cache above.
            const enterElements = () => enterKeyElements;
            el.onmousedown = (e) => {
                clearHold(el);
                pressKey(el);
                el.holdTimeout = setTimeout(() => {
                    el.holdInterval = setInterval(() => {
                        pressKey(el);
                    }, 70);
                }, 400);

                enterElements().forEach((k) => {
                    k.setAttribute("class", "keyboard_key active keyboard_enter");
                });

                // Keep focus on the terminal
                if (keyboardApi.linkedToTerm) w.term[w.currentTerm]!.term.focus();
                if (container.dataset.passwordMode === "false") w.audioManager.granted!.play();
                e.preventDefault();
            };
            el.onmouseup = () => {
                clearTimeout(el.holdTimeout);
                clearInterval(el.holdInterval);

                enterElements().forEach((k) => {
                    k.setAttribute("class", "keyboard_key blink keyboard_enter");
                });
                setTimeout(() => {
                    enterElements().forEach((k) => {
                        k.setAttribute("class", "keyboard_key keyboard_enter");
                    });
                }, 100);
            };
        } else {
            el.onmousedown = (e) => {
                if (pressModifier(el)) {
                    // Modifier held until mouseup/mouseleave.
                } else {
                    clearHold(el);
                    el.holdTimeout = setTimeout(() => {
                        el.holdInterval = setInterval(() => {
                            pressKey(el);
                        }, 70);
                    }, 400);
                    pressKey(el);
                }

                // Keep focus on the terminal
                if (keyboardApi.linkedToTerm) w.term[w.currentTerm]!.term.focus();
                if (container.dataset.passwordMode === "false") w.audioManager.stdin!.play();
                e.preventDefault();
            };
            el.onmouseup = () => {
                if (releaseModifier(el)) {
                    // Only this element's hold is released.
                } else {
                    clearTimeout(el.holdTimeout);
                    clearInterval(el.holdInterval);
                }

                el.setAttribute("class", "keyboard_key blink");
                setTimeout(() => {
                    el.setAttribute("class", "keyboard_key");
                }, 100);
            };
        }

        // Released off-element (drag off) never gets mouseup.
        el.onmouseleave = () => {
            clearHold(el);
            releaseModifier(el);
        };

        return {
            destroy() {
                unregisterKey(el);
                clearHold(el);
                releaseModifier(el);
                el.onmousedown = null;
                el.onmouseup = null;
                el.onmouseleave = null;
            },
        };
    }

    // Lookup order: basic cmd/shift_cmd, special keys by code,
    // then ctrl/alt symbols. Map keys are raw dataset values, so
    // quote/backslash keys need no selector escaping.
    const SPECIAL_KEY_CMDS: Record<string, string> = {
        ShiftLeft: "ESCAPED|-- SHIFT: LEFT",
        ShiftRight: "ESCAPED|-- SHIFT: RIGHT",
        ControlLeft: "ESCAPED|-- CTRL: LEFT",
        ControlRight: "ESCAPED|-- CTRL: RIGHT",
        AltLeft: "ESCAPED|-- FN: ON",
        AltRight: "ESCAPED|-- ALT: RIGHT",
        CapsLock: "ESCAPED|-- CAPSLCK: ON",
        Escape: "\u001b",
        Backspace: "\b",
        ArrowUp: "\u001bOA",
        ArrowLeft: "\u001bOD",
        ArrowDown: "\u001bOB",
        ArrowRight: "\u001bOC",
    };
    function findKey(e: KeyboardEvent): HTMLElement | HTMLElement[] | null {
        let key = cachedKey("cmd", e.key) ?? cachedKey("shift_cmd", e.key);
        if (key === null && e.code === "Enter" && enterKeyElements.length > 0) {
            return enterKeyElements;
        }
        if (key === null && SPECIAL_KEY_CMDS[e.code]) {
            key = cachedKey("cmd", SPECIAL_KEY_CMDS[e.code] as string);
        }
        if (key === null) key = cachedKey("ctrl_cmd", e.key);
        if (key === null) key = cachedKey("alt_cmd", e.key);
        return key;
    }

    export function keydownHandler(e: KeyboardEvent): void {
        // See #330: a layout without a left-ctrl key has
        // nothing to reset.
        if (e.getModifierState("AltGraph") && e.code === "AltRight") {
            cachedKey("cmd", "ESCAPED|-- CTRL: LEFT")?.setAttribute("class", "keyboard_key");
        }

        physicalModifier(e.code, true);
        // Physical CapsLock: mirror the OS modifier state (the
        // keydown already carries the toggled state, and holding
        // the key repeats keydown without re-toggling).
        if (e.code === "CapsLock") {
            container.dataset.isCapsLckOn =
                typeof e.getModifierState === "function"
                    ? String(e.getModifierState("CapsLock"))
                    : container.dataset.isCapsLckOn === "true"
                      ? "false"
                      : "true";
            syncToggleKey("ESCAPED|-- CAPSLCK", container.dataset.isCapsLckOn === "true");
        }

        const key = findKey(e);
        if (key === null) return;
        if (Array.isArray(key)) {
            key.forEach((enterElement) => {
                enterElement.setAttribute("class", "keyboard_key active keyboard_enter");
            });
        } else {
            key.setAttribute("class", "keyboard_key active");
        }

        if (
            e.repeat === false ||
            (e.repeat === true &&
                !e.code.startsWith("Shift") &&
                !e.code.startsWith("Alt") &&
                !e.code.startsWith("Control") &&
                !e.code.startsWith("Caps"))
        ) {
            if (container.dataset.passwordMode === "false") w.audioManager.stdin!.play();
        }
    }

    function keyupHandler(e: KeyboardEvent): void {
        if (e.key === "Control" && e.getModifierState("AltGraph")) return;

        physicalModifier(e.code, false);

        const key = findKey(e);
        if (key === null) return;
        if (Array.isArray(key)) {
            key.forEach((enterElement) => {
                enterElement.setAttribute("class", "keyboard_key blink keyboard_enter");
            });
            setTimeout(() => {
                key.forEach((enterElement) => {
                    enterElement.setAttribute("class", "keyboard_key keyboard_enter");
                });
            }, 100);
        } else {
            key.setAttribute("class", "keyboard_key blink");
            setTimeout(() => {
                key.setAttribute("class", "keyboard_key");
            }, 100);
        }

        if (container.dataset.passwordMode === "false" && e.key === "Enter") w.audioManager.granted!.play();
    }

    function blurHandler(): void {
        // keyup/mouseup can be lost with focus: no modifier or
        // hold-repeat may survive a blur.
        physicalModifiers.clear();
        onscreenModifiers.clear();
        syncModifier("CTRL");
        syncModifier("SHIFT");
        syncModifier("ALT");
        for (const el of new Set(keyElements.values())) clearHold(el as KeyElement);
        for (const el of enterKeyElements) clearHold(el as KeyElement);
        document.querySelectorAll("div.keyboard_key.active").forEach((key) => {
            key.setAttribute("class", key.className.replace("active", ""));
            (key as KeyElement).onmouseup!({
                preventDefault: () => {
                    return true;
                },
            });
        });
    }

    // Tactile multi-touch support (#100). The touch target is a
    // key's label/icon (parent, past an svg) or the key itself;
    // the first candidate carrying keyboard_key wins.
    function touchKeyHandler(e: TouchEvent, press: boolean): void {
        e.preventDefault();
        for (const touch of e.changedTouches) {
            const target = touch.target as HTMLElement;
            let parent = target.parentElement as HTMLElement;
            if (parent.tagName === "svg") parent = parent.parentElement as HTMLElement;
            const key = [parent, target].find((el) => (el.getAttribute("class") ?? "").startsWith("keyboard_key"));
            if (!key) continue;
            const classes = key.getAttribute("class") ?? "";
            key.setAttribute("class", press ? classes + " active" : classes.replace("active", ""));
            const handler = press ? (key as KeyElement).onmousedown : (key as KeyElement).onmouseup;
            handler!({ preventDefault: () => true });
        }
    }
    const touchStartHandler = (e: TouchEvent): void => touchKeyHandler(e, true);
    const dropKeyTouchHandler = (e: TouchEvent): void => touchKeyHandler(e, false);

    // Keyboard/AT activation of a focused key. Unlike the
    // mouse path this must not refocus the terminal, or focus
    // leaves the keyboard after every key. Modifiers latch
    // (press again to release); caps/fn toggle via pressKey.
    function activateKey(el: KeyElement): void {
        if (onscreenModifiers.has(el)) {
            releaseModifier(el);
            return;
        }
        if (pressModifier(el)) return;
        pressKey(el);
        if (/^ESCAPED\|-- CAPSLCK/.test(el.dataset.cmd ?? "")) {
            el.setAttribute("aria-pressed", container.dataset.isCapsLckOn ?? "false");
        }
        if (/^ESCAPED\|-- FN/.test(el.dataset.cmd ?? "")) {
            el.setAttribute("aria-pressed", container.dataset.isFnOn ?? "false");
        }
        if (container.dataset.passwordMode === "false") {
            if (el.classList.contains("keyboard_enter")) w.audioManager.granted!.play();
            else w.audioManager.stdin!.play();
        }
        const blinkEls = el.classList.contains("keyboard_enter") ? enterKeyElements : [el];
        blinkEls.forEach((k) => k.classList.add("blink"));
        setTimeout(() => blinkEls.forEach((k) => k.classList.remove("blink")), 100);
    }

    // Roving tabindex navigation: arrows move within/between
    // rows, Home/End to the row ends, Enter/Space activates.
    // Handled keys stop here: document.onkeydown would also
    // flash the physical-key highlight and double the audio.
    function onKeyNav(e: KeyboardEvent): void {
        const el = (e.target as HTMLElement).closest?.(".keyboard_key") as KeyElement | null;
        if (!el || !container.contains(el)) return;
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            activateKey(el);
            return;
        }
        const rowsEls = [...container.querySelectorAll(".keyboard_row")].map((row) => [
            ...row.querySelectorAll<HTMLElement>('.keyboard_key[role="button"]'),
        ]);
        const rowIndex = rowsEls.findIndex((row) => row.includes(el));
        if (rowIndex === -1) return;
        const colIndex = (rowsEls[rowIndex] as HTMLElement[]).indexOf(el);
        let target: HTMLElement | undefined;
        if (e.key === "ArrowRight") target = rowsEls[rowIndex]?.[colIndex + 1];
        else if (e.key === "ArrowLeft") target = rowsEls[rowIndex]?.[colIndex - 1];
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            const nextRow = rowsEls[rowIndex + (e.key === "ArrowDown" ? 1 : -1)];
            if (nextRow) target = nextRow[Math.min(colIndex, nextRow.length - 1)];
        } else if (e.key === "Home") target = rowsEls[rowIndex]?.[0];
        else if (e.key === "End") target = rowsEls[rowIndex]?.[rowsEls[rowIndex].length - 1];
        else return;
        if (!target) return;
        e.preventDefault();
        e.stopPropagation();
        container.querySelectorAll<HTMLElement>('.keyboard_key[role="button"]').forEach((key) => (key.tabIndex = -1));
        target.tabIndex = 0;
        target.focus();
    }

    function setup(node: HTMLElement) {
        container = node;
        // setAttribute, not Svelte's set_style: exact string.
        node.setAttribute("style", initialStyle);
        keyboardApi.container = node;
        resetKeyboardLink();
        keyboardApi.togglePasswordMode = togglePasswordMode;
        keyboardApi.pressKey = pressKey;
        keyboardApi.keydownHandler = keydownHandler;
        // TerminalClient gates stdout audio on window.passwordMode;
        // sync the initial dataset value (togglePasswordMode keeps
        // the two in step afterwards).
        w.passwordMode = node.dataset.passwordMode === "true" ? "true" : "false";

        node.addEventListener("touchstart", touchStartHandler);
        node.addEventListener("touchend", dropKeyTouchHandler);
        node.addEventListener("touchcancel", dropKeyTouchHandler);

        document.onkeydown = keydownHandler;
        document.onkeyup = keyupHandler;
        window.addEventListener("blur", blurHandler);

        return {
            destroy() {
                node.removeEventListener("touchstart", touchStartHandler);
                node.removeEventListener("touchend", dropKeyTouchHandler);
                node.removeEventListener("touchcancel", dropKeyTouchHandler);
                window.removeEventListener("blur", blurHandler);
                if (document.onkeydown === keydownHandler) document.onkeydown = null;
                if (document.onkeyup === keyupHandler) document.onkeyup = null;
            },
        };
    }

    onDestroy(() => {
        // Hold timers are cleared by each bindKey action destroy;
        // listeners by the setup action destroy.
    });

    export function pressKey(key: KeyElement): boolean | undefined {
        let cmd = key.dataset.cmd || "";

        let modifierCategory = "";
        if (container.dataset.isCtrlOn === "true") modifierCategory += "Ctrl";
        if (container.dataset.isAltOn === "true") modifierCategory += "Alt";
        if (container.dataset.isShiftOn === "true") modifierCategory += "Shift";

        let shortcutsTriggered = false;

        if (modifierCategory.length > 1) {
            shortcutsByModifier[modifierCategory]!.forEach((shortcut) => {
                if (!shortcut.enabled) return;

                // Exact-name map, not chained replaces: "space"
                // matched inside "backspace" first (leaving
                // "back ") and "esc" inside "escape" (leaving
                // ESC+"ape"), so Ctrl+Backspace/Escape shortcuts
                // could never dispatch.
                const triggerCommand = TRIGGER_NAMES[shortcut.trigger.toLowerCase()] ?? shortcut.trigger.toLowerCase();

                if (cmd !== triggerCommand) return;

                // One dispatch path with the global-shortcut
                // handler (app actions, shell writes, unknown
                // type warning); only the trigger matching above
                // is keyboard-specific.
                handleShortcutTrigger(shortcut, (action) => w.useAppShortcut(action));
                if (shortcut.type === "app" || shortcut.type === "shell") {
                    // Without this the trigger character itself was
                    // typed after the shell command / app action.
                    shortcutsTriggered = true;
                }
            });
        }

        if (shortcutsTriggered) return;

        if (
            (container.dataset.isShiftOn === "true" && key.dataset.shift_cmd) ||
            (container.dataset.isCapsLckOn === "true" && key.dataset.shift_cmd)
        )
            cmd = key.dataset.shift_cmd as string;
        if (container.dataset.isCapsLckOn === "true" && key.dataset.capslck_cmd)
            cmd = key.dataset.capslck_cmd as string;
        if (container.dataset.isCtrlOn === "true" && key.dataset.ctrl_cmd) cmd = key.dataset.ctrl_cmd as string;
        if (container.dataset.isAltOn === "true" && key.dataset.alt_cmd) cmd = key.dataset.alt_cmd as string;
        if (
            container.dataset.isAltOn === "true" &&
            container.dataset.isShiftOn === "true" &&
            key.dataset.altshift_cmd
        )
            cmd = key.dataset.altshift_cmd as string;
        if (container.dataset.isFnOn === "true" && key.dataset.fn_cmd) cmd = key.dataset.fn_cmd as string;
        if (container.dataset.isNextCircum === "true") {
            cmd = compose("addCircum", cmd);
            container.dataset.isNextCircum = "false";
        }
        if (container.dataset.isNextTrema === "true") {
            cmd = compose("addTrema", cmd);
            container.dataset.isNextTrema = "false";
        }
        if (container.dataset.isNextAcute === "true") {
            cmd = compose("addAcute", cmd);
            container.dataset.isNextAcute = "false";
        }
        if (container.dataset.isNextGrave === "true") {
            cmd = compose("addGrave", cmd);
            container.dataset.isNextGrave = "false";
        }
        if (container.dataset.isNextCaron === "true") {
            cmd = compose("addCaron", cmd);
            container.dataset.isNextCaron = "false";
        }
        if (container.dataset.isNextBar === "true") {
            cmd = compose("addBar", cmd);
            container.dataset.isNextBar = "false";
        }
        if (container.dataset.isNextBreve === "true") {
            cmd = compose("addBreve", cmd);
            container.dataset.isNextBreve = "false";
        }
        if (container.dataset.isNextTilde === "true") {
            cmd = compose("addTilde", cmd);
            container.dataset.isNextTilde = "false";
        }
        if (container.dataset.isNextMacron === "true") {
            cmd = compose("addMacron", cmd);
            container.dataset.isNextMacron = "false";
        }
        if (container.dataset.isNextCedilla === "true") {
            cmd = compose("addCedilla", cmd);
            container.dataset.isNextCedilla = "false";
        }
        if (container.dataset.isNextOverring === "true") {
            cmd = compose("addOverring", cmd);
            container.dataset.isNextOverring = "false";
        }
        if (container.dataset.isNextGreek === "true") {
            cmd = compose("toGreek", cmd);
            container.dataset.isNextGreek = "false";
        }
        if (container.dataset.isNextIotasub === "true") {
            cmd = compose("addIotasub", cmd);
            container.dataset.isNextIotasub = "false";
        }

        if (cmd.startsWith("ESCAPED|-- ")) {
            cmd = cmd.slice(11);
            switch (cmd) {
                case "CAPSLCK: ON":
                    container.dataset.isCapsLckOn = "true";
                    syncToggleKey("ESCAPED|-- CAPSLCK", true);
                    return true;
                case "CAPSLCK: OFF":
                    container.dataset.isCapsLckOn = "false";
                    syncToggleKey("ESCAPED|-- CAPSLCK", false);
                    return true;
                case "FN: ON":
                    container.dataset.isFnOn = "true";
                    syncToggleKey("ESCAPED|-- FN", true);
                    return true;
                case "FN: OFF":
                    container.dataset.isFnOn = "false";
                    syncToggleKey("ESCAPED|-- FN", false);
                    return true;
                case "CIRCUM":
                    container.dataset.isNextCircum = "true";
                    return true;
                case "TREMA":
                    container.dataset.isNextTrema = "true";
                    return true;
                case "ACUTE":
                    container.dataset.isNextAcute = "true";
                    return true;
                case "GRAVE":
                    container.dataset.isNextGrave = "true";
                    return true;
                case "CARON":
                    container.dataset.isNextCaron = "true";
                    return true;
                case "BAR":
                    container.dataset.isNextBar = "true";
                    return true;
                case "BREVE":
                    container.dataset.isNextBreve = "true";
                    return true;
                case "TILDE":
                    container.dataset.isNextTilde = "true";
                    return true;
                case "MACRON":
                    container.dataset.isNextMacron = "true";
                    return true;
                case "CEDILLA":
                    container.dataset.isNextCedilla = "true";
                    return true;
                case "OVERRING":
                    container.dataset.isNextOverring = "true";
                    return true;
                case "GREEK":
                    container.dataset.isNextGreek = "true";
                    return true;
                case "IOTASUB":
                    container.dataset.isNextIotasub = "true";
                    return true;
            }
        }

        if (cmd === "\n") {
            if (keyboardApi.linkedToTerm) {
                w.term[w.currentTerm]!.writelr("");
            } else {
                (document.activeElement as HTMLElement).dispatchEvent(new CustomEvent("change", { detail: "enter" }));
            }
            return true;
        }

        if (keyboardApi.linkedToTerm) {
            w.term[w.currentTerm]!.write(cmd);
        } else {
            let isDelete = false;
            const activeElement = document.activeElement as HTMLInputElement;
            if (typeof activeElement.value !== "undefined") {
                // Detached typing edits at the cursor/selection,
                // not always at the end. selectionStart is null
                // (and setting it throws) on type=number/email
                // etc.: those fall back to append/end-delete.
                let start: number | null = null;
                let end: number | null = null;
                try {
                    start = activeElement.selectionStart;
                    end = activeElement.selectionEnd;
                } catch {
                    start = end = null;
                }
                const setSelection = (pos: number): void => {
                    if (start === null) return;
                    try {
                        const clamped = Math.min(activeElement.value.length, Math.max(0, pos));
                        activeElement.selectionStart = clamped;
                        activeElement.selectionEnd = clamped;
                    } catch {
                        // Input type without a selection API.
                    }
                };
                switch (cmd) {
                    case "\b":
                        if (start !== null && end !== null && end > start) {
                            activeElement.value =
                                activeElement.value.slice(0, start) + activeElement.value.slice(end);
                            setSelection(start);
                        } else if (start !== null && start > 0) {
                            activeElement.value =
                                activeElement.value.slice(0, start - 1) + activeElement.value.slice(start);
                            setSelection(start - 1);
                        } else if (start === null) {
                            activeElement.value = activeElement.value.slice(0, -1);
                        }
                        isDelete = true;
                        break;
                    case "\u001bOD":
                        if (start !== null) setSelection(start - 1);
                        break;
                    case "\u001bOC":
                        if (end !== null) setSelection(end + 1);
                        break;
                    default:
                        if (controlSequences.indexOf(cmd.slice(0, 1)) !== -1) {
                            // Prevent trying to write other control sequences
                        } else if (start !== null && end !== null) {
                            activeElement.value =
                                activeElement.value.slice(0, start) + cmd + activeElement.value.slice(end);
                            setSelection(start + cmd.length);
                        } else {
                            activeElement.value = activeElement.value + cmd;
                        }
                }
            }
            // Emulate oninput events
            activeElement.dispatchEvent(new CustomEvent("input", { detail: isDelete ? "delete" : "insert" }));
            activeElement.focus();
        }
    }

    export function togglePasswordMode(): string {
        const d = container.dataset.passwordMode === "true" ? "false" : "true";
        container.dataset.passwordMode = d;
        w.passwordMode = d;
        return d;
    }

    function compose(table: keyof typeof DIACRITIC_TABLES, char: string): string {
        const t = DIACRITIC_TABLES[table];
        return t.has(char) ? (t.get(char) as string) : char;
    }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -- delegated roving-tabindex nav; the keys inside are the interactive elements -->
<section id="keyboard" role="group" aria-label="On-screen keyboard" aria-hidden={initialStyle.includes("opacity:0") ? "true" : undefined} style="opacity:0; width: 0px; overflow: hidden;" data-is-shift-on="false" data-is-caps-lck-on="false" data-is-alt-on="false" data-is-ctrl-on="false" data-is-fn-on="false" data-password-mode="false" use:setup onkeydown={onKeyNav}>{#each rows as row (row.name)}<div class="keyboard_row" id={row.name}>{#each row.keys as key}{#if key.kind === "spacebar"}<div class="keyboard_key" id="keyboard_spacebar" role="button" aria-label={key.label} tabindex={key.order === 0 ? 0 : -1} {...key.datasetAttrs} use:bindKey={key}></div>{:else if key.kind === "enter" && key.duplicateEnter}<div class="keyboard_key keyboard_enter" aria-hidden="true" tabindex="-1" {...key.datasetAttrs} use:bindKey={key}><span class="kb-label kb-main">{key.name}</span></div>{:else if key.kind === "enter"}<div class="keyboard_key keyboard_enter" role="button" aria-label={key.label} tabindex={key.order === 0 ? 0 : -1} {...key.datasetAttrs} use:bindKey={key}><span class="kb-label kb-main">{key.name}</span></div>{:else if key.kind === "icon"}<div class="keyboard_key" role="button" aria-label={key.label} tabindex={key.order === 0 ? 0 : -1} aria-pressed={key.toggle ? "false" : undefined} {...key.datasetAttrs} use:bindKey={key}>{@html key.icon}</div>{:else}<div class="keyboard_key" role="button" aria-label={key.label} tabindex={key.order === 0 ? 0 : -1} aria-pressed={key.toggle ? "false" : undefined} {...key.datasetAttrs} use:bindKey={key}>{"\n                        "}<span class="kb-label kb-altshift">{key.altshift_name}</span>{"\n                        "}<span class="kb-label kb-fn">{key.fn_name}</span>{"\n                        "}<span class="kb-label kb-alt">{key.alt_name}</span>{"\n                        "}<span class="kb-label kb-shift">{key.shift_name}</span>{"\n                        "}<span class="kb-label kb-main">{key.name}</span></div>{/if}{/each}</div>{/each}</section>
