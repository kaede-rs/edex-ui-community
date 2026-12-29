#!/usr/bin/env bash
# Launch smoke (dev-bundle and stable-installer steps in
# ci.yml): boot the executable, wait for "Connected to
# frontend", confirm it stays alive, and fail on renderer
# errors (Uncaught/TypeError/ReferenceError-style lines) even
# when it connected — a renderer that threw on boot shipped
# exactly that way once. Patterns stay narrow so warn logs do
# not flake it. Also judged, from main-process logs/profile
# only (no UI automation on the runners): the terminal
# back-end and resolved shell logged their startup lines, the
# process shape is a relaunchable one (shape=bun-entry or
# shape=launcher, never bun-without-entry/launcher-with-entry/
# unknown), the sysinfo worker answered its first call
# (EDEX_SI_STATS=1 below turns that log line on), a second
# launch against the same profile is refused by the
# single-instance lock, and first-run seeding wrote
# settings.json/shortcuts.json into the profile (macOS: or
# into the real home's Application Support, see seed check).
# Global shortcuts: main logs "Global shortcuts registered:
# N (failed: M)" on every boot that registers the seeded
# defaults, so the line is required: failed must be 0 and N
# at least 12 (the enabled entries in DEFAULT_SHORTCUTS;
# the TAB_X expansion and macOS Cmd twins only add to it).
# Not judged here: relaunch
# and filesystem listing are renderer-RPC-only with no main
# log line to grep.
#
# Installer mode (EDEX_SMOKE_INSTALLER=1): the executable is
# the self-extracting installer. It installs under the
# profile, auto-launches the app detached, and prints
# "Installation completed successfully." On macOS the app
# expands in place in its .app (no installed copy under the
# profile) and the launcher stays alive without connecting;
# Windows Setup behaviour is inferred, not verified. So: wait
# for exit/completion line (short grace, then kill) or a
# foreground connection, stop the auto-launched instance,
# then boot the installed launcher (macOS: the expanded .app
# launcher) and judge that launch normally. Misses dump
# candidate locations so the log settles the layout.
#
# Usage: launch-smoke.sh <log-file> <executable> [screenshot]
# Env: RUNNER_OS, EDEX_SMOKE_HOME (profile root to reuse;
#      default fresh temp), EDEX_SMOKE_ARGS (default
#      --nointro), EDEX_SMOKE_INSTALLER (1 = installer mode),
#      EDEX_SMOKE_SYSINFO_WAIT / EDEX_SMOKE_SHORTCUT_WAIT
#      (seconds to wait for those log lines; fixture tests
#      shrink them, CI uses the defaults).
set -u

if [ "$#" -lt 2 ]; then
    echo "usage: launch-smoke.sh <log-file> <executable> [screenshot]" >&2
    exit 2
fi
# Actions always sets RUNNER_OS; default it so a local run
# without it reaches the launch instead of dying on set -u.
RUNNER_OS="${RUNNER_OS:-}"
LOG="$1"
LAUNCHER="$2"
SCREENSHOT="${3:-}"

: >> "$LOG"
echo "launcher: $LAUNCHER" >> "$LOG"

# Timestamped phase lines to stdout too, so an externally
# cancelled step still shows which phase it died in.
phase() {
    echo "[smoke $(date '+%H:%M:%S')] $*" | tee -a "$LOG"
}

# External cancel/timeout SIGTERMs the step: dump the log
# instead of a bare "operation was canceled".
# shellcheck disable=SC2329 # invoked via the trap below
on_cancel() {
    echo "::warning::launch-smoke received SIGTERM/SIGINT (external cancel or step timeout); dumping $LOG and profile processes"
    # shellcheck disable=SC2009 # diagnostic dump wants the full ps line, not pgrep's pid
    ps aux 2>/dev/null | grep -i edex | grep -v grep || true
    cat "$LOG"
    exit 130
}
trap on_cancel TERM INT
phase "start: launcher=$LAUNCHER runner_os=${RUNNER_OS:-<unset>} installer_mode=${EDEX_SMOKE_INSTALLER:-0}"

