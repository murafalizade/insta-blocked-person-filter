import { MSG } from '../shared/messages.js';

const send = (type, payload) => chrome.runtime.sendMessage({ type, payload });
const $ = (id) => document.getElementById(id);

let settings = null;

function renderStats(stats) {
  const rows = stats
    ? [
        ['Scans', stats.scans],
        ['Cache hits', stats.cacheHits],
        ['Blurred', stats.blocked],
        ['Last scan', `${stats.lastScanMs} ms`],
      ]
    : [['Engine', 'idle']];
  $('stats').innerHTML = rows
    .map(([label, value]) => `<span class="muted">${label}</span><span>${value}</span>`)
    .join('');
}

function paint(state) {
  settings = state.settings;
  $('enabled').checked = settings.enabled;
  $('strict').checked = settings.strictMode;
  $('video').checked = settings.scanVideo;
  $('strength').value = settings.blurStrength;
  $('strengthValue').textContent = `${settings.blurStrength}px`;
  $('threshold').value = settings.threshold;
  $('thresholdValue').textContent = settings.threshold.toFixed(2);
  $('count').textContent = state.entries.length
    ? `${state.entries.length} face${state.entries.length === 1 ? '' : 's'} blocked`
    : 'No faces added yet';
  renderStats(state.stats);
}

async function patch(update) {
  const response = await send(MSG.updateSettings, { patch: update });
  settings = response.settings;
}

$('enabled').addEventListener('change', (event) => patch({ enabled: event.target.checked }));
$('strict').addEventListener('change', (event) => patch({ strictMode: event.target.checked }));
$('video').addEventListener('change', (event) => patch({ scanVideo: event.target.checked }));

$('strength').addEventListener('input', (event) => {
  $('strengthValue').textContent = `${event.target.value}px`;
});
$('strength').addEventListener('change', (event) => patch({ blurStrength: Number(event.target.value) }));

$('threshold').addEventListener('input', (event) => {
  $('thresholdValue').textContent = Number(event.target.value).toFixed(2);
});
$('threshold').addEventListener('change', (event) => patch({ threshold: Number(event.target.value) }));

$('manage').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('clearCache').addEventListener('click', async () => {
  await send(MSG.clearCache, {});
  paint(await send(MSG.getState, {}));
});

paint(await send(MSG.getState, {}));
