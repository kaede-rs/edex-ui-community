<script lang="ts">
    import { onDestroy, onMount } from "svelte";

    type Icon = { width: number; height: number; svg: string };
    type PdfPage = {
        getViewport: (options: { scale: number }) => { width: number; height: number };
        render: (options: {
            canvasContext: CanvasRenderingContext2D | null;
            viewport: { width: number; height: number };
        }) => { promise: Promise<void> };
    };
    type PdfDocument = { numPages: number; getPage: (num: number) => Promise<PdfPage> };
    type PdfLoadingTask = { promise: Promise<PdfDocument>; destroyed: boolean; destroy: () => Promise<void> };
    type PdfjsLib = {
        GlobalWorkerOptions: { workerSrc: string };
        getDocument: (options: Record<string, unknown>) => PdfLoadingTask;
    };

    let {
        path,
        icons,
        iconcolor: iconColor,
    }: { path: string; icons: Record<string, Icon>; iconcolor: string } = $props();

    const w = window;

    let canvas: HTMLCanvasElement;
    let pageNumEl: HTMLElement;
    let pageCountEl: HTMLElement;

    const scale = 1;
    let pdfDoc: PdfDocument | null = null;
    let loadingTask: PdfLoadingTask | null = null;
    let pageNum = $state(1);
    let numPages = $state(0);
    let loadError = $state("");
    let pageRendering = false;
    let renderedPage = 1;
    let pageNumPending: number | null = null;
    let zoom = $state(100);
    let destroyed = false;

    async function load(): Promise<void> {
        // Runtime-relative to the view bundle root (main.js),
        // where build-view copies pdfjs-dist; marked external in
        // Bun.build so it stays a lazy dynamic import.
        const pdfjsSpecifier = "./node_modules/pdfjs-dist/legacy/build/pdf.min.mjs";
        const pdfjsLib = (await import(pdfjsSpecifier)) as unknown as PdfjsLib;
        if (destroyed) return;
        const base = document.baseURI;
        const assetUrl = (relPath: string): string => new URL("./node_modules/pdfjs-dist/" + relPath, base).href;
        pdfjsLib.GlobalWorkerOptions.workerSrc = assetUrl("legacy/build/pdf.worker.min.mjs");
        const data = await w.edex.fs.readFileBytes(path);
        if (destroyed) return;
        // Hardened for untrusted PDFs: pdfjs-dist 6.5 has no
        // eval path, and
        // scripting lives in the annotation layer, which this
        // reader never instantiates. XFA stays off explicitly and
        // image size is capped at the canvas pixel cap below
        // (16.7Mpx, ~64MiB decoded) so a crafted page cannot
        // allocate unbounded pixels (default maxImageSize is -1).
        loadingTask = pdfjsLib.getDocument({
            data,
            standardFontDataUrl: assetUrl("standard_fonts/"),
            cMapUrl: assetUrl("cmaps/"),
            cMapPacked: true,
            wasmUrl: assetUrl("wasm/"),
            iccUrl: assetUrl("iccs/"),
            enableXfa: false,
            maxImageSize: 16_777_216,
        });
        pdfDoc = await loadingTask.promise;
        if (destroyed) return;
        numPages = pdfDoc.numPages;
        pageCountEl.textContent = String(pdfDoc.numPages);
        void renderPage(pageNum);
    }

    export async function destroy(): Promise<void> {
        destroyed = true;
        if (loadingTask && !loadingTask.destroyed) {
            try {
                await loadingTask.destroy();
            } catch {
                // Aborted load / already-destroyed worker.
            }
        }
    }

    async function renderPage(num: number): Promise<void> {
        if (destroyed || !pdfDoc) return;
        pageRendering = true;
        let rendered = false;
        try {
            const page = await pdfDoc.getPage(num);
            if (destroyed) return;
            const fullViewport = page.getViewport({ scale });
            if (
                !Number.isFinite(fullViewport.width) ||
                !Number.isFinite(fullViewport.height) ||
                fullViewport.width <= 0 ||
                fullViewport.height <= 0
            ) {
                throw new Error("invalid PDF page size");
            }
            // A crafted page box must not allocate an unbounded
            // canvas: cap the backing store (8192px per side,
            // 16M pixels) and keep the on-screen size via CSS, so
            // layout is unchanged and only huge pages render softer.
            const MAX_CANVAS_DIMENSION = 8192;
            const MAX_CANVAS_PIXELS = 16_777_216;
            const shrink = Math.min(
                1,
                MAX_CANVAS_DIMENSION / Math.max(fullViewport.width, fullViewport.height),
                Math.sqrt(MAX_CANVAS_PIXELS / (fullViewport.width * fullViewport.height))
            );
            const viewport = shrink < 1 ? page.getViewport({ scale: scale * shrink }) : fullViewport;
            canvas.height = Math.max(1, Math.floor(viewport.height));
            canvas.width = Math.max(1, Math.floor(viewport.width));
            canvas.style.width = shrink < 1 ? `${fullViewport.width}px` : "";
            canvas.style.height = shrink < 1 ? `${fullViewport.height}px` : "";
            await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
            rendered = true;
            renderedPage = num;
        } catch (err) {
            // Same alert path as a load failure: a silent warn
            // left the old page up with an advanced label.
            if (!destroyed) {
                console.warn("DocReader: render failed", err);
                loadError = "Failed to render PDF page.";
                pageNum = renderedPage;
            }
        } finally {
            pageRendering = false;
        }
        if (destroyed) return;
        // Label advances only for a page that actually rendered.
        if (rendered && pageNumEl) pageNumEl.textContent = String(num);
        if (pageNumPending !== null) {
            const pending = pageNumPending;
            pageNumPending = null;
            renderPage(pending);
        }
    }

    function queueRenderPage(num: number): void {
        if (destroyed) return;
        if (pageRendering) pageNumPending = num;
        else void renderPage(num);
    }

    function onPrevPage(): void {
        if (pageNum <= 1) return;
        pageNum--;
        queueRenderPage(pageNum);
    }

    function onNextPage(): void {
        if (!pdfDoc || pageNum >= pdfDoc.numPages) return;
        pageNum++;
        queueRenderPage(pageNum);
    }

    function zoomIn(): void {
        if (zoom >= 200) return;
        zoom = zoom + 10;
        canvas.style.transform = `scale(${zoom / 100})`;
        canvas.style.transformOrigin = "top left";
    }

    function zoomOut(): void {
        if (zoom <= 50) return;
        zoom = zoom - 10;
        canvas.style.transform = `scale(${zoom / 100})`;
        canvas.style.transformOrigin = "top left";
    }

    onMount(() => {
        load().catch((err) => {
            console.warn("DocReader: failed to load PDF", err);
            loadError = "Failed to load PDF.";
        });
    });

    onDestroy(() => {
        void destroy();
    });
