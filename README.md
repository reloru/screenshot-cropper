# Screenshot Cropper

Phone screenshots come with dead space: black letterbox bars around a video
frame, white margins above and below page content, a solid status-bar strip.
This measures those blank bands exactly, tells you how big they are, and crops
them off.

Some screenshots have no blank space at all — a screenshot of a feed is a status
bar, a nav bar, a username, the picture, a row of icons, a caption, and the top
of the *next* post. None of it is blank. There's a second detector for those:
it finds the picture inside the interface and trims to it.

**Everything runs in the browser.** The image is read, measured, cropped, and
handed to the share sheet without ever leaving the device. There is no upload,
no storage, and no cache — the Worker serves a `Content-Security-Policy` with
`connect-src 'none'`, so the page is *incapable* of making a network request.
That's enforced by the browser, not just promised here.

## How it works

1. **Pick images** — one or many. Tap the picker, drag files in, or paste from
   the clipboard. Files dropped anywhere on the page are added, including onto
   the list once the picker has gone.
2. **It measures the voids** — how many pixels of blank space sit on the top,
   bottom, left, and right, as pixels, as a percentage, and with the band's
   actual color.
3. **Choose what to trim** — every side has a checkbox and an editable pixel
   value, so you can drop one bar and keep another, or type your own number.
   Shaded overlays on the preview show exactly what's going.
   **Blank edges / App interface** switches which detector drives those numbers;
   if the other one would take substantially more off, the page says so and
   offers to switch.
4. **Save** — opens the phone's native share sheet, where **Save Image** puts it
   in Photos and **Save to Files** puts it wherever you like. Browsers without
   file sharing (most desktops) download instead. **Copy** puts a single
   cropped image straight on the clipboard.

### Batch

Pick more than one image and you get a list instead of the editor: each row
shows the cropped thumbnail, the before → after size, and how much came off.
Untick anything you don't want, then **Save all** — one share sheet with every
file in it. **Adjust** opens any single image in the full editor and comes back.

**Use one crop for all images** is for when detection gets some of them wrong.
It opens the first selected image in the editor; set the crop there (or open any
image with **Adjust**), then tap **Use this crop on all N images**. Every image
in the list gets that crop and you land back on the list, with an **Undo** that
puts the other images' own crops back (the one you edited keeps your edit).

The crop is copied as a share of each side, not as raw pixels. For a batch off
one phone — every screenshot the same size — that is exactly the same pixels,
because the status bar and the nav bar sit in the same place on all of them. An
image of a different size gets the same crop in proportion instead of a pixel
count that might overrun it, and the editor says how many of those there are
before you apply. Switching **Blank edges / App interface** afterwards re-runs
detection on every image and replaces the shared crop; images added later with
**Add more** get their own detected crop.

A crop you set by hand survives a mode switch. Typing a number, ticking or
unticking a side, or taking a **+N px more** all mark that image, and the list
shows **· your crop** on its row. Switching mode re-detects every image except
those. The exception is the image open in the editor: the switch was tapped
on it, so it takes the new mode's numbers. To put an edited image back on
its detected crop, open it and tap the mode that is already selected.

The mode buttons used to reset every image in the batch, including crops
typed into images that weren't even on screen.

Images are processed one at a time and only the finished (compressed) result is
kept in memory. Holding twenty decoded 4 MP screenshots would be ~320 MB of raw
pixels and would kill a phone tab.

Each finished file remembers the crop and format it was made for, and is only
re-encoded when one of those changes. Unticking one image used to re-decode
and re-encode every other image in the batch.

### Formats

**Auto** (default) matches each source. That is the honest choice, not a
compromise: cropping only ever *drops* pixels, so a PNG screenshot comes out
bit-for-bit identical, while a photo that is already JPEG gains nothing from
being re-wrapped in PNG — it just gets several times larger. **PNG** and
**JPEG** force the issue.

