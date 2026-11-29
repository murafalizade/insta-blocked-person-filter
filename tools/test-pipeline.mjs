// End-to-end check of the recognition pipeline against real photographs:
// detection boxes, five-point alignment, and whether cosine similarity actually
// separates identities. Run with: node tools/test-pipeline.mjs <image dir>
import './browser-shims.mjs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { loadImage } from '@napi-rs/canvas';
import { ort } from '../src/engine/runtime.js';
import { FaceDetector } from '../src/engine/detector.js';
import { FaceRecognizer } from '../src/engine/recognizer.js';
import { cosine } from '../src/engine/matcher.js';

// The bundle build dynamically imports its WASM glue, so this must be a real URL.
ort.env.wasm.wasmPaths = pathToFileURL('node_modules/onnxruntime-web/dist/').href;
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.logLevel = 'error';

const dir = process.argv[2] ?? 'test-faces';
const files = process.argv.length > 3
  ? process.argv.slice(3)
  : ['obama_a.jpg', 'obama_b.jpg', 'biden.jpg', 'merkel.jpg'];

// obama_a and obama_b are the same person in very different photographs; every
// other pairing is a different person.
const SAME_PERSON = [['obama_a.jpg', 'obama_b.jpg']];
const MATCH_FLOOR = 0.5;
const IMPOSTOR_CEILING = 0.3;

async function session(path) {
  return ort.InferenceSession.create(new Uint8Array(await readFile(path)), {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
}

const detector = new FaceDetector(await session('models/det_scrfd500m.onnx'));
const recognizer = new FaceRecognizer(await session('models/rec_mbf.onnx'));

const embeddings = new Map();

for (const file of files) {
  const image = await loadImage(`${dir}/${file}`);
  const started = performance.now();
  const faces = await detector.detect(image, { size: 640, scoreThreshold: 0.5 });
  const detectMs = performance.now() - started;

  console.log(`\n${file}  ${image.width}x${image.height}  detect ${detectMs.toFixed(0)}ms  faces=${faces.length}`);
  for (const face of faces.slice(0, 3)) {
    console.log(
      `   score=${face.score.toFixed(3)} box=[${face.x1.toFixed(0)},${face.y1.toFixed(0)}` +
      ` ${(face.x2 - face.x1).toFixed(0)}x${(face.y2 - face.y1).toFixed(0)}]` +
      ` eyes=(${face.landmarks[0].toFixed(0)},${face.landmarks[1].toFixed(0)})` +
      `(${face.landmarks[2].toFixed(0)},${face.landmarks[3].toFixed(0)})`,
    );
  }
  if (!faces.length) continue;

  const area = (f) => (f.x2 - f.x1) * (f.y2 - f.y1);
  const largest = faces.reduce((best, f) => (area(f) > area(best) ? f : best));
  const t0 = performance.now();
  embeddings.set(file, await recognizer.embed(image, largest));
  console.log(`   embed ${(performance.now() - t0).toFixed(0)}ms`);
}

console.log('\ncosine similarity');
const names = [...embeddings.keys()];
const pad = Math.max(...names.map((n) => n.length));
console.log(' '.repeat(pad + 2) + names.map((n) => n.slice(0, 8).padStart(9)).join(''));
for (const a of names) {
  const row = names.map((b) => cosine(embeddings.get(a), embeddings.get(b)).toFixed(3).padStart(9));
  console.log(a.padEnd(pad + 2) + row.join(''));
}

// A detected face per input, a genuine pair well above the default threshold,
// and every impostor pair well below it.
const failures = [];
const report = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures.push(name);
};

console.log('');
report('a face was found in every image', embeddings.size === files.length,
  `${embeddings.size}/${files.length}`);

for (const [a, b] of SAME_PERSON) {
  if (!embeddings.has(a) || !embeddings.has(b)) continue;
  const score = cosine(embeddings.get(a), embeddings.get(b));
  report(`${a} matches ${b}`, score >= MATCH_FLOOR, `${score.toFixed(3)} >= ${MATCH_FLOOR}`);
}

const genuine = new Set(SAME_PERSON.flatMap(([a, b]) => [`${a}|${b}`, `${b}|${a}`]));
let worstImpostor = { score: -1 };
for (const a of names) {
  for (const b of names) {
    if (a === b || genuine.has(`${a}|${b}`)) continue;
    const score = cosine(embeddings.get(a), embeddings.get(b));
    if (score > worstImpostor.score) worstImpostor = { a, b, score };
  }
}
report('different people stay apart', worstImpostor.score < IMPOSTOR_CEILING,
  `worst ${worstImpostor.a}/${worstImpostor.b} = ${worstImpostor.score.toFixed(3)} < ${IMPOSTOR_CEILING}`);

console.log(failures.length ? `\n${failures.length} failing check(s)` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
