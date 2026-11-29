// Offscreen document: the only place the models live.
//
// It exists for two reasons. First, a service worker is torn down after ~30s
// idle, which would mean reloading 16 MB of weights constantly; an offscreen
// document persists. Second, fetching Instagram CDN media here (with the
// extension's host permissions) sidesteps the tainted-canvas problem that makes
// the pixels unreadable from a content script.
import { FaceEngine } from '../engine/engine.js';
import { decodeEmbedding } from '../engine/matcher.js';
import { MSG, TARGET } from '../shared/messages.js';

const engine = new FaceEngine();

// Pushed by the worker on startup and whenever the blocklist changes, so a scan
// request does not have to carry 512 floats per enrolled face.
let references = [];

// Verdicts are cached by a stable media key so scrolling back up is free.
const CACHE_LIMIT = 600;
const cache = new Map();
const stats = { scans: 0, cacheHits: 0, blocked: 0, errors: 0, lastScanMs: 0 };

// Decoding and inference are serialised: concurrent WASM sessions would just
// thrash a single thread, and this keeps the page responsive.
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function cacheGet(key) {
  if (!key || !cache.has(key)) return null;
  const value = cache.get(key);
  cache.delete(key);
  cache.set(key, value); // refresh LRU position
  return value;
}

function cacheSet(key, value) {
  if (!key) return value;
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return value;
}

/** Cap decode size: detection letterboxes to 640 anyway. */
const MAX_DECODE_EDGE = 1280;

async function decodeBlob(blob) {
  const probe = await createImageBitmap(blob);
  const longest = Math.max(probe.width, probe.height);
  if (longest <= MAX_DECODE_EDGE) return probe;
  const ratio = MAX_DECODE_EDGE / longest;
  const resized = await createImageBitmap(probe, {
    resizeWidth: Math.round(probe.width * ratio),
    resizeHeight: Math.round(probe.height * ratio),
    resizeQuality: 'medium',
  });
  probe.close();
  return resized;
}

async function fetchBitmap(url) {
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok) throw new Error(`fetch ${response.status}`);
  return decodeBlob(await response.blob());
}

async function dataUrlToBitmap(dataUrl) {
  const response = await fetch(dataUrl);
  return decodeBlob(await response.blob());
}

/**
 * Small avatars do not need a 640px detector pass; 320 is 4x cheaper and still
 * resolves a face that occupies most of the frame.
 */
function detectSizeFor(bitmap) {
  const longest = Math.max(bitmap.width, bitmap.height);
  if (longest <= 200) return 320;
  if (longest <= 480) return 480;
  return 640;
}

async function analyzeBitmap(bitmap, options) {
  const started = performance.now();
  try {
    const result = await engine.analyze(bitmap, {
      ...options,
      references,
      detectSize: options.detectSize ?? detectSizeFor(bitmap),
    });
    stats.scans += 1;
    stats.lastScanMs = Math.round(performance.now() - started);
    if (result.blocked) stats.blocked += 1;
    return {
      ok: true,
      blocked: result.blocked,
      faceCount: result.faces.length,
      topMatch: result.topMatch,
      boxes: result.faces.map((face) => face.box),
      elapsedMs: stats.lastScanMs,
    };
  } finally {
    bitmap.close();
  }
}

const handlers = {
  async [MSG.engineSetReferences](payload) {
    references = (payload.references ?? []).map((reference) => ({
      id: reference.id,
      label: reference.label,
      embedding: decodeEmbedding(reference.embedding),
    }));
    cache.clear();
    return { ok: true, count: references.length };
  },

  async [MSG.engineScanUrl]({ url, key, options }) {
    const cached = cacheGet(key);
    if (cached) {
      stats.cacheHits += 1;
      return { ...cached, cached: true };
    }
    const bitmap = await fetchBitmap(url);
    return cacheSet(key, await analyzeBitmap(bitmap, options));
  },

  async [MSG.engineScanDataUrl]({ dataUrl, crop, options }) {
    let bitmap = await dataUrlToBitmap(dataUrl);
    if (crop) {
      const x = Math.max(0, Math.round(crop.x));
      const y = Math.max(0, Math.round(crop.y));
      const width = Math.min(bitmap.width - x, Math.round(crop.width));
      const height = Math.min(bitmap.height - y, Math.round(crop.height));
      if (width > 8 && height > 8) {
        const cropped = await createImageBitmap(bitmap, x, y, width, height);
        bitmap.close();
        bitmap = cropped;
      }
    }
    return analyzeBitmap(bitmap, options);
  },

  async [MSG.engineEnroll]({ dataUrl, options }) {
    const bitmap = await dataUrlToBitmap(dataUrl);
    try {
      const result = await engine.enroll(bitmap, options);
      if (!result) return { ok: false, reason: 'no-face' };
      return {
        ok: true,
        embedding: Array.from(result.embedding),
        thumbnail: result.thumbnail,
        faceCount: result.faceCount,
        detectionScore: result.detectionScore,
      };
    } finally {
      bitmap.close();
    }
  },

  async [MSG.engineInvalidate]() {
    cache.clear();
    return { ok: true };
  },

  async [MSG.engineStats]() {
    return { ok: true, stats: { ...stats, cacheSize: cache.size, references: references.length } };
  },
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== TARGET.offscreen) return false;
  const handler = handlers[message.type];
  if (!handler) return false;

  enqueue(() => handler(message.payload ?? {}))
    .then(sendResponse)
    .catch((error) => {
      stats.errors += 1;
      sendResponse({ ok: false, error: String(error?.message ?? error) });
    });
  return true; // response is async
});

// Warm the models up so the first real scan is not the one paying for it.
engine.init().catch((error) => console.error('[ifb] engine init failed', error));
