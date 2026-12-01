// Screenshot Cropper — UI wiring.
//
// The whole pipeline is local: File -> ImageBitmap -> canvas pixels ->
// detectVoids() -> crop canvas -> Blob -> share sheet / clipboard. There is no
// fetch() in this file, and the Content-Security-Policy the Worker sends
// (connect-src 'none') means there could not be one.
//
// One image and many images run the same path: state.items always holds the
// list, and a single item just opens straight into the editor.

import {
  detectVoids,
  detectVoidsAuto,
  detectChrome,
  detectChromeThenEdges,
  cropRect,
  transferTrim,
} from "./detect.js";
import {
  MAX_PIXELS,
  canCopyImages,
  canEncodeWebP,
  canShareFiles,
  copyImage,
  decodeImage,
  downloadFile,
  encodeCrop,
  formatBytes,
  hasTransparency,
  makeThumb,
  outputName,
  outputType,
  readPixels,
  rectHasAlpha,
  releaseSource,
  sourceSize,
} from "./pipeline.js";

const SIDES = ["top", "bottom", "left", "right"];
const LABELS = { top: "Top", bottom: "Bottom", left: "Left", right: "Right" };

const el = {
  pick: document.getElementById("pick"),
  file: document.getElementById("file"),
  pickError: document.getElementById("pick-error"),
  progress: document.getElementById("progress"),
  progressText: document.getElementById("progress-text"),
  progressBar: document.getElementById("progress-bar"),
  batch: document.getElementById("batch"),
  batchTitle: document.getElementById("batch-title"),
  batchList: document.getElementById("batch-list"),
  batchSummary: document.getElementById("batch-summary"),
  batchAdd: document.getElementById("batch-add"),
  batchShared: document.getElementById("batch-shared"),
  batchSharedText: document.getElementById("batch-shared-text"),
  batchUndo: document.getElementById("batch-undo"),
  batchSame: document.getElementById("batch-same"),
  applyAll: document.getElementById("apply-all"),
  applyAllGo: document.getElementById("apply-all-go"),
  applyAllNote: document.getElementById("apply-all-note"),
  work: document.getElementById("work"),
  back: document.getElementById("back"),
  preview: document.getElementById("preview"),
  sides: document.getElementById("sides"),
  summary: document.getElementById("summary"),
  warning: document.getElementById("warning"),
  output: document.getElementById("output"),
  formatNote: document.getElementById("format-note"),
  save: document.getElementById("save"),
  copy: document.getElementById("copy"),
  reset: document.getElementById("reset"),
  saveHint: document.getElementById("save-hint"),
  rowTemplate: document.getElementById("side-row"),
  batchTemplate: document.getElementById("batch-row"),
  panelTitle: document.getElementById("panel-title"),
  strictness: document.getElementById("strictness"),
  offer: document.getElementById("offer"),
  offerText: document.getElementById("offer-text"),
  offerGo: document.getElementById("offer-go"),
  tolerance: document.querySelectorAll("[data-tolerance]"),
  mode: document.querySelectorAll("[data-mode]"),
  format: document.querySelectorAll("[data-format]"),
  bands: {},
};
for (const side of SIDES) el.bands[side] = document.querySelector(`.band-${side}`);

const state = {
  items: [], // { file, name, width, height, detections, detection, trim, use, outFile, thumbUrl, include, error }
  editing: null, // index into items, or null when showing the batch list
  open: null, // { source, imageData } for the item being edited
  tolerance: "auto",
  // "void"   — blank bands at the edges (the original behaviour)
  // "chrome" — the app interface around a picture, which is not blank at all
  mode: "void",
  format: "auto",
  buildId: 0,
  // Bumped by every thumbnail redraw and by anything that replaces the list,
  // so a redraw still running can tell it has been overtaken.
  thumbRun: 0,
  // Bumped by every editor open and close. An open whose decode lands after
  // its ticket was superseded drops out instead of installing its bitmap.
  openTicket: 0,
  // Bumped by Start over. A load still measuring files from before it stops
  // at its next await instead of drawing them back over the picker.
  session: 0,
  // Set while one image's crop has been copied onto the whole batch:
  // { source: the item it came from, undo: every item's trim/use from before }.
  // Anything that re-runs detection across the batch (a mode switch, adding
  // images) drops it, since the snapshot would then restore stale numbers.
  shared: null,
};

// Wording that differs between the two detectors, kept in one place so the
// heading, the batch summary and the empty states cannot drift apart.
const MODE_COPY = {
  void: { title: "Blank space found", noun: "blank space", empty: "no blank edge" },
  chrome: { title: "App interface found", noun: "interface", empty: "no interface" },
  both: { title: "Interface and edges found", noun: "interface", empty: "nothing to trim" },
};

const isBatch = () => state.items.length > 1;
const current = () => (state.editing === null ? null : state.items[state.editing]);

// ---------------------------------------------------------------- side widgets

