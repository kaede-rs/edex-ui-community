// Filesystem render slicing: a large listing paints in frame
// slices (order/diff/reveal intact), a superseded render aborts
// without leaving stale rows, identical re-render touches no DOM,
// and signatures use raw size/mtime (formatting only for rows
// actually built).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness } from "./componentMount.mjs";
import { waitFor } from "./waitFor.mjs";

let dom;
let bundle;
// 6,000-row renders under full-suite load need more than the
// default timeout; same explicit bound as the other mount tests.
const TEST_TIMEOUT = { timeout: 60000 };
const harness = createComponentHarness({
    name: "filesystem-render-slicing",
    entry: ({ component }) => [`export { FilesystemState } from ${component("filesystemState.ts")};`],
    setup(w) {
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
        w.settings = {
            hideDotfiles: false,
            fsListView: false,
            termFontSize: 15,
            nointro: false,
            nointroOverride: false,
        };
        w.edexState = { skipAnimation: false };
        w.__matchCalls = [];
        w.edexAppInfo = { platform: "linux" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        w._escapeHtml = (text) => String(text);
        w._delay = async () => {};
        w.audioManager = { folder: { play() {} } };
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home" } };
        w.si = { fsSize: async () => [], blockDevices: async () => [] };
        w.edex = {
            assets: {
                getIcons: async (names) =>
                    Object.fromEntries(names.map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])),
                matchIcons: async (names) => {
                    w.__matchCalls.push(names);
                    return names.map(() => "");
                },
            },
            fs: {},
        };
    },
});

before(
    async () => {
        ({ dom, bundle } = await harness.ensure());
    },
    { timeout: 120000 }
);

function attachFilesystem() {
    // eslint-disable-next-line no-restricted-syntax -- static test fixture markup
    document.body.innerHTML =
        `<section id="filesystem"><h3 class="title"><p>FILESYSTEM</p><p id="fs_disp_title_dir"></p></h3>` +
        `<div id="fs_disp_container"></div><div id="fs_space_bar"><h3 id="sb_text"></h3>` +
        `<progress id="sb_bar"></progress></div></section>`;
    const state = new bundle.FilesystemState();
    state.attach(
        {
            container: document.getElementById("filesystem"),
            filesContainer: document.getElementById("fs_disp_container"),
            spaceBarEl: document.getElementById("fs_space_bar"),
            spaceBarText: document.getElementById("sb_text"),
            spaceBarProgress: document.getElementById("sb_bar"),
        },
        true
    );
    state.dirpath = "/home";
    return state;
}

function listing(count, mtimeBase = 1700000000000) {
    return Array.from({ length: count }, (_, i) => ({
        name: `file-${String(i).padStart(5, "0")}.txt`,
        path: `/home/file-${String(i).padStart(5, "0")}.txt`,
        type: "file",
        category: "file",
        hidden: false,
        size: 100 + i,
        lastAccessed: mtimeBase + i,
    }));
}

test("large listing renders fully in order, no animationWait leftovers", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    const container = document.getElementById("fs_disp_container");
    await state.render(listing(6000));
    assert.equal(container.childNodes.length, 6000);
    assert.equal(container.querySelector(".animationWait"), null, "reveal finished");
    assert.match(container.childNodes[0].textContent, /file-00000\.txt/);
    assert.match(container.childNodes[5999].textContent, /file-05999\.txt/);
    assert.equal(container.childNodes[123].dataset.fsIndex, "123");
});

test("identical re-render touches no DOM; raw mtime change rebuilds only that row", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    const container = document.getElementById("fs_disp_container");
    await state.render(listing(200));
    const before = [...container.childNodes];
    await state.render(listing(200));
    const after = [...container.childNodes];
    assert.ok(
        before.every((el, i) => el === after[i]),
        "identical listing reuses every element"
    );
    // Same displayed date (1ms later), raw signature differs:
    // that row alone is rebuilt/revealed, neighbours keep elements.
    const changed = listing(200);
    changed[7] = { ...changed[7], lastAccessed: changed[7].lastAccessed + 1 };
    await state.render(changed);
    const final = [...container.childNodes];
    assert.equal(final[6], before[6], "neighbour untouched");
    assert.equal(final[7], before[7], "changed row keeps its element (diff reuse)");
    assert.equal(container.querySelector(".animationWait"), null);
});

