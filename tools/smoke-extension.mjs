// Loads dist/ into a real Chrome and exercises the extension end to end:
// offscreen creation, ONNX Runtime startup under the MV3 CSP, enrolment,
// storage, and a blocked/clear verdict pair.
//
//   node tools/smoke-extension.mjs [image dir]
//
// Set CHROME to pick a specific binary; otherwise a local install or a
// Chrome-for-Testing download is used.
import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';
import { MSG } from '../src/shared/messages.js';
import { findChrome } from './find-chrome.mjs';

const executablePath = await findChrome();
const imageDir = process.argv[2] ?? 'test-faces';

const asDataUrl = async (name) =>
  `data:image/jpeg;base64,${(await readFile(`${imageDir}/${name}`)).toString('base64')}`;

const [reference, samePerson, otherPerson] = await Promise.all([
  asDataUrl('obama_a.jpg'),
  asDataUrl('obama_b.jpg'),
  asDataUrl('biden.jpg'),
]);

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ['--disable-extensions-except=dist', '--load-extension=dist', '--no-sandbox'],
});

const failures = [];
const check = (name, condition, detail = '') => {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!condition) failures.push(name);
};

try {
  // The worker only spins up once something wakes it, so wait for its target.
  const workerTarget = await browser.waitForTarget(
    (target) => target.type() === 'service_worker' && target.url().includes('service-worker.js'),
    { timeout: 20000 },
  );
  const extensionId = new URL(workerTarget.url()).host;
  check('service worker registered', Boolean(extensionId), extensionId);

  // Messages must come from another context: chrome.runtime.sendMessage never
  // delivers to the sender's own onMessage listener. The options page is a real
  // client of the same API the UI uses.
  const ui = await browser.newPage();
  await ui.goto(`chrome-extension://${extensionId}/ui/options.html`, { waitUntil: 'domcontentloaded' });

  const call = (type, payload) =>
    ui.evaluate(
      (t, p) => new Promise((resolve) => chrome.runtime.sendMessage({ type: t, payload: p }, resolve)),
      type, payload,
    );

  const enrolled = await call(MSG.enrollImage, { dataUrl: reference, label: 'Reference' });
  check('engine loaded and enrolled a face', enrolled?.ok === true, enrolled?.error ?? enrolled?.reason ?? '');

  const state = await call(MSG.getState, {});
  check('blocklist persisted', state?.entries?.length === 1, `entries=${state?.entries?.length}`);
  check('thumbnail generated', Boolean(state?.entries?.[0]?.thumbnail?.startsWith('data:image/jpeg')));

  const hit = await call(MSG.scanFrame, { dataUrl: samePerson });
  check('same person is blocked', hit?.ok === true && hit.blocked === true,
    `score=${hit?.topMatch?.score?.toFixed(3)} faces=${hit?.faceCount} ${hit?.elapsedMs}ms`);

  const miss = await call(MSG.scanFrame, { dataUrl: otherPerson });
  check('different person is not blocked', miss?.ok === true && miss.blocked === false,
    `score=${miss?.topMatch?.score?.toFixed(3)} faces=${miss?.faceCount} ${miss?.elapsedMs}ms`);

  const stats = await call(MSG.getState, {});
  check('engine reports scans', (stats?.stats?.scans ?? 0) >= 2, JSON.stringify(stats?.stats));

  // The content script must load and run on an Instagram-shaped page.
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error.message)));
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    if (request.url() === 'https://www.instagram.com/') {
      request.respond({ contentType: 'text/html', body: '<!doctype html><title>t</title><body></body>' });
    } else request.continue();
  });
  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  check('content script runs without errors', errors.length === 0, errors.join(' | '));
  // Content-script CSS is not listed in document.styleSheets, so probe its effect.
  const blurFilter = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.className = 'ifb-blocked';
    document.body.append(probe);
    const filter = getComputedStyle(probe).filter;
    probe.remove();
    return filter;
  });
  check('blur stylesheet injected', blurFilter?.includes('blur'), blurFilter);
} finally {
  await browser.close();
}

console.log(failures.length ? `\n${failures.length} failing check(s)` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