# Fresh profile: first-run defaults/migration/mirror are part
# of what this proves; cached userData must not mask a crash.
# Windows userData follows LOCALAPPDATA (cygpath redirects);
# macOS $HOME redirect is best-effort (NSHomeDirectory may
# ignore it), but the runner profile starts empty either way.
# Kept for macOS diagnostics: if the native extractor
# resolves the home directory without $HOME (NSHomeDirectory),
# the install records land under the real home instead of
# the smoke profile, and the dump must show both.
ORIGINAL_HOME="${HOME:-}"
# Sysinfo worker first-response line is stats-gated in main;
# turn it on for every launch this script makes (installer
# auto-launch included) so the verdict can assert it.
export EDEX_SI_STATS=1
# Seed-check marker: on macOS the seed files may land in the
# real home (below), where a previous smoke's files must not
# count as this launch's seeding — only files newer than
# this marker do.
SEED_MARKER="$(mktemp)"
# The executable as handed in (installer mode: the
# self-extractor). On macOS this same path is the installed
# launcher after in-place expansion, so keep it before
# LAUNCHER is reassigned to the installed copy.
INSTALLER_LAUNCHER="$LAUNCHER"
PROFILE_DIR="${EDEX_SMOKE_HOME:-$(mktemp -d)}"
mkdir -p "$PROFILE_DIR"
if [ "$RUNNER_OS" = "Linux" ]; then
    Xvfb :99 -screen 0 1920x1080x24 &
    export DISPLAY=:99
    export HOME="$PROFILE_DIR"
elif [ "$RUNNER_OS" = "macOS" ]; then
    export HOME="$PROFILE_DIR"
elif [ "$RUNNER_OS" = "Windows" ]; then
    USERPROFILE="$(cygpath -w "$PROFILE_DIR")"
    LOCALAPPDATA="$(cygpath -w "$PROFILE_DIR/AppData/Local")"
    APPDATA="$(cygpath -w "$PROFILE_DIR/AppData/Roaming")"
    export USERPROFILE LOCALAPPDATA APPDATA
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
        # macOS: the auto-launched instance runs out of the
        # copied .app (outside the profile), so the profile
        # pattern never matches it and a surviving instance
        # would absorb the relaunch via the single-instance
        # lock. Match the .app dir too, excluding this script
        # and its ancestors (their command lines can carry
        # the launcher path as an argument; killing a wrapper
        # would SIGTERM the whole step).
        if [ "$RUNNER_OS" = "macOS" ] && [ "${EDEX_SMOKE_INSTALLER:-}" = "1" ]; then
            local app_dir pid ancestor keep=" $$ "
            app_dir="$(dirname "$(dirname "$(dirname "$INSTALLER_LAUNCHER")")")"
            ancestor="$PPID"
            while [ -n "$ancestor" ] && [ "$ancestor" != "0" ] && [ "$ancestor" != "1" ]; do
                keep="$keep$ancestor "
                ancestor="$(ps -o ppid= -p "$ancestor" 2>/dev/null | tr -d ' ')"
            done
            for pid in $(pgrep -f "$app_dir" 2>/dev/null || true); do
                case "$keep" in *" $pid "*) ;; *) kill "$pid" 2>/dev/null || true ;; esac
            done
        fi
        for _ in $(seq 1 15); do
            pgrep -f "$PROFILE_DIR" > /dev/null 2>&1 || break
            sleep 2
        done
        pkill -9 -f "$PROFILE_DIR" >> "$LOG" 2>&1 || true
    fi
}