const rows = {};
for (const side of SIDES) {
  const node = el.rowTemplate.content.firstElementChild.cloneNode(true);
  const row = {
    root: node,
    use: node.querySelector(".side-use"),
    name: node.querySelector(".side-name"),
    px: node.querySelector(".side-px"),
    pct: node.querySelector(".side-pct"),
    swatch: node.querySelector(".side-swatch"),
    color: node.querySelector(".side-color"),
    extend: node.querySelector(".side-extend"),
  };
  row.use.id = `use-${side}`;
  row.px.id = `px-${side}`;
  row.name.setAttribute("for", `use-${side}`);
  row.name.textContent = LABELS[side];
  row.px.setAttribute("aria-label", `${LABELS[side]} trim in pixels`);

  row.use.addEventListener("change", () => {
    const item = current();
    if (!item) return;
    item.use[side] = row.use.checked;
    item.edited = true;
    refresh();
  });
  row.px.addEventListener("input", () => {
    const item = current();
    if (!item) return;
    const n = Math.max(0, Math.round(Number(row.px.value) || 0));
    item.trim[side] = n;
    // Typing a number is intent to crop that side; typing zero is intent not to.
    item.use[side] = n > 0;
    item.edited = true;
    row.use.checked = item.use[side];
    refresh();
  });
  row.extend.addEventListener("click", () => {
    const item = current();
    if (!item) return;
    item.trim[side] += Number(row.extend.dataset.extra || 0);
    item.use[side] = true;
    item.edited = true;
    row.extend.hidden = true;
    refresh();
  });

  rows[side] = row;
  el.sides.append(node);
}

// -------------------------------------------------------------------- loading

// Loads run one at a time, in the order they were asked for: a paste that lands
// while a pick is still being measured waits its turn instead of interleaving
// with it. Each load belongs to the session it was asked for in, and Start over
// ends that session — a load still running used to carry on, and finished by
// drawing the files it had left back on screen under the picker.
let loading = Promise.resolve();

function addFiles(fileList) {
  // Copied now: the input's FileList can change before this load's turn.
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith("image/"));
  if (!files.length) {
    showPickError("No image files there. Pick a PNG, JPEG, or HEIC screenshot.");
    return loading;
  }
  const session = state.session;
  loading = loading
    .then(() => (session === state.session ? loadFiles(files, session) : undefined))
    .catch(() => {});
  return loading;
}

async function loadFiles(files, session) {
  hidePickError();
  closeEditor();
  el.pick.hidden = true;
  el.progress.hidden = false;

  // New images arrive with their own detected crop, so "the same crop on every
  // image" stops being true — and its undo snapshot does not cover them.
  state.shared = null;
  state.thumbRun++;
  // Locked while it loads, as during a thumbnail redraw: an Adjust or a mode
  // switch tapped now would be drawn over by the list this load ends on.
  el.batch.inert = true;

  let failures = 0;
  for (let i = 0; i < files.length; i++) {
    el.progressText.textContent =
      files.length > 1 ? `Measuring ${i + 1} of ${files.length}…` : "Measuring…";
    el.progressBar.style.width = `${Math.round((i / files.length) * 100)}%`;
    // Yield so the progress line actually paints between images.
    await new Promise((r) => setTimeout(r, 0));
    if (session !== state.session) return;
    const item = await processFile(files[i]);
    if (session !== state.session) {
      if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
      return;
    }
    if (item.error) failures++;
    state.items.push(item);
  }

  el.batch.inert = false;
  el.progress.hidden = true;
  el.progressBar.style.width = "0%";
  if (failures) {
    showPickError(
      failures === files.length
        ? "None of those could be read. If they're HEIC photos, try exporting as JPEG first."
        : `${failures} of ${files.length} couldn't be read and were skipped.`,
    );
  }
  state.items = state.items.filter((it) => !it.error);
  if (!state.items.length) {
    el.pick.hidden = false;
    return;
  }

  if (state.items.length === 1) {
    await openEditor(0);
    if (session !== state.session) return;
  } else {
    showBatch();
  }
  el.output.hidden = false;
  scheduleBuild();
}

/** Decode, measure, crop and encode one file, holding on to as little as possible. */
async function processFile(file) {
  const item = {
    file,
    name: file.name || "screenshot",
    width: 0,
    height: 0,
    detections: null,
    detection: null,
    trim: { top: 0, bottom: 0, left: 0, right: 0 },
    use: { top: false, bottom: false, left: false, right: false },
    transparent: false,
    outFile: null,
    thumbUrl: null,
    // The crop rectangle this thumbnail was rendered for. It shows the CROPPED
    // result, so it goes stale whenever the crop does — a mode switch, an edit
    // in the editor, or one crop applied to the whole batch.
    thumbKey: null,
    // Set by any hand edit (a typed number, a ticked side, "+N px more") and
    // cleared whenever detection is applied to this image again. A mode switch
    // leaves edited images alone; see setMode().
    edited: false,
    // The strictness this image was measured with. Opening it under another
    // one re-measures it, so the highlighted strictness is always the one the
    // numbers came from.
    tolerance: "auto",
    include: true,
    error: null,
  };

  let source = null;
  try {
    source = await decodeImage(file);
    const { width, height } = sourceSize(source);
    if (!width || !height) throw new Error("no dimensions");
    item.width = width;
    item.height = height;

    const pixels = readPixels(source, width, height);
    // Both detectors run now, while the pixels are decoded and in hand. Each is
    // cheap next to the decode, and having both means switching modes is
    // instant and — more usefully — that the app can tell you when the mode you
    // are in found nothing but the other one would have.
    item.detections = {
      void: measureWith(pixels),
      chrome: detectChrome(pixels),
      both: measureBoth(pixels),
    };
    item.tolerance = state.tolerance;
    applyDetection(item);
    item.transparent = hasTransparency(pixels, item.detection.crop);
    const rect = rectFor(item);
    item.thumbUrl = await makeThumb(source, rect);
    item.thumbKey = rectKey(rect);
  } catch {
    item.error = "unreadable";
  } finally {
    // Crucially, the decoded bitmap and its pixel buffer are released per image.
    // Holding twenty 4MP ImageDatas would be ~320MB and would kill a phone tab.
    releaseSource(source);
  }
  return item;
}

