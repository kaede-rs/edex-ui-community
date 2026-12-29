<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { filesystem } from "./filesystemState.js";

    let { deferred = false }: { deferred?: boolean } = $props();

    // Computed once: toggles mutate classList imperatively
    // afterwards; Svelte never re-renders this attribute.
    const initialClass = `${window.settings.hideDotfiles ? "hideDotfiles" : ""} ${window.settings.fsListView ? "list-view" : ""}`;

    let container: HTMLElement;
    let filesContainer: HTMLElement;
    let spaceBarEl: HTMLElement;
    let spaceBarText: HTMLElement;
    let spaceBarProgress: HTMLProgressElement;

    onMount(() => {
        filesystem.attach({ container, filesContainer, spaceBarEl, spaceBarText, spaceBarProgress }, deferred);
    });
    onDestroy(() => {
        // Even deferred/never-started: attach bound listeners.
        filesystem.destroy();
    });

    export function start(): void {
        filesystem.start();
    }
    export function followTab(): boolean {
        return filesystem.followTab();
    }
    export function toggleFsListView(): void {
        filesystem.toggleFsListView();
    }
    export function toggleHideDotfiles(): void {
        filesystem.toggleHideDotfiles();
    }
    // Live cwd/dirpath live on the singleton (fuzzyFinder reads
    // window.fsDisp.cwd / .dirpath); re-exported for bind:this users.
    export const state = filesystem;
</script>

<section id="filesystem" aria-label="Filesystem" aria-busy="true" style="width: 0px; margin-right: 0px;" class={initialClass} bind:this={container}><h3 class="title"><p>FILESYSTEM</p><p id="fs_disp_title_dir"></p></h3><div id="fs_disp_container" bind:this={filesContainer}></div><p id="fs_disp_empty" role="status">Loading…</p><!-- role/tabindex/aria-label are set by filesystemState only
     in disk view, the one state where this bar is a button. --><div id="fs_space_bar" bind:this={spaceBarEl}><p class="fs_space_exit">EXIT DISPLAY</p><p bind:this={spaceBarText}>Calculating available space...</p><progress max="100" aria-label="Disk usage" bind:this={spaceBarProgress}></progress></div></section><p id="fs_hidden_hint">FILESYSTEM hidden at this window size.<br />Widen the window, or use Fuzzy Search (Ctrl+Shift+F by default).</p>
