import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { createGraph } from './graph.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

const AI_MAX = 150;

const state = {
  user: null,
  folders: [],
  items: [], // 단어 (items.kind = 'text')
  links: [], // { id, a_id, b_id, origin }
  view: 'all', // 'all' | 'unsorted' | 폴더 id
  tray: new Set(), // 맷돌에 담은 단어 id
  selected: null, // 망에서 고른 점 id (단어 id 또는 'hub:<폴더 id>')
  linkFrom: null, // 잇기 시작한 단어 id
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

function svgIcon(d) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  s.append(p);
  return s;
}
const ICON = {
  folder: 'M3 7h6l2 2h10v10H3z',
  inbox: 'M4 13h4l2 3h4l2-3h4M4 13l2-8h12l2 8v6H4z',
  all: 'M12 4a2 2 0 1 0 0 .01M5 18a2 2 0 1 0 0 .01M19 18a2 2 0 1 0 0 .01M12 6l-6 10M12 6l6 10M7 18h10',
  plus: 'M12 5v14M5 12h14',
  check: 'M5 12l5 5 9-10',
  close: 'M6 6l12 12M18 6L6 18',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  edit: 'M4 20h4L19 9l-4-4L4 16v4z',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
};

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 4200 : 2400);
}

function fail(prefix, error) {
  console.error(prefix, error);
  toast(`${prefix}: ${error?.message || error}`, true);
}

function readPref(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 저장 못 해도 괜찮음 */ }
}

function fmtDate(iso) {
  const d = new Date(iso);
  const now = new Date();
  const opts = d.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' };
  return new Intl.DateTimeFormat('ko', opts).format(d);
}

const normWord = (s) => s.trim().replace(/\s+/g, ' ');
const keyOf = (s) => normWord(s).toLocaleLowerCase('ko');

function wordOf(item) {
  if (item.title?.trim()) return normWord(item.title);
  if (item.body?.trim()) return normWord(item.body.trim().split('\n')[0]).slice(0, 60);
  return '(빈 단어)';
}

function folderName(id) {
  if (!id) return '미분류';
  return state.folders.find((f) => f.id === id)?.name ?? '미분류';
}

const sortedFolders = () =>
  [...state.folders].sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));

const currentFolderId = () => (state.view === 'all' || state.view === 'unsorted' ? null : state.view);
const itemById = (id) => state.items.find((it) => it.id === id);
const selectedItem = () => (state.selected && !state.selected.startsWith('hub:') ? itemById(state.selected) : null);
const selectedHubFolder = () =>
  state.selected?.startsWith('hub:') ? state.folders.find((f) => f.id === state.selected.slice(4)) : null;

function inView(item) {
  if (state.view === 'all') return true;
  if (state.view === 'unsorted') return !item.folder_id;
  return item.folder_id === state.view;
}
const visibleItems = () => state.items.filter(inView);

/* ---------- 대화상자 ---------- */

document.querySelectorAll('dialog').forEach((dlg) => {
  const tryClose = () => {
    if (dlg.dispatchEvent(new Event('cancel', { cancelable: true }))) dlg.close();
  };
  dlg.addEventListener('click', (e) => { if (e.target === dlg) tryClose(); });
  dlg.querySelectorAll('[data-dismiss]').forEach((b) => b.addEventListener('click', tryClose));
});

/**
 * 확인·입력 대화상자. input이 있으면 입력값을, 없으면 누른 버튼의 value를 돌려준다. 취소하면 null.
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

/** 폴더 고르기. 고른 폴더 id(미분류는 null)를, 취소하면 undefined를 돌려준다. */
function pickFolder(currentId) {
  const dlg = $('#moveDialog');
  const here = currentId ?? null;
  return new Promise((resolve) => {
    let result;
    let handedOff = false;
    const choose = (id) => { result = id; dlg.close(); };
    const row = (id, name, icon) =>
      h('button', { type: 'button', class: `move-row${here === id ? ' current' : ''}`, onclick: () => choose(id) },
        svgIcon(icon), h('span', { class: 'ellipsis' }, name),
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
let authKey;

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
        setAuthMode('login');
        authMessage('확인 메일을 보냈어요. 메일의 링크를 누른 뒤 로그인해 주세요.');
      }
    }
  } finally {
    btn.disabled = false;
  }
});

