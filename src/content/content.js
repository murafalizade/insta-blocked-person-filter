// Content script: finds candidate media on instagram.com, blurs it while a
// verdict is unknown, and asks the worker whether it shows someone on the
// blocklist.
//
// Three routes exist to get pixels, in order of preference:
//
//   1. CDN still images are identified by URL and fetched inside the extension,
//      which both dodges the tainted-canvas problem and lets verdicts be cached
//      by a stable media key.
//   2. Story and reel playback arrives over MSE as a `blob:` URL owned by this
//      origin, so frames can be read straight off a canvas here. A CSS filter
//      does not affect drawImage, so our own blur never feeds back into what the
//      detector sees.
//   3. If a readback is tainted after all (a plain cross-origin <video>), the
//      only remaining source is a screenshot of the tab — which *would* capture
//      our blur. That path therefore latches a single verdict per media item
//      instead of sampling continuously.
import { MSG } from '../shared/messages.js';

const CDN_HOSTS = ['cdninstagram.com', 'fbcdn.net'];
const CLASS = { pending: 'ifb-pending', blocked: 'ifb-blocked', revealed: 'ifb-revealed' };
// Consecutive clear frames needed before unblurring, so a momentary miss on a
// moving face does not flicker a story open.
const CLEAR_STREAK_TO_UNBLUR = 2;
// Frames are downscaled before being handed over; detection letterboxes to 640.
const FRAME_MAX_EDGE = 640;
const FRAME_QUALITY = 0.72;

let settings = null;
let blocklistSize = 0;
const states = new WeakMap();
const revealTimers = new WeakMap();
let frameCanvas = null;

const send = (type, payload) =>
  chrome.runtime.sendMessage({ type, payload }).catch(() => null);

const isActive = () => Boolean(settings?.enabled) && blocklistSize > 0;

/** Signed CDN query parameters rotate; the path is stable, so key on it. */
function mediaKey(src) {
  try {
    const url = new URL(src, location.href);
    return `${url.hostname}${url.pathname}`;
  } catch {
    return null;
  }
}

function isCdnImage(src) {
  try {
    const url = new URL(src, location.href);
    return url.protocol.startsWith('http') && CDN_HOSTS.some((host) => url.hostname.endsWith(host));
  } catch {
    return false;
  }
}

/**
 * Worth scanning? Judged on the larger of the rendered box and the source
 * resolution: Instagram renders post-header avatars at 32 px but serves them at
 * 150 px, and it is the source the detector actually sees.
 */
function isBigEnough(element) {
  const min = settings?.minMediaSize ?? 32;
  const rect = element.getBoundingClientRect();
  const width = Math.max(rect.width, element.naturalWidth || element.videoWidth || 0);
  const height = Math.max(rect.height, element.naturalHeight || element.videoHeight || 0);
  return width >= min && height >= min;
}

function isOnScreen(element) {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
}

function applyStatus(element, status) {
  const state = states.get(element);
  if (state) state.status = status;
  element.classList.toggle(CLASS.pending, status === 'pending');
  element.classList.toggle(CLASS.blocked, status === 'blocked');
  if (status !== 'blocked') element.classList.remove(CLASS.revealed);
  if (status === 'blocked' && settings?.blurStrength) {
    element.style.setProperty('--ifb-strength', `${settings.blurStrength}px`);
  }
}

function clearStatus(element) {
  element.classList.remove(CLASS.pending, CLASS.blocked, CLASS.revealed);
  element.style.removeProperty('--ifb-strength');
}

/** Record a verdict, with hysteresis so sampled media does not flicker. */
function applyVerdict(element, blocked) {
  const state = states.get(element);
  if (!state) return;
  if (blocked) {
    state.clearStreak = 0;
    applyStatus(element, 'blocked');
  } else {
    state.clearStreak = (state.clearStreak ?? 0) + 1;
    if (state.status !== 'blocked' || state.clearStreak >= CLEAR_STREAK_TO_UNBLUR) {
      applyStatus(element, 'clear');
    }
  }
}

