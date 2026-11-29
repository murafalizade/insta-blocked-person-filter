# Instagram Face Filter

A Chrome extension that blurs Instagram stories, profile pictures and posts
showing people on a personal blocklist. Face detection and recognition run
entirely inside the browser — no server, no API key, no account. Nothing about
the images you browse, or the photos you enroll, ever leaves your machine.

> Both panels are real screenshots of the extension running in Chrome, produced
> by `npm run capture-docs`. The left side is the same page with the extension
> switched off. Public-domain portraits from Wikimedia Commons stand in for real
> accounts.

---

## Contents

- [What it does](#what-it-does)
- [Install and load into Chrome](#install-and-load-into-chrome)
- [Using it](#using-it)
- [How it works](#how-it-works)
- [Settings](#settings)
- [Tests](#tests)
- [Project layout](#project-layout)
- [Privacy](#privacy)
- [Limits and troubleshooting](#limits-and-troubleshooting)

---

## What it does

- **Hides a specific person, not a category.** You enroll a few photos; anything
  that looks like that person gets blurred.
- **Covers the surfaces that matter** — story-tray avatars, post-header profile
  pictures, feed photos, and story/reel video frames while they play.
- **Blurs first, asks later.** Candidate media is hidden the moment it appears
  and only revealed once it has been checked, so a blocked face never flashes
  past during the scan.
- **Runs offline.** The two models ship inside the extension. The only network
  permission it holds is Instagram's own domains.
- **Does nothing until you enroll someone.** An empty blocklist short-circuits
  every scan, so the extension is inert until you give it a face.

---

## Install and load into Chrome

### 1. Build

```bash
npm install
npm run build
```

This bundles the sources into `dist/` and copies in the two ONNX models and the
ONNX Runtime WASM binary. `dist/` is about 31 MB, almost all of it model weights.

### 2. Load the unpacked extension

1. Open **`chrome://extensions`** in Chrome.
2. Turn on **Developer mode** with the toggle in the top-right corner.
3. Click **Load unpacked**.
4. Select the **`dist/`** folder (not the project root — the project root has no
   built manifest).

The extension appears as *Instagram Face Filter*. Pin it to the toolbar so the
popup is one click away.

> **Requires Chrome 116 or newer.** It relies on MV3 offscreen documents. Any
> Chromium browser of that vintage works — Edge, Brave, Arc.

### 3. Enroll someone

Click **Manage faces** in the popup (or **Details → Extension options** on the
extensions page) and drop in photos.

![The options page: a drop zone for enrolling photos, the blocklist with a thumbnail of the aligned face crop, and matching settings](docs/options.png)

The thumbnail shown next to each entry is the *aligned 112×112 crop the model
actually sees*, which makes a bad enrollment obvious at a glance — if the
thumbnail is off-centre or cropped to an ear, remove it and use a better photo.

### 4. Reload Instagram

Open or refresh an Instagram tab. Filtering is live.

### Rebuilding after changes

```bash
npm run watch   # rebuilds dist/ on save
```

Then press the **reload icon** on the extension's card in `chrome://extensions`,
and refresh the Instagram tab. Edits to the content script need the tab
refreshed; edits to the engine need the extension reloaded.

---

## Using it

![The popup in light and dark themes, showing the master toggle, blur strength, sensitivity, and per-session scan statistics](docs/popup.png)

| Control | What it does |
| --- | --- |
| **Master toggle** | Turns all filtering off without losing your blocklist. |
| **Blur** | How strong the blur is, in pixels. |
| **Sensitivity** | The cosine threshold for a match. See [Settings](#settings). |
| **Blur before checking** | Hide candidate media before its verdict arrives. Off = less blurring during scroll, but a blocked face can be briefly visible. |
| **Scan stories & reels** | Whether playing video is sampled. |
| **Re-check everything** | Drops the verdict cache — use after changing the blocklist or threshold. |

**Double-click any blurred image** to reveal it for a few seconds.

**Enroll two or three photos per person, from different angles.** One frontal
portrait generalises poorly to a profile shot; each photo is stored as its own
reference and a person matches on their best-scoring one.

---

## How it works

![Architecture: content script, service worker and offscreen document, and the three routes used to read pixels](docs/architecture.png)

### The three contexts

An MV3 extension is split across isolated contexts, and each piece of this one
lives where it has to:

- **Content script** (`src/content/`) — runs on instagram.com at
  `document_start`. It finds media, blurs it, and applies verdicts. It never
  reads pixels from CDN images: a cross-origin draw taints the canvas and makes
  the data unreadable.
- **Service worker** (`src/background/`) — ~5 KB of routing. It owns settings and
  the blocklist, pushes references to the engine when they change, and throttles
  screenshots. It is deliberately tiny because MV3 tears it down after ~30s idle.
- **Offscreen document** (`src/offscreen/`) — the only context that loads the
  models. It persists, so 16 MB of weights are read once per browser session
  rather than on every wake-up, and it can fetch Instagram CDN media with the
  extension's own permissions, sidestepping the tainting problem entirely.

### The recognition pipeline

| Stage | Model | Size | Input | Output |
| --- | --- | --- | --- | --- |
| Detection | SCRFD-500M | 2.5 MB | letterboxed RGB square | boxes + 5 landmarks |
| Recognition | MobileFaceNet (ArcFace) | 13.6 MB | 112×112 aligned crop | 512-d embedding |

Both come from InsightFace's `buffalo_s` bundle, converted to ONNX, and run on
**ONNX Runtime Web's WASM backend** — the same C++ inference engine as the native
builds, compiled to WebAssembly with SIMD. No custom C or C++ is needed, because
ORT already *is* that layer. A GPU path is one import away
(`onnxruntime-web/webgpu`), but it was not worth a 28 MB binary when these models
are small enough to scan in 85–145 ms on one WASM thread.

For each image:

1. **Detect.** The image is letterboxed into a square (320, 480 or 640 px chosen
   by source size — a small avatar does not need a 640 px pass) and normalised to
   `(x − 127.5) / 128`. SCRFD emits per-stride scores, box distances and landmark
   offsets for strides 8/16/32 with two anchors per cell; these are decoded
   against anchor centres, scaled by their stride, and reduced by non-max
   suppression.
2. **Align.** The five landmarks (eyes, nose, mouth corners) are mapped onto the
   canonical ArcFace template by a **least-squares similarity transform** —
   uniform scale, rotation and translation solved in closed form — and the crop is
   warped to 112×112. Alignment is what makes a profile shot comparable to a
   portrait, and skipping it costs far more accuracy than any model swap.
3. **Embed.** MobileFaceNet produces a 512-d vector, L2-normalised so that cosine
   similarity is a plain dot product.
4. **Match.** The probe is compared against every enrolled reference. A person's
   score is the **best** score across their photos, which handles pose and
   lighting variation better than averaging embeddings.

Faces smaller than 24 px are skipped — there is not enough signal in them to
identify anyone reliably.

### Getting at the pixels

This is the genuinely awkward part of doing recognition inside a page, and it
needs three different routes:

1. **CDN still images** — profile pictures, feed posts, story-tray avatars. The
   content script passes the URL to the extension, which fetches it with its own
   host permissions. That avoids canvas tainting and lets verdicts be cached by a
   stable key: Instagram's signed CDN query parameters rotate on every page load,
   but the path does not, so the cache survives a refresh.
2. **Stories and reels** — delivered over MSE as a `blob:` URL owned by the page
   origin, so the content script can read frames straight off a canvas. Crucially,
   **a CSS filter does not affect `drawImage`**, so the extension's own blur never
   feeds back into what the detector sees. Frames are sampled on one shared timer
   while the video is on-screen, with two consecutive clear frames required before
   unblurring so a momentary miss does not flicker a story open.
3. **Plain cross-origin video** — unreadable by either route, so the last resort
   is a screenshot of the tab. A screenshot *does* capture our blur, which would
   oscillate forever if sampled in a loop, so this route records one latched
   verdict per media item and re-arms only when the element loads new media. Under
   strict mode, media that cannot be inspected simply stays hidden.

### Caching and throttling

- A **600-entry LRU** in the offscreen document keys verdicts by media path.
- Scans are **serialised** — concurrent WASM sessions would only thrash one thread.
- Media is scanned when it **scrolls into view** (`IntersectionObserver`, 250 px
  margin), not when it is parsed.
- Screenshots are capped at Chrome's hard limit of **two per second**.
- References are **pushed to the engine once** when the blocklist changes, rather
  than being serialised into every scan message.

---

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Sensitivity | `0.42` | Cosine threshold. Raise toward 0.5 to cut false positives, lower toward 0.35 to catch harder angles at the cost of occasional wrong blurs. |
| Blur strength | `26px` | |
| Blur before checking | on | Hides candidates before their verdict. Turn off if scrolling feels laggy. |
| Scan stories & reels | on | Sampling playing video costs roughly one scan per second per visible video. |
| Smallest media to scan | `32px` | Judged on the **larger** of rendered size and source resolution: Instagram renders post-header avatars at 32 px but serves them at 150 px, and it is the source the detector sees. |
| Story sampling interval | `900ms` | |
| Double-click reveal | `8s` | |

---

## Tests

```bash
npm run fetch-test-faces   # public-domain portraits from Wikimedia Commons
npm test
```

**`test:pipeline`** runs the detector and recognizer under Node, through a small
browser-API shim, and asserts that two very different photographs of the same
person score above 0.5 while every other pairing stays below 0.3. It also prints
the full similarity matrix and per-stage timings.

**`test:extension`** loads `dist/` into a real Chrome and drives the extension
through its own message API — offscreen creation, ONNX Runtime startup under the
MV3 CSP, enrollment, persistence, a blocked/clear verdict pair, and the content
script running on an Instagram-shaped page. It needs a Chrome binary: a normal
install is found automatically, otherwise run `npm run install-chrome`.

**`npm run capture-docs`** regenerates every image in this README by driving the
real extension — the mock feed is served at `https://www.instagram.com/` through
request interception, so the blurs in `docs/demo.jpg` are genuine verdicts rather
than a mock-up. It fails if the expected number of items is not blurred, which
makes the screenshots a test in their own right.

To swap in your own photos, drop them into `test-faces/` and edit the filenames
in `tools/capture-docs.mjs` and `tools/test-pipeline.mjs`.

---

## Project layout

```
src/engine/      detector, recognizer, alignment, cosine matching, ORT setup
src/offscreen/   the only context that loads the models; owns the verdict cache
src/background/  message routing, settings, blocklist, screenshot throttling
src/content/     media discovery and blurring on instagram.com
src/ui/          popup (quick controls) and options page (blocklist manager)
src/shared/      storage helpers and the message envelope shared across contexts
tools/           test harnesses, doc capture, dev utilities
models/          the two ONNX files
docs/            README imagery and its HTML sources
```

---

## Privacy

- Enrolled photos are reduced to a **512-number fingerprint** plus a 112×112
  thumbnail in `chrome.storage.local`. The originals are not kept.
- An embedding is **not reversible** into the original photo.
- No telemetry, no analytics, no remote calls. `host_permissions` covers only
  `instagram.com`, `cdninstagram.com` and `fbcdn.net`, and those are used solely
  to fetch media the page was already loading.
- The `tabs` permission exists for one reason: the screenshot fallback for
  cross-origin video. Turn off **Scan stories & reels** and it is never used.

The manifest declares `'wasm-unsafe-eval'` in its CSP. That is the standard,
MV3-approved opt-in required to compile a WebAssembly module; it does not permit
`eval` or any remote code.

---

## Limits and troubleshooting

**Accuracy limits.** Heavy occlusion, extreme angles, sunglasses and very small
faces will be missed. Recognition is only as good as the reference photos.

**Group photos blur entirely.** The blur is a CSS filter on the media element, so
there is nothing finer-grained to target — one blocked face hides the whole image.

**Instagram's DOM changes without notice.** Media discovery keys off `<img>` and
`<video>` plus the CDN hostnames rather than class names, which should outlast
most redesigns, but it is the part most likely to need attention.

| Symptom | Cause |
| --- | --- |
| Nothing is ever blurred | The blocklist is empty, or the tab was open before the extension loaded — refresh it. |
| Everything stays blurred | Strict mode plus a slow first scan: the models take a moment to load on the first use after a browser restart. If it persists, open the service worker console from `chrome://extensions` → **Inspect views: service worker**. |
| The wrong person is blurred | Sensitivity is too low, or an enrollment thumbnail is badly aligned. Check the thumbnails on the options page first. |
| A known person is missed | Enroll more photos at different angles before lowering sensitivity. |
| Changes to settings do nothing | Hit **Re-check everything** — old verdicts are cached. |

---

## Licence and attribution

Models are InsightFace `buffalo_s`, redistributed as ONNX.

Test fixtures are downloaded on demand by `npm run fetch-test-faces` and are
never committed. The images reproduced in this README are:

They appear only as neutral test fixtures for face matching. Their use here
implies no endorsement of this project by the people depicted, and note that
personality rights can apply to a photograph independently of its copyright.