$('#signOutBtn').addEventListener('click', () => sb.auth.signOut());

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
    Object.assign(state, { folders: [], items: [], links: [], view: 'all', selected: null, linkFrom: null });
    state.tray.clear();
  }
}

/* ---------- 데이터 ---------- */

async function loadAll() {
  const [f, i, l] = await Promise.all([
    sb.from('folders').select('*'),
    sb.from('items').select('*').eq('kind', 'text').order('created_at', { ascending: true }),
    sb.from('links').select('*'),
  ]);
  if (f.error) return fail('폴더를 불러오지 못했어요', f.error);
  if (i.error) return fail('단어를 불러오지 못했어요', i.error);
  if (l.error) console.error('연결을 불러오지 못했어요', l.error);
  state.folders = f.data;
  state.items = i.data;
  const ids = new Set(state.items.map((it) => it.id));
  state.links = (l.data || []).filter((x) => ids.has(x.a_id) && ids.has(x.b_id));
  render();
}

function replaceItem(updated) {
  const idx = state.items.findIndex((it) => it.id === updated.id);
  if (idx >= 0) state.items[idx] = updated;
}

/* ---------- 폴더 ---------- */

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
  if (switchTo) { state.view = data.id; state.selected = null; }
  closeDrawer();
  render();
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

async function deleteFolder(folder) {
  const inside = state.items.filter((it) => it.folder_id === folder.id);
  let mode;
  if (!inside.length) {
    mode = (await confirmAsk(`'${folder.name}' 폴더를 삭제할까요?`, '빈 폴더예요.')) ? 'keep' : null;
  } else {
    mode = await ask({
      title: `'${folder.name}' 폴더를 삭제할까요?`,
      message: `안에 단어 ${inside.length}개가 있어요. 단어는 어떻게 할까요?`,
      buttons: [
        { label: '취소', value: 'cancel' },
        { label: '미분류로 옮기기', value: 'keep', variant: 'primary' },
        { label: '단어까지 모두 삭제', value: 'all', variant: 'danger' },
      ],
    });
  }
  if (!mode) return;

  try {
    if (mode === 'all') {
      const { error } = await sb.from('items').delete().eq('folder_id', folder.id).eq('kind', 'text');
      if (error) throw error;
      state.items = state.items.filter((it) => it.folder_id !== folder.id);
      forgetItems(inside.map((it) => it.id));
    }
    const { error } = await sb.from('folders').delete().eq('id', folder.id);
    if (error) throw error;
    state.folders = state.folders.filter((f) => f.id !== folder.id);
    for (const it of state.items) if (it.folder_id === folder.id) it.folder_id = null;
    if (state.view === folder.id) state.view = 'all';
    if (state.selected === `hub:${folder.id}`) state.selected = null;
    render();
    toast(mode === 'all' ? '폴더와 단어를 삭제했어요' : '폴더를 삭제하고 단어는 미분류로 옮겼어요');
  } catch (err) {
    fail('폴더를 삭제하지 못했어요', err);
    loadAll();
  }
}

/* ---------- 단어: 추가·이동·삭제 ---------- */

function splitWords(raw) {
  const seen = new Set();
  const out = [];
  for (const part of raw.split(/[,，、\n]/)) {
    const w = normWord(part);
    if (!w || seen.has(keyOf(w))) continue;
    seen.add(keyOf(w));
    out.push(w.slice(0, 200));
  }
  return out;
}

