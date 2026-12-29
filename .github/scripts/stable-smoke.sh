#!/usr/bin/env bash
# Stable installer smoke for one CI leg: unpack the shipped
# artifact downloaded from the build job (never a rebuild, so
# what passes is what ships), find its installer executable,
# and hand it to launch-smoke.sh in installer mode (the
# self-extractor installs and auto-launches; launch-smoke.sh
# stops that instance and judges a fresh launch of the
# installed launcher). Discovery is glob/find-based with tree
# dumps into the log; fallbacks never pick bun.exe/a helper
# and are logged by real name (ci-helpers.sh).
# Usage: stable-smoke.sh <log> <shipped-artifact-dir> <screenshot>
# Env: RUNNER_OS (Actions-provided: Linux/Windows/macOS).
# Run from the repo root (ci-helpers/launch-smoke are sourced
# by relative path, as in ci.yml).
set -eo pipefail

if [ "$#" -ne 3 ]; then
    echo "usage: stable-smoke.sh <log> <shipped-artifact-dir> <screenshot>" >&2
    exit 2
fi
log="$1"
shipped="$2"
screenshot="$3"

. .github/scripts/ci-helpers.sh
: > "$log"
find "$shipped" -maxdepth 2 >> "$log" 2>&1 || true
shopt -s nullglob
case "$RUNNER_OS" in
    Linux) installers=( "$shipped"/*-Setup.tar.gz ) ;;
    Windows) installers=( "$shipped"/*-Setup.zip ) ;;
    macOS) installers=( "$shipped"/*.dmg ) ;;
    *) installers=() ;;
esac
if [ "${#installers[@]}" -ne 1 ]; then
    echo "::error::expected exactly 1 stable installer in $shipped/, found ${#installers[@]}: ${installers[*]:-<none>}"
    cat "$log"
    exit 1
fi
work="$(mktemp -d)"
profile="$(mktemp -d)"
export EDEX_SMOKE_HOME="$profile"
target=""
if [ "$RUNNER_OS" = "Linux" ]; then
    tar -xzf "${installers[0]}" -C "$work"
    find "$work" -maxdepth 3 >> "$log" 2>&1 || true
    target="$(find "$work" -maxdepth 2 -name installer -type f | head -n 1)"
    [ -n "$target" ] && chmod +x "$target" || true
elif [ "$RUNNER_OS" = "Windows" ]; then
    if ! expand_archive_zip "${installers[0]}" "$work" "::error::powershell.exe/cygpath not found on this runner; cannot extract ${installers[0]}"; then
        cat "$log"
        exit 1
    fi
    find "$work" -maxdepth 3 >> "$log" 2>&1 || true
    find_setup_exe "$work" "no *Setup*.exe in ${installers[0]}; running fallback exe " " (zip contents are inferred; tree in log)" "$log"
    target="$FOUND_CANDIDATE"
elif [ "$RUNNER_OS" = "macOS" ]; then
    mkdir -p "$work/mnt"
    if ! hdiutil attach -nobrowse -readonly -mountpoint "$work/mnt" "${installers[0]}" >> "$log" 2>&1; then
        echo "::error::could not mount ${installers[0]} (dmg layout is inferred; see log)"
        cat "$log"
        exit 1
    fi
    find "$work/mnt" -maxdepth 3 >> "$log" 2>&1 || true
    app="$(find "$work/mnt" -maxdepth 2 -name '*.app' -type d | head -n 1)"
    if [ -n "$app" ]; then
        # ditto, not cp -R: preserves the
        # bundle's symlinks/xattrs exactly
        # (CEF framework links); a mangled
        # copy would fail the launch for a
        # reason users never hit. The .app
        # expands in place on first launch
        # (see launch-smoke.sh), so this copy
        # is also the installed app the smoke
        # relaunches. xattr/ls go to the log:
        # quarantine state and the extractor
        # layout are prime suspects if the
        # stable leg stays red.
        copied_app="$work/$(basename "$app")"
        ditto "$app" "$copied_app"
        {
            echo "copied app: $copied_app"
            xattr -lr "$copied_app" 2>&1 | head -n 50 || true
            ls -la "$copied_app/Contents/MacOS" 2>&1 || true
        } >> "$log" 2>&1
        find_app_binary "$copied_app/Contents/MacOS" "$(basename "$app" .app)" "no app-named/eDEX/launcher binary in $copied_app/Contents/MacOS; launching fallback " " (dmg contents are inferred; tree in log)" "$log"
        target="$FOUND_CANDIDATE"
    fi
    hdiutil detach "$work/mnt" || true
fi
if [ -z "$target" ]; then
    echo "::error::no stable installer executable found inside ${installers[0]} (contents are inferred; tree in log)"
    cat "$log"
    exit 1
fi
EDEX_SMOKE_INSTALLER=1 bash .github/scripts/launch-smoke.sh "$log" "$target" "$screenshot"