// Both of these consume the strictness setting — the void scan directly, and
// the combined pass for its edge stage. The interface detector does not.
function remeasure(item, pixels) {
  item.detections.void = measureWith(pixels);
  item.detections.both = measureBoth(pixels);
  item.tolerance = state.tolerance;
}

function measureWith(pixels) {
  return state.tolerance === "auto"
    ? detectVoidsAuto(pixels)
    : detectVoids(pixels, { tolerance: state.tolerance });
}

// Interface first, then blank edges inside that crop. Strictness applies to the
// edge pass, which is why it stays visible in this mode.
function measureBoth(pixels) {
  return state.tolerance === "auto"
    ? detectChromeThenEdges(pixels)
    : detectChromeThenEdges(pixels, { tolerance: state.tolerance });
}

/** Point an item at the active detector's result and reset its trim to match. */
function applyDetection(item, { keepEdits = false } = {}) {
  if (!item.detections) return;
  item.detection = item.detections[state.mode];
  // The detection (colours, warnings) always follows the mode; a hand-edited
  // crop is only replaced when asked for.
  if (keepEdits && item.edited) return;
  item.edited = false;
  for (const side of SIDES) {
    item.trim[side] = item.detection[side];
    item.use[side] = item.detection[side] > 0;
  }
}

// --------------------------------------------------------------------- editor

async function openEditor(index) {
  closeEditor();
  // closeEditor() just bumped the ticket. Anything that opens or closes the
  // editor before this decode lands bumps it again, and this open then drops
  // out. Without that, two quick Adjust taps let the slower decode land last
  // and replace the open bitmap under the other image's crop, which then
  // encoded image A's pixels under image B's name.
  const ticket = state.openTicket;
  const item = state.items[index];

  let source = null;
  try {
    source = await decodeImage(item.file);
    if (ticket !== state.openTicket) {
      releaseSource(source);
      return;
    }
    state.open = { source, imageData: readPixels(source, item.width, item.height) };
  } catch {
    releaseSource(source);
    if (ticket !== state.openTicket) return;
    // Nothing is marked as being edited, so the list and Save stay as they
    // were; previously Save quietly narrowed to this one image.
    showPickError("That image could not be re-opened for editing.");
    return;
  }

  // Only now is this the image being edited — after its pixels are in hand.
  state.editing = index;
  // Measured under a different strictness than the one highlighted: bring it
  // in line, keeping a crop set by hand. Opening an image used to show, say,
  // "Exact" highlighted beside numbers that came from Auto.
  if (item.detections && item.tolerance !== state.tolerance) {
    remeasure(item, state.open.imageData);
    applyDetection(item, { keepEdits: true });
  }
  hidePickError();
  el.batch.hidden = true;
  el.work.hidden = false;
  el.back.hidden = !isBatch();
  drawPreview();
  refresh();
}

function closeEditor() {
  state.openTicket++;
  if (state.open) {
    releaseSource(state.open.source);
    state.open = null;
  }
  state.editing = null;
  el.preview.width = el.preview.height = 0;
}

function backToBatch() {
  closeEditor();
  el.work.hidden = true;
  showBatch();
  scheduleBuild();
}

function drawPreview() {
  const item = current();
  if (!item || !state.open) return;
  // Draw at display scale rather than natural size: a 12 MP photo does not need
  // a 12 MP canvas sitting in the DOM. The band overlays are positioned in
  // percentages, so they line up at any scale.
  const scale = Math.min(1, 1400 / Math.max(item.width, item.height));
  const w = Math.max(1, Math.round(item.width * scale));
  const h = Math.max(1, Math.round(item.height * scale));
  el.preview.width = w;
  el.preview.height = h;
  const ctx = el.preview.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(state.open.source, 0, 0, w, h);
}

function effective(item, side) {
  return item.use[side] ? item.trim[side] : 0;
}

function rectFor(item) {
  return cropRect(
    { width: item.width, height: item.height },
    {
      top: effective(item, "top"),
      bottom: effective(item, "bottom"),
      left: effective(item, "left"),
      right: effective(item, "right"),
    },
  );
}

const rectKey = (r) => `${r.x},${r.y},${r.width},${r.height}`;

/** The trims actually in force on an item: an unticked side counts as 0. */
function effectiveTrim(item) {
  const trim = {};
  for (const side of SIDES) trim[side] = effective(item, side);
  return trim;
}

