# shellcheck shell=bash
# Shared CI step helpers, sourced by ci.yml bash steps. Candidate
# discovery is find-based (only the Linux x64 layout is verified):
# prefer app-named/eDEX/launcher/Setup binaries, never the bundled
# bun(.exe) or a helper (booting/arch-checking those proves
# nothing); every fallback pick is warned with its real name so a
# green leg shows what actually ran. find_* set FOUND_CANDIDATE
# instead of echoing, so warnings stay on stdout (Actions
# annotations) and can tee into the caller's log.

# Extra packages (e.g. xvfb imagemagick for the smoke job) precede
# the shared build/runtime set.
install_linux_deps() {
    # apt mirrors flake transiently; one retry each instead of
    # a red leg. A genuinely missing package fails both.
    sudo apt-get update || { sleep 5; sudo apt-get update; }
    sudo apt-get install -y "$@" libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
        || { sleep 5; sudo apt-get install -y "$@" libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev; }
}

# Git Bash on the windows-2025 runner has no unzip (verified in CI
# 2026-12-20) and its tar is GNU tar, which cannot read zip.
# PowerShell's Expand-Archive is stock on the runner; paths go
# through env vars so no quoting of the file names is involved.
# $3 is the caller's ::error:: line, printed before diagnostics
# when the tools are missing (fail-closed: caller exits).
expand_archive_zip() {
    if ! command -v powershell.exe > /dev/null 2>&1 || ! command -v cygpath > /dev/null 2>&1; then
        echo "$3"
        echo "PATH=$PATH"
        command -v powershell.exe cygpath tar file sha256sum || true
        return 1
    fi
    # shellcheck disable=SC2016,SC2034 # $env:EDEX_* is PowerShell's, read there, not by bash
    EDEX_ZIP="$(cygpath -w "$1")" EDEX_DEST="$(cygpath -w "$2")" \
        powershell.exe -NoProfile -Command 'Expand-Archive -LiteralPath $env:EDEX_ZIP -DestinationPath $env:EDEX_DEST -Force'
}

# First executable match of a find invocation (args passed through).
first_executable() {
    find "$@" -print0 | while IFS= read -r -d '' candidate; do
        if [ -x "$candidate" ]; then
            printf '%s' "$candidate"
            break
        fi
    done
}

# $1/$3 = warning text around the fallback path $2 (split so file
# names never go through printf as a format), $4 = optional log
# file to tee into.
warn_fallback() {
    FOUND_FALLBACK=1
    if [ -n "${4:-}" ]; then
        echo "::warning::$1$2$3" | tee -a "$4"
    else
        echo "::warning::$1$2$3"
    fi
}

FOUND_CANDIDATE=""
# 1 when the pick came from a fallback branch (warn_fallback).
# Launch smoke only warns (booting the fallback still smokes
# something); the arch verify fails on it, because arch-checking
# an arbitrary exe proves nothing about the installer.
FOUND_FALLBACK=0

# Windows Setup exe under $1; $2/$3/$4 as in warn_fallback. Prefer
# the Setup exe by name: the first .exe could be the bundled
# bun.exe (same arch, vacuous arch check) or a helper.
find_setup_exe() {
    FOUND_FALLBACK=0
    FOUND_CANDIDATE="$(find "$1" -iname '*setup*.exe' -type f ! -iname 'bun.exe' ! -iname '*helper*.exe' | head -n 1)"
    if [ -z "$FOUND_CANDIDATE" ]; then
        FOUND_CANDIDATE="$(find "$1" -iname '*.exe' -type f ! -iname 'bun.exe' ! -iname '*helper*.exe' | head -n 1)"
        if [ -n "$FOUND_CANDIDATE" ]; then
            warn_fallback "$2" "$FOUND_CANDIDATE" "${3:-}" "${4:-}"
        fi
    fi
}

# App binary in a .app/Contents/MacOS dir ($1), app base name $2;
# $3/$4/$5 as in warn_fallback. Prefer app-named/eDEX/launcher:
# the first file could be a helper or the bundled bun. Both the
# preferred pick and the fallback are executable-filtered unless
# $6 is "any" (the arch check only runs lipo on the pick, so a
# non-executable file still verifies; launching needs the filter).
find_app_binary() {
    FOUND_FALLBACK=0
    if [ "${6:-}" = "any" ]; then
        FOUND_CANDIDATE="$(find "$1" -type f \( -name "$2" -o -iname '*edex*' -o -iname 'launcher' \) ! -iname '*helper*' ! -iname 'bun' | head -n 1)"
    else
        FOUND_CANDIDATE="$(first_executable "$1" -type f \( -name "$2" -o -iname '*edex*' -o -iname 'launcher' \) ! -iname '*helper*' ! -iname 'bun')"
    fi
    if [ -z "$FOUND_CANDIDATE" ]; then
        if [ "${6:-}" = "any" ]; then
            FOUND_CANDIDATE="$(find "$1" -type f ! -iname '*helper*' ! -iname 'bun' | head -n 1)"
        else
            FOUND_CANDIDATE="$(first_executable "$1" -type f ! -iname '*helper*' ! -iname 'bun')"
        fi
        if [ -n "$FOUND_CANDIDATE" ]; then
            warn_fallback "$3" "$FOUND_CANDIDATE" "${4:-}" "${5:-}"
        fi
    fi
}

