import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { createGraph } from './graph.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

const BUCKET = 'media';
const MAX_BYTES = 50 * 1024 * 1024; // Supabase 무료 요금제 파일당 한도
const URL_TTL = 60 * 60; // 서명 URL 유효 시간(초)
const KINDS = ['text', 'image', 'video', 'audio'];
const KIND_LABEL = { text: '글', image: '이미지', video: '영상', audio: '음악' };
const EXT_MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/opus', aif: 'audio/aiff', aiff: 'audio/aiff',
};
const ITEM_DRAG = 'application/x-grist-item';

const state = {
  user: null,
  folders: [],
  items: [],
  view: 'all', // 'all' | 'unsorted' | 폴더 id
  filter: 'all', // 'all' | kind
  links: [], // { a_id, b_id, origin }
  urls: new Map(), // storage_path -> 서명 URL
  urlsAt: 0,
  mode: readPref('grist.mode', 'graph'), // 'graph' | 'grid'
  tray: new Set(), // 맷돌에 담은 항목 id
  selected: null, // 망에서 고른 점 id
  linkFrom: null, // 잇기 시작한 항목 id
};

function readPref(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 저장 못 해도 괜찮음 */ }
}

/* ---------- 작은 도구들 ---------- */

const $ = (sel, root = document) => root.querySelector(sel);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const svgIcon = (d) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  s.append(p);
  return s;
};
const ICON = {
  folder: 'M3 7h6l2 2h10v10H3z',
  inbox: 'M4 13h4l2 3h4l2-3h4M4 13l2-8h12l2 8v6H4z',
  all: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  plus: 'M12 5v14M5 12h14',
  check: 'M5 12l5 5 9-10',
};

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 4200 : 2600);
}

function fail(prefix, error) {
  console.error(prefix, error);
  toast(`${prefix}: ${error?.message || error}`, true);
}

const extOf = (name = '') => {
  const m = /\.([a-z0-9]{1,8})$/i.exec(name);
  return m ? m[1].toLowerCase() : '';
};
const baseName = (name = '') => name.replace(/\.[^.]+$/, '') || name;

function mimeOf(file) {
  return file.type || EXT_MIME[extOf(file.name)] || '';
}

function kindOf(file) {
  const mime = mimeOf(file);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return null;
}

function fmtSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)}KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)}MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)}GB`;
}

function fmtDate(iso) {
  const d = new Date(iso);
  const now = new Date();
  const opts = d.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' };
  return new Intl.DateTimeFormat('ko', opts).format(d);
}

function displayTitle(item) {
  if (item.title?.trim()) return item.title.trim();
  if (item.kind === 'text' && item.body?.trim()) return item.body.trim().split('\n')[0].slice(0, 60);
  return '제목 없음';
}

function folderName(id) {
  if (!id) return '미분류';
  return state.folders.find((f) => f.id === id)?.name ?? '미분류';
}

const sortedFolders = () =>
  [...state.folders].sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));

const currentFolderId = () => (state.view === 'all' || state.view === 'unsorted' ? null : state.view);

function hashBars(id, n = 28) {
  // 음악 카드에 쓰는 장식용 파형 (항목마다 다르지만 항상 같은 모양)
  let x = 0;
  for (const c of id) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  const bars = [];
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    const base = Math.sin((i / n) * Math.PI) * 0.55 + 0.2;
    bars.push(Math.min(1, base + ((x % 1000) / 1000) * 0.35));
  }
  return bars;
}

/* ---------- 대화상자 ---------- */

// 바깥(배경) 누르면 닫기
document.querySelectorAll('dialog').forEach((dlg) => {
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.dispatchEvent(new Event('cancel', { cancelable: true })) && dlg.close();
  });
  dlg.querySelectorAll('[data-dismiss]').forEach((b) =>
    b.addEventListener('click', () => {
      if (dlg.dispatchEvent(new Event('cancel', { cancelable: true }))) dlg.close();
    }));
});

/**
 * 확인·입력 대화상자.
 * buttons: [{ label, value, variant }] — value 'cancel'은 취소.
 * input이 있으면 입력값(문자열)을, 없으면 누른 버튼의 value를 돌려준다. 취소하면 null.
 */
function ask({ title, message = '', input = null, buttons }) {
  const dlg = $('#askDialog');
  const inp = $('#askInput');
  $('#askTitle').textContent = title;
  $('#askMessage').textContent = message;
  $('#askMessage').hidden = !message;
  inp.hidden = !input;
  inp.value = input?.value ?? '';
  inp.placeholder = input?.placeholder ?? '';

  const primary = buttons.find((b) => b.value !== 'cancel');
  let result = null;
  const finish = (b) => {
    if (b.value === 'cancel') result = null;
    else if (input) {
      const v = inp.value.trim();
      if (!v) { inp.focus(); return; }
      result = v;
    } else result = b.value;
    dlg.close();
  };

  $('#askActions').replaceChildren(
    ...buttons.map((b) =>
      h('button', { type: 'button', class: `btn ${b.variant || ''}`, onclick: () => finish(b) }, b.label)),
  );
  $('#askForm').onsubmit = (e) => { e.preventDefault(); if (primary) finish(primary); };

  return new Promise((resolve) => {
    dlg.onclose = () => resolve(result);
    dlg.showModal();
    if (input) { inp.focus(); inp.select(); }
  });
}

const confirmAsk = (title, message, label = '삭제') =>
  ask({
    title, message,
    buttons: [{ label: '취소', value: 'cancel' }, { label, value: 'ok', variant: 'danger' }],
  }).then((v) => v === 'ok');

/**
 * 폴더 고르기. 고른 폴더 id(미분류는 null)를, 취소하면 undefined를 돌려준다.
 */
function pickFolder(currentId) {
  const dlg = $('#moveDialog');
  const here = currentId ?? null;
  return new Promise((resolve) => {
    let result;
    let handedOff = false; // '새 폴더 만들기'로 넘어가면 결과는 거기서 넘긴다
    const choose = (id) => { result = id; dlg.close(); };
    const row = (id, name, icon) =>
      h('button', {
        type: 'button',
        class: `move-row${here === id ? ' current' : ''}`,
        onclick: () => choose(id),
      }, svgIcon(icon), h('span', { class: 'ellipsis' }, name),
      here === id ? h('span', { class: 'muted small' }, '지금 위치') : null);

    $('#moveList').replaceChildren(
      row(null, '미분류', ICON.inbox),
      ...sortedFolders().map((f) => row(f.id, f.name, ICON.folder)),
      h('button', {
        type: 'button', class: 'move-row add',
        onclick: async () => {
          handedOff = true;
          dlg.close();
          const f = await createFolder({ switchTo: false });
          resolve(f ? f.id : undefined);
        },
      }, svgIcon(ICON.plus), h('span', {}, '새 폴더 만들기')),
    );
    dlg.onclose = () => { if (!handedOff) resolve(result); };
    dlg.showModal();
  });
}

/* ---------- 로그인 ---------- */

let authMode = 'login';
let authKey; // 같은 세션으로 두 번 그리지 않기 위해

function setAuthMode(mode) {
  authMode = mode;
  $('#authSubmit').textContent = mode === 'login' ? '로그인' : '가입하기';
  $('#authToggle').textContent = mode === 'login' ? '처음이에요 · 가입하기' : '이미 계정이 있어요 · 로그인';
  $('#authPassword').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  authMessage('');
}

function authMessage(msg, isError = false) {
  const el = $('#authMsg');
  el.textContent = msg;
  el.hidden = !msg;
  el.classList.toggle('error', isError);
}

function translateAuthError(error) {
  const m = error?.message || '';
  if (/invalid login credentials/i.test(m)) return '이메일 또는 비밀번호가 맞지 않아요.';
  if (/email not confirmed/i.test(m)) return '메일함에서 가입 확인 링크를 먼저 눌러 주세요.';
  if (/already registered/i.test(m)) return '이미 가입된 이메일이에요. 로그인해 주세요.';
  if (/password should be at least/i.test(m)) return '비밀번호는 6자 이상이어야 해요.';
  if (/rate limit/i.test(m)) return '요청이 많아요. 잠시 뒤에 다시 해 주세요.';
  return m || '알 수 없는 오류가 났어요.';
}

$('#authToggle').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'signup' : 'login'));

$('#authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('#authEmail').value.trim();
  const password = $('#authPassword').value;
  if (!email || !password) { authMessage('이메일과 비밀번호를 입력해 주세요.', true); return; }
  const btn = $('#authSubmit');
  btn.disabled = true;
  authMessage('');
  try {
    if (authMode === 'login') {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (error) authMessage(translateAuthError(error), true);
    } else {
      const { data, error } = await sb.auth.signUp({
        email, password,
        options: { emailRedirectTo: location.origin + location.pathname },
      });
      if (error) authMessage(translateAuthError(error), true);
      else if (!data.session) {
        authMessage('확인 메일을 보냈어요. 메일의 링크를 누른 뒤 로그인해 주세요.');
        setAuthMode('login');
        authMessage('확인 메일을 보냈어요. 메일의 링크를 누른 뒤 로그인해 주세요.');
      }
    }
  } finally {
    btn.disabled = false;
  }
});

$('#signOutBtn').addEventListener('click', async () => {
  await sb.auth.signOut();
});

function applySession(session) {
  const user = session?.user ?? null;
  const key = user?.id ?? 'none';
  if (key === authKey) return;
  authKey = key;
  state.user = user;
  $('#boot').hidden = true;
  $('#auth').hidden = !!user;
  $('#app').hidden = !user;
  if (user) {
    $('#userEmail').textContent = user.email ?? '';
    loadAll();
  } else {
    state.folders = [];
    state.items = [];
    state.links = [];
    state.tray.clear();
    state.selected = null;
    state.linkFrom = null;
    state.urls.clear();
    state.view = 'all';
    state.filter = 'all';
  }
}

/* ---------- 데이터 ---------- */

async function loadAll() {
  $('#grid').classList.add('loading');
  const [f, i, l] = await Promise.all([
    sb.from('folders').select('*'),
    sb.from('items').select('*').order('created_at', { ascending: false }),
    sb.from('links').select('*'),
  ]);
  $('#grid').classList.remove('loading');
  if (f.error) return fail('폴더를 불러오지 못했어요', f.error);
  if (i.error) return fail('항목을 불러오지 못했어요', i.error);
  if (l.error) console.error('연결을 불러오지 못했어요', l.error);
  state.folders = f.data;
  state.items = i.data;
  state.links = l.data || [];
  await refreshUrls(true);
  render();
}

async function refreshUrls(force = false) {
  const stale = Date.now() - state.urlsAt > (URL_TTL - 10 * 60) * 1000;
  if (force || stale) {
    state.urls.clear();
    state.urlsAt = Date.now();
  }
  const paths = state.items
    .filter((it) => it.storage_path && !state.urls.has(it.storage_path))
    .map((it) => it.storage_path);
  for (let i = 0; i < paths.length; i += 100) {
    const chunk = paths.slice(i, i + 100);
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(chunk, URL_TTL);
    if (error) { console.error(error); continue; }
    for (const d of data) if (d.signedUrl) state.urls.set(d.path, d.signedUrl);
  }
}

function replaceItem(updated) {
  const idx = state.items.findIndex((it) => it.id === updated.id);
  if (idx >= 0) state.items[idx] = updated;
}

/* ---------- 폴더: 생성·수정·삭제 ---------- */

async function createFolder({ switchTo = true } = {}) {
  const name = await ask({
    title: '새 폴더',
    input: { placeholder: '폴더 이름' },
    buttons: [{ label: '취소', value: 'cancel' }, { label: '만들기', value: 'ok', variant: 'primary' }],
  });
  if (!name) return null;
  const { data, error } = await sb.from('folders').insert({ name }).select().single();
  if (error) { fail('폴더를 만들지 못했어요', error); return null; }
  state.folders.push(data);
  if (switchTo) { state.view = data.id; state.filter = 'all'; }
  render();
  closeDrawer();
  return data;
}

async function renameFolder(folder) {
  const name = await ask({
    title: '폴더 이름 바꾸기',
    input: { value: folder.name, placeholder: '폴더 이름' },
    buttons: [{ label: '취소', value: 'cancel' }, { label: '바꾸기', value: 'ok', variant: 'primary' }],
  });
  if (!name || name === folder.name) return;
  const { data, error } = await sb.from('folders').update({ name }).eq('id', folder.id).select().single();
  if (error) return fail('이름을 바꾸지 못했어요', error);
  Object.assign(folder, data);
  render();
}

async function removeStorage(paths) {
  for (let i = 0; i < paths.length; i += 100) {
    const { error } = await sb.storage.from(BUCKET).remove(paths.slice(i, i + 100));
    if (error) throw error;
  }
}

async function deleteFolder(folder) {
  const inside = state.items.filter((it) => it.folder_id === folder.id);
  let mode;
  if (!inside.length) {
    mode = (await confirmAsk(`'${folder.name}' 폴더를 삭제할까요?`, '빈 폴더예요.')) ? 'keep' : null;
  } else {
    mode = await ask({
      title: `'${folder.name}' 폴더를 삭제할까요?`,
      message: `안에 ${inside.length}개 항목이 있어요. 항목은 어떻게 할까요?`,
      buttons: [
        { label: '취소', value: 'cancel' },
        { label: '미분류로 옮기기', value: 'keep', variant: 'primary' },
        { label: '항목까지 모두 삭제', value: 'all', variant: 'danger' },
      ],
    });
  }
  if (!mode) return;

  try {
    if (mode === 'all') {
      const paths = inside.map((it) => it.storage_path).filter(Boolean);
      const { error } = await sb.from('items').delete().eq('folder_id', folder.id);
      if (error) throw error;
      state.items = state.items.filter((it) => it.folder_id !== folder.id);
      forgetItems(inside.map((it) => it.id));
      if (paths.length) await removeStorage(paths).catch((err) => console.error('파일 정리 실패', err));
    }
    const { error } = await sb.from('folders').delete().eq('id', folder.id);
    if (error) throw error;
    state.folders = state.folders.filter((f) => f.id !== folder.id);
    for (const it of state.items) if (it.folder_id === folder.id) it.folder_id = null;
    if (state.view === folder.id) state.view = 'all';
    render();
    toast(mode === 'all' ? '폴더와 항목을 삭제했어요' : '폴더를 삭제하고 항목은 미분류로 옮겼어요');
  } catch (err) {
    fail('폴더를 삭제하지 못했어요', err);
    loadAll();
  }
}

/* ---------- 항목: 이동·삭제 ---------- */

async function moveItem(item, folderId) {
  if ((item.folder_id ?? null) === (folderId ?? null)) return false;
  const { data, error } = await sb.from('items').update({ folder_id: folderId }).eq('id', item.id).select().single();
  if (error) { fail('옮기지 못했어요', error); return false; }
  replaceItem(data);
  Object.assign(item, data);
  render();
  toast(`'${folderName(folderId)}'(으)로 옮겼어요`);
  return true;
}

async function deleteItem(item) {
  const ok = await confirmAsk(`'${displayTitle(item)}'을(를) 삭제할까요?`, '삭제하면 되돌릴 수 없어요.');
  if (!ok) return false;
  const { error } = await sb.from('items').delete().eq('id', item.id);
  if (error) { fail('삭제하지 못했어요', error); return false; }
  if (item.storage_path) {
    await removeStorage([item.storage_path]).catch((err) => console.error('파일 정리 실패', err));
    state.urls.delete(item.storage_path);
  }
  state.items = state.items.filter((it) => it.id !== item.id);
  forgetItems([item.id]);
  render();
  toast('삭제했어요');
  return true;
}

/* ---------- 글: 작성·수정 ---------- */

const editor = { item: null, folderId: null, snapshot: '' };
const editorDlg = $('#editorDialog');

const editorValue = () => JSON.stringify([$('#editorTitle').value, $('#editorText').value, editor.folderId]);

function openEditor(item = null) {
  editor.item = item;
  editor.folderId = item ? item.folder_id : currentFolderId();
  $('#editorTitle').value = item?.title ?? '';
  $('#editorText').value = item?.body ?? '';
  $('#editorFolder').textContent = folderName(editor.folderId);
  $('#editorDelete').hidden = !item;
  editor.snapshot = editorValue();
  editorDlg.showModal();
  (item ? $('#editorText') : $('#editorTitle')).focus();
  if (item) $('#editorText').setSelectionRange(0, 0);
  $('#editorText').scrollTop = 0;
}

editorDlg.addEventListener('cancel', async (e) => {
  if (editorValue() === editor.snapshot) return;
  e.preventDefault();
  const discard = await confirmAsk('저장하지 않고 닫을까요?', '고친 내용이 사라져요.', '닫기');
  if (discard) editorDlg.close();
});

$('#editorMove').addEventListener('click', async () => {
  const picked = await pickFolder(editor.folderId);
  if (picked === undefined) return;
  editor.folderId = picked;
  $('#editorFolder').textContent = folderName(picked);
});

$('#editorForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('#editorTitle').value.trim();
  const body = $('#editorText').value;
  if (!title && !body.trim()) { toast('제목이나 내용을 적어 주세요'); return; }
  const btn = $('#editorSave');
  btn.disabled = true;
  try {
    const payload = { title, body, folder_id: editor.folderId };
    if (editor.item) {
      const { data, error } = await sb.from('items').update(payload).eq('id', editor.item.id).select().single();
      if (error) return fail('저장하지 못했어요', error);
      replaceItem(data);
    } else {
      const { data, error } = await sb.from('items').insert({ kind: 'text', ...payload }).select().single();
      if (error) return fail('저장하지 못했어요', error);
      state.items.unshift(data);
    }
    editor.snapshot = editorValue();
    editorDlg.close();
    render();
    toast('저장했어요');
  } finally {
    btn.disabled = false;
  }
});

$('#editorDelete').addEventListener('click', async () => {
  if (editor.item && (await deleteItem(editor.item))) {
    editor.snapshot = editorValue();
    editorDlg.close();
  }
});

/* ---------- 이미지·영상·음악 보기 ---------- */

const viewer = { item: null };
const viewerDlg = $('#viewerDialog');

async function openViewer(item) {
  viewer.item = item;
  await refreshUrls();
  const url = state.urls.get(item.storage_path);
  let media;
  if (!url) media = h('p', { class: 'muted' }, '파일을 불러오지 못했어요.');
  else if (item.kind === 'image') media = h('img', { src: url, alt: displayTitle(item) });
  else if (item.kind === 'video') media = h('video', { src: url, controls: true, playsinline: true, preload: 'metadata' });
  else {
    media = h('div', { class: 'audio-stage' },
      h('div', { class: 'wave big' }, hashBars(item.id, 48).map((v) => h('i', { style: `--h:${v}` }))),
      h('audio', { src: url, controls: true, preload: 'metadata' }));
  }
  $('#viewerStage').replaceChildren(media);
  $('#viewerStage').dataset.kind = item.kind;
  $('#viewerKind').textContent = KIND_LABEL[item.kind];
  $('#viewerTitle').value = item.title ?? '';
  $('#viewerMeta').textContent = [item.file_name, fmtSize(item.size_bytes), fmtDate(item.created_at)]
    .filter(Boolean).join(' · ');
  $('#viewerFolder').textContent = folderName(item.folder_id);
  viewerDlg.showModal();
}

viewerDlg.addEventListener('close', () => {
  $('#viewerStage').replaceChildren(); // 재생 중인 영상·음악 멈춤
  viewer.item = null;
});

$('#viewerTitle').addEventListener('change', async () => {
  const item = viewer.item;
  if (!item) return;
  const title = $('#viewerTitle').value.trim();
  if (title === (item.title ?? '')) return;
  const { data, error } = await sb.from('items').update({ title }).eq('id', item.id).select().single();
  if (error) return fail('제목을 바꾸지 못했어요', error);
  replaceItem(data);
  Object.assign(item, data);
  render();
});
$('#viewerTitle').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
});

$('#viewerMove').addEventListener('click', async () => {
  const item = viewer.item;
  if (!item) return;
  const picked = await pickFolder(item.folder_id);
  if (picked === undefined) return;
  if (await moveItem(item, picked)) $('#viewerFolder').textContent = folderName(picked);
});

$('#viewerDelete').addEventListener('click', async () => {
  if (viewer.item && (await deleteItem(viewer.item))) viewerDlg.close();
});

$('#viewerDownload').addEventListener('click', async () => {
  const item = viewer.item;
  if (!item) return;
  const { data, error } = await sb.storage.from(BUCKET)
    .createSignedUrl(item.storage_path, 60, { download: item.file_name || true });
  if (error) return fail('내려받지 못했어요', error);
  const a = h('a', { href: data.signedUrl, rel: 'noopener' });
  document.body.append(a);
  a.click();
  a.remove();
});

/* ---------- 올리기 ---------- */

function setProgress(done, total, label) {
  const p = $('#progress');
  p.hidden = false;
  $('#progressFill').style.width = `${Math.round((done / total) * 100)}%`;
  $('#progressText').textContent = label;
}

async function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const folderId = currentFolderId();
  const errors = [];
  let ok = 0;

  for (const [n, file] of files.entries()) {
    setProgress(n, files.length, `${n + 1}/${files.length} 올리는 중 · ${file.name}`);
    const kind = kindOf(file);
    if (!kind) { errors.push(`${file.name}: 이미지·영상·음악만 올릴 수 있어요`); continue; }
    if (file.size > MAX_BYTES) { errors.push(`${file.name}: 50MB 이하만 올릴 수 있어요`); continue; }

    const id = crypto.randomUUID();
    const ext = extOf(file.name);
    const path = `${state.user.id}/${id}${ext ? `.${ext}` : ''}`;
    const mime = mimeOf(file);

    const up = await sb.storage.from(BUCKET).upload(path, file, { contentType: mime, upsert: false });
    if (up.error) { errors.push(`${file.name}: ${up.error.message}`); continue; }

    const { data, error } = await sb.from('items').insert({
      id, kind, folder_id: folderId,
      title: baseName(file.name),
      storage_path: path, file_name: file.name, mime_type: mime, size_bytes: file.size,
    }).select().single();
    if (error) {
      await sb.storage.from(BUCKET).remove([path]);
      errors.push(`${file.name}: ${error.message}`);
      continue;
    }
    state.items.unshift(data);
    ok++;
  }

  setProgress(files.length, files.length, '마무리 중');
  await refreshUrls();
  render();
  $('#progress').hidden = true;

  if (errors.length) {
    console.warn(errors);
    toast(ok ? `${ok}개 올림 · ${errors.length}개 실패 — ${errors[0]}` : errors[0], true);
  } else {
    toast(`${ok}개 올렸어요`);
  }
}

$('#fileInput').addEventListener('change', (e) => {
  closeAddMenu();
  const files = e.target.files;
  uploadFiles(files).finally(() => { e.target.value = ''; });
});

/* ---------- 화면 그리기 ---------- */

function inView(item) {
  if (state.view === 'all') return true;
  if (state.view === 'unsorted') return !item.folder_id;
  return item.folder_id === state.view;
}

function render() {
  if (state.view !== 'all' && state.view !== 'unsorted' && !state.folders.some((f) => f.id === state.view)) {
    state.view = 'all';
  }
  renderNav();
  renderHeader();
  const graphMode = state.mode === 'graph';
  document.body.classList.toggle('mode-graph', graphMode);
  document.querySelectorAll('.mode-toggle [data-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.mode);
    b.setAttribute('aria-pressed', String(b.dataset.mode === state.mode));
  });
  $('#grid').hidden = graphMode;
  $('#graphWrap').hidden = !graphMode;
  if (graphMode) renderGraph();
  else renderGrid();
  updateTrayUI();
}

function renderNav() {
  const counts = new Map();
  let unsorted = 0;
  for (const it of state.items) {
    if (it.folder_id) counts.set(it.folder_id, (counts.get(it.folder_id) || 0) + 1);
    else unsorted++;
  }
  const navBtn = (key, label, count, icon) =>
    h('button', {
      type: 'button',
      class: `nav-item${state.view === key ? ' active' : ''}`,
      dataset: key === 'all' ? { key } : { key, drop: key },
      'aria-current': state.view === key ? 'page' : null,
      onclick: () => { state.view = key; state.filter = 'all'; closeDrawer(); render(); window.scrollTo(0, 0); },
    }, svgIcon(icon), h('span', { class: 'nav-name ellipsis' }, label), h('span', { class: 'nav-count' }, String(count)));

  $('#navFixed').replaceChildren(
    navBtn('all', '전체', state.items.length, ICON.all),
    navBtn('unsorted', '미분류', unsorted, ICON.inbox),
  );
  const folders = sortedFolders();
  $('#folderList').replaceChildren(
    ...(folders.length
      ? folders.map((f) => navBtn(f.id, f.name, counts.get(f.id) || 0, ICON.folder))
      : [h('p', { class: 'nav-empty muted small' }, '+ 를 눌러 첫 폴더를 만들어 보세요')]),
  );
}

function renderHeader() {
  const folder = state.folders.find((f) => f.id === state.view);
  $('#viewTitle').textContent = folder ? folder.name : state.view === 'unsorted' ? '미분류' : '전체';
  $('#folderActions').hidden = !folder;
  document.title = folder ? `${folder.name} · grist` : 'grist';

  const scoped = state.items.filter(inView);
  const count = (k) => (k === 'all' ? scoped.length : scoped.filter((it) => it.kind === k).length);
  $('#filters').replaceChildren(
    ...['all', ...KINDS].map((k) =>
      h('button', {
        type: 'button', role: 'tab',
        class: `filter${state.filter === k ? ' active' : ''}`,
        'aria-selected': String(state.filter === k),
        onclick: () => { state.filter = k; render(); },
      }, k === 'all' ? '모두' : KIND_LABEL[k], h('span', { class: 'filter-count' }, String(count(k))))),
  );
}

function card(item) {
  const url = item.storage_path ? state.urls.get(item.storage_path) : null;
  let thumb;
  if (item.kind === 'text') {
    const excerpt = (item.body || '').trim().slice(0, 280);
    thumb = h('div', { class: 'thumb thumb-text' }, h('p', {}, excerpt || ' '));
  } else if (item.kind === 'image') {
    thumb = h('div', { class: 'thumb' }, url ? h('img', { src: url, alt: '', loading: 'lazy', draggable: 'false' }) : null);
  } else if (item.kind === 'video') {
    thumb = h('div', { class: 'thumb thumb-video' },
      url ? h('video', { src: `${url}#t=0.1`, preload: 'metadata', muted: true, playsinline: true, tabindex: '-1' }) : null,
      h('span', { class: 'play' }, svgIcon('M8 5v14l11-7z')));
  } else {
    thumb = h('div', { class: 'thumb thumb-audio' },
      h('div', { class: 'wave' }, hashBars(item.id).map((v) => h('i', { style: `--h:${v}` }))),
      h('span', { class: 'audio-ext' }, (extOf(item.file_name) || 'audio').toUpperCase()));
  }

  const sub = [];
  if (state.view === 'all') sub.push(folderName(item.folder_id));
  sub.push(fmtDate(item.updated_at));

  const picked = state.tray.has(item.id);
  thumb.append(h('button', {
    type: 'button',
    class: `card-pick${picked ? ' on' : ''}`,
    'aria-label': picked ? '맷돌에서 빼기' : '맷돌에 담기',
    title: picked ? '맷돌에서 빼기' : '맷돌에 담기',
    onclick: (e) => { e.stopPropagation(); toggleTray(item.id); },
  }, svgIcon(picked ? ICON.check : ICON.plus)));

  return h('article', {
    class: `card kind-${item.kind}${picked ? ' picked' : ''}`,
    tabindex: '0',
    draggable: 'true',
    dataset: { id: item.id },
    onclick: () => openItem(item),
    onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openItem(item); } },
    ondragstart: (e) => {
      e.dataTransfer.setData(ITEM_DRAG, item.id);
      e.dataTransfer.effectAllowed = 'move';
      document.body.classList.add('dragging-item');
    },
    ondragend: () => document.body.classList.remove('dragging-item'),
  },
  thumb,
  h('div', { class: 'card-meta' },
    h('div', { class: 'card-top' },
      h('span', { class: `tag tag-${item.kind}` }, KIND_LABEL[item.kind]),
      h('span', { class: 'card-sub ellipsis' }, sub.join(' · '))),
    h('h3', { class: 'card-title' }, displayTitle(item))));
}

