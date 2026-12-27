#!/usr/bin/env bash
# Pin staleness check (pin-check.yml, scheduled): compare the
# toolchain pins this repo builds with against upstream's
# latest stable release, so a pin rotting behind a security
# fix is a visible red scheduled run instead of a surprise.
# Report-only: it never edits pins (bumping Hutch also means
# new installer hashes in setup-hutch; bumping Bun means
# .bun-version + @types/bun together) and it runs in its own
# workflow, so a stale pin or an API outage cannot fail the
# main CI. Exit 1 when a pin is behind or a lookup fails;
# exit 0 when every pin is current.
#
# Pins (single sources, read from the repo root):
#   Bun       .bun-version
#   Electrobun hutch.config.ts (electrobun.version)
#   Hutch     .github/actions/setup-hutch/action.yml
#             (inputs.version default)
# Upstream latest stable: GitHub releases/latest for Bun and
# Electrobun (prereleases excluded by that endpoint); Hutch
# publishes no GitHub releases, so its production channel
# manifest (the same one install.sh resolves) is the source.
# GH_TOKEN, when set, only raises the GitHub API rate limit.
set -u

latest_tag() {
    # $1 = owner/repo. Prints the tag, or nothing on failure.
    local auth=()
    if [ -n "${GH_TOKEN:-}" ]; then
        auth=(-H "Authorization: Bearer $GH_TOKEN")
    fi
    curl -fsSL --max-time 30 ${auth[@]+"${auth[@]}"} \
        -H "Accept: application/vnd.github+json" \
        "https://api.github.com/repos/$1/releases/latest" 2>/dev/null \
        | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' \
        | head -n 1
}

normalize() {
    # bun-v1.5.0 / v2.0.8 / 0.31.0 -> bare version.
    local version="$1"
    version="${version#bun-}"
    version="${version#v}"
    printf '%s' "$version"
}

stale=0
latest_hutch() {
    curl -fsSL --max-time 30 \
        "https://hutch.blackboard.sh/hutch/channels/production.json" 2>/dev/null \
        | sed -n 's/.*"version":[[:space:]]*"\([^"]*\)".*/\1/p' \
        | head -n 1
}

check_pin() {
    # $1 = name, $2 = pinned version, $3 = latest upstream
    # version (already normalized, empty when the lookup
    # failed), $4 = upstream source for messages.
    local name="$1" pin="$2" latest="$3" source="$4"
    if [ -z "$pin" ]; then
        echo "::error::$name pin not found in the repo (pin source moved? update check-pins.sh)"
        stale=1
        return
    fi
    if [ -z "$latest" ]; then
        echo "::error::$name: could not read latest stable release from $source (pin is $pin)"
        stale=1
        return
    fi
    if [ "$pin" = "$latest" ]; then
        echo "$name: $pin (current)"
    elif [ "$(printf '%s\n%s\n' "$pin" "$latest" | sort -V | tail -n 1)" = "$latest" ]; then
        echo "::warning::$name pin $pin is behind latest stable $latest ($source); bump deliberately, with its paired hashes/types"
        stale=1
    else
        echo "$name: $pin (ahead of latest stable $latest; nothing to do)"
    fi
}

bun_pin="$(tr -d '[:space:]' < .bun-version 2>/dev/null)"
electrobun_pin="$(sed -n 's/.*electrobun:[[:space:]]*{[[:space:]]*version:[[:space:]]*"\([^"]*\)".*/\1/p' hutch.config.ts 2>/dev/null | head -n 1)"
hutch_pin="$(sed -n '/^    version:/,/default:/p' .github/actions/setup-hutch/action.yml 2>/dev/null \
    | sed -n 's/.*default:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"

check_pin "Bun" "$bun_pin" "$(normalize "$(latest_tag oven-sh/bun)")" "oven-sh/bun"
check_pin "Electrobun" "$electrobun_pin" "$(normalize "$(latest_tag blackboardsh/electrobun)")" "blackboardsh/electrobun"
check_pin "Hutch" "$hutch_pin" "$(normalize "$(latest_hutch)")" "hutch.blackboard.sh production channel"

exit "$stale"
