// SCRFD-500M face detector (InsightFace buffalo_s).
//
// The graph takes a letterboxed square RGB image, normalised as (x - 127.5)/128,
// and emits nine tensors: per-stride scores, bbox distances and 5-point landmark
// offsets for strides 8/16/32 with two anchors per cell. Distances are relative
// to the anchor centre and expressed in stride units, so they get multiplied by
// the stride before being turned into absolute coordinates.
import { ort } from './runtime.js';

const STRIDES = [8, 16, 32];
const ANCHORS_PER_CELL = 2;
const MEAN = 127.5;
const SCALE = 1 / 128;

// Anchor centres only depend on the input size, so cache them per size.
const anchorCache = new Map();

function anchorCentres(size, stride) {
  const key = `${size}:${stride}`;
  const cached = anchorCache.get(key);
  if (cached) return cached;

  const cells = Math.ceil(size / stride);
  const centres = new Float32Array(cells * cells * ANCHORS_PER_CELL * 2);
  let i = 0;
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      for (let a = 0; a < ANCHORS_PER_CELL; a++) {
        centres[i++] = x * stride;
        centres[i++] = y * stride;
      }
    }
  }
  anchorCache.set(key, centres);
  return centres;
}

/**
 * Draw `source` into a size x size canvas, letterboxed at the top-left corner
 * (matching InsightFace's padding) and return the CHW float tensor plus the
 * scale factor needed to map detections back to source pixels.
 */
function preprocess(source, size, ctx) {
  const sw = source.width;
  const sh = source.height;
  const scale = Math.min(size / sw, size / sh);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(source, 0, 0, Math.round(sw * scale), Math.round(sh * scale));

  const { data } = ctx.getImageData(0, 0, size, size);
  const plane = size * size;
  const chw = new Float32Array(plane * 3);
  for (let p = 0, q = 0; p < plane; p++, q += 4) {
    chw[p] = (data[q] - MEAN) * SCALE;
    chw[plane + p] = (data[q + 1] - MEAN) * SCALE;
    chw[2 * plane + p] = (data[q + 2] - MEAN) * SCALE;
  }
  return { tensor: new ort.Tensor('float32', chw, [1, 3, size, size]), scale };
}

function intersectionOverUnion(a, b) {
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  const overlap = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (overlap === 0) return 0;
  const areaA = (a.x2 - a.x1) * (a.y2 - a.y1);
  const areaB = (b.x2 - b.x1) * (b.y2 - b.y1);
  return overlap / (areaA + areaB - overlap);
}

function nonMaxSuppression(candidates, iouThreshold, limit) {
  candidates.sort((p, q) => q.score - p.score);
  const kept = [];
  for (const candidate of candidates) {
    if (kept.every((k) => intersectionOverUnion(k, candidate) < iouThreshold)) {
      kept.push(candidate);
      if (kept.length >= limit) break;
    }
  }
  return kept;
}

export class FaceDetector {
  constructor(session) {
    this.session = session;
    this.inputName = session.inputNames[0];
    // Output order from the exported graph is scores(3), bboxes(3), landmarks(3),
    // each triple ordered by ascending stride.
    this.outputNames = session.outputNames;
    this.canvas = new OffscreenCanvas(1, 1);
  }

  /**
   * @returns {Array<{score:number, x1:number, y1:number, x2:number, y2:number,
   *                  landmarks:Float32Array}>} coordinates in source pixels.
   */
  async detect(source, { size = 640, scoreThreshold = 0.5, iouThreshold = 0.4, maxFaces = 12 } = {}) {
    if (this.canvas.width !== size) {
      this.canvas.width = size;
      this.canvas.height = size;
    }
    const ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    const { tensor, scale } = preprocess(source, size, ctx);

    const outputs = await this.session.run({ [this.inputName]: tensor });
    const candidates = [];

    for (let s = 0; s < STRIDES.length; s++) {
      const stride = STRIDES[s];
      const scores = outputs[this.outputNames[s]].data;
      const boxes = outputs[this.outputNames[s + 3]].data;
      const landmarks = outputs[this.outputNames[s + 6]].data;
      const centres = anchorCentres(size, stride);

      for (let i = 0; i < scores.length; i++) {
        const score = scores[i];
        if (score < scoreThreshold) continue;

        const cx = centres[i * 2];
        const cy = centres[i * 2 + 1];
        const b = i * 4;
        const box = {
          score,
          x1: (cx - boxes[b] * stride) / scale,
          y1: (cy - boxes[b + 1] * stride) / scale,
          x2: (cx + boxes[b + 2] * stride) / scale,
          y2: (cy + boxes[b + 3] * stride) / scale,
          landmarks: new Float32Array(10),
        };
        const k = i * 10;
        for (let p = 0; p < 5; p++) {
          box.landmarks[p * 2] = (cx + landmarks[k + p * 2] * stride) / scale;
          box.landmarks[p * 2 + 1] = (cy + landmarks[k + p * 2 + 1] * stride) / scale;
        }
        candidates.push(box);
      }
    }

    return nonMaxSuppression(candidates, iouThreshold, maxFaces);
  }
}
