// Dialog text is renderer-influenced: control/bidi/zero-width/tag chars can visually
// reorder or hide a path (approve a different file than shown), so they become U+FFFD.
// Two contexts: a VALUE embedded in a dialog (path, URL, setting) gets every newline
// marked ␊ so it cannot fake dialog structure; the assembled DETAIL keeps its structural
// newlines plain (marking those too buried the real markers in noise), while \r and
// U+2028/U+2029 — never structural, always value-smuggled — still mark. Callers embedding
// a raw value sanitize it with sanitizeConfirmText first; both functions are idempotent,
// so the detail pass cannot double-mark an already-marked value newline.
const CONFIRM_UNSAFE_CHARS =
    // eslint-disable-next-line no-control-regex -- matching controls is the point
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u{E0000}-\u{E007F}]/gu;
const CONFIRM_NEWLINES = /\r\n|\r|\u2028|\u2029|(?<!\u240a)\n/g;
const CONFIRM_SMUGGLED_NEWLINES = /\r\n|\r|\u2028|\u2029/g;

export function sanitizeConfirmText(text: string): string {
    return String(text).replace(CONFIRM_NEWLINES, "\u240a\n").replace(CONFIRM_UNSAFE_CHARS, "\uFFFD");
}

export function sanitizeConfirmDetail(text: string): string {
    return String(text).replace(CONFIRM_SMUGGLED_NEWLINES, "\u240a\n").replace(CONFIRM_UNSAFE_CHARS, "\uFFFD");
}
