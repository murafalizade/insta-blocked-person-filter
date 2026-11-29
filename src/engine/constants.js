// Shape constants shared by code that must not pull in the ONNX runtime
// (the service worker and the UI pages import the matcher, not the models).
export const EMBEDDING_SIZE = 512;
export const CROP_SIZE = 112;
