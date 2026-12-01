#!/usr/bin/env node
// Audit repro: UI-level defects, each driven in a real Chromium against
// `wrangler dev`, with the saved files decoded to see what was actually written.
//
//   NODE_PATH=/opt/node22/lib/node_modules node docs/audit/repro/ui-races.mjs [scenario...]
//
// Scenarios (default: all):
//   stale-save     Save during "Updating previews…" after a mode switch
//   double-adjust  Adjust tapped on two images in quick succession
//   partial-fail   one unreadable file in a batch
//   reset-add      Start over while "Add more" is still processing
//   excluded       an unticked row after the list re-renders
//   strictness     strictness shown vs strictness used, across images
//   transparent    forced JPEG after unticking a transparent edge
//   reencode       how many encodes one checkbox toggle costs
//   drop           dropping files once the picker is gone
//   webp           a .webp source on a browser that cannot encode WebP
//   reopen-fail    Adjust on an image that can no longer be decoded
//   console        console output on first load
//
// Each scenario prints PASS when the defect did NOT reproduce, and REPRODUCED
// with the evidence when it did.

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { makeImage, encodePng, rows } from "../../../scripts/png.mjs";

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  ({ chromium } = require("/opt/node22/lib/node_modules/playwright"));
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = process.env.PORT || "8823";
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const png = (spec, name) => ({ name, mimeType: "image/png", buffer: encodePng(makeImage(spec)) });
const RED = [200, 40, 60, 255];
const BLUE = [40, 60, 200, 255];

function noise(x, y, amp) {
  const h = Math.imul(x * 374761393 + y * 668265263, 1274126177) >>> 0;
  return ((h >>> 8) % (2 * amp + 1)) - amp;
}

const results = [];
function report(name, reproduced, evidence) {
  results.push({ name, reproduced });
  console.log(`\n[${name}] ${reproduced ? "REPRODUCED" : "PASS (did not reproduce)"}`);
  for (const line of evidence) console.log(`    ${line}`);
}

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(BASE + "/")).ok) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

async function freshPage(browser, init) {
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1000, height: 900 } });
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(BASE + "/", { waitUntil: "load" });
  return { context, page, errors };
}

const saveReady = (page, timeout = 60_000) =>
  page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout });

async function loadFiles(page, files) {
  await page.setInputFiles("#file", files);
  await page.waitForSelector("#batch:not([hidden]), #work:not([hidden])", { timeout: 60_000 });
  await saveReady(page);
}

/** Click Save synchronously and collect whatever downloads arrive. */
async function saveAndCollect(page, expected, timeout = 30_000) {
  const got = [];
  const onDownload = (d) => got.push(d);
  page.on("download", onDownload);
  await page.evaluate(() => document.getElementById("save").click());
  const deadline = Date.now() + timeout;
  while (got.length < expected && Date.now() < deadline) await sleep(100);
  await sleep(700);
  page.off("download", onDownload);
  const out = [];
  for (const d of got) out.push({ name: d.suggestedFilename(), buf: readFileSync(await d.path()) });
  return out;
}

/** Decode image bytes in a blank page: dimensions plus the centre pixel. */
async function inspectBytes(browser, buf) {
  const page = await browser.newPage();
  await page.goto("about:blank");
  const info = await page.evaluate(async (bytes) => {
    const bmp = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    const p = ctx.getImageData(bmp.width >> 1, bmp.height >> 1, 1, 1).data;
    return { width: bmp.width, height: bmp.height, centre: [p[0], p[1], p[2], p[3]] };
  }, [...buf]);
  await page.close();
  const sig = buf.subarray(0, 4).toString("hex");
  info.format = sig === "89504e47" ? "PNG" : sig.startsWith("ffd8") ? "JPEG" : sig === "52494646" ? "WebP(RIFF)" : sig;
  return info;
}

const colourName = ([r, , b]) => (r > b + 60 ? "red (image A)" : b > r + 60 ? "blue (image B)" : `rgb ${r},?,${b}`);

// ---------------------------------------------------------------- scenarios

