<script lang="ts">
    import { onDestroy, onMount } from "svelte";

    import type { Icon } from "./componentTypes.js";
    import { resolveIcon } from "./iconFallback.js";

    let {
        type,
        path,
        icons,
    }: { type: string; path: string; icons: Record<string, Icon> } = $props();

    const w = window;
    const iconColor = `rgb(${w.theme.r}, ${w.theme.g}, ${w.theme.b})`;
    // views:// cannot load an absolute fs path; main registers
    // the file on the loopback side channel (Range-capable for
    // seeking) and hands back a token URL.
    let loadError = $state("");
    // Transient play() rejection (codec/autoplay policy): shown
    // without inerting the controls, unlike a load failure.
    let playError = $state("");
    // Until metadata lands the controls cannot seek/play yet:
    // same inert treatment as loadError, plus aria-busy.
    let loading = $state(true);
    // Accessible name for the media element itself: the file
    // name, not the token URL it streams from.
    // svelte-ignore state_referenced_locally -- path snapshot at mount
    const mediaLabel = `${type === "audio" ? "Audio" : "Video"}: ${path.split(/[\\/]/).pop() || path}`;
    const controlsInert = $derived(!!loadError || loading);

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
        const icon = resolveIcon(icons, name);
        return `<svg viewBox="0 0 ${icon.width} ${icon.height}" fill="${iconColor}" aria-hidden="true" focusable="false">${icon.svg}</svg>`;
    }

    function changeButtonState(): void {
        const playing = !media.paused && !media.ended;
        playpause.setAttribute("data-state", playing ? "pause" : "play");
        playpause.setAttribute("aria-pressed", String(playing));
        playpause.setAttribute("aria-label", playing ? "Pause" : "Play");
        playpause.innerHTML = iconHtml(playing ? "pause" : "play");
    }

    function syncMuteState(): void {
        volumeIcon.setAttribute("aria-pressed", String(media.muted));
        volumeIcon.setAttribute("aria-label", media.muted ? "Unmute" : "Mute");
        volumeIcon.innerHTML = iconHtml(media.muted || media.volume === 0 ? "mute" : "volume");
    }

    function setFullscreenData(state: boolean): void {
        mediaContainer.setAttribute("data-fullscreen", String(!!state));
        if (!fullscreenBtn) return;
        fullscreenBtn.setAttribute("data-state", state ? "cancel-fullscreen" : "go-fullscreen");
        fullscreenBtn.setAttribute("aria-pressed", String(!!state));
        fullscreenBtn.setAttribute("aria-label", state ? "Exit fullscreen" : "Enter fullscreen");
        fullscreenBtn.innerHTML = iconHtml(state ? "fullscreen-exit" : "fullscreen");
    }

    // UI state changes only in onFullscreenChange below: Esc
    // exits and rejected requests never pass through here, so
    // optimistic updates left the mousemove listener, hide
    // timer and cursor:none behind on a windowed player.
    function handleFullscreen(): void {
        if (controlsInert && !document.fullscreenElement) return;
        if (document.fullscreenElement) {
            document.exitFullscreen().catch((err: unknown) => console.warn(err));
        } else {
            mediaContainer.requestFullscreen().catch((err: unknown) => console.warn(err));
        }
    }

    function handleFullscreenControls(focusLeaving = false): void {
        // Every move extends the window; arming only on the
        // hidden->visible edge hid controls mid-activity.
        if (!fsControlsVisible) {
            fsControlsVisible = true;
            fullscreenVisible();
        }
        if (fullscreenTimeout) clearTimeout(fullscreenTimeout);
        fullscreenTimeout = null;
        // Keyboard focus inside the controls: auto-hide would
        // hide the focused control. Stay visible until focus
        // leaves (focusout re-arms via onControlsFocusOut).
        if (!focusLeaving && mediaControls?.contains(document.activeElement)) return;
        fullscreenTimeout = setTimeout(() => {
            fullscreenTimeout = null;
            if (mediaControls?.contains(document.activeElement)) return;
            fsControlsVisible = false;
            fullscreenHidden();
        }, 2000);
    }
    function onControlsFocusOut(e: FocusEvent): void {
        if (!document.fullscreenElement) return;
        const next = e.relatedTarget as Node | null;
        if (next && mediaControls?.contains(next)) return;
        // activeElement is still the leaving control here.
        handleFullscreenControls(true);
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
        if (!Number.isFinite(time) || time < 0) return "00:00:00";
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
        if (!Number.isFinite(vol)) return;
        vol = Math.min(1, Math.max(0, vol));
        volumeBar.style.clip = "rect(0px, " + (vol * 100) / 20 + "vw,2vh,0px)";
        media.volume = vol;
        volume.setAttribute("aria-valuenow", String(Math.round(vol * 100)));
        volume.setAttribute("aria-valuetext", `${Math.round(vol * 100)}%`);
        syncMuteState();
    }

    function updateVolume(clientX: number): void {
        const rect = volume.getBoundingClientRect();
        if (!(rect.width > 0)) return;
        setVolume((clientX - rect.left) / rect.width);
    }

    function togglePlay(): void {
        if (controlsInert) return;
        if (media.paused || media.ended) {
            playError = "";
            media.play().catch((err: unknown) => {
                // AbortError is a pause() interrupting the play
                // request, not a failure to report.
                if (err instanceof Error && err.name === "AbortError") return;
                console.warn(err);
                playError = "Playback failed.";
            });
        } else media.pause();
    }

    function toggleMute(): void {
        if (controlsInert) return;
        media.muted = !media.muted;
        syncMuteState();
    }

    // div controls are keyboard-operable like buttons: Enter/Space activates.
    function activateOnKey(e: KeyboardEvent, action: () => void): void {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            action();
        }
    }

    function seekOnKey(e: KeyboardEvent): void {
        if (controlsInert || !Number.isFinite(media.duration) || media.duration <= 0) return;
        const target =
            e.key === "Home"
                ? 0
                : e.key === "End"
                  ? media.duration
                  : e.key === "ArrowRight" || e.key === "ArrowLeft"
                    ? media.currentTime + (e.key === "ArrowRight" ? 5 : -5)
                    : null;
        if (target === null || !Number.isFinite(target)) return;
        e.preventDefault();
        media.currentTime = Math.min(media.duration, Math.max(0, target));
    }

    function volumeOnKey(e: KeyboardEvent): void {
        if (controlsInert) return;
        const target =
            e.key === "Home"
                ? 0
                : e.key === "End"
                  ? 1
                  : e.key === "ArrowRight" || e.key === "ArrowUp"
                    ? media.volume + 0.1
                    : e.key === "ArrowLeft" || e.key === "ArrowDown"
                      ? media.volume - 0.1
                      : null;
        if (target === null) return;
        e.preventDefault();
        media.muted = false;
        setVolume(target);
    }

    const onFullscreenChange = (): void => {
        const active = document.fullscreenElement === mediaContainer;
        setFullscreenData(active);
        if (active) {
            // Focus already inside the controls (fullscreen
            // button activated by keyboard): hiding now would
            // hide the focused control, and no focusin fires
            // to bring it back. Stay visible until focus leaves.
            if (mediaControls?.contains(document.activeElement)) {
                fsControlsVisible = true;
                fullscreenVisible();
            } else {
                fsControlsVisible = false;
                fullscreenHidden();
            }
            if (!handleFullscreenControlsBound) {
                handleFullscreenControlsBound = () => handleFullscreenControls();
            }
            mediaContainer.addEventListener("mousemove", handleFullscreenControlsBound);
            mediaContainer.addEventListener("focusin", handleFullscreenControlsBound);
            mediaContainer.addEventListener("keydown", handleFullscreenControlsBound);
            mediaContainer.addEventListener("focusout", onControlsFocusOut);
        } else {
            if (handleFullscreenControlsBound) {
                mediaContainer.removeEventListener("mousemove", handleFullscreenControlsBound);
                mediaContainer.removeEventListener("focusin", handleFullscreenControlsBound);
                mediaContainer.removeEventListener("keydown", handleFullscreenControlsBound);
            }
            mediaContainer.removeEventListener("focusout", onControlsFocusOut);
            if (fullscreenTimeout) clearTimeout(fullscreenTimeout);
            fullscreenTimeout = null;
            fsControlsVisible = true;
            fullscreenVisible();
        }
    };
    const onDocMouseUp = (e: MouseEvent): void => {
        if (volumeDrag) {
            volumeDrag = false;
            updateVolume(e.clientX);
        }
    };
    const onDocMouseMove = (e: MouseEvent): void => {
        if (volumeDrag) updateVolume(e.clientX);
    };
    // Mouseup outside the window never reaches the document:
    // without these the drag stayed armed and the next pointer
    // move (button up) kept scrubbing the volume.
    const endVolumeDrag = (): void => {
        volumeDrag = false;
    };
    const onDocMouseOut = (e: MouseEvent): void => {
        if (!e.relatedTarget) endVolumeDrag();
    };

    onMount(() => {
        w.edex.fs
            .mediaUrl(path)
            .then((url: string) => {
                if (destroyed) return;
                // Set the element directly: a $state src reaches the
                // DOM a microtask later, so load() here would run on
                // the still-empty <source> and never play.
                media.src = url;
                media.load();
            })
            .catch((e: unknown) => {
                if (destroyed) return;
                loading = false;
                loadError = "Failed to load media.";
                w.edex.log.log("error", `MediaPlayer: ${String(e)}`);
            });
        media.controls = false;
        mediaControls.setAttribute("data-state", "visible");
        media.addEventListener("loadedmetadata", () => {
            loading = false;
            mediaTime.textContent = "00:00:00";
        });
        media.addEventListener("error", () => {
            if (!destroyed) {
                loading = false;
                loadError = "Failed to load media.";
            }
        });
        media.addEventListener("play", () => {
            playError = "";
            changeButtonState();
        }, false);
        media.addEventListener("pause", () => changeButtonState(), false);
        media.addEventListener("timeupdate", () => {
            if (!Number.isFinite(media.duration) || media.duration <= 0) return;
            progressBar.style.width = Math.floor((media.currentTime / media.duration) * 100) + "%";
            progress.setAttribute("aria-valuenow", String(Math.floor((media.currentTime / media.duration) * 100)));
            progress.setAttribute(
                "aria-valuetext",
                `${mediaTimeToHMS(media.currentTime)} of ${mediaTimeToHMS(media.duration)}`
            );
            mediaTime.textContent = mediaTimeToHMS(media.currentTime);
        });
        document.addEventListener("fullscreenchange", onFullscreenChange);
        document.addEventListener("mouseup", onDocMouseUp);
        document.addEventListener("mousemove", onDocMouseMove);
        document.addEventListener("mouseleave", endVolumeDrag);
        document.addEventListener("mouseout", onDocMouseOut);
        window.addEventListener("blur", endVolumeDrag);
    });

    onDestroy(() => {
        destroyed = true;
        document.removeEventListener("fullscreenchange", onFullscreenChange);
        document.removeEventListener("mouseup", onDocMouseUp);
        document.removeEventListener("mousemove", onDocMouseMove);
        document.removeEventListener("mouseleave", endVolumeDrag);
        document.removeEventListener("mouseout", onDocMouseOut);
        window.removeEventListener("blur", endVolumeDrag);
        mediaContainer?.removeEventListener("focusout", onControlsFocusOut);
        if (handleFullscreenControlsBound) {
            mediaContainer?.removeEventListener("mousemove", handleFullscreenControlsBound);
            mediaContainer?.removeEventListener("focusin", handleFullscreenControlsBound);
            mediaContainer?.removeEventListener("keydown", handleFullscreenControlsBound);
        }
        if (fullscreenTimeout) clearTimeout(fullscreenTimeout);
        if (media) {
            media.pause();
            media.removeAttribute("src");
            media.load();
        }
    });