# macOS installer-mode failure dump: every place the
# installed app could plausibly be, so one red log settles
# which guess was wrong. Stdout + log; called only on
# failure paths (and after the verdict greps, so dump text
# cannot satisfy or trip them).
dump_macos_diagnostics() {
    {
        echo "=== macOS smoke diagnostics ==="
        echo "installer launcher: $INSTALLER_LAUNCHER"
        echo "profile dir: $PROFILE_DIR (HOME=$HOME)"
        echo "original home: ${ORIGINAL_HOME:-<unset>}"
        echo "--- processes (edex/launcher/bun) ---"
        # shellcheck disable=SC2009 # diagnostic dump wants the full ps line, not pgrep's pid
        ps aux 2>/dev/null | grep -iE 'edex|launcher|/bun( |$)' | grep -v grep || true
        echo "--- .app Contents/MacOS ---"
        ls -la "$(dirname "$INSTALLER_LAUNCHER")" 2>&1 || true
        echo "--- .app tree (depth 4) ---"
        find "$(dirname "$(dirname "$(dirname "$INSTALLER_LAUNCHER")")")" -maxdepth 4 2>/dev/null | head -n 200 || true
        echo "--- xattrs on .app (quarantine check) ---"
        xattr -lr "$(dirname "$(dirname "$(dirname "$INSTALLER_LAUNCHER")")")" 2>&1 | head -n 50 || true
        echo "--- codesign ---"
        codesign -dv --verbose=2 "$(dirname "$(dirname "$(dirname "$INSTALLER_LAUNCHER")")")" 2>&1 || true
        echo "--- profile tree (depth 9) ---"
        find "$PROFILE_DIR" -maxdepth 9 2>/dev/null | head -n 400 || true
        if [ -n "$ORIGINAL_HOME" ] && [ "$ORIGINAL_HOME" != "$PROFILE_DIR" ]; then
            echo "--- real-home Application Support install records ---"
            find "$ORIGINAL_HOME/Library/Application Support" -maxdepth 4 \
                \( -name '.electrobun-uninstall.json' -o -name 'self-extraction' -o -name launcher \) \
                2>/dev/null | head -n 100 || true
        fi
        echo "=== end macOS smoke diagnostics ==="
    } | tee -a "$LOG"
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
    # macOS: the .app expands in place (see header), so the
    # installed launcher is the installer's own path once
    # the payload markers sit beside it (bundled bun in
    # Contents/MacOS, version.json in Contents/Resources).
    # Without markers the expansion
    # did not happen here; fall through to the profile
    # search and let the diagnostics dump show the real tree.
    if [ "$RUNNER_OS" = "macOS" ] && [ -x "$INSTALLER_LAUNCHER" ]; then
        local macos_dir
        macos_dir="$(dirname "$INSTALLER_LAUNCHER")"
        if [ -e "$macos_dir/bun" ] || [ -e "$macos_dir/../Resources/version.json" ]; then
            printf '%s' "$INSTALLER_LAUNCHER"
            return
        fi
        if [ -z "${MAC_NO_MARKERS_WARNED:-}" ]; then
            MAC_NO_MARKERS_WARNED=1
            echo "::warning::macOS .app shows no expansion markers (no bun/version.json beside $INSTALLER_LAUNCHER); searching the profile instead" | tee -a "$LOG" >&2
        fi
    fi
    # Prefer the launcher under .../stable/app/ over any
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
    # Extraction is slow; give the installer up to ~5 minutes
    # to exit, print its completion
    # line, or connect as the app. Exit is checked before the
    # connect line: an auto-launched instance can write
    # "Connected to frontend" into this log (inherited stdout)
    # in the same instant the installer exits, and that must
    # take the installed-relaunch path, not the foreground one.
    # The completion line starts a ~10s grace for a self-exit;
    # an extractor still alive after that is killed and the
    # installed launcher is judged instead.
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
        [ "$RUNNER_OS" = "macOS" ] && dump_macos_diagnostics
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
        # Depth 9 reaches Library/Application Support/<id>/
        # stable/... install records; head caps the CEF tree
        # so the log stays readable.
        find "$PROFILE_DIR" -maxdepth 9 2>/dev/null | head -n 400 >> "$LOG" || true
        stop_profile_processes
        if [ "$installer_status" -ne 0 ]; then
            echo "::error::installer exited with status $installer_status"
            [ "$RUNNER_OS" = "macOS" ] && dump_macos_diagnostics
            cat "$LOG"
            exit 1
        fi
        if [ -z "$installed" ]; then
            echo "::error::no installed launcher found after install (tree in $LOG)"
            [ "$RUNNER_OS" = "macOS" ] && dump_macos_diagnostics
            cat "$LOG"
            exit 1
        fi
        phase "installed launcher: $installed"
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
# Sysinfo/shortcut log wait, while the app is alive: the
# worker's first answer and shortcut registration both trail
# the frontend connect (panels mount, renderer registers),
# and a slow runner (Windows PowerShell worker) can take
# well past the 5s survival window. Bounded polls; the
# verdict greps below judge what arrived. Both lines are
# required, so each gets the full bounded wait; a healthy
# boot logs both early and pays neither cap.
if [ "$alive" = "1" ]; then
    sysinfo_wait="${EDEX_SMOKE_SYSINFO_WAIT:-30}"
    waited=0
    while [ "$waited" -lt "$sysinfo_wait" ] && ! grep_launch -q "systeminformation worker first response"; do
        kill -0 "$APP_PID" 2>/dev/null || break
        sleep 1
        waited=$((waited + 1))
    done
    shortcut_wait="${EDEX_SMOKE_SHORTCUT_WAIT:-30}"
    waited=0
    while [ "$waited" -lt "$shortcut_wait" ] && ! grep_launch -qE "Global shortcuts registered: [0-9]+ \(failed: [0-9]+\)"; do
        kill -0 "$APP_PID" 2>/dev/null || break
        sleep 1
        waited=$((waited + 1))
    done
    # Re-judge survival after the wait: dying during it is
    # the same failure as dying in the survival window.
    if ! kill -0 "$APP_PID" 2>/dev/null; then
        alive=0
    fi
    phase "sysinfo/shortcut log wait done (alive=$alive)"
fi
# Screenshot for the promotion evidence (see ci.yml): best
# effort on every OS, never a smoke failure — a missing/black
# capture is judged by a human at promotion time, the log
# verdict above is the gate. Windows capture is time-bounded
# so a stuck PowerShell cannot eat the step timeout.
if [ "$alive" = "1" ] && [ -n "$SCREENSHOT" ]; then
    case "$RUNNER_OS" in
        Linux)
            import -window root "$SCREENSHOT" || true
            ;;
        macOS)
            screencapture -x "$SCREENSHOT" || true
            ;;
        Windows)
            # shellcheck disable=SC2016 # $env: below is PowerShell's, expanded there
            EDEX_SCREENSHOT="$(cygpath -w "$SCREENSHOT")" timeout 20 powershell.exe -NoProfile -Command \
                'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height; $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size); $bmp.Save($env:EDEX_SCREENSHOT); $g.Dispose(); $bmp.Dispose()' \
                >> "$LOG" 2>&1 || true
            ;;
    esac
    if [ -s "$SCREENSHOT" ]; then
        phase "screenshot captured: $SCREENSHOT"
    else
        phase "screenshot missing or empty: $SCREENSHOT (best effort, not a smoke failure)"
    fi
