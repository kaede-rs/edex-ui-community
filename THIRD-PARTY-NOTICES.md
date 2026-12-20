# Third-party notices

This fork's own code is licensed under GPL-3.0-only (see `LICENSE`). The
bundled assets below are **not** all covered by that license; each
keeps its own terms. This file is the attribution record for them.
It is not legal advice; items marked **UNVERIFIED** have no
recorded license grant and are kept with attribution, accepting
the residual risk.

SPDX note: both `package.json` manifests say
`"license": "GPL-3.0-only"`. `LICENSE` is the unmodified GPLv3 text
and no source file carries a per-file grant saying "version 3 only"
or "version 3 or any later version", so upstream's only-vs-or-later
intent is indeterminate from the tree. The fork
adopts `GPL-3.0-only` as the conservative choice: it never claims
later-version rights upstream may not have granted. If the upstream
author states an or-later intent, the fork will follow it.

## Fonts: IBM Plex Sans Condensed (SIL OFL 1.1)

Files: `src/assets/fonts/ibm_plex_sans_condensed.woff2` (Regular,
used as `font_main`), `src/assets/fonts/ibm_plex_sans_condensed_light.woff2`
(Light, used as `font_main_light`), license text in
`src/assets/fonts/IBMPlexSansCondensed-OFL.txt`.

- IBM Plex Sans Condensed v1.3: Copyright 2019 IBM Corp. All
  rights reserved. Licensed under the SIL Open Font License,
  Version 1.1, with Reserved Font Name "Plex" — the fonts are
  bundled unrenamed, as the OFL requires for Reserved Font Names.
  "IBM Plex(r) is a trademark of IBM Corp, registered in many
  jurisdictions worldwide."