function refresh() {
  const item = current();
  if (!item || !item.detection) return;
  const det = item.detection;

  for (const side of SIDES) {
    const row = rows[side];
    const info = det.sides[side];
    const px = item.trim[side];

    row.use.checked = item.use[side];
    if (document.activeElement !== row.px) row.px.value = String(px);
    row.px.max = String(side === "top" || side === "bottom" ? item.height : item.width);
    const total = side === "top" || side === "bottom" ? item.height : item.width;
    row.pct.textContent = px > 0 ? `${((px / total) * 100).toFixed(1)}%` : "—";
    row.root.classList.toggle("is-empty", px === 0);

    if (info.hex) {
      row.swatch.hidden = false;
      row.swatch.style.background = info.alpha === 0 ? "transparent" : info.hex;
      row.color.textContent = info.name ? `${info.hex} ${info.name}` : info.hex;
    } else {
      row.swatch.hidden = true;
      row.color.textContent = px > 0 ? "manual" : MODE_COPY[state.mode].empty;
    }

    // Offer the next solid band only while the auto value is untouched —
    // otherwise the offer no longer matches what the number says.
    const canExtend = info.nextPx > 0 && px === det[side] && px > 0;
    row.extend.hidden = !canExtend;
    if (canExtend) {
      row.extend.dataset.extra = String(info.nextPx);
      row.extend.textContent = `+${info.nextPx} px more`;
    }
  }

  for (const side of SIDES) {
    const band = el.bands[side];
    const px = effective(item, side);
    const vertical = side === "top" || side === "bottom";
    const pct = ((px / (vertical ? item.height : item.width)) * 100).toFixed(4) + "%";
    band.hidden = px === 0;
    band.querySelector("span").textContent = `${px} px`;
    if (vertical) {
      band.style.height = pct;
    } else {
      band.style.width = pct;
      band.style.top = ((effective(item, "top") / item.height) * 100).toFixed(4) + "%";
      band.style.bottom = ((effective(item, "bottom") / item.height) * 100).toFixed(4) + "%";
    }
  }

  const rect = rectFor(item);
  const removed = 1 - (rect.width * rect.height) / (item.width * item.height);
  const anyTrim = SIDES.some((s) => effective(item, s) > 0);
  el.summary.innerHTML = anyTrim
    ? `Original <b>${item.width} × ${item.height}</b> → cropped <b>${rect.width} × ${rect.height}</b> · ` +
      `<b>${(removed * 100).toFixed(1)}%</b> removed`
    : `Original <b>${item.width} × ${item.height}</b> · nothing selected to trim`;

  if (det.allChrome) {
    // A settings page, a chat, a wall of text. There is nothing in it to crop
    // TO, which is a different answer from "this already fills the frame".
    showWarning(
      "This is nearly all interface — there's no picture in it big enough to crop to. " +
        "Try <b>Blank edges</b> instead, or type your own numbers.",
    );
  } else if (det.blankImage) {
    showWarning("This image is blank edge to edge, so there's nothing to crop out of it.");
  } else if (det.rotated && !(item.detections.chrome && item.detections.chrome.hasVoid)) {
    // Straightened photos have blank *triangles* in the corners, so no whole row
    // or column is blank and there is no rectangle to trim. Four zeroes and
    // "no blank edge" reads like a failure, so explain the actual shape.
    //
    // A dark-mode app screenshot has flat black corners too, and used to get
    // this warning. If the interface detector found a picture in it, it is a
    // screenshot, not a straightened photo; the offer below points at the crop.
    showWarning(
      "This looks like a straightened or rotated photo — the blank areas are triangles in the corners, " +
        "not bands along the edges, so there's no rectangle to trim off. You can still type in your own numbers to crop it manually.",
    );
  } else if (!det.hasVoid && state.mode === "chrome") {
    showWarning(
      "No app interface found around a picture here. That's the right answer for an ordinary photo — " +
        "try <b>Blank edges</b>, or type your own numbers.",
    );
  } else if (!det.hasVoid) {
    showWarning(
      state.tolerance === "auto"
        ? "No blank edges found — this image looks like it already fills the frame. You can still type in your own numbers."
        : "No blank edges found at this strictness. Switch back to <b>Auto</b>, or type the numbers yourself.",
    );
  } else if (item.width * item.height > MAX_PIXELS) {
    showWarning(
      `That's a ${((item.width * item.height) / 1e6).toFixed(1)} megapixel image. Some phone browsers cap canvas size near 16 MP, so if the saved file looks wrong, shrink it first.`,
    );
  } else {
    el.warning.hidden = true;
  }

  updateOffer(item);
  updateApplyAll(item);
  scheduleBuild();
}

// Only offered in an editor opened from a batch: the whole point is to copy
// this image's crop onto the others, and a single image has no others.
function updateApplyAll(item) {
  el.applyAll.hidden = !isBatch();
  if (el.applyAll.hidden) return;
  const others = state.items.filter((other) => other !== item);
  const resized = others.filter((other) => other.width !== item.width || other.height !== item.height).length;
  el.applyAllGo.textContent = `Use this crop on all ${state.items.length} images`;
  el.applyAllNote.textContent = resized
    ? `${resized} of the other ${others.length} ${resized === 1 ? "is" : "are"} a different size, so ` +
      `${resized === 1 ? "it gets" : "they get"} the same crop in proportion rather than in pixels.`
    : "";
}