async function addWords(raw) {
  const words = splitWords(raw);
  if (!words.length) return false;

  const anchor = selectedItem();
  const hubFolder = selectedHubFolder();
  const folderId = hubFolder?.id ?? currentFolderId() ?? anchor?.folder_id ?? null;

  const existing = [];
  const fresh = [];
  for (const w of words) {
    const found = state.items.find((it) => keyOf(wordOf(it)) === keyOf(w));
    if (found) existing.push(found);
    else fresh.push(w);
  }

  let created = [];
  if (fresh.length) {
    const { data, error } = await sb.from('items')
      .insert(fresh.map((title) => ({ kind: 'text', title, body: '', folder_id: folderId })))
      .select();
    if (error) { fail('단어를 추가하지 못했어요', error); return false; }
    created = data;
    state.items.push(...created);
  }

  const linked = [];
  if (anchor) {
    const targets = [...created, ...existing].filter((it) => it.id !== anchor.id);
    await addLinks(targets.map((it) => [anchor.id, it.id]), 'manual');
    linked.push(...targets);
  }

  render();

  if (created.length && anchor) toast(`'${wordOf(anchor)}'에 ${linked.length}개 이었어요`);
  else if (created.length) toast(created.length === 1 ? `'${wordOf(created[0])}' 추가` : `단어 ${created.length}개 추가`);
  else if (existing.length && anchor) toast(`이미 있는 단어라 '${wordOf(anchor)}'에 이었어요`);
  else if (existing.length) {
    toast(`'${wordOf(existing[0])}'은(는) 이미 있어요`);
    if (graph?.has(existing[0].id)) selectNode(existing[0].id);
  }
  return true;
}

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
  const n = neighborsOf(item.id).length;
  const ok = await confirmAsk(`'${wordOf(item)}'을(를) 삭제할까요?`,
    n ? `이어진 연결 ${n}개도 함께 사라져요.` : '삭제하면 되돌릴 수 없어요.');
  if (!ok) return false;
  const { error } = await sb.from('items').delete().eq('id', item.id);
  if (error) { fail('삭제하지 못했어요', error); return false; }
  state.items = state.items.filter((it) => it.id !== item.id);
  forgetItems([item.id]);
  render();
  toast('삭제했어요');
  return true;
}

/* ---------- 단어 고치기 ---------- */

const editor = { item: null, folderId: null, snapshot: '' };
const editorDlg = $('#editorDialog');
const editorValue = () => JSON.stringify([$('#editorTitle').value, $('#editorText').value, editor.folderId]);

function openEditor(item) {
  editor.item = item;
  editor.folderId = item.folder_id;
  $('#editorTitle').value = item.title ?? '';
  $('#editorText').value = item.body ?? '';
  $('#editorFolder').textContent = folderName(editor.folderId);
  editor.snapshot = editorValue();
  editorDlg.showModal();
  $('#editorTitle').focus();
}

editorDlg.addEventListener('cancel', async (e) => {
  if (editorValue() === editor.snapshot) return;
  e.preventDefault();
  if (await confirmAsk('저장하지 않고 닫을까요?', '고친 내용이 사라져요.', '닫기')) editorDlg.close();
});

$('#editorMove').addEventListener('click', async () => {
  const picked = await pickFolder(editor.folderId);
  if (picked === undefined) return;
  editor.folderId = picked;
  $('#editorFolder').textContent = folderName(picked);
});

