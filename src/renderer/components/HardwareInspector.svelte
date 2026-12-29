<script lang="ts">
    import { onMount } from "svelte";

    let loaded = $state(false);
    let manufacturer = $state("--");
    let model = $state("--");
    let chassis = $state("--");
    // Full strings for the title tooltips: visible text is
    // trimmed to two words, the tooltip must not repeat the
    // trimmed form.
    let manufacturerFull = $state("--");
    let modelFull = $state("--");

    function trimDataString(str: string | undefined, ...filters: string[]): string {
        return (str ?? "")
            .trim()
            .split(" ")
            .filter((word) => !filters.includes(word))
            .slice(0, 2)
            .join(" ");
    }

    export function updateInfo(): void {
        // A failed si call must not leave the panel stuck on
        // NONE forever with an unhandled rejection: show the
        // failure in place of the values it could not read.
        window.si
            .system()
            .then(async (d: { manufacturer: string; model: string }) => {
                const e = (await window.si.chassis()) as { type: string };
                manufacturerFull = d.manufacturer?.trim() || "--";
                modelFull = d.model?.trim() || "--";
                manufacturer = trimDataString(d.manufacturer) || "--";
                model = trimDataString(d.model, d.manufacturer, e.type) || "--";
                chassis = e.type || "--";
                loaded = true;
            })
            .catch(() => {
                manufacturer = "ERROR";
                model = "ERROR";
                chassis = "ERROR";
                manufacturerFull = "ERROR";
                modelFull = "ERROR";
                loaded = true;
            });
    }

    // Manufacturer/model/chassis are static: fetch once, no re-poll.
    onMount(updateInfo);
</script>

<div id="mod_hardwareInspector" aria-busy={!loaded}><div id="mod_hardwareInspector_inner"><div><h2>MANUFACTURER</h2><p id="mod_hardwareInspector_manufacturer" title={manufacturerFull}>{manufacturer}</p></div><div><h2>MODEL</h2><p id="mod_hardwareInspector_model" title={modelFull}>{model}</p></div><div><h2>CHASSIS</h2><p id="mod_hardwareInspector_chassis" title={chassis}>{chassis}</p></div></div></div>