WebP is matched only where the browser can actually write it. Safari can't:
asked for WebP, its canvas quietly returns a PNG (WebKit bug 226950, closed
WONTFIX). On iPhone that produced a PNG named `.webp`, several times the size,
under a note saying "saves as WebP". The page now probes for a WebP encoder
once. Without one, a WebP photo goes the way HEIC does, to JPEG. Every saved
file is also named from the bytes actually produced, not the type requested,
so name and contents can't disagree.

One guard: JPEG has no alpha channel, so an image with transparent edges stays
PNG even if you ask for JPEG, rather than silently filling those areas in.
Transparency is checked for the crop actually being saved. It used to be
checked once, for the detected crop, which had already removed a transparent
border. Unticking that side with JPEG chosen then filled the border white.

Clipboard copies are always PNG — it is the only bitmap type browsers reliably
accept on write (Chrome rejects `image/jpeg` outright).

### Detection

`public/detect.js` scans inward from each edge, counting blank lines. Every rule
below exists because of a specific failure on a real phone screenshot — the
naive version (match one color sampled at the edge, stop at the first line that
disagrees) is wrong in three separate ways.

- **A line's reference color is its own median**, not a color sampled once at
  the edge, and not pixel 0 — on a noisy bar pixel 0 is frequently itself a
  speckle, and then every other pixel "disagrees" with it and a solid black bar
  reads as content.
- **A line is blank if it is uniform in itself**, with a 2% noise budget. It is
  not required to match the edge's color. That is what lets a **gradient
  background** read as blank: each row of it is flat, even though the color at
  the bottom is nothing like the color at the top.
- **Drift is allowed, jumps are not.** The band's color may creep from line to
  line (gradient → keeps going), but a jump larger than ~40 starts a new block.
  So a 44px black status bar above a solid blue app header reports the black bar
  only, and offers the header as a `+80 px more` chip. A colored header is never
  swallowed silently.
- **A failed line does not end the band — 18 consecutive failures do.** Bars in
  a compressed photo are full of speckle, and stopping at the first bad line
  meant a single dirty row inside a 180px bar measured the whole thing as `0`.
- **Rows are measured first, then columns across only the surviving rows.** A
  black bar along the top otherwise makes every column start with black pixels,
  which hides real margins on the sides.

**Auto** (the default) doesn't ask you to pick a tolerance. It sweeps ten of
them per side and takes the *plateau* — the longest run of near-identical
answers. A real edge is a huge discontinuity, so the measurement goes flat
across a wide band of tolerances once it clears the noise floor, while a
noise-limited measurement creeps upward with every step. Taking the flat part
lands on the true edge. Each side sweeps independently, since one screenshot can
have crisp black bars top and bottom and a soft gradient at the sides.

The plateau reports its **maximum**, not the value it started at, and that
detail is load-bearing. A void doesn't end on a pixel boundary: JPEG and
antialiasing leave the last column or two of a white bar dimmed and slightly
mottled (255 → 248 → 229 → content). Those columns are still blank — they just
need a higher tolerance to read as flat — so the sweep creeps 40, 40, 41, 42,
42, 42 and the honest answer is 42. Reporting the run's starting value gave 40
and left a 1–2px white sliver on every soft-edged photo, which is exactly what a
real 58-image batch turned up. Taking the max is bounded by construction:
anything more than 2px above the run's anchor would have started a new run.
Tolerance that begins eating real content doesn't creep, it lunges (0 → 206 on a
smoothly-lit wall), so it breaks the run and loses on length instead.

**A run that reads the whole image as blank has measured nothing.** On a
low-contrast photo (fog, a night shot, a plain wall), every tolerance from
about 24 up flattens the whole frame. Ten identical "everything" answers then
make the longest plateau, so the top side took the full height and a 600×800
photo came out 600×1. Nothing flagged it, because the blank-image warning needs
*every* run to agree and the low tolerances had seen content.

Now, when some runs (not all) read the image as blank, each side is decided
only by the runs that could still see content. A side is trusted only if at
least three of them, and more than half, give the same answer:

