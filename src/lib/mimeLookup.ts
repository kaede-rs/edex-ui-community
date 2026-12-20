// mime-types lookup/charset parity on Bun.file().type (pinned against mime-types
// 3.0.2 + mime-db in tests): LOOKUP_DIFFS absorbs every Bun/mime-db disagreement and
// Bun-only extension, Bun's ";charset=utf-8" is stripped, and unknown is false, not
// octet-stream, unless mime-db says so.
// Complexity accepted to keep mime-types/mime-db as devDependencies (parity oracle
// only) instead of shipping the full mime-db at runtime. Maintenance debt: when Bun's
// built-in table changes, the parity test fails and this diff table is hand-fixed;
// retreat to the mime-types dependency if that churn outgrows the saving.
import * as path from "node:path";

const LOOKUP_DIFFS: Record<string, string | false> = {
    "210": "model/step",
    aac: "audio/aac",
    ac: "application/pkix-attr-cert",
    adts: "audio/aac",
    aml: "application/automationml-aml+xml",
    amlx: "application/automationml-amlx+zip",
    appinstaller: "application/appinstaller",
    appx: "application/appx",
    appxbundle: "application/appxbundle",
    asc: "application/pgp-keys",
    bary: "model/vnd.bary",
    bdo: "application/vnd.nato.bindingdataobject+xml",
    bdoc: "application/bdoc",
    bin: "application/octet-stream",
    blend: "application/x-blender",
    bmp: "image/bmp",
    bpk: "application/octet-stream",
    brush: "application/vnd.procreate.brush",
    brushset: "application/vnd.procrate.brushset",
    btf: "image/prs.btif",
    buffer: "application/octet-stream",
    cjs: "application/node",
    cld: "model/vnd.cld",
    cts: false,
    cwl: "application/cwl",
    dcm: "application/dicom",
    dcmp: "application/vnd.dcmp+xml",
    deploy: "application/octet-stream",
    dib: "image/bmp",
    "disposition-notification": "message/disposition-notification",
    dist: "application/octet-stream",
    distz: "application/octet-stream",
    dms: "application/octet-stream",
    dng: "image/x-adobe-dng",
    dpx: "image/dpx",
    drm: "application/vnd.procreate.dream",
    dump: "application/octet-stream",
    elc: "application/octet-stream",
    es: false,
    exe: "application/x-msdos-program",
    fbx: "application/vnd.autodesk.fbx",
    fdf: "application/fdf",
    gdraw: "application/vnd.google-apps.drawing",
    gform: "application/vnd.google-apps.form",
    ggs: "application/vnd.geogebra.slides",
    gjam: "application/vnd.google-apps.jam",
    gmap: "application/vnd.google-apps.map",
    gscript: "application/vnd.google-apps.script",
    gsite: "application/vnd.google-apps.site",
    hsj2: false,
    ico: "image/vnd.microsoft.icon",
    img: "application/octet-stream",
    ipynb: "application/x-ipynb+json",
    jaii: "image/jaii",
    jais: "image/jais",
    jfif: "image/pjpeg",
    jpgm: "image/jpm",
    jpm: "image/jpm",
    jsx: "text/jsx",
    jt: "model/jt",
    jxl: "image/jxl",
    key: "application/vnd.apple.keynote",
    lottie: "application/zip+dotlottie",
    lrf: "application/octet-stream",
    m2t: "video/mp2t",
    m2ts: "video/mp2t",
    m4a: "audio/mp4",
    m4b: "audio/mp4",
    mar: "application/octet-stream",
    mht: "message/rfc822",
    mhtml: "message/rfc822",
    mpp: "application/dash-patch+xml",
    msix: "application/msix",
    msixbundle: "application/msixbundle",
    msm: "application/octet-stream",
    msp: "application/octet-stream",
    mts: "video/mp2t",
    mtsx: false,
    "n-gage": "application/vnd.nokia.n-gage.symbian.install",
    numbers: "application/vnd.apple.numbers",
    one: "application/onenote",
    onea: "application/onenote",
    org: "application/vnd.lotus-organizer",
    p21: "model/step",
    pages: "application/vnd.apple.pages",
    pcx: "image/vnd.zbrush.pcx",
    pdb: "application/vnd.palm",
    pkg: "application/octet-stream",
    pyo: "model/vnd.pytha.pyox",
    pyox: "model/vnd.pytha.pyox",
    ra: "audio/x-pn-realaudio",
    rar: "application/vnd.rar",
    rtf: "application/rtf",
    "sfd-hdstx": "application/vnd.hydrostatix.sof-data",
    sfnt: false,
    so: "application/octet-stream",
    sql: "application/sql",
    step: "model/step",
    stp: "model/step",
    stpnc: "model/step",
    ts: "video/mp2t",
    tsx: false,
    uo: "application/vnd.uoml+xml",
    usda: "model/vnd.usda",
    "vbox-extpack": "application/x-virtualbox-vbox-extpack",
    vdx: "application/vnd.ms-visio.viewer",
    vsdx: "application/vnd.visio",
    vtx: "application/vnd.visio",
    wav: "audio/wav",
    wgsl: "text/wgsl",
    wmz: "application/x-ms-wmz",
    x3dv: "model/x3d-vrml",
    xdcf: "application/vnd.gov.sk.xmldatacontainer+xml",
    xfdf: "application/xfdf",
    xhtm: "application/vnd.pwg-xhtml-print+xml",
    xsf: "application/prs.xsf+xml",
    xsl: "application/xml",
};

