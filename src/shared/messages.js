// Message envelope names shared across worker, offscreen document, content
// script and UI pages. `target` keeps the three onMessage listeners from
// stepping on each other.
export const TARGET = {
  worker: 'worker',
  offscreen: 'offscreen',
};

export const MSG = {
  // content script -> worker
  scanImage: 'scan-image',
  scanFrame: 'scan-frame',
  scanRegion: 'scan-region',
  getConfig: 'get-config',
  // UI -> worker
  enrollImage: 'enroll-image',
  getState: 'get-state',
  updateSettings: 'update-settings',
  deleteEntry: 'delete-entry',
  renameEntry: 'rename-entry',
  clearCache: 'clear-cache',
  // worker -> offscreen
  engineSetReferences: 'engine-set-references',
  engineScanUrl: 'engine-scan-url',
  engineScanDataUrl: 'engine-scan-data-url',
  engineEnroll: 'engine-enroll',
  engineInvalidate: 'engine-invalidate',
  engineStats: 'engine-stats',
  // worker -> content script
  configChanged: 'config-changed',
};
