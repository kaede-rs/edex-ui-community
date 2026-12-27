// Pure theme-CSS validation, split from context.ts so it is
// unit-testable without window side effects. context.ts
// publishes these as the window._purifyCSS/_safe* globals
// boot.ts reads.

export type SafeCssColor = {
    (value: unknown, fallback: string): string;
    (value: unknown, fallback: undefined): string | undefined;
    (value: unknown, fallback: string | undefined): string | undefined;
};

export function purifyCSS(str: unknown): string {
    if (typeof str === "undefined") return "";
    if (typeof str !== "string") {
        str = (str as { toString: () => string }).toString();
    }
    // Theme CSS must not break out of <style> or pull remote resources. Repeat until stable: one
    // pass can re-form a removed token from its halves ("<st<styleyle" -> "<style"). No "<"
    // survives: CSS has no "<" outside strings, and without it no </style> breakout re-forms.
    // Keywords match through CSS escapes (u\72l(, @\69mport, \75 rl() are the same tokens to
    // the CSS parser): each letter may be literal, backslash-escaped, or a hex escape with its
    // optional whitespace terminator.
    const keyword = (word: string): string =>
        [...word]
            .map((ch) => {
                const hex = ch.codePointAt(0)!.toString(16);
                return `(?:${ch}|\\\\${ch}|\\\\0{0,4}${hex}(?:\\r\\n|[ \\t\\n\\r\\f])?)`;
            })
            .join("");
    const importRule = new RegExp(`@${keyword("import")}(?:[^;]*;|[^;{}]*$)`, "gi");
    const urlFn = new RegExp(`${keyword("url")}\\s*\\([^)]*\\)`, "gi");
    const imageSetFn = new RegExp(`${keyword("image-set")}\\s*\\([^)]*\\)`, "gi");
    // image()/cross-fade() can wrap a url() the url pass already
    // emptied; element()/paint() reference live DOM/canvas.
    // All four are resource-bearing like url()/image-set().
    const imageFn = new RegExp(`${keyword("image")}\\s*\\([^)]*\\)`, "gi");
    const crossFadeFn = new RegExp(`${keyword("cross-fade")}\\s*\\([^)]*\\)`, "gi");
    const elementFn = new RegExp(`${keyword("element")}\\s*\\([^)]*\\)`, "gi");
    const paintFn = new RegExp(`${keyword("paint")}\\s*\\([^)]*\\)`, "gi");
    const expressionFn = new RegExp(`${keyword("expression")}\\s*\\([^)]*\\)`, "gi");
    const javascriptScheme = new RegExp(`${keyword("javascript")}\\s*:`, "gi");
    let purified = (str as string).replace(/</g, "");
    let previous: string;
    do {
        previous = purified;
        purified = purified
            .replace(importRule, "")
            .replace(urlFn, "")
            .replace(imageSetFn, "")
            .replace(imageFn, "")
            .replace(crossFadeFn, "")
            .replace(elementFn, "")
            .replace(paintFn, "")
            .replace(expressionFn, "")
            .replace(javascriptScheme, "");
    } while (purified !== previous);
    return purified;
}

export const safeCssColor = ((value: unknown, fallback: string | undefined): string | undefined => {
    if (typeof value !== "string") return fallback;
    const trimmed = value.trim();
    if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
    if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)$/.test(trimmed)) {
        return trimmed;
    }
    if (/^[a-zA-Z]{1,32}$/.test(trimmed)) return trimmed;
    return fallback;
}) as SafeCssColor;

export function safeFontName(value: unknown, fallback: string): string {
    return typeof value === "string" && /^[A-Za-z0-9 _-]{1,64}$/.test(value) ? value : fallback;
}

export function safeRgbComponent(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 255 ? n : fallback;
}