$('#editorForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = normWord($('#editorTitle').value);
  const body = $('#editorText').value;
  if (!title) { toast('단어를 적어 주세요'); $('#editorTitle').focus(); return; }
  const btn = $('#editorSave');
  btn.disabled = true;
  try {
    const { data, error } = await sb.from('items')
      .update({ title, body, folder_id: editor.folderId }).eq('id', editor.item.id).select().single();
    if (error) return fail('저장하지 못했어요', error);
    replaceItem(data);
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

/* ---------- 연결 ---------- */

const pairOf = (x, y) => (x < y ? [x, y] : [y, x]);
const findLink = (x, y) => {
  const [a, b] = pairOf(x, y);
  return state.links.find((l) => l.a_id === a && l.b_id === b);
};
const neighborsOf = (id) =>
  state.links
    .filter((l) => l.a_id === id || l.b_id === id)
    .map((l) => itemById(l.a_id === id ? l.b_id : l.a_id))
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

/* ---------- 신경망 화면 ---------- */

let graph = null;
let lastGraphView = null;

function graphNode(n) {
  if (n.type === 'hub') {
    return h('div', { class: 'kw kw-hub' }, h('i', { class: 'kw-dot' }), h('span', { class: 'kw-label' }, n.label));
  }
  const size = Math.min(7 + n.degree * 2.2, 22);
  return h('div', {
    class: `kw${n.item.body?.trim() ? ' has-memo' : ''}${n.degree ? '' : ' lonely'}`,
    style: `--s:${size}px`,
  }, h('i', { class: 'kw-dot' }), h('span', { class: 'kw-label' }, wordOf(n.item)));
}

function graphData(items) {
  const ids = new Set(items.map((it) => it.id));
  const degree = new Map();
  const edges = [];
  for (const l of state.links) {
    if (!ids.has(l.a_id) || !ids.has(l.b_id)) continue;
    edges.push({ source: l.a_id, target: l.b_id, type: l.origin === 'ai' ? 'ai' : 'link' });
    degree.set(l.a_id, (degree.get(l.a_id) || 0) + 1);
    degree.set(l.b_id, (degree.get(l.b_id) || 0) + 1);
  }

  const nodes = [];
  const hubs = state.view === 'all'
    ? sortedFolders().filter((f) => items.some((it) => it.folder_id === f.id))
    : state.folders.filter((f) => f.id === state.view);
  const R = hubs.length > 1 ? 180 + hubs.length * 50 : 0;
  hubs.forEach((f, i) => {
    const a = (i / hubs.length) * Math.PI * 2 - Math.PI / 2;
    nodes.push({ id: `hub:${f.id}`, type: 'hub', label: f.name, x0: Math.cos(a) * R, y0: Math.sin(a) * R });
  });
  const hubIds = new Set(hubs.map((f) => f.id));
  for (const item of items) {
    nodes.push({ id: item.id, type: 'item', item, degree: degree.get(item.id) || 0 });
    if (item.folder_id && hubIds.has(item.folder_id)) {
      edges.push({ source: `hub:${item.folder_id}`, target: item.id, type: 'hub' });
    }
  }
  return { nodes, edges };
}

function ensureGraph() {
  if (graph) return graph;
  graph = createGraph($('#graph'), {
    renderNode: graphNode,
    bottomInset: 84,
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
      renderAddTarget();
      if (id) graph.reveal(id, $('.dock').offsetHeight + 24);
    },
    onOpen: (id) => {
      if (id.startsWith('hub:')) {
        state.view = id.slice(4);
        state.selected = null;
        render();
        return;
      }
      const item = itemById(id);
      if (item) openEditor(item);
    },
  });
  return graph;
}

function renderEmpty(items) {
  const empty = $('#empty');
  empty.hidden = items.length > 0;
  $('#graphWrap').classList.toggle('is-empty', !items.length);
  if (!items.length) {
    empty.replaceChildren(
      h('div', { class: 'empty-mark' }, h('i'), h('i'), h('i')),
      h('p', { class: 'empty-title' }, '아직 단어가 없어요'),
      h('p', { class: 'muted small' }, '아래 칸에 떠오른 단어를 적어 보세요. 단어를 고른 채로 적으면 그 단어에 바로 이어져요.'),
    );
  }
}

function renderGraph() {
  const items = visibleItems();
  renderEmpty(items);
  const g = ensureGraph();
  if (state.selected) {
    const ok = state.selected.startsWith('hub:')
      ? state.folders.some((f) => `hub:${f.id}` === state.selected)
      : items.some((it) => it.id === state.selected);
    if (!ok) state.selected = null;
  }
  g.setData(graphData(items), { refit: state.view !== lastGraphView });
  lastGraphView = state.view;
  g.setSelected(state.selected);
  g.setLinkFrom(state.linkFrom);
  g.setMarked(state.tray);
  $('#linkHint').hidden = !state.linkFrom;
  renderPanel();
  renderAddTarget();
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
  renderAddTarget();
}

function clearSelection() {
  state.selected = null;
  graph?.setSelected(null);
  renderPanel();
  renderAddTarget();
}

function renderPanel() {
  const panel = $('#graphPanel');
  const id = state.selected;
  if (!id || state.linkFrom) { panel.hidden = true; return; }

  const close = h('button', {
    type: 'button', class: 'icon-btn sm panel-close', 'aria-label': '닫기', onclick: clearSelection,
  }, svgIcon(ICON.close));

  const hub = selectedHubFolder();
  if (hub) {
    const count = state.items.filter((it) => it.folder_id === hub.id).length;
    panel.replaceChildren(
      h('div', { class: 'panel-head' },
        h('span', { class: 'tag' }, '폴더'),
        h('strong', { class: 'panel-title ellipsis' }, hub.name),
        h('span', { class: 'muted small' }, `단어 ${count}`),
        close),
      h('div', { class: 'panel-actions' },
        h('button', {
          type: 'button', class: 'btn primary',
          onclick: () => { state.view = hub.id; state.selected = null; render(); },
        }, '폴더만 보기'),
        h('button', {
          type: 'button', class: 'btn',
          onclick: () => {
            state.items.filter((it) => it.folder_id === hub.id).forEach((it) => state.tray.add(it.id));
            updateTrayUI();
            toast(`'${hub.name}' 단어를 맷돌에 담았어요`);
          },
        }, '전부 맷돌에 담기')),
    );
    panel.hidden = false;
    return;
  }

  const item = itemById(id);
  if (!item) { panel.hidden = true; return; }
  const picked = state.tray.has(item.id);
  const near = neighborsOf(item.id);
  const memo = item.body?.trim();

  panel.replaceChildren(...[
    h('div', { class: 'panel-head' },
      h('strong', { class: 'panel-title ellipsis' }, wordOf(item)),
      h('span', { class: 'muted small ellipsis panel-folder' }, folderName(item.folder_id)),
      close),
    memo ? h('p', { class: 'panel-memo' }, memo) : null,
    h('div', { class: 'panel-actions' },
      h('button', {
        type: 'button', class: 'btn',
        onclick: () => {
          state.linkFrom = item.id;
          graph.setLinkFrom(item.id);
          $('#linkHint').hidden = false;
          renderPanel();
        },
      }, svgIcon(ICON.link), '잇기'),
      h('button', { type: 'button', class: 'btn', onclick: () => openEditor(item) }, svgIcon(ICON.edit), '고치기'),
      h('button', { type: 'button', class: `btn${picked ? ' on' : ''}`, onclick: () => toggleTray(item.id) },
        svgIcon(picked ? ICON.check : ICON.plus), picked ? '담음' : '맷돌'),
      h('button', {
        type: 'button', class: 'icon-btn danger-icon', 'aria-label': '삭제', title: '삭제',
        onclick: () => deleteItem(item),
      }, svgIcon(ICON.trash))),
    near.length
      ? h('div', { class: 'panel-links' },
        h('p', { class: 'panel-label' }, `이어진 단어 ${near.length}`),
        h('div', { class: 'chips' }, near.map((n) =>
          h('span', { class: 'chip' },
            h('button', { type: 'button', class: 'chip-main', onclick: () => selectNode(n.id) },
              h('span', { class: 'ellipsis' }, wordOf(n))),
            h('button', {
              type: 'button', class: 'chip-x', 'aria-label': '연결 끊기', title: '연결 끊기',
              onclick: () => toggleLink(item.id, n.id),
            }, svgIcon(ICON.close))))))
      : null,
  ].filter(Boolean));
  panel.hidden = false;
}

function renderAddTarget() {
  const target = $('#addTarget');
  const item = selectedItem();
  const hub = selectedHubFolder();
  if (!item && !hub) {
    target.hidden = true;
    $('#addInput').placeholder = '단어를 적고 Enter · 쉼표로 여러 개';
    return;
  }
  target.replaceChildren(
    h('span', { class: 'add-target-dot' }),
    h('span', { class: 'ellipsis' }, item ? `'${wordOf(item)}'에 이어 붙이기` : `'${hub.name}' 폴더에 넣기`),
    h('button', { type: 'button', class: 'chip-x', 'aria-label': '고르기 해제', onclick: clearSelection }, svgIcon(ICON.close)),
  );
  target.hidden = false;
  $('#addInput').placeholder = item ? '이어 붙일 단어' : '넣을 단어';
}

$('#addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#addInput');
  const raw = input.value;
  if (!raw.trim()) { input.focus(); return; }
  $('#addSubmit').disabled = true;
  try {
    if (await addWords(raw)) input.value = '';
  } finally {
    $('#addSubmit').disabled = false;
  }
});

