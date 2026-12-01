// Audit repro: does the strictness control change the INTERFACE stage of
// "Interface + edges"?
//
//   NODE_PATH=/opt/node22/lib/node_modules node docs/audit/repro/strictness-leak.mjs debug-images/*.* debug-images/yt-screenshots/*
//
// The README and app.js say strictness applies to the edge pass only. But
// app.js calls detectChromeThenEdges(pixels, { tolerance }) and that function
// hands the same options object to detectChrome(), which spreads it over
// CHROME_DEFAULTS — so Exact/Normal/Loose (0/12/32) replace the interface
// detector's own per-pixel tolerance of 10.
//
// This prints, per image: the interface stage on its own at its default, then
// the interface stage as "Interface + edges" actually runs it at each
// strictness, and the final crop at each strictness.

import { basename } from "node:path";
import { decodeAll } from "../../../scripts/decode.mjs";
import { detectChrome, detectChromeThenEdges } from "../../../public/detect.js";

const files = process.argv.slice(2);
const fmt = (r) => `${r.top}/${r.bottom}/${r.left}/${r.right}`;
let changed = 0;
let total = 0;

for (const img of await decodeAll(files)) {
  if (img.error) continue;
  total++;
  const base = detectChrome(img);
  const parts = [];
  let differs = false;
  for (const [label, tol] of [["Exact", 0], ["Normal", 12], ["Loose", 32]]) {
    const stage = detectChrome(img, { tolerance: tol });
    const both = detectChromeThenEdges(img, { tolerance: tol });
    if (fmt(stage) !== fmt(base)) differs = true;
    parts.push(`${label}: interface ${fmt(stage)} -> final ${both.crop.width}x${both.crop.height}`);
  }
  if (differs) changed++;
  console.log(
    `${basename(img.file).padEnd(14)} interface@default ${fmt(base).padEnd(18)} ${differs ? "CHANGED " : "same    "} ${parts.join(" | ")}`,
  );
}
console.log(`\ninterface stage changed by strictness on ${changed} of ${total} images`);
