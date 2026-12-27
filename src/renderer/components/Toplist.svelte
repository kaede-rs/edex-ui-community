<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

    // Modal rows after the runtime derivation below; the top
    // strip only ever receives the trimmed SiProcessTop shape.
    type Proc = SiProcess & { runtime: Date };
    const w = window;

    let rows = $state<SiProcessTop[]>([]);

    let currentlyUpdating = false;
    let listUpdater: PollHandle | undefined;
    let modalUpdater: PollHandle | undefined;
    let modalRemoved: (() => void) | undefined;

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
                currentlyUpdating = false;
            })
            .catch(() => {
                currentlyUpdating = false;
            });
    }

    export function processList(): void {
        let sortKey: string | null | undefined;
        let ascending = false;
        let removed = false;
        let currentlyUpdating = false;
        let updateInterval: PollHandle | undefined;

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
            if (document.hidden || currentlyUpdating) return;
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
                        // O(n^2) findIndex filter per 1s refresh.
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
                        // One fragment append + one replaceChildren:
                        // per-row append/remove forced a layout pass
                        // per process on every 1s refresh. Same rows,
                        // same order, same markup.
                        const fragment = document.createDocumentFragment();
                        list.forEach((proc) => {
                            const el = document.createElement("tr");
                            // eslint-disable-next-line no-restricted-syntax -- existing innerHTML site (static/escaped content)
                            el.innerHTML = `<td class="pid">${proc.pid}</td>
                            <td class="name" title="${w._escapeHtml(proc.name)}">${w._escapeHtml(proc.name)}</td>
                            <td class="user">${w._escapeHtml(proc.user)}</td>
                            <td class="cpu">${Math.round(proc.cpu * 10) / 10}%</td>
                            <td class="mem">${Math.round(proc.mem * 10) / 10}%</td>
                            <td class="state">${w._escapeHtml(proc.state)}</td>
                            <td class="started">${w._escapeHtml(proc.started)}</td>
                            <td class="runtime">${formatRuntime(proc.runtime.getTime())}</td>`;
                            fragment.append(el);
                        });
                        document.getElementById("processList")?.replaceChildren(fragment);
                    }
                })
                .catch(() => {
                    currentlyUpdating = false;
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
<table id="processContainer">
    <thead>
        <tr>
            <td class="pid header">PID</td>
            <td class="name header">Name</td>
            <td class="user header">User</td>
            <td class="cpu header">CPU</td>
            <td class="mem header">Memory</td>
            <td class="state header">State</td>
            <td class="started header">Started</td>
            <td class="runtime header">Runtime</td>
        </tr>
    </thead>
    <tbody id="processList">
        <tr><td colspan="8">--</td></tr>
    </tbody>
  </table>`,
            },
            () => {
                removed = true;
                updateInterval?.clear();
                if (opener?.isConnected && opener !== document.body) opener.focus();
                else w.term[w.currentTerm]?.term.focus();
            }
        );
        modalRemoved = () => {
            removed = true;
        };

        const headers = document.querySelectorAll("#processContainer .header");
        for (const header of headers) {
            const title = header.textContent;
            header.setAttribute("tabindex", "0");
            header.setAttribute("aria-label", `Sort by ${title}`);
            (header as HTMLElement).addEventListener("keydown", (e: KeyboardEvent) => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    (header as HTMLElement).click();
                }
            });
            header.addEventListener("click", () => {
                for (const header of headers) {
                    header.textContent = (header.textContent as string).replace("\u25B2", "").replace("\u25BC", "");
                }
                setSortKey(title);
                if (sortKey) {
                    header.textContent = `${title}${ascending ? "\u25B2" : "\u25BC"}`;
                }
            });
        }

        updateProcessList();
        w.keyboard.attach();
        const modalEl = document.getElementById(`modal_${modal.id}`);
        const closeButton = modalEl?.querySelectorAll("button");
        closeButton?.[closeButton.length - 1]?.focus();
        updateInterval = pollWhileVisible(updateProcessList, 1000);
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

<div id="mod_toplist" role="button" tabindex="0" aria-label="Open active processes" onclick={processList} onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); processList(); } }}><h1>TOP PROCESSES<i>PID | NAME | CPU | MEM</i></h1><br /><!-- svelte-ignore node_invalid_placement_ssr -- rows append directly to table; no SSR --><table id="mod_toplist_table">{#if rows.length === 0}<tr><td>--</td><td><strong>--</strong></td><td>--</td><td>--</td></tr>{/if}{#each rows as proc, i (i)}<tr><td>{proc.pid}</td><td title={proc.name}><strong>{proc.name}</strong></td><td>{Math.round(proc.cpu * 10) / 10}%</td><td>{Math.round(proc.mem * 10) / 10}%</td></tr>{/each}</table></div>
