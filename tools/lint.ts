// The four lint steps are independent (all read-only except
// svelte-check's own incremental cache), so tools/stepRunner.ts
// runs them concurrently; see there for the output contract.
import { runSteps, type Step } from "./stepRunner.ts";

// Bun < 1.5 has no `bun lint` subcommand and reads `lint` as a
// package.json script name, so the first step below would spawn
// `bun run lint` again — unbounded self-recursion (observed load
// > 100) instead of an error. Fail before spawning anything;
// engines.bun in package.json is the same floor, but nothing
// enforces it on a bare `bun run lint`. Exported for the
// regression test.
export function assertLintBunVersion(version: string = Bun.version): void {
    const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
    if (major < 1 || (major === 1 && minor < 5)) {
        throw new Error(
            `lint requires Bun >= 1.5.0 (running ${version}): older Bun has no \`bun lint\` ` +
                "subcommand and would re-run this script recursively. Install the pinned " +
                "Bun (.bun-version) and retry."
        );
    }
}

// Per-step cap: a hung step (svelte-check on a wedged
// incremental cache) must fail named, not eat the whole CI
// job timeout with the other steps' results lost.
const LINT_STEP_TIMEOUT_MS = 10 * 60 * 1000;

export function lintSteps(bun: string): Step[] {
    return [
        { name: "bun lint --no-script .", argv: [bun, "lint", "--no-script", "."] },
        { name: "bun check", argv: [bun, "check"] },
        {
            name: "svelte-check --incremental",
            // On the Bun runtime explicitly: the bare bin's node
            // shebang would silently depend on a Node install.
            argv: [bun, "node_modules/svelte-check/bin/svelte-check", "--incremental"],
        },
        { name: "bun fmt --check", argv: [bun, "fmt", "--check"] },
    ];
}

export function runLintSteps(
    steps: Step[],
    write: (text: string) => void = (text) => process.stdout.write(text)
): Promise<number> {
    return runSteps(steps, write, LINT_STEP_TIMEOUT_MS);
}

if (import.meta.main) {
    try {
        assertLintBunVersion();
    } catch (err) {
        console.error(err instanceof Error ? err.message : err);
        process.exit(1);
    }
    process.exit(await runLintSteps(lintSteps(process.execPath)));
}
