// The four lint steps are independent (all read-only except
// svelte-check's own incremental cache), so run them concurrently
// instead of serially: wall time becomes the slowest step
// (svelte-check), not the sum. Each step's output is buffered and
// printed whole under its header as it finishes, so parallel
// output never interleaves; any step failing fails the run after
// all steps complete (a serial && chain hid later failures).
export interface LintStep {
    name: string;
    argv: string[];
    // Per-step cap: a hung step (svelte-check on a wedged
    // incremental cache) must fail named, not eat the whole CI
    // job timeout with the other steps' results lost.
    timeoutMs?: number;
}

export const LINT_STEP_TIMEOUT_MS = 10 * 60 * 1000;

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

async function collect(stream: ReadableStream<Uint8Array>, chunks: Uint8Array[]): Promise<void> {
    for await (const chunk of stream) chunks.push(chunk);
}

export async function runLintSteps(
    steps: LintStep[],
    write: (text: string) => void = (text) => process.stdout.write(text)
): Promise<number> {
    const results = await Promise.all(
        steps.map(async (step) => {
            const chunks: Uint8Array[] = [];
            let exitCode: number;
            const timeoutMs = step.timeoutMs ?? LINT_STEP_TIMEOUT_MS;
            let timedOut = false;
            try {
                const proc = Bun.spawn(step.argv, { stdout: "pipe", stderr: "pipe" });
                const timer = setTimeout(() => {
                    timedOut = true;
                    proc.kill();
                }, timeoutMs);
                try {
                    await Promise.all([collect(proc.stdout, chunks), collect(proc.stderr, chunks)]);
                    exitCode = await proc.exited;
                } finally {
                    clearTimeout(timer);
                }
                if (timedOut) {
                    chunks.push(new TextEncoder().encode(`timed out after ${timeoutMs}ms; killed\n`));
                    exitCode = 1;
                }
            } catch (err) {
                chunks.push(new TextEncoder().encode(`${String(err)}\n`));
                exitCode = 1;
            }
            const output = Buffer.concat(chunks).toString("utf8");
            write(`==> ${step.name}\n${output}${output.endsWith("\n") || output === "" ? "" : "\n"}`);
            if (exitCode !== 0) write(`==> ${step.name} failed (exit ${exitCode})\n`);
            return exitCode;
        })
    );
    return results.some((code) => code !== 0) ? 1 : 0;
}

if (import.meta.main) process.exit(await runLintSteps(lintSteps(process.execPath)));
