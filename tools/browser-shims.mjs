// Minimal browser surface so the engine modules can run under Node for tests:
// OffscreenCanvas, createImageBitmap, and a fetch that understands local paths.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { readFile } from 'node:fs/promises';

const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (/^https?:|^data:/.test(url)) return realFetch(input, init);
  const path = url.startsWith('file://') ? new URL(url).pathname : url;
  const bytes = await readFile(path);
  return new Response(bytes, { status: 200 });
};

class NodeOffscreenCanvas {
  constructor(width, height) {
    this.canvas = createCanvas(width, height);
  }
  get width() { return this.canvas.width; }
  set width(value) { this.canvas.width = value; }
  get height() { return this.canvas.height; }
  set height(value) { this.canvas.height = value; }
  getContext(type, options) { return this.canvas.getContext(type, options); }
  async convertToBlob({ type = 'image/png', quality = 0.8 } = {}) {
    const format = type === 'image/jpeg' ? 'jpeg' : 'png';
    const buffer = await this.canvas.encode(format, Math.round(quality * 100));
    return new Blob([buffer], { type });
  }
}

globalThis.OffscreenCanvas = NodeOffscreenCanvas;

globalThis.createImageBitmap = async (source) => {
  const buffer = source instanceof Blob
    ? Buffer.from(await source.arrayBuffer())
    : source;
  const image = await loadImage(buffer);
  image.close = () => {};
  return image;
};

export { loadImage };
