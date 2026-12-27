#!/usr/bin/env bash
# Verify the Bun binary setup-bun installed: version must match
# .bun-version exactly, and where .github/bun-binary-sha256.txt
# pins this platform's binary hash, the hash must match.
# setup-bun downloads a release zip over the network; the pin
# is what makes a swapped/corrupted download fail instead of
# running. Unpinned platforms warn and print the actual hash
# (pin it from the release SHASUMS256.txt, see that file).
# Env: RUNNER_OS, RUNNER_ARCH (Actions-provided).
set -eo pipefail

expected_version="$(tr -d '[:space:]' < .bun-version)"
actual_version="$(bun --version)"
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

bun_path="$(command -v bun)"
if command -v sha256sum > /dev/null 2>&1; then
    actual_hash="$(sha256sum "$bun_path" | awk '{print $1}')"
elif command -v shasum > /dev/null 2>&1; then
    actual_hash="$(shasum -a 256 "$bun_path" | awk '{print $1}')"
else
    echo "::error::neither sha256sum nor shasum found; bun binary hash cannot be verified (fail-closed)"
    exit 1
fi

pinned_hash="$(awk -v platform="$platform" '$1 == platform {print $2}' .github/bun-binary-sha256.txt)"
if [ -z "$pinned_hash" ]; then
    echo "::warning::no pinned bun binary sha256 for $platform in .github/bun-binary-sha256.txt; actual bun $actual_version hash is $actual_hash (verify against the oven-sh/bun release SHASUMS256.txt before pinning)"
    exit 0
fi
if [ "$actual_hash" != "$pinned_hash" ]; then
    echo "::error::bun binary sha256 mismatch for $platform: got $actual_hash, pinned $pinned_hash"
    exit 1
fi
echo "bun $actual_version binary sha256 verified for $platform"