/** Copy the open image's crop onto every image in the batch, then go back to the list. */
function applyToAll() {
  const source = current();
  if (!source || !isBatch()) return;
  const trim = effectiveTrim(source);
  const from = { width: source.width, height: source.height };
  const undo = state.items.map((item) => ({ item, trim: { ...item.trim }, use: { ...item.use }, edited: item.edited }));

  for (const item of state.items) {
    if (item === source) continue;
    const moved = transferTrim(trim, from, { width: item.width, height: item.height });
    for (const side of SIDES) {
      item.trim[side] = moved[side];
      item.use[side] = moved[side] > 0;
    }
    item.edited = false;
  }
  state.shared = { source, undo };
  backToBatch();
  // The button sat at the bottom of the editor; land on the list and its
  // confirmation instead of wherever that scroll position falls in it.
  el.batch.scrollIntoView({ block: "start" });
}

function undoShared() {
  if (!state.shared) return;
  for (const { item, trim, use, edited } of state.shared.undo) {
    Object.assign(item.trim, trim);
    Object.assign(item.use, use);
    item.edited = edited;
  }
  state.shared = null;
  showBatch();
  scheduleBuild();
}

// Point at the other detector when it would take substantially more off.
//
// Keyed on how much more, not on "this mode found nothing", because the near
// miss is the case that matters. One of the two screenshots this was built from
// has a 64px black strip above its status bar: the void scan dutifully finds
// it, reports a 2% trim, and never mentions that the picture in the middle is a
// 42% trim away. "Found nothing" would not have fired there.
const OFFER_GAIN = 0.1;

// The offer only ever points at the biggest alternative, so with three modes it
// picks whichever of the other two would remove most. "Interface + edges" is a
// superset of "app interface" by construction, so this never nags you to switch
// between those two over a handful of pixels — the gain threshold sees to that.
const OFFER_COPY = {
  void: ["There's blank space around the edges", "Trim the blank edges"],
  chrome: ["There's a picture inside the interface", "Trim to the picture"],
  both: ["There's a picture inside the interface, with blank space still around it", "Trim to the picture"],
};

function updateOffer(item) {
  const area = item.width * item.height;
  const mine = rectFor(item);
  const mineArea = mine.width * mine.height;

  let bestMode = null;
  let bestGain = 0;
  for (const mode of Object.keys(OFFER_COPY)) {
    if (mode === state.mode) continue;
    const other = item.detections && item.detections[mode];
    if (!other) continue;
    const gain = (mineArea - other.crop.width * other.crop.height) / area;
    if (gain > bestGain) {
      bestGain = gain;
      bestMode = mode;
    }
  }

  el.offer.hidden = bestGain < OFFER_GAIN;
  if (el.offer.hidden) return;
  const other = item.detections[bestMode];
  const size = `${other.crop.width} × ${other.crop.height}`;
  const now = `${mine.width} × ${mine.height}`;
  const [lead, action] = OFFER_COPY[bestMode];
  el.offerText.textContent = `${lead} — trimming it leaves ${size} instead of ${now}.`;
  el.offerGo.textContent = action;
  el.offerGo.dataset.go = bestMode;
}

// ----------------------------------------------------------------- batch view

function showBatch() {
  el.batch.hidden = false;
  el.work.hidden = true;
  // Thumbnails built for a different crop have to be rebuilt from the files
  // before the list means anything. refreshThumbs() calls back in here.
  if (state.items.some(thumbIsStale)) {
    refreshThumbs();
    return;
  }
  el.batchTitle.textContent = `${state.items.length} images`;
  el.batchList.replaceChildren();

  state.items.forEach((item, index) => {
    const node = el.batchTemplate.content.firstElementChild.cloneNode(true);
    const use = node.querySelector(".batch-use");
    const thumb = node.querySelector(".batch-thumb");
    const name = node.querySelector(".batch-name");
    const dims = node.querySelector(".batch-dims");
    const tune = node.querySelector(".batch-tune");

    use.checked = item.include;
    node.classList.toggle("is-excluded", !item.include);
    use.id = `include-${index}`;
    use.setAttribute("aria-label", `Include ${item.name}`);
    if (item.thumbUrl) thumb.src = item.thumbUrl;
    name.textContent = item.name;

    const rect = rectFor(item);
    const removed = 1 - (rect.width * rect.height) / (item.width * item.height);
    dims.textContent =
      removed > 0
        ? `${item.width}×${item.height} → ${rect.width}×${rect.height} · ${(removed * 100).toFixed(1)}% off`
        : `${item.width}×${item.height} · nothing to trim`;
    if (item.edited) dims.textContent += " · your crop";
    node.classList.toggle("is-untrimmed", removed <= 0);

    use.addEventListener("change", () => {
      item.include = use.checked;
      node.classList.toggle("is-excluded", !item.include);
      updateBatchSummary();
      scheduleBuild();
    });
    tune.addEventListener("click", () => openEditor(index));

    el.batchList.append(node);
  });

  updateBatchSummary();

  el.batchShared.hidden = !state.shared;
  if (state.shared) {
    el.batchSharedText.textContent = `Every image now has the crop from ${state.shared.source.name}.`;
  }
}

function thumbIsStale(item) {
  return item.thumbKey !== rectKey(rectFor(item));
}

// Opens the editor on the image to set the crop on. If a crop is already shared,
// that is the image it came from, so you pick up where you left off.
function openSharedEditor() {
  const shared = state.shared ? state.items.indexOf(state.shared.source) : -1;
  const firstIncluded = state.items.findIndex((item) => item.include);
  const index = shared >= 0 ? shared : Math.max(0, firstIncluded);
  openEditor(index);
}

