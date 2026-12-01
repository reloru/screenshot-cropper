# CLAUDE.md

Screenshot Cropper: a static, client-only web app served by a Cloudflare Worker.
All image work happens in the browser; the Worker only serves `public/` and adds
security headers (CSP `connect-src 'none'`). There is no build step.

## Checks

- `npm test` — unit tests for `public/detect.js` (Node's test runner, no deps).
- `NODE_PATH=/opt/node22/lib/node_modules node scripts/test-e2e.mjs` — boots
  `wrangler dev` and drives the real page in Chromium. CI does not run this, so
  run it locally for any change to `public/app.js`, `pipeline.js` or the HTML.
  It takes about a minute; run it in the background.
- `npx wrangler deploy --dry-run` — what CI's build job runs.

## Deploy

`.github/workflows/deploy.yml` runs `npm test`, then `wrangler deploy`, on every
push to `main` (secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`), one
deploy at a time (`concurrency: deploy-production`). Changes reach `main` by
squash-merging a PR after the required checks pass: the dry-run build, the unit
tests and CodeQL.

## Conventions

- `public/detect.js` is pure (no DOM) and is imported unchanged by the browser
  and the tests. Put any logic that can be tested without a canvas there.
- `public/pipeline.js` holds the canvas/decode/encode/share plumbing;
  `public/app.js` is UI wiring only.
- Every detection rule in `detect.js` comes from a real screenshot that broke;
  the README explains each one. Add a regression test with any new rule, and
  use `npm run inspect` against a real file before changing a rule. Two
  exceptions, both documented in the README:
  - The translucent-toolbar allowance (`toolbarCover`) was built from a
    description at the owner's request. When a real Safari screenshot with
    that bar turns up, measure it with `inspect --rows` and rework the rule to
    match.
  - The blank-run rule in `detectVoidsAuto` (`MIN_AGREEING`) came from the
    2026-12-01 audit's synthetic photos.
- The cropped file is encoded before the Save tap, not inside the handler:
  iOS Safari drops `navigator.share()` once the handler awaits anything.
- Batch thumbnails are keyed by their crop rectangle (`thumbKey`); anything
  that changes an item's crop is picked up by `showBatch()` automatically.
- UI must work at phone width first; check a phone layout and a desktop layout
  before calling UI work done.
