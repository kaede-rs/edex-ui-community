import "./edexAdapter.js";
import { flushSync, mount } from "svelte";
import App from "./App.svelte";
import { boot, reportBootFailure } from "./boot.js";

flushSync(() => mount(App, { target: document.body }));
boot().catch(reportBootFailure);
