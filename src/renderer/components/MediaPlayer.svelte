<script lang="ts">
    import { onDestroy, onMount } from "svelte";

    type Icon = { width: number; height: number; svg: string };

    let {
        type,
        path,
        icons,
    }: { type: string; path: string; icons: Record<string, Icon> } = $props();

    const w = window;
    const iconcolor = `rgb(${w.theme.r}, ${w.theme.g}, ${w.theme.b})`;
    // views:// cannot load an absolute fs path; main registers
    // the file on the loopback side channel (Range-capable for
    // seeking) and hands back a token URL.
    let src = $state("");

    let mediaContainer: HTMLElement;
    // svelte-ignore non_reactive_update -- bind:this target, read imperatively
    let media: HTMLMediaElement;
    let mediaControls: HTMLElement;
    let playpause: HTMLElement;
    let volumeIcon: HTMLElement;
    let volume: HTMLElement;
    let volumeBar: HTMLElement;
    let progress: HTMLElement;
    let progressBar: HTMLElement;
    // svelte-ignore non_reactive_update -- bind:this target, read imperatively
    let fullscreenBtn: HTMLElement | undefined;
    let mediaTime: HTMLElement;

    let volumeDrag = false;
    let destroyed = false;
    let fsControlsVisible = true;
    let fullscreenTimeout: ReturnType<typeof setTimeout> | null = null;
    let handleFullscreenControlsBound: (() => void) | null = null;

    function iconHtml(name: string): string {
        const icon = icons[name] as Icon;
        return `<svg viewBox="0 0 ${icon.width} ${icon.height}" fill="${iconcolor}">${icon.svg}</svg>`;
    }

    function changeButtonState(): void {
        if (media.paused || media.ended) {
            playpause.setAttribute("data-state", "play");
            playpause.innerHTML = iconHtml("play");
        } else {
            playpause.setAttribute("data-state", "pause");
            playpause.innerHTML = iconHtml("pause");
        }
    }

    function setFullscreenData(state: boolean): void {
        if (!fullscreenBtn) return;
        mediaContainer.setAttribute("data-fullscreen", String(!!state));
        fullscreenBtn.setAttribute("data-state", state ? "cancel-fullscreen" : "go-fullscreen");
        fullscreenBtn.innerHTML = iconHtml(state ? "fullscreen-exit" : "fullscreen");
    }

    function handleFullscreen(): void {
        if (document.fullscreenElement) {
            document.exitFullscreen().catch((err: unknown) => console.warn(err));
            setFullscreenData(false);
            if (handleFullscreenControlsBound) {
                mediaContainer.removeEventListener("mousemove", handleFullscreenControlsBound);
            }
            fsControlsVisible = true;
            if (fullscreenTimeout) clearTimeout(fullscreenTimeout);
            fullscreenVisible();
        } else {
            mediaContainer.requestFullscreen().catch((err: unknown) => console.warn(err));
            setFullscreenData(true);
            fsControlsVisible = false;
            fullscreenHidden();
            if (!handleFullscreenControlsBound) {
                handleFullscreenControlsBound = () => handleFullscreenControls();
            }
            mediaContainer.addEventListener("mousemove", handleFullscreenControlsBound);
        }
    }

    function handleFullscreenControls(): void {
        // Every move extends the window; arming only on the
        // hidden->visible edge hid controls mid-activity.
        if (!fsControlsVisible) {
            fsControlsVisible = true;
            fullscreenVisible();
        }
        if (fullscreenTimeout) clearTimeout(fullscreenTimeout);
        fullscreenTimeout = setTimeout(() => {
            fsControlsVisible = false;
            fullscreenHidden();
        }, 2000);
    }

    function fullscreenHidden(): void {
        mediaContainer.style.cursor = "none";
        mediaControls.classList.add("fullscreen_hidden");
    }

    function fullscreenVisible(): void {
        mediaContainer.style.cursor = "default";
        mediaControls.classList.remove("fullscreen_hidden");
    }

    function mediaTimeToHMS(time: number): string {
        let seconds = parseInt(String(time), 10);
        const hours = Math.trunc(seconds / 3600);
        seconds = seconds % 3600;
        const minutes = Math.trunc(seconds / 60);
        seconds = seconds % 60;
        return (
            (hours < 10 ? "0" : "") + hours + ":" +
            (minutes < 10 ? "0" : "") + minutes + ":" +
            (seconds < 10 ? "0" : "") + seconds
        );
    }

    function updateVolume(x: number): void {
        let vol =
            (x - (volumeBar.offsetLeft + ((volumeBar.offsetParent as HTMLElement | null)?.offsetLeft ?? 0))) /
            volumeBar.clientWidth;
        if (vol > 1) vol = 1;
        if (vol < 0) vol = 0;
        volumeBar.style.clip = "rect(0px, " + (vol * 100) / 20 + "vw,2vh,0px)";
        media.volume = vol;
        updateVolumeIcon(vol);
    }

    function updateVolumeIcon(vol: number): void {
        volumeIcon.innerHTML = iconHtml(vol > 0 ? "volume" : "mute");
    }

    const onFullscreenChange = (): void => setFullscreenData(!!document.fullscreenElement);
    const onDocMouseUp = (e: MouseEvent): void => {
        if (volumeDrag) {
            volumeDrag = false;
            updateVolume(e.pageX);
        }
    };
    const onDocMouseMove = (e: MouseEvent): void => {
        if (volumeDrag) updateVolume(e.pageX);
    };

    onMount(() => {
        w.edex.fs
            .mediaUrl(path)
            .then((url: string) => {
                if (destroyed) return;
                src = url;
                media.load();
            })
            .catch((e: unknown) => w.edex.log.log("error", `MediaPlayer: ${String(e)}`));
        media.controls = false;
        mediaControls.setAttribute("data-state", "visible");
        media.addEventListener("loadedmetadata", () => {
            mediaTime.textContent = "00:00:00";
        });
        media.addEventListener("play", () => changeButtonState(), false);
        media.addEventListener("pause", () => changeButtonState(), false);
        media.addEventListener("timeupdate", () => {
            if (!Number.isFinite(media.duration) || media.duration <= 0) return;
            progressBar.style.width = Math.floor((media.currentTime / media.duration) * 100) + "%";
            mediaTime.textContent = mediaTimeToHMS(media.currentTime);
        });
        document.addEventListener("fullscreenchange", onFullscreenChange);
        document.addEventListener("mouseup", onDocMouseUp);
        document.addEventListener("mousemove", onDocMouseMove);
    });

    onDestroy(() => {
        destroyed = true;
        document.removeEventListener("fullscreenchange", onFullscreenChange);
        document.removeEventListener("mouseup", onDocMouseUp);
        document.removeEventListener("mousemove", onDocMouseMove);
        if (handleFullscreenControlsBound) {
            mediaContainer?.removeEventListener("mousemove", handleFullscreenControlsBound);
        }
        if (fullscreenTimeout) clearTimeout(fullscreenTimeout);
        if (media) {
            media.pause();
            media.removeAttribute("src");
            media.load();
        }
    });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -- ported markup: controls are mouse/touch targets, keyboard control is the terminal's -->
