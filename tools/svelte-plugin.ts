// Hand-rolled Svelte 5 plugin for Bun.build. Not bun-plugin-svelte: it forces
// preserveWhitespace:false when minifying, and whitespace text nodes are visual contract here
// (inline-block panels/keyboard). This keeps the knob explicit and bans <style>: CSS stays in
// global sheets copied byte-identical, so cascade order never shifts.
import { compile, compileModule } from "svelte/compiler";
import type { BunPlugin } from "bun";

export interface SveltePluginOptions {
    // Default false (Svelte default): whitespace runs collapse to a
    // single space. Set true only for a component whose template
    // whitespace must reach the DOM verbatim.
    preserveWhitespace?: boolean;
    dev?: boolean;
}

export function sveltePlugin(options: SveltePluginOptions = {}): BunPlugin {
    return {
        name: "svelte",
        setup(build) {
            // .svelte.ts rune modules
            build.onLoad({ filter: /\.svelte\.ts$/ }, async (args) => {
                const source = await Bun.file(args.path).text();
                const { js } = compileModule(source, {
                    filename: args.path,
                    generate: "client",
                    dev: options.dev ?? false,
                });
                return { contents: js.code, loader: "js" };
            });
            build.onLoad({ filter: /\.svelte$/ }, async (args) => {
                const source = await Bun.file(args.path).text();
                const { js, css, warnings } = compile(source, {
                    filename: args.path,
                    generate: "client",
                    // External so a <style> block surfaces as css.code
                    // we can reject instead of injected runtime styles.
                    css: "external",
                    preserveWhitespace: options.preserveWhitespace ?? false,
                    dev: options.dev ?? false,
                });
                for (const w of warnings) console.warn(`[svelte] ${w.code}: ${w.message}`);
                if (css && css.code.trim() !== "") {
                    throw new Error(
                        `${args.path}: <style> blocks are banned (global CSS only, see tools/svelte-plugin.ts)`
                    );
                }
                return { contents: js.code, loader: "js" };
            });
        },
    };
}