const visibleItems = () =>
  state.items.filter(inView).filter((it) => state.filter === 'all' || it.kind === state.filter);

function renderEmpty(items) {
  const empty = $('#empty');
  empty.hidden = items.length > 0;
  if (!items.length) {
    const what = state.filter === 'all' ? '아직 아무것도 없어요' : `${KIND_LABEL[state.filter]}이(가) 없어요`;
    empty.replaceChildren(
      h('div', { class: 'empty-mark' }, h('i'), h('i'), h('i')),
      h('p', { class: 'empty-title' }, what),
      h('p', { class: 'muted small' }, '글을 쓰거나 사진·영상·음악을 올려 보세요. PC에서는 파일을 끌어다 놓아도 돼요.'),
    );
  }
}

function renderGrid() {
  const items = visibleItems();
  $('#grid').replaceChildren(...items.map(card));
  renderEmpty(items);
}

function openItem(item) {
  if (item.kind === 'text') openEditor(item);
  else openViewer(item);
}

/* ---------- 연결(망) ---------- */

const pairOf = (x, y) => (x < y ? [x, y] : [y, x]);
const findLink = (x, y) => {
  const [a, b] = pairOf(x, y);
  return state.links.find((l) => l.a_id === a && l.b_id === b);
};
const neighborsOf = (id) =>
  state.links
    .filter((l) => l.a_id === id || l.b_id === id)
    .map((l) => state.items.find((it) => it.id === (l.a_id === id ? l.b_id : l.a_id)))
    .filter(Boolean);

