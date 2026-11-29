// Bundles the extension into dist/ with esbuild and copies the static assets,
// the ONNX models and the ONNX Runtime WASM binary alongside it.
import { build, context } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

const watch = process.argv.includes('--watch');
const outdir = 'dist';

// Module entry points: the worker, the offscreen document and both UI pages
// are all loaded as ES modules.
const MODULE_ENTRY_POINTS = {
  'background/service-worker': 'src/background/service-worker.js',
  'offscreen/offscreen': 'src/offscreen/offscreen.js',
  'ui/popup': 'src/ui/popup.js',
  'ui/options': 'src/ui/options.js',
};

// A content script is injected as a classic script, so it is built as an IIFE.
const CONTENT_ENTRY_POINTS = { 'content/content': 'src/content/content.js' };

const STATIC_COPIES = [
  ['manifest.json', `${outdir}/manifest.json`],
  ['src/offscreen/offscreen.html', `${outdir}/offscreen/offscreen.html`],
  ['src/content/content.css', `${outdir}/content/content.css`],
  ['src/ui/popup.html', `${outdir}/ui/popup.html`],
  ['src/ui/options.html', `${outdir}/ui/options.html`],
  ['src/ui/ui.css', `${outdir}/ui/ui.css`],
  ['models', `${outdir}/models`],
  // Loaded at runtime via ort.env.wasm.wasmPaths.
  ['node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', `${outdir}/ort/ort-wasm-simd-threaded.wasm`],
  ['node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs', `${outdir}/ort/ort-wasm-simd-threaded.mjs`],
];

async function copyStatic() {
  for (const [from, to] of STATIC_COPIES) {
    await mkdir(to.split('/').slice(0, -1).join('/'), { recursive: true });
    await cp(from, to, { recursive: true });
  }
}

const shared = {
  outdir,
  bundle: true,
  target: 'chrome116',
  platform: 'browser',
  // Content scripts are classic scripts: no import statements may survive.
  splitting: false,
  sourcemap: watch ? 'inline' : false,
  minify: !watch,
  logLevel: 'info',
  define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
};

const configs = [
  { ...shared, entryPoints: MODULE_ENTRY_POINTS, format: 'esm' },
  { ...shared, entryPoints: CONTENT_ENTRY_POINTS, format: 'iife' },
];

await rm(outdir, { recursive: true, force: true });
await copyStatic();

if (watch) {
  for (const config of configs) {
    const ctx = await context(config);
    await ctx.watch();
  }
  console.log('watching…');
} else {
  await Promise.all(configs.map((config) => build(config)));
  console.log(`built ${outdir}/`);
}
