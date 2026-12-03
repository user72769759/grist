import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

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
  urls: new Map(), // storage_path -> 서명 URL
  urlsAt: 0,
};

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
    state.urls.clear();
    state.view = 'all';
    state.filter = 'all';
  }
}

/* ---------- 데이터 ---------- */

async function loadAll() {
  $('#grid').classList.add('loading');
  const [f, i] = await Promise.all([
    sb.from('folders').select('*'),
    sb.from('items').select('*').order('created_at', { ascending: false }),
  ]);
  $('#grid').classList.remove('loading');
  if (f.error) return fail('폴더를 불러오지 못했어요', f.error);
  if (i.error) return fail('항목을 불러오지 못했어요', i.error);
  state.folders = f.data;
  state.items = i.data;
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
  renderGrid();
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

  return h('article', {
    class: `card kind-${item.kind}`,
    tabindex: '0',
    draggable: 'true',
    dataset: { id: item.id },
    onclick: () => openItem(item),
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openItem(item); } },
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

function renderGrid() {
  const items = state.items.filter(inView).filter((it) => state.filter === 'all' || it.kind === state.filter);
  $('#grid').replaceChildren(...items.map(card));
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

function openItem(item) {
  if (item.kind === 'text') openEditor(item);
  else openViewer(item);
}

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