const SCENARIOS = {
  async "stale-save"(browser) {
    // Six images with 300px black bars top and bottom: Blank edges crops them
    // to 1200x2000; App interface finds nothing (no ink) and keeps 1200x2600.
    const { context, page } = await freshPage(browser);
    const files = Array.from({ length: 6 }, (_, i) =>
      png({ width: 1200, height: 2600, top: 300, bottom: 300, content: RED }, `s${i}.png`),
    );
    await loadFiles(page, files);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });
    const during = await page.evaluate(() => {
      document.querySelector('#batch [data-mode="chrome"]').click();
      return {
        progress: !document.getElementById("progress").hidden,
        progressText: document.getElementById("progress-text").textContent,
        saveEnabled: !document.getElementById("save").disabled,
        modeShown: document.querySelector('#batch [aria-checked="true"]').textContent,
      };
    });
    const stale = during.saveEnabled ? await saveAndCollect(page, 6) : [];
    const staleDims = [];
    for (const f of stale) {
      const i = await inspectBytes(browser, f.buf);
      staleDims.push(`${f.name}=${i.width}x${i.height}`);
    }
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await page.waitForSelector("#progress[hidden]", { state: "attached", timeout: 60_000 });
    await saveReady(page);
    const fresh = await saveAndCollect(page, 6);
    const freshInfo = fresh.length ? await inspectBytes(browser, fresh[0].buf) : null;
    report("stale-save", during.saveEnabled && stale.length > 0 && staleDims.some((d) => d.endsWith("1200x2000")), [
      `right after tapping "App interface": progress shown=${during.progress} ("${during.progressText}"), ` +
        `Save enabled=${during.saveEnabled}, mode shown="${during.modeShown}"`,
      `Save tapped then: ${stale.length} files — ${staleDims.join(", ")}`,
      `Save after the redraw finished: ${fresh.length} files, first is ${freshInfo ? `${freshInfo.width}x${freshInfo.height}` : "n/a"}`,
      `App interface keeps the full 1200x2600 here, so 1200x2000 is the previous mode's crop.`,
    ]);
    await context.close();
  },

  async "double-adjust"(browser) {
    // A is big and red (slow to decode), B is small and blue. Tap Adjust on A
    // and then on B before A has finished decoding.
    const { context, page, errors } = await freshPage(browser);
    await loadFiles(page, [
      png({ width: 3000, height: 3000, top: 100, content: RED }, "A-big-red.png"),
      png({ width: 200, height: 300, top: 20, bottom: 20, content: BLUE }, "B-small-blue.png"),
    ]);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await page.evaluate(() => {
      const tunes = document.querySelectorAll(".batch-tune");
      tunes[0].click();
      tunes[1].click();
    });
    await sleep(4000);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await page.waitForSelector("#work:not([hidden])", { timeout: 30_000 });
    await saveReady(page);
    const shown = await page.evaluate(() => {
      const c = document.getElementById("preview");
      const p = c.getContext("2d").getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
      return {
        summary: document.getElementById("summary").textContent,
        preview: [p[0], p[1], p[2]],
        top: document.getElementById("px-top").value,
      };
    });
    const files = await saveAndCollect(page, 1);
    const info = files.length ? await inspectBytes(browser, files[0].buf) : null;
    const wrong = info && files[0].name.startsWith("B") && info.centre[0] > info.centre[2] + 60;
    report("double-adjust", Boolean(wrong) || shown.preview[0] > shown.preview[2] + 60, [
      `editor numbers: "${shown.summary.trim()}", top=${shown.top}px (B's own measurements)`,
      `preview canvas centre pixel: ${colourName(shown.preview)}`,
      files.length
        ? `saved "${files[0].name}": ${info.width}x${info.height} ${info.format}, centre pixel ${colourName(info.centre)}`
        : "no file saved",
      `page errors: ${errors.length ? errors.join(" | ") : "none"}`,
    ]);
    await context.close();
  },

  async "partial-fail"(browser) {
    const { context, page } = await freshPage(browser);
    await loadFiles(page, [
      png({ width: 200, height: 300, top: 20 }, "good-1.png"),
      png({ width: 200, height: 300, top: 30 }, "good-2.png"),
      { name: "broken.png", mimeType: "image/png", buffer: Buffer.from("this is not a png at all") },
    ]);
    const state = await page.evaluate(() => {
      const err = document.getElementById("pick-error");
      return {
        text: err.textContent,
        errHidden: err.hidden,
        pickHidden: document.getElementById("pick").hidden,
        visible: err.getClientRects().length > 0,
        rows: document.querySelectorAll(".batch-row").length,
      };
    });
    report("partial-fail", state.text && !state.visible, [
      `batch rows shown: ${state.rows}`,
      `#pick-error text: "${state.text}"`,
      `#pick-error hidden attr=${state.errHidden}, its parent #pick hidden=${state.pickHidden}, rendered=${state.visible}`,
    ]);
    await context.close();
  },

  async "reset-add"(browser) {
    const { context, page } = await freshPage(browser);
    await loadFiles(page, [
      png({ width: 200, height: 300, top: 20 }, "one.png"),
      png({ width: 200, height: 300, top: 30 }, "two.png"),
    ]);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    // "Add more" opens the same <input>; setting files on it fires the same change.
    await page.setInputFiles("#file", [
      png({ width: 1500, height: 2500, top: 100 }, "three.png"),
      png({ width: 1500, height: 2500, top: 100 }, "four.png"),
      png({ width: 1500, height: 2500, top: 100 }, "five.png"),
    ]);
    await page.waitForSelector("#progress:not([hidden])");
    await page.click("#reset");
    const afterReset = await page.evaluate(() => !document.getElementById("pick").hidden);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    // Start over hides the progress bar at once, so it says nothing about
    // whether the added files have finished; wait for whatever they draw.
    await page
      .waitForFunction(() => !document.getElementById("batch").hidden || !document.getElementById("work").hidden, null, {
        timeout: 15_000,
      })
      .catch(() => {});
    await sleep(1500);
    const end = await page.evaluate(() => ({
      pick: !document.getElementById("pick").hidden,
      batch: !document.getElementById("batch").hidden,
      work: !document.getElementById("work").hidden,
      output: !document.getElementById("output").hidden,
      rows: [...document.querySelectorAll(".batch-row .batch-name")].map((n) => n.textContent),
      title: document.getElementById("batch-title").textContent,
      save: document.getElementById("save").textContent,
    }));
    report("reset-add", (end.batch || end.work) && end.pick, [
      `right after Start over: picker shown=${afterReset}`,
      `once processing ended: picker shown=${end.pick}, batch list shown=${end.batch} ("${end.title}": ${end.rows.join(", ")}), ` +
        `editor shown=${end.work}, Save/Start over shown=${end.output} ("${end.save}")`,
    ]);
    await context.close();
  },

  async excluded(browser) {
    const { context, page } = await freshPage(browser);
    await loadFiles(page, [
      png({ width: 200, height: 300, top: 20 }, "a.png"),
      png({ width: 200, height: 300, top: 30 }, "b.png"),
      png({ width: 200, height: 300, top: 40 }, "c.png"),
    ]);
    await page.click(".batch-row:nth-child(1) .batch-use");
    const before = await page.evaluate(() => document.querySelector(".batch-row").classList.contains("is-excluded"));
    await page.click(".batch-row:nth-child(2) .batch-tune");
    await page.waitForSelector("#work:not([hidden])");
    await page.click("#back");
    await page.waitForSelector("#batch:not([hidden])");
    const after = await page.evaluate(() => {
      const row = document.querySelector(".batch-row");
      return { checked: row.querySelector(".batch-use").checked, excluded: row.classList.contains("is-excluded"), opacity: getComputedStyle(row).opacity };
    });
    report("excluded", before && !after.checked && !after.excluded, [
      `after unticking row 1: dimmed (is-excluded)=${before}`,
      `after Adjust on row 2 and Back: row 1 ticked=${after.checked}, dimmed=${after.excluded}, opacity=${after.opacity}`,
    ]);
    await context.close();
  },

  async strictness(browser) {
    // Image 2 has noisy near-black bars: Exact (tolerance 0) finds nothing in
    // them, Auto finds 100px.
    const noisyBar = (x, y) => {
      const v = 12 + noise(x, y, 8);
      return [v, v, v, 255];
    };
    const busy = (x, y) => [40 + ((x * 53 + y * 31) % 180), 30 + ((x * 17 + y * 7) % 200), 60 + ((x * 29) % 170), 255];
    const noisy = rows(300, [[100, noisyBar], [300, busy], [100, noisyBar]]);
    const { context, page } = await freshPage(browser);
    await loadFiles(page, [
      png({ width: 300, height: 500, top: 50 }, "clean.png"),
      { name: "noisy.png", mimeType: "image/png", buffer: encodePng(noisy) },
    ]);
    await page.click(".batch-row:nth-child(1) .batch-tune");
    await page.waitForSelector("#work:not([hidden])");
    await page.click('#strictness [data-tolerance="0"]');
    await page.click("#back");
    await page.waitForSelector("#batch:not([hidden])");
    await page.click(".batch-row:nth-child(2) .batch-tune");
    await page.waitForSelector("#work:not([hidden])");
    const shown = await page.evaluate(() => ({
      selected: document.querySelector('#strictness [aria-checked="true"]').textContent,
      top: document.getElementById("px-top").value,
    }));
    // What Exact actually gives on this image: re-select it.
    await page.click('#strictness [data-tolerance="auto"]');
    await page.click('#strictness [data-tolerance="0"]');
    const real = await page.inputValue("#px-top");
    report("strictness", shown.top !== real, [
      `opened image 2 with "${shown.selected}" highlighted; top shows ${shown.top}px`,
      `tapping Auto then Exact again on the same image: top becomes ${real}px`,
      `so the highlighted strictness was not the one those numbers came from`,
    ]);
    await context.close();
  },

  async transparent(browser) {
    const { context, page } = await freshPage(browser);
    await loadFiles(page, [png({ width: 300, height: 400, top: 40, band: [0, 0, 0, 0], content: RED }, "clear-top.png")]);
    await page.click('[data-format="jpeg"]');
    await page.uncheck("#use-top");
    await saveReady(page);
    const note = await page.textContent("#format-note");
    const files = await saveAndCollect(page, 1);
    const info = files.length ? await inspectBytes(browser, files[0].buf) : null;
    // Pixel (x=150, y=10) sits in the transparent band.
    let bandPixel = null;
    if (files.length) {
      const p2 = await browser.newPage();
      bandPixel = await p2.evaluate(async (bytes) => {
        const bmp = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const ctx = c.getContext("2d");
        ctx.drawImage(bmp, 0, 0);
        return [...ctx.getImageData(150, 10, 1, 1).data];
      }, [...files[0].buf]);
      await p2.close();
    }
    report("transparent", info && info.format === "JPEG" && info.height === 400, [
      `format note shown: "${note.trim()}"`,
      files.length
        ? `saved "${files[0].name}": ${info.width}x${info.height} ${info.format}; a pixel from the transparent band reads ${JSON.stringify(bandPixel)}`
        : "nothing saved",
    ]);
    await context.close();
  },

  async reencode(browser) {
    const init = () => {
      const orig = HTMLCanvasElement.prototype.toBlob;
      window.__encodes = [];
      HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
        window.__encodes.push(`${this.width}x${this.height} ${type}`);
        return orig.call(this, cb, type, q);
      };
    };
    const { context, page } = await freshPage(browser, init);
    const files = Array.from({ length: 12 }, (_, i) =>
      png({ width: 1290, height: 2796, top: 64, bottom: 100, content: i % 2 ? RED : BLUE }, `shot-${i}.png`),
    );
    await loadFiles(page, files);
    await page.evaluate(() => (window.__encodes = []));
    const t0 = Date.now();
    await page.click(".batch-row:nth-child(12) .batch-use");
    await page.waitForFunction(() => document.getElementById("save").textContent === "Save all 11", null, { timeout: 120_000 });
    const ms = Date.now() - t0;
    const encodes = await page.evaluate(() => window.__encodes);
    const full = encodes.filter((e) => e.startsWith("1290x"));
    report("reencode", full.length >= 11, [
      `unticking one of 12 images re-encoded ${full.length} full-size files (${encodes.length} encodes in all)`,
      `Save was disabled for ${(ms / 1000).toFixed(1)} s on this desktop CPU, unthrottled`,
    ]);
    await context.close();
  },

  async drop(browser) {
    const { context, page } = await freshPage(browser);
    await loadFiles(page, [
      png({ width: 200, height: 300, top: 20 }, "a.png"),
      png({ width: 200, height: 300, top: 30 }, "b.png"),
    ]);
    const extra = encodePng(makeImage({ width: 200, height: 300, top: 10 }));
    await page.evaluate(async (bytes) => {
      const file = new File([new Uint8Array(bytes)], "dropped.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      for (const target of [document.getElementById("batch"), document.body]) {
        target.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
        target.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      }
    }, [...extra]);
    await sleep(2000);
    const rows = await page.evaluate(() => document.querySelectorAll(".batch-row").length);
    report("drop", rows === 2, [`dropped a PNG on the batch list and on the page: rows before 2, after ${rows}; no message shown`]);
    await context.close();
  },

  async webp(browser) {
    // Safari cannot encode WebP from a canvas; per the HTML spec an unsupported
    // type falls back to PNG. Simulate exactly that, nothing else.
    const init = () => {
      const orig = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
        return orig.call(this, cb, type === "image/webp" ? "image/png" : type, q);
      };
    };
    const { context, page } = await freshPage(browser, init);
    // Build a real WebP source in the page (OffscreenCanvas is not patched).
    await page.evaluate(async () => {
      const c = new OffscreenCanvas(300, 400);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, 300, 400);
      ctx.fillStyle = "#c8283c";
      ctx.fillRect(0, 60, 300, 280);
      const blob = await c.convertToBlob({ type: "image/webp", quality: 0.9 });
      const file = new File([blob], "photo.webp", { type: "image/webp" });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.getElementById("file");
      input.files = dt.files;
      input.dispatchEvent(new Event("change"));
    });
    await page.waitForSelector("#work:not([hidden])");
    await saveReady(page);
    const note = await page.textContent("#format-note");
    const files = await saveAndCollect(page, 1);
    const info = files.length ? await inspectBytes(browser, files[0].buf) : null;
    report("webp", files.length && files[0].name.endsWith(".webp") && info.format !== "WebP(RIFF)", [
      `format note: "${note.trim()}"`,
      files.length ? `saved "${files[0].name}", bytes are ${info.format}` : "nothing saved",
    ]);
    await context.close();
  },

  async "reopen-fail"(browser) {
    // A decode that worked earlier and fails on re-open: what iOS does to a tab
    // under memory pressure. Once window.__fail is set, every decode path fails
    // for one file.
    const init = () => {
      const fail = (f) => window.__fail && f instanceof File && f.name === "flaky.png";
      const cib = window.createImageBitmap;
      window.createImageBitmap = function (src, ...rest) {
        if (fail(src)) return Promise.reject(new Error("simulated decode failure"));
        return cib.call(this, src, ...rest);
      };
      const cou = URL.createObjectURL;
      URL.createObjectURL = function (obj) {
        return fail(obj) ? "data:," : cou.call(this, obj);
      };
    };
    const { context, page } = await freshPage(browser, init);
    await loadFiles(page, [
      png({ width: 200, height: 300, top: 20 }, "fine.png"),
      png({ width: 200, height: 300, top: 30 }, "flaky.png"),
    ]);
    await page.evaluate(() => (window.__fail = true));
    await page.click(".batch-row:nth-child(2) .batch-tune");
    await sleep(1500);
    const s = await page.evaluate(() => ({
      batch: !document.getElementById("batch").hidden,
      work: !document.getElementById("work").hidden,
      err: document.getElementById("pick-error").textContent,
      errRendered: document.getElementById("pick-error").getClientRects().length > 0,
      save: document.getElementById("save").textContent,
    }));
    const files = await saveAndCollect(page, 2, 5000);
    report("reopen-fail", s.batch && files.length < 2, [
      `after Adjust: batch list shown=${s.batch}, editor shown=${s.work}`,
      `error text "${s.err}" rendered=${s.errRendered}`,
      `button says "${s.save}"; tapping it saved ${files.length} file(s): ${files.map((f) => f.name).join(", ")}`,
    ]);
    await context.close();
  },

  async "edits-lost"(browser) {
    // Hand-edit image 1, then change mode while looking at image 2.
    const { context, page } = await freshPage(browser);
    await loadFiles(page, [
      png({ width: 200, height: 300, top: 20 }, "edited.png"),
      png({ width: 200, height: 300, top: 30 }, "other.png"),
    ]);
    await page.click(".batch-row:nth-child(1) .batch-tune");
    await page.waitForSelector("#work:not([hidden])");
    await page.fill("#px-top", "7");
    await page.fill("#px-left", "15");
    await page.click("#back");
    await page.waitForSelector("#batch:not([hidden])");
    await page.waitForSelector("#progress[hidden]", { state: "attached" });
    await sleep(500);
    const edited = await page.textContent(".batch-row:nth-child(1) .batch-dims");
    await page.click(".batch-row:nth-child(2) .batch-tune");
    await page.waitForSelector("#work:not([hidden])");
    await page.click('#work [data-mode="chrome"]');
    await page.click('#work [data-mode="void"]');
    await page.click("#back");
    await page.waitForSelector("#batch:not([hidden])");
    await page.waitForSelector("#progress[hidden]", { state: "attached" });
    await sleep(500);
    const after = await page.textContent(".batch-row:nth-child(1) .batch-dims");
    report("edits-lost", edited !== after, [
      `image 1 after hand-editing top=7, left=15: "${edited}"`,
      `after flipping mode and back while editing image 2: "${after}"`,
    ]);
    await context.close();
  },

  async "radio-keys"(browser) {
    const { context, page } = await freshPage(browser);
    await loadFiles(page, [png({ width: 200, height: 300, top: 20 }, "a.png")]);
    await page.focus('#work [data-mode="void"]');
    await page.keyboard.press("ArrowRight");
    const s = await page.evaluate(() => ({
      focused: document.activeElement.textContent,
      checked: document.querySelector('#work [data-mode][aria-checked="true"]').textContent,
      tabStops: [...document.querySelectorAll("#work [role=radio]")].filter((b) => b.tabIndex >= 0).length,
    }));
    report("radio-keys", s.focused === "Blank edges" && s.checked === "Blank edges", [
      `ArrowRight on the focused "Blank edges" radio: focus stays on "${s.focused}", checked stays "${s.checked}"`,
      `${s.tabStops} radios in the editor are separate Tab stops (the radio-group pattern has one per group)`,
    ]);
    await context.close();
  },

  async console(browser) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const msgs = [];
    page.on("console", (m) => msgs.push(`${m.type()}: ${m.text()}`));
    await page.goto(BASE + "/", { waitUntil: "load" });
    await sleep(1000);
    report("console", msgs.length > 0, msgs.length ? msgs : ["no console output"]);
    await context.close();
  },
};

// ---------------------------------------------------------------- runner

const wanted = process.argv.slice(2);
const names = wanted.length ? wanted : Object.keys(SCENARIOS);
let server;
let browser;
try {
  server = spawn("npx", ["wrangler", "dev", "--port", PORT, "--local"], { cwd: ROOT, stdio: "ignore" });
  if (!(await waitForServer(90_000))) throw new Error("wrangler dev never became ready");
  browser = await chromium.launch();
  for (const name of names) {
    try {
      await SCENARIOS[name](browser);
    } catch (e) {
      console.log(`\n[${name}] ERROR ${e && e.stack ? e.stack.split("\n").slice(0, 3).join(" / ") : e}`);
    }
  }
} finally {
  if (browser) await browser.close();
  if (server) server.kill();
}
console.log(`\n${results.filter((r) => r.reproduced).length} of ${results.length} scenarios reproduced a defect`);
