#!/usr/bin/env node
// Audit: screenshots of every screen at phone and desktop width, plus a check
// for horizontal overflow and tap-target sizes.
//
//   NODE_PATH=/opt/node22/lib/node_modules node docs/audit/repro/layout.mjs <out-dir>

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { makeImage, encodePng } from "../../../scripts/png.mjs";

const require = createRequire(import.meta.url);
let pw;
try {
  pw = require("playwright");
} catch {
  pw = require("/opt/node22/lib/node_modules/playwright");
}
const { chromium, devices } = pw;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const OUT = process.argv[2] || "layout-out";
const PORT = process.env.PORT || "8824";
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });

const png = (spec, name) => ({ name, mimeType: "image/png", buffer: encodePng(makeImage(spec)) });
const shot = png({ width: 1170, height: 2532, top: 120, bottom: 200, left: 0, right: 0, band: [16, 16, 16, 255] }, "IMG_1234.png");
const batch = [
  shot,
  png({ width: 1170, height: 2532, top: 300, bottom: 300 }, "IMG_1235_with_a_rather_long_file_name.png"),
  png({ width: 800, height: 600, left: 50, right: 50 }, "IMG_1236.png"),
];

async function audit(page, label) {
  const m = await page.evaluate(() => {
    const doc = document.documentElement;
    const small = [];
    for (const el of document.querySelectorAll("button, input, label.picker, .side-name")) {
      // A checkbox's tap target is the label wrapped round it, where there is one.
      const r = (el.closest("label.hit") || el).getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (r.height < 44 || r.width < 24) small.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${el.className || ""} "${(el.textContent || el.value || "").trim().slice(0, 24)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return { overflow: doc.scrollWidth - doc.clientWidth, small };
  });
  console.log(`${label}: horizontal overflow ${m.overflow}px; controls under 44px tall: ${m.small.length}`);
  for (const s of [...new Set(m.small)].slice(0, 30)) console.log(`    ${s}`);
}

let server;
let browser;
try {
  server = spawn("npx", ["wrangler", "dev", "--port", PORT, "--local"], { cwd: ROOT, stdio: "ignore" });
  for (let i = 0; i < 180; i++) {
    try {
      if ((await fetch(BASE + "/")).ok) break;
    } catch {}
    await sleep(500);
  }
  browser = await chromium.launch();
  const sizes = {
    phone: { ...devices["iPhone 13"] },
    desktop: { viewport: { width: 1280, height: 900 } },
  };
  // Two passes per size: measure first, screenshot second. A full-page
  // screenshot resets Chromium's touch emulation, after which (pointer: coarse)
  // stops matching and every later measurement would be of the desktop sizes.
  const flow = async (opts, step) => {
    const context = await browser.newContext(opts);
    const page = await context.newPage();
    await page.goto(BASE + "/", { waitUntil: "load" });
    await step(page, "1-picker");

    await page.setInputFiles("#file", [shot]);
    await page.waitForSelector("#work:not([hidden])");
    await page.waitForFunction(() => !document.getElementById("save").disabled);
    await step(page, "2-editor");

    await page.click("#reset");
    await page.setInputFiles("#file", batch);
    await page.waitForSelector("#batch:not([hidden])");
    await page.waitForFunction(() => !document.getElementById("save").disabled);
    await step(page, "3-batch");

    await page.click(".batch-row:nth-child(1) .batch-tune");
    await page.waitForSelector("#work:not([hidden])");
    await page.waitForFunction(() => !document.getElementById("save").disabled);
    await step(page, "4-batch-editor");
    await context.close();
  };
  for (const [name, opts] of Object.entries(sizes)) {
    await flow(opts, (page, label) => audit(page, `${name} ${label}`));
    await flow(opts, (page, label) => page.screenshot({ path: join(OUT, `${name}-${label}.png`), fullPage: true }));
  }
} finally {
  if (browser) await browser.close();
  if (server) server.kill();
}
console.log(`screenshots in ${OUT}`);
