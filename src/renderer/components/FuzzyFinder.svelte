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
    const activeDescendant = $derived(rows.find((row) => row.selected && row.id)?.id);
    const resultCount = $derived(rows.filter((row) => row.id).length);
    const statusText = $derived(
        resultCount === 0 ? "No results" : `${resultCount} result${resultCount === 1 ? "" : "s"}`
    );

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
        // Collect every match before ranking: stopping at the
        // first five substring hits hid prefix matches later in
        // the listing. The lowercase name rides along so the
        // prefix sort allocates nothing.
        const results: { file: CwdFile; lower: string }[] = [];
        for (let i = 0; i < files.length; i++) {
            const file = files[i] as CwdFile;
            if (file.type === "showDisks" || file.type === "up") continue;
            const lower = lowerCache[i] as string;
            if (lower.includes(needle)) results.push({ file, lower });
        }
        // Prefix matches first; stable sort keeps cwd order
        // inside each group.
        results.sort(
            (a, b) => Number(b.lower.startsWith(needle)) - Number(a.lower.startsWith(needle))
        );
        results.length = Math.min(results.length, 5);

        const next: ResultRow[] = [];
        if (results.length === 0) {
            // Not a selectable option: no id, never selected, so a
            // real file named "No results" stays submittable.
            next.push({ label: "No results", selected: false });
        }
        results.forEach(({ file }, index: number) => {
            next.push({ id: `fuzzyFinderMatch-${index}`, label: file.name, selected: index === 0 });
        });
        for (let index = Math.max(results.length, 1); index < 5; index++) {
            next.push({ label: "", selected: false });
        }
        rows = next;
    }

    // Single-flight + generation: Enter and the Select button
    // both submit, and a cancel (modal close) during the async
    // resolve must not type into the terminal afterwards. The
    // generation is bumped by onclose; submit only writes while
    // its generation is still current.
    let submitInFlight: Promise<void> | null = null;
    let submitGeneration = 0;
    function submit(): Promise<void> {
        if (submitInFlight) return submitInFlight;
        const generation = submitGeneration;
        const pending = submitOnce(generation).finally(() => {
            if (submitInFlight === pending) submitInFlight = null;
        });
        submitInFlight = pending;
        return pending;
    }
    async function submitOnce(generation: number): Promise<void> {
        // Selected row from state, not DOM text: the placeholder
        // "No results" row has no id and cannot be picked, while
        // a file with that exact name can.
        const file = rows.find((row) => row.selected && row.id)?.label ?? "";
        if (file.length <= 0) {
            disp.close();
            return;
        }
        // Fix the target tab at submit start: resolving is async,
        // and a tab switch landing meanwhile must not receive a
        // path meant for the tab the finder was opened from.
        const target = w.term[w.currentTerm];
        try {
            const filePath = await w.edex.fs.resolvePath(w.fsDisp.dirpath, file);
            if (generation !== submitGeneration) return; // cancelled while resolving
            target?.write(
                quoteShellArg(filePath, w.edexAppInfo.platform, w.edexAppInfo.resolvedShell ?? w.settings.shell)
            );
        } catch (err) {
            // Control-char filename / resolve failure: refuse to
            // type it, but never leave the modal wedged open.
            console.warn(err);
        }
        if (generation === submitGeneration) disp.close();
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
            submitGeneration++;
            delete (w as Partial<typeof w>).activeFuzzyFinder;
            w.keyboard.attach();
            w.term[w.currentTerm]?.term.focus();
        }}
        handle={disp}
    ><input type="search" id="fuzzyFinder" role="combobox" aria-expanded="true" aria-controls="fuzzyFinder-results" aria-activedescendant={activeDescendant} aria-autocomplete="list" aria-label="Search file in cwd" placeholder="Search file in cwd..." use:setupInput oninput={onInput} onchange={onChange} onkeydown={onKeydown} /><ul id="fuzzyFinder-results" role="listbox" aria-label="Matching files" use:setupResults>{#each rows as row}{#if row.id}<li id={row.id} role="option" aria-selected={row.selected} title={row.label} class={row.selected ? "fuzzyFinderMatchSelected" : undefined}>{row.label}</li>{:else}<li role="presentation" aria-hidden={row.label === "" ? "true" : undefined}>{row.label}</li>{/if}{/each}</ul><span class="fuzzyFinderStatus" role="status" aria-live="polite">{statusText}</span></Modal>{/if}
