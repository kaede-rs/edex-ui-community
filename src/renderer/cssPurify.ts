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

// CSS named colors (CSS Color 4) plus the two keywords that
// are valid <color> values without being named colors. A bare
// alphabetic word is not enough: "notacolor" passed before and
// silently rendered as an invalid declaration.
const NAMED_COLORS = new Set(
    (
        "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown " +
        "burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan " +
        "darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid " +
        "darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet " +
        "deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro " +
        "ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki " +
        "lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow " +
        "lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray " +
        "lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine " +
        "mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise " +
        "mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab " +
        "orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru " +
        "pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen " +
        "seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle " +
        "tomato turquoise violet wheat white whitesmoke yellow yellowgreen transparent currentcolor"
    ).split(" ")
);

export const safeCssColor = ((value: unknown, fallback: string | undefined): string | undefined => {
    if (typeof value !== "string") return fallback;
    const trimmed = value.trim();
    // Hex colors are exactly 3, 4, 6 or 8 digits (#12345 and
    // #1234567 are not colors).
    if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) return trimmed;
    const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(0|1(?:\.0+)?|0?\.\d+)\s*)?\)$/.exec(
        trimmed
    );
    if (rgb) {
        // Components are 0-255; rgb(999,0,0) is invalid, not clamped input to trust.
        return [rgb[1], rgb[2], rgb[3]].every((component) => Number(component) <= 255) ? trimmed : fallback;
    }
    if (NAMED_COLORS.has(trimmed.toLowerCase())) return trimmed;
    return fallback;
}) as SafeCssColor;

export function safeFontName(value: unknown, fallback: string): string {
    return typeof value === "string" && /^[A-Za-z0-9 _-]{1,64}$/.test(value) ? value : fallback;
}

export function safeRgbComponent(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 255 ? n : fallback;
}

// color-scheme for the theme background (light_black): native
// form controls/scrollbars then render in the theme's own
// lightness instead of the UA default light. Unknown/named
// values default dark (every bundled theme but interstellar);
// injectCSS can still override per theme.
const LIGHT_NAMED = new Set(["white", "snow", "ivory", "beige", "whitesmoke", "lightgrey", "lightgray", "silver"]);
export function colorSchemeForBackground(value: unknown): "dark" | "light" {
    if (typeof value !== "string") return "dark";
    const trimmed = value.trim().toLowerCase();
    if (LIGHT_NAMED.has(trimmed)) return "light";
    let rgb: [number, number, number] | null = null;
    const hex = /^#([0-9a-f]{3,8})$/.exec(trimmed)?.[1];
    if (hex && (hex.length === 3 || hex.length === 4)) {
        rgb = [0, 1, 2].map((i) => parseInt((hex[i] as string).repeat(2), 16)) as [number, number, number];
    } else if (hex && (hex.length === 6 || hex.length === 8)) {
        rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
    } else {
        const fn = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(trimmed);
        if (fn) rgb = [Number(fn[1]), Number(fn[2]), Number(fn[3])];
    }
    if (!rgb) return "dark";
    const perceived = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
    return perceived > 0.6 ? "light" : "dark";
}
