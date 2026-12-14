import * as db from './db.js';
import { makeZip, readZipBytes } from './zip.js';
import { processImage, prepareImported } from './image.js';

const $ = (selector, root = document) => root.querySelector(selector);
const main = $('#main');
const toastEl = $('#toast');
const busyEl = $('#busy');
const busyText = $('#busyText');
const fileInput = $('#fileInput');
const importInput = $('#importInput');
const viewer = $('#viewer');
const viewerImg = $('#viewerImg');

const state = {
  notebooks: [],
  notebook: null,
  photos: [],
  queue: [],
  failed: [],
  selectedNotebook: 'new',
  uploadTarget: null,
  uploadPushed: false,
  appendMode: false,
  newName: '',
  reorder: false,
  selPage: null,
  menu: null,
  urls: [],
  busy: false,
};

let currentView = 'home';
let toastTimer = 0;

/* ---------- small helpers ---------- */

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function trackUrl(url) {
  state.urls.push(url);
  return url;
}

function releaseUrls() {
  for (const url of state.urls) {
    try { URL.revokeObjectURL(url); } catch (err) { /* ignore */ }
  }
  state.urls = [];
}

function toast(message, kind = '', ms = 3400) {
  toastEl.textContent = message;
  toastEl.className = 'toast show' + (kind ? ' ' + kind : '');
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('show');
    toastEl.hidden = true;
  }, ms);
}

function setBusy(on, text = 'Working…') {
  state.busy = on;
  if (on) {
    busyText.textContent = text;
    busyEl.hidden = false;
  } else {
    busyEl.hidden = true;
  }
}

function setHeader(title, showBack) {
  $('#title').textContent = title;
  $('#backBtn').hidden = !showBack;
  document.title = title && title !== 'Element Notes' ? title + ' · Element Notes' : 'Element Notes';
}

function show(view) {
  if (currentView !== view) {
    state.menu = null;
    currentView = view;
    for (const name of ['home', 'upload', 'notebook']) {
      $('#view-' + name).hidden = name !== view;
    }
    window.scrollTo(0, 0);
  }
}

function slug(value) {
  return String(value || 'notebook')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'notebook';
}

function pad(value) {
  return String(value).padStart(3, '0');
}

/* ---------- navigation (Back gesture) ---------- */

// Each screen above home, each dialog and the viewer push one history entry.
// A Back gesture then closes exactly one of them.
const nav = { stack: [] };

function pushLayer(onBack) {
  nav.stack.push(onBack);
  try { history.pushState({ enDepth: nav.stack.length }, ''); } catch (err) { /* ignore */ }
}

function replaceTopLayer(onBack) {
  if (!nav.stack.length) { pushLayer(onBack); return; }
  nav.stack[nav.stack.length - 1] = onBack;
  try { history.replaceState({ enDepth: nav.stack.length }, ''); } catch (err) { /* ignore */ }
}

function backLayer() {
  if (nav.stack.length) {
    history.back();
    return true;
  }
  return false;
}

function resetNav() {
  const extra = nav.stack.length;
  nav.stack = [];
  if (extra) history.go(-extra);
}

window.addEventListener('popstate', (event) => {
  const depth = (event.state && event.state.enDepth) || 0;
  if (nav.stack.length <= depth) return;
  const onBack = nav.stack.pop();
  if (!onBack) return;
  try {
    onBack();
  } catch (err) {
    console.error(err);
  }
});

/* ---------- dialogs ---------- */

let modalOpen = false;

