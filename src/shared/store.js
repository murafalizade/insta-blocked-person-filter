// Settings and blocklist persistence, shared by the worker and the UI pages.
import { encodeEmbedding } from '../engine/matcher.js';

export const DEFAULT_SETTINGS = {
  enabled: true,
  // Cosine similarity above which a face counts as a blocklist hit. MobileFaceNet
  // embeddings separate identities around 0.4; raise it to cut false positives.
  threshold: 0.42,
  blurStrength: 26,
  // Blur candidate media before its verdict is known, so nothing flashes through.
  strictMode: true,
  scanVideo: true,
  videoIntervalMs: 900,
  // Post-header avatars render at 32 px, so the floor has to reach them.
  minMediaSize: 32,
  revealSeconds: 8,
};

const SETTINGS_KEY = 'settings';
const BLOCKLIST_KEY = 'blocklist';

export async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] ?? {}) };
}

export async function setSettings(patch) {
  const settings = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  return settings;
}

/** Raw records as persisted (embeddings base64-encoded). */
export async function getBlocklist() {
  const stored = await chrome.storage.local.get(BLOCKLIST_KEY);
  return stored[BLOCKLIST_KEY] ?? [];
}

export async function addEntry({ label, embedding, thumbnail }) {
  const records = await getBlocklist();
  const entry = {
    id: crypto.randomUUID(),
    label: label?.trim() || 'Unnamed',
    embedding: encodeEmbedding(embedding),
    thumbnail,
    createdAt: Date.now(),
  };
  records.push(entry);
  await chrome.storage.local.set({ [BLOCKLIST_KEY]: records });
  return entry;
}

export async function removeEntry(id) {
  const records = (await getBlocklist()).filter((record) => record.id !== id);
  await chrome.storage.local.set({ [BLOCKLIST_KEY]: records });
  return records;
}

export async function renameEntry(id, label) {
  const records = await getBlocklist();
  const entry = records.find((record) => record.id === id);
  if (!entry) return null;
  entry.label = label?.trim() || entry.label;
  await chrome.storage.local.set({ [BLOCKLIST_KEY]: records });
  return entry;
}