$('#linkCancel').addEventListener('click', endLinking);
$('#graphFit').addEventListener('click', () => graph?.fit());
$('#graphZoomIn').addEventListener('click', () => graph?.zoomBy(1.25));
$('#graphZoomOut').addEventListener('click', () => graph?.zoomBy(0.8));

document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') || !state.user) return;
  const typing = e.target.closest?.('input, textarea');
  if (e.key === 'Escape') {
    if (state.linkFrom) endLinking();
    else if (state.selected) clearSelection();
    if (typing) e.target.blur();
  } else if (e.key === '/' && !typing) {
    e.preventDefault();
    $('#addInput').focus();
  }
});

/* ---------- 단어 복사 ---------- */

const copyDlg = $('#copyDialog');
let copyFormat = readPref('grist.copyFormat', 'comma');

function copyPayload(format) {
  const items = visibleItems(); // 만든 순서
  const words = [];
  const seen = new Set();
  for (const it of items) {
    const w = wordOf(it);
    if (seen.has(keyOf(w))) continue;
    seen.add(keyOf(w));
    words.push(w);
  }
  if (format === 'lines') return { text: words.join('\n'), count: words.length };
  if (format === 'comma') return { text: words.join(', '), count: words.length };

  const ids = new Set(items.map((it) => it.id));
  const pairs = state.links
    .filter((l) => ids.has(l.a_id) && ids.has(l.b_id))
    .map((l) => `${wordOf(itemById(l.a_id))} — ${wordOf(itemById(l.b_id))}`);
  const lines = [`단어: ${words.join(', ')}`];
  if (pairs.length) lines.push('', '연결:', ...pairs);
  return { text: lines.join('\n'), count: words.length };
}

