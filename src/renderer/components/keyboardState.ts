// Shared keyboard state/tables for Keyboard.svelte. The api singleton is window.keyboard; the
// component registers live fields/functions on mount so existing callers keep working.

export type KeyObj = Record<string, string>;
export type KeyboardLayout = Record<string, KeyObj[]>;
export type Shortcut = {
    trigger: string;
    type: string;
    action: string;
    enabled?: boolean;
    linebreak?: boolean;
};
export type KeyElement = Omit<HTMLElement, "onmousedown" | "onmouseup"> & {
    holdTimeout?: ReturnType<typeof setTimeout> | undefined;
    holdInterval?: ReturnType<typeof setInterval> | undefined;
    onmousedown: ((e: { preventDefault: () => unknown }) => void) | null;
    onmouseup: ((e: { preventDefault: () => unknown }) => void) | null;
};

export interface KeyboardApi {
    container: HTMLElement;
    linkedToTerm: boolean;
    detach: () => void;
    attach: () => void;
    togglePasswordMode: () => string;
    pressKey: (key: KeyElement) => boolean | undefined;
    keydownHandler: (e: KeyboardEvent) => void;
}

// Detach is reference-counted: overlapping modals (settings over
// shortcuts help, fuzzy finder over either) each detach on open
// and attach on close, so the first close must not re-link the
// keyboard to the terminal while another modal still owns it.
let detachCount = 0;
export function detachKeyboard(): void {
    detachCount++;
    keyboardApi.linkedToTerm = false;
}
export function attachKeyboard(): void {
    detachCount = Math.max(0, detachCount - 1);
    if (detachCount === 0) keyboardApi.linkedToTerm = true;
}
// Fresh keyboard mount/remake starts linked — unless a modal
// still holds a detach across the remake: clearing the count
// would re-link typing to the terminal under the open modal,
// and its close-time attach could no longer balance.
export function resetKeyboardLink(): void {
    keyboardApi.linkedToTerm = detachCount === 0;
}

// Pre-mount/remake-gap container: callers read
// window.keyboard.container.dataset (modifier state) before the
// component registers its section, and the old section is
// detached during remake. Serve a dataset-bearing stub until a
// connected section exists instead of undefined/stale modifiers.
let liveContainer: HTMLElement | null = null;
let stubContainer: HTMLElement | null = null;
function containerStub(): HTMLElement {
    if (!stubContainer) {
        stubContainer = (
            typeof document !== "undefined" ? document.createElement("section") : { dataset: {} }
        ) as HTMLElement;
    }
    return stubContainer;
}

export const keyboardApi: KeyboardApi = {
    get container(): HTMLElement {
        return liveContainer?.isConnected ? liveContainer : containerStub();
    },
    set container(node: HTMLElement) {
        liveContainer = node;
    },
    linkedToTerm: true,
    detach: detachKeyboard,
    attach: attachKeyboard,
    togglePasswordMode: () => "false",
    pressKey: () => undefined,
    keydownHandler: () => {},
};

// Layout fetch via bridge: on failure warn, pin settings.keyboard to en-US and load that
// (unless fallback disabled, as in remakeKeyboard which propagates the error).
export async function loadKeyboardLayout(name: string, opts: { fallback?: boolean } = {}): Promise<KeyboardLayout> {
    try {
        return await window.edex.assets.getKeyboardLayout(name);
    } catch (err) {
        if (opts.fallback === false) throw err;
        console.warn(`Keyboard layout "${name}" failed to load (${(err as Error).message}); using "en-US".`);
        window.settings.keyboard = "en-US";
        return window.edex.assets.getKeyboardLayout("en-US");
    }
}