function forgetItems(ids) {
  const gone = new Set(ids);
  state.links = state.links.filter((l) => !gone.has(l.a_id) && !gone.has(l.b_id));
  for (const id of ids) state.tray.delete(id);
  if (gone.has(state.selected)) state.selected = null;
  if (gone.has(state.linkFrom)) state.linkFrom = null;
}

async function toggleLink(x, y) {
  if (x === y) return;
  const existing = findLink(x, y);
  if (existing) {
    const { error } = await sb.from('links').delete().eq('id', existing.id);
    if (error) return fail('연결을 끊지 못했어요', error);
    state.links = state.links.filter((l) => l !== existing);
    toast('연결을 끊었어요');
  } else {
    const [a_id, b_id] = pairOf(x, y);
    const { data, error } = await sb.from('links').insert({ a_id, b_id }).select().single();
    if (error) return fail('잇지 못했어요', error);
    state.links.push(data);
    toast('이었어요');
  }
  render();
}

async function addLinks(pairs, origin = 'ai') {
  const rows = [];
  const seen = new Set();
  for (const [x, y] of pairs) {
    if (x === y || findLink(x, y)) continue;
    const [a_id, b_id] = pairOf(x, y);
    const key = `${a_id}|${b_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ a_id, b_id, origin });
  }
  if (!rows.length) return;
  const { data, error } = await sb.from('links')
    .upsert(rows, { onConflict: 'a_id,b_id', ignoreDuplicates: true }).select();
  if (error) return fail('연결을 저장하지 못했어요', error);
  state.links.push(...(data || []));
}

/* ---------- 망 화면 ---------- */

let graph = null;
let lastGraphView = null;

function graphNode(n) {
  if (n.type === 'hub') {
    return h('div', { class: 'gn-hub' }, h('i'), h('span', {}, n.label));
  }
  const item = n.item;
  const title = displayTitle(item);
  const url = item.storage_path ? state.urls.get(item.storage_path) : null;
  if (item.kind === 'text') {
    return h('div', { class: 'gn gn-text' }, h('span', {}, title));
  }
  if (item.kind === 'audio') {
    return h('div', { class: 'gn gn-audio' },
      h('div', { class: 'gn-disc' }, h('div', { class: 'wave' }, hashBars(item.id, 9).map((v) => h('i', { style: `--h:${v}` })))),
      h('span', { class: 'gn-cap' }, title));
  }
  const media = item.kind === 'image'
    ? (url ? h('img', { src: url, alt: '', draggable: 'false', loading: 'lazy' }) : null)
    : (url ? h('video', { src: `${url}#t=0.1`, preload: 'metadata', muted: true, playsinline: true }) : null);
  return h('div', { class: `gn gn-media gn-${item.kind}` },
    h('div', { class: 'gn-thumb' }, media,
      item.kind === 'video' ? h('span', { class: 'play' }, svgIcon('M8 5v14l11-7z')) : null),
    h('span', { class: 'gn-cap' }, title));
}

function graphData(items) {
  const ids = new Set(items.map((it) => it.id));
  const nodes = [];
  const edges = [];
  const hubs = state.view === 'all'
    ? sortedFolders().filter((f) => items.some((it) => it.folder_id === f.id))
    : state.folders.filter((f) => f.id === state.view);
  const R = hubs.length > 1 ? 160 + hubs.length * 40 : 0;
  hubs.forEach((f, i) => {
    const a = (i / hubs.length) * Math.PI * 2 - Math.PI / 2;
    nodes.push({ id: `hub:${f.id}`, type: 'hub', label: f.name, folderId: f.id, x0: Math.cos(a) * R, y0: Math.sin(a) * R });
  });
  const hubIds = new Set(hubs.map((f) => f.id));
  for (const item of items) {
    nodes.push({ id: item.id, type: 'item', item });
    if (item.folder_id && hubIds.has(item.folder_id)) {
      edges.push({ source: `hub:${item.folder_id}`, target: item.id, type: 'hub' });
    }
  }
  for (const l of state.links) {
    if (ids.has(l.a_id) && ids.has(l.b_id)) {
      edges.push({ source: l.a_id, target: l.b_id, type: l.origin === 'ai' ? 'ai' : 'link' });
    }
  }
  return { nodes, edges };
}

function ensureGraph() {
  if (graph) return graph;
  graph = createGraph($('#graph'), {
    renderNode: graphNode,
    onTap: (id) => {
      if (state.linkFrom) {
        if (id && !id.startsWith('hub:') && id !== state.linkFrom) {
          const from = state.linkFrom;
          state.linkFrom = null;
          state.selected = from;
          toggleLink(from, id);
        } else if (!id) {
          endLinking();
        }
        return;
      }
      state.selected = id;
      graph.setSelected(id);
      renderPanel();
    },
    onOpen: (id) => {
      if (id.startsWith('hub:')) {
        state.view = id.slice(4);
        state.selected = null;
        render();
        return;
      }
      const item = state.items.find((it) => it.id === id);
      if (item) openItem(item);
    },
  });
  return graph;
}

function renderGraph() {
  const items = visibleItems();
  renderEmpty(items);
  $('#graphWrap').classList.toggle('is-empty', !items.length);
  const g = ensureGraph();
  if (state.selected && !state.selected.startsWith('hub:') && !items.some((it) => it.id === state.selected)) {
    state.selected = null;
  }
  const viewKey = `${state.view}|${state.filter}`;
  g.setData(graphData(items), { refit: viewKey !== lastGraphView });
  lastGraphView = viewKey;
  g.setSelected(state.selected);
  g.setLinkFrom(state.linkFrom);
  g.setMarked(state.tray);
  $('#linkHint').hidden = !state.linkFrom;
  renderPanel();
}

function endLinking() {
  state.linkFrom = null;
  graph?.setLinkFrom(null);
  $('#linkHint').hidden = true;
  renderPanel();
}

function selectNode(id) {
  state.selected = id;
  graph?.setSelected(id);
  graph?.focus(id);
  renderPanel();
}

function renderPanel() {
  const panel = $('#graphPanel');
  const id = state.selected;
  if (!id || state.mode !== 'graph' || state.linkFrom) { panel.hidden = true; return; }

  const close = h('button', {
    type: 'button', class: 'icon-btn sm panel-close', 'aria-label': '닫기',
    onclick: () => { state.selected = null; graph?.setSelected(null); renderPanel(); },
  }, svgIcon('M6 6l12 12M18 6L6 18'));

  if (id.startsWith('hub:')) {
    const folder = state.folders.find((f) => f.id === id.slice(4));
    if (!folder) { panel.hidden = true; return; }
    const count = state.items.filter((it) => it.folder_id === folder.id).length;
    panel.replaceChildren(
      h('div', { class: 'panel-head' },
        h('span', { class: 'tag' }, '폴더'),
        h('strong', { class: 'panel-title ellipsis' }, folder.name),
        close),
      h('p', { class: 'muted small' }, `조각 ${count}개`),
      h('div', { class: 'panel-actions' },
        h('button', {
          type: 'button', class: 'btn primary',
          onclick: () => { state.view = folder.id; state.selected = null; render(); },
        }, '폴더 열기'),
        h('button', {
          type: 'button', class: 'btn',
          onclick: () => {
            state.items.filter((it) => it.folder_id === folder.id).forEach((it) => state.tray.add(it.id));
            updateTrayUI();
            toast(`'${folder.name}' 조각을 맷돌에 담았어요`);
          },
        }, '전부 맷돌에 담기')),
    );
    panel.hidden = false;
    return;
  }

  const item = state.items.find((it) => it.id === id);
  if (!item) { panel.hidden = true; return; }
  const picked = state.tray.has(item.id);
  const near = neighborsOf(item.id);

  panel.replaceChildren(
    h('div', { class: 'panel-head' },
      h('span', { class: `tag tag-${item.kind}` }, KIND_LABEL[item.kind]),
      h('strong', { class: 'panel-title ellipsis' }, displayTitle(item)),
      close),
    h('p', { class: 'muted small' }, `${folderName(item.folder_id)} · ${fmtDate(item.updated_at)}`),
    h('div', { class: 'panel-actions' },
      h('button', { type: 'button', class: 'btn primary', onclick: () => openItem(item) }, '열기'),
      h('button', {
        type: 'button', class: 'btn',
        onclick: () => {
          state.linkFrom = item.id;
          graph.setLinkFrom(item.id);
          $('#linkHint').hidden = false;
          renderPanel();
        },
      }, svgIcon('M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'), '잇기'),
      h('button', {
        type: 'button', class: `btn${picked ? ' on' : ''}`,
        onclick: () => toggleTray(item.id),
      }, svgIcon(picked ? ICON.check : ICON.plus), picked ? '담음' : '맷돌에 담기')),
    near.length
      ? h('div', { class: 'panel-links' },
        h('p', { class: 'panel-label' }, `이어진 조각 ${near.length}`),
        h('div', { class: 'chips' }, near.map((n) =>
          h('span', { class: 'chip' },
            h('button', { type: 'button', class: 'chip-main', onclick: () => selectNode(n.id) },
              h('span', { class: `dot dot-${n.kind}` }), h('span', { class: 'ellipsis' }, displayTitle(n))),
            h('button', {
              type: 'button', class: 'chip-x', 'aria-label': '연결 끊기', title: '연결 끊기',
              onclick: () => toggleLink(item.id, n.id),
            }, svgIcon('M6 6l12 12M18 6L6 18'))))))
      : h('p', { class: 'panel-label muted' }, '아직 이어진 조각이 없어요. 잇기를 눌러 연결해 보세요.'),
  );
  panel.hidden = false;
}

$('#linkCancel').addEventListener('click', endLinking);
$('#graphFit').addEventListener('click', () => graph?.fit());
$('#graphZoomIn').addEventListener('click', () => graph?.zoomBy(1.25));
$('#graphZoomOut').addEventListener('click', () => graph?.zoomBy(0.8));
document.querySelectorAll('.mode-toggle [data-mode]').forEach((b) =>
  b.addEventListener('click', () => {
    if (state.mode === b.dataset.mode) return;
    state.mode = b.dataset.mode;
    writePref('grist.mode', state.mode);
    state.linkFrom = null;
    render();
  }));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.linkFrom && !document.querySelector('dialog[open]')) endLinking();
});