function updateBatchSummary() {
  const included = state.items.filter((i) => i.include);
  const trimmed = included.filter((i) => SIDES.some((s) => effective(i, s) > 0));
  el.batchSummary.innerHTML =
    `<b>${included.length}</b> of ${state.items.length} selected · ` +
    `<b>${trimmed.length}</b> had ${MODE_COPY[state.mode].noun} to remove`;
}

function showWarning(html) {
  el.warning.innerHTML = html;
  el.warning.hidden = false;
}

function showPickError(msg) {
  el.pickError.textContent = msg;
  el.pickError.hidden = false;
}

function hidePickError() {
  el.pickError.hidden = true;
}

// ----------------------------------------------------------- building the files

let buildTimer = null;

// Anything that changes what Save would write calls this first. It disables
// Save and Copy and retires any build in flight, so a build that finishes late
// cannot re-enable Save holding files made for the previous crop. A mode switch
// in the batch list used to leave Save enabled through the whole thumbnail
// redraw, and tapping it saved every image with the old mode's crop.
function invalidateBuild() {
  state.buildId++;
  clearTimeout(buildTimer);
  el.save.disabled = true;
  el.copy.disabled = true;
}

function scheduleBuild() {
  invalidateBuild();
  buildTimer = setTimeout(build, 140);
}

// What an encoded file was made from. Save refuses a file whose key no longer
// matches its item, as a backstop for any path that changes a crop without
// invalidating the build.
function outKey(item) {
  return `${rectKey(rectFor(item))}|${typeFor(item)}`;
}

// Would transparency change the output type? Only when the type chosen
// without it is not PNG, and only for sources that can carry alpha at all.
function alphaMatters(item) {
  if (item.file.type === "image/jpeg") return false;
  return outputType(item.file.type, state.format, false, canEncodeWebP()) !== "image/png";
}

function typeFor(item) {
  return outputType(item.file.type, state.format, item.transparent, canEncodeWebP());
}

// Cropped files are built ahead of the tap, not inside the Save handler.
// iOS Safari only honours navigator.share() while the tap's transient
// activation is alive, and canvas.toBlob() is asynchronous — awaiting it inside
// the click handler loses the activation and the share sheet silently never
// opens.
async function build() {
  const id = ++state.buildId;
  const targets = state.editing !== null ? [current()] : state.items.filter((i) => i.include);
  if (!targets.length) {
    el.saveHint.textContent = "Nothing selected.";
    return;
  }

  let bytes = 0;
  for (const item of targets) {
    // Already encoded for this exact crop and output type: keep it. Unticking
    // one image in a batch used to re-decode and re-encode every other one.
    if (item.outFile && item.outKey === outKey(item)) {
      bytes += item.outFile.size;
      continue;
    }
    const open = Boolean(state.open && current() === item);
    let source = null;
    try {
      // Re-decode rather than caching every bitmap; the encode is the slow part
      // and this keeps peak memory to one image at a time.
      source = open ? state.open.source : await decodeImage(item.file);
      if (id !== state.buildId) return;
      const rect = rectFor(item);
      // Transparency picks JPEG vs PNG, so it is measured for the crop actually
      // being written. It used to be measured once, for the DETECTED crop — which
      // had already removed a transparent border — so unticking that side with
      // JPEG chosen filled the border white without a word.
      if (alphaMatters(item)) {
        item.transparent = open ? hasTransparency(state.open.imageData, rect) : rectHasAlpha(source, rect);
      }
      const type = typeFor(item);
      const key = outKey(item);
      const blob = await encodeCrop(source, rect, type);
      if (id !== state.buildId) return; // superseded by a newer build
      if (!blob) throw new Error("encode failed");
      // Named from what the encoder actually produced, not what was asked
      // for: a browser that can't encode a type returns PNG without saying so.
      item.outFile = new File([blob], outputName(item.name, blob.type), { type: blob.type });
      item.outKey = key;
      bytes += blob.size;
    } catch {
      item.outFile = null;
    } finally {
      if (!open) releaseSource(source);
    }
  }
  if (id !== state.buildId) return;

  const files = targets.map((i) => i.outFile).filter(Boolean);
  if (!files.length) {
    el.saveHint.textContent = "This browser couldn't encode the cropped image.";
    return;
  }

  el.save.disabled = false;
  el.save.textContent = files.length > 1 ? `Save all ${files.length}` : "Save";
  // Copying is inherently one image, so it only appears for a single target.
  el.copy.hidden = !(canCopyImages() && files.length === 1);
  el.copy.disabled = false;

  const shareable = canShareFiles(files);
  el.saveHint.textContent = shareable
    ? `${formatBytes(bytes)} · Save opens the share sheet — pick “Save Image” or “Save to Files”.`
    : `${formatBytes(bytes)} · Save downloads ${files.length > 1 ? "the files" : "the cropped image"}.`;
  updateFormatNote(targets);
}

