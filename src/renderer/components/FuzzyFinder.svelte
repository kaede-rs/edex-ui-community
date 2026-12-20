<script module lang="ts">
    import type { FuzzyFinderHandle, ModalHandle } from "./componentTypes.js";

    export type { FuzzyFinderHandle };
</script>

<script lang="ts">
    import Modal from "./Modal.svelte";
    import { quoteShellArg } from "../../lib/shellQuote.js";
    // ModalHandle type comes from the module script import above.

    // Svelte port of classes/fuzzyFinder.class.ts. The modal content
    // markup is identical to the old html template (input#fuzzyFinder
    // + ul#fuzzyFinder-results with five li rows); results render
    // reactively into the same li structure. No <style>:
    // mod_fuzzyFinder.css stays global and untouched.
    // Props are read once at creation, as in the class constructor.
    let props: { handle: FuzzyFinderHandle } = $props();
    // svelte-ignore state_referenced_locally -- handle/props settled at mount, never reassigned
    const { handle } = props;

    type CwdFile = { name: string; type: string };
    type ResultRow = { id?: string; label: string; selected: boolean };

    // Renderer globals produced elsewhere (see boot.ts/context.ts);
    // structural local view, resolved at call time as before.
    const w = window;

    const blocked = Boolean(document.getElementById("fuzzyFinder") || document.getElementById("settingsEditor"));

    const disp = {} as ModalHandle;
    // Placeholder rows, replaced by search("") at setup — the same
    // five li the old html template shipped.
    let rows = $state<ResultRow[]>([
        { label: "", selected: true },
        { label: "", selected: false },
        { label: "", selected: false },
        { label: "", selected: false },
        { label: "", selected: false },
    ]);
    let input: HTMLInputElement;

    // Lowercased names cached per listing (cwd array identity:
    // readFS replaces it wholesale): re-lowering 20k names per
    // keystroke was the search tax when few names match.
    let lowerCacheFiles: CwdFile[] | null = null;
    let lowerCache: string[] = [];

    function search(text: string): void {
        const files = w.fsDisp.cwd;
        const needle = text.toLowerCase();
        if (files !== lowerCacheFiles) {
            lowerCacheFiles = files;
            lowerCache = files.map((file) => file.name.toLowerCase());
        }
        // First five matches in cwd order, then stop: filter()
        // walked the whole listing (20k entries) on every
        // keystroke even after the cap was reached. The lowercase
        // name rides along so the prefix sort allocates nothing.
        const results: { file: CwdFile; lower: string }[] = [];
        for (let i = 0; i < files.length; i++) {
            const file = files[i] as CwdFile;
            if (file.type === "showDisks" || file.type === "up") continue;
            const lower = lowerCache[i] as string;
            if (lower.includes(needle)) {
                results.push({ file, lower });
                if (results.length >= 5) break;
            }
        }
        // Prefix matches first; sort is stable, so cwd order is
        // kept inside each group, as before.
        results.sort(
            (a, b) => Number(b.lower.startsWith(needle)) - Number(a.lower.startsWith(needle))
        );

        const next: ResultRow[] = [];
        if (results.length === 0) {
            next.push({ label: "No results", selected: true });
        }
        results.forEach(({ file }, index: number) => {
            next.push({ id: `fuzzyFinderMatch-${index}`, label: file.name, selected: index === 0 });
        });
        for (let index = Math.max(results.length, 1); index < 5; index++) {
            next.push({ label: "", selected: false });
        }
        rows = next;
    }

    async function submit(): Promise<void> {
        const file = (document.querySelector("li.fuzzyFinderMatchSelected") as HTMLElement).innerText;
        if (file === "No results" || file.length <= 0) {
            disp.close();
            return;
        }

        const filePath = await w.edex.fs.resolvePath(w.fsDisp.dirpath, file);

        try {
            w.term[w.currentTerm]!.write(quoteShellArg(filePath, w.edexAppInfo.platform, w.edexAppInfo.resolvedShell ?? w.settings.shell));
        } catch (err) {
            // Control-char filename: refuse to type it.
            console.warn(err);
        }
        disp.close();
    }

    function selectRow(id: string): void {
        rows = rows.map((row) => ({ ...row, selected: row.id === id }));
    }

    // One delegated click listener for the result items; it survives
    // search() re-rendering the list.
    function onResultsClick(e: MouseEvent): void {
        const li = (e.target as HTMLElement).closest("li[id^='fuzzyFinderMatch-']");
        if (!li) return;
        selectRow(li.id);
    }

    function onInput(e: Event): void {
        const ev = e as Event & { inputType?: string; detail?: string };
        if ((ev.inputType && ev.inputType.startsWith("delete")) || (ev.detail && ev.detail.startsWith("delete"))) {
            input.value = "";
            search("");
        } else {
            search(input.value);
        }
    }
    function onChange(e: Event): void {
        if ((e as Event & { detail?: string }).detail === "enter") {
            void submit();
        }
    }
    function onKeydown(e: KeyboardEvent): void {
        let selectedEl: HTMLElement, selected: number, next: number;
        switch (e.key) {
            case "Enter":
                void submit();
                e.preventDefault();
                break;
            case "ArrowDown":
                selectedEl = document.querySelector("li.fuzzyFinderMatchSelected") as HTMLElement;
                selected = Number(selectedEl.id.slice(17));
                next = document.getElementById(`fuzzyFinderMatch-${selected + 1}`) ? selected + 1 : 0;
                selectRow(`fuzzyFinderMatch-${next}`);
                e.preventDefault();
                break;
            case "ArrowUp":
                selectedEl = document.querySelector("li.fuzzyFinderMatchSelected") as HTMLElement;
                selected = Number(selectedEl.id.slice(17));
                next = document.getElementById(`fuzzyFinderMatch-${selected - 1}`) ? selected - 1 : 0;
                selectRow(`fuzzyFinderMatch-${next}`);
                e.preventDefault();
                break;
            default:
            // Do nothing, input event will be triggered
        }
    }

    function setupInput(node: HTMLInputElement) {
        input = node;
        handle.input = node;
        search("");
        node.focus();
    }
    function setupResults(node: HTMLElement) {
        handle.results = node;
        node.addEventListener("click", onResultsClick);
    }

    if (!blocked) {
        w.keyboard.detach();
        handle.disp = disp;
        handle.search = search;
        handle.submit = submit;
    }
</script>

{#if !blocked}<Modal
        options={{
            type: "custom",
            title: "Fuzzy cwd file search",
            buttons: [{ label: "Select", action: () => w.activeFuzzyFinder.submit() }],
        }}
        onclose={() => {
            delete (w as Partial<typeof w>).activeFuzzyFinder;
            w.keyboard.attach();
            w.term[w.currentTerm]!.term.focus();
        }}
        handle={disp}
    ><input type="search" id="fuzzyFinder" placeholder="Search file in cwd..." use:setupInput oninput={onInput} onchange={onChange} onkeydown={onKeydown} /><ul id="fuzzyFinder-results" use:setupResults>{#each rows as row}<li id={row.id} class={row.selected ? "fuzzyFinderMatchSelected" : undefined}>{row.label}</li>{/each}</ul></Modal>{/if}
