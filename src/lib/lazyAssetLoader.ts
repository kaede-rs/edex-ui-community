// Lazy classic script/CSS loaders for heavy UMD bundles and panel styles:
// first use pays the parse cost, first paint does not. Cached per URL, so
// repeat calls share the first load's promise. A failed load is evicted
// (and its element removed) so the next call retries instead of serving
// the cached failure for the rest of the session.

// Local vendor bundles load in well under a second; a script still
// pending after this is hung (dead scheme handler, stalled fetch),
// and without a timeout its cached promise blocks retry forever.
const SCRIPT_TIMEOUT_MS = 10000;
const loaded = new Map<string, Promise<Event>>();
export function loadScriptOnce(src: string, timeoutMs: number = SCRIPT_TIMEOUT_MS): Promise<Event> {
    let pending = loaded.get(src);
    if (!pending) {
        pending = new Promise<Event>((resolve, reject) => {
            const script = document.createElement("script");
            script.src = src;
            // Evict before settling: a caller retrying from its
            // catch (next play/poll) must start a fresh load.
            const fail = (err: unknown): void => {
                clearTimeout(timer);
                if (loaded.get(src) === pending) loaded.delete(src);
                script.remove();
                reject(err);
            };
            const timer = setTimeout(
                () => fail(new Error(`script load timed out after ${timeoutMs}ms: ${src}`)),
                timeoutMs
            );
            script.onload = (event) => {
                clearTimeout(timer);
                resolve(event);
            };
            script.onerror = fail;
            document.head.appendChild(script);
        });
        loaded.set(src, pending);
    }
    return pending;
}

// Resolves true only when the stylesheet actually loaded; false on
// error/timeout. Never rejects: boot must not gate on CSS, but the
// caller needs the outcome or a missing sheet is cached as success
// and never retried.
const loadedCss = new Map<string, Promise<boolean>>();
export function loadCssOnce(href: string, timeoutMs: number = 1500): Promise<boolean> {
    let pending = loadedCss.get(href);
    if (!pending) {
        pending = new Promise<boolean>((resolve) => {
            const link = document.createElement("link");
            link.rel = "stylesheet";
            link.href = href;
            let settled = false;
            const done = (ok: boolean): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (!ok && loadedCss.get(href) === pending) loadedCss.delete(href);
                resolve(ok);
            };
            // Stylesheet load events are unreliable for file:// in some Chromium builds (observed: never
            // fired, initUI hung). CSS applies when it arrives; never gate boot on it. A parsed sheet
            // means it applied even if onload never fired. A sheetless timeout counts as failure:
            // remove the link so the retry does not stack duplicate elements.
            const timer = setTimeout(() => {
                if (link.sheet !== null && link.sheet !== undefined) done(true);
                else {
                    link.remove();
                    done(false);
                }
            }, timeoutMs);
            link.onload = () => done(true);
            link.onerror = () => {
                link.remove();
                done(false);
            };
            document.head.appendChild(link);
        });
        loadedCss.set(href, pending);
    }
    return pending;
}
