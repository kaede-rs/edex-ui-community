<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

    // Modal rows after the runtime derivation below; the top
    // strip only ever receives the trimmed SiProcessTop shape.
    type Proc = SiProcess & { runtime: Date };
    const w = window;

    let rows = $state<SiProcessTop[]>([]);
    let loaded = $state(false);
    let failed = $state(false);

    let currentlyUpdating = false;
    let listUpdater: PollHandle | undefined;
    let modalUpdater: PollHandle | undefined;
    let modalRemoved: (() => void) | undefined;
    // Re-entry guard: a second process modal would duplicate the
    // processContainer/processList ids and split the updates.
    let processModal: { id: string; closed: boolean; focus: () => void } | undefined;

    export function updateList(): void {
        if (currentlyUpdating) return;

        currentlyUpdating = true;
        // excludeThreads merging happens in main
        // (processesAggTop), so the full list does not cross
        // the bridge every 2s; the modal below uses processes().
        const method = w.settings.excludeThreadsFromToplist === true ? "processesAggTop" : "processesTop";
        w.si[method]()
            .then((data) => {
                // siProxy hands every caller the same cached/pushed
                // object: copy before sort/slice or the shared list
                // shrinks to five rows for every later poll.
                rows = [...data.list]
                    .sort((a, b) => {
                        return (b.cpu - a.cpu) * 100 + b.mem - a.mem;
                    })
                    .slice(0, 5);
                loaded = true;
                failed = false;
                currentlyUpdating = false;
            })
            .catch(() => {
                // Clear aria-busy and show the failure in the
                // placeholder row; next poll retries.
                failed = true;
                currentlyUpdating = false;
            });
    }

    export function processList(): void {
        if (processModal && !processModal.closed) {
            processModal.focus();
            const modalEl = document.getElementById(`modal_${processModal.id}`);
            const buttons = modalEl?.querySelectorAll("button");
            buttons?.[buttons.length - 1]?.focus();
            return;
        }
        let sortKey: string | null | undefined;
        let ascending = false;
        let removed = false;
        let currentlyUpdating = false;
        let refreshQueued = false;
        let updateInterval: PollHandle | undefined;
        const rowByKey = new Map<string, HTMLTableRowElement>();

        function setSortKey(fieldName: string | null): void {
            if (sortKey === fieldName) {
                if (ascending) {
                    sortKey = undefined;
                    ascending = false;
                } else {
                    ascending = true;
                }
            } else {
                sortKey = fieldName;
                ascending = false;
            }
        }

        function formatRuntime(ms: number): string {
            const msInDay = 24 * 60 * 60 * 1000;
            const days = Math.floor(ms / msInDay);
            let remainingMS = ms % msInDay;

            const msInHour = 60 * 60 * 1000;
            const hours = Math.floor(remainingMS / msInHour);
            remainingMS = ms % msInHour;

            const msInMin = 60 * 1000;
            const minutes = Math.floor(remainingMS / msInMin);
            remainingMS = ms % msInMin;

            const seconds = Math.floor(remainingMS / 1000);

            return `${days < 10 ? "0" : ""}${days}:${hours < 10 ? "0" : ""}${hours}:${minutes < 10 ? "0" : ""}${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
        }

        function updateProcessList(): void {
            if (document.hidden) return;
            if (currentlyUpdating) {
                // A sort click during a poll must still land now,
                // not at the next poll tick.
                refreshQueued = true;
                return;
            }
            currentlyUpdating = true;
            w.si
                .processes()
                .then((data) => {
                    // Work on copies: merging/runtime below must not
                    // accumulate into siProxy's shared process rows.
                    let procs = data.list.map((proc) => ({ ...proc }));
                    if (w.settings.excludeThreadsFromToplist === true) {
                        // Merge same-name rows into the first
                        // (lowest pid after sort) via Map, not an
                        // O(n^2) findIndex filter per refresh.
                        const firstByName = new Map<string, SiProcess>();
                        procs = procs
                            .sort((a, b) => {
                                return a.pid - b.pid;
                            })
                            .filter((e) => {
                                const first = firstByName.get(e.name);
                                if (first) {
                                    first.cpu = first.cpu + e.cpu;
                                    first.mem = first.mem + e.mem;
                                    return false;
                                }
                                firstByName.set(e.name, e);
                                return true;
                            });
                    }

                    // Parse started once: the Started comparator
                    // would otherwise re-parse both rows per compare.
                    const startedMs = new Map<SiProcess, number>();
                    procs.forEach((proc) => {
                        const started = Date.parse(proc.started);
                        startedMs.set(proc, started);
                        proc.runtime = new Date(Date.now() - started);
                    });

                    currentlyUpdating = false;
                    // runtime was assigned to every row just above.
                    const list = (procs as Proc[]).sort((a, b) => {
                        switch (sortKey) {
                            case "PID":
                                if (ascending) return a.pid - b.pid;
                                else return b.pid - a.pid;
                            case "Name":
                                return ascending ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name);
                            case "User":
                                return ascending ? a.user.localeCompare(b.user) : b.user.localeCompare(a.user);
                            case "CPU":
                                if (ascending) return a.cpu - b.cpu;
                                else return b.cpu - a.cpu;
                            case "Memory":
                                if (ascending) return a.mem - b.mem;
                                else return b.mem - a.mem;
                            case "State":
                                return ascending ? a.state.localeCompare(b.state) : b.state.localeCompare(a.state);
                            case "Started":
                                if (ascending) return (startedMs.get(a) as number) - (startedMs.get(b) as number);
                                else return (startedMs.get(b) as number) - (startedMs.get(a) as number);
                            case "Runtime":
                                if (ascending) return a.runtime.getTime() - b.runtime.getTime();
                                else return b.runtime.getTime() - a.runtime.getTime();
                            default:
                                return (b.cpu - a.cpu) * 100 + b.mem - a.mem;
                        }
                    });

                    if (removed) updateInterval?.clear();
                    else {
                        // Row reuse keyed by pid+started: rebuilding
                        // every row's innerHTML each refresh re-parsed
                        // and re-laid-out the whole table even when
                        // only cpu/mem moved. Reused rows keep their
                        // cells; only changed text is written, and
                        // appending in sorted order reorders in place.
                        // Same rows, same order, same markup.
                        const fragment = document.createDocumentFragment();
                        const seen = new Set<string>();
                        list.forEach((proc) => {
                            const key = `${proc.pid}\0${proc.started}`;
                            seen.add(key);
                            let el = rowByKey.get(key);
                            if (!el) {
                                el = document.createElement("tr");
                                el.setAttribute("role", "row");
                                // eslint-disable-next-line no-restricted-syntax -- existing innerHTML site (static/escaped content)
                                el.innerHTML = `<td role="cell" class="pid"></td>
                            <td role="cell" class="name"></td>
                            <td role="cell" class="user"></td>
                            <td role="cell" class="cpu"></td>
                            <td role="cell" class="mem"></td>
                            <td role="cell" class="state"></td>
                            <td role="cell" class="started"></td>
                            <td role="cell" class="runtime"></td>`;
                                rowByKey.set(key, el);
                            }
                            const values = [
                                String(proc.pid),
                                proc.name,
                                proc.user,
                                `${Math.round(proc.cpu * 10) / 10}%`,
                                `${Math.round(proc.mem * 10) / 10}%`,
                                proc.state,
                                proc.started,
                                formatRuntime(proc.runtime.getTime()),
                            ];
                            for (let i = 0; i < values.length; i++) {
                                const cell = el.children[i] as HTMLElement;
                                if (cell.textContent !== values[i]) cell.textContent = values[i] as string;
                            }
                            const nameCell = el.children[1] as HTMLElement;
                            if (nameCell.title !== proc.name) nameCell.title = proc.name;
                            fragment.append(el);
                        });
                        for (const key of rowByKey.keys()) {
                            if (!seen.has(key)) rowByKey.delete(key);
                        }
                        document.getElementById("processList")?.replaceChildren(fragment);
                    }
                })
                .catch(() => {
                    currentlyUpdating = false;
                    // Modal list failed too: say so in place of
                    // the placeholder row (next poll replaces it).
                    if (!removed) {
                        const cell = document.querySelector("#processList td");
                        if (cell && cell.textContent === "--") cell.textContent = "UNAVAILABLE";
                    }
                })
                .finally(() => {
                    if (refreshQueued && !removed) {
                        refreshQueued = false;
                        updateProcessList();
                    }
                });
        }

        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        w.keyboard.detach();
        const modal = new w.Modal(
            {
                type: "custom",
                // Non-blocking (no background inert, terminal
                // stays clickable), but focus lands on Close
                // below so Escape can close it from the keyboard.
                focus: false,
                title: "Active Processes",
                html: `
<table id="processContainer" role="table" aria-label="Active processes">
    <thead role="rowgroup">
        <tr role="row">
            <th scope="col" role="columnheader" aria-sort="none" class="pid header"><button type="button">PID</button></th>
            <th scope="col" role="columnheader" aria-sort="none" class="name header"><button type="button">Name</button></th>
            <th scope="col" role="columnheader" aria-sort="none" class="user header"><button type="button">User</button></th>
            <th scope="col" role="columnheader" aria-sort="none" class="cpu header"><button type="button">CPU</button></th>
            <th scope="col" role="columnheader" aria-sort="none" class="mem header"><button type="button">Memory</button></th>
            <th scope="col" role="columnheader" aria-sort="none" class="state header"><button type="button">State</button></th>
            <th scope="col" role="columnheader" aria-sort="none" class="started header"><button type="button">Started</button></th>
            <th scope="col" role="columnheader" aria-sort="none" class="runtime header"><button type="button">Runtime</button></th>
        </tr>
    </thead>
    <tbody id="processList" role="rowgroup">
        <tr role="row"><td role="cell" colspan="8">--</td></tr>
    </tbody>
  </table>`,
            },
            () => {
                removed = true;
                if (processModal?.id === modal.id) processModal = undefined;
                updateInterval?.clear();
                if (opener?.isConnected && opener !== document.body) opener.focus();
                else w.term[w.currentTerm]?.term.focus();
            }
        );
        processModal = modal;
        modalRemoved = () => {
            removed = true;
        };

        const headers = document.querySelectorAll("#processContainer .header");
        for (const header of headers) {
            const title = header.textContent as string;
            const button = header.querySelector("button") as HTMLButtonElement;
            // Click anywhere on the header cell sorts; the
            // button inside is the keyboard/AT target (native
            // Enter/Space activation, name = column + arrow).
            header.addEventListener("click", () => {
                for (const other of headers) {
                    const otherButton = other.querySelector("button") as HTMLButtonElement;
                    otherButton.textContent = (otherButton.textContent as string)
                        .replace("\u25B2", "")
                        .replace("\u25BC", "");
                    other.setAttribute("aria-sort", "none");
                }
                setSortKey(title);
                if (sortKey) {
                    button.textContent = `${title}${ascending ? "\u25B2" : "\u25BC"}`;
                    header.setAttribute("aria-sort", ascending ? "ascending" : "descending");
                }
                updateProcessList();
            });
        }

        updateProcessList();
        w.keyboard.attach();
        const modalEl = document.getElementById(`modal_${modal.id}`);
        const closeButton = modalEl?.querySelectorAll("button");
        closeButton?.[closeButton.length - 1]?.focus();
        // 2s: the si process data refreshes on the same cadence
        // as the top strip; polling at 1s re-rendered identical
        // data every other tick.
        updateInterval = pollWhileVisible(updateProcessList, 2000);
        modalUpdater = updateInterval;
    }

    onMount(() => {
        updateList();
        listUpdater = pollWhileVisible(() => {
            updateList();
        }, 2000);
    });

    onDestroy(() => {
        listUpdater?.clear();
        modalUpdater?.clear();
        modalRemoved?.();
    });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div id="mod_toplist" aria-busy={!loaded && !failed} tabindex="-1" onclick={processList}><h2><button type="button" class="mod_toplist_open" aria-label="Open active processes" onclick={(e) => { e.stopPropagation(); processList(); }}>TOP PROCESSES<i>PID | NAME | CPU | MEM</i></button></h2><br /><!-- svelte-ignore node_invalid_placement_ssr -- rows append directly to table; no SSR --><table id="mod_toplist_table">{#if rows.length === 0}<tr><td>--</td><td><strong>{failed ? "UNAVAILABLE" : "--"}</strong></td><td>--</td><td>--</td></tr>{/if}{#each rows as proc, i (i)}<tr><td>{proc.pid}</td><td title={proc.name}><strong>{proc.name}</strong></td><td>{Math.round(proc.cpu * 10) / 10}%</td><td>{Math.round(proc.mem * 10) / 10}%</td></tr>{/each}</table></div>