test("superseded large render aborts; final DOM is the newer listing only", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    const container = document.getElementById("fs_disp_container");
    const stale = state.render(listing(6000));
    // Let the first render get into its DOM slices, then supersede.
    await waitFor(() => container.childNodes.length > 0, "first render started painting");
    const fresh = listing(3).map((e, i) => ({ ...e, name: `fresh-${i}.txt`, path: `/home/fresh-${i}.txt` }));
    await state.render(fresh);
    await stale;
    assert.equal(container.childNodes.length, 3, "stale rows removed, none left behind");
    assert.match(container.textContent, /fresh-0\.txt/);
    assert.doesNotMatch(container.textContent, /file-00000\.txt/);
    assert.equal(container.querySelector(".animationWait"), null, "no mid-reveal leftovers");
    void dom;
});

test("render does not clone or mutate entries; fresh identical listing is a no-op", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    const container = document.getElementById("fs_disp_container");
    const entries = [{ name: "Show disks", type: "showDisks" }, { name: "Go up", type: "up" }, ...listing(50)];
    state.cwd = entries;
    await state.render(entries);
    assert.equal(state._renderedList, entries, "no clone of the listing");
    assert.equal(entries[0].category, undefined, "display category stays in locals");
    assert.equal(entries[2].type, "file", "display type does not overwrite entry type");
    const before = [...container.childNodes];
    await state.render([{ name: "Show disks", type: "showDisks" }, { name: "Go up", type: "up" }, ...listing(50)]);
    assert.ok(
        before.every((el, i) => el === container.childNodes[i]),
        "fresh-but-identical listing touches no DOM"
    );
});

test("skip/nointro attach pre-warms icon loads; intro attach does not", TEST_TIMEOUT, async () => {
    const before = window.__matchCalls.length;
    attachFilesystem();
    assert.equal(window.__matchCalls.length, before, "intro path leaves warm-up to main's timer");
    window.edexState.skipAnimation = true;
    try {
        attachFilesystem();
        // Empty matchIcons is the matcher pre-warm; it fires at
        // attach (shell build), before any listing/render.
        assert.deepEqual(window.__matchCalls.at(-1), [], "skip pre-warms the matcher at attach");
    } finally {
        window.edexState.skipAnimation = false;
    }
    window.settings.nointro = true;
    try {
        attachFilesystem();
        assert.deepEqual(window.__matchCalls.at(-1), [], "nointro pre-warms the matcher at attach");
    } finally {
        window.settings.nointro = false;
    }
});

test("render superseded inside the slice budget does not paint over the newer listing", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    const container = document.getElementById("fs_disp_container");
    await state.render(listing(3)); // warm icons
    // Freeze the slice clock: sliceYield never frame-yields, so
    // the stale render only interleaves via microtasks — the
    // window where a time-first token check returned
    // "not superseded" and the stale render finished last,
    // overwriting DOM and _rowSigs.
    const realNow = performance.now.bind(performance);
    performance.now = () => 0;
    const realCreateElement = document.createElement.bind(document);
    let divs = 0;
    let freshPromise;
    document.createElement = (tag, options) => {
        const el = realCreateElement(tag, options);
        if (tag === "div" && ++divs === 130) {
            // Supersede mid-DOM-loop; the fresh listing completes
            // while the stale one is still slicing.
            document.createElement = realCreateElement;
            const fresh = listing(3).map((e, i) => ({ ...e, name: `fresh-${i}.txt`, path: `/home/fresh-${i}.txt` }));
            freshPromise = state.render(fresh);
        }
        return el;
    };
    try {
        const stale = state.render(listing(6000));
        await stale;
        await freshPromise;
    } finally {
        document.createElement = realCreateElement;
        performance.now = realNow;
    }
    assert.equal(container.childNodes.length, 3, "fresh listing wins, stale rows do not repaint");
    assert.match(container.textContent, /fresh-0\.txt/);
    assert.doesNotMatch(container.textContent, /file-00000\.txt/);
    assert.equal(state._rowSigs.size, 3, "_rowSigs is the fresh listing's, not overwritten by stale");
});