// ---------------------------------------------------------- 1. CDN still image

async function scanImage(element) {
  const state = states.get(element);
  if (!state || state.inFlight) return;
  state.inFlight = true;
  try {
    const result = await send(MSG.scanImage, { url: element.currentSrc || element.src, key: state.key });
    // On failure the media is left as it is: still blurred under strict mode,
    // and eligible for another attempt the next time it scrolls into view.
    if (result?.ok) applyVerdict(element, result.blocked);
  } finally {
    state.inFlight = false;
  }
}

// ------------------------------------------------------- 2. local frame readback

function captureFrame(element) {
  const sourceWidth = element.videoWidth || element.naturalWidth || element.width;
  const sourceHeight = element.videoHeight || element.naturalHeight || element.height;
  if (!sourceWidth || !sourceHeight) return null;

  const ratio = Math.min(1, FRAME_MAX_EDGE / Math.max(sourceWidth, sourceHeight));
  if (!frameCanvas) frameCanvas = document.createElement('canvas');
  frameCanvas.width = Math.round(sourceWidth * ratio);
  frameCanvas.height = Math.round(sourceHeight * ratio);

  const ctx = frameCanvas.getContext('2d');
  ctx.drawImage(element, 0, 0, frameCanvas.width, frameCanvas.height);
  // Throws SecurityError when the media is cross-origin without CORS.
  return frameCanvas.toDataURL('image/jpeg', FRAME_QUALITY);
}

async function scanLocal(element) {
  const state = states.get(element);
  if (!state || state.inFlight || state.latched || document.hidden) return;
  if (element.tagName === 'VIDEO' && element.readyState < 2) return;
  if (!isOnScreen(element)) return;

  let dataUrl;
  try {
    dataUrl = captureFrame(element);
  } catch {
    state.opaque = true;
    await handleOpaque(element);
    return;
  }
  if (!dataUrl) return;

  state.inFlight = true;
  try {
    const result = await send(MSG.scanFrame, { dataUrl });
    if (result?.ok) applyVerdict(element, result.blocked);
  } finally {
    state.inFlight = false;
  }
}

// --------------------------------------------- 3. screenshot fallback (latched)

async function handleOpaque(element) {
  const state = states.get(element);
  if (!state) return;

  // A screenshot sees whatever the user sees, our blur included, so sampling in
  // a loop would oscillate. Under strict mode the honest answer is to leave
  // media we cannot inspect hidden; double-click still reveals it.
  if (settings.strictMode) {
    state.latched = true;
    applyStatus(element, 'blocked');
    liveRegions.delete(element);
    return;
  }

  state.inFlight = true;
  try {
    const rect = element.getBoundingClientRect();
    const result = await send(MSG.scanRegion, {
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      devicePixelRatio: window.devicePixelRatio || 1,
    });
    if (result?.ok) {
      // Latch until the element loads different media (see rearm below).
      state.latched = true;
      applyStatus(element, result.blocked ? 'blocked' : 'clear');
    }
  } finally {
    state.inFlight = false;
  }
}

// ------------------------------------------------------------------- tracking

function trackImage(element) {
  if (!isActive() || !isBigEnough(element)) return;
  const src = element.currentSrc || element.src;
  if (!src) return;

  // blob:/data: images cannot be re-fetched from the extension context, but they
  // belong to this origin and so can be read back locally.
  if (!isCdnImage(src)) {
    trackLocal(element);
    return;
  }

  const key = mediaKey(src);
  if (states.get(element)?.key === key) return;

  states.set(element, { kind: 'image', key, status: 'pending', inFlight: false, clearStreak: 0 });
  if (settings.strictMode) applyStatus(element, 'pending');
  intersection.observe(element);
}

function trackLocal(element) {
  if (!isActive() || !settings.scanVideo) return;
  if (states.get(element)?.kind === 'local' || !isBigEnough(element)) return;

  states.set(element, { kind: 'local', status: 'pending', inFlight: false, clearStreak: 0, latched: false });
  if (settings.strictMode) applyStatus(element, 'pending');
  if (element.tagName === 'VIDEO') rearmOnLoad(element);
  intersection.observe(element);
}