fi
# Second-instance check, while the first instance is alive:
# relaunching against the same profile must be refused by the
# single-instance lock (main logs "Another instance of eDEX
# is already running" and exits), not boot a second app or
# hang. Skipped when the installer itself is the foreground
# app (re-running it would reinstall, not test the lock).
# Exit code is recorded, not asserted: how the launcher stub
# propagates the app's exit status is layout-dependent.
second_instance="skipped"
if [ "$alive" = "1" ] && [ -z "$foreground_pid" ]; then
    phase "second-instance check: launching again against the same profile"
    SECOND_LOG="$(mktemp)"
    # shellcheck disable=SC2086 # LAUNCH_ARGS is a deliberate word list
    "$LAUNCHER" $LAUNCH_ARGS >> "$SECOND_LOG" 2>&1 &
    SECOND_PID=$!
    second_exited=0
    for _ in $(seq 1 15); do
        if ! kill -0 "$SECOND_PID" 2>/dev/null; then
            second_exited=1
            break
        fi
        sleep 2
    done
    if [ "$second_exited" = "1" ]; then
        wait "$SECOND_PID" 2>/dev/null
        second_status=$?
    else
        kill "$SECOND_PID" 2>/dev/null || true
        second_status="timeout"
    fi
    if [ "$second_exited" = "1" ] && grep -q "Another instance of eDEX is already running" "$SECOND_LOG"; then
        second_instance="pass"
    elif [ "$RUNNER_OS" = "macOS" ] && [ "$second_exited" = "1" ] && [ "$second_status" = "0" ] &&
        grep -q "Opening in existing browser session\." "$SECOND_LOG" &&
        ! grep -q "\[start\]" "$SECOND_LOG"; then
        # macOS: CEF's singleton absorbs the second launch before
        # JS runs, so the app lock line never prints. Exit 0 +
        # existing-session line + no [start] boot marker proves
        # the second process never booted the app.
        second_instance="pass"
    else
        second_instance="fail"
    fi
    {
        echo "--- second-instance log (exit: $second_status) ---"
        cat "$SECOND_LOG"
        echo "--- end second-instance log ---"
    } >> "$LOG"
    rm -f "$SECOND_LOG"
    phase "second-instance check: $second_instance (exit $second_status)"
