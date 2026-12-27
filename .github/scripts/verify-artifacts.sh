#!/usr/bin/env bash
# Verify the build leg's installer artifact and write
# artifacts/SHA256SUMS (the ci.yml build job's verify step,
# extracted verbatim so it is fixture-tested in
# tests/unit/ciHelpers.test.mjs; the step comment in ci.yml
# states the contract). Run from the repo root.
#
# Usage: verify-artifacts.sh <installer-glob> <installer-prefix>
#        <update-json-name> <expected-arch-token>
# Env: RUNNER_OS, RUNNER_ARCH, RUNNER_TEMP (Actions-provided).
# The glob arrives quoted from ci.yml and expands here, in the
# repo root, exactly as the inline step expanded it.
# set -eo pipefail matches the Actions default bash shell the
# inline step ran under; a plain `bash script.sh` would lose it.
set -eo pipefail

if [ "$#" -ne 4 ]; then
    echo "usage: verify-artifacts.sh <installer-glob> <installer-prefix> <update-json-name> <expected-arch-token>" >&2
    exit 2
fi
INSTALLER_GLOB="$1"
INSTALLER_PREFIX="$2"
UPDATE_JSON="$3"
EXPECTED_ARCH="$4"

. .github/scripts/ci-helpers.sh
ls -la artifacts/
shopt -s nullglob
installers=( $INSTALLER_GLOB )
updates=( artifacts/stable-*-update.json )
if [ "${#installers[@]}" -ne 1 ]; then
    echo "::error::expected exactly 1 installer matching $INSTALLER_GLOB, found ${#installers[@]}: ${installers[*]:-<none>}"
    exit 1
fi
if [ "${#updates[@]}" -ne 1 ]; then
    echo "::error::expected exactly 1 update.json matching artifacts/stable-*-update.json, found ${#updates[@]}: ${updates[*]:-<none>}"
    exit 1
fi
installer_base="$(basename "${installers[0]}")"
update_base="$(basename "${updates[0]}")"
case "$installer_base" in
    "$INSTALLER_PREFIX"*) ;;
    *)
        echo "::error::installer $installer_base does not start with expected prefix $INSTALLER_PREFIX (inferred name; actual artifacts/ listing above)"
        exit 1
        ;;
esac
if [ "$update_base" != "$UPDATE_JSON" ]; then
    echo "::error::update.json is $update_base, expected $UPDATE_JSON (inferred name; actual artifacts/ listing above)"
    exit 1
fi
# The rest of the stable-* set, keyed to this
# leg's prefix (stable-linux-x64 etc.): exactly
# one payload, exactly one checksum.json, and no
# other stable-* file. The upload below globs
# stable-*, so this is what keeps a stray or
# wrong-leg file out of the artifact.
stable_prefix="${update_base%-update.json}"
payloads=( artifacts/"$stable_prefix"-*.tar.zst )
if [ "${#payloads[@]}" -ne 1 ]; then
    echo "::error::expected exactly 1 update payload matching artifacts/$stable_prefix-*.tar.zst, found ${#payloads[@]}: ${payloads[*]:-<none>}"
    exit 1
fi
checksums=( artifacts/"$stable_prefix"-checksum.json )
if [ "${#checksums[@]}" -ne 1 ]; then
    echo "::error::expected exactly 1 checksum.json matching artifacts/$stable_prefix-checksum.json, found ${#checksums[@]}: ${checksums[*]:-<none>}"
    exit 1
fi
stable_all=( artifacts/stable-* )
if [ "${#stable_all[@]}" -ne 3 ]; then
    echo "::error::expected exactly 3 stable-* files (update.json + payload + checksum.json), found ${#stable_all[@]}: ${stable_all[*]:-<none>}"
    exit 1