// Non-text types with a mime-db charset; text/* defaults to
// UTF-8 (all text charsets in mime-db are UTF-8).
const CHARSETS: Record<string, string> = {
    "application/3gpdash-qoe-report+xml": "UTF-8",
    "application/beep+xml": "UTF-8",
    "application/cda+xml": "UTF-8",
    "application/elm+json": "UTF-8",
    "application/emergencycalldata.cap+xml": "UTF-8",
    "application/fhir+json": "UTF-8",
    "application/fhir+xml": "UTF-8",
    "application/hl7v2+xml": "UTF-8",
    "application/im-iscomposing+xml": "UTF-8",
    "application/javascript": "UTF-8",
    "application/json": "UTF-8",
    "application/manifest+json": "UTF-8",
    "application/msc-ivr+xml": "UTF-8",
    "application/msc-mixer+xml": "UTF-8",
    "application/news-checkgroups": "US-ASCII",
    "application/news-groupinfo": "US-ASCII",
    "application/pidf-diff+xml": "UTF-8",
    "application/pidf+xml": "UTF-8",
    "application/poc-settings+xml": "UTF-8",
    "application/prs.cyn": "7-BIT",
    "application/vnd.fdsn.stationxml+xml": "XML-BASED",
    "application/vnd.omads-email+xml": "UTF-8",
    "application/vnd.omads-file+xml": "UTF-8",
    "application/vnd.omads-folder+xml": "UTF-8",
    "application/vnd.syncml.dm+wbxml": "UTF-8",
    "application/vnd.syncml.dm+xml": "UTF-8",
    "application/vnd.syncml.dmddf+xml": "UTF-8",
    "application/vnd.syncml.dmtnds+xml": "UTF-8",
    "application/vnd.syncml+xml": "UTF-8",
    "application/vnd.wap.wbxml": "UTF-8",
};

// Bounded extension memo (listing/media repeat the same handful): keys come from
// filenames, so past the cap the map clears instead of growing with junk suffixes.
const LOOKUP_CACHE_LIMIT = 1024;
const lookupCache = new Map<string, string | false>();

export function mimeLookup(pathOrExtension: string): string | false {
    if (!pathOrExtension || typeof pathOrExtension !== "string") return false;
    // Same extraction as mime-types: "ext", ".ext" and full paths
    // all reduce to the final extension, lowercased.
    const extension = path.extname(`x.${pathOrExtension}`).toLowerCase().slice(1);
    if (!extension) return false;
    const cached = lookupCache.get(extension);
    if (cached !== undefined) return cached;
    let result: string | false;
    if (Object.hasOwn(LOOKUP_DIFFS, extension)) {
        result = LOOKUP_DIFFS[extension] as string | false;
    } else if (typeof Bun === "undefined") {
        result = false;
    } else {
        const type = Bun.file(`x.${extension}`).type.replace(/;charset=utf-8$/, "");
        result = type === "application/octet-stream" ? false : type;
    }
    if (lookupCache.size >= LOOKUP_CACHE_LIMIT) lookupCache.clear();
    lookupCache.set(extension, result);
    return result;
}

export function mimeCharset(contentType: string): string | false {
    if (!contentType || typeof contentType !== "string") return false;
    const match = /^\s*([^;\s]*)(?:;|\s|$)/.exec(contentType);
    if (!match) return false;
    const type = (match[1] as string).toLowerCase();
    if (Object.hasOwn(CHARSETS, type)) return CHARSETS[type] as string;
    if (/^text\//i.test(type)) return "UTF-8";
    return false;
}
