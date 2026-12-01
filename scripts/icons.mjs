#!/usr/bin/env node
// Render public/icon.svg to the PNG icons phones need.
//
//   NODE_PATH=/opt/node22/lib/node_modules node scripts/icons.mjs
//
// iOS takes its home-screen icon from apple-touch-icon and documents it as a
// PNG; an SVG there is not used. WebKit bug 256429 also reports that an SVG
// anywhere in the manifest's icon list makes iOS skip every icon. So the
// manifest lists only these PNGs, and the SVG stays as the browser-tab icon.
//
// The artwork is full-bleed and opaque, and everything that matters sits inside
// the central 80% circle, so the same render also serves as the maskable icon.
// Rerun this after editing icon.svg.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  ({ chromium } = require("/opt/node22/lib/node_modules/playwright"));
}

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const svg = readFileSync(join(PUBLIC, "icon.svg")).toString("base64");
const OUT = {
  "apple-touch-icon.png": 180,
  "icon-192.png": 192,
  "icon-512.png": 512,
};

const browser = await chromium.launch();
try {
  for (const [name, size] of Object.entries(OUT)) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await page.setContent(
      `<html><body style="margin:0"><img src="data:image/svg+xml;base64,${svg}" width="${size}" height="${size}" style="display:block"></body></html>`,
    );
    await page.waitForFunction(() => document.querySelector("img").complete);
    await page.screenshot({ path: join(PUBLIC, name), clip: { x: 0, y: 0, width: size, height: size } });
    await page.close();
    console.log(`wrote public/${name} (${size}x${size})`);
  }
} finally {
  await browser.close();
}
