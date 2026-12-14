// Run `node scripts/generate-pwa-icons.mjs` after changing the artwork.
// The normal frontend build uses the checked-in PNGs and does not need Chromium.
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const directory = new URL('../frontend/public/pwa/', import.meta.url);
const icons = [
  ['apple-touch-icon.png', 180, 1],
  ['icon-192.png', 192, 1],
  ['icon-512.png', 512, 1],
  // Keep the entire mark within the maskable safe circle (radius 64 in the viewBox).
  ['icon-maskable-512.png', 512, 0.9],
];

// Combine the cloud from logo.svg with the terminal prompt from favicon.svg.
// Keep the full square opaque. Each OS applies its own mask.
function artwork(scale) {
  return `<!doctype html>
    <body style="margin:0">
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" style="display:block">
      <defs>
        <linearGradient id="cloud" gradientUnits="userSpaceOnUse" x1="40" y1="40" x2="120" y2="120">
          <stop stop-color="#30f7cc"/>
          <stop offset="1" stop-color="#7673ff"/>
        </linearGradient>
      </defs>
      <rect width="160" height="160" fill="#0b1424"/>
      <g transform="translate(80 80) scale(${scale}) translate(-80 -80)">
        <path fill="url(#cloud)" d="M48 119a30 30 0 1 1-1-60c6-13 17-22 33-22
          13 0 24 7 30 18a24 24 0 0 1 22 22 23 23 0 0 1-13 42Z"/>
        <path fill="none" stroke="#0b1424" stroke-width="11" stroke-linecap="round"
          stroke-linejoin="round" d="M55 69l16 14-16 14M86 97h19"/>
      </g>
    </svg>`;
}

await mkdir(directory, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const [filename, size, scale] of icons) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(artwork(scale));
    await writeFile(new URL(filename, directory), await page.screenshot());
  }
} finally {
  await browser.close();
}
