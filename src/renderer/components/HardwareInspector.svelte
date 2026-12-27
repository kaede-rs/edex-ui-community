<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";

    let manufacturer = $state("NONE");
    let model = $state("NONE");
    let chassis = $state("NONE");
    let infoUpdater: PollHandle | undefined;

    function trimDataString(str: string | undefined, ...filters: string[]): string {
        return (str ?? "")
            .trim()
            .split(" ")
            .filter((word) => !filters.includes(word))
            .slice(0, 2)
            .join(" ");
    }

    export function updateInfo(): void {
        window.si.system().then((d: { manufacturer: string; model: string }) => {
            window.si.chassis().then((e: { type: string }) => {
                manufacturer = trimDataString(d.manufacturer);
                model = trimDataString(d.model, d.manufacturer, e.type);
                chassis = e.type;
            });
        });
    }

    onMount(() => {
        updateInfo();
        infoUpdater = pollWhileVisible(() => {
            updateInfo();
        }, 20000);
    });
    onDestroy(() => {
        infoUpdater?.clear();
    });
</script>

<div id="mod_hardwareInspector"><div id="mod_hardwareInspector_inner"><div><h1>MANUFACTURER</h1><h2 id="mod_hardwareInspector_manufacturer">{manufacturer}</h2></div><div><h1>MODEL</h1><h2 id="mod_hardwareInspector_model">{model}</h2></div><div><h1>CHASSIS</h1><h2 id="mod_hardwareInspector_chassis">{chassis}</h2></div></div></div>