/* ---------- 맷돌: 담기 ---------- */

function toggleTray(id) {
  if (state.tray.has(id)) state.tray.delete(id);
  else state.tray.add(id);
  updateTrayUI();
}

function updateTrayUI() {
  const n = state.tray.size;
  $('#trayCount').textContent = String(n);
  $('#trayCount').hidden = !n;
  $('#aiBtn').classList.toggle('has-tray', n > 0);
  graph?.setMarked(state.tray);
  document.querySelectorAll('.card').forEach((c) => {
    const on = state.tray.has(c.dataset.id);
    c.classList.toggle('picked', on);
    const btn = c.querySelector('.card-pick');
    if (btn && btn.classList.contains('on') !== on) {
      btn.classList.toggle('on', on);
      btn.replaceChildren(svgIcon(on ? ICON.check : ICON.plus));
      btn.setAttribute('aria-label', on ? '맷돌에서 빼기' : '맷돌에 담기');
      btn.title = btn.getAttribute('aria-label');
    }
  });
  if (state.mode === 'graph') renderPanel();
}

/* ---------- 맷돌: AI ---------- */

const AI_MAX = 60;
const aiDlg = $('#aiDialog');
const ai = { sources: [], direction: '', busy: false, fromTray: false };

function aiSources() {
  if (state.tray.size) {
    return { fromTray: true, items: state.items.filter((it) => state.tray.has(it.id)).slice(0, AI_MAX) };
  }
  return { fromTray: false, items: visibleItems().slice(0, AI_MAX) };
}