function updateFormatNote(targets) {
  const sample = targets[0];
  const type = typeFor(sample);
  const label = type === "image/jpeg" ? "JPEG" : type === "image/webp" ? "WebP" : "PNG";
  const transparent = targets.some((i) => i.transparent);

  if (state.format === "auto") {
    el.formatNote.innerHTML =
      `Matching each original — this one saves as <b>${label}</b>. ` +
      (type === "image/png"
        ? "Cropping only drops pixels, so a PNG screenshot stays pixel-for-pixel identical."
        : "The source is already a compressed photo; re-wrapping it as PNG would not recover quality, only add size.");
  } else if (state.format === "jpeg" && transparent) {
    el.formatNote.innerHTML =
      "Some of these have transparent edges, so they'll stay <b>PNG</b> — JPEG has no transparency and would fill those areas in.";
  } else if (state.format === "jpeg") {
    el.formatNote.innerHTML = "Smaller files, and re-encoding adds one generation of loss.";
  } else {
    el.formatNote.innerHTML =
      "Lossless. A PNG screenshot stays identical; a photo will be noticeably larger than the original.";
  }
}

// --------------------------------------------------------------------- actions

el.save.addEventListener("click", async () => {
  const targets = state.editing !== null ? [current()] : state.items.filter((i) => i.include);
  const files = targets.map((i) => i.outFile).filter(Boolean);
  if (!files.length) return;
  // Synchronous on purpose: nothing may be awaited before share() (see build()).
  if (targets.some((i) => i.outFile && i.outKey !== outKey(i))) {
    el.saveHint.textContent = "The crop just changed — updating the files. Tap Save again in a moment.";
    scheduleBuild();
    return;
  }

  if (canShareFiles(files)) {
    try {
      // Called synchronously in the handler — see the note on build().
      await navigator.share({ files });
      el.saveHint.textContent = "Sent to the share sheet.";
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return; // user dismissed the sheet
      // Anything else (a browser that claims canShare but refuses) falls back.
    }
  }
  for (const file of files) downloadFile(file);
  el.saveHint.textContent = files.length > 1 ? `Downloaded ${files.length} files.` : "Downloaded.";
});

el.copy.addEventListener("click", async () => {
  const item = state.editing !== null ? current() : state.items.find((i) => i.include);
  if (!item) return;
  try {
    // Clipboard bitmaps are PNG-only across browsers, so re-encode if the save
    // format is JPEG. The promise is handed straight to ClipboardItem so Safari
    // keeps the tap's activation — see copyImage().
    const png =
      item.outFile && item.outFile.type === "image/png" && item.outKey === outKey(item)
        ? Promise.resolve(item.outFile)
        : (async () => {
            const source = await decodeImage(item.file);
            const blob = await encodeCrop(source, rectFor(item), "image/png");
            releaseSource(source);
            return blob;
          })();
    await copyImage(png);
    el.saveHint.textContent = "Copied — paste it anywhere.";
  } catch {
    el.saveHint.textContent = "This browser wouldn't let the page copy an image.";
  }
});

el.reset.addEventListener("click", () => {
  clearAll();
  el.file.value = "";
  el.file.focus();
});

el.back.addEventListener("click", backToBatch);
el.batchAdd.addEventListener("click", () => el.file.click());
el.batchSame.addEventListener("click", openSharedEditor);
el.batchUndo.addEventListener("click", undoShared);
el.applyAllGo.addEventListener("click", applyToAll);

function clearAll() {
  state.session++;
  closeEditor();
  state.buildId++;
  state.thumbRun++;
  el.batch.inert = false;
  clearTimeout(buildTimer);
  for (const item of state.items) {
    if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
  }
  state.items = [];
  state.shared = null;
  el.batchShared.hidden = true;
  el.applyAll.hidden = true;
  el.batchList.replaceChildren();
  el.work.hidden = true;
  el.batch.hidden = true;
  el.output.hidden = true;
  el.progress.hidden = true;
  el.pick.hidden = false;
  el.save.disabled = true;
  el.save.textContent = "Save";
  el.copy.hidden = true;
  el.warning.hidden = true;
  el.offer.hidden = true;
  el.saveHint.textContent = "";
  hidePickError();
}

el.file.addEventListener("change", () => {
  if (el.file.files.length) addFiles(el.file.files);
});

for (const button of el.tolerance) {
  button.addEventListener("click", async () => {
    const raw = button.dataset.tolerance;
    state.tolerance = raw === "auto" ? "auto" : Number(raw);
    for (const other of el.tolerance) other.setAttribute("aria-checked", String(other === button));
    syncRadios();
    // Only the open image is re-measured; other images catch up when they are
    // opened (see openEditor).
    const item = current();
    if (item && state.open) {
      invalidateBuild();
      remeasure(item, state.open.imageData);
      applyDetection(item);
      refresh();
    }
  });
}

