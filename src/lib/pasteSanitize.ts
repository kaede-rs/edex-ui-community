// Strip terminal escape/control sequences from clipboard text before typing it into the shell:
// a pasted ESC[201~ ends bracketed paste early and the rest executes as keystrokes; other C0
// controls are keystrokes too. Newlines/tabs kept (multiline paste keeps its confirm flow).
export function sanitizePasteText(text: string): string {
    /* eslint-disable no-control-regex -- matching controls is the point */
    return String(text)
        .replace(/\u001b\[20[01]~/g, "")
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
    /* eslint-enable no-control-regex */
}
