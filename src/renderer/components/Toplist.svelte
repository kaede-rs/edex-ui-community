<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

    type Proc = SiProcess;
    const w = window;

    let rows = $state<Proc[]>([]);

    let currentlyUpdating = false;
    let listUpdater: PollHandle | undefined;
    let modalUpdater: PollHandle | undefined;
    let modalRemoved: (() => void) | undefined;

    export function updateList(): void {
        if (currentlyUpdating) return;

        currentlyUpdating = true;
        // excludeThreads merging happens in main now
        // (processesAggTop): the full process list no
        // longer crosses IPC every 2s just to be merged here. The
        // process-list modal below still uses full processes().
        const method = w.settings.excludeThreadsFromToplist === true ? "processesAggTop" : "processesTop";
        w.si[method]()
            .then((data) => {
                rows = data.list
                    .sort((a, b) => {
                        return (b.cpu - a.cpu) * 100 + b.mem - a.mem;
                    })
                    .splice(0, 5);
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
                    if (w.settings.excludeThreadsFromToplist === true) {
                        // Merge same-name rows into the first (lowest
                        // pid after sort) via Map: the findIndex
                        // filter was O(n^2) on every 1s modal refresh.
                        const firstByName = new Map<string, Proc>();
                        data.list = data.list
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

                    data.list.forEach((proc) => {
                        proc.runtime = new Date(Date.now() - Date.parse(proc.started));
                    });

                    currentlyUpdating = false;
                    const list = data.list.sort((a, b) => {
                        switch (sortKey) {
                            case "PID":
                                if (ascending) return a.pid - b.pid;
                                else return b.pid - a.pid;
                            case "Name":
                                if (ascending) {
                                    if (a.name > b.name) return -1;
                                    if (a.name < b.name) return 1;
                                    return 0;
                                } else {
                                    if (a.name < b.name) return -1;
                                    if (a.name > b.name) return 1;
                                    return 0;
                                }
                            case "User":
                                if (ascending) {
                                    if (a.user > b.user) return -1;
                                    if (a.user < b.user) return 1;
                                    return 0;
                                } else {
                                    if (a.user < b.user) return -1;
                                    if (a.user > b.user) return 1;
                                    return 0;
                                }
                            case "CPU":
                                if (ascending) return a.cpu - b.cpu;
                                else return b.cpu - a.cpu;
                            case "Memory":
                                if (ascending) return a.mem - b.mem;
                                else return b.mem - a.mem;
                            case "State":
                                if (a.state < b.state) return -1;
                                if (a.state > b.state) return 1;
                                return 0;
                            case "Started":
                                if (ascending) return Date.parse(a.started) - Date.parse(b.started);
                                else return Date.parse(b.started) - Date.parse(a.started);
                            case "Runtime":
                                if (ascending) return a.runtime.getTime() - b.runtime.getTime();
                                else return b.runtime.getTime() - a.runtime.getTime();
                            default:
                                // default to the same sorting as the toplist
                                return (b.cpu - a.cpu) * 100 + b.mem - a.mem;
                        }
                    });

                    if (removed) updateInterval.clear();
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
                            <td class="name">${w._escapeHtml(proc.name)}</td>
                            <td class="user">${w._escapeHtml(proc.user)}</td>
                            <td class="cpu">${Math.round(proc.cpu * 10) / 10}%</td>
                            <td class="mem">${Math.round(proc.mem * 10) / 10}%</td>
                            <td class="state">${w._escapeHtml(proc.state)}</td>
                            <td class="started">${w._escapeHtml(proc.started)}</td>
                            <td class="runtime">${formatRuntime(proc.runtime.getTime())}</td>`;
                            fragment.append(el);
                        });
                        (document.getElementById("processList") as HTMLElement).replaceChildren(fragment);
                    }
                })
                .catch(() => {
                    currentlyUpdating = false;
                });
        }

        w.keyboard.detach();
        new w.Modal(
            {
                type: "custom",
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
    </tbody>
  </table>`,
            },
            () => {
                removed = true;
                //updateInterval.clear();
            }
        );
        modalRemoved = () => {
            removed = true;
        };

        const headers = document.getElementsByClassName("header");
        for (const header of headers) {
            const title = header.textContent;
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
        w.term[w.currentTerm]!.term.focus();
        const updateInterval = pollWhileVisible(updateProcessList, 1000);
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

<!-- svelte-ignore a11y_click_events_have_key_events -- ported markup: click opens the process list, no keyboard equivalent upstream -->
<!-- svelte-ignore a11y_no_static_element_interactions -- ported markup, see above -->
<div id="mod_toplist" onclick={processList}><h1>TOP PROCESSES<i>PID | NAME | CPU | MEM</i></h1><br /><!-- svelte-ignore node_invalid_placement_ssr -- rows append directly to table as the class version did; no SSR --><table id="mod_toplist_table">{#each rows as proc, i (i)}<tr><td>{proc.pid}</td><td><strong>{proc.name}</strong></td><td>{Math.round(proc.cpu * 10) / 10}%</td><td>{Math.round(proc.mem * 10) / 10}%</td></tr>{/each}</table></div>
