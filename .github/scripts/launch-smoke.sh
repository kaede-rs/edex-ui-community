#!/usr/bin/env bash
# Launch smoke shared by the dev-bundle and stable-installer
# steps in ci.yml: boot the given executable, wait for the main
# process to log "Connected to frontend", confirm it is still
# alive after, and fail if the log carries a renderer error.
# The connect line alone would also pass a shell whose renderer
# threw on boot (the globe __require ReferenceError shipped
# exactly that way), so Uncaught/TypeError/ReferenceError-style
# lines are a failure even when the frontend connected. The
# patterns are deliberately narrow (error class names, not the
# word "error") so ordinary warn logs do not flake the smoke;
# whether every renderer error reaches this log at all is
# unverified on Windows/macOS, where the layout itself is
# still inferred (see ci.yml).
#
# Installer mode (EDEX_SMOKE_INSTALLER=1, every stable step):
# the executable is the self-extracting installer, not the
# app. Verified locally on Linux x64 and in CI on Linux
# arm64: it installs under the profile, launches the app
# detached (its stdout is not captured here), prints
# "Installation completed successfully." and exits. Verified
# in CI on macOS arm64 (2026-12-20): the stable .app's
# Contents/MacOS/launcher is the same self-extractor (it
# extracted, installed the uninstaller under the profile and
# printed the completion line) but the extractor process then
# stayed alive without ever logging a frontend connection,
# so judging it as the app can never pass. So: run it, wait
# for it to exit, for the completion line (then give it a
# short grace to exit on its own before killing it), or to
# stay in the foreground as the app with a connection (in
# which case the normal verdict applies); stop the instance
# it auto-launched, then boot the installed launcher it left
# under the profile and judge that launch normally. Whether
# the Windows Setup and the macOS installed-launcher path
# behave the same way is inferred, not verified; a miss
# shows up as the profile tree dump / instance lock in the
# log, with the real names.
#
# Usage: launch-smoke.sh <log-file> <executable> [screenshot]
# Env: RUNNER_OS (Linux/macOS/Windows, from the runner),
#      EDEX_SMOKE_HOME (optional profile root to reuse, e.g.
#      where a stable installer just installed the app;
#      default is a fresh temp profile),
#      EDEX_SMOKE_ARGS (args for the executable; default
#      --nointro, set empty for a stable installer whose
#      argument handling is unknown),
#      EDEX_SMOKE_INSTALLER (1 = installer mode, see above).
set -u

LOG="$1"
LAUNCHER="$2"
SCREENSHOT="${3:-}"

: >> "$LOG"
echo "launcher: $LAUNCHER" >> "$LOG"

# Phase lines go to stdout (not only the log file) with a
# timestamp, so a step that is cancelled from outside (the
# Linux x64 stable step on 2026-12-20 was cancelled ~2s after
# "frontend connected", inside the post-connect sleep, with
# no step/job timeout anywhere near expiring) still shows
# exactly which phase it died in and when.
phase() {
    echo "[smoke $(date '+%H:%M:%S')] $*" | tee -a "$LOG"
}

# On an external cancel/timeout the runner SIGTERMs the step;
# dump what we have instead of leaving a bare "operation was
# canceled". Normal completion never signals this script
# (only the app child is killed), so the trap cannot fire on
# the success path.
on_cancel() {
    echo "::warning::launch-smoke received SIGTERM/SIGINT (external cancel or step timeout); dumping $LOG and profile processes"
    ps aux 2>/dev/null | grep -i edex | grep -v grep || true
    cat "$LOG"
    exit 130
}
trap on_cancel TERM INT
phase "start: launcher=$LAUNCHER runner_os=${RUNNER_OS:-<unset>} installer_mode=${EDEX_SMOKE_INSTALLER:-0}"

# Fresh profile dir where the redirect is known to take:
# first-run defaults, settings migration and asset mirror are
# part of what this smoke proves, and a cached userData must
# not mask a first-run crash. Windows userData follows
# LOCALAPPDATA (Electrobun Utils.paths), hence the
# cygpath-converted redirects there. On macOS the $HOME
# redirect is best-effort only: if userData resolves via
# NSHomeDirectory it ignores $HOME, so a fresh profile is not
# guaranteed there. The runner is ephemeral either way, so
# the real profile starts empty and only state an earlier
# step of this same job created could leak in.
PROFILE_DIR="${EDEX_SMOKE_HOME:-$(mktemp -d)}"
mkdir -p "$PROFILE_DIR"
if [ "$RUNNER_OS" = "Linux" ]; then
    Xvfb :99 -screen 0 1920x1080x24 &
    export DISPLAY=:99
    export HOME="$PROFILE_DIR"
elif [ "$RUNNER_OS" = "macOS" ]; then
    export HOME="$PROFILE_DIR"
