// Shared runner for the parallel step lists in tools/lint.ts
// and tools/build-bundles.ts: steps are independent, so run them
// concurrently (wall time = slowest step, not the sum), buffer
// each step's output and print it whole under its header as it
// finishes so parallel logs never interleave, and fail the run
// if any step failed after all steps complete (a serial &&
// chain hid later failures). A step timeout (its own, else the
// caller's default) kills a hung step and fails it named
// instead of eating the whole CI job timeout.
export interface Step {
    name: string;
    argv: string[];
    timeoutMs?: number;
}

async function collect(stream: ReadableStream<Uint8Array>, chunks: Uint8Array[]): Promise<void> {
    for await (const chunk of stream) chunks.push(chunk);
}

export async function runSteps(
    steps: Step[],
    write: (text: string) => void = (text) => process.stdout.write(text),
    defaultTimeoutMs?: number
): Promise<number> {
    const results = await Promise.all(
        steps.map(async (step) => {
            const chunks: Uint8Array[] = [];
            let exitCode: number;
            const timeoutMs = step.timeoutMs ?? defaultTimeoutMs;
            let timedOut = false;
            try {
                const proc = Bun.spawn(step.argv, { stdout: "pipe", stderr: "pipe" });
                const timer =
                    timeoutMs === undefined
                        ? undefined
                        : setTimeout(() => {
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
