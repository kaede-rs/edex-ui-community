// Hand-rolled Svelte 5 plugin for Bun.build, not bun-plugin-svelte: bans <style> so CSS stays
// in global sheets copied byte-identical and cascade order never shifts. Whitespace handling
// stays at Svelte's default, which the inline-block panels/keyboard were tuned against.
import { compile, compileModule } from "svelte/compiler";
import type { BunPlugin } from "bun";

export interface SveltePluginOptions {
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
