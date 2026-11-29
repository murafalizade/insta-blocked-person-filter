import { MSG } from '../shared/messages.js';

const send = (type, payload) => chrome.runtime.sendMessage({ type, payload });
const $ = (id) => document.getElementById(id);

function setStatus(text, isError = false) {
  const status = $('status');
  status.textContent = text;
  status.classList.toggle('error', isError);
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function renderEntries(entries) {
  $('summary').textContent = entries.length
    ? `${entries.length} reference${entries.length === 1 ? '' : 's'}`
    : 'empty';

  const container = $('entries');
  container.textContent = '';
  if (!entries.length) {
    container.innerHTML = '<span class="muted">Nothing blocked yet. Instagram stays untouched until you add a face.</span>';
    return;
  }

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'entry';

    const thumb = document.createElement('img');
    thumb.src = entry.thumbnail;
    thumb.alt = entry.label;

    const name = document.createElement('input');
    name.type = 'text';
    name.value = entry.label;
    name.className = 'grow';
    name.addEventListener('change', () => send(MSG.renameEntry, { id: entry.id, label: name.value }));

    const remove = document.createElement('button');
    remove.className = 'ghost';
    remove.textContent = 'Remove';
    remove.addEventListener('click', async () => {
      await send(MSG.deleteEntry, { id: entry.id });
      refresh();
    });

    row.append(thumb, name, remove);
    container.append(row);
  }
}

function paintSettings(settings) {
  $('threshold').value = settings.threshold;
  $('thresholdValue').textContent = settings.threshold.toFixed(2);
  $('minMediaSize').value = settings.minMediaSize;
  $('videoIntervalMs').value = settings.videoIntervalMs;
  $('revealSeconds').value = settings.revealSeconds;
}

async function refresh() {
  const state = await send(MSG.getState, {});
  renderEntries(state.entries);
  paintSettings(state.settings);
}

async function enroll(files) {
  const label = $('label').value;
  let added = 0;
  const failures = [];

  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    setStatus(`Analysing ${file.name}…`);
    try {
      const dataUrl = await readAsDataUrl(file);
      const result = await send(MSG.enrollImage, { dataUrl, label: label || file.name.replace(/\.[^.]+$/, '') });
      if (result?.ok) added += 1;
      else failures.push(`${file.name}: ${result?.reason === 'no-face' ? 'no face found' : result?.error ?? 'failed'}`);
    } catch (error) {
      failures.push(`${file.name}: ${error.message}`);
    }
  }

  setStatus(
    [added ? `Added ${added} reference${added === 1 ? '' : 's'}.` : '', ...failures].filter(Boolean).join(' '),
    failures.length > 0,
  );
  await refresh();
}

$('dropzone').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (event) => {
  enroll([...event.target.files]);
  event.target.value = '';
});

for (const type of ['dragenter', 'dragover']) {
  $('dropzone').addEventListener(type, (event) => {
    event.preventDefault();
    $('dropzone').classList.add('hot');
  });
}
for (const type of ['dragleave', 'drop']) {
  $('dropzone').addEventListener(type, () => $('dropzone').classList.remove('hot'));
}
$('dropzone').addEventListener('drop', (event) => {
  event.preventDefault();
  enroll([...event.dataTransfer.files]);
});

$('threshold').addEventListener('input', (event) => {
  $('thresholdValue').textContent = Number(event.target.value).toFixed(2);
});
$('threshold').addEventListener('change', (event) =>
  send(MSG.updateSettings, { patch: { threshold: Number(event.target.value) } }));

for (const id of ['minMediaSize', 'videoIntervalMs', 'revealSeconds']) {
  $(id).addEventListener('change', (event) =>
    send(MSG.updateSettings, { patch: { [id]: Number(event.target.value) } }));
}

refresh();
