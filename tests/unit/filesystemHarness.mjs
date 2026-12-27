// Shared FilesystemState mount fixture: the skeleton markup and
// attach() wiring the modal and render-slicing suites both need,
// one copy so a markup/attach change lands in one place.
export function attachFilesystem(bundle) {
    // eslint-disable-next-line no-restricted-syntax -- static test fixture markup
    document.body.innerHTML =
        `<section id="filesystem"><h3 class="title"><p>FILESYSTEM</p><p id="fs_disp_title_dir"></p></h3>` +
        `<div id="fs_disp_container"></div><div id="fs_space_bar"><h3 id="sb_text"></h3>` +
        `<progress id="sb_bar"></progress></div></section>`;
    const state = new bundle.FilesystemState();
    state.attach(
        {
            container: document.getElementById("filesystem"),
            filesContainer: document.getElementById("fs_disp_container"),
            spaceBarEl: document.getElementById("fs_space_bar"),
            spaceBarText: document.getElementById("sb_text"),
            spaceBarProgress: document.getElementById("sb_bar"),
        },
        true
    );
    state.dirpath = "/home";
    return state;
}
