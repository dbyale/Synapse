// Regenerate the Synapse icon set from the master art (assets/icon-source.svg).
// Usage: npm run icons:gen  (requires devDeps: @resvg/resvg-js, png-to-ico, pngjs)
// Outputs: assets/icon.svg, assets/icon.png, assets/icon.ico, assets/icon.icns, assets/icons/{size}x{size}.png
import fs from 'fs';
import path from 'path';
import { Resvg } from '@resvg/resvg-js';
import { PNG } from 'pngjs';
import pngToIco from 'png-to-ico';

const ROOT = path.join(process.cwd());
const SRC = path.join(ROOT, 'assets', 'icon-source.svg');
const BG = '#232538';

const src = fs.readFileSync(SRC, 'utf8');
const m = src.match(/<svg[^>]*>([\s\S]*)<\/svg>/);
if (!m) throw new Error('no <svg> found');
const inner = m[1].trim();

const renderPng = (svg, width) =>
  new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng();

// 1) Probe render to find the glyph bounding box in user units (viewBox 0 0 210 297)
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

// 2) assets/icon.svg — in-app mark: square viewBox around glyph, 8% padding, transparent bg
{
  const pad = maxDim * 0.08;
  const S = maxDim + 2 * pad;
  const svg = `<svg width="232" height="232" viewBox="${(cx - S / 2).toFixed(3)} ${(cy - S / 2).toFixed(3)} ${S.toFixed(3)} ${S.toFixed(3)}" xmlns="http://www.w3.org/2000/svg">\n ${inner}\n</svg>\n`;
  fs.writeFileSync(path.join(ROOT, 'assets', 'icon.svg'), svg);
  console.log('wrote assets/icon.svg');
}

// 3) Icon tile SVG (dark rounded square + centered glyph), rasterized on a 256 grid
const iconSvg = `<svg width="256" height="256" viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">\n<rect width="256" height="256" rx="58" fill="${BG}"/>\n<g transform="translate(128 128) scale(${((0.68 * 256) / maxDim).toFixed(5)}) translate(${-cx.toFixed(3)} ${-cy.toFixed(3)})">${inner}</g>\n</svg>\n`;

const sizes = [16, 24, 32, 48, 64, 96, 128, 256, 512, 1024];
const pngs = new Map();
for (const s of sizes) {
  const buf = renderPng(iconSvg, s);
  pngs.set(s, buf);
  fs.writeFileSync(path.join(ROOT, 'assets', 'icons', `${s}x${s}.png`), buf);
  console.log(`wrote assets/icons/${s}x${s}.png`);
}
fs.writeFileSync(path.join(ROOT, 'assets', 'icon.png'), pngs.get(256));
console.log('wrote assets/icon.png (256)');

// 4) assets/icon.ico — frames 16..256 (BMP frames, classic ICO)
{
  const frames = [16, 24, 32, 48, 64, 128, 256].map((s) => pngs.get(s));
  const ico = await pngToIco(frames);
  fs.writeFileSync(path.join(ROOT, 'assets', 'icon.ico'), ico);
  console.log(`wrote assets/icon.ico (${ico.length} bytes, 7 frames)`);
}

// 5) assets/icon.icns — modern PNG-encoded ICNS container, written by hand
{
  const typeFor = { 16: 'ic11', 32: 'ic12', 64: 'ic13', 128: 'ic14', 256: 'ic08', 512: 'ic09', 1024: 'ic10' };
  const chunks = [];
  for (const [size, type] of Object.entries(typeFor)) {
    const data = pngs.get(Number(size));
    const ch = Buffer.alloc(8 + data.length);
    ch.write(type, 0, 'ascii');
    ch.writeUInt32BE(8 + data.length, 4);
    data.copy(ch, 8);
    chunks.push(ch);
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(8 + body.length, 4);
  const icns = Buffer.concat([header, body]);
  fs.writeFileSync(path.join(ROOT, 'assets', 'icon.icns'), icns);
  console.log(`wrote assets/icon.icns (${icns.length} bytes, 7 entries)`);
}
