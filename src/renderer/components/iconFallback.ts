import type { Icon } from "./componentTypes.js";

// Final icon fallback, built in so it cannot itself go missing:
// icons arrive from main (file-icons.json registry) and a name
// the registry lacks — or a malformed entry — used to crash the
// row/button render on `icon.width`. Every icon reference goes
// through resolveIcon/iconOrFallback and lands here instead.
export const FALLBACK_ICON: Icon = {
    width: 24,
    height: 24,
    svg: '<path d="M12 2l8 10-8 10L4 12z"/>',
};

function isUsableIcon(icon: Icon | undefined | null): icon is Icon {
    return (
        !!icon &&
        Number.isFinite(icon.width) &&
        icon.width > 0 &&
        Number.isFinite(icon.height) &&
        icon.height > 0 &&
        typeof icon.svg === "string" &&
        icon.svg.length > 0
    );
}

export function iconOrFallback(icon: Icon | undefined | null): Icon {
    return isUsableIcon(icon) ? icon : FALLBACK_ICON;
}

export function resolveIcon(icons: Record<string, Icon> | null | undefined, name: string): Icon {
    return iconOrFallback(icons?.[name]);
}
