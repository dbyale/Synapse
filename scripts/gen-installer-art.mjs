// Regenerate the Synapse installer artwork from the master art (assets/icon-source.svg).
// Usage: npm run installer:art  (requires devDeps: @resvg/resvg-js, pngjs)
// Outputs: assets/installer/{installerSidebar,uninstallerSidebar,installerHeader}.bmp,
//          assets/installer/{installerIcon,uninstallerIcon}.ico,
//          assets/installer/dmg-background.png
//
// NSIS wants 24-bit uncompressed BMPs for the wizard bitmaps (164x314 sidebar, 150x57
// header), so the PNG that resvg renders is re-serialized as BMP here. The palette is the
// app's own (src/renderer/App.css), and MUI paints page bodies with MUI_BGCOLOR, so the
// bitmaps share that base color to avoid a visible seam against the page.
import fs from 'fs';
import path from 'path';
import { Resvg } from '@resvg/resvg-js';
import { PNG } from 'pngjs';

const ROOT = path.join(process.cwd());
const SRC = path.join(ROOT, 'assets', 'icon-source.svg');
const OUT = path.join(ROOT, 'assets', 'installer');

// App palette (src/renderer/App.css theme tokens)
const BASE = '#181825'; // --bg-primary; also MUI_BGCOLOR in assets/installer/installer.nsh
const SURFACE = '#1e1e2e'; // --bg-secondary
const DEEP = '#11111b'; // --bg-sidebar
const BORDER = '#313244'; // --border
const ACCENT = '#89b4fa'; // --accent
const ACCENT_ALT = '#74c7ec'; // --accent-hover
const TEXT = '#cdd6f4'; // --text-primary
const SUBTLE = '#7f849c'; // --text-secondary

const src = fs.readFileSync(SRC, 'utf8');
const m = src.match(/<svg[^>]*>([\s\S]*)<\/svg>/);
if (!m) throw new Error('no <svg> found');
const inner = m[1].trim();

const renderPng = (svg, width) =>
  new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true, defaultFontFamily: 'Segoe UI' },
  }).render().asPng();

// 1) Probe render to find the glyph bounding box (viewBox 0 0 210 297), as scripts/gen-icons.mjs does
const probeW = 840;
const probe = PNG.sync.read(renderPng(
  `<svg xmlns="http://www.w3.org/2000/svg" width="210mm" height="297mm" viewBox="0 0 210 297">${inner}</svg>`,
  probeW
));
const upp = 210 / probeW; // user units per px
let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
for (let y = 0; y < probe.height; y++) {
  for (let x = 0; x < probe.width; x++) {
    if (probe.data[(y * probe.width + x) * 4 + 3] > 8) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
}
const gx = minX * upp, gy = minY * upp;
const gw = (maxX - minX + 1) * upp, gh = (maxY - minY + 1) * upp;
const cx = gx + gw / 2, cy = gy + gh / 2;
const maxDim = Math.max(gw, gh);
console.log(`glyph bbox: x=${gx.toFixed(2)} y=${gy.toFixed(2)} w=${gw.toFixed(2)} h=${gh.toFixed(2)}`);

/** The master glyph, centered on (px, py) at roughly `markSize` device units. */
const glyph = (markSize, px, py, inset = 0.62) =>
  `<g transform="translate(${px} ${py}) scale(${((inset * markSize) / maxDim).toFixed(5)}) translate(${-cx.toFixed(3)} ${-cy.toFixed(3)})">${inner}</g>`;

const text = (x, y, size, fill, body, { weight = 400, anchor = 'start', spacing = 0 } = {}) =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}" fill="${fill}" font-family="Segoe UI, sans-serif" font-size="${size}" font-weight="${weight}"${spacing ? ` letter-spacing="${spacing}"` : ''}>${body}</text>`;

// 2) Wizard sidebar: NSIS wants 164 x 314. MUI paints the rest of the page with MUI_BGCOLOR,
//    so the sidebar keeps that same base and separates itself with a hairline instead of a
//    hard color break. The mark is the pure logo from icon-source.svg floating on the halo -
//    the rounded-tile construction is the app icon's identity (see iconTile below), not the
//    wizard art's.
const sidebar = (footnote) => `<svg width="164" height="314" viewBox="0 0 164 314" xmlns="http://www.w3.org/2000/svg">
<rect width="164" height="314" fill="${BASE}"/>
<rect x="163" width="1" height="314" fill="${BORDER}"/>
<circle cx="82" cy="96" r="70" fill="${SURFACE}"/>
<circle cx="82" cy="96" r="52" fill="none" stroke="${ACCENT}" stroke-opacity="0.22" stroke-width="1"/>
${glyph(100, 82, 96, 1)}
${text(82, 214, 20, TEXT, 'Synapse', { weight: 600, anchor: 'middle', spacing: 2 })}
<rect x="62" y="230" width="40" height="2" fill="${ACCENT}"/>
${text(82, 262, 11, SUBTLE, footnote, { anchor: 'middle' })}
</svg>`;

