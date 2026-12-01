// Audit repro: can the default "Blank edges" auto sweep crop a whole image away?
//
//   node docs/audit/repro/auto-sweep.mjs
//
// detectVoidsAuto() picks each side's answer independently from ten runs at
// different tolerances. On an image with no strong edges anywhere, the high
// tolerances read EVERY row as blank, so one side's plateau can be "the whole
// image" while blankImage stays false (the low tolerances did see content).
// cropRect() then clamps that to a one-pixel strip.

import { detectVoids, detectVoidsAuto, detectChrome, detectChromeThenEdges } from "../../../public/detect.js";

// Deterministic per-pixel noise, so the run is reproducible.
function noise(x, y, amp) {
  const h = Math.imul(x * 374761393 + y * 668265263, 1274126177) >>> 0;
  return ((h >>> 8) % (2 * amp + 1)) - amp;
}

function image(width, height, paint) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      const o = (y * width + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = 255;
    }
  }
  return { data, width, height };
}

const cases = {
  // Overcast sky / fog: a slow vertical gradient with sensor noise and a soft,
  // low-contrast subject (a hill) in the lower half.
  fog: image(600, 800, (x, y) => {
    const hill = y > 520 + 40 * Math.sin(x / 60) ? -22 : 0;
    const v = 200 - y / 20 + hill + noise(x, y, 5);
    return [v, v + 2, v + 6];
  }),
  // A night shot: almost black, noisy, with a dim lit window in the middle.
  night: image(600, 800, (x, y) => {
    const lit = x > 260 && x < 340 && y > 360 && y < 440 ? 30 : 0;
    const v = 14 + lit + noise(x, y, 6);
    return [v, v, v + 3];
  }),
  // A plain wall with a light switch: the classic "photo of nothing much".
  wall: image(600, 800, (x, y) => {
    const sw = x > 280 && x < 320 && y > 380 && y < 440 ? -25 : 0;
    const v = 228 - x / 40 + sw + noise(x, y, 3);
    return [v, v - 3, v - 10];
  }),
};

const TOLS = [0, 4, 8, 16, 24, 32, 40, 48, 64, 80];

for (const [name, img] of Object.entries(cases)) {
  console.log(`\n${name} (${img.width}x${img.height})`);
  const sweep = TOLS.map((t) => detectVoids(img, { tolerance: t }));
  for (const side of ["top", "bottom", "left", "right"]) {
    console.log(`  sweep ${side.padEnd(6)} ${sweep.map((r) => String(r[side]).padStart(4)).join("")}`);
  }
  console.log(`  sweep blankImage   ${sweep.map((r) => (r.blankImage ? "   Y" : "   n")).join("")}`);
  const auto = detectVoidsAuto(img);
  console.log(
    `  AUTO  top=${auto.top} bottom=${auto.bottom} left=${auto.left} right=${auto.right}` +
      `  crop=${auto.crop.width}x${auto.crop.height}  blankImage=${auto.blankImage} hasVoid=${auto.hasVoid}`,
  );
  const c = detectChrome(img);
  const b = detectChromeThenEdges(img);
  console.log(`  chrome crop=${c.crop.width}x${c.crop.height}   both crop=${b.crop.width}x${b.crop.height}`);
}
