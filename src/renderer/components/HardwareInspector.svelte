<script lang="ts">
    import { onMount } from "svelte";

    let manufacturer = $state("NONE");
    let model = $state("NONE");
    let chassis = $state("NONE");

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
                manufacturer = trimDataString(d.manufacturer);
                model = trimDataString(d.model, d.manufacturer, e.type);
                chassis = e.type;
            })
            .catch(() => {
                manufacturer = "ERROR";
                model = "ERROR";
                chassis = "ERROR";
            });
    }

    // Manufacturer/model/chassis are static: fetch once, no re-poll.
    onMount(updateInfo);
</script>

<div id="mod_hardwareInspector" role="region" aria-label="Hardware"><div id="mod_hardwareInspector_inner"><div><h1 role="presentation">MANUFACTURER</h1><h2 role="presentation" id="mod_hardwareInspector_manufacturer">{manufacturer}</h2></div><div><h1 role="presentation">MODEL</h1><h2 role="presentation" id="mod_hardwareInspector_model">{model}</h2></div><div><h1 role="presentation">CHASSIS</h1><h2 role="presentation" id="mod_hardwareInspector_chassis">{chassis}</h2></div></div></div>
