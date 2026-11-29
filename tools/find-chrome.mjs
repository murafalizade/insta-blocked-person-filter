// Locates a Chrome binary for the extension smoke test: an explicit CHROME
// override, a normal desktop install, or a Chrome-for-Testing download.
import { access } from 'node:fs/promises';
import { glob } from 'node:fs/promises';
import { homedir } from 'node:os';

const CANDIDATES = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const GLOBS = [
  `${homedir()}/.cache/puppeteer/chrome/*/chrome-*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  `${homedir()}/.cache/puppeteer/chrome/*/chrome-*/chrome`,
];

const exists = async (path) => {
  if (!path) return false;
  try { await access(path); return true; } catch { return false; }
};

export async function findChrome() {
  for (const candidate of CANDIDATES) {
    if (await exists(candidate)) return candidate;
  }
  for (const pattern of GLOBS) {
    for await (const match of glob(pattern)) return match;
  }
  throw new Error(
    'No Chrome found. Install one, or run: npx puppeteer browsers install chrome@stable',
  );
}
