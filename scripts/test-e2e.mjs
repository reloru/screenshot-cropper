#!/usr/bin/env node
// End-to-end test in a real browser: boots `wrangler dev`, uploads a fixture
// PNG with known blank bands, and checks that the page measures them exactly,
// crops to the right size, and hands back a real image file.
//
//   NODE_PATH=/opt/node22/lib/node_modules node scripts/test-e2e.mjs
//
// The unit tests cover the measuring maths in isolation; this covers the parts
// only a browser has — canvas getImageData, toBlob encoding, the download path,
// and the security headers the Worker stamps on the way out.
//
// Not covered here, because no automation can: the iOS share sheet itself.
// navigator.share needs a real device with a real user tap. See README.
//
// Env overrides: PORT (default 8811), PW_CHROMIUM (default /opt/pw-browsers/chromium).

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { makeImage, encodePng, decodePng, rows } from "./png.mjs";

const require = createRequire(import.meta.url);
let chromium;
let devices;
try {
  ({ chromium, devices } = require("playwright"));
} catch {
  ({ chromium, devices } = require("/opt/node22/lib/node_modules/playwright"));
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = process.env.PORT || "8811";
const BASE = `http://127.0.0.1:${PORT}`;
const CHROMIUM = process.env.PW_CHROMIUM || "/opt/pw-browsers/chromium";

// The fixture: a 400x600 image with a 120px black bar on top, 80px on the
// bottom, and 40px black margins either side.
const FIXTURE = { width: 400, height: 600, top: 120, bottom: 80, left: 40, right: 40 };
const EXPECT_CROP = {
  width: FIXTURE.width - FIXTURE.left - FIXTURE.right,
  height: FIXTURE.height - FIXTURE.top - FIXTURE.bottom,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (m) => console.log(`  ✓ ${m}`);
const bad = (m) => {
  console.log(`  ✗ ${m}`);
  failures++;
};
const eq = (actual, expected, label) =>
  actual === expected ? ok(label) : bad(`${label} — expected ${expected}, got ${actual}`);

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE + "/");
      if (r.ok) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

let server;
let browser;
const profile = mkdtempSync(join(tmpdir(), "cropper-e2e-"));

try {
  console.log("Booting wrangler dev...");
  server = spawn("npx", ["wrangler", "dev", "--port", PORT, "--local"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", () => {});
  server.stderr.on("data", () => {});

  if (!(await waitForServer(90_000))) throw new Error("wrangler dev never became ready");
  ok("dev server up");

  // --- Worker-level checks -------------------------------------------------
  const res = await fetch(BASE + "/");
  const csp = res.headers.get("content-security-policy") || "";
  eq(res.status, 200, "GET / returns 200");
  csp.includes("connect-src 'none'")
    ? ok("CSP forbids network requests from the page")
    : bad(`CSP missing connect-src 'none' (got: ${csp})`);
  eq(res.headers.get("x-content-type-options"), "nosniff", "nosniff header present");
  eq((await fetch(BASE + "/app.js")).status, 200, "app.js is served");
  eq((await fetch(BASE + "/detect.js")).status, 200, "detect.js is served");

  // --- Browser checks ------------------------------------------------------
  browser = await chromium.launch({ executablePath: CHROMIUM });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") pageErrors.push(m.text());
  });

  await page.goto(BASE + "/", { waitUntil: "load" });

  const png = encodePng(makeImage(FIXTURE));
  await page.setInputFiles("#file", {
    name: "IMG_0042.png",
    mimeType: "image/png",
    buffer: png,
  });

  await page.waitForSelector("#work:not([hidden])", { timeout: 10_000 });
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, {
    timeout: 10_000,
  });
  ok("image loaded and a cropped file was prepared");
  eq(await page.isVisible("#apply-all"), false, "a single image is not offered 'use this crop on all'");

  for (const [side, expected] of Object.entries({
    top: FIXTURE.top,
    bottom: FIXTURE.bottom,
    left: FIXTURE.left,
    right: FIXTURE.right,
  })) {
    const value = await page.inputValue(`#px-${side}`);
    eq(Number(value), expected, `${side} void measured as ${expected}px`);
    eq(await page.isChecked(`#use-${side}`), true, `${side} is selected for cropping`);
  }

  const summary = await page.textContent("#summary");
  summary.includes(`${EXPECT_CROP.width} × ${EXPECT_CROP.height}`)
    ? ok(`summary reports the cropped size (${EXPECT_CROP.width} × ${EXPECT_CROP.height})`)
    : bad(`summary did not report the cropped size: ${summary}`);

  const bandLabel = await page.textContent(".band-top span");
  eq(bandLabel.trim(), `${FIXTURE.top} px`, "the top band overlay is labelled");

  // Unchecking a side must widen the crop back out.
  await page.uncheck("#use-top");
  await page.waitForFunction(
    (h) => document.getElementById("summary").textContent.includes(String(h)),
    EXPECT_CROP.height + FIXTURE.top,
    { timeout: 5000 },
  );
  ok("unchecking a side puts those pixels back");
  await page.check("#use-top");

  // Manual override.
  await page.fill("#px-left", "10");
  await page.waitForFunction(
    (w) => document.getElementById("summary").textContent.includes(String(w)),
    EXPECT_CROP.width + FIXTURE.left - 10,
    { timeout: 5000 },
  );
  ok("typing a value overrides the detected one");
  await page.fill("#px-left", String(FIXTURE.left));

  // The real payoff: the saved file is a correctly cropped PNG. Chromium has
  // no share sheet, so Save takes the download fallback — which is exactly the
  // desktop behaviour we want to verify.
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, {
    timeout: 5000,
  });
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 15_000 }),
    page.click("#save"),
  ]);
  eq(download.suggestedFilename(), "IMG_0042-cropped.png", "cropped file keeps a sensible name");

  const outPath = join(profile, "out.png");
  await download.saveAs(outPath);
  const decoded = decodePng(readFileSync(outPath));
  eq(decoded.width, EXPECT_CROP.width, "saved image width");
  eq(decoded.height, EXPECT_CROP.height, "saved image height");

  // Every pixel of the output should be content, not band colour.
  const corner = [decoded.data[0], decoded.data[1], decoded.data[2]];
  corner.some((c) => c > 20)
    ? ok("the black bands are gone from the saved image")
    : bad(`top-left pixel is still band-coloured: rgb(${corner.join(",")})`);

  // --- The real-world case: a noisy letterboxed photo on Auto ---------------
  // Bars that are near-black with compression speckle and a soft ramp. Before
  // the flat/drift/grace rewrite this measured 0 on the default setting.
  await page.click("#reset");
  await page.waitForFunction(() => document.getElementById("work").hidden, null, { timeout: 5000 });

  const BAR = 180;
  const lw = 700;
  const lh = 1200;
  const noisy = new Uint8ClampedArray(lw * lh * 4);
  let seed = 11;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let y = 0; y < lh; y++) {
    for (let x = 0; x < lw; x++) {
      const o = (y * lw + x) * 4;
      const inBar = y < BAR || y >= lh - BAR;
      let v;
      if (inBar) {
        v = rnd() < 0.004 ? 8 + Math.round(rnd() * 34) : 0;
        const d = Math.min(Math.abs(y - BAR), Math.abs(y - (lh - BAR)));
        if (d < 14) v = Math.max(v, Math.round(((14 - d) / 14) * 26));
      } else {
        v = 60 + Math.round(rnd() * 180);
      }
      noisy[o] = v;
      noisy[o + 1] = inBar ? v : Math.min(255, v + 40);
      noisy[o + 2] = v;
      noisy[o + 3] = 255;
    }
  }
  await page.setInputFiles("#file", {
    name: "letterboxed.png",
    mimeType: "image/png",
    buffer: encodePng({ data: noisy, width: lw, height: lh }),
  });
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 20_000 });

  const autoActive = await page.getAttribute('.tolerance button[data-tolerance="auto"]', "aria-checked");
  eq(autoActive, "true", "Auto is the default strictness");

  for (const side of ["top", "bottom"]) {
    const got = Number(await page.inputValue(`#px-${side}`));
    Math.abs(got - BAR) <= 3
      ? ok(`noisy letterbox ${side} measured ${got}px (expected ~${BAR}) without touching strictness`)
      : bad(`noisy letterbox ${side} measured ${got}px, expected ~${BAR}`);
  }
  for (const side of ["left", "right"]) {
    const got = Number(await page.inputValue(`#px-${side}`));
    eq(got, 0, `noisy letterbox has no ${side} void`);
  }

  // --- Format selection ----------------------------------------------------
  // A PNG source on Auto must stay PNG: cropping only drops pixels, so there is
  // no reason to re-encode it lossily.
  await page.click('[data-format="jpeg"]');
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 10_000 });
  const [jpegDl] = await Promise.all([
    page.waitForEvent("download", { timeout: 15_000 }),
    page.click("#save"),
  ]);
  eq(jpegDl.suggestedFilename().endsWith(".jpg"), true, "JPEG format produces a .jpg file");

  await page.click('[data-format="auto"]');
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 10_000 });
  const [autoDl] = await Promise.all([
    page.waitForEvent("download", { timeout: 15_000 }),
    page.click("#save"),
  ]);
  eq(autoDl.suggestedFilename().endsWith(".png"), true, "Auto keeps a PNG source as PNG");

  // --- Copy to clipboard ---------------------------------------------------
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const copyVisible = await page.isVisible("#copy");
  copyVisible ? ok("Copy is offered for a single image") : bad("Copy button never appeared");
  if (copyVisible) {
    // Whatever image is loaded right now — read the expected size off the page
    // rather than assuming, since earlier sections swap the fixture.
    const shown = (await page.textContent("#summary")).match(/cropped\s+(\d+)\s*×\s*(\d+)/);
    const want = shown ? { w: Number(shown[1]), h: Number(shown[2]) } : null;

    await page.click("#copy");
    await page.waitForFunction(
      () => document.getElementById("save-hint").textContent.includes("Copied"),
      null,
      { timeout: 10_000 },
    );
    const copied = await page.evaluate(async () => {
      const items = await navigator.clipboard.read();
      const png = items.find((i) => i.types.includes("image/png"));
      if (!png) return null;
      const blob = await png.getType("image/png");
      const bmp = await createImageBitmap(blob);
      return { w: bmp.width, h: bmp.height, type: blob.type };
    });
    copied && want && copied.w === want.w && copied.h === want.h
      ? ok(`clipboard holds the cropped image (${copied.w} × ${copied.h})`)
      : bad(`clipboard image wrong: got ${JSON.stringify(copied)}, expected ${JSON.stringify(want)}`);
    // Even with JPEG selected a moment ago, the clipboard copy must be PNG —
    // it is the only bitmap type browsers reliably accept on write.
    copied && copied.type === "image/png"
      ? ok("clipboard copy is PNG regardless of the save format")
      : bad(`clipboard type was ${copied && copied.type}`);
  }

  // --- App interface mode ---------------------------------------------------
  // A feed screenshot: nothing in it is blank, so the void scan has nothing to
  // say. The picture is in the MIDDLE, with interface above it, interface below
  // it, and the next post already showing at the bottom edge.
  await page.click("#reset");
  await page.waitForFunction(() => document.getElementById("work").hidden, null, { timeout: 5000 });

  const fw = 800;
  const feedBands = [
    [320, "chrome"], // status bar, nav bar, username, caption
    [900, "picture"],
    [360, "chrome"], // likes, caption, date, next account row
    [300, "picture"], // the next post, running off the bottom edge
  ];
  const fh = feedBands.reduce((n, [h]) => n + h, 0);
  const feed = new Uint8ClampedArray(fw * fh * 4);
  let fy = 0;
  for (const [h, kind] of feedBands) {
    for (let y = fy; y < fy + h; y++) {
      for (let x = 0; x < fw; x++) {
        const o = (y * fw + x) * 4;
        let px;
        if (kind === "chrome") {
          // Flat #0C0F14 with sparse high-contrast glyphs on it. The text runs
          // are 24 rows deep on a 30-row pitch, like real lines of type — that
          // matters, because runs shorter than the void scan's 18-row grace
          // window let it walk straight through the band and call it blank.
          const inked = x > 40 && x < fw - 40 && y % 30 < 24 && (x * 7 + y * 13) % 97 < 11;
          px = inked ? [235, 236, 238] : [12, 15, 20];
        } else {
          px = [40 + ((x * 53 + y * 31) % 190), 30 + ((x * 17 + y * 7) % 200), 60 + ((x * 29 + y * 11) % 170)];
        }
        feed[o] = px[0];
        feed[o + 1] = px[1];
        feed[o + 2] = px[2];
        feed[o + 3] = 255;
      }
    }
    fy += h;
  }
  await page.setInputFiles("#file", {
    name: "feed.png",
    mimeType: "image/png",
    buffer: encodePng({ data: feed, width: fw, height: fh }),
  });
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 20_000 });

  // Blank-edges mode is still the default and correctly finds nothing here.
  eq(Number(await page.inputValue("#px-top")), 0, "blank-edges mode finds no void in a feed screenshot");
  eq(await page.isVisible("#offer"), true, "and offers the interface crop instead");

  await page.click("#offer-go");
  await page.waitForFunction(
    () => document.getElementById("panel-title").textContent.includes("interface"),
    null,
    { timeout: 5000 },
  );
  eq(Number(await page.inputValue("#px-top")), 320, "interface above the picture measured");
  eq(
    Number(await page.inputValue("#px-bottom")),
    660,
    "interface below it AND the next post trimmed — an edge scan cannot do this",
  );
  eq(await page.isVisible("#strictness"), false, "strictness is hidden — interface mode has no tolerance dial");
  eq(await page.isVisible("#offer"), false, "the offer goes away once taken");

  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 20_000 });
  const [feedDl] = await Promise.all([
    page.waitForEvent("download", { timeout: 15_000 }),
    page.click("#save"),
  ]);
  const feedPath = join(profile, "feed-out.png");
  await feedDl.saveAs(feedPath);
  const feedOut = decodePng(readFileSync(feedPath));
  eq(feedOut.width, 800, "saved interface crop width");
  eq(feedOut.height, 900, "saved interface crop height");
  // The proof: no row of the result is dominated by one colour the way an
  // interface row is.
  let flattest = 0;
  for (const y of [0, 1, feedOut.height - 2, feedOut.height - 1]) {
    const bins = new Map();
    for (let x = 0; x < feedOut.width; x++) {
      const o = (y * feedOut.width + x) * 4;
      const k = ((feedOut.data[o] >> 3) << 10) | ((feedOut.data[o + 1] >> 3) << 5) | (feedOut.data[o + 2] >> 3);
      bins.set(k, (bins.get(k) || 0) + 1);
    }
    flattest = Math.max(flattest, Math.max(...bins.values()) / feedOut.width);
  }
  flattest < 0.5
    ? ok("the interface bands are gone from the saved image")
    : bad(`a saved edge row is ${(flattest * 100).toFixed(0)}% one colour — interface survived the crop`);

  // --- Interface + edges ---------------------------------------------------
  // Same shape, but with the leftover a real batch showed: a few rows of
  // near-black between the band and the picture, flat enough for the void scan
  // to call it blank but not EVEN enough for the interface pass, which
  // therefore reads it as picture and keeps it. Invisible on a phone preview,
  // plainly there in the saved file.
  await page.click("#reset");
  await page.waitForFunction(() => document.getElementById("work").hidden, null, { timeout: 5000 });

  const LEFT_OVER = 8;
  const ovW = 800;
  const ovBands = [
    [300, "chrome"],
    [LEFT_OVER, "leftover"],
    [900, "picture"],
    [LEFT_OVER, "leftover"],
    [300, "chrome"],
  ];
  const ovH = ovBands.reduce((n, [h]) => n + h, 0);
  const shot = new Uint8ClampedArray(ovW * ovH * 4);
  let ovY = 0;
  for (const [h, kind] of ovBands) {
    for (let y = ovY; y < ovY + h; y++) {
      for (let x = 0; x < ovW; x++) {
        const o = (y * ovW + x) * 4;
        let px;
        if (kind === "chrome") {
          const inked = x > 40 && x < ovW - 40 && y % 30 < 24 && (x * 7 + y * 13) % 97 < 11;
          px = inked ? [235, 236, 238] : [12, 15, 20];
        } else if (kind === "leftover") {
          const d = ((x * 2654435761 + y * 40503) >>> 0) % 4;
          px = [12 + d, 15 + d, 20 + d];
        } else {
          px = [40 + ((x * 53 + y * 31) % 190), 30 + ((x * 17 + y * 7) % 200), 60 + ((x * 29 + y * 11) % 170)];
        }
        shot[o] = px[0];
        shot[o + 1] = px[1];
        shot[o + 2] = px[2];
        shot[o + 3] = 255;
      }
    }
    ovY += h;
  }
  await page.setInputFiles("#file", {
    name: "leftover.png",
    mimeType: "image/png",
    buffer: encodePng({ data: shot, width: ovW, height: ovH }),
  });
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 20_000 });

  await page.click('#work [data-mode="chrome"]');
  await page.waitForFunction(
    () => document.getElementById("panel-title").textContent === "App interface found",
    null,
    { timeout: 5000 },
  );
  eq(Number(await page.inputValue("#px-top")), 300, "interface mode stops at the band and keeps the leftover");

  await page.click('#work [data-mode="both"]');
  await page.waitForFunction(
    () => document.getElementById("panel-title").textContent.includes("edges"),
    null,
    { timeout: 5000 },
  );
  eq(Number(await page.inputValue("#px-top")), 300 + LEFT_OVER, "interface + edges takes the leftover too");
  eq(Number(await page.inputValue("#px-bottom")), 300 + LEFT_OVER, "on both ends");
  eq(await page.isVisible("#strictness"), true, "strictness is back — this mode's second stage is the void scan");

  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 20_000 });
  const [bothDl] = await Promise.all([
    page.waitForEvent("download", { timeout: 15_000 }),
    page.click("#save"),
  ]);
  const bothPath = join(profile, "both-out.png");
  await bothDl.saveAs(bothPath);
  const bothOut = decodePng(readFileSync(bothPath));
  eq(bothOut.height, 900, "saved size is the picture exactly, leftover and all");
  // The point of the whole mode: the first and last rows of the file are
  // picture, not a strip of near-black that looked like nothing on screen.
  let edgeFlat = 0;
  for (const y of [0, bothOut.height - 1]) {
    const bins = new Map();
    for (let x = 0; x < bothOut.width; x++) {
      const o = (y * bothOut.width + x) * 4;
      const k = ((bothOut.data[o] >> 3) << 10) | ((bothOut.data[o + 1] >> 3) << 5) | (bothOut.data[o + 2] >> 3);
      bins.set(k, (bins.get(k) || 0) + 1);
    }
    edgeFlat = Math.max(edgeFlat, Math.max(...bins.values()) / bothOut.width);
  }
  edgeFlat < 0.5
    ? ok("no near-black leftover survives on the saved edges")
    : bad(`a saved edge row is ${(edgeFlat * 100).toFixed(0)}% one colour — the leftover survived`);

  // Scoped to the editor: the batch panel carries its own copy of these pills.
  await page.click('#work [data-mode="void"]');
  await page.waitForFunction(
    () => !document.getElementById("panel-title").textContent.includes("interface"),
    null,
    { timeout: 5000 },
  );
  eq(await page.isVisible("#strictness"), true, "strictness comes back in blank-edges mode");

  // --- Batch mode ----------------------------------------------------------
  await page.click("#reset");
  await page.waitForFunction(() => document.getElementById("pick").hidden === false, null, { timeout: 5000 });

  const batchFixtures = [
    { name: "one.png", spec: { width: 300, height: 400, top: 60, bottom: 40 } },
    { name: "two.png", spec: { width: 300, height: 400, left: 25, right: 25 } },
    { name: "three.png", spec: { width: 300, height: 400 } }, // nothing to trim
  ];
  await page.setInputFiles(
    "#file",
    batchFixtures.map((f) => ({
      name: f.name,
      mimeType: "image/png",
      buffer: encodePng(makeImage(f.spec)),
    })),
  );
  await page.waitForFunction(() => document.getElementById("batch").hidden === false, null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 30_000 });
  ok("three images processed into the batch list");

  eq(await page.locator(".batch-row").count(), 3, "one row per image");
  const saveLabel = await page.textContent("#save");
  eq(saveLabel.trim(), "Save all 3", "Save button reflects the batch");
  eq(await page.isVisible("#copy"), false, "Copy is hidden for a batch");

  const rowText = await page.locator(".batch-row").nth(0).textContent();
  rowText.includes("300×400")
    ? ok("batch rows show original and cropped dimensions")
    : bad(`batch row text unexpected: ${rowText}`);

  // Excluding one image must drop it from the save set.
  await page.locator(".batch-use").nth(2).uncheck();
  await page.waitForFunction(
    () => document.getElementById("save").textContent.includes("Save all 2"),
    null,
    { timeout: 10_000 },
  );
  ok("unchecking an image removes it from the save set");

  // Downloads: two files, each cropped correctly.
  const downloads = [];
  page.on("download", (d) => downloads.push(d));
  await page.click("#save");
  const deadline = Date.now() + 20_000;
  while (downloads.length < 2 && Date.now() < deadline) await sleep(250);
  eq(downloads.length, 2, "batch save produced two files");
  if (downloads.length >= 2) {
    const sizes = [];
    for (const d of downloads) {
      const p = join(profile, d.suggestedFilename());
      await d.saveAs(p);
      const dec = decodePng(readFileSync(p));
      sizes.push(`${dec.width}x${dec.height}`);
    }
    sizes.includes("300x300") && sizes.includes("250x400")
      ? ok(`each batch file cropped independently (${sizes.join(", ")})`)
      : bad(`batch crop sizes wrong: ${sizes.join(", ")}`);
  }

  // Adjusting one image from the batch and coming back.
  await page.locator(".batch-tune").nth(0).click();
  await page.waitForFunction(() => document.getElementById("work").hidden === false, null, { timeout: 10_000 });
  eq(Number(await page.inputValue("#px-top")), 60, "Adjust opens that image's own measurements");
  await page.click("#back");
  await page.waitForFunction(() => document.getElementById("batch").hidden === false, null, { timeout: 10_000 });
  ok("Back returns to the batch list");

  // Start over must clear everything.
  await page.click("#reset");
  await page.waitForFunction(
    () => document.getElementById("work").hidden && document.getElementById("preview").width === 0,
    null,
    { timeout: 5000 },
  );
  ok("Start over clears the loaded image and releases the canvas");

  // --- Batch: one crop for all ---------------------------------------------
  // Detection gets one image right and another wrong, so you set the crop once
  // and copy it everywhere. Three same-size shots get the identical pixel crop;
  // a fourth at double the size gets it in proportion.
  const sameFixtures = [
    { name: "a.png", spec: { width: 300, height: 400, top: 60, bottom: 40 } }, // detected 300x300
    { name: "b.png", spec: { width: 300, height: 400, left: 25, right: 25 } }, // detected 250x400
    { name: "c.png", spec: { width: 300, height: 400 } }, // detected: nothing
    { name: "d.png", spec: { width: 600, height: 800, top: 120 } }, // detected 600x680
  ];
  await page.setInputFiles(
    "#file",
    sameFixtures.map((f) => ({ name: f.name, mimeType: "image/png", buffer: encodePng(makeImage(f.spec)) })),
  );
  await page.waitForFunction(() => document.getElementById("batch").hidden === false, null, { timeout: 20_000 });
  await page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 30_000 });
  const batchDims = () => page.locator(".batch-dims").allTextContents();
  eq(await page.isVisible("#batch-same"), true, "the batch list offers one crop for all");
  eq(await page.isVisible("#batch-shared"), false, "no shared-crop notice before one is applied");

  await page.click("#batch-same");
  await page.waitForFunction(() => document.getElementById("work").hidden === false, null, { timeout: 10_000 });
  eq(Number(await page.inputValue("#px-top")), 60, "it opens the first image with its detected crop");
  eq(
    (await page.textContent("#apply-all-go")).trim(),
    "Use this crop on all 4 images",
    "the editor offers to apply this crop to the whole batch",
  );
  (await page.textContent("#apply-all-note")).includes("1 of the other 3 is a different size")
    ? ok("the editor says which images will be scaled rather than matched in pixels")
    : bad(`apply-all note unexpected: ${await page.textContent("#apply-all-note")}`);

  await page.fill("#px-top", "50");
  await page.fill("#px-bottom", "30");
  await page.fill("#px-left", "10");
  await page.fill("#px-right", "20");
  await page.waitForFunction(
    () => document.getElementById("summary").textContent.includes("270 × 320"),
    null,
    { timeout: 5000 },
  );
  // Clicked from inside the page so the check runs in the same task: the list
  // has to be locked before the thumbnail redraw yields for the first time, or
  // an Adjust tapped during it gets the list drawn back over its editor.
  const lockedDuringRedraw = await page.evaluate(() => {
    document.getElementById("apply-all-go").click();
    return document.getElementById("batch").inert;
  });
  eq(lockedDuringRedraw, true, "the list can't be tapped while its thumbnails redraw");
  await page.waitForFunction(
    () =>
      document.getElementById("batch").hidden === false &&
      document.getElementById("progress").hidden &&
      !document.getElementById("batch-shared").hidden,
    null,
    { timeout: 20_000 },
  );
  ok("applying goes back to the list and says the crop is shared");
  (await page.textContent("#batch-shared-text")).includes("a.png")
    ? ok("the notice names the image the crop came from")
    : bad(`shared notice unexpected: ${await page.textContent("#batch-shared-text")}`);

  const sharedDims = await batchDims();
  const want = ["300×400 → 270×320", "300×400 → 270×320", "300×400 → 270×320", "600×800 → 540×640"];
  sharedDims.every((t, i) => t.startsWith(want[i]))
    ? ok("every row shows the same crop, the double-size image in proportion")
    : bad(`rows after applying: ${JSON.stringify(sharedDims)}`);

  // Thumbnails show the cropped result, so they have to follow the new crop.
  // 270x320 fits the 320px thumbnail box as-is; 540x640 halves to the same.
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll(".batch-thumb")].every(
        (img) => img.complete && img.naturalWidth === 270 && img.naturalHeight === 320,
      ),
    null,
    { timeout: 10_000 },
  ).then(
    () => ok("every thumbnail was redrawn with the shared crop"),
    () => bad("thumbnails still show the old crops"),
  );

  await page.waitForFunction(
    () => document.getElementById("save").textContent.includes("Save all 4") && !document.getElementById("save").disabled,
    null,
    { timeout: 20_000 },
  );
  const sharedDownloads = [];
  const collectShared = (d) => sharedDownloads.push(d);
  page.on("download", collectShared);
  await page.click("#save");
  const sharedDeadline = Date.now() + 20_000;
  while (sharedDownloads.length < 4 && Date.now() < sharedDeadline) await sleep(250);
  page.off("download", collectShared);
  eq(sharedDownloads.length, 4, "saving the shared crop produced four files");
  const savedSizes = [];
  for (const d of sharedDownloads) {
    const p = join(profile, `shared-${d.suggestedFilename()}`);
    await d.saveAs(p);
    const dec = decodePng(readFileSync(p));
    savedSizes.push(`${d.suggestedFilename()}=${dec.width}x${dec.height}`);
  }
  savedSizes.sort();
  const wantSizes = ["a-cropped.png=270x320", "b-cropped.png=270x320", "c-cropped.png=270x320", "d-cropped.png=540x640"];
  JSON.stringify(savedSizes) === JSON.stringify(wantSizes)
    ? ok(`saved files all carry the shared crop (${savedSizes.join(", ")})`)
    : bad(`saved sizes wrong: ${savedSizes.join(", ")}`);

  await page.click("#batch-undo");
  await page.waitForFunction(
    () => document.getElementById("batch-shared").hidden && document.getElementById("progress").hidden,
    null,
    { timeout: 20_000 },
  );
  // Undo takes back the copying, not the edit: a.png keeps the crop that was
  // typed into it, and the other three get their detected crops back.
  const undoneDims = await batchDims();
  const wantUndone = ["300×400 → 270×320", "300×400 → 250×400", "300×400 · nothing to trim", "600×800 → 600×680"];
  undoneDims.every((t, i) => t.startsWith(wantUndone[i]))
    ? ok("Undo puts the other images' own crops back and keeps the edited one")
    : bad(`rows after undo: ${JSON.stringify(undoneDims)}`);

  // Adjusting a single image has to redraw its thumbnail too. It used to keep
  // the old one until the mode changed.
  await page.locator(".batch-tune").nth(1).click();
  await page.waitForFunction(() => document.getElementById("work").hidden === false, null, { timeout: 10_000 });
  await page.fill("#px-top", "100");
  await page.waitForFunction(
    () => document.getElementById("summary").textContent.includes("250 × 300"),
    null,
    { timeout: 5000 },
  );
  await page.click("#back");
  await page.waitForFunction(
    () => {
      const img = document.querySelectorAll(".batch-thumb")[1];
      return document.getElementById("batch").hidden === false && img && img.complete && img.naturalHeight === 300;
    },
    null,
    { timeout: 10_000 },
  ).then(
    () => ok("an adjusted image's thumbnail follows its new crop"),
    () => bad("the adjusted image kept its old thumbnail"),
  );
  eq(await page.evaluate(() => document.getElementById("batch").inert), false, "the list is usable again afterwards");

  // Start over while a redraw is still running. The redraw used to finish by
  // drawing the (now empty) list back on screen over the picker.
  await page.evaluate(() => {
    document.querySelector('#batch [data-mode="chrome"]').click();
    document.getElementById("reset").click();
  });
  await sleep(1500);
  const afterReset = await page.evaluate(() => ({
    batch: document.getElementById("batch").hidden,
    pick: document.getElementById("pick").hidden,
    progress: document.getElementById("progress").hidden,
    inert: document.getElementById("batch").inert,
  }));
  afterReset.batch && !afterReset.pick && afterReset.progress && !afterReset.inert
    ? ok("Start over during a redraw stays on the picker")
    : bad(`Start over during a redraw left: ${JSON.stringify(afterReset)}`);

  // --- Saving only what is on screen (audit F2, F3, F8, F10) ---------------
  const cdp = await context.newCDPSession(page);
  const collect = async (expected, timeout = 30_000) => {
    const got = [];
    const onDownload = (d) => got.push(d);
    page.on("download", onDownload);
    await page.evaluate(() => document.getElementById("save").click());
    const deadline = Date.now() + timeout;
    while (got.length < expected && Date.now() < deadline) await sleep(100);
    await sleep(500);
    page.off("download", onDownload);
    const out = [];
    for (const d of got) {
      const p = join(profile, `race-${d.suggestedFilename()}`);
      await d.saveAs(p);
      out.push({ name: d.suggestedFilename(), png: decodePng(readFileSync(p)) });
    }
    return out;
  };
  const saveReady = () =>
    page.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 60_000 });

  // F2: a mode switch in the list must take Save away until the files match it.
  // Blank edges crops these to 1200x2000; App interface finds nothing in them.
  await page.setInputFiles(
    "#file",
    [0, 1, 2, 3].map((i) => ({
      name: `bars-${i}.png`,
      mimeType: "image/png",
      buffer: encodePng(makeImage({ width: 1200, height: 2600, top: 300, bottom: 300 })),
    })),
  );
  await page.waitForSelector("#batch:not([hidden])", { timeout: 60_000 });
  // The mode outlives Start over, and the step above left it on App interface.
  await page.evaluate(() => document.querySelector('#batch [data-mode="void"]').click());
  await page.waitForSelector("#progress[hidden]", { state: "attached", timeout: 60_000 });
  await saveReady();
  eq(
    await page.textContent(".batch-row .batch-dims"),
    "1200×2600 → 1200×2000 · 23.1% off",
    "Blank edges crops the barred images before the switch",
  );
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });
  const duringSwitch = await page.evaluate(() => {
    document.querySelector('#batch [data-mode="chrome"]').click();
    const redrawing = !document.getElementById("progress").hidden;
    const enabled = !document.getElementById("save").disabled;
    document.getElementById("save").click();
    return { redrawing, enabled };
  });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  duringSwitch.redrawing && !duringSwitch.enabled
    ? ok("Save is unavailable while a mode switch redraws the list")
    : bad(`during the redraw: ${JSON.stringify(duringSwitch)}`);
  await page.waitForSelector("#progress[hidden]", { state: "attached", timeout: 60_000 });
  await saveReady();
  const switched = await collect(4);
  const switchedSizes = switched.map((f) => `${f.png.width}x${f.png.height}`);
  switched.length === 4 && switchedSizes.every((s) => s === "1200x2600")
    ? ok("files saved after a mode switch carry the new mode's crop")
    : bad(`saved after the switch: ${switchedSizes.join(", ")}`);
  await page.click('#batch [data-mode="void"]');
  await page.waitForSelector("#progress[hidden]", { state: "attached", timeout: 60_000 });

  // F3: Adjust on a big red image, then at once on a small blue one. The big
  // decode lands last; it must not end up under the small image's name.
  await page.click("#reset");
  await page.setInputFiles("#file", [
    {
      name: "A-big-red.png",
      mimeType: "image/png",
      buffer: encodePng(makeImage({ width: 3000, height: 3000, top: 100, content: [200, 40, 60, 255] })),
    },
    {
      name: "B-small-blue.png",
      mimeType: "image/png",
      buffer: encodePng(makeImage({ width: 200, height: 300, top: 20, bottom: 20, content: [40, 60, 200, 255] })),
    },
  ]);
  await page.waitForSelector("#batch:not([hidden])", { timeout: 60_000 });
  await saveReady();
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await page.evaluate(() => {
    const tunes = document.querySelectorAll(".batch-tune");
    tunes[0].click();
    tunes[1].click();
  });
  await sleep(4000);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  await page.waitForSelector("#work:not([hidden])", { timeout: 30_000 });
  await sleep(500);
  await saveReady();
  const preview = await page.evaluate(() => {
    const c = document.getElementById("preview");
    return [...c.getContext("2d").getImageData(c.width >> 1, c.height >> 1, 1, 1).data];
  });
  preview[2] > preview[0] + 60
    ? ok("the editor shows the image tapped last")
    : bad(`preview centre is ${preview.join(",")} — the other image`);
  const opened = await collect(1);
  const blue = (f) => {
    const { data, width, height } = f.png;
    if (!data) return null;
    const o = ((height >> 1) * width + (width >> 1)) * 4;
    return data[o + 2] > data[o] + 60;
  };
  opened.length === 1 && opened[0].name.startsWith("B-") && opened[0].png.width === 200 && blue(opened[0]) !== false
    ? ok(`two quick Adjust taps save the right pixels (${opened[0].name}, ${opened[0].png.width}x${opened[0].png.height})`)
    : bad(`saved after two quick Adjust taps: ${opened.map((f) => `${f.name} ${f.png.width}x${f.png.height} blue=${blue(f)}`).join(", ")}`);

  // F8: a file that can't be read is reported where it can be seen.
  await page.click("#reset");
  await page.setInputFiles("#file", [
    { name: "ok-1.png", mimeType: "image/png", buffer: encodePng(makeImage({ width: 200, height: 300, top: 20 })) },
    { name: "ok-2.png", mimeType: "image/png", buffer: encodePng(makeImage({ width: 200, height: 300, top: 30 })) },
    { name: "broken.png", mimeType: "image/png", buffer: Buffer.from("not a png") },
  ]);
  await page.waitForSelector("#batch:not([hidden])", { timeout: 60_000 });
  const skipped = await page.evaluate(() => {
    const e = document.getElementById("pick-error");
    return { text: e.textContent, shown: e.getClientRects().length > 0 };
  });
  skipped.shown && skipped.text.includes("1 of 3")
    ? ok(`an unreadable file in a batch is reported on screen ("${skipped.text}")`)
    : bad(`skipped-file message: ${JSON.stringify(skipped)}`);
  await page.click("#reset");

  // --- Medium findings (audit F6, F7, F9) -----------------------------------
  const small = (name, top) => ({
    name,
    mimeType: "image/png",
    buffer: encodePng(makeImage({ width: 200, height: 300, top })),
  });

  // F9: Start over while "Add more" is still measuring has to stay on the picker.
  await page.setInputFiles("#file", [small("first.png", 20), small("second.png", 30)]);
  await page.waitForSelector("#batch:not([hidden])", { timeout: 60_000 });
  await saveReady();
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await page.setInputFiles(
    "#file",
    ["third.png", "fourth.png", "fifth.png"].map((name) => ({
      name,
      mimeType: "image/png",
      buffer: encodePng(makeImage({ width: 1500, height: 2500, top: 100 })),
    })),
  );
  await page.waitForSelector("#progress:not([hidden])");
  await page.click("#reset");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  let leaked = null;
  const leakDeadline = Date.now() + 8000;
  while (!leaked && Date.now() < leakDeadline) {
    const s = await page.evaluate(() => ({
      batch: !document.getElementById("batch").hidden,
      work: !document.getElementById("work").hidden,
      output: !document.getElementById("output").hidden,
    }));
    if (s.batch || s.work || s.output) leaked = s;
    else await sleep(250);
  }
  !leaked && (await page.isVisible("#pick"))
    ? ok("Start over during Add more stays on the picker once the files finish measuring")
    : bad(`after Start over during Add more: ${JSON.stringify(leaked)}`);

  // F7: a mode switch made in one image's editor leaves another image's
  // hand-set crop alone, and tapping the selected mode resets an edited image.
  await page.setInputFiles("#file", [small("edited.png", 20), small("other.png", 30)]);
  await page.waitForSelector("#batch:not([hidden])", { timeout: 60_000 });
  await saveReady();
  const firstRow = () => page.textContent(".batch-row:nth-child(1) .batch-dims");
  const backToList = async () => {
    await page.click("#back");
    await page.waitForSelector("#batch:not([hidden])");
    await page.waitForSelector("#progress[hidden]", { state: "attached", timeout: 20_000 });
    await sleep(300);
  };
  await page.click(".batch-row:nth-child(1) .batch-tune");
  await page.waitForSelector("#work:not([hidden])");
  await page.fill("#px-top", "7");
  await page.fill("#px-left", "15");
  await backToList();
  const editedRow = await firstRow();
  editedRow.includes("185×293") && editedRow.includes("your crop")
    ? ok(`a hand-set crop is marked in the list ("${editedRow}")`)
    : bad(`row after editing: "${editedRow}"`);
  await page.click(".batch-row:nth-child(2) .batch-tune");
  await page.waitForSelector("#work:not([hidden])");
  const modeBefore = await page.getAttribute('#work [data-mode][aria-checked="true"]', "data-mode");
  const elsewhere = modeBefore === "chrome" ? "void" : "chrome";
  await page.click(`#work [data-mode="${elsewhere}"]`);
  await page.click(`#work [data-mode="${modeBefore}"]`);
  await backToList();
  const keptRow = await firstRow();
  keptRow.includes("185×293")
    ? ok("switching mode while editing another image keeps a hand-set crop")
    : bad(`hand-set crop after a mode switch elsewhere: "${keptRow}"`);
  await page.click(".batch-row:nth-child(1) .batch-tune");
  await page.waitForSelector("#work:not([hidden])");
  await page.click(`#work [data-mode="${modeBefore}"]`);
  eq(await page.inputValue("#px-top"), "20", "tapping the selected mode puts an edited image back on its detected crop");
  await page.click("#reset");

  // F6: Safari cannot encode WebP. Two simulations, each changing only what
  // Safari changes: (a) canvas.toBlob("image/webp") silently returns PNG, so
  // the file must be named for the PNG it is; (b) the encoder is missing
  // outright (toDataURL probe too), so Auto must choose JPEG for a WebP photo.
  const webpCase = async (label, patchProbe) => {
    const ctx = await browser.newContext({ acceptDownloads: true });
    await ctx.addInitScript((probe) => {
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
        return toBlob.call(this, cb, type === "image/webp" ? "image/png" : type, q);
      };
      if (probe) {
        const toDataURL = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.toDataURL = function (type, q) {
          return toDataURL.call(this, type === "image/webp" ? "image/png" : type, q);
        };
      }
    }, patchProbe);
    const p2 = await ctx.newPage();
    p2.on("pageerror", (e) => pageErrors.push(`[${label}] ${e}`));
    await p2.goto(BASE + "/", { waitUntil: "load" });
    await p2.evaluate(async () => {
      const c = new OffscreenCanvas(300, 400);
      const g = c.getContext("2d");
      g.fillStyle = "#000";
      g.fillRect(0, 0, 300, 400);
      g.fillStyle = "#c8283c";
      g.fillRect(0, 60, 300, 280);
      const blob = await c.convertToBlob({ type: "image/webp", quality: 0.9 });
      const dt = new DataTransfer();
      dt.items.add(new File([blob], "photo.webp", { type: "image/webp" }));
      const input = document.getElementById("file");
      input.files = dt.files;
      input.dispatchEvent(new Event("change"));
    });
    await p2.waitForSelector("#work:not([hidden])", { timeout: 20_000 });
    await p2.waitForFunction(() => !document.getElementById("save").disabled, null, { timeout: 20_000 });
    const note = await p2.textContent("#format-note");
    const [download] = await Promise.all([p2.waitForEvent("download"), p2.click("#save")]);
    const path = join(profile, `webp-${label}-${download.suggestedFilename()}`);
    await download.saveAs(path);
    const magic = readFileSync(path).subarray(0, 4).toString("hex");
    const format = magic === "89504e47" ? "png" : magic.startsWith("ffd8") ? "jpg" : magic === "52494646" ? "webp" : magic;
    await ctx.close();
    return { name: download.suggestedFilename(), format, note };
  };
  const silent = await webpCase("silent-png", false);
  silent.name.endsWith(`.${silent.format}`)
    ? ok(`a WebP the encoder quietly turns into PNG is named for what it is (${silent.name})`)
    : bad(`name ${silent.name} on ${silent.format} bytes`);
  const missing = await webpCase("no-webp", true);
  missing.name === "photo-cropped.jpg" && missing.format === "jpg" && missing.note.includes("JPEG")
    ? ok("without a WebP encoder, Auto saves a WebP photo as JPEG and says so")
    : bad(`no WebP encoder: ${JSON.stringify(missing)}`);

  // --- Low findings (audit F11-F18) ------------------------------------------
  const setRadio = (selector) => page.evaluate((sel) => document.querySelector(sel).click(), selector);

  // F11: a dark-mode app screenshot is not called a straightened photo.
  await page.setInputFiles("#file", {
    name: "IMG_7229.jpeg",
    mimeType: "image/jpeg",
    buffer: readFileSync(join(ROOT, "debug-images", "IMG_7229.jpeg")),
  });
  await page.waitForSelector("#work:not([hidden])", { timeout: 30_000 });
  await setRadio('#work [data-mode="void"]');
  await setRadio('#strictness [data-tolerance="auto"]');
  await saveReady();
  const darkMode = await page.evaluate(() => ({
    warning: document.getElementById("warning").hidden ? "" : document.getElementById("warning").textContent,
    offer: !document.getElementById("offer").hidden,
  }));
  !darkMode.warning.includes("straightened") && darkMode.offer
    ? ok("a dark-mode app screenshot gets the offer to trim to its picture, not the rotated-photo warning")
    : bad(`dark-mode screenshot: ${JSON.stringify(darkMode)}`);
  await page.click("#reset");

  // F12: the highlighted strictness is the one an opened image's numbers use.
  // The second image's near-black bars are noisy: Exact finds nothing in them,
  // Auto finds 100px.
  const jitter = (x, y, amp) => {
    let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b);
    h ^= h >>> 16;
    h = Math.imul(h, 0x7feb352d);
    h ^= h >>> 15;
    return ((h >>> 0) % (2 * amp + 1)) - amp;
  };
  const noisyBar = (x, y) => {
    const v = 12 + jitter(x, y, 8);
    return [v, v, v, 255];
  };
  const busy = (x, y) => [40 + ((x * 53 + y * 31) % 180), 30 + ((x * 17 + y * 7) % 200), 60 + ((x * 29) % 170), 255];
  await page.setInputFiles("#file", [
    small("clean.png", 50),
    { name: "noisy.png", mimeType: "image/png", buffer: encodePng(rows(300, [[100, noisyBar], [300, busy], [100, noisyBar]])) },
  ]);
  await page.waitForSelector("#batch:not([hidden])", { timeout: 60_000 });
  await page.click(".batch-row:nth-child(1) .batch-tune");
  await page.waitForSelector("#work:not([hidden])");
  await page.click('#strictness [data-tolerance="0"]');
  await backToList();
  await page.click(".batch-row:nth-child(2) .batch-tune");
  await page.waitForSelector("#work:not([hidden])");
  const opened2 = await page.evaluate(() => ({
    selected: document.querySelector('#strictness [aria-checked="true"]').textContent,
    top: document.getElementById("px-top").value,
  }));
  opened2.selected === "Exact" && opened2.top === "0"
    ? ok("an image opened under Exact is measured with Exact (top 0 in noisy bars)")
    : bad(`opened under Exact: ${JSON.stringify(opened2)}`);
  await page.click('#strictness [data-tolerance="auto"]');
  await page.click("#reset");

  // F13: JPEG asked for, a transparent edge brought back into the crop: it stays PNG.
  await page.setInputFiles("#file", {
    name: "clear-top.png",
    mimeType: "image/png",
    buffer: encodePng(makeImage({ width: 300, height: 400, top: 40, band: [0, 0, 0, 0], content: [200, 40, 60, 255] })),
  });
  await page.waitForSelector("#work:not([hidden])");
  await page.click('[data-format="jpeg"]');
  await page.uncheck("#use-top");
  await saveReady();
  const clearNote = await page.textContent("#format-note");
  const [clearDl] = await Promise.all([page.waitForEvent("download"), page.click("#save")]);
  const clearPath = join(profile, `clear-${clearDl.suggestedFilename()}`);
  await clearDl.saveAs(clearPath);
  const clearBytes = readFileSync(clearPath);
  const clearPng = clearBytes.subarray(0, 4).toString("hex") === "89504e47" ? decodePng(clearBytes) : null;
  clearDl.suggestedFilename() === "clear-top-cropped.png" && clearPng?.height === 400 && clearNote.includes("transparent")
    ? ok("JPEG with a transparent edge back in the crop saves as PNG and says why")
    : bad(`transparent edge with JPEG: ${clearDl.suggestedFilename()} ${clearPng ? "PNG" : "not PNG"}, note "${clearNote}"`);
  await page.click('[data-format="auto"]');
  await page.click("#reset");

  // F14 + F16: an unticked row stays dimmed after the list re-renders, and a
  // file dropped on the list is added.
  await page.setInputFiles("#file", [small("a.png", 20), small("b.png", 30), small("c.png", 40)]);
  await page.waitForSelector("#batch:not([hidden])", { timeout: 60_000 });
  await saveReady();
  await page.click(".batch-row:nth-child(1) .batch-use");
  await page.click(".batch-row:nth-child(2) .batch-tune");
  await page.waitForSelector("#work:not([hidden])");
  await backToList();
  eq(
    await page.evaluate(() => document.querySelector(".batch-row").classList.contains("is-excluded")),
    true,
    "an unticked row is still dimmed after the list re-renders",
  );
  await page.evaluate((bytes) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(bytes)], "dropped.png", { type: "image/png" }));
    document.getElementById("batch-list").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, [...encodePng(makeImage({ width: 200, height: 300, top: 10 }))]);
  await page
    .waitForFunction(() => document.querySelectorAll(".batch-row").length === 4, null, { timeout: 20_000 })
    .then(
      () => ok("a file dropped on the batch list is added"),
      () => bad("a file dropped on the batch list was ignored"),
    );

  // F17 (keyboard): each radio group is one Tab stop, and arrows move within it.
  await page.click(".batch-row:nth-child(2) .batch-tune");
  await page.waitForSelector("#work:not([hidden])");
  const modeNow = await page.getAttribute('#work [data-mode][aria-checked="true"]', "data-mode");
  await page.focus(`#work [data-mode="${modeNow}"]`);
  await page.keyboard.press("ArrowRight");
  const keyed = await page.evaluate(() => ({
    focused: document.activeElement.dataset.mode,
    checked: document.querySelector('#work [data-mode][aria-checked="true"]').dataset.mode,
    stops: [...document.querySelectorAll("#work [role=radio]")].filter((b) => b.tabIndex >= 0).length,
  }));
  keyed.focused !== modeNow && keyed.checked === keyed.focused && keyed.stops === 2
    ? ok("arrow keys move within a radio group, one Tab stop per group")
    : bad(`radio keyboard: ${JSON.stringify(keyed)} (was ${modeNow})`);
  await setRadio(`#work [data-mode="${modeNow}"]`);
  await page.click("#reset");

  // F15: unticking one image re-encodes nothing; every other file is reused.
  {
    const ctx = await browser.newContext({ acceptDownloads: true });
    await ctx.addInitScript(() => {
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      window.__encodes = 0;
      HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
        if (this.width > 400) window.__encodes++;
        return toBlob.call(this, cb, type, q);
      };
    });
    const p3 = await ctx.newPage();
    p3.on("pageerror", (e) => pageErrors.push(`[reencode] ${e}`));
    await p3.goto(BASE + "/", { waitUntil: "load" });
    await p3.setInputFiles(
      "#file",
      [0, 1, 2, 3, 4, 5].map((i) => ({
        name: `full-${i}.png`,
        mimeType: "image/png",
        buffer: encodePng(makeImage({ width: 1000, height: 1600, top: 60, bottom: 90 })),
      })),
    );
    await p3.waitForFunction(() => document.getElementById("save").textContent === "Save all 6", null, { timeout: 60_000 });
    await p3.evaluate(() => (window.__encodes = 0));
    await p3.click(".batch-row:nth-child(6) .batch-use");
    await p3.waitForFunction(
      () => document.getElementById("save").textContent === "Save all 5" && !document.getElementById("save").disabled,
      null,
      { timeout: 60_000 },
    );
    eq(await p3.evaluate(() => window.__encodes), 0, "unticking one image re-encodes none of the others");
    await ctx.close();
  }

  // F17 (touch): on a phone, every control's tap target is at least 44px.
  {
    const ctx = await browser.newContext({ ...devices["iPhone 13"] });
    const p4 = await ctx.newPage();
    p4.on("pageerror", (e) => pageErrors.push(`[touch] ${e}`));
    await p4.goto(BASE + "/", { waitUntil: "load" });
    await p4.setInputFiles("#file", [small("t1.png", 20), small("t2.png", 30)]);
    await p4.waitForSelector("#batch:not([hidden])", { timeout: 60_000 });
    await p4.click(".batch-row:nth-child(1) .batch-tune");
    await p4.waitForSelector("#work:not([hidden])");
    const tooSmall = await p4.evaluate(() => {
      const out = [];
      for (const elm of document.querySelectorAll("button, input:not(.visually-hidden), .side-name")) {
        const target = elm.closest("label.hit") || elm;
        const r = target.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (r.height < 44 || r.width < 44) {
          if (r.height < 44) out.push(`${elm.className || elm.id || elm.tagName} ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      return { coarse: matchMedia("(pointer: coarse)").matches, out };
    });
    tooSmall.coarse && tooSmall.out.length === 0
      ? ok("on a phone every control's tap target is at least 44px tall")
      : bad(`small tap targets: ${JSON.stringify(tooSmall)}`);
    await ctx.close();
  }

  // F18: the home-screen icons are opaque PNGs at the sizes they claim.
  {
    const icon = await fetch(BASE + "/apple-touch-icon.png");
    const iconPng = decodePng(Buffer.from(await icon.arrayBuffer()));
    eq(`${icon.headers.get("content-type")} ${iconPng.width}x${iconPng.height}`, "image/png 180x180", "apple-touch-icon is a 180px PNG");
    const manifest = await (await fetch(BASE + "/manifest.webmanifest")).json();
    const sizes = [];
    for (const i of manifest.icons) {
      const r = await fetch(BASE + i.src);
      const bytes = Buffer.from(await r.arrayBuffer());
      const d = bytes.subarray(0, 4).toString("hex") === "89504e47" ? decodePng(bytes) : { width: "?", height: "?" };
      sizes.push(`${i.purpose}:${r.status}:${i.type}:${d.width}x${d.height}=${i.sizes}`);
    }
    sizes.every((x) => /:200:image\/png:(\d+)x\1=\1x\1$/.test(x)) && !JSON.stringify(manifest.icons).includes(".svg")
      ? ok(`manifest icons are PNGs at their declared sizes (${sizes.join(", ")})`)
      : bad(`manifest icons: ${sizes.join(", ")}`);
  }

  if (pageErrors.length) {
    bad(`page logged errors: ${pageErrors.join(" | ")}`);
  } else {
    ok("no console or page errors");
  }
} catch (err) {
  bad(`harness error: ${err && err.stack ? err.stack : err}`);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) {
    server.kill("SIGTERM");
    await sleep(500);
    server.kill("SIGKILL");
  }
  rmSync(profile, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll end-to-end checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
