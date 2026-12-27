<script module lang="ts">
    import type { FuzzyFinderHandle, ModalHandle } from "./componentTypes.js";

    export type { FuzzyFinderHandle };
</script>

<script lang="ts">
    import Modal from "./Modal.svelte";
    import { quoteShellArg } from "../../lib/shellQuote.js";

    let props: { handle: FuzzyFinderHandle } = $props();
    // svelte-ignore state_referenced_locally -- handle/props settled at mount, never reassigned
    const { handle } = props;

    type CwdFile = { name: string; type: string };
    type ResultRow = { id?: string; label: string; selected: boolean };

    // Renderer globals produced elsewhere (see boot.ts/context.ts).
    const w = window;

    const blocked = Boolean(document.getElementById("fuzzyFinder") || document.getElementById("settingsEditor"));

    const disp = {} as ModalHandle;
    // Placeholder rows, replaced by search("") at setup.
    let rows = $state<ResultRow[]>([
        { label: "", selected: true },
        { label: "", selected: false },
        { label: "", selected: false },
        { label: "", selected: false },
        { label: "", selected: false },
    ]);
    let input: HTMLInputElement;

    // Lowercased names cached per listing (cwd array identity:
    // readFS replaces it wholesale), not re-lowered per keystroke.
    let lowerCacheFiles: CwdFile[] | null = null;
    let lowerCache: string[] = [];

    function search(text: string): void {
        const files = w.fsDisp.cwd;
        const needle = text.toLowerCase();
        if (files !== lowerCacheFiles) {
            lowerCacheFiles = files;
            lowerCache = files.map((file) => file.name.toLowerCase());
        }
        // First five matches in cwd order, then stop instead of
        // walking the whole listing. The lowercase name rides
        // along so the prefix sort allocates nothing.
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
        // Prefix matches first; stable sort keeps cwd order
        // inside each group.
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
        const file = document.querySelector("li.fuzzyFinderMatchSelected")?.textContent ?? "";
        if (file === "No results" || file.length <= 0) {
            disp.close();
            return;
        }
        try {
            const filePath = await w.edex.fs.resolvePath(w.fsDisp.dirpath, file);
            w.term[w.currentTerm]?.write(
                quoteShellArg(filePath, w.edexAppInfo.platform, w.edexAppInfo.resolvedShell ?? w.settings.shell)
            );
        } catch (err) {
            // Control-char filename / resolve failure: refuse to
            // type it, but never leave the modal wedged open.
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
            case "ArrowUp": {
                selectedEl = document.querySelector("li.fuzzyFinderMatchSelected") as HTMLElement;
                // "No results" row has no match id: arrows are a
                // no-op, not a deselect-everything NaN selection.
                if (!selectedEl?.id.startsWith("fuzzyFinderMatch-")) break;
                selected = Number(selectedEl.id.slice(17));
                const count = rows.filter((row) => row.id).length;
                next =
                    e.key === "ArrowDown"
                        ? (selected + 1) % count
                        : (selected - 1 + count) % count;
                selectRow(`fuzzyFinderMatch-${next}`);
                e.preventDefault();
                break;
            }
            default:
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
    ><input type="search" id="fuzzyFinder" aria-label="Search file in cwd" placeholder="Search file in cwd..." use:setupInput oninput={onInput} onchange={onChange} onkeydown={onKeydown} /><ul id="fuzzyFinder-results" role="listbox" aria-label="Matching files" use:setupResults>{#each rows as row}<li id={row.id} role="option" aria-selected={row.selected} class={row.selected ? "fuzzyFinderMatchSelected" : undefined}>{row.label}</li>{/each}</ul></Modal>{/if}
