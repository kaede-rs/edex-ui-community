// Terminal xterm palette, computed in main (`color` is ESM-only, injected via require(esm);
// renderer cannot require it). Faithful port of terminal.class.js validation/colorify (#483):
// "lighten(0.2)" steps parse to {func, arg}, "mix" takes the theme color first, invalid/no
// filter falls back to grayscale + 0.3 mix. Invalid themeColor throws (caller falls back to
// base colors); palette entries are never NaN. ColorInstance = the called `color` subset.
export interface ColorInstance {
    negate(amount?: number): ColorInstance;
    grayscale(amount?: number): ColorInstance;
    lighten(amount?: number): ColorInstance;
    darken(amount?: number): ColorInstance;
    saturate(amount?: number): ColorInstance;
    desaturate(amount?: number): ColorInstance;
    whiten(amount?: number): ColorInstance;
    blacken(amount?: number): ColorInstance;
    fade(amount?: number): ColorInstance;
    opaquer(amount?: number): ColorInstance;
    rotate(amount?: number): ColorInstance;
    mix(color: ColorInstance, weight?: number): ColorInstance;
    hex(): string;
}

export type ColorFactory = (value: string) => ColorInstance;

type ColorFilterMethod =
    | "negate"
    | "grayscale"
    | "lighten"
    | "darken"
    | "saturate"
    | "desaturate"
    | "whiten"
    | "blacken"
    | "fade"
    | "opaquer"
    | "rotate"
    | "mix";

interface ColorStep {
    func: ColorFilterMethod;
    arg: number[];
}

const TERMINAL_BASE_COLORS = {
    black: "#2e3436",
    red: "#cc0000",
    green: "#4e9a06",
    yellow: "#c4a000",
    blue: "#3465a4",
    magenta: "#75507b",
    cyan: "#06989a",
    white: "#d3d7cf",
    brightBlack: "#555753",
    brightRed: "#ef2929",
    brightGreen: "#8ae234",
    brightYellow: "#fce94f",
    brightBlue: "#729fcf",
    brightMagenta: "#ad7fa8",
    brightCyan: "#34e2e2",
    brightWhite: "#eeeeec",
};
export function computeTerminalColors(
    Color: ColorFactory,
    colorFilter: unknown,
    themeColor: unknown
): Record<keyof typeof TERMINAL_BASE_COLORS, string> {
    const themeMatch = typeof themeColor === "string" && /^rgb\((\d{1,3}), (\d{1,3}), (\d{1,3})\)$/.exec(themeColor);
    if (!themeMatch || themeMatch.slice(1).some((part) => Number(part) > 255)) {
        throw new Error("themeColor must be an rgb(r, g, b) string with components 0-255");
    }
    let doCustomFilter = false;
    let steps: ColorStep[] = [];
    if (Array.isArray(colorFilter) && colorFilter.length > 0 && colorFilter.length <= 16) {
        const parsed: (string | ColorStep)[] = colorFilter.slice();
        doCustomFilter = parsed.every((step, i, a) => {
            if (typeof step !== "string") return false;
            const func = step.slice(0, step.indexOf("("));
            switch (func) {
                case "negate":
                case "grayscale":
                    a[i] = { func, arg: [] };
                    return true;
                case "lighten":
                case "darken":
                case "saturate":
                case "desaturate":
                case "whiten":
                case "blacken":
                case "fade":
                case "opaquer":
                case "rotate":
                case "mix":
                    break;
                default:
                    return false;
            }
            const arg = step.slice(step.indexOf("(") + 1, step.indexOf(")"));
            // Number("") is 0 and typeof NaN is "number": both used to
            // pass here and poison the palette with NaN.
            const value = Number(arg);
            const inRange = func === "rotate" ? value >= -360 && value <= 360 : value >= 0 && value <= 1;
            if (arg.trim() !== "" && Number.isFinite(value) && inRange) {
                a[i] = { func, arg: [value] };
                return true;
            }
            return false;
        });
        // every() above replaced each entry it accepted; steps
        // is only read when doCustomFilter is true (all accepted).
        steps = parsed as ColorStep[];
    }
    let colorify: (base: string, target: string) => string;
    if (doCustomFilter) {
        colorify = (base, target) => {
            let newColor = Color(base);
            const targetColor = Color(target);
            for (const step of steps) {
                if (step.func === "mix") {
                    newColor = newColor.mix(targetColor, ...step.arg);
                } else {
                    newColor = newColor[step.func](...step.arg);
                }
            }
            return newColor.hex();
        };
    } else {
        colorify = (base, target) => Color(base).grayscale().mix(Color(target), 0.3).hex();
    }
    const out = {} as Record<keyof typeof TERMINAL_BASE_COLORS, string>;
    for (const [key, base] of Object.entries(TERMINAL_BASE_COLORS)) {
        out[key as keyof typeof TERMINAL_BASE_COLORS] = colorify(base, themeColor as string);
    }
    return out;
}