test("identical re-render skips icon matching entirely", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    await state.render(listing(200));
    const matchCalls = window.__matchCalls.length;
    await state.render(listing(200));
    assert.equal(window.__matchCalls.length, matchCalls, "no matchIcons round-trip on identical listing");
});

test("placement batches into fragments; reorder reuses elements in new order", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    const container = document.getElementById("fs_disp_container");
    const originalInsertBefore = container.insertBefore.bind(container);
    let insertCount = 0;
    container.insertBefore = (...args) => {
        insertCount++;
        return originalInsertBefore(...args);
    };
    try {
        await state.render(listing(3000));
        assert.equal(container.childNodes.length, 3000);
        assert.ok(insertCount < 100, `fragment-batched inserts (${insertCount} for 3000 rows)`);
        const before = [...container.childNodes];
        insertCount = 0;
        await state.render(listing(3000).reverse());
        assert.ok(insertCount < 100, `reorder also batched (${insertCount} inserts)`);
        assert.match(container.childNodes[0].textContent, /file-02999\.txt/);
        assert.match(container.childNodes[2999].textContent, /file-00000\.txt/);
        assert.ok(
            before.every((el) => container.contains(el)),
            "reorder reuses every element"
        );
        assert.equal(container.querySelector(".animationWait"), null);
    } finally {
        container.insertBefore = originalInsertBefore;
    }
});

test("identical re-render mid-reveal finishes the reveal instead of early-returning", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    const container = document.getElementById("fs_disp_container");
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    let delayCalls = 0;
    const setDelay = (fn) => {
        // eslint-disable-next-line no-restricted-syntax -- stubbing the existing renderer global
        window._delay = fn;
    };
    setDelay(() => {
        delayCalls++;
        return gate;
    });
    try {
        const first = state.render(listing(50));
        await waitFor(() => container.querySelector(".animationWait"), "first render mid-reveal");
        const second = state.render(listing(50));
        // Second render reaching its own reveal proves the pending
        // reveal blocked the identical early return.
        await waitFor(() => delayCalls >= 2, "second render reveals");
        setDelay(async () => {});
        release();
        await Promise.all([first, second]);
        assert.equal(container.childNodes.length, 50);
        assert.equal(container.querySelector(".animationWait"), null, "reveal finished");
    } finally {
        setDelay(async () => {});
        release();
    }
});

test("readFS sorts a large shuffled listing category-then-name", TEST_TIMEOUT, async () => {
    const state = attachFilesystem();
    const container = document.getElementById("fs_disp_container");
    const kinds = [1, 4, 2, 0]; // dir, symlink, file, other
    const categories = ["dir", "symlink", "file", "other"];
    const entries = Array.from({ length: 6000 }, (_, i) => ({
        name: `entry-${String((i * 7919) % 6000).padStart(5, "0")}`,
        kind: kinds[i % 4],
        size: i,
        mtimeMs: 1700000000000 + i,
    }));
    const ordering = { dir: 0, symlink: 1, file: 2, other: 3 };
    const collator = new Intl.Collator();
    const expected = entries
        .map((entry, i) => ({ name: entry.name, category: categories[i % 4] }))
        .sort((a, b) => ordering[a.category] - ordering[b.category] || collator.compare(a.name, b.name))
        .map((entry) => entry.name);
    window.edex.fs = { listDir: async () => entries };
    try {
        await state.readFS("/home");
        await waitFor(
            () => container.childNodes.length === 6002 && !container.querySelector(".animationWait"),
            "sorted listing painted"
        );
        assert.equal(state.cwd[0].name, "Show disks");
        assert.equal(state.cwd[1].name, "Go up");
        assert.deepEqual(
            state.cwd.slice(2).map((entry) => entry.name),
            expected
        );
    } finally {
        window.edex.fs = {};
    }
});