fi
# First-run seeding: settings/shortcuts are written before the
# window opens, so a connected app must have left both in the
# profile (the closest filesystem proof available without UI
# automation; a real directory listing is renderer-RPC-only).
# macOS: the $HOME redirect is best-effort there
# (NSHomeDirectory may ignore it), so also search the real
# home's Application Support — but only for files newer than
# SEED_MARKER, so an earlier smoke's seeding there cannot
# pass this launch. Still missing on macOS only warns: the
# userData root itself is inferred on that leg.
seed_status="skipped"
if [ "$alive" = "1" ]; then
    seed_missing=""
    seed_found_in=""
    for seed_name in settings.json shortcuts.json; do
        if [ -n "$(find "$PROFILE_DIR" -name "$seed_name" 2>/dev/null | head -n 1)" ]; then
            seed_found_in="$seed_found_in $seed_name:profile"
        elif [ "$RUNNER_OS" = "macOS" ] && [ -n "$ORIGINAL_HOME" ] && [ "$ORIGINAL_HOME" != "$PROFILE_DIR" ] &&
            [ -n "$(find "$ORIGINAL_HOME/Library/Application Support" -maxdepth 6 -name "$seed_name" -newer "$SEED_MARKER" 2>/dev/null | head -n 1)" ]; then
            seed_found_in="$seed_found_in $seed_name:real-home"
        else
            seed_missing="$seed_missing $seed_name"
        fi
    done
    if [ -z "$seed_missing" ]; then
        seed_status="pass"
    elif [ "$RUNNER_OS" = "macOS" ]; then
        seed_status="warn"
    else
        seed_status="fail"
    fi
    phase "profile seed check: $seed_status${seed_found_in:+ (found:$seed_found_in)}${seed_missing:+ (missing:$seed_missing under $PROFILE_DIR)}"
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
# Shell/terminal proof from main logs: both lines are
# unconditional on a boot that reached the terminal, so a
# connected frontend without them means the shell side died
# or hung behind a live window.
if ! grep_launch -q "Terminal back-end initialized"; then
    echo "::error::terminal back-end never initialized (no 'Terminal back-end initialized' in $LOG)"
    status=1
fi
if ! grep_launch -q "Shell found at"; then
    echo "::error::shell never resolved (no 'Shell found at' in $LOG)"
    status=1
fi
# Process shape: main logs it unconditionally at boot, and
# only bun-entry/launcher can relaunch. The trailing-space
# anchor keeps launcher-with-entry/bun-without-entry from
# matching the good prefix.
if ! grep_launch -qE "Process: shape=(bun-entry|launcher)([[:space:]]|$)"; then
    echo "::error::process shape is not bun-entry/launcher (see 'Process: shape=' line in $LOG)"
    status=1
fi
# Sysinfo worker: first answered call, logged under
# EDEX_SI_STATS (exported above). A connected frontend whose
# worker never answered means the panels' data path is dead
# behind a live window.
if ! grep_launch -qE "systeminformation worker first response [0-9]+ms after spawn"; then
    echo "::error::sysinfo worker never answered (no 'systeminformation worker first response' in $LOG)"
    status=1
fi
# Shortcut registration: the main log line is required (see
# header) and must report zero failures with at least the
# enabled-default count registered (last line wins — it is
# the current registration state). A missing line means
# registration never ran behind a live window.
shortcut_line="$(grep_launch -oE "Global shortcuts registered: [0-9]+ \\(failed: [0-9]+\\)" | tail -n 1 || true)"
if [ -z "$shortcut_line" ]; then
    echo "::error::no 'Global shortcuts registered' line in $LOG (shortcut registration never ran)"
    status=1
else
    shortcut_registered="$(printf '%s' "$shortcut_line" | sed -E 's/.*registered: ([0-9]+).*/\1/')"
    shortcut_failed="$(printf '%s' "$shortcut_line" | sed -E 's/.*\(failed: ([0-9]+)\)/\1/')"
    if [ "$shortcut_failed" != "0" ]; then
        echo "::error::global shortcut registration failed for $shortcut_failed shortcut(s) (see 'Global shortcuts registered' in $LOG)"
        status=1
    fi
    if [ "$shortcut_registered" -lt 12 ]; then
        echo "::error::only $shortcut_registered global shortcut(s) registered, expected at least 12 (the enabled defaults; see 'Global shortcuts registered' in $LOG)"
        status=1
    fi
fi
if grep_launch -qE "Failed to register shortcuts|Could not register shortcuts"; then
    echo "::warning::global shortcut registration reported failure in $LOG (renderer-side line; the main log line above is the gate)"
fi
if [ "$second_instance" = "fail" ]; then
    echo "::error::second launch was not refused by the single-instance lock (see second-instance log in $LOG)"
    status=1
fi
if [ "$seed_status" = "fail" ]; then
    echo "::error::first-run seeding did not write settings.json/shortcuts.json into the profile (see profile seed check in $LOG)"
    status=1
elif [ "$seed_status" = "warn" ]; then
    echo "::warning::profile seed files not found under the smoke profile or fresh in the real home's Application Support (macOS HOME redirect is best-effort; not a smoke failure)"
fi
# After the verdict greps: dump text must not feed them.
if [ "$status" -ne 0 ] && [ "$RUNNER_OS" = "macOS" ] && [ "${EDEX_SMOKE_INSTALLER:-}" = "1" ]; then
    dump_macos_diagnostics
fi
exit "$status"
