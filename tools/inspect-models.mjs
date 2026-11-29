// Dev utility: print input/output tensor metadata of the bundled ONNX models.
import * as ort from 'onnxruntime-web';

ort.env.wasm.numThreads = 1;

const describe = (meta) => {
  if (!meta) return '?';
  return `${meta.type ?? ''} [${(meta.shape ?? []).join(', ')}]`;
};

for (const file of ['models/det_scrfd500m.onnx', 'models/rec_mbf.onnx']) {
  const session = await ort.InferenceSession.create(file, { executionProviders: ['wasm'] });
  console.log('===', file);
  for (const name of session.inputNames) console.log('  IN  ', name, describe(session.inputMetadata?.[session.inputNames.indexOf(name)]));
  for (const name of session.outputNames) console.log('  OUT ', name, describe(session.outputMetadata?.[session.outputNames.indexOf(name)]));
}
