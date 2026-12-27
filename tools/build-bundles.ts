// View + worker bundles write disjoint outputs (build/view,
// build/worker, build/main-assets), so build them concurrently
// instead of the old serial && chain: wall time becomes the
// slower bundle, not the sum. Output is buffered per bundle and
// printed whole under its header as it finishes (same shape as
// tools/lint.ts), so parallel logs never interleave; any bundle
// failing fails the run after both complete.
import path from "node:path";

export interface BundleStep {
    name: string;
    argv: string[];
}

export function bundleSteps(bun: string, dev: boolean): BundleStep[] {
    const root = path.join(import.meta.dirname, "..");
    const devFlag = dev ? ["--dev"] : [];
    return [
        { name: "build:view", argv: [bun, path.join(root, "tools/build-view.ts"), ...devFlag] },
        { name: "build:worker", argv: [bun, path.join(root, "tools/build-worker.ts"), ...devFlag] },
    ];
}

async function collect(stream: ReadableStream<Uint8Array>, chunks: Uint8Array[]): Promise<void> {
    for await (const chunk of stream) chunks.push(chunk);
}

export async function runBundleSteps(
    steps: BundleStep[],
    write: (text: string) => void = (text) => process.stdout.write(text)
): Promise<number> {
    const results = await Promise.all(
        steps.map(async (step) => {
            const chunks: Uint8Array[] = [];
            let exitCode: number;
            try {
                const proc = Bun.spawn(step.argv, { stdout: "pipe", stderr: "pipe" });
                await Promise.all([collect(proc.stdout, chunks), collect(proc.stderr, chunks)]);
                exitCode = await proc.exited;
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

if (import.meta.main) {
    process.exit(await runBundleSteps(bundleSteps(process.execPath, process.argv.includes("--dev"))));
}
