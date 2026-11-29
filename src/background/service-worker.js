// Service worker: routes requests between the page, the UI and the offscreen
// engine, and owns everything that must not live in a short-lived context
// (settings, blocklist, screenshot throttling).
import { MSG, TARGET } from '../shared/messages.js';
import {
  addEntry, getBlocklist, getSettings,
  removeEntry, renameEntry, setSettings,
} from '../shared/store.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';

// Cleared whenever the blocklist changes or a fresh offscreen document appears,
// so references are pushed to the engine once rather than on every scan.
let referencesSynced = false;

let offscreenReady = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  referencesSynced = false;
  if (!offscreenReady) {
    offscreenReady = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS'],
        justification: 'Decode Instagram media and run on-device face recognition.',
      })
      .catch((error) => {
        // A parallel call may have created it first; anything else is real.
        if (!String(error?.message).includes('Only a single offscreen')) throw error;
      })
      .finally(() => { offscreenReady = null; });
  }
  await offscreenReady;
}

async function sendToEngine(type, payload) {
  const response = await chrome.runtime.sendMessage({ target: TARGET.offscreen, type, payload });
  if (!response) throw new Error('engine did not respond');
  return response;
}

async function syncReferences() {
  const records = await getBlocklist();
  // Embeddings travel in their stored base64 form; as JSON number arrays they
  // would be roughly seven times larger.
  await sendToEngine(MSG.engineSetReferences, {
    references: records.map(({ id, label, embedding }) => ({ id, label, embedding })),
  });
  referencesSynced = true;
}

async function callEngine(type, payload) {
  await ensureOffscreen();
  if (!referencesSynced && type !== MSG.engineSetReferences) await syncReferences();
  return sendToEngine(type, payload);
}

// Settings are read on every scan, so keep them in memory and drop the cache
// whenever storage changes.
let configCache = null;
async function getConfig() {
  if (!configCache) {
    const [settings, blocklist] = await Promise.all([getSettings(), getBlocklist()]);
    configCache = { settings, blocklistSize: blocklist.length };
  }
  return configCache;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  configCache = null;
  if (changes.blocklist) referencesSynced = false;
  if (changes.blocklist || changes.settings) {
    callEngine(MSG.engineInvalidate, {}).catch(() => {});
    broadcastConfigChange().catch(() => {});
  }
});

async function broadcastConfigChange() {
  const { settings, blocklistSize } = await getConfig();
  const tabs = await chrome.tabs.query({ url: 'https://*.instagram.com/*' });
  const payload = { settings, blocklistSize };
  await Promise.all(tabs.map((tab) =>
    chrome.tabs.sendMessage(tab.id, { type: MSG.configChanged, payload }).catch(() => {})));
}

/**
 * chrome.tabs.captureVisibleTab is hard-limited to two calls per second, and
 * screenshots are the only way to read cross-origin video frames, so captures
 * are serialised behind a minimum interval.
 */
const MIN_CAPTURE_INTERVAL_MS = 550;
let lastCaptureAt = 0;
let captureChain = Promise.resolve();

function captureVisible(windowId) {
  const run = captureChain.then(async () => {
    const wait = MIN_CAPTURE_INTERVAL_MS - (Date.now() - lastCaptureAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastCaptureAt = Date.now();
    return chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 70 });
  });
  captureChain = run.then(() => undefined, () => undefined);
  return run;
}

function scanOptions({ settings }) {
  return { threshold: settings.threshold, minFaceSize: 24 };
}

/** Scanning is pointless when the extension is off or nothing is enrolled. */
async function scannableConfig() {
  const config = await getConfig();
  if (!config.settings.enabled) {
    return { ...config, scannable: false, verdict: { ok: true, blocked: false, skipped: 'disabled' } };
  }
  if (!config.blocklistSize) {
    return { ...config, scannable: false, verdict: { ok: true, blocked: false, skipped: 'empty-blocklist' } };
  }
  return { ...config, scannable: true };
}

const handlers = {
  async [MSG.getConfig]() {
    const { settings, blocklistSize } = await getConfig();
    return { ok: true, settings, blocklistSize };
  },

  async [MSG.scanImage]({ url, key }) {
    const config = await scannableConfig();
    if (!config.scannable) return config.verdict;
    return callEngine(MSG.engineScanUrl, { url, key, options: scanOptions(config) });
  },

  async [MSG.scanFrame]({ dataUrl }) {
    const config = await scannableConfig();
    if (!config.scannable) return config.verdict;
    return callEngine(MSG.engineScanDataUrl, { dataUrl, options: scanOptions(config) });
  },

  async [MSG.scanRegion]({ rect, devicePixelRatio = 1 }, sender) {
    const config = await scannableConfig();
    if (!config.scannable) return config.verdict;

    const dataUrl = await captureVisible(sender?.tab?.windowId);
    if (!dataUrl) return { ok: false, error: 'capture-failed' };
    const crop = rect && {
      x: rect.x * devicePixelRatio,
      y: rect.y * devicePixelRatio,
      width: rect.width * devicePixelRatio,
      height: rect.height * devicePixelRatio,
    };
    return callEngine(MSG.engineScanDataUrl, { dataUrl, crop, options: scanOptions(config) });
  },

  async [MSG.enrollImage]({ dataUrl, label }) {
    const result = await callEngine(MSG.engineEnroll, { dataUrl });
    if (!result.ok) return result;
    const entry = await addEntry({
      label,
      embedding: new Float32Array(result.embedding),
      thumbnail: result.thumbnail,
    });
    return { ok: true, entry: { id: entry.id, label: entry.label, thumbnail: entry.thumbnail, createdAt: entry.createdAt } };
  },

  async [MSG.getState]() {
    const [settings, blocklist, engineStats] = await Promise.all([
      getSettings(),
      getBlocklist(),
      callEngine(MSG.engineStats, {}).catch(() => ({ stats: null })),
    ]);
    return {
      ok: true,
      settings,
      entries: blocklist.map(({ id, label, thumbnail, createdAt }) => ({ id, label, thumbnail, createdAt })),
      stats: engineStats.stats ?? null,
    };
  },

  async [MSG.updateSettings]({ patch }) {
    return { ok: true, settings: await setSettings(patch) };
  },

  async [MSG.deleteEntry]({ id }) {
    await removeEntry(id);
    return { ok: true };
  },

  async [MSG.renameEntry]({ id, label }) {
    await renameEntry(id, label);
    return { ok: true };
  },

  async [MSG.clearCache]() {
    return callEngine(MSG.engineInvalidate, {});
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Offscreen traffic is addressed explicitly and handled over there.
  if (message?.target === TARGET.offscreen) return false;
  const handler = handlers[message?.type];
  if (!handler) return false;

  handler(message.payload ?? {}, sender)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: String(error?.message ?? error) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => { ensureOffscreen().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { ensureOffscreen().catch(() => {}); });