/** A new story segment or reel means the latched verdict no longer applies. */
function rearmOnLoad(element) {
  if (states.get(element)?.rearmed) return;
  states.get(element).rearmed = true;
  const reset = () => {
    const state = states.get(element);
    if (!state) return;
    state.latched = false;
    state.opaque = false;
    state.clearStreak = 0;
    if (settings?.strictMode) applyStatus(element, 'pending');
    scanLocal(element);
  };
  element.addEventListener('loadeddata', reset);
  element.addEventListener('emptied', reset);
}

// On-screen sampled media, driven by one shared timer rather than a timer each.
const liveRegions = new Set();
let regionTimer = null;

function pumpRegions() {
  if (document.hidden || !isActive()) return;
  for (const element of liveRegions) {
    if (!element.isConnected) liveRegions.delete(element);
    else scanLocal(element);
  }
}

function syncRegionTimer() {
  const wanted = liveRegions.size > 0 && isActive();
  if (wanted && !regionTimer) {
    regionTimer = setInterval(pumpRegions, settings?.videoIntervalMs ?? 900);
  } else if (!wanted && regionTimer) {
    clearInterval(regionTimer);
    regionTimer = null;
  }
}

// ------------------------------------------------------------------- observers

const intersection = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const element = entry.target;
    const state = states.get(element);
    if (!state) continue;

    if (state.kind === 'local') {
      if (entry.isIntersecting) {
        liveRegions.add(element);
        scanLocal(element);
      } else {
        liveRegions.delete(element);
      }
      syncRegionTimer();
    } else if (entry.isIntersecting && state.status === 'pending') {
      scanImage(element);
    }
  }
}, { rootMargin: '250px' });

function consider(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  if (node.tagName === 'IMG') trackImage(node);
  else if (node.tagName === 'VIDEO') trackLocal(node);
  const media = node.querySelectorAll?.('img, video');
  if (media) for (const element of media) consider(element);
}

const mutations = new MutationObserver((records) => {
  if (!isActive()) return;
  for (const record of records) {
    if (record.type === 'attributes') {
      consider(record.target);
    } else {
      for (const node of record.addedNodes) consider(node);
      for (const node of record.removedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) liveRegions.delete(node);
      }
    }
  }
  syncRegionTimer();
});

function rescanDocument() {
  if (!isActive()) {
    for (const element of document.querySelectorAll(`.${CLASS.pending}, .${CLASS.blocked}`)) clearStatus(element);
    liveRegions.clear();
    syncRegionTimer();
    return;
  }
  if (!settings.scanVideo) {
    for (const element of document.querySelectorAll('video')) {
      clearStatus(element);
      liveRegions.delete(element);
      states.delete(element);
    }
  }
  for (const element of document.querySelectorAll('img, video')) consider(element);
  syncRegionTimer();
}

// ------------------------------------------------------------- reveal gesture

document.addEventListener('dblclick', (event) => {
  const element = event.target;
  if (!(element instanceof Element) || !element.classList.contains(CLASS.blocked)) return;
  event.preventDefault();
  event.stopPropagation();

  element.classList.add(CLASS.revealed);
  clearTimeout(revealTimers.get(element));
  revealTimers.set(element, setTimeout(
    () => element.classList.remove(CLASS.revealed),
    (settings?.revealSeconds ?? 8) * 1000,
  ));
}, true);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pumpRegions();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== MSG.configChanged) return;
  settings = message.payload.settings;
  blocklistSize = message.payload.blocklistSize;
  if (regionTimer) { clearInterval(regionTimer); regionTimer = null; }
  rescanDocument();
});

(async function start() {
  const config = await send(MSG.getConfig);
  if (!config?.ok) return;
  settings = config.settings;
  blocklistSize = config.blocklistSize;

  mutations.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'srcset'],
  });
  rescanDocument();
  document.addEventListener('DOMContentLoaded', rescanDocument, { once: true });
})();