</script>

<div><div class="media_container" data-fullscreen="false" aria-busy={loading} bind:this={mediaContainer}>{#if type === "audio"}<audio class="media fsDisp_mediaDisp" preload="auto" aria-label={mediaLabel} bind:this={media}>Unsupported audio format!</audio>{:else}<video class="media fsDisp_mediaDisp" preload="auto" aria-label={mediaLabel} bind:this={media}>Unsupported video format!</video>{/if}<div class="media_controls" data-state="hidden" bind:this={mediaControls}><div class="playpause media_button" data-state="play" role="button" tabindex={controlsInert ? -1 : 0} aria-disabled={controlsInert ? "true" : undefined} aria-label="Play" aria-pressed="false" bind:this={playpause} onclick={togglePlay} onkeydown={(e) => activateOnKey(e, togglePlay)}><svg viewBox="0 0 {resolveIcon(icons, 'play').width} {resolveIcon(icons, 'play').height}" fill={iconColor} aria-hidden="true" focusable="false">{@html resolveIcon(icons, 'play').svg}</svg></div><div class="progress_container"><div class="progress" role="slider" tabindex={controlsInert ? -1 : 0} aria-disabled={controlsInert ? "true" : undefined} aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-valuetext="00:00:00" bind:this={progress} onkeydown={seekOnKey} onclick={(e) => { if (controlsInert || !Number.isFinite(media.duration) || media.duration <= 0) return; const rect = progress.getBoundingClientRect(); if (!(rect.width > 0)) return; const pos = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)); media.currentTime = pos * media.duration; }}><span class="progress_bar" bind:this={progressBar}></span></div></div><div class="media_time" bind:this={mediaTime}>00:00:00</div><div class="volume_icon" role="button" tabindex={controlsInert ? -1 : 0} aria-disabled={controlsInert ? "true" : undefined} aria-label="Mute" aria-pressed="false" bind:this={volumeIcon} onclick={toggleMute} onkeydown={(e) => activateOnKey(e, toggleMute)}><svg viewBox="0 0 {resolveIcon(icons, 'volume').width} {resolveIcon(icons, 'volume').height}" fill={iconColor} aria-hidden="true" focusable="false">{@html resolveIcon(icons, 'volume').svg}</svg></div><div class="volume" role="slider" tabindex={controlsInert ? -1 : 0} aria-disabled={controlsInert ? "true" : undefined} aria-label="Volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100" aria-valuetext="100%" bind:this={volume} onkeydown={volumeOnKey} onmousedown={(e) => { if (controlsInert) return; volumeDrag = true; media.muted = false; updateVolume(e.clientX); }}><div class="volume_bkg"></div><div class="volume_bar" bind:this={volumeBar}></div></div>{#if type === "video"}<div class="fs media_button" data-state="go-fullscreen" role="button" tabindex={controlsInert ? -1 : 0} aria-disabled={controlsInert ? "true" : undefined} aria-label="Enter fullscreen" aria-pressed="false" bind:this={fullscreenBtn} onclick={handleFullscreen} onkeydown={(e) => activateOnKey(e, handleFullscreen)}><svg viewBox="0 0 {resolveIcon(icons, 'fullscreen').width} {resolveIcon(icons, 'fullscreen').height}" fill={iconColor} aria-hidden="true" focusable="false">{@html resolveIcon(icons, 'fullscreen').svg}</svg></div>{/if}</div>{#if loading && !loadError}<div class="media_time" role="status">Loading…</div>{/if}{#if loadError}<div class="media_time" role="alert">{loadError}</div>{:else if playError}<div class="media_time" role="alert">{playError}</div>{/if}</div></div>