</script>

<!-- svelte-ignore a11y_no_interactive_element_to_noninteractive_role -->
<div><div class="pdf_options"><button class="zoom_in" aria-label="Zoom in" disabled={!!loadError || numPages === 0 || zoom >= 200} onclick={zoomIn}><svg viewBox="0 0 {icons['zoom-in']!.width} {icons['zoom-in']!.height}" fill={iconColor} aria-hidden="true" focusable="false">{@html icons['zoom-in']!.svg}</svg></button><button class="zoom_out" aria-label="Zoom out" disabled={!!loadError || numPages === 0 || zoom <= 50} onclick={zoomOut}><svg viewBox="0 0 {icons['zoom-out']!.width} {icons['zoom-out']!.height}" fill={iconColor} aria-hidden="true" focusable="false">{@html icons['zoom-out']!.svg}</svg></button><button class="previous_page" aria-label="Previous page" disabled={!!loadError || numPages === 0 || pageNum <= 1} onclick={onPrevPage}><svg viewBox="0 0 {icons['backwards']!.width} {icons['backwards']!.height}" fill={iconColor} aria-hidden="true" focusable="false">{@html icons['backwards']!.svg}</svg></button><span>Page: <span class="page_num" bind:this={pageNumEl}>--</span></span><span>/</span> <span class="page_count" bind:this={pageCountEl}>--</span><button class="next_page" aria-label="Next page" disabled={!!loadError || numPages === 0 || pageNum >= numPages} onclick={onNextPage}><svg viewBox="0 0 {icons['forwards']!.width} {icons['forwards']!.height}" fill={iconColor} aria-hidden="true" focusable="false">{@html icons['forwards']!.svg}</svg></button>{#if loadError}<span role="alert">{loadError}</span>{/if}</div><div class="pdf_container fsDisp_mediaDisp"><canvas class="pdf_canvas" role="img" aria-label="PDF page {pageNum}{numPages ? ` of ${numPages}` : ''}" bind:this={canvas}></canvas></div></div>
