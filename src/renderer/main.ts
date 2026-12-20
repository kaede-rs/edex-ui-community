// View entry: edex adapter first (window.edex), then boot.ts, then App mounts boot screen and
// boot() runs. Lib helpers are plain imports at call sites.
import "./edexAdapter.js";
import { flushSync, mount } from "svelte";
import App from "./App.svelte";
import { boot, reportBootFailure } from "./boot.js";

flushSync(() => mount(App, { target: document.body }));
boot().catch(reportBootFailure);
