// Produces the README imagery by driving the real extension in Chrome: the UI
// in both themes, a before/after of the blur on a mock feed, and the rendered
// architecture diagram.
//
//   node tools/capture-docs.mjs
//
// The mock feed is served at https://www.instagram.com/ through request
// interception, so the content script, the worker and the engine all run exactly
// as they do on the live site — these are real verdicts, not mock-ups.
import puppeteer from 'puppeteer-core';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { MSG } from '../src/shared/messages.js';
import { findChrome } from './find-chrome.mjs';

const OUT = 'docs';
const FACES = 'test-faces';
const REFERENCE = 'obama_a.jpg';
const LABEL = 'Test reference (public-domain photo)';
// Blocked items on the mock feed: two tray avatars, one post avatar, one photo.
const EXPECTED_BLURS = 4;

await mkdir(OUT, { recursive: true });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await puppeteer.launch({
  executablePath: await findChrome(),
  headless: true,
  args: ['--disable-extensions-except=dist', '--load-extension=dist', '--no-sandbox', '--force-color-profile=srgb'],
});

const saved = [];
async function save(name, buffer) {
  const path = `${OUT}/${name}`;
  await writeFile(path, buffer);
  saved.push(`${path}  ${(buffer.length / 1024).toFixed(0)} KB`);
}

try {
  const workerTarget = await browser.waitForTarget(
    (target) => target.type() === 'service_worker' && target.url().includes('service-worker.js'),
    { timeout: 20000 },
  );
  const extensionId = new URL(workerTarget.url()).host;

  // Pages that show chrome of their own are captured in light mode so the whole
  // README reads as one piece; the popup also gets a dark capture.
  const light = async (page) => page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  const dark = async (page) => page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);

  const ui = await browser.newPage();
  await ui.setViewport({ width: 720, height: 200, deviceScaleFactor: 2 });
  await light(ui);
  await ui.goto(`chrome-extension://${extensionId}/ui/options.html`, { waitUntil: 'domcontentloaded' });

  const call = (type, payload) =>
    ui.evaluate(
      (t, p) => new Promise((resolve) => chrome.runtime.sendMessage({ type: t, payload: p }, resolve)),
      type, payload,
    );

  const dataUrl = `data:image/jpeg;base64,${(await readFile(`${FACES}/${REFERENCE}`)).toString('base64')}`;
  const enrolled = await call(MSG.enrollImage, { dataUrl, label: LABEL });
  if (!enrolled?.ok) throw new Error(`enrolment failed: ${enrolled?.error ?? enrolled?.reason}`);

  // --- the mock feed, with the extension off then on ------------------------
  const feedHtml = await readFile('docs/src/demo-feed.html');
  const page = await browser.newPage();
  await page.setViewport({ width: 380, height: 640, deviceScaleFactor: 2 });
  await light(page);
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === '/') return request.respond({ contentType: 'text/html', body: feedHtml });
    if (pathname.startsWith('/media/')) {
      return request.respond({
        contentType: 'image/jpeg',
        body: await readFile(`${FACES}/${pathname.replace('/media/', '')}`),
      });
    }
    return request.continue();
  });

  await call(MSG.updateSettings, { patch: { enabled: false } });
  await page.goto('https://www.instagram.com/', { waitUntil: 'networkidle0' });
  await wait(600);
  const before = await page.screenshot({ encoding: 'base64', fullPage: true });

  await call(MSG.updateSettings, { patch: { enabled: true } });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(
    (expected) => document.querySelectorAll('.ifb-blocked').length >= expected,
    { timeout: 30000, polling: 250 },
    EXPECTED_BLURS,
  );
  // Let the remaining verdicts settle so nothing is caught mid-transition.
  await wait(1200);
  const counts = await page.evaluate(() => ({
    blocked: document.querySelectorAll('.ifb-blocked').length,
    pending: document.querySelectorAll('.ifb-pending').length,
    images: document.querySelectorAll('img').length,
  }));
  console.log('mock feed:', JSON.stringify(counts));
  if (counts.blocked !== EXPECTED_BLURS) {
    throw new Error(`expected ${EXPECTED_BLURS} blurred items, got ${counts.blocked}`);
  }
  const after = await page.screenshot({ encoding: 'base64', fullPage: true });

  // --- the popup, in both themes --------------------------------------------
  const popup = await browser.newPage();
  await popup.setViewport({ width: 300, height: 200, deviceScaleFactor: 2 });
  await popup.goto(`chrome-extension://${extensionId}/ui/popup.html`, { waitUntil: 'domcontentloaded' });
  await light(popup);
  await wait(500);
  const popupLight = await popup.screenshot({ encoding: 'base64', fullPage: true });
  await dark(popup);
  await wait(200);
  const popupDark = await popup.screenshot({ encoding: 'base64', fullPage: true });

  // --- labelled composites --------------------------------------------------
  const board = await browser.newPage();
  await board.setViewport({ width: 400, height: 200, deviceScaleFactor: 2 });
  await board.goto(`file://${process.cwd()}/docs/src/composite.html`, { waitUntil: 'networkidle0' });

  const composite = async (name, items, { type = 'png', quality } = {}) => {
    await board.evaluate((list) => window.render(list), items);
    await save(name, await board.screenshot({ fullPage: true, type, ...(quality ? { quality } : {}) }));
  };

  await composite('demo.jpg', [
    { label: 'Extension off', note: 'every face visible', image: before },
    {
      label: 'Extension on',
      note: 'one person enrolled — both of their photos and their 32 px avatar are hidden, the other accounts are untouched',
      image: after,
      accent: true,
    },
  ], { type: 'jpeg', quality: 90 });

  await composite('popup.png', [
    { label: 'Popup', note: 'light', image: popupLight },
    { label: 'Popup', note: 'dark', image: popupDark, accent: true },
  ]);

  // --- options page and architecture diagram --------------------------------
  await ui.reload({ waitUntil: 'domcontentloaded' });
  await wait(400);
  await save('options.png', await ui.screenshot({ fullPage: true }));

  const diagram = await browser.newPage();
  await diagram.setViewport({ width: 1120, height: 200, deviceScaleFactor: 2 });
  await diagram.goto(`file://${process.cwd()}/docs/src/architecture.html`, { waitUntil: 'networkidle0' });
  await save('architecture.png', await diagram.screenshot({ fullPage: true }));
} finally {
  await browser.close();
}

console.log(saved.map((line) => `  ${line}`).join('\n'));