- A dim letterboxed video reads 150, 150, 150, 150 right up to the tolerance
  where its picture flattens, and keeps its bars.
- Fog reads 0, 0, 481, 481 (its horizon), and a wall reads 0, 282, 282 (its
  light switch). Those sides report nothing rather than a guess.

Simply dropping the blank runs is not enough, for exactly that reason: the fog
photo would then crop to its 79-row horizon. An image with no blank run is
untouched, and a genuinely blank image is still reported as one.

This rule comes from synthetic photos, found by an audit rather than a broken
real screenshot. All 69 results on the real images (23 images, three modes)
are unchanged by it.

One line further in, the boundary pixel is often a **blend** rather than either
thing: the crop that made the bar landed between pixels, so the last column is
(say) 22% white over 78% content, uniformly down its length. It reads as a faint
white line, but with the content showing through its spread is ~170 and no
tolerance will ever call it flat. It's caught structurally instead, by solving
`edge = a·void + (1-a)·inner` per channel against the line beside it. A blend
line gives a consistent `a` of ~0.2; ordinary content at the frame edge gives
~0.02, so the separation is about tenfold. The *consistency* is what does the
real work — a structurally different line still produces some `a` by
coincidence, but the solutions scatter (spread 0.30–0.59, against 0.03–0.06 for
genuine blends). Bounded to 2px, and skipped entirely when no band was found,
since without one there is no void colour to solve against.

Exact / Normal / Loose remain as manual overrides. Changing strictness
re-measures the image you're editing; any other image is re-measured with the
new setting when you open it, keeping any crop you set by hand. The
highlighted setting is always the one the numbers came from.

### App interface

The void scan above is an edge scan: it walks inward from each side counting
blank lines. A feed screenshot defeats it twice over. Nothing in one is blank,
so it reports four zeroes — and of the two that prompted this, one had flat
enough corners to come back "looks like a straightened photo," which is worse
than nothing. Even a perfect edge scan could not finish the job, because the
thing you want is in the **middle**: the next post is already showing at the
bottom of the frame, and it is real content by any measure.

So this detector reads the image as horizontal **blocks** rather than scanning
in from the edges, classifies each one, and keeps the largest run of picture.
Everything above and below it becomes the trim.

Every line gets sorted into one of three kinds, and the third one is the reason
this works at all.

