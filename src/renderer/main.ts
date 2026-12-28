import "./edexAdapter.js";
import { flushSync, mount } from "svelte";
import App from "./App.svelte";
import { boot, reportBootFailure } from "./boot.js";

// A mount throw is a boot failure like any other: surface it on
// the boot screen instead of dying before boot() can report.
let mounted = false;
try {
    flushSync(() => mount(App, { target: document.body }));
    mounted = true;
} catch (err) {
    reportBootFailure(err);
}
if (mounted) boot().catch(reportBootFailure);
