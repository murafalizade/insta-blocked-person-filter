// Cosine matching of a probe embedding against the enrolled blocklist.
//
// Embeddings are stored L2-normalised, so cosine similarity is a dot product.
// A person may have several reference photos; the person's score is the best
// score over their references, which is more robust than averaging embeddings
// across pose and lighting changes.
import { EMBEDDING_SIZE } from './constants.js';

export function cosine(a, b) {
  let sum = 0;
  for (let i = 0; i < EMBEDDING_SIZE; i++) sum += a[i] * b[i];
  return sum;
}

/**
 * @param {Float32Array} probe
 * @param {Array<{id:string, label:string, embedding:Float32Array}>} references
 * @param {number} threshold
 */
export function bestMatch(probe, references, threshold) {
  let best = null;
  for (const reference of references) {
    const score = cosine(probe, reference.embedding);
    if (!best || score > best.score) best = { id: reference.id, label: reference.label, score };
  }
  if (!best) return null;
  return { ...best, matched: best.score >= threshold };
}

export function encodeEmbedding(embedding) {
  const bytes = new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function decodeEmbedding(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}
