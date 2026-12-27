// Window geometry: forced fullscreen passes no explicit geometry
// (compositor decides); explicit workArea only for windowed/no-WM.

export interface WindowBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

// The display fields this policy reads.
export interface DisplayGeometry {
    bounds: WindowBounds;
    workArea: WindowBounds;
}

export interface GeometrySettings {
    forceFullscreen?: boolean;
}

export type WindowGeometryPlan =
    { fullscreen: true; bounds: { x: number; y: number } | null } | { fullscreen: false; bounds: WindowBounds };

export function planWindowGeometry(settings: GeometrySettings, display: DisplayGeometry): WindowGeometryPlan {
    if (settings.forceFullscreen) {
        // Compositor decides. Only x/y are passed when a non-primary
        // monitor is selected, so the window opens on that output
        // before going fullscreen; width/height stay unset.
        const bounds =
            display.bounds.x !== 0 || display.bounds.y !== 0 ? { x: display.bounds.x, y: display.bounds.y } : null;
        return { fullscreen: true, bounds };
    }
    return { fullscreen: false, bounds: { ...display.workArea } };
}

export function needsGeometryFallback(
    settings: GeometrySettings,
    display: DisplayGeometry,
    winBounds: { width: number; height: number }
): boolean {
    if (!settings.forceFullscreen) return false;
    const { width, height } = display.workArea;
    if (winBounds.width >= width * 0.9 && winBounds.height >= height * 0.9) return false;
    const displayAspect = width / height;
    const winAspect = winBounds.width / winBounds.height;
    // A compositor fullscreen at fractional scale is smaller than the
    // reported workArea but keeps the display aspect — trust it.
    // The no-WM 800x600 default does not match a 16:9 display.
    return Math.abs(winAspect - displayAspect) / displayAspect > 0.03;
}
