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

<section id="filesystem" aria-label="Filesystem" style="width: 0px; margin-right: 0px;" class={initialClass} bind:this={container}><h3 class="title" role="presentation"><p>FILESYSTEM</p><p id="fs_disp_title_dir"></p></h3><div id="fs_disp_container" bind:this={filesContainer}></div><p id="fs_disp_empty" role="status" hidden>Empty directory</p><!-- role/tabindex/aria-label are set by filesystemState only
     in disk view, the one state where this bar is a button. --><div id="fs_space_bar" bind:this={spaceBarEl}><h1 role="presentation">EXIT DISPLAY</h1><h3 bind:this={spaceBarText}>Calculating available space...</h3><progress value="100" max="100" aria-label="Disk usage" bind:this={spaceBarProgress}></progress></div></section>
