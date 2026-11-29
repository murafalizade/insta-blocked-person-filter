// The on-device pipeline: image -> faces -> embeddings -> blocklist verdict.
import { createSession } from './runtime.js';
import { FaceDetector } from './detector.js';
import { FaceRecognizer } from './recognizer.js';
import { bestMatch } from './matcher.js';

const DETECTOR_MODEL = 'models/det_scrfd500m.onnx';
const RECOGNIZER_MODEL = 'models/rec_mbf.onnx';

export class FaceEngine {
  constructor() {
    this.ready = null;
    this.detector = null;
    this.recognizer = null;
  }

  init() {
    if (!this.ready) {
      this.ready = (async () => {
        const [detectorSession, recognizerSession] = await Promise.all([
          createSession(DETECTOR_MODEL),
          createSession(RECOGNIZER_MODEL),
        ]);
        this.detector = new FaceDetector(detectorSession);
        this.recognizer = new FaceRecognizer(recognizerSession);
      })();
    }
    return this.ready;
  }

  /**
   * Detect every face in `source` and score it against the blocklist.
   * @param {ImageBitmap} source
   * @param {{references:Array, threshold:number, detectSize:number,
   *          minFaceSize:number, maxFaces:number}} options
   */
  async analyze(source, options) {
    await this.init();
    const {
      references = [],
      threshold = 0.42,
      detectSize = 640,
      minFaceSize = 24,
      maxFaces = 12,
      scoreThreshold = 0.5,
    } = options ?? {};

    const detections = await this.detector.detect(source, { size: detectSize, maxFaces, scoreThreshold });
    const faces = [];
    let blocked = null;

    for (const detection of detections) {
      const width = detection.x2 - detection.x1;
      const height = detection.y2 - detection.y1;
      // Faces smaller than this carry too little signal to identify reliably.
      if (Math.min(width, height) < minFaceSize) continue;

      const embedding = await this.recognizer.embed(source, detection);
      const match = references.length ? bestMatch(embedding, references, threshold) : null;
      const face = {
        box: { x: detection.x1, y: detection.y1, width, height },
        detectionScore: detection.score,
        match,
      };
      faces.push(face);
      if (match?.matched && (!blocked || match.score > blocked.match.score)) blocked = face;
    }

    return {
      width: source.width,
      height: source.height,
      faces,
      blocked: Boolean(blocked),
      topMatch: blocked?.match ?? faces.map((f) => f.match).filter(Boolean)
        .reduce((best, m) => (!best || m.score > best.score ? m : best), null),
    };
  }

  /** Enrol the largest face in `source` as a blocklist reference. */
  async enroll(source, { detectSize = 640, scoreThreshold = 0.4 } = {}) {
    await this.init();
    const detections = await this.detector.detect(source, { size: detectSize, maxFaces: 8, scoreThreshold });
    if (!detections.length) return null;

    const area = (d) => (d.x2 - d.x1) * (d.y2 - d.y1);
    const largest = detections.reduce((best, d) => (area(d) > area(best) ? d : best));
    const [embedding, thumbnail] = [
      await this.recognizer.embed(source, largest),
      await this.recognizer.thumbnail(source, largest),
    ];
    return { embedding, thumbnail, detectionScore: largest.score, faceCount: detections.length };
  }
}
