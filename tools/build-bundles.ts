// View + worker bundles write disjoint outputs (build/view,
// build/worker, build/main-assets), so tools/stepRunner.ts
// builds them concurrently; see there for the output contract.
// No step timeout: a bundle build is bounded by the CI job
// timeout, unlike lint's per-step cap.
import path from "node:path";
import { runSteps, type Step } from "./stepRunner.ts";

type BundleStep = Step;

export function bundleSteps(bun: string, dev: boolean): BundleStep[] {
    const root = path.join(import.meta.dirname, "..");
    const devFlag = dev ? ["--dev"] : [];
    return [
        { name: "build:view", argv: [bun, path.join(root, "tools/build-view.ts"), ...devFlag] },
        { name: "build:worker", argv: [bun, path.join(root, "tools/build-worker.ts"), ...devFlag] },
    ];
}

export function runBundleSteps(
    steps: BundleStep[],
    write: (text: string) => void = (text) => process.stdout.write(text)
): Promise<number> {
    return runSteps(steps, write);
}

if (import.meta.main) {
    process.exit(await runBundleSteps(bundleSteps(process.execPath, process.argv.includes("--dev"))));
}
