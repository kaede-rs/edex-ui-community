<script lang="ts">
    // Svelte shell for the filesystem display. Markup is the exact
    // skeleton classes/filesystem.class.ts built via innerHTML into
    // section#filesystem (which initUI buildShell created with
    // the same id/style/classes); all row rendering, watcher, tick
    // and click dispatch stay imperative in filesystemState.ts
    // (see its header for why). No <style>: assets/css/filesystem.css
    // is global and unchanged.
    //
    // Integration: mount at buildShell time with deferred, then call
    // start() (or filesystem.start()) at the old
    // `new FilesystemDisplay({parentId:"filesystem"})` point in
    // initUI, and assign window.fsDisp = filesystem. Mounting
    // without deferred starts immediately on mount, matching the
    // class constructor.
    import { onDestroy, onMount } from "svelte";
    import { filesystem } from "./filesystemState.js";

    let { deferred = false }: { deferred?: boolean } = $props();

    // Same class string buildShell produced, computed once:
    // toggles mutate classList imperatively afterwards and Svelte
    // never re-renders this attribute (no reactive deps).
    const initialClass = `${window.settings.hideDotfiles ? "hideDotfiles" : ""} ${window.settings.fsListView ? "list-view" : ""}`;

    let container: HTMLElement;
    let filesContainer: HTMLElement;
    let spaceBarEl: HTMLElement;
    let spaceBarText: HTMLElement;
    let spaceBarProgress: HTMLProgressElement;
    let started = false;

    onMount(() => {
        filesystem.attach({ container, filesContainer, spaceBarEl, spaceBarText, spaceBarProgress }, deferred);
        started = !deferred;
    });
    onDestroy(() => {
        if (started) filesystem.destroy();
    });

    export function start(): void {
        started = true;
        filesystem.start();
    }
    export function followTab(): boolean | undefined {
        return filesystem.followTab();
    }
    export function toggleListview(): void {
        filesystem.toggleListview();
    }
    export function toggleHidedotfiles(): void {
        filesystem.toggleHidedotfiles();
    }
    // Live cwd/dirpath live on the singleton (fuzzyFinder reads
    // window.fsDisp.cwd / .dirpath); re-exported for bind:this users.
    export const state = filesystem;
</script>

<section id="filesystem" style="width: 0px; margin-right: 0px;" class={initialClass} bind:this={container}><h3 class="title"><p>FILESYSTEM</p><p id="fs_disp_title_dir"></p></h3><div id="fs_disp_container" bind:this={filesContainer}></div><div id="fs_space_bar" bind:this={spaceBarEl}><h1>EXIT DISPLAY</h1><h3 bind:this={spaceBarText}>Calculating available space...</h3><progress value="100" max="100" bind:this={spaceBarProgress}></progress></div></section>
