// Handle/options types shared by components' <script module> exports and .ts importers (via
// svelte.d.ts). Single source: .svelte files re-export these, so views cannot drift.

// File/UI icon object from main's icon registry (edex.assets).
export type Icon = { width: number; height: number; svg: string };

export type ModalButton = { label: string; action?: () => unknown; disabled?: boolean };
export type ModalOptions = {
    type: string;
    title?: string;
    titleHtml?: string;
    message?: string;
    messageHtml?: string;
    html?: string;
    buttons?: ModalButton[];
    // False: no initial focus move and no focus restore on
    // close (Toplist's modal is non-blocking; the terminal
    // keeps focus while it is open).
    focus?: boolean;
    // Veto hook for user-initiated close (Escape / Close
    // button / handle.close): return false to keep the modal
    // open, e.g. while a discard confirmation is shown for
    // unsaved editor changes.
    beforeClose?: () => boolean;
};
// Callers and window.modals hold this object.
export type ModalHandle = {
    type: string;
    id: string;
    title: string;
    message: string;
    onclose: (() => void) | undefined;
    classes: string;
    // True from the first close() call (through the blink,
    // while the element is still connected): async mounters
    // check this, not isConnected, before mounting into it.
    closed: boolean;
    close: () => void;
    focus: () => void;
    unfocus: () => void;
};

// Minimal shape of the xterm.js instance (window.Terminal,
// published by initUI from the ESM build).
export type XTermLike = {
    cols: number;
    rows: number;
    options: { fontSize: number };
    modes?: { bracketedPasteMode: boolean };
    loadAddon: (addon: unknown) => void;
    open: (element: HTMLElement | null) => void;
    focus: () => void;
    attachCustomKeyEventHandler: (handler: (e: KeyboardEvent) => boolean) => void;
    resize: (cols: number, rows: number) => void;
    writeln: (data: string) => void;
    write: (data: string, callback?: () => void) => void;
    onData: (handler: (data: string) => void) => { dispose: () => void };
    onBinary: (handler: (data: string) => void) => { dispose: () => void };
    scrollLines: (amount: number) => void;
    hasSelection: () => boolean;
    getSelection: () => string;
    clearSelection: () => void;
    dispose: () => void;
};
export type TerminalClientOptions = {
    role: string;
    parentId: string;
    port?: number;
    retryConnect?: boolean;
};
// Imperative handle: window.term[0..4] holds these; callers assign
// oncwdchange/onprocesschange/onclose after creation, read off the handle at call time.
export type TerminalClientHandle = {
    xTerm: new (options: Record<string, unknown>) => XTermLike;
    term: XTermLike;
    port: number;
    cwd: string;
    socket: WebSocket | null;
    oncwdchange: (cwd: string | null) => void;
    onprocesschange: ((process: string) => void) | undefined;
    onclose: ((e: unknown) => void) | undefined;
    fit: () => void;
    resize: (cols: number, rows: number) => void;
    destroy: () => void;
    write: (cmd: string) => void;
    writelr: (cmd: string) => void;
    resendCWD: () => void;
    clipboard: {
        copy: () => Promise<boolean | undefined>;
        paste: () => Promise<void>;
        didCopy: boolean;
    };
};

// window.activeFuzzyFinder holds this object.
export type FuzzyFinderHandle = {
    disp: ModalHandle;
    input: HTMLInputElement;
    results: HTMLElement;
    search: (text: string) => void;
    submit: () => Promise<void>;
};
