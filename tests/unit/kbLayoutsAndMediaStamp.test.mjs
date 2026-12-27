// Regression pins: every shipped keyboard layout parses as JSON
// (en-WORKMAN shipped missing its closing brace), and an identical
// filesystem re-render carries the media type stamp onto the fresh
// listing so openMedia does not throw "unknown type file".
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createComponentHarness } from "./componentMount.mjs";
import { attachFilesystem } from "./filesystemHarness.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("every kb_layouts JSON file parses and holds row arrays", () => {
    const dir = path.join(root, "src/assets/kb_layouts");
    const files = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
    assert.ok(files.length > 0, "layouts present");
    for (const file of files) {
        const layout = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        assert.ok(layout && typeof layout === "object", `${file}: object`);
        const rows = Object.values(layout);
        assert.ok(rows.length > 0, `${file}: has rows`);
        for (const row of rows) assert.ok(Array.isArray(row), `${file}: row is an array`);
    }
});

let dom;
let bundle;
const harness = createComponentHarness({
    name: "kb-layouts-media-stamp",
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
        w.edexAppInfo = { platform: "linux" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        w._escapeHtml = (text) => String(text);
        w._delay = async () => {};
        w.audioManager = Object.fromEntries(
            ["folder", "info", "denied", "error", "alarm", "stdout"].map((name) => [name, { play() {} }])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home" } };
        w.si = { fsSize: async () => [], blockDevices: async () => [] };
        w.edex = {
            assets: {
                getIcons: async (names) =>
                    Object.fromEntries(names.map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])),
                matchIcons: async (names) =>
                    names.map((name) =>
                        name.endsWith(".png") ? "icon-image" : name.endsWith(".mp4") ? "icon-video" : "icon-audio"
                    ),
            },
            fs: { mediaUrl: async () => "blob:stub" },
            log: { log() {} },
        };
    },
});

before(
    async () => {
        ({ dom, bundle } = await harness.ensure());
    },
    { timeout: 120000 }
);

function mediaListing() {
    return ["a.png", "b.mp4", "c.mp3"].map((name, i) => ({
        name,
        path: `/home/${name}`,
        type: "file",
        category: "file",
        hidden: false,
        size: 100 + i,
        lastAccessed: 1700000000000 + i,
    }));
}

test("identical re-render keeps media types on the fresh listing for openMedia", async () => {
    const state = attachFilesystem(bundle);
    const first = mediaListing();
    state.cwd = first;
    await state.render(first);
    assert.deepEqual(
        first.map((e) => e.type),
        ["image", "video", "audio"],
        "first render stamps media types"
    );
    const rowsBefore = [...document.getElementById("fs_disp_container").childNodes];
    assert.equal(rowsBefore[0].dataset.fsAction, "open-media");

    // Fresh listing from readFS: same fields, type back to "file".
    const fresh = mediaListing();
    state.cwd = fresh;
    await state.render(fresh);
    assert.deepEqual(
        fresh.map((e) => e.type),
        ["image", "video", "audio"],
        "early return carries the media stamp over"
    );
    const rowsAfter = [...document.getElementById("fs_disp_container").childNodes];
    assert.ok(
        rowsBefore.every((el, i) => el === rowsAfter[i]),
        "identical listing still touches no DOM"
    );

    // The click path: openMedia must not throw "unknown type file".
    await state.openMedia(0);
    assert.ok(document.querySelector(".modal_popup img.fsDisp_mediaDisp"), "image modal opened");
    for (const modal of Object.values(dom.window.modals)) modal.close();
});