// Diacritic/Greek composition tables: unmapped input (incl. multi-char/non-string) unchanged.
// Parity with the original switches pinned exhaustively by keyboardDiacritics.test.
export const DIACRITIC_TABLES = {
    addCircum: new Map([
        ["0", "⁰"],
        ["1", "¹"],
        ["2", "²"],
        ["3", "³"],
        ["4", "⁴"],
        ["5", "⁵"],
        ["6", "⁶"],
        ["7", "⁷"],
        ["8", "⁸"],
        ["9", "⁹"],
        ["A", "Â"],
        ["C", "Ĉ"],
        ["E", "Ê"],
        ["G", "Ĝ"],
        ["H", "Ĥ"],
        ["I", "Î"],
        ["J", "Ĵ"],
        ["O", "Ô"],
        ["S", "Ŝ"],
        ["U", "Û"],
        ["W", "Ŵ"],
        ["Y", "Ŷ"],
        ["Z", "Ẑ"],
        ["a", "â"],
        ["c", "ĉ"],
        ["e", "ê"],
        ["g", "ĝ"],
        ["h", "ĥ"],
        ["i", "î"],
        ["j", "ĵ"],
        ["o", "ô"],
        ["s", "ŝ"],
        ["u", "û"],
        ["w", "ŵ"],
        ["y", "ŷ"],
        ["z", "ẑ"],
    ]),
    addTrema: new Map([
        ["A", "Ä"],
        ["E", "Ë"],
        ["H", "Ḧ"],
        ["I", "Ï"],
        ["O", "Ö"],
        ["U", "Ü"],
        ["W", "Ẅ"],
        ["X", "Ẍ"],
        ["Y", "Ÿ"],
        ["a", "ä"],
        ["e", "ë"],
        ["h", "ḧ"],
        ["i", "ï"],
        ["o", "ö"],
        ["t", "ẗ"],
        ["u", "ü"],
        ["w", "ẅ"],
        ["x", "ẍ"],
        ["y", "ÿ"],
    ]),
    addAcute: new Map([
        ["A", "Á"],
        ["C", "Ć"],
        ["G", "Ǵ"],
        ["I", "Í"],
        ["J", "J́"],
        ["K", "Ḱ"],
        ["L", "Ĺ"],
        ["M", "Ḿ"],
        ["N", "Ń"],
        ["O", "Ó"],
        ["P", "Ṕ"],
        ["R", "Ŕ"],
        ["S", "Ś"],
        ["U", "Ú"],
        ["V", "V́"],
        ["W", "Ẃ"],
        ["Y", "Ý"],
        ["Z", "Ź"],
        ["a", "á"],
        ["c", "ć"],
        ["e", "é"],
        ["g", "ǵ"],
        ["i", "í"],
        ["j", "ȷ́"],
        ["k", "ḱ"],
        ["l", "ĺ"],
        ["m", "ḿ"],
        ["n", "ń"],
        ["o", "ó"],
        ["p", "ṕ"],
        ["r", "ŕ"],
        ["s", "ś"],
        ["u", "ú"],
        ["v", "v́"],
        ["w", "ẃ"],
        ["y", "ý"],
        ["z", "ź"],
        ["Ç", "Ḉ"],
        ["Ê", "Ế"],
        ["ç", "ḉ"],
        ["ê", "ế"],
    ]),
    addGrave: new Map([
        ["A", "À"],
        ["E", "È"],
        ["I", "Ì"],
        ["M", "M̀"],
        ["N", "Ǹ"],
        ["O", "Ò"],
        ["U", "Ù"],
        ["V", "V̀"],
        ["W", "Ẁ"],
        ["Y", "Ỳ"],
        ["a", "à"],
        ["e", "è"],
        ["i", "ì"],
        ["m", "m̀"],
        ["n", "ǹ"],
        ["o", "ò"],
        ["u", "ù"],
        ["v", "v̀"],
        ["w", "ẁ"],
        ["y", "ỳ"],
        ["Ê", "Ề"],
        ["ê", "ề"],
    ]),
    addCaron: new Map([
        ["0", "₀"],
        ["1", "₁"],
        ["2", "₂"],
        ["3", "₃"],
        ["4", "₄"],
        ["5", "₅"],
        ["6", "₆"],
        ["7", "₇"],
        ["8", "₈"],
        ["9", "₉"],
        ["A", "Ǎ"],
        ["C", "Č"],
        ["D", "Ď"],
        ["E", "Ě"],
        ["G", "Ǧ"],
        ["H", "Ȟ"],
        ["I", "Ǐ"],
        ["K", "Ǩ"],
        ["L", "Ľ"],
        ["N", "Ň"],
        ["O", "Ǒ"],
        ["R", "Ř"],
        ["S", "Š"],
        ["T", "Ť"],
        ["U", "Ǔ"],
        ["Z", "Ž"],
        ["a", "ǎ"],
        ["c", "č"],
        ["d", "ď"],
        ["e", "ě"],
        ["g", "ǧ"],
        ["h", "ȟ"],
        ["i", "ǐ"],
        ["j", "ǰ"],
        ["k", "ǩ"],
        ["l", "ľ"],
        ["n", "ň"],
        ["o", "ǒ"],
        ["r", "ř"],
        ["s", "š"],
        ["t", "ť"],
        ["u", "ǔ"],
        ["z", "ž"],
    ]),
    addBar: new Map([
        ["A", "Ⱥ"],
        ["B", "Ƀ"],
        ["C", "Ȼ"],
        ["D", "Đ"],
        ["E", "Ɇ"],
        ["G", "Ǥ"],
        ["H", "Ħ"],
        ["I", "Ɨ"],
        ["J", "Ɉ"],
        ["L", "Ł"],
        ["O", "Ø"],
        ["P", "Ᵽ"],
        ["R", "Ɍ"],
        ["T", "Ŧ"],
        ["U", "Ʉ"],
        ["Y", "Ɏ"],
        ["Z", "Ƶ"],
        ["a", "ⱥ"],
        ["b", "ƀ"],
        ["c", "ȼ"],
        ["d", "đ"],
        ["e", "ɇ"],
        ["g", "ǥ"],
        ["h", "ħ"],
        ["i", "ɨ"],
        ["j", "ɉ"],
        ["l", "ł"],
        ["o", "ø"],
        ["p", "ᵽ"],
        ["r", "ɍ"],
        ["t", "ŧ"],
        ["u", "ʉ"],
        ["y", "ɏ"],
        ["z", "ƶ"],
    ]),
    addBreve: new Map([
        ["A", "Ă"],
        ["E", "Ĕ"],
        ["G", "Ğ"],
        ["I", "Ĭ"],
        ["O", "Ŏ"],
        ["U", "Ŭ"],
        ["a", "ă"],
        ["e", "ĕ"],
        ["g", "ğ"],
        ["i", "ĭ"],
        ["o", "ŏ"],
        ["u", "ŭ"],
        ["À", "Ằ"],
        ["à", "ằ"],
    ]),
    addTilde: new Map([
        ["A", "Ã"],
        ["E", "Ẽ"],
        ["I", "Ĩ"],
        ["N", "Ñ"],
        ["O", "Õ"],
        ["U", "Ũ"],
        ["V", "Ṽ"],
        ["Y", "Ỹ"],
        ["a", "ã"],
        ["e", "ẽ"],
        ["i", "ĩ"],
        ["n", "ñ"],
        ["o", "õ"],
        ["u", "ũ"],
        ["v", "ṽ"],
        ["y", "ỹ"],
        ["Ê", "Ễ"],
        ["ê", "ễ"],
    ]),
    addMacron: new Map([
        ["A", "Ā"],
        ["E", "Ē"],
        ["G", "Ḡ"],
        ["I", "Ī"],
        ["O", "Ō"],
        ["U", "Ū"],
        ["Y", "Ȳ"],
        ["a", "ā"],
        ["e", "ē"],
        ["g", "ḡ"],
        ["i", "ī"],
        ["o", "ō"],
        ["u", "ū"],
        ["y", "ȳ"],
        ["È", "Ḕ"],
        ["É", "Ḗ"],
        ["è", "ḕ"],
        ["é", "ḗ"],
    ]),
    addCedilla: new Map([
        ["C", "Ç"],
        ["D", "Ḑ"],
        ["E", "Ȩ"],
        ["G", "Ģ"],
        ["H", "Ḩ"],
        ["K", "Ķ"],
        ["L", "Ļ"],
        ["N", "Ņ"],
        ["R", "Ŗ"],
        ["S", "Ş"],
        ["T", "Ţ"],
        ["c", "ç"],
        ["d", "ḑ"],
        ["e", "ȩ"],
        ["g", "ģ"],
        ["h", "ḩ"],
        ["k", "ķ"],
        ["l", "ļ"],
        ["n", "ņ"],
        ["r", "ŗ"],
        ["s", "ş"],
        ["t", "ţ"],
    ]),
    addOverring: new Map([
        ["A", "Å"],
        ["U", "Ů"],
        ["a", "å"],
        ["u", "ů"],
        ["w", "ẘ"],
        ["y", "ẙ"],
    ]),
    toGreek: new Map([
        ["A", "α"],
        ["D", "Δ"],
        ["F", "Φ"],
        ["G", "Γ"],
        ["J", "Θ"],
        ["L", "Λ"],
        ["P", "Π"],
        ["Q", "Χ"],
        ["R", "Ρ"],
        ["S", "Σ"],
        ["U", "Υ"],
        ["W", "Ω"],
        ["X", "Ξ"],
        ["Y", "Ψ"],
        ["b", "β"],
        ["d", "δ"],
        ["e", "ε"],
        ["f", "φ"],
        ["g", "γ"],
        ["h", "η"],
        ["i", "ι"],
        ["j", "θ"],
        ["k", "κ"],
        ["l", "λ"],
        ["m", "μ"],
        ["n", "ν"],
        ["p", "π"],
        ["q", "χ"],
        ["r", "ρ"],
        ["s", "σ"],
        ["t", "τ"],
        ["u", "υ"],
        ["w", "ω"],
        ["x", "ξ"],
        ["y", "ψ"],
        ["z", "ζ"],
    ]),
    addIotasub: new Map([
        ["A", "Ą"],
        ["E", "Ę"],
        ["I", "Į"],
        ["O", "Ǫ"],
        ["U", "Ų"],
        ["a", "ą"],
        ["e", "ę"],
        ["i", "į"],
        ["o", "ǫ"],
        ["u", "ų"],
    ]),
};