function renderCopy() {
  const { text, count } = copyPayload(copyFormat);
  $('#copyText').value = text;
  $('#copyCount').textContent = `단어 ${count}개`;
  document.querySelectorAll('#copyFormats [data-format]').forEach((b) => {
    const on = b.dataset.format === copyFormat;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 권한이 없거나 오래된 브라우저: 글상자를 선택해서 복사
    const ta = $('#copyText');
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    try { return document.execCommand('copy'); } catch { return false; }
  }
}

$('#copyBtn').addEventListener('click', () => {
  if (!visibleItems().length) { toast('복사할 단어가 없어요'); return; }
  renderCopy();
  copyDlg.showModal();
  $('#copyDo').focus();
});
document.querySelectorAll('#copyFormats [data-format]').forEach((b) =>
  b.addEventListener('click', () => {
    copyFormat = b.dataset.format;
    writePref('grist.copyFormat', copyFormat);
    renderCopy();
  }));
$('#copyDo').addEventListener('click', async () => {
  const ok = await writeClipboard($('#copyText').value);
  if (ok) {
    copyDlg.close();
    toast(`단어 ${copyPayload(copyFormat).count}개를 복사했어요`);
  } else {
    toast('자동 복사가 막혔어요. 글상자를 길게 눌러 직접 복사해 주세요', true);
    $('#copyText').select();
  }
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
  renderPanel();
}

/* ---------- 맷돌: AI ---------- */

const aiDlg = $('#aiDialog');
const ai = { sources: [], direction: '', busy: false, fromTray: false };

function aiSources() {
  if (state.tray.size) {
    return { fromTray: true, items: state.items.filter((it) => state.tray.has(it.id)).slice(0, AI_MAX) };
  }
  return { fromTray: false, items: visibleItems().slice(-AI_MAX) };
}

function sourceChips(items, limit = 40) {
  const shown = items.slice(0, limit);
  return h('div', { class: 'chips' },
    shown.map((it) => h('span', { class: 'chip static' }, h('span', { class: 'ellipsis' }, wordOf(it)))),
    items.length > limit ? h('span', { class: 'chip static muted' }, `외 ${items.length - limit}개`) : null);
}

function openAi() {
  const { fromTray, items } = aiSources();
  if (!items.length) { toast('먼저 단어를 모아 주세요'); return; }
  ai.sources = items;
  ai.fromTray = fromTray;
  if (!ai.busy) renderAiSetup();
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
      ? `담은 단어 ${items.length}개를 갈아요.`
      : `담은 단어가 없어서 지금 망의 단어 ${items.length}개를 갈아요. 단어를 누르고 '맷돌'로 골라 담을 수도 있어요.`),
    sourceChips(items),
    h('label', { class: 'ai-field' }, h('span', { class: 'panel-label' }, '방향'), direction),
    h('div', { class: 'ai-options' },
      option('essay', '에세이 · 세계관 쓰기', '단어들을 관통하는 생각을 한 편의 글로 엮어요', ICON.edit),
      option('ideas', '비슷한 단어 찾기', '결이 맞지만 아직 없는 단어를 찾아 망에 이어요', 'M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M6 18l2-2M16 8l2-2')),
  );
}

