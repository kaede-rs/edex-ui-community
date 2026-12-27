<script lang="ts">
    // Only the boot screen renders here; boot.ts mounts the rest
    // at fixed points/times, so DOM order/animation timing hold.
    import BootLog from "./components/BootLog.svelte";
</script>

<BootLog />
