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
        mediaContainer.setAttribute("data-fullscreen", String(!!state));
        if (!fullscreenBtn) return;
        fullscreenBtn.setAttribute("data-state", state ? "cancel-fullscreen" : "go-fullscreen");
        fullscreenBtn.innerHTML = iconHtml(state ? "fullscreen-exit" : "fullscreen");
    }

    // UI state changes only in onFullscreenChange below: Esc
    // exits and rejected requests never pass through here, so
    // optimistic updates left the mousemove listener, hide
    // timer and cursor:none behind on a windowed player.
    function handleFullscreen(): void {
        if (document.fullscreenElement) {
            document.exitFullscreen().catch((err: unknown) => console.warn(err));
        } else {
            mediaContainer.requestFullscreen().catch((err: unknown) => console.warn(err));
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

    function setVolume(vol: number): void {
        vol = Math.min(1, Math.max(0, vol));
        volumeBar.style.clip = "rect(0px, " + (vol * 100) / 20 + "vw,2vh,0px)";
        media.volume = vol;
        volume.setAttribute("aria-valuenow", String(Math.round(vol * 100)));
        updateVolumeIcon(vol);
    }

    function updateVolume(x: number): void {
        setVolume(
            (x - (volumeBar.offsetLeft + ((volumeBar.offsetParent as HTMLElement | null)?.offsetLeft ?? 0))) /
                volumeBar.clientWidth
        );
    }

    function togglePlay(): void {
        if (media.paused || media.ended) media.play().catch((err: unknown) => console.warn(err));
        else media.pause();
    }

    function toggleMute(): void {
        media.muted = !media.muted;
        if (media.muted) volumeIcon.innerHTML = iconHtml("mute");
        else updateVolumeIcon(media.volume);
    }

    // div controls are keyboard-operable like buttons: Enter/Space activates.
    function activateOnKey(e: KeyboardEvent, action: () => void): void {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            action();
        }
    }

    function seekOnKey(e: KeyboardEvent): void {
        if (!Number.isFinite(media.duration)) return;
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
            e.preventDefault();
            media.currentTime = Math.min(
                media.duration,
                Math.max(0, media.currentTime + (e.key === "ArrowRight" ? 5 : -5))
            );
        }
    }

    function volumeOnKey(e: KeyboardEvent): void {
        if (e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowDown") {
            e.preventDefault();
            media.muted = false;
            setVolume(media.volume + (e.key === "ArrowRight" || e.key === "ArrowUp" ? 0.1 : -0.1));
        }
    }

    function updateVolumeIcon(vol: number): void {
        volumeIcon.innerHTML = iconHtml(vol > 0 ? "volume" : "mute");
    }

    const onFullscreenChange = (): void => {
        const active = document.fullscreenElement === mediaContainer;
        setFullscreenData(active);
        if (active) {
            fsControlsVisible = false;
            fullscreenHidden();
            if (!handleFullscreenControlsBound) {
                handleFullscreenControlsBound = () => handleFullscreenControls();
            }
            mediaContainer.addEventListener("mousemove", handleFullscreenControlsBound);
        } else {
            if (handleFullscreenControlsBound) {
                mediaContainer.removeEventListener("mousemove", handleFullscreenControlsBound);
            }
            if (fullscreenTimeout) clearTimeout(fullscreenTimeout);
            fullscreenTimeout = null;
            fsControlsVisible = true;
            fullscreenVisible();
        }
    };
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
            progress.setAttribute("aria-valuenow", String(Math.floor((media.currentTime / media.duration) * 100)));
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

<div><div class="media_container" data-fullscreen="false" bind:this={mediaContainer}>{#if type === "audio"}<audio class="media fsDisp_mediaDisp" preload="auto" bind:this={media}><source src={src} />Unsupported audio format!</audio>{:else}<video class="media fsDisp_mediaDisp" preload="auto" bind:this={media}><source src={src} />Unsupported video format!</video>{/if}<div class="media_controls" data-state="hidden" bind:this={mediaControls}><div class="playpause media_button" data-state="play" role="button" tabindex="0" aria-label="Play or pause" bind:this={playpause} onclick={togglePlay} onkeydown={(e) => activateOnKey(e, togglePlay)}><svg viewBox="0 0 {icons['play']!.width} {icons['play']!.height}" fill={iconcolor}>{@html icons['play']!.svg}</svg></div><div class="progress_container"><div class="progress" role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" bind:this={progress} onkeydown={seekOnKey} onclick={(e) => { if (!Number.isFinite(media.duration)) return; const pos = Math.min(1, Math.max(0, (e.pageX - (progress.offsetLeft + ((progress.offsetParent as HTMLElement | null)?.offsetLeft ?? 0))) / progress.offsetWidth)); media.currentTime = pos * media.duration; }}><span class="progress_bar" bind:this={progressBar}></span></div></div><div class="media_time" bind:this={mediaTime}>00:00:00</div><div class="volume_icon" role="button" tabindex="0" aria-label="Mute or unmute" bind:this={volumeIcon} onclick={toggleMute} onkeydown={(e) => activateOnKey(e, toggleMute)}><svg viewBox="0 0 {icons['volume']!.width} {icons['volume']!.height}" fill={iconcolor}>{@html icons['volume']!.svg}</svg></div><div class="volume" role="slider" tabindex="0" aria-label="Volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100" bind:this={volume} onkeydown={volumeOnKey} onmousedown={(e) => { volumeDrag = true; media.muted = false; updateVolume(e.pageX); }}><div class="volume_bkg"></div><div class="volume_bar" bind:this={volumeBar}></div></div>{#if type === "video"}<div class="fs media_button" data-state="go-fullscreen" role="button" tabindex="0" aria-label="Toggle fullscreen" bind:this={fullscreenBtn} onclick={handleFullscreen} onkeydown={(e) => activateOnKey(e, handleFullscreen)}><svg viewBox="0 0 {icons['fullscreen']!.width} {icons['fullscreen']!.height}" fill={iconcolor}>{@html icons['fullscreen']!.svg}</svg></div>{/if}</div></div></div>