<!-- svelte-ignore a11y_no_static_element_interactions -- ported markup, see above -->
<div><div class="media_container" data-fullscreen="false" bind:this={mediaContainer}>{#if type === "audio"}<audio class="media fsDisp_mediaDisp" preload="auto" bind:this={media}><source src={src} />Unsupported audio format!</audio>{:else}<video class="media fsDisp_mediaDisp" preload="auto" bind:this={media}><source src={src} />Unsupported video format!</video>{/if}<div class="media_controls" data-state="hidden" bind:this={mediaControls}><div class="playpause media_button" data-state="play" bind:this={playpause} onclick={() => (media.paused || media.ended ? media.play().catch((err: unknown) => console.warn(err)) : media.pause())}><svg viewBox="0 0 {icons['play']!.width} {icons['play']!.height}" fill={iconcolor}>{@html icons['play']!.svg}</svg></div><div class="progress_container"><div class="progress" bind:this={progress} onclick={(e) => { if (!Number.isFinite(media.duration)) return; const pos = Math.min(1, Math.max(0, (e.pageX - (progress.offsetLeft + ((progress.offsetParent as HTMLElement | null)?.offsetLeft ?? 0))) / progress.offsetWidth)); media.currentTime = pos * media.duration; }}><span class="progress_bar" bind:this={progressBar}></span></div></div><div class="media_time" bind:this={mediaTime}>00:00:00</div><div class="volume_icon" bind:this={volumeIcon} onclick={() => { media.muted = !media.muted; if (media.muted) volumeIcon.innerHTML = iconHtml("mute"); else updateVolumeIcon(media.volume); }}><svg viewBox="0 0 {icons['volume']!.width} {icons['volume']!.height}" fill={iconcolor}>{@html icons['volume']!.svg}</svg></div><div class="volume" bind:this={volume} onmousedown={(e) => { volumeDrag = true; media.muted = false; updateVolume(e.pageX); }}><div class="volume_bkg"></div><div class="volume_bar" bind:this={volumeBar}></div></div>{#if type === "video"}<div class="fs media_button" data-state="go-fullscreen" bind:this={fullscreenBtn} onclick={handleFullscreen}><svg viewBox="0 0 {icons['fullscreen']!.width} {icons['fullscreen']!.height}" fill={iconcolor}>{@html icons['fullscreen']!.svg}</svg></div>{/if}</div></div></div>
