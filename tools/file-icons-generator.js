// Generate file-icon resources from upstream clones under tools/file-icons/ (font-awesome,
// source, devopicons, mfixx, bytesize-icons, atom): file-icons.json (SVG data),
// file-icons-match.js (matcher tables), tests/fixtures/file-icons-rules.js (oracle, not shipped).
// Generated files are committed; no clone needed to build/test. Regenerate: bun
// tools/file-icons-generator.js. Importing only exposes render functions; generation is main-only.

import fs from "node:fs";
import path from "node:path";

// checkJs types (tsconfig includes tools/*.js): rules are
// [pattern, flags, icon] in priority order; a gate is
// [text, where] with where 0=anywhere, 1=prefix, 2=suffix.
/** @typedef {[string, string, string]} Rule */
/** @typedef {[string, number]} Gate */
/** @typedef {{ index: number, pat: string, flags: string, icon: string, gates: Gate[] | null }} RestRule */
/** @typedef {[string, number, string]} BucketEntry */
/** @typedef {Map<string, [number, string]>} ExactMap */
/** @typedef {Map<string, BucketEntry[]>} BucketMap */
/** @typedef {[Record<string, number>, number, Array<[number, number, number]>]} AutomatonNode */
/** @typedef {{ exactCS: ExactMap, exactCI: ExactMap, suffixByExtCS: BucketMap, suffixByExtCI: BucketMap, suffixNoDotCS: BucketMap, suffixNoDotCI: BucketMap, prefixByFirstCS: BucketMap, prefixByFirstCI: BucketMap, rest: RestRule[] }} RuleTables */

const __dirname = import.meta.dirname;
const repoRoot = path.join(__dirname, "..");

// String matches in the atom config are literal filename suffixes, not
// regexes: escape backslashes before dots so neither acts as regex syntax.
/** @param {string} literal @returns {RegExp} */
const suffixRegExp = (literal) => new RegExp(literal.replace(/\\/g, "\\\\").replace(/\./g, "\\.") + "$", "i");

// Icon SVG is inlined into renderer DOM (innerHTML), so a compromised upstream icon must
// not smuggle active content: drop script-capable elements (incl. SMIL animate/set, which
// can retarget href), and allowlist attributes + style declarations (paint/geometry only),
// so on* handlers however separated ("/onload=" is valid markup), accesskey/contenteditable/
// tabindex, references of any kind (id/href/url(), javascript:/data:/external, srcset) and
// layout CSS (position:fixed;inset:0 overlays) all fail closed instead of needing a
// denylist entry each. A <style> element is global once inlined, so only the shipped .stN
// class-selector rules survive it; any other selector could restyle the host page. The
// tokenizer respects quoted attribute values; untouched tags pass through byte-identical.
const SVG_DROP_ELEMENTS = new Set([
    "script",
    "foreignobject",
    "math",
    "annotation-xml",
    "iframe",
    "object",
    "embed",
    "form",
    "input",
    "button",
    "select",
    "textarea",
    "keygen",
    "link",
    "meta",
    "base",
    "frame",
    "frameset",
    "applet",
    "audio",
    "video",
    "source",
    "track",
    "handler",
    "listener",
    "animate",
    "animatetransform",
    "animatemotion",
    "animatecolor",
    "set",
    "discard",
]);
// Geometry/paint attributes only (lowercased names; viewBox etc.
// match case-insensitively and keep their original spelling).
// id and href/xlink:href are absent on purpose: inlined into the
// host DOM, an arbitrary id clobbers host ids and a fragment
// reference (<use href="#...">, fill="url(#...)") can only point
// at host elements once no icon-local id survives, so references
// drop with the ids (cssIsDangerous rejects every url()). The
// shipped set carries no id/href/url() at all. Everything else
// reference- or interaction-shaped (src, srcset, xml:base, on*,
// accesskey, tabindex, ...) likewise drops whatever its value.
const SVG_ALLOWED_ATTRS = new Set([
    "class",
    "clip-path",
    "clip-rule",
    "color",
    "cx",
    "cy",
    "d",
    "display",
    "fill",
    "fill-opacity",
    "fill-rule",
    "gradienttransform",
    "gradientunits",
    "height",
    "maskcontentunits",
    "maskunits",
    "offset",
    "opacity",
    "patterntransform",
    "patternunits",
    "points",
    "preserveaspectratio",
    "r",
    "rx",
    "ry",
    "spreadmethod",
    "stop-color",
    "stop-opacity",
    "stroke",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-opacity",
    "stroke-width",
    "style",
    "transform",
    "type",
    "viewbox",
    "visibility",
    "width",
    "x",
    "x1",
    "x2",
    "xmlns",
    "xmlns:xlink",
    "y",
    "y1",
    "y2",
]);
// Paint-only style declarations: no position/inset/width/z-index
// or other layout property can turn an icon into an overlay.
// display/visibility stay (shipped icons hide subpaths with
// display:none); they cannot move or resize anything.
const SVG_ALLOWED_STYLE_PROPS = new Set([
    "clip-rule",
    "color",
    "display",
    "fill",
    "fill-opacity",
    "fill-rule",
    "opacity",
    "stop-color",
    "stop-opacity",
    "stroke",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-opacity",
    "stroke-width",
    "visibility",
]);

// Out-of-range numeric references decode to U+FFFD in browsers;
// fromCodePoint would throw RangeError on them instead.
/** @param {number} n @returns {string} */
const codePointOrReplacement = (n) => (n <= 0x10ffff ? String.fromCodePoint(n) : "\uFFFD");

/** @param {string} value @returns {string} */
function decodeEntitiesForCheck(value) {
    return value
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => codePointOrReplacement(Number.parseInt(hex, 16)))
        .replace(/&#(\d+);?/g, (_, dec) => codePointOrReplacement(Number.parseInt(dec, 10)))
        .replace(
            /&(colon|tab|newline|lpar|rpar|quot|apos|sol|bsol|semi|comma|equals);/gi,
            (_, name) =>
                /** @type {Record<string, string>} */ ({
                    colon: ":",
                    tab: "\t",
                    newline: "\n",
                    lpar: "(",
                    rpar: ")",
                    quot: '"',
                    apos: "'",
                    sol: "/",
                    bsol: "\\",
                    semi: ";",
                    comma: ",",
                    equals: "=",
                })[name.toLowerCase()] ?? ""
        );
}