// 3) Header strip: NSIS wants 150 x 57 and electron-builder right-aligns it
//    (MUI_HEADERIMAGE_RIGHT, NsisTarget.js:535), so the mark sits at the right end and the
//    left side is left empty for MUI's own page title.
const header = `<svg width="150" height="57" viewBox="0 0 150 57" xmlns="http://www.w3.org/2000/svg">
<rect width="150" height="57" fill="${BASE}"/>
<rect y="56" width="150" height="1" fill="${BORDER}"/>
<circle cx="123.5" cy="28.5" r="27" fill="${SURFACE}"/>
${glyph(44, 123.5, 28.5, 1)}
</svg>`;

/** pngjs -> 24-bit uncompressed BMP: bottom-up rows, 54-byte header, rows padded to 4 bytes. */
function toBmp(buf, width, height) {
  const png = PNG.sync.read(buf);
  if (png.width !== width || png.height !== height) {
    throw new Error(`expected ${width}x${height}, render came back ${png.width}x${png.height}`);
  }
  const rowBytes = width * 3;
  const stride = rowBytes + ((4 - (rowBytes % 4)) % 4);
  const size = 54 + stride * height;
  const out = Buffer.alloc(size);
  out.write('BM', 0);
  out.writeUInt32LE(size, 2);
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22); // positive height => bottom-up rows
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(0, 30); // BI_RGB
  for (let y = 0; y < height; y += 1) {
    const srcRow = (height - 1 - y) * width * 4;
    let dst = 54 + y * stride;
    for (let x = 0; x < width; x += 1) {
      const s = srcRow + x * 4;
      out[dst++] = png.data[s + 2]; // B
      out[dst++] = png.data[s + 1]; // G
      out[dst++] = png.data[s]; // R
    }
  }
  return out;
}

fs.mkdirSync(OUT, { recursive: true });

const writeBmp = (name, svg, w, h) => {
  const bmp = toBmp(renderPng(svg, w), w, h);
  fs.writeFileSync(path.join(OUT, name), bmp);
  console.log(`wrote assets/installer/${name} (${w}x${h}, ${bmp.length} bytes)`);
};

writeBmp('installerSidebar.bmp', sidebar('Setup'), 164, 314);
writeBmp('uninstallerSidebar.bmp', sidebar('Remove'), 164, 314);
writeBmp('installerHeader.bmp', header, 150, 57);

// 4) Install / uninstall executable icons: byte-identical copies of the standard Synapse icon
//    (assets/icon.ico, written by scripts/gen-icons.mjs). One source of truth: run npm run
//    icons:gen first and the installer icons can never drift from the app icon. The uninstaller
//    used to carry an accent X badge; the owner asked for plain standard identity on both.
for (const name of ['installerIcon.ico', 'uninstallerIcon.ico']) {
  const src = path.join(ROOT, 'assets', 'icon.ico');
  if (!fs.existsSync(src)) throw new Error('assets/icon.ico missing - run npm run icons:gen first');
  fs.copyFileSync(src, path.join(OUT, name));
  console.log(`copied assets/icon.ico -> assets/installer/${name}`);
}

// 5) macOS DMG background: its resolution sets the DMG window size, and the slot guides have
//    to line up with build.dmg.contents in package.json (icon centers at 150,196 / 392,196,
//    iconSize 96). Finder draws the real app icon, the Applications alias, and their labels on
//    top of this backdrop, so the art only guides the eye - no icons, no per-item captions.
const dmg = `<svg width="540" height="380" viewBox="0 0 540 380" xmlns="http://www.w3.org/2000/svg">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${SURFACE}"/><stop offset="1" stop-color="${DEEP}"/></linearGradient>
<radialGradient id="glow" cx="0.28" cy="0.52" r="0.45"><stop offset="0" stop-color="${ACCENT}" stop-opacity="0.18"/><stop offset="1" stop-color="${ACCENT}" stop-opacity="0"/></radialGradient>
</defs>
<rect width="540" height="380" fill="url(#bg)"/>
<rect width="540" height="380" fill="url(#glow)"/>
${text(40, 66, 30, TEXT, 'Synapse', { weight: 600, spacing: 2 })}
${text(41, 92, 13, SUBTLE, 'A local AI platform - nothing leaves your machine')}
<g stroke="${SUBTLE}" stroke-opacity="0.8" stroke-width="1.5" stroke-linecap="round">
<line x1="212" y1="196" x2="328" y2="196"/>
<polyline points="320,188 330,196 320,204" fill="none"/>
</g>
<g fill="none" stroke="${BORDER}" stroke-dasharray="5 5">
<rect x="102" y="148" width="96" height="96" rx="22"/>
<rect x="344" y="148" width="96" height="96" rx="22"/>
</g>
${text(270, 336, 12, SUBTLE, 'Drag Synapse into Applications to install', { anchor: 'middle' })}
</svg>`;
const dmgPng = renderPng(dmg, 540);
fs.writeFileSync(path.join(OUT, 'dmg-background.png'), dmgPng);
console.log(`wrote assets/installer/dmg-background.png (540x380, ${dmgPng.length} bytes)`);
