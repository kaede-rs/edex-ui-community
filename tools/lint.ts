// The four lint steps are independent (all read-only except
// svelte-check's own incremental cache), so tools/stepRunner.ts
// runs them concurrently; see there for the output contract.
import { runSteps, type Step } from "./stepRunner.ts";

type LintStep = Step;

// Per-step cap: a hung step (svelte-check on a wedged
// incremental cache) must fail named, not eat the whole CI
// job timeout with the other steps' results lost.
const LINT_STEP_TIMEOUT_MS = 10 * 60 * 1000;

export function lintSteps(bun: string): LintStep[] {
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
    steps: LintStep[],
    write: (text: string) => void = (text) => process.stdout.write(text)
): Promise<number> {
    return runSteps(steps, write, LINT_STEP_TIMEOUT_MS);
}

if (import.meta.main) process.exit(await runLintSteps(lintSteps(process.execPath)));