- Provenance: TTFs from the Google Fonts repository
  (<https://github.com/google/fonts/tree/main/ofl/ibmplexsanscondensed>),
  converted to woff2 (full glyph set, 604 glyphs, no subsetting)
  with fontTools. Source TTF sha256:
  Regular `e7437c072eef2ef592ae6f2beb0000446287385907abb57ac1cf07bcbaa2aa33`,
  Light `3836ed1e1f5c870ddf9fd6a0ed7d74a4385a2ca194fa68782c6a10e609379cc8`.
  Bundled woff2 sha256:
  Regular `87117844f1bf4af2e7a02ab279c77ce0fa0f9e0ab3c227d51f10886b1a5dcefb`,
  Light `77702b4ba6a88a53646693cf0cfb466019819b03c83afeaf3461c85b3cc520c7`.
- Where it is used: it is the main UI typeface. All 21 bundled
  themes in `src/assets/themes/` set
  `font_main: "IBM Plex Sans Condensed"` and
  `font_main_light: "IBM Plex Sans Condensed Light"`;
  `src/renderer/boot.ts` uses those names as the defaults and
  generates the `@font-face` rules loading the woff2 files; the
  CSS variables `--font_main` / `--font_main_light` are consumed
  across the panels, and the globe module passes the main font to
  ENCOM Globe. The terminal itself uses Fira Mono/Code.

Historical note: upstream bundled United Sans (House Industries
commercial font, designer Tal Leming), whose embedded license
forbids copying/embedding/redistribution. It was replaced with
IBM Plex Sans Condensed (measured 97.4% width / 101.4% cap
height vs United Sans Medium at 100px; glyph coverage differs
only by U+2120, unused in src). The United Sans files are no
longer in the tree, but they remain in this repo's git history.

## Fonts: Fira Code and Fira Mono (SIL OFL 1.1)

Files: `src/assets/fonts/fira_code.woff2`,
`src/assets/fonts/fira_mono.woff2`. Used as terminal fonts
(theme `terminal.fontFamily`, default Fira Mono).

- Fira Code: Copyright 2012-2015 The Fira Code Project Authors
  (<https://github.com/tonsky/FiraCode>), licensed under the SIL
  Open Font License, Version 1.1 — stated both in the font's
  embedded license record and in the upstream `LICENSE`.
- Fira Mono: digitized data copyright 2012-2014 The Mozilla
  Foundation and Telefonica S.A.; embedded record says "Licensed
  under the Open Font License, version 1.1 or later"
  (<http://scripts.sil.org/OFL>); upstream Fira `LICENSE`
  (<https://github.com/mozilla/Fira>) is SIL OFL 1.1. Note the
  bundled file's family name is "FuraMono NF" (a patched variant)
  while its full name is "Fira Mono"; "Fira Mono" is a trademark
  of the Mozilla Corporation per the embedded record.

OFL 1.1 permits bundling/redistribution with the copyright notice
and license; this section plus the embedded records carry them.

## ENCOM Globe + grid data + bundled libraries (MIT)

Files: `src/assets/vendor/encom-globe.js` (browserify bundle, see
`src/assets/vendor/README.md` for provenance/sha256),
`src/assets/misc/grid.json`.

- ENCOM Globe by Rob "arscan" Scanlon,
  <https://github.com/arscan/encom-globe>: MIT License,
  Copyright (c) 2014-2017 Robert Scanlon (license text in the
  upstream README; `package.json` there also declares MIT).
- `grid.json` is the globe tile data from the same project
  (upstream `grid.js`; the tile coordinates match), so it is
  covered by the same MIT grant.
- The bundle also contains its dependencies, principally three.js
  r66 (MIT, three.js authors), hexasphere.js, quadtree2, vec2,
  tween.js, and pusher.color (MIT, Copyright (c) 2013 Pusher Inc.,
  notice retained inside the bundle). Upstream `package.json`
  lists these dependency versions; no non-MIT terms were found for
  them, but their individual license files are not reproduced here
  beyond this attribution.

## File icons (mixed: MIT / ISC / CC BY 4.0)

Files: `src/assets/icons/file-icons.json` (1,664 icons, generated),
`src/assets/misc/file-icons-match.js` (generated matcher). Per
`src/assets/vendor/README.md` and `tools/file-icons-generator.js`,
the SVG paths and filename rules were generated from the file-icons
project's sets. Verified against each upstream repo's license file:

- file-icons/atom (<https://github.com/file-icons/atom>), source of
  the `config.cson` matching rules behind `file-icons-match.js`:
  MIT, Copyright (c) 2014-2016 Daniel Brooker and (c) 2016-2026
  John Gardner.
- file-icons/icons (<https://github.com/file-icons/icons>), the
  custom icon set (the generator's `source/` directory): ISC
  license text, Copyright (c) 2016-2021 John Gardner.
- file-icons/MFixx (<https://github.com/file-icons/MFixx>),
  optimised MFizz icons: MIT, Copyright (c) 2013-2015 Fizzed, Inc.
  and (c) 2016-2025 John Gardner.
- Font Awesome Free brand icons (382 entries in `file-icons.json`
  still carry their embedded "Font Awesome Free 5.15.3/5.15.4"
  comment): icons CC BY 4.0, fonts SIL OFL 1.1, code MIT —
  Fonticons, Inc., <https://fontawesome.com/license/free>. Only
  SVG icon paths are bundled here, so CC BY 4.0 attribution applies
  and is given by this notice plus the retained embedded comments.
  Brand logos remain trademarks of their owners.
- Bytesize Icons (<https://github.com/danklammer/bytesize-icons>):
  MIT, Copyright (c) 2016 Dan Klammer.
- DevOpicons (<https://github.com/file-icons/DevOpicons>): a
  heavily optimised version (geometry cleanup and rescaling) of
  Devicons by Theodore Vorillas
  (<https://github.com/vorillaz/devicons>), which is MIT-licensed.
  The DevOpicons repo itself has no LICENSE file and its README
  states no separate license for the optimisation work; the icons
  are used here under the original MIT grant's modification and
  redistribution permission, with this attribution.
- A handful of eDEX-specific icons (`showDisks`, `up`, `dir`,
  `symlink`, `file`, `other`, `disk`, `rom`, `usb`) are defined in
  `tools/file-icons-generator.js` itself and fall under this
  project's GPL-3.0-only.

Many icons depict third-party product logos; those marks belong to
their owners and are used for file-type identification only.

## Sound effects (UNVERIFIED)

Files: `src/assets/audio/*.wav` (13 files: alarm, denied, error,
expand, folder, granted, info, keyboard, panels, scan, stdin,
stdout, theme). The README credits IceWolf
(<https://soundcloud.com/iamicewolf>) with composing the sound
effects for v2.1.x and above; they were composed for eDEX-UI
specifically (introduced in upstream commit `16a1fe0`, "Reworked
sound effects and intro animation", with the README credit added in
the same commit) and have shipped in upstream releases since. No
license terms, grant, or permission record for these files was
found in this tree or in upstream material checked, and
the wav files carry no embedded copyright metadata. Provenance is
therefore: contributed to upstream eDEX-UI by IceWolf, terms
unverified. The sounds are kept with this UNVERIFIED note and
the README credit, accepting the residual risk rather than
replacing the UI's sound.

## GeoLite2 database (runtime download, not bundled)

No GeoIP database is in this repo or the packaged app, and this
fork does not redistribute one (that would require a MaxMind
Commercial Redistribution License). GeoIP is opt-in and off by
default: only when the user enables `geoIpLookup` and
configures their own MaxMind account ID + license key does
`src/lib/geoDbDownload.ts` download GeoLite2-City from MaxMind
directly into the user cache, under that user's own GeoLite
license. The data
is MaxMind's, under the GeoLite End User License Agreement
(<https://www.maxmind.com/en/geolite/eula>), which incorporates
the Creative Commons Attribution-ShareAlike 4.0 license for
copyrightable elements and requires attribution. Required
attribution, in MaxMind's example wording:

> This product includes GeoLite Data created by MaxMind, available
> from <https://www.maxmind.com>.

The same line is in the README and the settings editor. The EULA
also obliges users to keep the data updated and destroy old
versions within 30 days of a new release, restricts disclosure to
third parties, and forbids using the data to identify specific
households, individuals, or street addresses. The app supports
this lifecycle: refresh is checked at most daily, a copy older
than 30 days that cannot refresh is deleted, and removing the
license key deletes the database. The former download path (the
upstream author's `node-geolite2-redist` mirror, no EULA flow)
was removed.

## Everything else bundled

Themes (`src/assets/themes/*.json`, 21 files), keyboard layouts
(`src/assets/kb_layouts/*.json`, 19 files), CSS
(`src/assets/css/`), `src/assets/misc/boot_log.txt`, the app icon
(`src/assets/icons/icon.icns`, `media/icon.*`,
`media/linuxIcons/`), logo and screenshots (`media/`) carry no
separate third-party license notice in the tree and are treated as
part of upstream eDEX-UI under GPL-3.0-only. Two caveats: some keyboard
layouts and themes were community-contributed upstream (e.g. the
DVORAK layout credited in the README) with no per-file grant
recorded, and `media/sponsor-uidev-bytes.jpg` is a third-party
sponsor image whose terms are not recorded — both are noted here
as unverified rather than asserted clean.

Runtime npm dependencies (xterm.js, systeminformation,
pdfjs-dist, etc.) are not vendored in this repo; they are installed
from `package.json` and keep their own licenses in their packages.

## Electrobun, Bun, CEF/Chromium, Svelte

The app shell is Electrobun 2.0.8 (MIT,
https://github.com/blackboardsh/electrobun) with a Bun main
process (Bun, MIT); the packaged build bundles the Bun runtime.
On Linux, CEF (Chromium Embedded Framework, BSD-licensed, based
on the Chromium project) is bundled by Electrobun's `bundleCEF`
option and ships its own license files inside the app bundle.
The renderer is built with Svelte 5 (MIT); the Svelte runtime is
compiled into the view bundle. None of these are vendored in this
repo; they are fetched at build time by Hutch/Bun and keep their
own licenses.