# Dev-build launcher under $1 (build-output), fallback warnings
# teed to log $2. Prefer a file named launcher(.exe); fallbacks
# prefer app-named/eDEX/launcher binaries and never pick the
# bundled bun(.exe) or a helper (booting those proves nothing).
# Sets FOUND_CANDIDATE (empty when nothing qualifies).
find_dev_launcher() {
    # shellcheck disable=SC2034 # read by callers after return (see header)
    FOUND_FALLBACK=0
    FOUND_CANDIDATE="$(find "$1" -type f \( -name launcher -o -name launcher.exe \) | head -n 1)"
    if [ -z "$FOUND_CANDIDATE" ]; then
        FOUND_CANDIDATE="$(first_executable "$1" -type f -path '*.app/Contents/MacOS/*' \( -iname '*edex*' -o -iname 'launcher*' \) ! -iname '*helper*' ! -iname 'bun')"
        if [ -n "$FOUND_CANDIDATE" ]; then
            warn_fallback "launcher fallback (.app Contents/MacOS, app-named/eDEX): " "$FOUND_CANDIDATE" "" "$2"
        fi
    fi
    if [ -z "$FOUND_CANDIDATE" ]; then
        FOUND_CANDIDATE="$(first_executable "$1" -type f -path '*.app/Contents/MacOS/*' ! -iname '*helper*' ! -iname 'bun')"
        if [ -n "$FOUND_CANDIDATE" ]; then
            warn_fallback "launcher fallback (first non-helper/non-bun executable in .app Contents/MacOS): " "$FOUND_CANDIDATE" "" "$2"
        fi
    fi
    if [ -z "$FOUND_CANDIDATE" ]; then
        FOUND_CANDIDATE="$(find "$1" -type f -path '*/bin/*.exe' \( -iname '*edex*.exe' -o -iname '*launcher*.exe' \) ! -iname 'bun.exe' ! -iname '*helper*.exe' | head -n 1)"
        if [ -n "$FOUND_CANDIDATE" ]; then
            warn_fallback "launcher fallback (bin/ eDEX/launcher exe): " "$FOUND_CANDIDATE" "" "$2"
        fi
    fi
    if [ -z "$FOUND_CANDIDATE" ]; then
        FOUND_CANDIDATE="$(find "$1" -type f -path '*/bin/*.exe' ! -iname 'bun.exe' ! -iname '*helper*.exe' | head -n 1)"
        if [ -n "$FOUND_CANDIDATE" ]; then
            warn_fallback "launcher fallback (first non-bun/non-helper exe under bin/): " "$FOUND_CANDIDATE" "" "$2"
        fi
    fi
}

# sha256sum (Linux/Windows Git Bash) vs shasum (macOS): one
# spelling for every caller. No tool = fail closed, never a
# silently unverified hash.
sha256_of() {
    if command -v sha256sum > /dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    elif command -v shasum > /dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}'
    else
        echo "::error::neither sha256sum nor shasum found; sha256 cannot be verified (fail-closed)" >&2
        return 1
    fi
}

# $1 = check file in sha256sum format; omit or "-" for stdin.
sha256_check() {
    if command -v sha256sum > /dev/null 2>&1; then
        sha256sum --check "${1:--}"
    elif command -v shasum > /dev/null 2>&1; then
        shasum -a 256 --check "${1:--}"
    else
        echo "::error::neither sha256sum nor shasum found; sha256 cannot be verified (fail-closed)" >&2
        return 1
    fi
}

# Three attempts with growing sleeps for network fetches
# (registry, gh download): transient failures retry instead of
# reddening the leg; a real error fails all three identically.
# $1 = label for the retry line, rest = command + args.
retry3() {
    local label="$1"
    shift
    local attempt
    for attempt in 1 2 3; do
        "$@" && return 0
        echo "$label attempt $attempt failed; retrying"
        sleep $((attempt * 5))
    done
    return 1
}