fi
payload_base="$(basename "${payloads[0]}")"
checksum_base="$(basename "${checksums[0]}")"
# Binary arch check (see step comment). Extract
# or mount into a temp dir; never modify the
# artifact that gets hashed and uploaded below.
arch_tmp="$(mktemp -d)"
arch_target=""
arch_report=""
if [ "$RUNNER_OS" = "Linux" ]; then
    tar -xzf "${installers[0]}" -C "$arch_tmp" ./installer 2>/dev/null \
        || tar -xzf "${installers[0]}" -C "$arch_tmp"
    arch_target="$(find "$arch_tmp" -maxdepth 3 -name installer -type f | head -n 1)"
elif [ "$RUNNER_OS" = "Windows" ]; then
    if ! expand_archive_zip "${installers[0]}" "$arch_tmp" "::error::powershell.exe/cygpath not found on this runner; installer arch cannot be verified (fail-closed)"; then
        echo "runner diagnostics: RUNNER_OS=$RUNNER_OS RUNNER_ARCH=${RUNNER_ARCH:-<unset>} uname=$(uname -a 2>/dev/null || echo unknown)"
        exit 1
    fi
    find "$arch_tmp" -iname '*.exe' -type f
    find_setup_exe "$arch_tmp" "no *Setup*.exe in ${installers[0]}; arch-checking fallback exe " " (zip contents are inferred; exe list above)"
    if [ "$FOUND_FALLBACK" = "1" ]; then
        # Arch-checking an arbitrary fallback exe proves nothing
        # about the installer: fail, do not warn-and-pass.
        echo "::error::no *Setup*.exe in ${installers[0]}; refusing to arch-check fallback exe $FOUND_CANDIDATE (zip contents are inferred; exe list above)"
        exit 1
    fi
    arch_target="$FOUND_CANDIDATE"
elif [ "$RUNNER_OS" = "macOS" ]; then
    mkdir -p "$arch_tmp/mnt"
    if hdiutil attach -nobrowse -readonly -mountpoint "$arch_tmp/mnt" "${installers[0]}" > "$arch_tmp/hdiutil.log" 2>&1; then
        find "$arch_tmp/mnt" -maxdepth 3
        app="$(find "$arch_tmp/mnt" -maxdepth 2 -name '*.app' -type d | head -n 1)"
        if [ -n "$app" ]; then
            find "$app/Contents/MacOS" -type f
            find_app_binary "$app/Contents/MacOS" "$(basename "$app" .app)" "no app-named/eDEX/launcher binary in $app/Contents/MacOS; arch-checking fallback " " (dmg contents are inferred; file list above)" "" any
            if [ "$FOUND_FALLBACK" = "1" ]; then
                echo "::error::no app-named/eDEX/launcher binary in $app/Contents/MacOS; refusing to arch-check fallback $FOUND_CANDIDATE (dmg contents are inferred; file list above)"
                hdiutil detach "$arch_tmp/mnt" || true
                exit 1
            fi
            arch_target="$FOUND_CANDIDATE"
        fi
    else
        cat "$arch_tmp/hdiutil.log"
        echo "::error::could not mount ${installers[0]} to verify its arch (dmg layout is inferred; see hdiutil output above)"
        exit 1
    fi
fi
if [ -n "$arch_target" ]; then
    if [ "$RUNNER_OS" = "macOS" ]; then
        if command -v lipo > /dev/null 2>&1; then
            arch_report="$(lipo -archs "$arch_target" 2>&1 || true)"
        else
            echo "::error::lipo not found on this runner; installer arch cannot be verified (fail-closed)"
            echo "runner diagnostics: RUNNER_OS=$RUNNER_OS RUNNER_ARCH=${RUNNER_ARCH:-<unset>} uname=$(uname -a 2>/dev/null || echo unknown)"
            echo "PATH=$PATH"
            command -v lipo file xcrun || true
            hdiutil detach "$arch_tmp/mnt" || true
            exit 1
        fi
    elif command -v file > /dev/null 2>&1; then
        arch_report="$(file "$arch_target")"
    else
        echo "::error::file not found on this runner; installer arch cannot be verified (fail-closed)"
        echo "runner diagnostics: RUNNER_OS=$RUNNER_OS RUNNER_ARCH=${RUNNER_ARCH:-<unset>} uname=$(uname -a 2>/dev/null || echo unknown)"
        echo "PATH=$PATH"
        command -v file unzip tar || true
        exit 1
    fi
