// ArcFace / MobileFaceNet embeddings (InsightFace buffalo_s recognition head).
// Input is a 112x112 RGB crop aligned onto the canonical five-point template,
// normalised as (x - 127.5)/127.5. Output is a 512-d vector; after L2
// normalisation, cosine similarity is a plain dot product.
import { ort } from './runtime.js';

import { CROP_SIZE, EMBEDDING_SIZE } from './constants.js';

export { EMBEDDING_SIZE };
const CROP = CROP_SIZE;
const MEAN = 127.5;
const SCALE = 1 / 127.5;

// Canonical landmark positions (left eye, right eye, nose, left mouth, right
// mouth) for a 112x112 crop, as used by every ArcFace-family model.
const TEMPLATE = new Float32Array([
  38.2946, 51.6963,
  73.5318, 51.5014,
  56.0252, 71.7366,
  41.5493, 92.3655,
  70.7299, 92.2041,
]);

/**
 * Least-squares similarity transform (uniform scale + rotation + translation)
 * mapping `src` point pairs onto `dst`, returned as canvas setTransform args.
 */
export function similarityTransform(src, dst, count = src.length / 2) {
  let sx = 0, sy = 0, dx = 0, dy = 0;
  for (let i = 0; i < count; i++) {
    sx += src[i * 2]; sy += src[i * 2 + 1];
    dx += dst[i * 2]; dy += dst[i * 2 + 1];
  }
  sx /= count; sy /= count; dx /= count; dy /= count;

  let dot = 0, cross = 0, norm = 0;
  for (let i = 0; i < count; i++) {
    const px = src[i * 2] - sx;
    const py = src[i * 2 + 1] - sy;
    const qx = dst[i * 2] - dx;
    const qy = dst[i * 2 + 1] - dy;
    dot += px * qx + py * qy;
    cross += px * qy - py * qx;
    norm += px * px + py * py;
  }
  if (norm === 0) return null;

  const a = dot / norm;
  const b = cross / norm;
  return { m00: a, m01: -b, m10: b, m11: a, tx: dx - (a * sx - b * sy), ty: dy - (b * sx + a * sy) };
}

export class FaceRecognizer {
  constructor(session) {
    this.session = session;
    this.inputName = session.inputNames[0];
    this.outputName = session.outputNames[0];
    this.canvas = new OffscreenCanvas(CROP, CROP);
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  /** Warp a detected face onto the 112x112 template. */
  alignCrop(source, face) {
    const transform = face.landmarks && similarityTransform(face.landmarks, TEMPLATE);
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.fillStyle = '#000';
    this.ctx.fillRect(0, 0, CROP, CROP);

    if (transform) {
      this.ctx.setTransform(transform.m00, transform.m10, transform.m01, transform.m11, transform.tx, transform.ty);
      this.ctx.drawImage(source, 0, 0);
    } else {
      // No usable landmarks: fall back to a padded square crop of the box.
      const w = face.x2 - face.x1;
      const h = face.y2 - face.y1;
      const pad = 0.15;
      this.ctx.drawImage(
        source,
        face.x1 - w * pad, face.y1 - h * pad, w * (1 + 2 * pad), h * (1 + 2 * pad),
        0, 0, CROP, CROP,
      );
    }
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    return this.ctx.getImageData(0, 0, CROP, CROP);
  }

  /** @returns {Promise<Float32Array>} L2-normalised 512-d embedding. */
  async embed(source, face) {
    const { data } = this.alignCrop(source, face);
    const plane = CROP * CROP;
    const chw = new Float32Array(plane * 3);
    for (let p = 0, q = 0; p < plane; p++, q += 4) {
      chw[p] = (data[q] - MEAN) * SCALE;
      chw[plane + p] = (data[q + 1] - MEAN) * SCALE;
      chw[2 * plane + p] = (data[q + 2] - MEAN) * SCALE;
    }

    const tensor = new ort.Tensor('float32', chw, [1, 3, CROP, CROP]);
    const outputs = await this.session.run({ [this.inputName]: tensor });
    const raw = outputs[this.outputName].data;

    const embedding = new Float32Array(EMBEDDING_SIZE);
    let sum = 0;
    for (let i = 0; i < EMBEDDING_SIZE; i++) sum += raw[i] * raw[i];
    const inv = 1 / (Math.sqrt(sum) || 1);
    for (let i = 0; i < EMBEDDING_SIZE; i++) embedding[i] = raw[i] * inv;
    return embedding;
  }

  /** Small JPEG thumbnail of the aligned crop, for the blocklist UI. */
  async thumbnail(source, face, quality = 0.7) {
    this.alignCrop(source, face);
    const blob = await this.canvas.convertToBlob({ type: 'image/jpeg', quality });
    const buffer = await blob.arrayBuffer();
    let binary = '';
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return `data:image/jpeg;base64,${btoa(binary)}`;
  }
}