- **A line has an owner if one colour holds most of it.** Not "is it flat" — a
  nav bar has a Follow button on it and a caption row is full of text. The
  measure is the share of the line within 10 of its most common colour. Picture
  rows topped out at 0.48 (a meme's white caption text) and interface rows
  bottomed out at 0.65, so the threshold sits at 0.7. The dominant colour comes
  from a coarse histogram, not a median, because an interface line is bimodal —
  background plus text — and the median of a busy nav bar is not its background.
- **That owner then has to be PAINTED rather than PHOTOGRAPHED.** This is the
  guard that matters, and coverage without it is dangerous in both directions: a
  clear sky owns its rows as completely as a status bar does, and so does the
  dark half of a photo taken indoors — 0.9 of every row within 10 of one value,
  with the neon sign in the shot supplying ink. On the seven-screenshot batch
  that produced these rules, that one mistake cut 374px off the top of the
  picture it was meant to be keeping. The test is *evenness*: of the pairs of
  neighbouring pixels that are both the line's own colour, how many are
  byte-for-byte identical. A rendered background is one value repeated and
  scores 0.97–1.00. A photographed one carries noise at every pixel and scores
  0.05–0.30 however smooth it looks. Nothing else separates them.
- **Evenness is scored in eight slices and the worst slice wins**, because a
  line can be painted in one place and photographed in another. A night-time
  video pillarboxed in black is what forced this: each row is part pure black,
  which is perfectly even, and averaged over the whole row that black drags the
  noisy video between the pillars over the threshold. On the test fixture the
  whole-row score climbs 0.23 → 0.37 → 0.56 → 0.70 → 0.85 as the pillars widen
  from 10% to 35% of the frame, crossing the line at a width that is nothing
  unusual — a tall video in a squarer frame. Per slice it is 0.00 throughout. A
  slice holding none of the line's colour cannot abstain — that is how the
  pillars carried the row in the first place — so it is judged on whether it is
  painted in its own right instead. The score taken is the SECOND worst slice,
  not the worst: one anomalous slice is an element sitting on the bar, and a
  caption row of coloured emoji lost 252px of a correct crop to that. A pillar
  always leaves two or more. The phone's status bar has a black pill
  punched through the middle of it, wide enough to own a whole slice, and a nav
  bar has solid buttons on it; those are as painted as the bar they sit on. The
  video between two pillars is not, which is what tells them apart.
- **Then ink decides which of the two remaining kinds it is.** A painted line
  carrying **ink** — pixels more than 60 from the background — is *interface*. A
  painted line with nothing on it is *blank*, and blank is deliberately neither
  interface nor picture. It cannot anchor a crop, so a photograph's flat top is
  safe; and it cannot break a band either, which is what a white gap between two
  toolbars was doing when it left a whole Safari toolbar attached to a crop.
- **A band goes if there is writing anywhere in it.** Eight inked lines, an
  absolute count rather than a fraction, because interface is mostly empty: the
  band above a Facebook photo is one 60px row of icons over 600px of plain black
  padding. Asking for ink across a *fraction* of the band scored that 0.09 and
  reported "no interface" over an unmistakable app header.
- **A photograph's own border is not writing on it.** Ink within 4% of either
  end of a line does not count. A film scan, a print, a mat around a photo all
  put a high-contrast mark at both ends of every row, and that is all the ink
  rule ever asked for — on a real 640x954 film photo of a mountain village, the
  overcast sky scored cover 0.97 and even 0.96 (compression quantises a flat
  sky into wide identical runs, so it reads as *painted*), the frame supplied
  the writing, and interface mode proposed cutting 208px: the whole sky, down to
  the peaks. 162 of the 176 inked rows in that band carried nothing but the
  frame. Real interface text is inset from the edge, so the margin costs it
  nothing.
- **Ink hard against the picture is the picture's own detail.** The last 10% of
  a band, at the end that touches the picture, is discounted when asking whether
  the band has writing. Strip the frame from that same photo and the mountain
  peaks poking into the sky still inked 14 rows — enough on their own to clear
  the eight-line floor — and all 14 sat between 93% and 100% of the way down the
  band, where a real app header's ink runs 0%–96%. An app's interface does not
  stop dead one row short of the photo; a ridgeline does.
- **Short runs get absorbed, in both directions.** A profile picture is a circle
  wide enough to stop its rows reading as one colour, which would split one
  chrome band into three. A meme with a caption bar across it has the mirror
  problem — a flat inked strip that would split the picture in two and leave the
  crop on whichever half was bigger. Anything under 3% of the axis (floored at
  24 lines) is closed up.
- **Rows first, then columns across only the surviving rows** — same ordering as
  the void scan, same reason. A full-width nav bar starts every column with
  interface colour, so measuring columns first reads the whole image as chrome.
- **The picture has to be at least 15% of the image.** Otherwise an
  all-interface screenshot — a settings page, a chat — would "crop to" whatever
  40-pixel gap happened to be the largest. It says so instead.

The two detectors divide the work rather than competing, and the split falls out
of the ink rule: a plain black letterbox bar has nothing written on it, so
interface mode declines it and the void scan takes it.

The one exception is evidence-based. A colour caught carrying text *somewhere in
this image* goes into a small palette, and a blank band painted entirely in a
palette colour is trimmed even though nothing is written on it. That is the
black pillarbox either side of a vertical video in a Facebook post: identical to
a letterbox bar in isolation, but the app header above it is the same black. A
colour that never carried ink anywhere gets no such benefit, and an image with
no interface in it has an empty palette and no second chance.

That match runs at a looser tolerance than the per-pixel one, because it answers
a coarser question — not "is this pixel part of this line's colour" but "are
these the same surface" — and an app routinely paints them as two different
near-blacks. Instagram's chrome is #0C0F14 and the pillarbox around its media is
#000000, twenty apart, which at the per-pixel tolerance left both bars attached
to an otherwise correct crop. A mid-grey bar is still nothing like either.

**A single bad column can't veto the whole band.** Deciding *where the picture
is* already tolerates noise: contentBlock() bridges any run under 3% of the
axis back into its neighbour before it settles on a boundary, so a stray
highlight or one antialiased pixel never reads as a real edge. Checking whether
the band *outside* that boundary is one clean surface used to rescan the same
columns with none of that tolerance — every column had to pass, no exceptions —
so a pixel-identical pair of pillars could measure 190px trimmed on one side and
0 on the other, because one of the 190 columns on the losing side happened to
be a single stray pixel nowhere near either edge. It's bridged the same way now,
against the same threshold, so only a run long enough to be real content still
holds the band back.

**Writing on a translucent toolbar is still writing.** Facebook screenshots in
Safari kept ~690px of black under the photo, plus the URL bar at the very
bottom. On newer iOS that bar is frosted glass. The URL on it is ordinary
high-contrast text, but the glass varies by a unit or two from pixel to
pixel, so its rows fail the painted-vs-photographed test. That left a band of
bare black ending in "photograph", with nothing written on it as far as the
detector could tell.

In the bottom 10% of the image, a row that is mostly one colour (coverage
≥ 0.55) and carries ink now counts as writing, even though it failed
evenness. Two limits keep this safe:

- It only applies to the band *outside* the picture, so it can't move the
  picture itself.
- It only applies when the image has interface somewhere else, so a plain
  photograph gets no such allowance.

The 0.55 sits above every photographed row measured (0.48 at most) and below
the glass rows it exists for (0.60 for a narrow pill on black, up to 0.95
full width).

Unlike every other rule here, this one was **built from a description, not a
measured file**, because no screenshot was available. The tests therefore
draw the bar several plausible ways: full width or a pill, finer or coarser
grain, black, near-black or grey header. They also pin four counter-cases
that must stay untrimmed: a bar with nothing written on it, glassy writing
above the bottom tenth, an image with no interface, and a dim photo running
to the bottom edge. All 69 results on the real images in `debug-images/` are
unchanged.

What it does **not** cover: a bar with a busy photo blurred behind it. Those
rows score 0.28–0.48 coverage, the same as a photograph, and stay unexplained
until a real file shows what else separates them. If a Safari bar is still
being kept, that file is the next thing to measure, with
`npm run inspect -- <file> --rows 2400`.

There is no strictness control here — nothing in it is a tolerance sweep — so
that control is hidden rather than left sitting there doing nothing.

### Interface + edges

A third mode, and it exists because of what 139 real screenshots showed: the
interface pass gets the crop visually right, but on most of them it leaves a few
pixels of band behind — about 4–6px on the sides, 6–8 top and bottom, worst case
around 12, and never symmetric. Saving the crop and running the void scan over
it by hand fixed all 139 without damaging one. This mode is that second run, in
one step: interface first, then the void scan **inside** the resulting crop.

What the leftover actually is, once reproduced: near-black, flat by *range* — so
the void scan reads it as blank — but with neighbouring pixels differing by a
unit or two, so it fails the painted-vs-photographed test and the interface pass
calls it picture and keeps it. That is also why it looks like solid black to the
eye and why nobody spots it in the preview: on a phone, 6 real pixels is under
one CSS pixel, thinner than the red outline drawn over it.

Two things make it safe to hand somebody:

- **It only runs inside an interface crop.** No interface found means no crop to
  refine, and refining the whole image would just *be* blank-edges mode — which
  is the thing that would crop the sky off a photograph.
- **It is capped per side**, at 12px or 0.5% of the axis, whichever is larger.
  Uncapped, this pass reads the entire dark half of a dim photograph as blank and
  takes 500px of it, because at the tolerances the sweep reaches a dim photograph
  *is* flat. The cap recovers every leftover measured in full and bounds that
  worst case to a fraction of a percent.

It is deliberately a separate mode rather than folded into the interface pass.
Tried inline, it cost 12px off the top of a dim photograph silently and broke two
of that detector's own regression tests. As a mode you pick, an over-trim lands
in the editable side fields where you can see it and type over it. The strictness
control comes back here too, because this mode's second stage is the void scan.
It applies to that stage *only*. It used to reach the interface stage too, as
that detector's own per-pixel tolerance. **Loose** then cropped a YouTube
screenshot to its "Up next" banner instead of the video, and **Exact** could
lose the interface altogether.

**Straightened photos are out of scope by construction.** If you rotate a photo,
the black fills the *corners* as triangles — no whole row or column is ever
blank, so there is no rectangle to trim. The app detects that shape and says so
rather than showing four zeroes that look like a bug.

A dark-mode app screenshot has flat black corners too, and used to get the same
warning. When the interface detector finds a picture in the image, it's a
screenshot, so the warning is skipped and the page offers to trim to the
picture instead.

## Develop

```sh
npm install
npm run dev        # wrangler dev on http://localhost:8787
npm test           # unit tests for the measuring maths
npm run deploy     # wrangler deploy
NODE_PATH=/opt/node22/lib/node_modules node scripts/icons.mjs  # PNG icons from icon.svg
```

The home-screen icons are PNGs rendered from `public/icon.svg`:
`apple-touch-icon.png` (180px) and 192/512px manifest icons, the 512 also
listed as maskable. iOS documents `apple-touch-icon` as a PNG, and WebKit bug
256429 reports that an SVG in the manifest makes iOS ignore every icon, so the
SVG is the browser-tab icon only. Rerun the script after editing the SVG.

On touch screens (`pointer: coarse`) every control is at least 44px tall,
Apple's minimum tap target. A checkbox's target is the label wrapped round it.
Mouse and trackpad keep the compact sizes. Each mode, strictness and format
group is a single Tab stop, and the arrow keys move within it.

### Measuring a real screenshot

Every rule in `detect.js` exists because of a specific photo, so the ability to
point the detectors at an actual file matters more here than it looks. For a
long time that was impossible — nothing in the toolchain reads HEIC, which is
what an iPhone hands you — and fixes were built against fixtures reconstructed
from a description. Twice that produced a fix for a mechanism that turned out
not to be the real one, once shipping a regression. These two close that loop.

```sh
npm run inspect -- shots/*                    # what each mode measures
npm run inspect -- shot.heic --map            # where the busy pixels are
npm run inspect -- shot.heic --overlay /tmp/x # the app's preview, as files
npm run inspect -- shot.png --rows 2000       # how interface mode reads each row
npm run decode  -- shots/* --out /tmp/png     # anything -> PNG, to look at
```

`inspect` runs the same `detect.js` the page runs, so its numbers are the
numbers the app would show for that file — which is how you tell a faithful
reproduction from a plausible-sounding story. `--overlay` shades what would be
thrown away, and is the fastest way to see an over-crop: the film-photo case
below is instantly obvious as a screenful of red sky.

`--map` prints a coarse text picture of local variation, using the same measure
`evenness` uses. It is cheap to read and enough to distinguish "the photo is
centred in a wide margin" from "the photo runs to the edge" without opening the
image — that is how a diagonal-gradient background got spotted.

Formats: PNG through `scripts/png.mjs`, HEIC/HEIF through `libheif-js`, and
everything else through Chromium — deliberately, because that is the same
`createImageBitmap` path `public/pipeline.js` uses, so the pixels measured here
are the pixels the app would have measured.

### Tests

- `npm test` — `node --test`, no browser. Covers the measurement rules against
  synthetic images built by `scripts/png.mjs` (a dependency-free PNG codec used
  only by tests): per-edge bands, the rows-before-columns ordering, the noise
  budget, tolerance behavior, transparent borders, an all-blank image, and the
  clamping of hand-entered overrides. The interface tests carry their own
  counter-cases — a gradient sky, a studio backdrop, a letterbox bar — because
  the failure that would matter there is not "missed a band" but "deleted a
  photograph".
- `NODE_PATH=/opt/node22/lib/node_modules node scripts/test-e2e.mjs` — the same
  thing in a real browser: boots `wrangler dev`, uploads a fixture PNG with
  known bands, asserts the on-screen numbers, exercises the checkboxes and the
  manual override, then saves the file and decodes it to confirm the output
  dimensions and that the bands are actually gone. Does the same for a synthetic
  feed screenshot through the interface detector, including the offer to switch
  modes. In batch mode it applies one image's crop to four images (one of them
  twice the size), checks the rows, thumbnails and saved files, and undoes it.
  Also checks the security headers. Needs Playwright + Chromium available.