// Strictness is a property of the void scan — it sweeps tolerances looking for
// a flat band. Interface detection has no such dial (it keys off how much of a
// line is one colour and whether there is writing on it), so the control is
// hidden rather than left there doing nothing. It comes BACK for interface +
// edges, because that mode's second stage is the void scan.
function setMode(mode) {
  if (state.mode === mode) {
    // Tapping the mode that is already selected, in the editor, puts this
    // image back on that mode's detected crop: the way back from a hand edit,
    // now that a mode switch no longer overwrites one.
    const item = current();
    if (item && item.edited) {
      invalidateBuild();
      applyDetection(item);
      refresh();
    }
    return;
  }
  state.mode = mode;
  for (const button of el.mode) {
    button.setAttribute("aria-checked", String(button.dataset.mode === mode));
  }
  syncRadios();
  el.panelTitle.textContent = MODE_COPY[mode].title;
  el.strictness.hidden = mode === "chrome";

  // Every crop is about to change; the files Save holds are for the old ones.
  invalidateBuild();

  // Switching detector is asking for its numbers on every image, which replaces
  // a shared crop; Undo would otherwise restore the old mode's numbers.
  //
  // Except where a crop was set by hand. The mode buttons sit inside one
  // image's editor, so they read as per-image, and they used to reset every
  // image in the batch — wiping crops typed into images that weren't even on
  // screen. Hand-edited images keep their crop now. The image open in the
  // editor is the exception: the switch was tapped on it, so it takes the new
  // mode's numbers.
  state.shared = null;
  const open = current();
  for (const item of state.items) applyDetection(item, { keepEdits: item !== open });
  if (state.editing !== null) {
    // The batch rows behind the editor are now stale; showBatch() rebuilds them
    // when you go back.
    refresh();
  } else {
    refreshThumbs();
  }
}

// Only the stale ones: each needs a full decode, and after an Adjust that is
// usually one image, not the whole batch.
async function refreshThumbs() {
  const run = ++state.thumbRun;
  const stale = state.items.filter(thumbIsStale);
  el.progress.hidden = false;
  el.progressText.textContent = "Updating previews…";
  // The rows on screen still show the old crops until this finishes, and the
  // showBatch() at the end would land on top of anything opened from them in
  // the meantime — an Adjust tapped now came back as the list over a loaded
  // editor. With a whole batch to redraw that window is seconds long.
  el.batch.inert = true;
  try {
    await redrawThumbs(stale, run);
  } finally {
    // A newer redraw has its own hold on the list; leave that in place.
    if (run === state.thumbRun) el.batch.inert = false;
  }
  // Start over or a new pick while this ran: the list it was redrawing is gone,
  // and whatever replaced it owns the screen and the progress bar now.
  if (run !== state.thumbRun) return;
  el.progress.hidden = true;
  el.progressBar.style.width = "0%";
  // An Adjust tapped just before the list locked can open its editor while
  // this runs. The editor owns the screen then; Back rebuilds the list.
  if (state.editing !== null) return;
  showBatch();
  scheduleBuild();
}

async function redrawThumbs(stale, run) {
  for (let i = 0; i < stale.length; i++) {
    if (run !== state.thumbRun) return;
    const item = stale[i];
    el.progressBar.style.width = `${Math.round((i / stale.length) * 100)}%`;
    await new Promise((r) => setTimeout(r, 0));
    const rect = rectFor(item);
    let source = null;
    try {
      source = await decodeImage(item.file);
      const url = await makeThumb(source, rect);
      if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
      item.thumbUrl = url;
    } catch {
      // Keep the stale thumbnail rather than blanking the row; the numbers
      // beside it are rebuilt from the crop either way.
    } finally {
      releaseSource(source);
      // Marked done even on failure: a decode that failed here will fail again,
      // and showBatch() would otherwise keep asking for another refresh.
      item.thumbKey = rectKey(rect);
    }
  }
}

for (const button of el.mode) {
  button.addEventListener("click", () => setMode(button.dataset.mode));
}

el.offerGo.addEventListener("click", () => setMode(el.offerGo.dataset.go));

for (const button of el.format) {
  button.addEventListener("click", () => {
    state.format = button.dataset.format;
    for (const other of el.format) other.setAttribute("aria-checked", String(other === button));
    syncRadios();
    scheduleBuild();
  });
}

// Drag and drop (desktop convenience; harmless on touch).
for (const type of ["dragenter", "dragover"]) {
  el.pick.addEventListener(type, (e) => {
    e.preventDefault();
    el.pick.classList.add("dragging");
  });
}
for (const type of ["dragleave", "drop"]) {
  el.pick.addEventListener(type, () => el.pick.classList.remove("dragging"));
}
// Files dropped anywhere are added, not just on the picker: the picker is gone
// once the first images load, and drops elsewhere used to vanish without a
// word. The browser would otherwise navigate away to a dropped file.
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});

// Each radio group is one Tab stop, and the arrow keys move and select within
// it — the ARIA radio-group pattern, and how native radio buttons behave. All
// seven buttons in the editor used to be separate Tab stops that ignored the
// arrows.
function syncRadios() {
  for (const group of document.querySelectorAll('[role="radiogroup"]')) {
    for (const radio of group.querySelectorAll('[role="radio"]')) {
      radio.tabIndex = radio.getAttribute("aria-checked") === "true" ? 0 : -1;
    }
  }
}

for (const group of document.querySelectorAll('[role="radiogroup"]')) {
  group.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    const radios = [...group.querySelectorAll('[role="radio"]')];
    const at = radios.indexOf(document.activeElement);
    if (at < 0) return;
    e.preventDefault();
    const next = radios[(at + step + radios.length) % radios.length];
    next.focus();
    next.click();
  });
}
syncRadios();

document.addEventListener("paste", (e) => {
  const files = Array.from(e.clipboardData?.files || []).filter((f) => f.type.startsWith("image/"));
  if (files.length) addFiles(files);
});

// Nothing survives a reload: no storage is written, and the object URLs and
// decoded bitmaps are released here as well as on Start over.
window.addEventListener("pagehide", clearAll);