else
    find "$arch_tmp" -maxdepth 4 || true
    echo "::error::no installer binary found inside ${installers[0]} to verify arch (contents are inferred; tree above)"
    [ "$RUNNER_OS" = "macOS" ] && hdiutil detach "$arch_tmp/mnt" || true
    exit 1
fi
if [ -z "$arch_report" ]; then
    # An empty report (lipo/file produced nothing) must not skip
    # the arch check: unverified is a failed leg, not a pass.
    echo "::error::installer arch report is empty for $arch_target; arch cannot be verified (fail-closed)"
    [ "$RUNNER_OS" = "macOS" ] && hdiutil detach "$arch_tmp/mnt" || true
    exit 1
fi
if [ -n "$arch_report" ]; then
    echo "installer binary arch-checked: $arch_target"
    echo "installer arch report: $arch_report"
    # Judge only the description after `file`'s
    # "path: " separator (lipo prints bare archs, no
    # separator): a path component carrying the arch
    # token itself would otherwise pass a wrong-arch
    # binary. Strip through ": ", not the first ":",
    # so a Windows drive letter (C:\...: PE32) does
    # not leave the rest of the path in the judged text.
    arch_desc="${arch_report#*: }"
    if [ "$RUNNER_OS" = "macOS" ]; then
        # lipo prints a space-separated arch list; a universal
        # binary passes only if the expected arch is a whole
        # list entry, not a substring of another arch name.
        case " $arch_desc " in
            *" $EXPECTED_ARCH "*) ;;
            *)
                echo "::error::installer binary arch list does not contain expected $EXPECTED_ARCH: $arch_report"
                hdiutil detach "$arch_tmp/mnt" || true
                exit 1
                ;;
        esac
    else
        case "$arch_desc" in
            *"$EXPECTED_ARCH"*) ;;
            *)
                echo "::error::installer binary arch does not contain expected $EXPECTED_ARCH: $arch_report"
                exit 1
                ;;
        esac
    fi
fi
if [ "$RUNNER_OS" = "macOS" ]; then
    hdiutil detach "$arch_tmp/mnt" || true
fi
rm -rf "$arch_tmp"
# Bundled bun/CEF arch: the installer is only a
# self-extractor; the shipped bun + libcef live
# in the update payload. Extract just those
# members (exact names from the listing, so GNU
# and BSD tar behave alike; file -L follows the
# bin/libcef.so symlink) and judge them like
# the installer above. Member names are verified
# on the Linux payload (bin/bun,
# bin/cef/libcef.so) and inferred for the other
# legs (bun.exe/libcef.dll; .app bun + CEF
# framework binary): a leg whose layout differs
# fails here with the candidate listing, never
# silently unverified.
if ! command -v zstd > /dev/null 2>&1; then
    echo "::error::zstd not found on this runner; bundled bun/CEF arch cannot be verified (fail-closed)"
    echo "runner diagnostics: RUNNER_OS=$RUNNER_OS RUNNER_ARCH=${RUNNER_ARCH:-<unset>} uname=$(uname -a 2>/dev/null || echo unknown)"
    echo "PATH=$PATH"
    command -v zstd tar file lipo || true
    exit 1
fi
# pipefail: a truncated payload must not list or
# extract as a short-but-valid tar.
set -o pipefail
payload_members="$(zstd -dc "artifacts/$payload_base" | tar -tf -)"
bun_members=()
cef_members=()
while IFS= read -r member; do
    case "/$member" in
        */bun|*/bun.exe) bun_members+=("$member") ;;
        */libcef.so|*/libcef.dll|*/libcef.dylib|*/"Chromium Embedded Framework") cef_members+=("$member") ;;
    esac
done <<< "$payload_members"
if [ "${#bun_members[@]}" -eq 0 ] || [ "${#cef_members[@]}" -eq 0 ]; then
    echo "::error::payload $payload_base has no bundled bun (${#bun_members[@]} member(s)) or CEF (${#cef_members[@]} member(s)) to arch-check"
    echo "$payload_members" | grep -iE 'bun|cef' || true
    exit 1