function sourceChips(items, limit = 24) {
  const shown = items.slice(0, limit);
  return h('div', { class: 'chips' },
    shown.map((it) => h('span', { class: 'chip static' },
      h('span', { class: `dot dot-${it.kind}` }), h('span', { class: 'ellipsis' }, displayTitle(it)))),
    items.length > limit ? h('span', { class: 'chip static muted' }, `외 ${items.length - limit}개`) : null);
}

function openAi() {
  const { fromTray, items } = aiSources();
  if (!items.length) {
    toast('먼저 글이나 사진 같은 조각을 모아 주세요');
    return;
  }
  ai.sources = items;
  ai.fromTray = fromTray;
  renderAiSetup();
  $('#aiClearTray').hidden = !state.tray.size;
  aiDlg.showModal();
}

function renderAiSetup() {
  const items = ai.sources;
  const direction = h('textarea', {
    id: 'aiDirection', class: 'ai-direction', rows: '2',
    placeholder: '방향이 있다면 적어 주세요 (예: 근미래 SF 세계관으로, 짧은 선언문처럼)',
  });
  direction.value = ai.direction;
  direction.addEventListener('input', () => { ai.direction = direction.value; });

  const option = (mode, title, desc, icon) =>
    h('button', { type: 'button', class: 'ai-option', onclick: () => runAi(mode) },
      h('span', { class: 'ai-option-icon' }, svgIcon(icon)),
      h('span', { class: 'ai-option-text' }, h('strong', {}, title), h('span', { class: 'muted small' }, desc)));

  $('#aiBody').replaceChildren(
    h('p', { class: 'ai-lede' }, ai.fromTray
      ? `담은 조각 ${items.length}개를 갈아요.`
      : `담은 조각이 없어서 지금 화면의 조각 ${items.length}개를 갈아요. 카드의 +나 망에서 '맷돌에 담기'로 고를 수 있어요.`),
    sourceChips(items),
    h('label', { class: 'ai-field' }, h('span', { class: 'panel-label' }, '방향'), direction),
    h('div', { class: 'ai-options' },
      option('essay', '에세이 · 세계관 쓰기', '조각들을 관통하는 생각을 한 편의 글로 엮어요', 'M4 20h4L19 9l-4-4L4 16v4z'),
      option('ideas', '비슷한 아이디어 찾기', '결이 맞지만 아직 모으지 않은 아이디어를 찾아요', 'M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M6 18l2-2M16 8l2-2')),
    h('p', { class: 'muted small ai-note' }, '사진은 내용까지 읽고, 영상과 음악은 제목과 파일 이름만 참고해요.'),
  );
}