function renderAiLoading(mode) {
  $('#aiBody').replaceChildren(
    h('div', { class: 'ai-loading' },
      h('div', { class: 'mill' }, h('i'), h('i'), h('i'), h('i'), h('i')),
      h('p', {}, mode === 'essay' ? '단어들을 갈아 글로 엮는 중이에요' : '결이 맞는 단어를 찾는 중이에요'),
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
    if (!aiDlg.open) { renderAiSetup(); return; }
    if (mode === 'essay') renderEssay(data.essay);
    else renderIdeas(data.ideas || []);
  } catch (err) {
    console.error(err);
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

async function saveWord({ title, body }, linkTo) {
  const existing = state.items.find((it) => keyOf(wordOf(it)) === keyOf(title));
  let item = existing;
  if (!item) {
    const { data, error } = await sb.from('items')
      .insert({ kind: 'text', title: normWord(title), body: body || '', folder_id: currentFolderId() }).select().single();
    if (error) { fail('저장하지 못했어요', error); return null; }
    item = data;
    state.items.push(item);
  }
  await addLinks(linkTo.map((id) => [item.id, id]), 'ai');
  render();
  return item;
}

function renderEssay(essay) {
  const saveBtn = h('button', {
    type: 'button', class: 'btn primary',
    onclick: async () => {
      saveBtn.disabled = true;
      const saved = await saveWord(essay, ai.sources.map((it) => it.id));
      if (saved) { saveBtn.textContent = '저장했어요'; toast('제목을 단어로, 본문을 메모로 저장하고 이었어요'); }
      else saveBtn.disabled = false;
    },
  }, '망에 저장');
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
  const sourceIds = ai.sources.map((it) => it.id);
  const addOne = async (idea, btn) => {
    if (btn.disabled) return;
    btn.disabled = true;
    const related = (idea.related || []).filter((id) => itemById(id));
    const saved = await saveWord(idea, related.length ? related : sourceIds);
    if (saved) { btn.textContent = '이었음'; btn.classList.add('done'); }
    else btn.disabled = false;
  };

  const rows = ideas.map((idea) => {
    const btn = h('button', { type: 'button', class: 'btn sm-btn', onclick: () => addOne(idea, btn) }, '망에 잇기');
    const related = (idea.related || []).map(itemById).filter(Boolean);
    return {
      idea, btn,
      el: h('article', { class: 'idea' },
        h('div', { class: 'idea-head' }, h('h3', {}, idea.title), btn),
        h('p', { class: 'idea-body' }, idea.body),
        related.length ? h('div', { class: 'idea-from' }, h('span', { class: 'muted small' }, '이어질 단어'), sourceChips(related, 6)) : null),
    };
  });

  $('#aiBody').replaceChildren(
    h('div', { class: 'ai-result-actions top' },
      h('p', { class: 'ai-lede' }, `단어 ${ideas.length}개를 찾았어요. 잇기를 누르면 망에 단어로 들어가요.`),
      h('div', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', onclick: renderAiSetup }, '다시'),
      h('button', {
        type: 'button', class: 'btn primary',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          for (const r of rows) await addOne(r.idea, r.btn);
          toast('모두 이었어요');
        },
      }, '모두 잇기')),
    h('div', { class: 'ideas' }, rows.map((r) => r.el)),
  );
  $('#aiBody').scrollTop = 0;
}

$('#aiBtn').addEventListener('click', openAi);
$('#aiClearTray').addEventListener('click', () => {
  state.tray.clear();
  updateTrayUI();
  $('#aiClearTray').hidden = true;
  if (ai.busy) return;
  const { fromTray, items } = aiSources();
  ai.sources = items;
  ai.fromTray = fromTray;
  if (items.length) renderAiSetup();
  else aiDlg.close();
});

/* ---------- 화면 그리기 ---------- */

function render() {
  if (state.view !== 'all' && state.view !== 'unsorted' && !state.folders.some((f) => f.id === state.view)) {
    state.view = 'all';
  }
  renderNav();
  renderHeader();
  renderGraph();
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
      'aria-current': state.view === key ? 'page' : null,
      onclick: () => {
        state.view = key;
        state.selected = null;
        state.linkFrom = null;
        closeDrawer();
        render();
      },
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
  $('#viewCount').textContent = `단어 ${visibleItems().length}`;
  $('#folderActions').hidden = !folder;
  document.title = folder ? `${folder.name} · grist` : 'grist';
}

/* ---------- 서랍 · 폴더 버튼 ---------- */

function closeDrawer() { document.body.classList.remove('drawer-open'); }
$('#menuBtn').addEventListener('click', () => document.body.classList.toggle('drawer-open'));
$('#scrim').addEventListener('click', closeDrawer);

$('#newFolderBtn').addEventListener('click', () => createFolder());
$('#renameFolderBtn').addEventListener('click', () => {
  const f = state.folders.find((x) => x.id === state.view);
  if (f) renameFolder(f);
});
$('#deleteFolderBtn').addEventListener('click', () => {
  const f = state.folders.find((x) => x.id === state.view);
  if (f) deleteFolder(f);
});

/* ---------- 시작 ---------- */

sb.auth.onAuthStateChange((_event, session) => {
  // 콜백 안에서 바로 Supabase를 부르면 잠금이 걸릴 수 있어 다음 틱으로 넘긴다
  setTimeout(() => applySession(session), 0);
});
sb.auth.getSession().then(({ data }) => applySession(data.session));
