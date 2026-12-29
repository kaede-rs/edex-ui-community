#!/usr/bin/env bash
# The vendored encom-globe bundle is a 1.6MB browserify blob
# nobody reviews line by line; its only integrity record is
# the sha256 in src/assets/vendor/README.md. Recompute and
# compare so a bundle change without a README update (or a
# README edit without the bundle) fails instead of drifting.
# A deliberate replacement updates both in one commit and
# passes. Run from the repo root (ci-helpers.sh is sourced
# by relative path, as in ci.yml).
# Usage: verify-vendor-sha.sh [readme] [bundle]
set -eu

readme="${1:-src/assets/vendor/README.md}"
bundle="${2:-src/assets/vendor/encom-globe.js}"

. .github/scripts/ci-helpers.sh

# The encom-globe section's recorded hash: first 64-hex token
# after its heading (the file-icons hash follows later).
recorded="$(awk '/^## encom-globe\.js/ { found=1 } found && match($0, /[0-9a-f]{64}/) { print substr($0, RSTART, 64); exit }' "$readme")"
if [ -z "$recorded" ]; then
    echo "::error::no sha256 recorded for encom-globe.js in $readme (fail-closed)"
    exit 1
fi
actual="$(sha256_of "$bundle")"
if [ "$actual" != "$recorded" ]; then
    echo "::error::$bundle sha256 $actual does not match $readme record $recorded; a deliberate bundle replacement updates both in one commit"
    exit 1
fi
echo "vendor sha256 verified: $bundle ($actual)"