function renderAiLoading(mode) {
  $('#aiBody').replaceChildren(
    h('div', { class: 'ai-loading' },
      h('div', { class: 'mill' }, h('i'), h('i'), h('i'), h('i'), h('i')),
      h('p', {}, mode === 'essay' ? '조각들을 갈아 글로 엮는 중이에요' : '결이 맞는 아이디어를 찾는 중이에요'),
      h('p', { class: 'muted small' }, '30초쯤 걸릴 수 있어요')));
}

async function callAi(mode) {
  const { data, error } = await sb.functions.invoke('ai', {
    body: { mode, itemIds: ai.sources.map((it) => it.id), direction: ai.direction.trim() },
  });
  if (error) {
    let msg = error.message;
    try {
      const body = await error.context.json();
      msg = body.message || body.error || msg;
    } catch { /* 본문 없음 */ }
    throw new Error(msg);
  }
  return data;
}

async function runAi(mode) {
  if (ai.busy) return;
  ai.busy = true;
  renderAiLoading(mode);
  try {
    const data = await callAi(mode);
    if (!aiDlg.open) return;
    if (mode === 'essay') renderEssay(data.essay);
    else renderIdeas(data.ideas || []);
  } catch (err) {
    console.error(err);
    if (!aiDlg.open) return;
    $('#aiBody').replaceChildren(
      h('div', { class: 'ai-error' },
        h('p', { class: 'empty-title' }, '맷돌이 멈췄어요'),
        h('p', { class: 'muted' }, err.message),
        h('div', { class: 'panel-actions' },
          h('button', { type: 'button', class: 'btn', onclick: renderAiSetup }, '돌아가기'),
          h('button', { type: 'button', class: 'btn primary', onclick: () => runAi(mode) }, '다시 해 보기'))));
  } finally {
    ai.busy = false;
  }
}

async function saveTextItem({ title, body }, linkTo) {
  const { data, error } = await sb.from('items')
    .insert({ kind: 'text', title, body, folder_id: currentFolderId() }).select().single();
  if (error) { fail('저장하지 못했어요', error); return null; }
  state.items.unshift(data);
  await addLinks(linkTo.map((id) => [data.id, id]), 'ai');
  render();
  return data;
}