elif [ "$RUNNER_OS" = "Windows" ]; then
    export USERPROFILE="$(cygpath -w "$PROFILE_DIR")"
    export LOCALAPPDATA="$(cygpath -w "$PROFILE_DIR/AppData/Local")"
    export APPDATA="$(cygpath -w "$PROFILE_DIR/AppData/Roaming")"
    mkdir -p "$PROFILE_DIR/AppData/Local" "$PROFILE_DIR/AppData/Roaming"
fi

# Stop processes running out of the smoke profile (the
# instance an installer auto-launched). Best effort: the
# runner is ephemeral, but a surviving instance holds the
# app lock and the next launch would die on it.
stop_profile_processes() {
    if [ "$RUNNER_OS" = "Windows" ]; then
        local win_profile
        win_profile="$(cygpath -w "$PROFILE_DIR")"
        powershell.exe -NoProfile -Command \
            "Get-CimInstance Win32_Process | Where-Object { \$_.ProcessId -ne \$PID -and \$_.CommandLine -like '*$win_profile*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }" \
            >> "$LOG" 2>&1 || true
    else
        pkill -f "$PROFILE_DIR" >> "$LOG" 2>&1 || true
        for _ in $(seq 1 15); do
            pgrep -f "$PROFILE_DIR" > /dev/null 2>&1 || break
            sleep 2
        done
        pkill -9 -f "$PROFILE_DIR" >> "$LOG" 2>&1 || true
    fi
}

# Verdict greps are scoped to the launch section of the log
# (from LOG_OFFSET on) so installer output cannot satisfy
# them in installer mode.
LOG_OFFSET=0
grep_launch() {
    tail -n "+$((LOG_OFFSET + 1))" "$LOG" | grep "$@"
}

find_installed_launcher() {
    local found
    # Prefer the launcher under .../stable/app/ (verified on
    # Linux: stable/app/bin/launcher; macOS inferred as
    # stable/app/<App>.app/Contents/MacOS/launcher) over any
    # other launcher-named file the extractor may have left
    # in a staging/self-extraction dir.
    found="$(find "$PROFILE_DIR" -type f -path '*/stable/app/*' \( -name launcher -o -name launcher.exe \) 2>/dev/null | head -n 1)"
    if [ -z "$found" ]; then
        found="$(find "$PROFILE_DIR" -type f \( -name launcher -o -name launcher.exe \) 2>/dev/null | head -n 1)"
        if [ -n "$found" ]; then
            echo "::warning::installed launcher not under stable/app/, using: $found" | tee -a "$LOG" >&2
        fi
    fi
    # Fallbacks mirror ci.yml's dev-launcher discovery: prefer an
    # eDEX/launcher-named exe under bin/, then the first remaining
    # exe there; the bundled bun.exe and helpers are never picked
    # (booting those proves nothing), and every fallback pick is
    # logged with its real name. Stdout is the return value, so
    # the warning goes to stderr + the log.
    if [ -z "$found" ]; then
        found="$(find "$PROFILE_DIR" -type f -path '*/bin/*.exe' \( -iname '*edex*.exe' -o -iname '*launcher*.exe' \) ! -iname 'bun.exe' ! -iname '*helper*.exe' 2>/dev/null | head -n 1)"
        if [ -n "$found" ]; then
            echo "::warning::installed launcher fallback (bin/ eDEX/launcher exe): $found" | tee -a "$LOG" >&2
        fi
    fi
    if [ -z "$found" ]; then
        found="$(find "$PROFILE_DIR" -type f -path '*/bin/*.exe' ! -iname 'bun.exe' ! -iname '*helper*.exe' 2>/dev/null | head -n 1)"
        if [ -n "$found" ]; then
            echo "::warning::installed launcher fallback (first non-bun/non-helper exe under bin/): $found" | tee -a "$LOG" >&2
        fi
    fi
    printf '%s' "$found"
}

