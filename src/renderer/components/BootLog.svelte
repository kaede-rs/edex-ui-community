<script module lang="ts">
    // Imperative timed sequence over #boot_screen/body classes;
    // it does not fit reactive state, so the logic stays module
    // functions and the component only renders the section.
    // Boot entry points are resolved off window (boot.ts/siProxy
    // publish them) to avoid an import cycle into boot.
    const w = (): Window => window;
    let i = 0;
    let bootLogLines: string[] | null = null;

    export async function displayLine(): Promise<boolean | undefined> {
        const bootScreen = document.getElementById("boot_screen") as HTMLElement;
        // Reduced motion goes straight to the title screen:
        // the log lines are pure animation, and _delay already
        // collapses the title choreography under it.
        if (
            typeof window.matchMedia === "function" &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
            return displayTitleScreen();
        }
        if (w().edexState && w().edexState.skipAnimation) {
            if (bootLogLines === null) bootLogLines = await w().edex.assets.getBootLog();
            i = (bootLogLines as string[]).length;
            return displayTitleScreen();
        }
        if (bootLogLines === null) bootLogLines = await w().edex.assets.getBootLog();
        const log = bootLogLines as string[];

        if (typeof log[i] === "undefined") {
            setTimeout(() => displayTitleScreen().catch(w().reportBootFailure), 300);
            return;
        }

        if (log[i] === "Boot Complete") {
            w().audioManager.granted.play();
        } else {
            w().audioManager.stdout.play();
        }
        bootScreen.append(document.createTextNode(log[i] as string), document.createElement("br"));
        i++;

        switch (true) {
            case i === 2:
                bootScreen.append(
                    document.createTextNode(
                        `eDEX-UI Kernel version ${w().edexAppInfo.version} boot at ${Date().toString()}; root:xnu-1699.22.73~1/RELEASE_X86_64`
                    )
                );
            // falls through
            case i === 4:
                setTimeout(() => displayLine().catch(w().reportBootFailure), 500);
                break;
            case i > 4 && i < 25:
                setTimeout(() => displayLine().catch(w().reportBootFailure), 30);
                break;
            case i === 25:
                setTimeout(() => displayLine().catch(w().reportBootFailure), 400);
                break;
            case i === 42:
                setTimeout(() => displayLine().catch(w().reportBootFailure), 300);
                break;
            case i > 42 && i < 82:
                setTimeout(() => displayLine().catch(w().reportBootFailure), 25);
                break;
            case i === 83:
                if (w().edexAppInfo.isArch)
                    bootScreen.append(document.createTextNode("btw i use arch"), document.createElement("br"));
                setTimeout(() => displayLine().catch(w().reportBootFailure), 25);
                break;
            case i >= log.length - 2 && i < log.length:
                setTimeout(() => displayLine().catch(w().reportBootFailure), 300);
                break;
            default:
                setTimeout(
                    () => displayLine().catch(w().reportBootFailure),
                    Math.pow(1 - i / 1000, 3) * 25
                );
        }
    }

    async function displayTitleScreen(): Promise<boolean | undefined> {
        let bootScreen = document.getElementById("boot_screen") as HTMLElement | null;
        if (bootScreen === null) {
            bootScreen = document.createElement("section");
            bootScreen.setAttribute("id", "boot_screen");
            bootScreen.setAttribute("aria-hidden", "true");
            bootScreen.setAttribute("style", "z-index: 9999999");
            document.body.appendChild(bootScreen);
        }
        bootScreen.innerHTML = "";
        w().audioManager.theme.play();

        await w()._delay(400);
        document.body.setAttribute("class", "");
        bootScreen.setAttribute("class", "center");
        bootScreen.innerHTML = "<h1>eDEX-UI</h1>";
        const title = document.querySelector("section > h1") as HTMLElement;

        await w()._delay(200);
        document.body.setAttribute("class", "solidBackground");

        await w()._delay(100);
        title.setAttribute(
            "style",
            `background-color: rgb(${w().theme.r}, ${w().theme.g}, ${w().theme.b});border-bottom: 5px solid rgb(${w().theme.r}, ${w().theme.g}, ${w().theme.b});`
        );

        await w()._delay(300);
        title.setAttribute("style", `border: 5px solid rgb(${w().theme.r}, ${w().theme.g}, ${w().theme.b});`);

        await w()._delay(100);
        title.setAttribute("style", "");
        title.setAttribute("class", "glitch");

        await w()._delay(500);
        document.body.setAttribute("class", "");
        title.setAttribute("class", "");
        title.setAttribute("style", `border: 5px solid rgb(${w().theme.r}, ${w().theme.g}, ${w().theme.b});`);

        await w()._delay(1000);
        if (w().mods) {
            bootScreen.remove();
            return true;
        }
        w().initGraphicalErrorHandling();
        w().initSystemInformationProxy();
        w().waitForFonts()
            .then(() => {
                bootScreen.remove();
                return w().initUI();
            })
            .catch(w().reportBootFailure);
    }

    export async function getDisplayName(): Promise<string | null> {
        let user = w().settings.username || null;
        if (user) return user;
        try {
            user = await w().edex.assets.getDisplayName();
        } catch {
            /* Best-effort: keep going without a username. */
        }
        return user;
    }
</script>

<section id="boot_screen" aria-hidden="true"></section>