function openModal({ title, message = '', input = null, buttons }) {
  return new Promise((resolve) => {
    if (modalOpen) { resolve(null); return; }
    modalOpen = true;

    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    const buttonsHtml = buttons
      .map((b, i) => `<button class="modal-btn ${b.kind || ''}" type="button" data-i="${i}">${esc(b.label)}</button>`)
      .join('');
    wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
      <h3>${esc(title)}</h3>
      ${message ? `<p class="muted">${esc(message)}</p>` : ''}
      ${input !== null ? `<input class="text-input" id="modalInput" type="text" maxlength="60" value="${esc(input)}" placeholder="Notebook name">` : ''}
      <div class="modal-actions">${buttonsHtml}</div>
    </div>`;
    document.body.appendChild(wrap);

    const inputEl = wrap.querySelector('#modalInput');
    if (inputEl) setTimeout(() => { try { inputEl.focus(); inputEl.select(); } catch (err) { /* ignore */ } }, 60);

    let finished = false;
    let choiceMade = false;
    let chosen = null;

    const finish = (value) => {
      if (finished) return;
      finished = true;
      modalOpen = false;
      wrap.remove();
      resolve(value);
    };

    // The promise resolves only after the dialog's history entry is gone, so
    // the code that follows a choice never runs before Back is in sync.
    const onBack = () => finish(choiceMade ? chosen : null);
    const choose = (value) => {
      if (choiceMade) return;
      choiceMade = true;
      chosen = value;
      wrap.remove();
      history.back();
    };

    pushLayer(onBack);

    wrap.addEventListener('click', (event) => {
      if (event.target === wrap) { choose(null); return; }
      const button = event.target.closest('.modal-btn');
      if (!button) return;
      const choice = buttons[Number(button.dataset.i)];
      if (choice.value === '__input__') {
        const text = (inputEl ? inputEl.value : '').trim();
        if (!text) { inputEl && inputEl.focus(); return; }
        choose(text);
      } else {
        choose(choice.value);
      }
    });

    if (inputEl) {
      inputEl.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const text = inputEl.value.trim();
        if (text) choose(text);
      });
    }
  });
}

function confirmDelete(title, message, label = 'Delete') {
  return openModal({
    title,
    message,
    buttons: [
      { label: 'Cancel', value: false, kind: 'ghost' },
      { label, value: true, kind: 'danger' },
    ],
  }).then((value) => value === true);
}

/* ---------- storage permission ---------- */

async function ensurePersistent() {
  try {
    if (!navigator.storage || !navigator.storage.persist) return;
    if (await navigator.storage.persisted()) return;
    await navigator.storage.persist();
  } catch (err) { /* not supported: fine */ }
}

/* ---------- menus ---------- */

const menuIcon = '&#8943;';

function menuButton(act, open, label) {
  return `<button class="icon-btn" type="button" data-act="${act}"
    aria-label="${label}" aria-haspopup="true" aria-expanded="${open ? 'true' : 'false'}">${menuIcon}</button>`;
}

/* ---------- home ---------- */

async function renderHome() {
  releaseUrls();
  setHeader('Element Notes', false);
  show('home');

  const notebooks = await db.listNotebooks();
  state.notebooks = notebooks;

  const rows = [];
  for (const notebook of notebooks) {
    const info = await db.notebookInfo(notebook.id);
    rows.push({ ...notebook, count: info.count, cover: info.cover });
  }

  const cards = rows.map((notebook) => {
    const cover = notebook.cover
      ? `<img src="${trackUrl(URL.createObjectURL(notebook.cover))}" alt="" loading="lazy">`
      : `<div class="cover-empty">${esc((notebook.name || '?').slice(0, 1).toUpperCase())}</div>`;
    const count = notebook.count === 1 ? '1 page' : notebook.count + ' pages';
    return `<button class="nb-card" type="button" data-act="open-notebook" data-id="${esc(notebook.id)}">
      <div class="nb-cover">${cover}</div>
      <div class="nb-info">
        <span class="nb-name">${esc(notebook.name)}</span>
        <span class="muted small-text">${count}</span>
      </div>
    </button>`;
  }).join('');

  let tipDismissed = false;
  try { tipDismissed = localStorage.getItem('en-tip-dismissed') === '1'; } catch (err) { tipDismissed = true; }
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const showTip = !tipDismissed && !standalone;
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/.test(ua);
  const installTip = isIOS
    ? 'In Safari, tap Share, then <b>Add to Home Screen</b>. Element Notes then opens like an app and works offline.'
    : isAndroid
      ? 'In Chrome, tap the <b>menu</b>, then <b>Install app</b>. Element Notes then opens like an app and works offline.'
      : 'In your browser menu, choose <b>Install app</b> or <b>Add to Home Screen</b>. Element Notes then opens like an app and works offline.';

  $('#view-home').innerHTML = `
    <div class="section-head">
      <h2>Notebooks ${rows.length ? `<span class="muted small-text">${rows.length}</span>` : ''}</h2>
      <div class="menu-wrap">
        ${menuButton('home-menu', state.menu === 'home', 'More options')}
        ${state.menu === 'home' ? `<div class="menu" role="menu">
          <button type="button" data-act="import-backup">Import backup</button>
          ${rows.length ? `<button type="button" data-act="export-all">Export all</button>` : ''}
        </div>` : ''}
      </div>
    </div>
    ${rows.length
      ? `<div class="nb-grid">${cards}</div>`
      : `<div class="empty"><p>No notebooks yet.</p><p class="muted">Tap <b>Add notes</b> and pick photos of your pages.</p></div>`}
    ${showTip ? `<div class="card tip">
      <h3>Install Element Notes</h3>
      <p>${installTip}</p>
      <button class="ghost small" type="button" data-act="dismiss-tip">Got it</button>
    </div>` : ''}
    ${rows.length ? `<p class="note">Your notes live on this phone only. Export a backup now and then.</p>` : ''}
    <div class="bottom-bar">
      <button class="primary block big" type="button" data-act="add-notes">+ Add notes</button>
    </div>
  `;
}

/* ---------- upload ---------- */

async function startUpload(notebookId) {
  state.uploadTarget = notebookId || null;
  state.queue = [];
  state.failed = [];
  state.newName = '';
  state.appendMode = false;
  state.uploadPushed = false;
  state.selectedNotebook = notebookId || 'new';
  fileInput.click();
}

function moveQueue(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= state.queue.length) return;
  const list = state.queue;
  const item = list[index];
  list[index] = list[target];
  list[target] = item;
  renderUpload();
}

function removeQueue(index) {
  state.queue.splice(index, 1);
  renderUpload();
}

async function addFiles(files) {
  const append = state.appendMode && state.queue.length > 0;
  if (!append) state.queue = [];
  state.failed = [];
  state.appendMode = false;

  state.notebooks = await db.listNotebooks();
  setBusy(true, files.length === 1 ? 'Preparing photo…' : `Preparing 0 of ${files.length}…`);

  for (let i = 0; i < files.length; i++) {
    setBusy(true, `Preparing ${i + 1} of ${files.length}…`);
    try {
      const prepared = await processImage(files[i]);
      state.queue.push({ ...prepared, name: files[i].name || 'photo' });
    } catch (err) {
      state.failed.push(files[i].name || 'file');
    }
  }

  setBusy(false);

  if (!state.queue.length) {
    if (state.failed.length) {
      toast('No photos could be read. Use JPEG or PNG. This browser may not support HEIC.', 'error', 6000);
    }
    state.failed = [];
    if (state.uploadTarget) {
      // Add pages failed: stay on the notebook the user came from.
      await openNotebook(state.uploadTarget, { nav: nav.stack.length ? 'none' : 'push' });
    } else {
      await renderHome();
    }
    return;
  }

  renderUpload();
}

function renderUpload() {
  releaseUrls();
  setHeader('New notes', true);
  show('upload');

  if (!state.uploadPushed) {
    state.uploadPushed = true;
    pushLayer(handleUploadBack);
  }

  const items = state.queue;
  const tiles = items.map((item, index) => `
    <div class="tile">
      <img src="${trackUrl(URL.createObjectURL(item.thumb))}" alt="Page ${index + 1}">
      <span class="num">${index + 1}</span>
      <div class="tile-tools">
        <button type="button" data-act="q-left" data-i="${index}" aria-label="Move page ${index + 1} earlier" ${index === 0 ? 'disabled' : ''}>&#8592;</button>
        <button type="button" data-act="q-right" data-i="${index}" aria-label="Move page ${index + 1} later" ${index === items.length - 1 ? 'disabled' : ''}>&#8594;</button>
        <button type="button" data-act="q-remove" data-i="${index}" aria-label="Remove page ${index + 1}">&#10005;</button>
      </div>
    </div>`).join('');

  const choices = state.notebooks.map((notebook) => `
    <label class="choice">
      <input type="radio" name="nb" value="${esc(notebook.id)}" ${state.selectedNotebook === notebook.id ? 'checked' : ''}>
      <span class="choice-name">${esc(notebook.name)}</span>
    </label>`).join('');

  const isNew = state.selectedNotebook === 'new' || !state.notebooks.length;

  $('#view-upload').innerHTML = `
    <div class="screen-head">
      <h2>${items.length} ${items.length === 1 ? 'photo' : 'photos'} selected</h2>
      <p class="muted">Check the order. Number 1 is the first page.</p>
    </div>
    ${state.failed.length
      ? `<div class="alert">${state.failed.length} file${state.failed.length === 1 ? '' : 's'} could not be read: ${esc(state.failed.join(', '))}. Use JPEG or PNG.</div>`
      : ''}
    <div class="photo-grid">${tiles}</div>
    <button class="ghost block" type="button" data-act="add-more">Add more photos</button>
    <h3 class="sub">Save to notebook</h3>
    <div class="choices">
      ${choices}
      <label class="choice">
        <input type="radio" name="nb" value="new" ${isNew ? 'checked' : ''}>
        <span class="choice-name">New notebook</span>
      </label>
    </div>
    <input id="newNbName" class="text-input" type="text" maxlength="60" placeholder="Notebook name (for example Biology 101)" value="${esc(state.newName)}">
    <div class="bottom-bar">
      <button class="primary block big" type="button" data-act="save-batch" ${items.length ? '' : 'disabled'}>
        Save ${items.length} ${items.length === 1 ? 'page' : 'pages'}
      </button>
    </div>
  `;
}

async function handleUploadBack() {
  state.uploadPushed = false;

  if (state.queue.length) {
    const discard = await openModal({
      title: 'Discard these photos?',
      message: 'The selected photos will not be saved to this device.',
      buttons: [
        { label: 'Keep editing', value: false, kind: 'ghost' },
        { label: 'Discard', value: true, kind: 'danger' },
      ],
    });
    if (!discard) {
      // Wait for the dialog's history.back() to finish before the upload
      // screen gets its history entry back.
      await new Promise((resolve) => setTimeout(resolve, 0));
      state.uploadPushed = true;
      pushLayer(handleUploadBack);
      return;
    }
  }

  state.queue = [];
  state.failed = [];
  state.newName = '';
  releaseUrls();

  if (state.uploadTarget && nav.stack.length) {
    // Reuse the notebook entry below this upload screen. It goes home.
    nav.stack[nav.stack.length - 1] = notebookBack;
    await openNotebook(state.uploadTarget, { nav: 'none' });
  } else if (state.uploadTarget) {
    await openNotebook(state.uploadTarget, { nav: 'push' });
  } else {
    await renderHome();
  }
}

async function saveBatch() {
  if (state.busy || !state.queue.length) return;

  const chosen = document.querySelector('input[name="nb"]:checked');
  const target = chosen ? chosen.value : 'new';
  const nameInput = $('#newNbName');
  const newName = (nameInput ? nameInput.value : state.newName || '').trim();

  if (target === 'new' && !newName) {
    toast('Type a notebook name first.');
    if (nameInput) nameInput.focus();
    return;
  }

  if (target === 'new' && await db.nameTaken(newName)) {
    toast(`A notebook called "${newName}" already exists. Pick another name.`, 'error', 4500);
    if (nameInput) nameInput.focus();
    return;
  }

  await ensurePersistent();
  setBusy(true, 'Saving…');
  const count = state.queue.length;

  try {
    const notebookId = await db.saveBatch({
      notebookId: target === 'new' ? null : target,
      newNotebookName: newName,
      photos: state.queue.map((item) => ({
        blob: item.blob,
        thumb: item.thumb,
        type: item.type,
        width: item.width,
        height: item.height,
        name: item.name,
      })),
    });
    const fromNotebook = !!state.uploadTarget && nav.stack.length > 1;
    state.queue = [];
    state.failed = [];
    state.newName = '';
    state.uploadPushed = false;
    setBusy(false);
    toast(`Saved ${count} ${count === 1 ? 'page' : 'pages'}.`);
    if (fromNotebook) {
      // Drop the upload screen and show the saved notebook in the entry below.
      state.uploadTarget = notebookId;
      history.back();
    } else {
      await openNotebook(notebookId, { nav: 'replace' });
    }
  } catch (err) {
    console.error(err);
    setBusy(false);
    toast('Save failed. Nothing was saved. Your photos are still selected.', 'error', 6000);
  }
}

/* ---------- notebook ---------- */

const notebookBack = () => renderHome();

async function openNotebook(id, { nav: place = 'push' } = {}) {
  const notebook = await db.getNotebook(id);
  if (!notebook) {
    toast('This notebook is gone.', 'error');
    await renderHome();
    return;
  }
  state.notebook = notebook;
  state.photos = await db.getPhotos(id);
  state.reorder = false;
  state.selPage = null;
  if (place === 'replace') replaceTopLayer(notebookBack);
  else if (place === 'push') pushLayer(notebookBack);
  renderNotebook();
}

function renderNotebook() {
  releaseUrls();
  const notebook = state.notebook;
  const photos = state.photos;
  if (!notebook) { renderHome(); return; }

  setHeader(notebook.name, true);
  show('notebook');

  const tiles = photos.map((photo, index) => {
    const selected = state.reorder && state.selPage === index;
    const act = state.reorder ? 'select-photo' : 'open-photo';
    return `
    <div class="tile${selected ? ' selected' : ''}" data-act="${act}" data-i="${index}" role="button" tabindex="0" aria-label="Page ${index + 1}"${selected ? ' aria-selected="true"' : ''}>
      <img src="${trackUrl(URL.createObjectURL(photo.thumb || photo.blob))}" alt="Page ${index + 1}" loading="lazy">
      <span class="num">${index + 1}</span>
      ${state.reorder ? `<div class="tile-tools">
        <button type="button" data-act="p-left" data-i="${index}" aria-label="Move page ${index + 1} earlier" ${index === 0 ? 'disabled' : ''}>&#8592;</button>
        <button type="button" data-act="p-right" data-i="${index}" aria-label="Move page ${index + 1} later" ${index === photos.length - 1 ? 'disabled' : ''}>&#8594;</button>
        <button type="button" data-act="p-delete" data-i="${index}" aria-label="Delete page ${index + 1}">&#10005;</button>
      </div>` : ''}
    </div>`;
  }).join('');

  const hasSelection = state.reorder && state.selPage !== null;

  $('#view-notebook').innerHTML = `
    <div class="nb-meta">
      <span class="muted small-text">${photos.length} ${photos.length === 1 ? 'page' : 'pages'} · saved order</span>
      <div class="menu-wrap">
        ${menuButton('nb-menu', state.menu === 'notebook', 'Notebook options')}
        ${state.menu === 'notebook' ? `<div class="menu" role="menu">
          <button type="button" data-act="export-notebook">Export</button>
          <button type="button" data-act="rename-notebook">Rename</button>
          <button type="button" class="danger" data-act="delete-notebook">Delete</button>
        </div>` : ''}
      </div>
    </div>
    <div class="btn-row">
      <button class="primary grow" type="button" data-act="add-to-notebook">+ Add pages</button>
      <button class="ghost${state.reorder ? ' active' : ''}" type="button" data-act="toggle-reorder">${state.reorder ? 'Done' : 'Reorder'}</button>
    </div>
    ${state.reorder ? `<p class="hint">Tap a page to select it, then move it. Or use &#8592; and &#8594;. Tap &#10005; to delete a page.</p>` : ''}
    ${photos.length
      ? `<div class="photo-grid">${tiles}</div>`
      : `<div class="empty"><p>This notebook has no pages.</p><p class="muted">Tap <b>Add pages</b> to add photos.</p></div>`}
    ${state.reorder ? `<div class="bottom-bar reorder-bar">
      <p class="muted small-text">${hasSelection ? `Page ${state.selPage + 1} selected.` : 'Tap a page to select it.'}</p>
      <div class="move-row">
        <label class="move-label" for="moveTo">Move to page</label>
        <input id="moveTo" class="num-input" type="number" inputmode="numeric" min="1" max="${photos.length}" value="${hasSelection ? state.selPage + 1 : 1}" ${hasSelection ? '' : 'disabled'}>
        <button class="primary" type="button" data-act="move-to-page" ${hasSelection ? '' : 'disabled'}>Move</button>
      </div>
    </div>` : ''}
  `;
}

async function persistOrder() {
  try {
    await db.reorderPhotos(state.notebook.id, state.photos.map((photo) => photo.id));
  } catch (err) {
    console.error(err);
    toast('Could not save the new order.', 'error');
    state.photos = await db.getPhotos(state.notebook.id);
    renderNotebook();
  }
}

async function movePhoto(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= state.photos.length) return;
  const list = state.photos;
  const item = list[index];
  list[index] = list[target];
  list[target] = item;
  if (state.selPage === index) state.selPage = target;
  else if (state.selPage === target) state.selPage = index;
  renderNotebook();
  await persistOrder();
}

async function moveToPage() {
  if (!state.reorder || state.selPage === null) return;
  const input = $('#moveTo');
  if (!input) return;
  const to = Math.min(state.photos.length, Math.max(1, Number(input.value) || 1)) - 1;
  if (to === state.selPage) return;
  const [item] = state.photos.splice(state.selPage, 1);
  state.photos.splice(to, 0, item);
  state.selPage = to;
  renderNotebook();
  toast(`Page moved to position ${to + 1}.`);
  await persistOrder();
}

async function deletePhotoAt(index) {
  const photo = state.photos[index];
  if (!photo) return;
  const ok = await confirmDelete(
    `Delete page ${index + 1}?`,
    `This removes 1 page from "${state.notebook.name}". This cannot be undone.`,
    'Delete page'
  );
  if (!ok) return;
  try {
    await db.deletePhoto(photo.id);
    state.photos.splice(index, 1);
    if (state.selPage !== null) {
      if (state.selPage >= state.photos.length) state.selPage = state.photos.length ? state.photos.length - 1 : null;
    }
    renderNotebook();
    toast('Page deleted.');
  } catch (err) {
    console.error(err);
    toast('Could not delete the page.', 'error');
  }
}

async function renameCurrentNotebook() {
  const name = await openModal({
    title: 'Rename notebook',
    input: state.notebook.name,
    buttons: [
      { label: 'Cancel', value: null, kind: 'ghost' },
      { label: 'Save', value: '__input__', kind: 'primary' },
    ],
  });
  if (!name) return;
  if (await db.nameTaken(name, state.notebook.id)) {
    toast(`A notebook called "${name}" already exists.`, 'error', 4500);
    return;
  }
  try {
    await db.renameNotebook(state.notebook.id, name);
    state.notebook = await db.getNotebook(state.notebook.id);
    renderNotebook();
    toast('Notebook renamed.');
  } catch (err) {
    console.error(err);
    toast('Could not rename the notebook.', 'error');
  }
}

async function deleteCurrentNotebook() {
  const count = state.photos.length;
  const ok = await confirmDelete(
    `Delete "${state.notebook.name}"?`,
    `This removes the notebook and its ${count} ${count === 1 ? 'photo' : 'photos'} from this device. This cannot be undone.`,
    'Delete notebook'
  );
  if (!ok) return;
  const name = state.notebook.name;
  try {
    await db.deleteNotebook(state.notebook.id);
    state.notebook = null;
    state.photos = [];
    resetNav();
    renderHome();
    toast(`Deleted "${name}".`);
  } catch (err) {
    console.error(err);
    toast('Could not delete the notebook.', 'error');
  }
}

/* ---------- viewer ---------- */

const viewState = { index: 0, scale: 1, tx: 0, ty: 0, rot: 0, fit: 1, url: null };
const viewerBack = () => closeViewerNow();

// Scale that makes the photo fit the stage, also when it is rotated.
function updateFit() {
  const stage = $('#viewerStage');
  const nw = viewerImg.naturalWidth;
  const nh = viewerImg.naturalHeight;
  const sw = stage.clientWidth;
  const sh = stage.clientHeight;
  if (!nw || !nh || !sw || !sh) { viewState.fit = 1; return; }
  const rotated = viewState.rot % 180 !== 0;
  const dw = rotated ? nh : nw;
  const dh = rotated ? nw : nh;
  viewState.fit = Math.min(sw / dw, sh / dh);
}

function applyTransform() {
  viewerImg.style.transform =
    `translate(${viewState.tx}px, ${viewState.ty}px) scale(${viewState.fit * viewState.scale}) rotate(${viewState.rot}deg)`;
}

function openViewer(index) {
  viewState.index = index;
  viewer.hidden = false;
  document.body.classList.add('no-scroll');
  pushLayer(viewerBack);
  showViewerPhoto();
}

function showViewerPhoto() {
  const photo = state.photos[viewState.index];
  if (!photo) { requestCloseViewer(); return; }
  if (viewState.url) URL.revokeObjectURL(viewState.url);
  viewState.url = URL.createObjectURL(photo.blob);
  viewState.scale = 1;
  viewState.tx = 0;
  viewState.ty = 0;
  viewState.rot = 0;
  viewState.fit = 1;

  viewerImg.style.visibility = 'hidden';
  viewerImg.onload = () => {
    updateFit();
    applyTransform();
    viewerImg.style.visibility = 'visible';
  };
  viewerImg.src = viewState.url;

  $('#viewerCount').textContent = `${viewState.index + 1} / ${state.photos.length}`;
  $('#viewerPrev').disabled = viewState.index === 0;
  $('#viewerNext').disabled = viewState.index === state.photos.length - 1;
}

function closeViewerNow() {
  if (viewer.hidden) return;
  viewer.hidden = true;
  document.body.classList.remove('no-scroll');
  viewerImg.onload = null;
  if (viewState.url) {
    URL.revokeObjectURL(viewState.url);
    viewState.url = null;
  }
  viewerImg.removeAttribute('src');
}

function requestCloseViewer() {
  if (nav.stack.includes(viewerBack)) history.back();
  else closeViewerNow();
}

function nextPhoto() {
  if (viewState.index < state.photos.length - 1) {
    viewState.index += 1;
    showViewerPhoto();
  }
}

function prevPhoto() {
  if (viewState.index > 0) {
    viewState.index -= 1;
    showViewerPhoto();
  }
}

function rotatePhoto() {
  viewState.rot = (viewState.rot + 90) % 360;
  viewState.scale = 1;
  viewState.tx = 0;
  viewState.ty = 0;
  updateFit();
  applyTransform();
}

async function deleteViewerPhoto() {
  const photo = state.photos[viewState.index];
  if (!photo) return;
  const ok = await confirmDelete(
    `Delete page ${viewState.index + 1}?`,
    `This removes 1 page from "${state.notebook.name}". This cannot be undone.`,
    'Delete page'
  );
  if (!ok) return;
  try {
    await db.deletePhoto(photo.id);
    state.photos.splice(viewState.index, 1);
    toast('Page deleted.');
    renderNotebook();
    if (!state.photos.length) {
      requestCloseViewer();
      return;
    }
    if (viewState.index >= state.photos.length) viewState.index = state.photos.length - 1;
    showViewerPhoto();
  } catch (err) {
    console.error(err);
    toast('Could not delete the page.', 'error');
  }
}

function setupViewerGestures() {
  const stage = $('#viewerStage');
  const pointers = new Map();
  let startDist = 0;
  let startScale = 1;
  let startX = 0;
  let startY = 0;
  let startTx = 0;
  let startTy = 0;
  let swiped = false;

  const distance = () => {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };

  const resetDragOrigin = () => {
    const first = [...pointers.values()][0];
    if (!first) return;
    startX = first.x;
    startY = first.y;
    startTx = viewState.tx;
    startTy = viewState.ty;
    swiped = false;
  };

  stage.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    try { stage.setPointerCapture(event.pointerId); } catch (err) { /* ignore */ }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 1) {
      resetDragOrigin();
    } else if (pointers.size === 2) {
      startDist = distance();
      startScale = viewState.scale;
    }
  });

  stage.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointers.size >= 2 && startDist > 0) {
      viewState.scale = Math.min(5, Math.max(1, startScale * (distance() / startDist)));
      applyTransform();
      return;
    }

    const dx = event.clientX - startX;
    const dy = event.clientY - startY;

    if (viewState.scale > 1) {
      viewState.tx = startTx + dx;
      viewState.ty = startTy + dy;
      applyTransform();
    } else if (Math.abs(dx) > 8) {
      swiped = true;
      viewerImg.style.transform =
        `translate(${dx}px, 0) scale(${viewState.fit}) rotate(${viewState.rot}deg)`;
    }
  });

  const end = (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);

    if (pointers.size > 0) {
      // A pinch ended but one finger stays down: restart the drag from here,
      // so the photo does not jump.
      startDist = 0;
      startScale = viewState.scale;
      resetDragOrigin();
      return;
    }

    if (viewState.scale <= 1) {
      const dx = event.clientX - startX;
      const isSwipe = swiped && Math.abs(dx) > 60;
      if (isSwipe) {
        if (dx < 0) nextPhoto(); else prevPhoto();
      } else {
        viewState.scale = 1;
        viewState.tx = 0;
        viewState.ty = 0;
        applyTransform();
      }
    } else {
      applyTransform();
    }
    swiped = false;
    startDist = 0;
  };

  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
}

/* ---------- export ---------- */

const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
};

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function exportNotebooks(notebooks) {
  if (!notebooks.length) return;
  setBusy(true, 'Preparing backup…');

  try {
    const manifest = {
      format: 'element-notes-backup',
      version: 1,
      app: 'Element Notes',
      exportedAt: new Date().toISOString(),
      notebooks: [],
    };
    const entries = [];

    for (let n = 0; n < notebooks.length; n++) {
      const notebook = notebooks[n];
      const photos = await db.getPhotos(notebook.id);
      const meta = {
        name: notebook.name,
        createdAt: new Date(notebook.createdAt || Date.now()).toISOString(),
        photos: [],
      };

      for (let i = 0; i < photos.length; i++) {
        const photo = photos[i];
        const ext = EXTENSIONS[photo.type] || 'jpg';
        const path = `notebooks/${n}/page-${pad(i + 1)}.${ext}`;
        const data = new Uint8Array(await photo.blob.arrayBuffer());
        entries.push({ name: path, data });
        meta.photos.push({
          file: path,
          order: i,
          type: photo.type || 'image/jpeg',
          width: photo.width || null,
          height: photo.height || null,
          addedAt: photo.addedAt ? new Date(photo.addedAt).toISOString() : null,
        });
      }

      manifest.notebooks.push(meta);
    }

    entries.unshift({
      name: 'manifest.json',
      data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    });

    const zip = makeZip(entries);
    const date = new Date().toISOString().slice(0, 10);
    const base = notebooks.length === 1
      ? `element-notes-${slug(notebooks[0].name)}-${date}`
      : `element-notes-backup-${date}`;

    setBusy(false);
    downloadBlob(zip, base + '.zip');
    toast('Backup created. Keep the ZIP file safe.');
  } catch (err) {
    console.error(err);
    setBusy(false);
    toast('Could not create the backup.', 'error');
  }
}

/* ---------- import ---------- */

async function parseBackup(buffer) {
  const files = await readZipBytes(buffer);
  const names = [...files.keys()];
  const manifestName = names.find((name) => name.toLowerCase() === 'manifest.json')
    || names.find((name) => name.toLowerCase().endsWith('/manifest.json'));

  if (!manifestName) throw new Error('this file is not an Element Notes backup');

  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(files.get(manifestName)));
  } catch (err) {
    throw new Error('the backup file is damaged');
  }

  if (!manifest || manifest.format !== 'element-notes-backup') {
    throw new Error('this file is not an Element Notes backup');
  }
  if (typeof manifest.version !== 'number' || manifest.version < 1) {
    throw new Error('the backup has no valid format version');
  }
  if (manifest.version > 1) {
    throw new Error('this backup was made by a newer version of Element Notes');
  }
  if (!Array.isArray(manifest.notebooks) || !manifest.notebooks.length) {
    throw new Error('the backup has no notebooks');
  }

  const base = manifestName.includes('/')
    ? manifestName.slice(0, manifestName.lastIndexOf('/') + 1)
    : '';

  const notebooks = [];
  for (const item of manifest.notebooks) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) {
      throw new Error('the backup has a notebook with no name');
    }
    if (!Array.isArray(item.photos)) throw new Error('the backup is damaged');

    const photos = [];
    const sorted = item.photos.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    for (const photo of sorted) {
      if (!photo || typeof photo.file !== 'string') throw new Error('the backup is damaged');
      const key = base + photo.file;
      const data = files.get(key) || files.get(photo.file);
      if (!data || !data.length) throw new Error('the backup is missing a photo file');

      const blob = new Blob([data], { type: photo.type || 'image/jpeg' });
      let prepared;
      try {
        prepared = await prepareImported(blob);
      } catch (err) {
        throw new Error('a photo in the backup cannot be read');
      }
      photos.push({
        ...prepared,
        name: photo.file,
        addedAt: photo.addedAt ? Date.parse(photo.addedAt) || Date.now() : Date.now(),
      });
    }

    notebooks.push({ name: item.name.trim().slice(0, 60), photos });
  }

  return { notebooks };
}

function uniqueName(name, taken) {
  let candidate = name;
  let n = 2;
  while (taken.has(candidate.trim().toLowerCase())) {
    candidate = `${name} (${n})`;
    n += 1;
  }
  taken.add(candidate.trim().toLowerCase());
  return candidate;
}

function applyDuplicatePolicy(plan, existingByName, policy) {
  const taken = new Set(existingByName.keys());
  const out = [];

  for (const item of plan) {
    const key = item.name.toLowerCase();
    const existing = existingByName.get(key);

    if (existing) {
      if (policy === 'skip') continue;
      if (policy === 'merge') {
        out.push({ ...item, name: existing.name, mergeInto: existing.id });
        continue;
      }
      out.push({ ...item, name: uniqueName(item.name, taken) });
    } else {
      out.push({ ...item, name: uniqueName(item.name, taken) });
    }
  }

  return out;
}

async function importBackupFile(file) {
  setBusy(true, 'Reading backup…');

  let plan;
  try {
    const buffer = await file.arrayBuffer();
    plan = await parseBackup(buffer);
  } catch (err) {
    console.error(err);
    setBusy(false);
    toast('Import failed: ' + (err.message || 'bad file') + '. Your notes were not changed.', 'error', 7000);
    return;
  }

  setBusy(false);

  try {
    const existing = await db.listNotebooks();
    const existingByName = new Map(existing.map((notebook) => [notebook.name.trim().toLowerCase(), notebook]));
    const duplicates = plan.notebooks
      .filter((item) => existingByName.has(item.name.toLowerCase()))
      .map((item) => item.name);

    let resolved = plan.notebooks;

    if (duplicates.length) {
      const policy = await openModal({
        title: 'Notebook already exists',
        message: `These notebooks are already in your library: ${duplicates.join(', ')}. What should happen to the imported copies?`,
        buttons: [
          { label: 'Keep both', value: 'keep', kind: 'primary' },
          { label: 'Merge into existing', value: 'merge', kind: 'ghost' },
          { label: 'Skip duplicates', value: 'skip', kind: 'ghost' },
          { label: 'Cancel import', value: null, kind: 'ghost' },
        ],
      });
      if (!policy) return;
      resolved = applyDuplicatePolicy(plan.notebooks, existingByName, policy);
    }

    if (!resolved.length) {
      toast('Nothing to import.');
      return;
    }

    setBusy(true, 'Importing…');
    const photoCount = resolved.reduce((sum, item) => sum + item.photos.length, 0);
    await db.importNotebooks(resolved);
    setBusy(false);
    toast(`Imported ${resolved.length} ${resolved.length === 1 ? 'notebook' : 'notebooks'} and ${photoCount} photos.`, '', 5000);
    await renderHome();
  } catch (err) {
    console.error(err);
    setBusy(false);
    toast('Import failed. Your existing notes were not changed.', 'error', 6000);
  }
}

/* ---------- events ---------- */

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-act]');
  if (!target) return;
  const act = target.dataset.act;
  const index = target.dataset.i !== undefined ? Number(target.dataset.i) : -1;

  switch (act) {
    case 'add-notes':
      await startUpload(null);
      break;
    case 'open-notebook':
      if (!target.dataset.id) break;
      await openNotebook(target.dataset.id);
      break;
    case 'home-menu':
      state.menu = state.menu === 'home' ? null : 'home';
      await renderHome();
      break;
    case 'nb-menu':
      state.menu = state.menu === 'notebook' ? null : 'notebook';
      renderNotebook();
      break;
    case 'import-backup':
      state.menu = null;
      importInput.click();
      break;
    case 'export-all':
      state.menu = null;
      renderHome();
      await exportNotebooks(state.notebooks);
      break;
    case 'dismiss-tip':
      try { localStorage.setItem('en-tip-dismissed', '1'); } catch (err) { /* ignore */ }
      await renderHome();
      break;
    case 'add-more':
      state.appendMode = true;
      fileInput.click();
      break;
    case 'q-left':
      moveQueue(index, -1);
      break;
    case 'q-right':
      moveQueue(index, 1);
      break;
    case 'q-remove':
      removeQueue(index);
      break;
    case 'save-batch':
      await saveBatch();
      break;
    case 'add-to-notebook':
      await startUpload(state.notebook ? state.notebook.id : null);
      break;
    case 'toggle-reorder':
      state.reorder = !state.reorder;
      state.selPage = null;
      renderNotebook();
      break;
    case 'select-photo':
      state.selPage = index;
      renderNotebook();
      break;
    case 'p-left':
      await movePhoto(index, -1);
      break;
    case 'p-right':
      await movePhoto(index, 1);
      break;
    case 'p-delete':
      await deletePhotoAt(index);
      break;
    case 'move-to-page':
      await moveToPage();
      break;
    case 'open-photo':
      if (!state.reorder) openViewer(index);
      break;
    case 'export-notebook':
      state.menu = null;
      renderNotebook();
      await exportNotebooks([state.notebook]);
      break;
    case 'rename-notebook':
      state.menu = null;
      renderNotebook();
      await renameCurrentNotebook();
      break;
    case 'delete-notebook':
      state.menu = null;
      renderNotebook();
      await deleteCurrentNotebook();
      break;
    case 'viewer-close':
      requestCloseViewer();
      break;
    case 'viewer-prev':
      prevPhoto();
      break;
    case 'viewer-next':
      nextPhoto();
      break;
    case 'viewer-rotate':
      rotatePhoto();
      break;
    case 'viewer-delete':
      await deleteViewerPhoto();
      break;
    default:
      break;
  }
});

// Close an open menu when the user taps somewhere else.
document.addEventListener('pointerdown', (event) => {
  if (!state.menu) return;
  if (event.target.closest && event.target.closest('.menu-wrap')) return;
  state.menu = null;
  if (currentView === 'notebook') renderNotebook();
  else if (currentView === 'home') renderHome();
}, true);

main.addEventListener('change', (event) => {
  if (event.target.name === 'nb') {
    state.selectedNotebook = event.target.value;
  }
});

main.addEventListener('input', (event) => {
  if (event.target.id === 'newNbName') {
    state.newName = event.target.value;
  }
});

main.addEventListener('keydown', (event) => {
  const tile = event.target.closest('[data-act="open-photo"], [data-act="select-photo"]');
  if (!tile) return;
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  tile.click();
});

$('#backBtn').addEventListener('click', () => {
  if (!backLayer()) renderHome();
});

fileInput.addEventListener('change', async () => {
  const files = Array.from(fileInput.files || []);
  fileInput.value = '';
  if (!files.length) {
    if (!state.queue.length) state.appendMode = false;
    return;
  }
  await addFiles(files);
});

importInput.addEventListener('change', async () => {
  const file = importInput.files && importInput.files[0];
  importInput.value = '';
  if (!file) return;
  await importBackupFile(file);
});

document.addEventListener('keydown', (event) => {
  if (viewer.hidden) return;
  if (event.key === 'Escape') requestCloseViewer();
  else if (event.key === 'ArrowLeft') prevPhoto();
  else if (event.key === 'ArrowRight') nextPhoto();
});

window.addEventListener('resize', () => {
  if (viewer.hidden) return;
  updateFit();
  applyTransform();
});

/* ---------- start ---------- */

setupViewerGestures();

async function start() {
  try {
    await db.openDB();
  } catch (err) {
    console.error(err);
    toast('This browser cannot store notes. Turn off private mode to keep them.', 'error', 8000);
  }
  // A reload starts on the home screen, so old history entries must not block Back.
  try { history.replaceState({ enDepth: 0 }, ''); } catch (err) { /* ignore */ }
  await renderHome();

  registerServiceWorker();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const register = () => {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* offline support needs HTTPS */ });
  };
  if (document.readyState === 'complete') {
    register();
  } else {
    window.addEventListener('load', register, { once: true });
  }
}

start();