installer_status=""
foreground_pid=""
if [ "${EDEX_SMOKE_INSTALLER:-}" = "1" ]; then
    phase "installer mode: running $LAUNCHER"
    "$LAUNCHER" >> "$LOG" 2>&1 &
    INSTALLER_PID=$!
    # Extraction is slow (the bundle is ~190MiB); give the
    # installer up to ~5 minutes to exit, print its completion
    # line, or connect as the app. Exit is checked before the
    # connect line: an auto-launched instance can write
    # "Connected to frontend" into this log (inherited stdout)
    # in the same instant the installer exits, and that must
    # take the installed-relaunch path, not the foreground one.
    # The completion line (Linux/macOS verified, Windows
    # inferred) starts a ~10s grace for a self-exit; an
    # extractor still alive after that (macOS, 2026-12-20) is
    # killed and the installed launcher is judged instead.
    marker_grace=0
    for i in $(seq 1 150); do
        if ! kill -0 "$INSTALLER_PID" 2>/dev/null; then
            wait "$INSTALLER_PID"
            installer_status=$?
            phase "installer exited with status $installer_status after ~$((i * 2))s"
            break
        fi
        if grep -q "Installation completed successfully" "$LOG"; then
            marker_grace=$((marker_grace + 1))
            if [ "$marker_grace" -gt 5 ]; then
                phase "installer printed completion line but is still alive after ~10s grace; killing it and judging the installed launcher"
                kill "$INSTALLER_PID" 2>/dev/null || true
                wait "$INSTALLER_PID" 2>/dev/null || true
                installer_status=0
                break
            fi
        elif grep -q "Connected to frontend" "$LOG"; then
            phase "installer stayed in the foreground and connected after ~$((i * 2))s"
            break
        fi
        sleep 2
    done
    if [ -z "$installer_status" ] && ! grep -q "Connected to frontend" "$LOG"; then
        echo "::error::installer neither exited, completed, nor connected within ~300s"
        kill "$INSTALLER_PID" 2>/dev/null || true
        stop_profile_processes
        cat "$LOG"
        exit 1
    fi
    if [ -n "$installer_status" ]; then
        # Installer exited: judge the installed app, not the
        # installer. Wait briefly for the installed launcher
        # to appear, stop the auto-launched instance, then
        # fall through to the normal launch verdict below.
        installed=""
        for _ in $(seq 1 30); do
            installed="$(find_installed_launcher)"
            [ -n "$installed" ] && break
            sleep 2
        done
        # Depth 9 reaches the inferred macOS installed
        # launcher (Library/Application Support/<id>/stable/
        # app/<App>.app/Contents/MacOS/launcher); head caps
        # the CEF tree so the log stays readable.
        find "$PROFILE_DIR" -maxdepth 9 2>/dev/null | head -n 400 >> "$LOG" || true
        stop_profile_processes
        if [ "$installer_status" -ne 0 ]; then
            echo "::error::installer exited with status $installer_status"
            cat "$LOG"
            exit 1
        fi
        if [ -z "$installed" ]; then
            echo "::error::no installed launcher found under the smoke profile after install (tree in $LOG)"
            cat "$LOG"
            exit 1
        fi
        echo "installed launcher: $installed" >> "$LOG"
        LAUNCHER="$installed"
        LOG_OFFSET="$(wc -l < "$LOG")"
        echo "launcher: $LAUNCHER (installed by stable installer)" >> "$LOG"
    else
        # Installer is the app process: judge it in place.
        foreground_pid="$INSTALLER_PID"
    fi
fi

if [ -n "$foreground_pid" ]; then
    APP_PID="$foreground_pid"
else
    LAUNCH_ARGS="${EDEX_SMOKE_ARGS---nointro}"
    if [ "${EDEX_SMOKE_INSTALLER:-}" = "1" ]; then
        # Second phase of installer mode launches the app itself.
        LAUNCH_ARGS="--nointro"
    fi
    phase "launching app: $LAUNCHER"
    # shellcheck disable=SC2086 # LAUNCH_ARGS is a deliberate word list
    "$LAUNCHER" $LAUNCH_ARGS >> "$LOG" 2>&1 &
    APP_PID=$!
fi
# Bounded wait: ~90s for the frontend, then a 5s survival
# window. No unbounded wait anywhere in this script
# (installer ~300s, launcher search ~60s, profile stop ~30s).
for i in $(seq 1 45); do
    if grep_launch -q "Connected to frontend"; then
        phase "frontend connected after ~$((i * 2))s; survival window 5s"
        break
    fi
    if ! kill -0 "$APP_PID" 2>/dev/null; then
        phase "launcher exited before the frontend connected"
        break
    fi
    sleep 2
done
sleep 5
phase "survival window done; stopping app and judging"
# Survival check: the connect line alone would also pass a
# shell that died right after connecting, so the launcher
# must still be alive here.
alive=1
if ! kill -0 "$APP_PID" 2>/dev/null; then
    alive=0
fi
if [ "$alive" = "1" ] && [ "$RUNNER_OS" = "Linux" ] && [ -n "$SCREENSHOT" ]; then
    import -window root "$SCREENSHOT" || true
fi
# Best effort: on Windows this kills the Git Bash job, which
# may or may not take the app's child processes with it; the
# runner is ephemeral.
kill "$APP_PID" 2>/dev/null || true
if [ "${EDEX_SMOKE_INSTALLER:-}" = "1" ]; then
    stop_profile_processes
fi

cat "$LOG"
status=0
if [ "$alive" != "1" ]; then
    echo "::error::launcher is not running after frontend connection"
    status=1
fi
if ! grep_launch -q "Connected to frontend"; then
    echo "::error::frontend never connected (no 'Connected to frontend' in $LOG)"
    status=1
fi
renderer_errors="$(grep_launch -E "Uncaught|TypeError|ReferenceError|SyntaxError|RangeError|UnhandledPromiseRejection|unhandled promise rejection" || true)"
if [ -n "$renderer_errors" ]; then
    echo "::error::renderer error(s) in $LOG:"
    echo "$renderer_errors"
    status=1
fi
exit "$status"
