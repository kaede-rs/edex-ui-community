#!/usr/bin/env bash
# Verify the Bun binary setup-bun installed: version must match
# .bun-version exactly, and where .github/bun-binary-sha256.txt
# pins this platform's binary hash, the hash must match.
# setup-bun downloads a release zip over the network; the pin
# is what makes a swapped/corrupted download fail instead of
# running. A CI matrix platform (linux-x64/linux-arm64/
# windows-x64/darwin-arm64, .github/ci-matrix.json) with no pin
# fails closed: those legs must never run an unverified bun
# just because a pin line was dropped. Other platforms warn
# and print the actual hash (pin it from the release
# SHASUMS256.txt, see that file).
# Env: RUNNER_OS, RUNNER_ARCH (Actions-provided). BUN_BIN
# overrides which bun is verified (default: bun on PATH, what
# setup-bun installed; tests pass the runner's own bun so a
# different PATH bun cannot fail or pass the pin for it).
set -eo pipefail

. .github/scripts/ci-helpers.sh
bun_bin="${BUN_BIN:-bun}"
expected_version="$(tr -d '[:space:]' < .bun-version)"
actual_version="$("$bun_bin" --version)"
if [ "$actual_version" != "$expected_version" ]; then
    echo "::error::bun version is $actual_version, .bun-version pins $expected_version"
    exit 1
fi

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
            echo "::error::no pinned bun binary sha256 for matrix platform $platform in .github/bun-binary-sha256.txt; actual bun $actual_version hash is $actual_hash (verify against the oven-sh/bun release SHASUMS256.txt, then pin it)"
            exit 1
            ;;
    esac
    echo "::warning::no pinned bun binary sha256 for $platform in .github/bun-binary-sha256.txt; actual bun $actual_version hash is $actual_hash (verify against the oven-sh/bun release SHASUMS256.txt before pinning)"
    exit 0
fi
if [ "$actual_hash" != "$pinned_hash" ]; then
    echo "::error::bun binary sha256 mismatch for $platform: got $actual_hash, pinned $pinned_hash"
    exit 1
fi
echo "bun $actual_version binary sha256 verified for $platform"