fi
# RUNNER_TEMP, not /tmp: bun + libcef extract
# to ~580MB and /tmp can be a small tmpfs.
payload_tmp="$(mktemp -d "${RUNNER_TEMP:-/tmp}/edex-payload.XXXXXX")"
zstd -dc "artifacts/$payload_base" | tar -xf - -C "$payload_tmp" "${bun_members[@]}" "${cef_members[@]}"
for bundled in "${bun_members[@]}" "${cef_members[@]}"; do
    if [ "$RUNNER_OS" = "macOS" ]; then
        bundled_report="$(lipo -archs "$payload_tmp/$bundled" 2>&1 || true)"
    else
        bundled_report="$(file -L "$payload_tmp/$bundled")"
    fi
    echo "bundled binary arch-checked: $bundled"
    echo "bundled arch report: $bundled_report"
    # Same ": " separator rule as the installer:
    # judge only file's description (lipo prints
    # bare archs), so an arch token in the member
    # path cannot pass a wrong-arch binary; macOS
    # arch lists are matched per whole entry.
    bundled_desc="${bundled_report#*: }"
    if [ "$RUNNER_OS" = "macOS" ]; then
        case " $bundled_desc " in
            *" $EXPECTED_ARCH "*) ;;
            *)
                echo "::error::bundled binary $bundled arch list does not contain expected $EXPECTED_ARCH: $bundled_report"
                exit 1
                ;;
        esac
    else
        case "$bundled_desc" in
            *"$EXPECTED_ARCH"*) ;;
            *)
                echo "::error::bundled binary $bundled arch does not contain expected $EXPECTED_ARCH: $bundled_report"
                exit 1
                ;;
        esac
    fi
done
rm -rf "$payload_tmp"
# SHA256SUMS via the same tool local builds use,
# then assert it covers exactly the files the
# upload ships (installer + the 3 stable-*
# files): the tool globs more broadly than the
# matrix installer pattern, so a stray archive
# in artifacts/ must fail here, not ride along
# summed-but-not-uploaded (or vice versa).
# SHA256SUMS itself and codesign.log are the
# only uploaded files not summed (a file cannot
# sum itself; the log is a diagnostic, not a
# download). If the checksum tool's set ever
# changes on purpose, update this expected set
# and the upload paths together.
bun tools/checksum-artifacts.js
# Strip "<hash>  " (or "<hash> *") only, so a
# spaced file name stays whole like the arrays
# above; awk's second field would truncate it.
summed="$(awk '{ sub(/^[^ ]+ ( |\*)/, ""); print }' artifacts/SHA256SUMS | sort)"
expected_summed="$(printf '%s\n' "$installer_base" "$update_base" "$payload_base" "$checksum_base" | sort)"
if [ "$summed" != "$expected_summed" ]; then
    echo "::error::SHA256SUMS covers a different file set than the upload"
    echo "summed: $(echo "$summed" | tr '\n' ' ')"
    echo "expected: $(echo "$expected_summed" | tr '\n' ' ')"
    exit 1
fi
# Hash values, not just the name set: recompute every sum.
# A checksum tool bug (or a stub) writing well-formed lines
# with wrong hashes must fail here, not ship sums that fail
# every downloader's check. No sha256 tool = fail-closed.
if command -v sha256sum > /dev/null 2>&1; then
    (cd artifacts && sha256sum --check SHA256SUMS)
elif command -v shasum > /dev/null 2>&1; then
    (cd artifacts && shasum -a 256 --check SHA256SUMS)
else
    echo "::error::neither sha256sum nor shasum found on this runner; SHA256SUMS values cannot be verified (fail-closed)"
    echo "runner diagnostics: RUNNER_OS=$RUNNER_OS RUNNER_ARCH=${RUNNER_ARCH:-<unset>} uname=$(uname -a 2>/dev/null || echo unknown)"
    echo "PATH=$PATH"
    exit 1
fi