function renderEssay(essay) {
  const saveBtn = h('button', {
    type: 'button', class: 'btn primary',
    onclick: async () => {
      saveBtn.disabled = true;
      const saved = await saveTextItem(essay, ai.sources.map((it) => it.id));
      if (saved) { saveBtn.textContent = '저장했어요'; toast('글로 저장하고 조각들과 이었어요'); }
      else saveBtn.disabled = false;
    },
  }, '글로 저장');
  $('#aiBody').replaceChildren(
    h('article', { class: 'essay' },
      h('h2', { class: 'essay-title' }, essay.title),
      h('div', { class: 'essay-body' }, essay.body)),
    h('div', { class: 'ai-result-actions' },
      h('button', { type: 'button', class: 'btn', onclick: renderAiSetup }, '방향 바꾸기'),
      h('button', {
        type: 'button', class: 'btn',
        onclick: async () => {
          try { await navigator.clipboard.writeText(`${essay.title}\n\n${essay.body}`); toast('복사했어요'); }
          catch { toast('복사하지 못했어요', true); }
        },
      }, '복사'),
      h('div', { class: 'spacer' }),
      saveBtn),
  );
  $('#aiBody').scrollTop = 0;
}

function renderIdeas(ideas) {
  const byId = new Map(state.items.map((it) => [it.id, it]));
  const sourceIds = ai.sources.map((it) => it.id);
  const addOne = async (idea, btn) => {
    if (btn.disabled) return;
    btn.disabled = true;
    const related = (idea.related || []).filter((id) => byId.has(id));
    const saved = await saveTextItem(idea, related.length ? related : sourceIds);
    if (saved) { btn.textContent = '추가함'; btn.classList.add('done'); }
    else btn.disabled = false;
  };

  const rows = ideas.map((idea) => {
    const btn = h('button', { type: 'button', class: 'btn sm-btn', onclick: () => addOne(idea, btn) }, '추가');
    const related = (idea.related || []).map((id) => byId.get(id)).filter(Boolean);
    return {
      idea, btn,
      el: h('article', { class: 'idea' },
        h('div', { class: 'idea-head' }, h('h3', {}, idea.title), btn),
        h('p', { class: 'idea-body' }, idea.body),
        related.length ? h('div', { class: 'idea-from' }, h('span', { class: 'muted small' }, '이어진 조각'), sourceChips(related, 6)) : null),
    };
  });

  $('#aiBody').replaceChildren(
    h('div', { class: 'ai-result-actions top' },
      h('p', { class: 'ai-lede' }, `아이디어 ${ideas.length}개를 찾았어요. 추가하면 글 조각이 되고 원래 조각들과 이어져요.`),
      h('div', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', onclick: renderAiSetup }, '다시'),
      h('button', {
        type: 'button', class: 'btn primary',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          for (const r of rows) await addOne(r.idea, r.btn);
          toast('모두 추가했어요');
        },
      }, '모두 추가')),
    h('div', { class: 'ideas' }, rows.map((r) => r.el)),
  );
  $('#aiBody').scrollTop = 0;
}

$('#aiBtn').addEventListener('click', openAi);
$('#aiClearTray').addEventListener('click', () => {
  state.tray.clear();
  updateTrayUI();
  $('#aiClearTray').hidden = true;
  if (!ai.busy) {
    const { fromTray, items } = aiSources();
    ai.sources = items;
    ai.fromTray = fromTray;
    if (items.length) renderAiSetup();
    else aiDlg.close();
  }
});

/* ---------- 레이아웃: 서랍, 추가 메뉴, 끌어놓기 ---------- */

function closeDrawer() { document.body.classList.remove('drawer-open'); }
$('#menuBtn').addEventListener('click', () => document.body.classList.toggle('drawer-open'));
$('#scrim').addEventListener('click', closeDrawer);

function closeAddMenu() {
  $('#addMenu').hidden = true;
  $('#fab').setAttribute('aria-expanded', 'false');
  $('#fab').classList.remove('open');
}
$('#fab').addEventListener('click', (e) => {
  e.stopPropagation();
  const open = $('#addMenu').hidden;
  $('#addMenu').hidden = !open;
  $('#fab').setAttribute('aria-expanded', String(open));
  $('#fab').classList.toggle('open', open);
});
document.addEventListener('click', (e) => {
  if (!$('#addMenu').hidden && !e.target.closest('.fab-wrap')) closeAddMenu();
});
$('#fabText').addEventListener('click', () => { closeAddMenu(); openEditor(); });
$('#addMenu label').addEventListener('click', () => setTimeout(closeAddMenu, 0));

$('#newTextBtn').addEventListener('click', () => openEditor());
$('#newFolderBtn').addEventListener('click', () => createFolder());
$('#renameFolderBtn').addEventListener('click', () => {
  const f = state.folders.find((x) => x.id === state.view);
  if (f) renameFolder(f);
});
$('#deleteFolderBtn').addEventListener('click', () => {
  const f = state.folders.find((x) => x.id === state.view);
  if (f) deleteFolder(f);
});

// 카드를 왼쪽 폴더로 끌어다 놓으면 이동
const sidebar = $('#sidebar');
sidebar.addEventListener('dragover', (e) => {
  const target = e.target.closest('[data-drop]');
  if (!target || !e.dataTransfer.types.includes(ITEM_DRAG)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  sidebar.querySelectorAll('.drop-target').forEach((el) => el !== target && el.classList.remove('drop-target'));
  target.classList.add('drop-target');
});
sidebar.addEventListener('dragleave', (e) => {
  const target = e.target.closest('[data-drop]');
  if (target && !target.contains(e.relatedTarget)) target.classList.remove('drop-target');
});
sidebar.addEventListener('drop', (e) => {
  const target = e.target.closest('[data-drop]');
  sidebar.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
  if (!target) return;
  const id = e.dataTransfer.getData(ITEM_DRAG);
  const item = state.items.find((it) => it.id === id);
  if (!item) return;
  e.preventDefault();
  moveItem(item, target.dataset.drop === 'unsorted' ? null : target.dataset.drop);
});

// 파일을 화면에 끌어다 놓으면 지금 폴더로 올리기
let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e) || !state.user) return;
  dragDepth++;
  $('#dropOverlay').hidden = false;
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('#dropOverlay').hidden = true;
});
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('#dropOverlay').hidden = true;
  if (state.user && !document.querySelector('dialog[open]')) uploadFiles(e.dataTransfer.files);
});

// 오래 열어 둔 뒤 돌아오면 미리보기 주소 새로 받기
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.user) return;
  if (Date.now() - state.urlsAt > (URL_TTL - 10 * 60) * 1000) {
    await refreshUrls(true);
    render();
  }
});

/* ---------- 시작 ---------- */

sb.auth.onAuthStateChange((_event, session) => {
  // 콜백 안에서 바로 Supabase를 호출하면 잠금이 걸릴 수 있어 다음 틱으로 넘긴다
  setTimeout(() => applySession(session), 0);
});
sb.auth.getSession().then(({ data }) => applySession(data.session));
