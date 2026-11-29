// ONNX Runtime bootstrap. WASM execution provider only: the models are small
// enough that SIMD on one thread beats the cost of shipping the 28 MB JSEP
// binary, and extension pages are not cross-origin isolated so WASM threads
// (which need SharedArrayBuffer) are unavailable anyway.
import * as ort from 'onnxruntime-web/wasm';

let configured = false;

export function configureRuntime() {
  if (configured) return ort;
  ort.env.wasm.wasmPaths = chrome.runtime.getURL('ort/');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
  configured = true;
  return ort;
}

export async function createSession(modelPath) {
  configureRuntime();
  const response = await fetch(chrome.runtime.getURL(modelPath));
  if (!response.ok) throw new Error(`cannot load model ${modelPath}: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
}

export { ort };
