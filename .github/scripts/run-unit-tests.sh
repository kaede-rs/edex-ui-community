#!/usr/bin/env bash
# Unit-test step with the two silent-erosion gates a bare
# `bun test` lacks: a skip budget (win32 symlink/POSIX skips
# are expected, but their count must not grow unnoticed) and,
# with --coverage, a coverage floor. Thresholds sit a few
# points under the measured values (linux-x64, Bun 1.5.0:
# 80.31% funcs / 81.89% lines, 2 skips) so ordinary churn
# passes and a real drop fails; raise them as coverage rises,
# never lower them to make a red leg green without saying so.
# The total floor alone lets a security-boundary file rot
# while unrelated coverage compensates, so the files below
# also carry per-file line floors (same few-points-under
# rule against the 2026-12-29 measurement).
# Coverage is gated only where --coverage is passed (the
# linux-x64 test-unit job): platform branches make the other
# legs' percentages legitimately different.
# Env: EDEX_SKIP_BUDGET, EDEX_COVERAGE_MIN_FUNCS,
#      EDEX_COVERAGE_MIN_LINES override the defaults;
#      RUNNER_OS picks the skip-budget default (win32 skips
#      the POSIX-only fixtures, so its budget is far higher;
#      the ceilings are erosion alarms, not exact counts).
# Usage: run-unit-tests.sh [--coverage]
set -u

coverage=0
if [ "${1:-}" = "--coverage" ]; then
    coverage=1
elif [ $# -ne 0 ]; then
    echo "usage: run-unit-tests.sh [--coverage]" >&2
    exit 2
fi

case "${RUNNER_OS:-}" in
    Windows) skip_budget="${EDEX_SKIP_BUDGET:-90}" ;;
    macOS) skip_budget="${EDEX_SKIP_BUDGET:-25}" ;;
    *) skip_budget="${EDEX_SKIP_BUDGET:-20}" ;;
esac
min_funcs="${EDEX_COVERAGE_MIN_FUNCS:-78}"
min_lines="${EDEX_COVERAGE_MIN_LINES:-80}"

log="$(mktemp)"
trap 'rm -f "$log"' EXIT
if [ "$coverage" = "1" ]; then
    bun test tests/unit --coverage 2>&1 | tee "$log"
else
    bun test tests/unit 2>&1 | tee "$log"
fi
test_status="${PIPESTATUS[0]}"

summary() {
    echo "$1"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
        echo "- $1" >> "$GITHUB_STEP_SUMMARY"
    fi
}

if [ "$test_status" -ne 0 ]; then
    summary "unit tests: FAILED (exit $test_status)"
    exit "$test_status"
fi

# Bun's summary block ends with "<n> pass / <n> skip / <n> fail";
# a missing skip line means the output shape changed, which
# must fail closed rather than read as zero skips.
skips="$(grep -E '^[[:space:]]*[0-9]+ skip$' "$log" | tail -n 1 | grep -oE '[0-9]+' || true)"
if [ -z "$skips" ]; then
    echo "::error::no '<n> skip' line in bun test output; skip budget cannot be checked (fail-closed)"
    exit 1
fi
summary "unit test skips: $skips (budget $skip_budget, RUNNER_OS=${RUNNER_OS:-unset})"
status=0
if [ "$skips" -gt "$skip_budget" ]; then
    echo "::error::unit test skips $skips exceed budget $skip_budget; new skips need a reason and a budget bump in the same change"
    status=1
fi

if [ "$coverage" = "1" ]; then
    # "All files | <funcs> | <lines> |" is Bun's total row.
    totals="$(grep -E '^All files[[:space:]]*\|' "$log" | tail -n 1 || true)"
    funcs="$(printf '%s' "$totals" | awk -F'|' '{gsub(/[[:space:]]/, "", $2); print $2}')"
    lines="$(printf '%s' "$totals" | awk -F'|' '{gsub(/[[:space:]]/, "", $3); print $3}')"
    if [ -z "$funcs" ] || [ -z "$lines" ]; then
        echo "::error::no 'All files' coverage row in bun test output; coverage gate cannot be checked (fail-closed)"
        exit 1
    fi
    summary "coverage: funcs $funcs% (gate $min_funcs%), lines $lines% (gate $min_lines%)"
    if ! awk -v f="$funcs" -v mf="$min_funcs" -v l="$lines" -v ml="$min_lines" \
        'BEGIN { exit !(f >= mf && l >= ml) }'; then
        echo "::error::coverage below gate: funcs $funcs% (min $min_funcs%), lines $lines% (min $min_lines%)"
        status=1
    fi
    # Per-file line floors for the security-boundary lib files:
    # a missing row fails
    # closed, so renaming a listed file must update this list
    # in the same change instead of silently dropping its gate.
    while read -r file floor; do
        file_lines="$(awk -F'|' -v file="$file" '
            { name = $1; gsub(/^[[:space:]]+|[[:space:]]+$/, "", name) }
            name == file { value = $3; gsub(/[[:space:]]/, "", value) }
            END { print value }' "$log")"
        if [ -z "$file_lines" ]; then
            echo "::error::no coverage row for $file; per-file floor cannot be checked (fail-closed)"
            status=1
        elif ! awk -v l="$file_lines" -v ml="$floor" 'BEGIN { exit !(l >= ml) }'; then
            echo "::error::coverage below per-file floor: $file lines $file_lines% (min $floor%)"
            status=1
        else
            summary "coverage: $file lines $file_lines% (gate $floor%)"
        fi
    done <<'EOF'
src/lib/fsCapabilities.ts 92
src/lib/fsSensitivePaths.ts 95
src/lib/confirmPolicy.ts 94
src/lib/ipcGuard.ts 84
src/lib/openPathPolicy.ts 93
src/lib/settingsNormalize.ts 94
src/lib/terminalAuth.ts 95
src/lib/clipboardGate.ts 95
EOF
fi

exit "$status"
