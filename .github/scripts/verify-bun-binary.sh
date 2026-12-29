#!/usr/bin/env bash
# Verify the Bun binary setup-bun installed. Order matters:
# the sha256 pin in .github/bun-binary-sha256.txt is checked
# BEFORE the binary is executed at all (even --version), so a
# swapped/corrupted download fails instead of running; only a
# hash-verified binary is then asked its version, which must
# match .bun-version exactly. A CI matrix platform
# (linux-x64/linux-arm64/windows-x64/darwin-arm64,
# .github/ci-matrix.json) with no pin fails closed: those legs
# must never run an unverified bun just because a pin line was
# dropped. Other platforms warn and print the actual hash
# (pin it from the release SHASUMS256.txt, see that file);
# they still get the version check, after the warning.
# Env: RUNNER_OS, RUNNER_ARCH (Actions-provided). BUN_BIN
# overrides which bun is verified (default: bun on PATH, what
# setup-bun installed; tests pass the runner's own bun so a
# different PATH bun cannot fail or pass the pin for it).
set -eo pipefail

. .github/scripts/ci-helpers.sh
bun_bin="${BUN_BIN:-bun}"
expected_version="$(tr -d '[:space:]' < .bun-version)"

case "$RUNNER_OS-$RUNNER_ARCH" in
    Linux-X64) platform="linux-x64" ;;
    Linux-ARM64) platform="linux-arm64" ;;
    Windows-X64) platform="windows-x64" ;;
    macOS-ARM64) platform="darwin-arm64" ;;
    macOS-X64) platform="darwin-x64" ;;
    *) platform="$(echo "$RUNNER_OS-$RUNNER_ARCH" | tr '[:upper:]' '[:lower:]')" ;;
esac

bun_path="$(command -v "$bun_bin")"
actual_hash="$(sha256_of "$bun_path")"

pinned_hash="$(awk -v platform="$platform" '$1 == platform {print $2}' .github/bun-binary-sha256.txt)"
if [ -z "$pinned_hash" ]; then
    case "$platform" in
        linux-x64 | linux-arm64 | windows-x64 | darwin-arm64)
            echo "::error::no pinned bun binary sha256 for matrix platform $platform in .github/bun-binary-sha256.txt; actual bun hash is $actual_hash (verify against the oven-sh/bun release SHASUMS256.txt, then pin it)"
            exit 1
            ;;
    esac
    echo "::warning::no pinned bun binary sha256 for $platform in .github/bun-binary-sha256.txt; actual bun hash is $actual_hash (verify against the oven-sh/bun release SHASUMS256.txt before pinning)"
elif [ "$actual_hash" != "$pinned_hash" ]; then
    echo "::error::bun binary sha256 mismatch for $platform: got $actual_hash, pinned $pinned_hash"
    exit 1
fi

# First execution of the binary: hash already verified above
# (or explicitly unpinned-and-warned on a non-matrix platform).
actual_version="$("$bun_bin" --version)"
if [ "$actual_version" != "$expected_version" ]; then
    echo "::error::bun version is $actual_version, .bun-version pins $expected_version"
    exit 1
fi
if [ -n "$pinned_hash" ]; then
    echo "bun $actual_version binary sha256 verified for $platform"
fi