/** @param {string} css @returns {boolean} */
function cssIsDangerous(css) {
    // Judge the CSS the browser will see: attribute values are
    // entity-decoded before CSS parsing ("url&#40;https://..." is
    // a url() token there), and CSS escapes decode inside CSS
    // ("@\69mport" and "u\72l(" are the same constructs).
    const decoded = decodeEntitiesForCheck(css)
        .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex) => codePointOrReplacement(Number.parseInt(hex, 16)))
        .replace(/\\(.)/g, "$1");
    if (/@import|expression\s*\(|javascript:|vbscript:|-moz-binding|behavior\s*:/i.test(decoded)) return true;
    // image-set()/cross-fade() take bare string URLs, no url()
    // token for the check below to vet; icons never need either.
    if (/(?:image-set|cross-fade)\(/i.test(decoded)) return true;
    // Every url() drops, fragment ones included: no icon-local
    // id survives sanitizing, so url(#...) can only reference a
    // host element (paint server, clip path) by id.
    return /url\(/i.test(decoded);
}

// Split a declaration block on top-level ";" only: a ";" inside
// url()/quotes/comments does not end a declaration in CSS either.
/** @param {string} css @returns {string[]} */
function splitDeclarations(css) {
    /** @type {string[]} */
    const decls = [];
    let cur = "";
    let depth = 0;
    let quote = "";
    for (let i = 0; i < css.length; i++) {
        const c = css[i];
        if (quote) {
            cur += c;
            if (c === quote && css[i - 1] !== "\\") quote = "";
            continue;
        }
        if (c === "/" && css[i + 1] === "*") {
            const end = css.indexOf("*/", i + 2);
            if (end === -1) break;
            cur += css.slice(i, end + 2);
            i = end + 1;
            continue;
        }
        if (c === '"' || c === "'") quote = c;
        else if (c === "(") depth++;
        else if (c === ")") depth = Math.max(0, depth - 1);
        else if (c === ";" && depth === 0) {
            decls.push(cur);
            cur = "";
            continue;
        }
        cur += c;
    }
    decls.push(cur);
    return decls.map((decl) => decl.trim()).filter(Boolean);
}

// Keep only allowlisted paint declarations, verbatim. The
// property must be spelled plainly (f\69ll, &#102;ill and
// commented spellings drop: fail closed, shipped set is plain),
// so the name judged here is the name the browser parses.
/** @param {string} css @returns {{ kept: string[], dropped: boolean }} */
function cleanDeclarations(css) {
    /** @type {string[]} */
    const kept = [];
    let dropped = false;
    for (const decl of splitDeclarations(css)) {
        const colon = decl.indexOf(":");
        const prop = colon === -1 ? "" : decl.slice(0, colon).trim().toLowerCase();
        const value = colon === -1 ? "" : decl.slice(colon + 1).trim();
        if (!/^[a-z-]+$/.test(prop) || !SVG_ALLOWED_STYLE_PROPS.has(prop) || !value || cssIsDangerous(value)) {
            dropped = true;
            continue;
        }
        kept.push(decl);
    }
    return { kept, dropped };
}

/** @param {string} css @returns {string} */
function cleanStyleText(css) {
    // Inlined <style> is document-global: only .stN class-selector
    // rules (the shipped icons' fill/stroke rules, incl. comma
    // lists) may survive. Element/*/#id/host-class selectors and
    // at-rules (@media/@keyframes/@font-face/...) could restyle or
    // overlay the host page, and partial CSS surgery to strip just
    // those rules is bypass-prone, so a non-conforming or dangerous
    // block drops whole. Escaped/commented selector spellings fail
    // the allowlist and drop too (fail closed; shipped set is plain).
    // Declarations inside a surviving rule are still allowlisted:
    // .st0{position:fixed;inset:0} would overlay via the icon's
    // own class, selector check notwithstanding.
    if (cssIsDangerous(css)) return "";
    if (!/^\s*(?:\.st\d+\s*(?:,\s*\.st\d+\s*)*\{[^{}]*\}\s*)+$/.test(css)) return "";
    let changed = false;
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => {
        const { kept, dropped } = cleanDeclarations(body ?? "");
        if (!dropped) return `${selector}{${body}}`;
        changed = true;
        return `${(selector ?? "").trim()}{${kept.join(";")}}`;
    });
    return changed ? rules.join("") : css;
}

// Returns the attribute text to keep (raw, or rewritten for a
// filtered class/style), or null to drop the attribute.
/** @param {RegExpMatchArray} attr @returns {string | null} */
function cleanSvgAttr(attr) {
    const [raw, name, doubleQuoted, singleQuoted, unquoted] = attr;
    if (raw === undefined || name === undefined) return null;
    const lower = name.toLowerCase();
    if (!SVG_ALLOWED_ATTRS.has(lower)) return null;
    const value = doubleQuoted ?? singleQuoted ?? unquoted;
    if (value === undefined) return raw;
    // eslint-disable-next-line no-control-regex -- stripping controls is the point
    const decoded = decodeEntitiesForCheck(value).replace(/[\u0000-\u0020\u007f]/g, "");
    if (/^(?:javascript|vbscript|data:text\/html)/i.test(decoded)) return null;
    // Any attribute can carry a CSS value (fill/clip-path paint
    // servers, ...), and the dangerous spellings hide behind
    // entities/CSS escapes a raw "url(" trigger would miss
    // (fill="url&#40;..." / fill="u\72l(..."), so judge every
    // value; benign icon attributes contain none of the constructs.
    // style= is judged per declaration below instead, so one
    // dangerous declaration drops alone, like a layout property.
    if (lower !== "style" && cssIsDangerous(value)) return null;
    if (lower === "class") {
        // Only the icon sets' own class shapes survive: a host
        // class name (e.g. a modal/overlay class) would restyle
        // the icon element with host layout rules.
        const tokens = value.split(/\s+/).filter(Boolean);
        const kept = tokens.filter((token) => /^(?:st\d+|cls-\d+)$/.test(token));
        if (kept.length === tokens.length) return raw;
        return kept.length ? `class="${kept.join(" ")}"` : null;
    }
    if (lower === "style") {
        const { kept, dropped } = cleanDeclarations(value);
        if (!dropped) return raw;
        if (!kept.length) return null;
        const escaped = kept.join(";").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
        return `style="${escaped}"`;
    }
    return raw;
}

/** @param {string} svg @returns {string} */
export function sanitizeSvg(svg) {
    let out = "";
    let dropName = "";
    let dropDepth = 0;
    let inStyle = false;
    const token =
        /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\/?([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|[^<]+|</g;
    for (const match of svg.matchAll(token)) {
        const [raw, cdata, name, attrText, selfClose] = match;
        if (raw === undefined) continue;
        if (cdata !== undefined) {
            // CDATA is unwrapped into <style> text: a "<" inside
            // (</style><img onerror>) would break out of the style
            // element in the DOM, so such a block is dropped whole.
            if (!dropDepth && inStyle && !cdata.includes("<")) out += cleanStyleText(cdata);
            continue;
        }
        if (name === undefined) {
            if (dropDepth) continue;
            // Well-formed comments pass through (shipped icons carry
            // license attribution in them). Abrupt closings do not:
            // "<!-->" and "<!--->" end the comment in the DOM, and
            // "--!>" ends it early, so a token the regex reads as
            // one comment could smuggle markup past this pass.
            // Anything whose body holds "--" or "<" is dropped.
            if (raw.startsWith("<!--")) {
                const body = raw.slice(4, -3);
                if (!body.includes("--") && !body.includes("<")) out += raw;
                continue;
            }
            out += inStyle ? cleanStyleText(raw) : raw;
            continue;
        }
        const lower = name.toLowerCase();
        const closing = raw.startsWith("</");
        if (dropDepth) {
            if (lower === dropName) {
                if (closing) dropDepth--;
                else if (!selfClose) dropDepth++;
            }
            continue;
        }
        if (SVG_DROP_ELEMENTS.has(lower)) {
            if (!closing && !selfClose) {
                dropName = lower;
                dropDepth = 1;
            }
            continue;
        }
        if (lower === "style") inStyle = !closing && !selfClose;
        if (closing) {
            out += raw;
            continue;
        }
        const attrs = [...(attrText ?? "").matchAll(/([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g)];
        const kept = attrs.map(cleanSvgAttr).filter((attr) => attr !== null);
        const unchanged = kept.length === attrs.length && kept.every((attr, i) => attr === attrs[i]?.[0]);
        out += unchanged ? raw : `<${name}${kept.map((attr) => ` ${attr}`).join("")}${selfClose ? "/>" : ">"}`;
    }
    return out;
}

// Matcher logic owned here, emitted into file-icons-match.js by renderMatchScript; do not
// hand-edit the generated file. Semantics = sequential regex scan (rule order = priority),
// pinned by the parity oracle in matchIcon.test. Literal-expanding rules index by exact name/
// suffix-by-extension/prefix; remaining regexes run gated by an Aho-Corasick automaton over
// required-literal gates (positional start/end). Winner = smallest rule index among table and
// gated hits. Pure render: same rules, byte-identical output.
// Measured (Bun 1.5, 20-name mix, best of 5): 1.07us/name vs 92us sequential over 2408 rules
// (~86x); 20000-entry matchIcons drops ~1.8s to ~21ms. Complexity accepted for that rare
// 20,000-entry listing cap — a normal listing is a few ms either way — so if the cap or
// rule set shrinks, retreat to the sequential scan and delete the generated tables.

// Expand a regex subset to literal strings: literals, escapes, small classes, groups/alternation,
// bounded quantifiers. Null for anything else (.*, [^..], backrefs, \w), staying a real regex.
// Caps bound table size only: a rule past a cap stays gated, semantics never change.
const MAX_EXPANDED_VARIANTS = 128;
const MAX_QUANTIFIER_LEVEL = 64;
/** @param {string} pat @returns {string[] | null} */
function expandLiteral(pat) {
    let i = 0;
    /** @param {string | undefined} stop @returns {string[] | null} */
    function parseAlt(stop) {
        const done = [];
        let cur = [""];
        while (i < pat.length && pat[i] !== stop) {
            if (pat[i] === "|") {
                i++;
                done.push(...cur);
                cur = [""];
                continue;
            }
            const atom = parseAtom();
            if (atom === null) return null;
            let variants;
            const quant = pat[i];
            if (quant === "?") {
                i++;
                variants = ["", ...atom];
            } else if (quant === "*" || quant === "+") {
                i++;
                if (!(atom.length === 1 && atom[0] === "")) return null;
                variants = [""];
            } else if (quant === "{") {
                const m = pat.slice(i).match(/^\{(\d+)(?:,(\d*))?\}/);
                if (!m) return null;
                i += m[0].length;
                const min = Number(m[1]);
                const max = m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]);
                if (max > 3 || atom.length > 4) return null;
                variants = [];
                let level = [""];
                for (let k = 0; k <= max; k++) {
                    if (k >= min) variants.push(...level);
                    level = level.flatMap((c) => atom.map((a) => c + a));
                    if (level.length > MAX_QUANTIFIER_LEVEL) return null;
                }
            } else {
                variants = atom;
            }
            const next = [];
            for (const a of cur) {
                for (const v of variants) {
                    next.push(a + v);
                    if (next.length > MAX_EXPANDED_VARIANTS) return null;
                }
            }
            cur = next;
        }
        return [...done, ...cur];
    }
    /** @returns {string[] | null} */
    function parseAtom() {
        const c = pat[i];
        if (c === "(") {
            i++;
            if (pat.startsWith("?:", i)) i += 2;
            else if (pat[i] === "?") return null;
            const inner = parseAlt(")");
            if (inner === null || pat[i] !== ")") return null;
            i++;
            return inner;
        }
        if (c === "[") {
            let j = i + 1;
            if (pat[j] === "^") return null;
            /** @type {string[]} */
            const chars = [];
            if (pat[j] === "]") {
                chars.push("]");
                j++;
            }
            while (j < pat.length && pat[j] !== "]") {
                if (pat[j] === "\\") {
                    const n = pat[j + 1];
                    if (n === undefined || "dwsDWSbB".includes(n)) return null;
                    chars.push(n);
                    j += 2;
                } else if (pat[j + 1] === "-" && pat[j + 2] && pat[j + 2] !== "]") {
                    const a = (pat[j] ?? "").charCodeAt(0);
                    const b = (pat[j + 2] ?? "").charCodeAt(0);
                    if (b - a > 10 || b < a) return null;
                    for (let k = a; k <= b; k++) chars.push(String.fromCharCode(k));
                    j += 3;
                } else {
                    chars.push(pat[j] ?? "");
                    j++;
                }
                if (chars.length > 16) return null;
            }
            if (pat[j] !== "]") return null;
            i = j + 1;
            return chars;
        }
        if (c === "\\") {
            const n = pat[i + 1];
            if (n === undefined) return null;
            i += 2;
            if (n === "d") return "0123456789".split("");
            if (n === "s") return [" ", "\t"];
            /** @type {Record<string, string>} */
            const ctrl = { r: "\r", n: "\n", t: "\t", f: "\f", v: "\v", 0: "\0" };
            if (ctrl[n]) return [ctrl[n]];
            if (/[A-Za-z0-9]/.test(n)) return null;
            return [n];
        }
        if (c === undefined || ".^$*+?{}|()".includes(c)) return null;
        i++;
        return [c];
    }
    const out = parseAlt(undefined);
    return i === pat.length ? out : null;
}

// Split on top-level alternation only.
/** @param {string} pat @returns {string[]} */
function splitTopAlt(pat) {
    /** @type {string[]} */
    const parts = [];
    let depth = 0;
    let cur = "";
    for (let i = 0; i < pat.length; i++) {
        const c = pat[i];
        if (c === "\\") {
            cur += c + (pat[i + 1] ?? "");
            i++;
            continue;
        }
        if (c === "[") {
            let j = i;
            while (j < pat.length && pat[j] !== "]") j++;
            cur += pat.slice(i, j + 1);
            i = j;
            continue;
        }
        if (c === "(") depth++;
        if (c === ")") depth--;
        if (c === "|" && depth === 0) {
            parts.push(cur);
            cur = "";
            continue;
        }
        cur += c;
    }
    parts.push(cur);
    return parts;
}

// Gates match the lowercased name. Folding is a sound necessary condition only for ASCII (and
// non-context-sensitive folds when case-insensitive): a case-sensitive non-ASCII gate or
// sigma/dotted-I folding could miss a real match, so those rules stay ungated.
/** @param {string} text @param {boolean} ci @returns {string | null} */
function foldGate(text, ci) {
    if (/[Σσςİı]/.test(text)) return null;
    if (!ci && [...text].some((ch) => ch.charCodeAt(0) > 127)) return null;
    return text.toLowerCase();
}

// Top-level literal runs (required text) with their offsets, so a
// run touching the pattern start/end can gate positionally.
/** @param {string} pat @returns {Array<{ text: string, start: number, end: number }>} */
function literalRuns(pat) {
    /** @type {Array<{ text: string, start: number, end: number }>} */
    const runs = [];
    let run = "";
    let runStart = 0;
    let depth = 0;
    /** @param {number} endIdx */
    const flush = (endIdx) => {
        if (run) runs.push({ text: run, start: runStart, end: endIdx });
        run = "";
    };
    for (let i = 0; i < pat.length; i++) {
        const c = pat[i] ?? "";
        if (c === "\\") {
            const n = pat[i + 1];
            if (depth === 0 && n && !"dwsDWSbB123456789".includes(n)) {
                if (!run) runStart = i;
                run += n;
            } else flush(i);
            i++;
            continue;
        }
        if (c === "(") {
            if (depth === 0) flush(i);
            depth++;
            continue;
        }
        if (c === ")") {
            depth--;
            continue;
        }
        if (c === "[") {
            if (depth === 0) flush(i);
            while (i < pat.length && pat[i] !== "]") i++;
            continue;
        }
        if (depth > 0) continue;
        if (c === "?" || c === "*") {
            // The quantified char is optional; the run before it
            // is still required but no longer touches the edge.
            run = run.slice(0, -1);
            flush(i);
            continue;
        }
        if (".^$+{}|".includes(c)) {
            flush(i);
            continue;
        }
        if (!run) runStart = i;
        run += c;
    }
    flush(pat.length);
    return runs;
}

// Gate: [text, where], where 0 = anywhere, 1 = name prefix,
// 2 = name suffix. A regex is a candidate only if at least one
// of its gates occurs in the (lowercased) name at that position.
/** @param {string} pat @param {boolean} ci @returns {Gate | null} */
function runGate(pat, ci) {
    /** @type {Gate | null} */
    let best = null;
    let bestScore = 0;
    for (const r of literalRuns(pat)) {
        if (r.text.length < 2) continue;
        const folded = foldGate(r.text, ci);
        if (folded === null) continue;
        const atStart = r.start === 0 || (r.start === 1 && pat[0] === "^");
        const atEnd = r.end === pat.length || (r.end === pat.length - 1 && pat.endsWith("$"));
        const where = atStart && pat.startsWith("^") ? 1 : atEnd && pat.endsWith("$") ? 2 : 0;
        const score = r.text.length + (where ? 2 : 0);
        if (score > bestScore) {
            bestScore = score;
            best = [folded, where];
        }
    }
    return best;
}

// A required top-level group whose alternatives each expand to
// literals (or carry a literal run) gates on any alternative.
/** @param {string} pat @param {boolean} ci @returns {Gate[] | null} */
function groupAltGates(pat, ci) {
    for (let i = 0; i < pat.length; i++) {
        const c = pat[i];
        if (c === "\\") {
            i++;
            continue;
        }
        if (c === "[") {
            while (i < pat.length && pat[i] !== "]") i++;
            continue;
        }
        if (c === "(") {
            let j = i;
            let d = 0;
            for (; j < pat.length; j++) {
                if (pat[j] === "\\") {
                    j++;
                    continue;
                }
                if (pat[j] === "[") {
                    while (j < pat.length && pat[j] !== "]") j++;
                    continue;
                }
                if (pat[j] === "(") d++;
                if (pat[j] === ")") {
                    d--;
                    if (d === 0) break;
                }
            }
            const after = pat[j + 1];
            let body = pat.slice(i + 1, j);
            if (body.startsWith("?:")) body = body.slice(2);
            if (after !== "?" && after !== "*" && !body.startsWith("?")) {
                const groupAtStart = i === 0 || (i === 1 && pat[0] === "^");
                const groupAtEnd = j === pat.length - 1 || (j === pat.length - 2 && pat.endsWith("$"));
                /** @type {Gate[]} */
                /** @type {Gate[]} */
                const gates = [];
                let ok = true;
                for (const alt of splitTopAlt(body)) {
                    const lits = expandLiteral(alt);
                    if (lits && lits.length && lits.every((l) => l.length >= 2)) {
                        const where = groupAtStart && pat.startsWith("^") ? 1 : groupAtEnd && pat.endsWith("$") ? 2 : 0;
                        for (const lit of lits) {
                            const folded = foldGate(lit, ci);
                            if (folded === null) {
                                ok = false;
                                break;
                            }
                            gates.push([folded, where]);
                        }
                        if (!ok) break;
                        continue;
                    }
                    const gate = runGate(alt, ci);
                    if (!gate) {
                        ok = false;
                        break;
                    }
                    // A run inside an alternative is only known to
                    // occur somewhere in the name.
                    gates.push([gate[0], 0]);
                }
                if (ok && gates.length) return gates;
            }
            i = j;
        }
    }
    return null;
}

/** @param {string} pat @param {boolean} ci @returns {Gate[] | null} */
function branchGates(pat, ci) {
    let body = pat;
    let anchorStart = false;
    let anchorEnd = false;
    if (body.startsWith("^")) {
        anchorStart = true;
        body = body.slice(1);
    }
    if (body.endsWith("$") && !body.endsWith("\\$")) {
        anchorEnd = true;
        body = body.slice(0, -1);
    }
    if (splitTopAlt(body).length === 1) {
        const lits = expandLiteral(body);
        if (lits && lits.length && lits.length <= 32 && lits.every((l) => l.length >= 2)) {
            const where = anchorStart ? 1 : anchorEnd ? 2 : 0;
            /** @type {Gate[]} */
            const gates = [];
            let ok = true;
            for (const lit of lits) {
                const folded = foldGate(lit, ci);
                if (folded === null) {
                    ok = false;
                    break;
                }
                gates.push([folded, where]);
            }
            if (ok) return gates;
        }
    }
    const run = runGate(pat, ci);
    if (run && run[0].length >= 4) return [run];
    const group = groupAltGates(pat, ci);
    if (group) return group;
    return run ? [run] : null;
}

// Null = ungated (always a candidate; only a handful of rules).
/** @param {string} pat @param {boolean} ci @returns {Gate[] | null} */
function gatesFor(pat, ci) {
    const branches = splitTopAlt(pat);
    if (branches.length === 1) return branchGates(pat, ci);
    /** @type {Gate[]} */
    const gates = [];
    for (const branch of branches) {
        const branchGateList = branchGates(branch, ci);
        if (!branchGateList) return null;
        gates.push(...branchGateList);
    }
    return gates;
}

// Classify rules into tables + gated regexes. Suffix literals bucket by extension (after last
// dot): a name ending in the literal necessarily has it. Dotless suffixes bucket by last char.
/** @param {Rule[]} rules @returns {RuleTables} */
function classifyRules(rules) {
    /** @type {ExactMap} */
    const exactCS = new Map();
    /** @type {ExactMap} */
    const exactCI = new Map();
    /** @type {BucketMap} */
    const suffixByExtCS = new Map();
    /** @type {BucketMap} */
    const suffixByExtCI = new Map();
    /** @type {BucketMap} */
    const suffixNoDotCS = new Map();
    /** @type {BucketMap} */
    const suffixNoDotCI = new Map();
    /** @type {BucketMap} */
    const prefixByFirstCS = new Map();
    /** @type {BucketMap} */
    const prefixByFirstCI = new Map();
    /** @type {RestRule[]} */
    const rest = [];
    /** @param {ExactMap} map @param {string} key @param {number} index @param {string} icon */
    const putExact = (map, key, index, icon) => {
        const current = map.get(key);
        if (!current || index < (current[0] ?? Infinity)) map.set(key, [index, icon]);
    };
    /** @param {BucketMap} map @param {string} key @param {BucketEntry} entry */
    const pushBucket = (map, key, entry) => {
        let bucket = map.get(key);
        if (!bucket) map.set(key, (bucket = []));
        bucket.push(entry);
    };
    rules.forEach(([pat, flags, icon], index) => {
        const ci = flags.includes("i");
        let body = pat;
        let anchorStart = false;
        let anchorEnd = false;
        if (body.startsWith("^")) {
            anchorStart = true;
            body = body.slice(1);
        }
        if (body.endsWith("$") && !body.endsWith("\\$")) {
            anchorEnd = true;
            body = body.slice(0, -1);
        }
        // A top-level alternation anchors each branch separately
        // (e.g. ^(Dockerfile)|\.dockerfile$), so it cannot be
        // flattened into one table kind.
        const topAlt = splitTopAlt(body).length > 1;
        const literals =
            !topAlt && (anchorStart || anchorEnd) && !body.includes("^") && !body.includes("$")
                ? expandLiteral(body)
                : null;
        if (!literals || literals.some((lit) => lit.length === 0 && !anchorStart)) {
            rest.push({ index, pat, flags: flags.replace("g", ""), icon, gates: gatesFor(pat, ci) });
            return;
        }
        for (const lit of literals) {
            const key = ci ? lit.toLowerCase() : lit;
            if (anchorStart && anchorEnd) {
                putExact(ci ? exactCI : exactCS, key, index, icon);
            } else if (anchorEnd) {
                const dot = key.lastIndexOf(".");
                if (dot === -1)
                    pushBucket(ci ? suffixNoDotCI : suffixNoDotCS, key[key.length - 1] ?? "", [key, index, icon]);
                else pushBucket(ci ? suffixByExtCI : suffixByExtCS, key.slice(dot + 1), [key, index, icon]);
            } else {
                pushBucket(ci ? prefixByFirstCI : prefixByFirstCS, key[0] ?? "", [key, index, icon]);
            }
        }
    });
    return {
        exactCS,
        exactCI,
        suffixByExtCS,
        suffixByExtCI,
        suffixNoDotCS,
        suffixNoDotCI,
        prefixByFirstCS,
        prefixByFirstCI,
        rest,
    };
}

// Aho-Corasick over gate texts (code-unit transitions, matching
// the runtime scan). Node: [transitions, failLink, outputs],
// output: [restPosition, gateLength, where].
/** @param {RestRule[]} rest @returns {AutomatonNode[]} */
function buildGateAutomaton(rest) {
    /** @type {AutomatonNode[]} */
    const nodes = [[{}, 0, []]];
    rest.forEach((rule, pos) => {
        if (!rule.gates) return;
        for (const [gate, where] of rule.gates) {
            let v = 0;
            for (let i = 0; i < gate.length; i++) {
                const ch = gate[i];
                const node = nodes[v];
                if (!node || ch === undefined) break;
                let next = node[0][ch];
                if (next === undefined) {
                    next = nodes.length;
                    node[0][ch] = next;
                    nodes.push([{}, 0, []]);
                }
                v = next;
            }
            nodes[v]?.[2].push([pos, gate.length, where]);
        }
    });
    /** @type {number[]} */
    const queue = [];
    const root = nodes[0];
    if (root) for (const v of Object.values(root[0])) queue.push(v);
    while (queue.length) {
        const v = queue.shift();
        if (v === undefined) break;
        const node = nodes[v];
        if (!node) continue;
        for (const [ch, u] of Object.entries(node[0])) {
            let f = node[1];
            while (f && nodes[f]?.[0][ch] === undefined) f = nodes[f]?.[1] ?? 0;
            const uNode = nodes[u];
            if (!uNode) continue;
            uNode[1] = nodes[f]?.[0][ch] ?? 0;
            uNode[2].push(...(nodes[uNode[1]]?.[2] ?? []));
            queue.push(u);
        }
    }
    return nodes;
}

// The matchIcon runtime emitted into the generated file. Kept as
// a template so regeneration reproduces it verbatim; it reads
// only the tables above it in the generated file.
const MATCH_ICON_RUNTIME = `
const restRegex = restRules.map(([index, pat, flags, icon]) => [index, new RegExp(pat, flags), icon]);
const seenRest = new Int32Array(restRegex.length);
let seenStamp = 0;

// Bucket entries are [key, ruleIndex, icon]; the smallest rule
// index wins, matching the sequential scan's priority.
function considerBucket(bucket, name, suffix, best) {
    if (!bucket) return best;
    for (let i = 0; i < bucket.length; i++) {
        const entry = bucket[i];
        if (entry[1] < best[0] && (suffix ? name.endsWith(entry[0]) : name.startsWith(entry[0]))) {
            best[0] = entry[1];
            best[1] = entry[2];
        }
    }
    return best;
}

function matchIcon(filename) {
    const best = [Infinity, undefined];
    const exactHit = exactCS.get(filename);
    if (exactHit) {
        best[0] = exactHit[0];
        best[1] = exactHit[1];
    }
    const lower = filename.toLowerCase();
    const exactHitCI = exactCI.get(lower);
    if (exactHitCI && exactHitCI[0] < best[0]) {
        best[0] = exactHitCI[0];
        best[1] = exactHitCI[1];
    }
    const dot = filename.lastIndexOf(".");
    if (dot !== -1) {
        const ext = filename.slice(dot + 1);
        considerBucket(suffixByExtCS.get(ext), filename, true, best);
        considerBucket(suffixByExtCI.get(lower === filename ? ext : lower.slice(dot + 1)), lower, true, best);
    }
    considerBucket(suffixNoDotCS.get(filename[filename.length - 1]), filename, true, best);
    considerBucket(suffixNoDotCI.get(lower[lower.length - 1]), lower, true, best);
    considerBucket(prefixByFirstCS.get(filename[0] ?? ""), filename, false, best);
    considerBucket(prefixByFirstCI.get(lower[0] ?? ""), lower, false, best);
    // Gated regexes: one automaton scan over the lowercased name
    // collects candidates; ungated rules are always candidates.
    // Candidates run in rule order and stop at the table winner.
    if (++seenStamp === 2147483647) {
        seenRest.fill(0);
        seenStamp = 1;
    }
    const candidates = [...ungatedRest];
    let node = 0;
    for (let i = 0; i < lower.length; i++) {
        const ch = lower[i];
        let transitions = gateAutomaton[node][0];
        while (node && transitions[ch] === undefined) {
            node = gateAutomaton[node][1];
            transitions = gateAutomaton[node][0];
        }
        node = transitions[ch] ?? 0;
        const outputs = gateAutomaton[node][2];
        for (let j = 0; j < outputs.length; j++) {
            const output = outputs[j];
            if (output[2] === 2 && i !== lower.length - 1) continue;
            if (output[2] === 1 && i - output[1] + 1 !== 0) continue;
            if (seenRest[output[0]] !== seenStamp) {
                seenRest[output[0]] = seenStamp;
                candidates.push(output[0]);
            }
        }
    }
    // Insertion sort: candidate lists are a handful of entries,
    // and this avoids a comparator callback per comparison.
    for (let i = 1; i < candidates.length; i++) {
        const value = candidates[i];
        let j = i - 1;
        while (j >= 0 && candidates[j] > value) {
            candidates[j + 1] = candidates[j];
            j--;
        }
        candidates[j + 1] = value;
    }
    for (let i = 0; i < candidates.length; i++) {
        const rule = restRegex[candidates[i]];
        if (rule[0] >= best[0]) break;
        if (rule[1].test(filename)) return rule[2];
    }
    return best[1];
}
export default matchIcon;
`;

// Render file-icons-match.js from rules ([pattern, flags, icon], priority order). Pure:
// byte-identical regeneration, checkable without upstream clones. Raw rules (~90KB) are not
// emitted — the shipped matcher never reads them; they live in the test fixture for the oracle.
/** @param {Rule[]} rules @returns {string} */
export function renderMatchScript(rules) {
    const tables = classifyRules(rules);
    const automaton = buildGateAutomaton(tables.rest);
    const ungatedRest = tables.rest.map((rule, pos) => (rule.gates ? -1 : pos)).filter((pos) => pos >= 0);
    /** @param {Map<string, unknown>} map @returns {string} */
    const mapLiteral = (map) => `new Map(${JSON.stringify([...map])})`;
    const lines = [
        "// Script-generated matcher (see header); typed surface is",
        "// file-icons-match.d.ts, contract pinned by unit tests.",
        "/*",
        " * Thanks everyone for pointing out this is probably on of the ugliest source code files on GitHub",
        " * This is script-generated code, however, so it might disqualify",
        " * See tools/file-icons-generator.js in the git tree: it owns",
        " * the matcher logic and emits this file (precomputed lookup",
        " * tables + gate automaton + runtime). Do not hand-edit;",
        " * regenerating from the same rules is byte-identical, and",
        " * parity with the sequential regex scan is pinned in",
        " * tests/unit/matchIcon.test.mjs (naive oracle over the raw",
        " * rules in tests/fixtures/file-icons-rules.js).",
        " */",
        `const exactCS = ${mapLiteral(tables.exactCS)};`,
        `const exactCI = ${mapLiteral(tables.exactCI)};`,
        `const suffixByExtCS = ${mapLiteral(tables.suffixByExtCS)};`,
        `const suffixByExtCI = ${mapLiteral(tables.suffixByExtCI)};`,
        `const suffixNoDotCS = ${mapLiteral(tables.suffixNoDotCS)};`,
        `const suffixNoDotCI = ${mapLiteral(tables.suffixNoDotCI)};`,
        `const prefixByFirstCS = ${mapLiteral(tables.prefixByFirstCS)};`,
        `const prefixByFirstCI = ${mapLiteral(tables.prefixByFirstCI)};`,
        `const restRules = ${JSON.stringify(tables.rest.map((rule) => [rule.index, rule.pat, rule.flags, rule.icon]))};`,
        `const ungatedRest = ${JSON.stringify(ungatedRest)};`,
        `const gateAutomaton = ${JSON.stringify(automaton)};`,
        MATCH_ICON_RUNTIME.trimStart(),
    ];
    return lines.join("\n");
}

// Render the rules fixture: raw rules kept out of the shipped matcher, used only as the parity
// oracle. Pure like renderMatchScript, so the fixture is byte-pinned too.
/** @param {Rule[]} rules @returns {string} */
export function renderMatchRulesFixture(rules) {
    const lines = [
        "// Script-generated by tools/file-icons-generator.js; do not",
        "// hand-edit. Raw file-icon match rules ([pattern, flags, icon]",
        "// in priority order), split out of the shipped matcher",
        "// (src/assets/misc/file-icons-match.js) because only the",
        "// parity oracle in tests/unit/matchIcon.test.mjs reads them.",
        "export const matchIconRules = [",
        ...rules.map((rule) => `    ${JSON.stringify(rule)},`),
        "];",
        "",
    ];
    return lines.join("\n");
}

// Dimension guard: the slice-based width/height extraction
// below yields NaN when an upstream SVG lacks the expected
// viewBox/width shape, and NaN would ship in file-icons.json
// as null. Fail loud naming the icon instead. Exported for
// the guard test.
/** @param {string} icon @param {number | string} width @param {number | string} height */
export function assertIconDimensions(icon, width, height) {
    if (
        !Number.isFinite(Number(width)) ||
        Number(width) <= 0 ||
        !Number.isFinite(Number(height)) ||
        Number(height) <= 0
    ) {
        throw new Error(`icon ${icon}: unparseable dimensions width=${String(width)} height=${String(height)}`);
    }
}

async function main() {
    const { default: CSON } = await import("cson-parser");
    /** @type {Record<string, { width: number | string, height: number | string, svg: string }>} */
    var fileIconsObject = {};
    // Get file icons from fontawesome
    fs.readdirSync(path.join(__dirname, "file-icons", "font-awesome", "svgs", "brands"))
        .sort()
        .forEach((icon) => {
            if (!icon.endsWith(".svg")) return;
            const iconName = icon.replace(/\.svg$/, "");

            const text = fs.readFileSync(path.join(__dirname, "file-icons", "font-awesome", "svgs", "brands", icon), {
                encoding: "utf8",
            });

            /** @type {string | number} */
            let width = text.slice(text.indexOf('viewBox="0 0 ') + 13);
            width = Number(width.slice(0, width.indexOf(" ")));
            /** @type {string | number} */
            let height = text.slice(text.indexOf('viewBox="0 0 ') + 13 + width.toString().length + 1);
            height = Number(height.slice(0, height.indexOf('"')));
            let svg = text.slice(text.indexOf(">") + 1);
            svg = svg.replace("</svg>", "");

            assertIconDimensions(icon, width, height);

            fileIconsObject[iconName] = {
                width,
                height,
                svg,
            };
        });
    // Get file icons from file-icons/source
    fs.readdirSync(path.join(__dirname, "file-icons", "source", "svg"))
        .sort()
        .forEach((icon) => {
            if (!icon.endsWith(".svg")) return;
            const iconName = icon
                .toLowerCase()
                .replace(/\.svg$/, "")
                .replace("-1", "");

            const text = fs.readFileSync(path.join(__dirname, "file-icons", "source", "svg", icon), {
                encoding: "utf8",
            });

            /** @type {string | number} */
            let width = text.slice(text.indexOf('width="') + 7);
            width = Number(width.slice(0, width.indexOf("px")));
            /** @type {string | number} */
            let height = text.slice(text.indexOf('height="') + 8);
            height = Number(height.slice(0, height.indexOf("px")));
            let svg = text.slice(text.indexOf(">") + 1);
            svg = svg.replace("</svg>", "");

            assertIconDimensions(icon, width, height);

            fileIconsObject[iconName] = {
                width,
                height,
                svg,
            };
        });
    // Get file icons from file-icons/devopicons
    fs.readdirSync(path.join(__dirname, "file-icons", "devopicons", "svg"))
        .sort()
        .forEach((icon) => {
            if (!icon.endsWith(".svg")) return;
            const iconName = icon
                .toLowerCase()
                .replace(/\.svg$/, "")
                .replace("-1", "");

            const text = fs.readFileSync(path.join(__dirname, "file-icons", "devopicons", "svg", icon), {
                encoding: "utf8",
            });

            /** @type {string | number} */
            let width = text.slice(text.indexOf('width="') + 7);
            width = Number(width.slice(0, width.indexOf("px")));
            /** @type {string | number} */
            let height = text.slice(text.indexOf('height="') + 8);
            height = Number(height.slice(0, height.indexOf("px")));
            let svg = text.slice(text.indexOf(">") + 1);
            svg = svg.replace("</svg>", "");

            assertIconDimensions(icon, width, height);

            fileIconsObject[iconName] = {
                width,
                height,
                svg,
            };
        });
    // Get file icons from file-icons/mfixx
    fs.readdirSync(path.join(__dirname, "file-icons", "mfixx", "svg"))
        .sort()
        .forEach((icon) => {
            if (!icon.endsWith(".svg")) return;
            const iconName = icon
                .toLowerCase()
                .replace(/\.svg$/, "")
                .replace("-1", "");

            const text = fs.readFileSync(path.join(__dirname, "file-icons", "mfixx", "svg", icon), {
                encoding: "utf8",
            });

            /** @type {string | number} */
            let width = text.slice(text.indexOf('width="') + 7);
            width = Number(width.slice(0, width.indexOf("px")));
            /** @type {string | number} */
            let height = text.slice(text.indexOf('height="') + 8);
            height = Number(height.slice(0, height.indexOf("px")));
            let svg = text.slice(text.indexOf(">") + 1);
            svg = svg.replace("</svg>", "");

            assertIconDimensions(icon, width, height);

            fileIconsObject[iconName] = {
                width,
                height,
                svg,
            };
        });
    // Get file icons from file-icons/bytesize-icons
    fs.readdirSync(path.join(__dirname, "file-icons", "bytesize-icons", "dist", "icons"))
        .sort()
        .forEach((icon) => {
            if (!icon.endsWith(".svg")) return;
            const iconName = icon.toLowerCase().replace(/\.svg$/, "");

            const text = fs.readFileSync(path.join(__dirname, "file-icons", "bytesize-icons", "dist", "icons", icon), {
                encoding: "utf8",
            });

            const dimensions = text.match(/viewBox="0 0 (\d+) (\d+)"/);
            if (!dimensions) throw new Error(`no viewBox dimensions in bytesize icon ${icon}`);
            const width = dimensions[1] ?? "";
            const height = dimensions[2] ?? "";

            let svg = text.slice(text.indexOf(">") + 1);
            svg = svg.replace("</svg>", "");

            assertIconDimensions(icon, width, height);

            fileIconsObject[iconName] = {
                width,
                height,
                svg,
            };
        });
    // Override with eDEX-specific icons
    fileIconsObject.showDisks = {
        width: 24,
        height: 24,
        svg: '<path d="M 15.9994,19.9981L 19.9994,19.9981L 19.9994,15.9981L 15.9994,15.9981M 15.9994,13.9981L 19.9994,13.9981L 19.9994,9.99807L 15.9994,9.99807M 9.99938,7.99807L 13.9994,7.99807L 13.9994,3.99807L 9.99938,3.99807M 15.9994,7.99807L 19.9994,7.99807L 19.9994,3.99807L 15.9994,3.99807M 9.99938,13.9981L 13.9994,13.9981L 13.9994,9.99807L 9.99938,9.99807M 3.99938,13.9981L 7.99938,13.9981L 7.99938,9.99807L 3.99938,9.99807M 3.99938,19.9981L 7.99938,19.9981L 7.99938,15.9981L 3.99938,15.9981M 9.99938,19.9981L 13.9994,19.9981L 13.9994,15.9981L 9.99938,15.9981M 3.99938,7.99807L 7.99938,7.99807L 7.99938,3.99807L 3.99938,3.99807L 3.99938,7.99807 Z"/>',
    };
    fileIconsObject.up = {
        width: 24,
        height: 24,
        svg: '<path d="M 22,4L 14,4L 12,2L 6,2C 4.9,2 4.01,2.9 4.01,4L 4,16C 4,17.1 4.9,18 6,18L 22,18C 23.1,18 24,17.1 24,16L 24,6C 24,4.9 23.1,4 22,4 Z M 2,6L -2.98023e-008,6L -2.98023e-008,11L 0.0100021,11L -2.98023e-008,20C -2.98023e-008,21.1 0.900001,22 2,22L 20,22L 20,20L 2,20L 2,6 Z"/>',
    };
    fileIconsObject.dir = {
        width: 24,
        height: 24,
        svg: '<path d="M 9.99936,3.99807L 3.99936,3.99807C 2.89436,3.99807 2.00936,4.89406 2.00936,5.99807L 1.99936,17.9981C 1.99936,19.1021 2.89436,19.9981 3.99936,19.9981L 19.9994,19.9981C 21.1029,19.9981 21.9994,19.1021 21.9994,17.9981L 21.9994,7.99807C 21.9994,6.89406 21.1029,5.99807 19.9994,5.99807L 11.9994,5.99807L 9.99936,3.99807 Z"/>',
    };
    fileIconsObject.symlink = {
        width: 24,
        height: 24,
        svg: '<path d="M 15.9995,5.99817L 12.9995,5.99817L 12.9995,7.89813L 15.9995,7.89813C 18.2635,7.89813 20.0995,9.73413 20.0995,11.9982C 20.0995,14.2621 18.2635,16.0981 15.9995,16.0981L 12.9995,16.0981L 12.9995,17.9982L 15.9995,17.9982C 19.3145,17.9982 21.9995,15.3121 21.9995,11.9982C 21.9995,8.68414 19.3145,5.99817 15.9995,5.99817 Z M 3.89948,11.9982C 3.89948,9.73413 5.7355,7.89813 7.99948,7.89813L 10.9995,7.89813L 10.9995,5.99817L 7.99948,5.99817C 4.68649,5.99817 1.99948,8.68414 1.99948,11.9982C 1.99948,15.3121 4.68649,17.9982 7.99948,17.9982L 10.9995,17.9982L 10.9995,16.0981L 7.99948,16.0981C 5.7355,16.0981 3.89948,14.2621 3.89948,11.9982 Z M 7.99948,12.9982L 15.9995,12.9982L 15.9995,10.9982L 7.99948,10.9982L 7.99948,12.9982 Z"/>',
    };
    fileIconsObject.file = {
        width: 24,
        height: 24,
        svg: '<path d="M 12.9994,8.99807L 12.9994,3.49807L 18.4994,8.99807M 5.99939,1.99807C 4.89438,1.99807 4.0094,2.89406 4.0094,3.99807L 3.99939,19.9981C 3.99939,21.1021 4.88538,21.9981 5.98938,21.9981L 17.9994,21.9981C 19.1034,21.9981 19.9994,21.1021 19.9994,19.9981L 19.9994,7.99807L 13.9994,1.99807L 5.99939,1.99807 Z"/>',
    };
    fileIconsObject.other = {
        width: 24,
        height: 24,
        svg: '<path d="M 11,18L 13,18L 13,16L 11,16L 11,18 Z M 12,6C 9.79,6 8,7.79 8,10L 10,10C 10,8.9 10.9,8 12,8C 13.1,8 14,8.9 14,10C 14,12 11,11.75 11,15L 13,15C 13,12.75 16,12.5 16,10C 16,7.79 14.21,6 12,6 Z M 5,3L 19,3C 20.1046,3 21,3.89543 21,5L 21,19C 21,20.1046 20.1046,21 19,21L 5,21C 3.89543,21 3,20.1046 3,19L 3,5C 3,3.89543 3.89543,3 5,3 Z"/>',
    };
    fileIconsObject.disk = {
        width: 24,
        height: 24,
        svg: '<path d="M 6,2L 18,2C 19.1046,2 20,2.89543 20,4L 20,20C 20,21.1046 19.1046,22 18,22L 6,22C 4.89543,22 4,21.1046 4,20L 4,4C 4,2.89543 4.89543,2 6,2 Z M 12,4.00001C 8.68629,4.00001 5.99999,6.6863 5.99999,10C 5.99999,13.3137 8.68629,16 12.1022,15.9992L 11.2221,13.7674C 10.946,13.2891 11.1099,12.6775 11.5882,12.4013L 12.4542,11.9013C 12.9325,11.6252 13.5441,11.7891 13.8202,12.2674L 15.7446,14.6884C 17.1194,13.5889 18,11.8973 18,10C 18,6.6863 15.3137,4.00001 12,4.00001 Z M 12,9.00001C 12.5523,9.00001 13,9.44773 13,10C 13,10.5523 12.5523,11 12,11C 11.4477,11 11,10.5523 11,10C 11,9.44773 11.4477,9.00001 12,9.00001 Z M 7,18C 6.44771,18 6,18.4477 6,19C 6,19.5523 6.44771,20 7,20C 7.55228,20 8,19.5523 8,19C 8,18.4477 7.55228,18 7,18 Z M 12.0882,13.2674L 14.5757,19.5759L 17.1738,18.0759L 12.9542,12.7674L 12.0882,13.2674 Z"/>',
    };
    fileIconsObject.rom = {
        width: 24,
        height: 24,
        svg: '<path d="M 11.9975,13.9987C 10.8938,13.9987 10,13.1 10,11.9975C 10,10.8938 10.8938,10 11.9975,10C 13.105,10 13.9987,10.8938 13.9987,11.9975C 13.9987,13.1 13.105,13.9987 11.9975,13.9987 Z M 11.9975,3.99875C 7.5825,3.99875 3.99875,7.5775 3.99875,11.9975C 3.99875,16.4162 7.5825,20 11.9975,20C 16.4163,20 20,16.4162 20,11.9975C 20,7.5775 16.4163,3.99875 11.9975,3.99875 Z"/>',
    };
    fileIconsObject.usb = {
        width: 24,
        height: 24,
        svg: '<path d="M 14.9994,6.99807L 14.9994,10.9981L 15.9994,10.9981L 15.9994,12.9981L 12.9994,12.9981L 12.9994,4.99807L 14.9994,4.99807L 11.9994,0.998068L 8.9994,4.99807L 10.9994,4.99807L 10.9994,12.9981L 7.9994,12.9981L 7.9994,10.9281C 8.7034,10.5611 9.1994,9.84707 9.1994,8.99807C 9.1994,7.78307 8.2144,6.79807 6.9994,6.79807C 5.7844,6.79807 4.7994,7.78307 4.7994,8.99807C 4.7994,9.84707 5.2954,10.5611 5.9994,10.9281L 5.9994,12.9981C 5.9994,14.1031 6.8934,14.9981 7.9994,14.9981L 10.9994,14.9981L 10.9994,18.0491C 10.2894,18.4141 9.7994,19.1451 9.7994,19.9981C 9.7994,21.2131 10.7844,22.1981 11.9994,22.1981C 13.2144,22.1981 14.1994,21.2131 14.1994,19.9981C 14.1994,19.1451 13.7084,18.4141 12.9994,18.0491L 12.9994,14.9981L 15.9994,14.9981C 17.1044,14.9981 17.9994,14.1031 17.9994,12.9981L 17.9994,10.9981L 18.9994,10.9981L 18.9994,6.99807L 14.9994,6.99807 Z"/>',
    };
    const volume = fileIconsObject.volume;
    if (volume) fileIconsObject.audio = volume;
    // No active content reaches the shipped JSON, whichever
    // upstream clone (or override above) it came from.
    for (const icon of Object.values(fileIconsObject)) icon.svg = sanitizeSvg(icon.svg);
    // Write the file
    fs.writeFileSync(
        path.join(repoRoot, "src", "assets", "icons", "file-icons.json"),
        JSON.stringify(fileIconsObject, null, 4)
    );
    console.log("Wrote file-icons.json");

    // Matcher rules from the atom config, in priority order:
    // directory icons first, then file icons; each entry's match
    // (and alias) becomes one [pattern, flags, icon] rule.
    const atomConfig = CSON.parse(
        fs.readFileSync(path.join(__dirname, "file-icons", "atom", "config.cson"), { encoding: "utf8" })
    );
    /** @type {Rule[]} */
    const rules = [];
    /** @param {Record<string, { icon: string, match: string | RegExp | Array<Array<string | RegExp>>, alias?: string | RegExp }>} section */
    const collectRules = (section) => {
        for (const key of Object.keys(section)) {
            const config = section[key];
            if (!config) continue;
            const icon = config.icon.startsWith("_") ? config.icon.slice(1) : config.icon;
            const matches = Array.isArray(config.match)
                ? config.match.map((entry) => entry[0] ?? "")
                : [config.match, ...(config.alias ? [config.alias] : [])];
            for (const match of matches) {
                const regex = typeof match === "string" ? suffixRegExp(match) : match;
                rules.push([regex.source, regex.flags, icon]);
            }
        }
    };
    collectRules(atomConfig.directoryIcons);
    collectRules(atomConfig.fileIcons);
    fs.writeFileSync(path.join(repoRoot, "src", "assets", "misc", "file-icons-match.js"), renderMatchScript(rules));
    console.log("Wrote file-icons-match.js");
    fs.mkdirSync(path.join(repoRoot, "tests", "fixtures"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "tests", "fixtures", "file-icons-rules.js"), renderMatchRulesFixture(rules));
    console.log("Wrote tests/fixtures/file-icons-rules.js");
}

if (import.meta.main) await main();