CI runs `npm test` and `wrangler deploy --dry-run`; it does not run the browser
test, so run that locally before merging anything that touches `public/app.js`.

## Deploy

`.github/workflows/deploy.yml` deploys to Cloudflare Workers with Wrangler on
every push to `main` (and on manual dispatch), using the `CLOUDFLARE_API_TOKEN`
and `CLOUDFLARE_ACCOUNT_ID` Actions secrets. It runs `npm test` first and
deploys only if that passes. Deploys run one at a time, in merge order, so two
quick merges can't finish out of order. Changes land on `main` by squash merge
of a pull request, which requires the dry-run build, the unit tests and CodeQL
to pass.

**One thing no test can cover: the share sheet itself.** `navigator.share()`
requires a real device and a real user tap, so after deploying, open the site on
a phone, crop something, tap **Save**, and confirm the sheet appears and
**Save Image** lands it in Photos.

## Layout

```
public/          the entire app — served as static assets, no build step
  index.html
  app.css
  app.js         UI wiring (ES module)
  detect.js      pure measurement logic, imported by the app AND the tests
                 detectVoidsAuto() — blank bands at the edges
                 detectChrome()    — the picture inside an app's interface
                 both return the same shape, so the UI and the crop path
                 consume either without knowing which ran
                 transferTrim()    — one image's crop onto another's size,
                 for "use this crop on all"
src/worker.js    serves public/ and stamps the security headers
wrangler.jsonc   run_worker_first: true, so the Worker sees every request
```

`detect.js` has no DOM dependencies and is imported unchanged by both the
browser and the Node test suite, so the tested code is the shipped code.

### Gotcha worth knowing before editing `app.js`

The cropped file is built **ahead of** the Save tap, not inside its handler.
iOS Safari only honors `navigator.share()` while the tap's transient activation
is alive, and `canvas.toBlob()` is asynchronous — awaiting it inside the click
handler loses the activation and the share sheet silently never opens. Keep the
encode debounced on change, and keep `share()` as the first thing the handler
does.

The flip side is that Save holds files built for an *earlier* state. Two things
keep those from being written after the crop has changed:

- Anything that changes a crop goes through `scheduleBuild()` or
  `invalidateBuild()`, which disable Save and retire any build still running.
  A mode switch in the batch list used to leave Save enabled through the whole
  thumbnail redraw, writing every image with the old mode's crop.
- Each file carries the key (crop rectangle + output type) it was built for.
  Save checks every key synchronously and refuses to write if any is stale.

Opening the editor is guarded the same way: each open takes a ticket from
`state.openTicket`, and an open whose ticket has been superseded by the time
its decode lands drops out. Two quick **Adjust** taps used to let the slower
decode win and save one image's pixels under the other's name.
