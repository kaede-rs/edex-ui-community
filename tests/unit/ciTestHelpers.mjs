// Shared setup for the CI/docs fixture tests (ciHelpers,
// lintDocsAndCiScripts, buildBundlesAndCiTools, svelteSinks):
// one repo-root spelling and one win32-skip shape, so a
// platform quirk is fixed here instead of per file. The skip
// reason stays per-file: it names what that file's fixtures
// need that win32 cannot give them.
import path from "node:path";

export const root = path.join(import.meta.dirname, "..", "..");

export function posixOnlyOptions(reason) {
    return { skip: process.platform === "win32" ? reason : false };
}
