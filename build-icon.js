// Generate a multi-size Windows .ico (and a PNG preview) from an SVG, using Electron's Chromium.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const SVG = `
<svg width="512" height="512" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#34c88e"/>
      <stop offset="0.42" stop-color="#16936a"/>
      <stop offset="1" stop-color="#063722"/>
    </linearGradient>
    <linearGradient id="card" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="1" stop-color="#e3f1ea"/>
    </linearGradient>
    <linearGradient id="check" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#5ff0b2"/>
      <stop offset="1" stop-color="#11a06c"/>
    </linearGradient>
    <filter id="cardShadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="14" stdDeviation="20" flood-color="#042016" flood-opacity="0.40"/>
    </filter>
  </defs>

  <!-- rounded app tile -->
  <rect x="0" y="0" width="512" height="512" rx="116" fill="url(#bg)"/>
  <!-- glossy highlight -->
  <circle cx="150" cy="110" r="240" fill="#ffffff" opacity="0.12"/>
  <circle cx="430" cy="470" r="180" fill="#042016" opacity="0.16"/>

  <!-- checklist card -->
  <g filter="url(#cardShadow)">
    <rect x="150" y="120" width="212" height="272" rx="30" fill="url(#card)"/>
    <!-- clip tab -->
    <rect x="214" y="100" width="84" height="44" rx="16" fill="#ffffff"/>
    <rect x="214" y="100" width="84" height="44" rx="16" fill="#10543c" opacity="0.14"/>
  </g>

  <!-- list rows -->
  <g fill="#10543c" opacity="0.20">
    <rect x="186" y="206" width="140" height="20" rx="10"/>
    <rect x="186" y="262" width="140" height="20" rx="10"/>
    <rect x="186" y="318" width="100" height="20" rx="10"/>
  </g>

  <!-- big check badge: a white ring keeps it readable on the green tile -->
  <g>
    <circle cx="356" cy="356" r="100" fill="#ffffff" opacity="0.95"/>
    <circle cx="356" cy="356" r="92" fill="url(#check)"/>
    <path d="M316 358 l28 28 l66 -72" fill="none" stroke="#ffffff" stroke-width="26" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>`;

function buildIco(images) {
  const count = images.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = icon
  header.writeUInt16LE(count, 4);
  const dir = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  const bodies = [];
  images.forEach((im, i) => {
    const o = i * 16;
    dir.writeUInt8(im.size >= 256 ? 0 : im.size, o + 0); // width (0 = 256)
    dir.writeUInt8(im.size >= 256 ? 0 : im.size, o + 1); // height
    dir.writeUInt8(0, o + 2); // color palette
    dir.writeUInt8(0, o + 3); // reserved
    dir.writeUInt16LE(1, o + 4);  // planes
    dir.writeUInt16LE(32, o + 6); // bpp
    dir.writeUInt32LE(im.buf.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += im.buf.length;
    bodies.push(im.buf);
  });
  return Buffer.concat([header, dir, ...bodies]);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 512, height: 512, useContentSize: true,
    show: false, frame: false, transparent: true, backgroundColor: '#00000000',
  });
  const html = `<!doctype html><html><head><meta charset="utf-8">
    <style>html,body{margin:0;padding:0;background:transparent;width:512px;height:512px;overflow:hidden}</style>
    </head><body>${SVG}</body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise(r => setTimeout(r, 400));

  const base = await win.webContents.capturePage();
  const outDir = path.join(__dirname, 'build');
  fs.mkdirSync(outDir, { recursive: true });

  const sizes = [256, 128, 64, 48, 32, 24, 16];
  const images = sizes.map(s => ({ size: s, buf: base.resize({ width: s, height: s, quality: 'best' }).toPNG() }));

  fs.writeFileSync(path.join(outDir, 'icon.ico'), buildIco(images));
  fs.writeFileSync(path.join(outDir, 'icon-preview.png'), base.resize({ width: 256, height: 256, quality: 'best' }).toPNG());
  console.log('icon.ico written with sizes: ' + sizes.join(', '));
  app.quit();
});
