// 맷돌: 모아 둔 단어로 에세이·세계관을 쓰거나 결이 맞는 새 단어를 찾는다.
// 필요한 비밀값: ANTHROPIC_API_KEY (선택: ANTHROPIC_MODEL)
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const MODEL = Deno.env.get('ANTHROPIC_MODEL') ?? 'claude-sonnet-5-5';
const MAX_ITEMS = 150;
const MAX_MEMO = 1500;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const SYSTEM_BASE = `너는 한 사람이 모아 둔 단어(키워드)들의 신경망을 읽는 편집자이자 동료 창작자다.
단어는 [번호]로 구분되고, 일부에는 메모가 붙어 있다. "연결" 목록은 이 사람이 직접 이어 둔 단어 쌍이다.
연결은 이 사람의 생각이 어디서 어디로 건너가는지 보여 주는 가장 중요한 단서다. 연결이 많이 모인 단어는 생각의 중심이다.
한국어로 쓴다. 뻔한 칭찬, 일반론, 과장된 수사는 피하고 구체적으로 쓴다.`;

const ESSAY_SYSTEM = `${SYSTEM_BASE}

할 일: 이 단어들과 연결을 관통하는 감각·가치·긴장을 찾아, 이 사람의 세계관을 드러내는 에세이 한 편을 쓴다.
- 단어를 하나씩 나열하거나 풀이하지 말고, 그것들을 꿰는 생각을 쓴다. 필요하면 단어와 연결을 구체적으로 불러와 근거로 삼는다.
- 이 사람이 아직 말로 하지 않았지만 단어들이 가리키는 방향을 한 걸음 더 밀고 나간다.
- 분량은 1,200~2,000자. 문단 사이는 빈 줄로 나눈다. 마크다운 기호는 쓰지 않는다.
- 제목은 짧게, 이 망에 새 단어로 들어갈 수 있을 만큼.
- 사용자가 방향을 주면 그 방향을 우선한다.
write_essay 도구로 제목과 본문을 낸다.`;

const IDEAS_SYSTEM = `${SYSTEM_BASE}

할 일: 이 신경망과 결이 맞지만 아직 없는 새 단어 8개를 제안한다.
- 각 단어(title)는 1~4어절의 키워드다. 실제 인물·작품·장소·개념·기법·재료처럼 구체적인 것을 우선한다.
- 이미 있는 단어나 그 동의어는 내지 않는다. 서로 다른 방향으로 넓힌다.
- body는 1~2문장: 무엇인지, 그리고 어느 단어와 왜 이어지는지.
- related에는 이 단어가 이어질 기존 단어 번호를 1~3개 넣는다.
- 사용자가 방향을 주면 그 방향을 우선한다.
suggest_words 도구로 낸다.`;

const ESSAY_TOOL = {
  name: 'write_essay',
  description: '완성한 에세이를 낸다.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '짧은 제목' },
      body: { type: 'string', description: '본문. 문단 사이는 빈 줄.' },
    },
    required: ['title', 'body'],
  },
};

const IDEAS_TOOL = {
  name: 'suggest_words',
  description: '제안할 새 단어 목록을 낸다.',
  input_schema: {
    type: 'object',
    properties: {
      words: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '키워드 (1~4어절)' },
            body: { type: 'string', description: '1~2문장 설명' },
            related: { type: 'array', items: { type: 'integer' }, description: '이어질 기존 단어 번호' },
          },
          required: ['title', 'body', 'related'],
        },
      },
    },
    required: ['words'],
  },
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST만 받아요' }, 405);

  const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
  if (!apiKey) {
    return json({
      error: 'NO_KEY',
      message: 'AI 키가 아직 없어요. Supabase → Edge Functions → Secrets에 ANTHROPIC_API_KEY를 넣어 주세요.',
    }, 503);
  }

  const authHeader = req.headers.get('Authorization') ?? '';
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: { user } } = await sb.auth.getUser(authHeader.replace(/^Bearer\s+/i, ''));
  if (!user) return json({ error: 'unauthorized', message: '다시 로그인해 주세요.' }, 401);

  let payload: { mode?: string; itemIds?: unknown; direction?: unknown };
  try { payload = await req.json(); } catch { return json({ error: 'bad_json', message: '요청을 읽지 못했어요.' }, 400); }
  const mode = payload.mode;
  if (mode !== 'essay' && mode !== 'ideas') return json({ error: 'bad_mode', message: '알 수 없는 요청이에요.' }, 400);
  const ids = Array.isArray(payload.itemIds) ? payload.itemIds.filter((x) => typeof x === 'string').slice(0, MAX_ITEMS) : [];
  if (!ids.length) return json({ error: 'no_items', message: '단어를 하나 이상 골라 주세요.' }, 400);
  const direction = typeof payload.direction === 'string' ? payload.direction.slice(0, 500).trim() : '';

  // 행 단위 보안 덕분에 본인 단어만 읽힌다
  const { data: rows, error: itemsError } = await sb.from('items').select('id,title,body,folder_id').in('id', ids).eq('kind', 'text');
  if (itemsError) return json({ error: 'db', message: itemsError.message }, 500);
  const order = new Map(ids.map((id, i) => [id, i]));
  const items = (rows ?? []).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  if (!items.length) return json({ error: 'no_items', message: '단어를 찾지 못했어요.' }, 404);

  const { data: folders } = await sb.from('folders').select('id,name');
  const folderName = new Map((folders ?? []).map((f) => [f.id, f.name]));
  const { data: links } = await sb.from('links').select('a_id,b_id');

  const num = new Map(items.map((it, i) => [it.id, i + 1]));
  const lines = items.map((it, i) => {
    const word = (it.title ?? '').trim() || '(빈 단어)';
    const folder = it.folder_id ? ` (폴더: ${folderName.get(it.folder_id) ?? ''})` : '';
    const memo = (it.body ?? '').trim();
    return `[${i + 1}] ${word}${folder}${memo ? `\n    메모: ${memo.slice(0, MAX_MEMO).replace(/\n/g, ' ')}` : ''}`;
  });
  const pairs = (links ?? [])
    .filter((l) => num.has(l.a_id) && num.has(l.b_id))
    .map((l) => `[${num.get(l.a_id)}]—[${num.get(l.b_id)}]`);

  const text = [
    `단어 ${items.length}개:`,
    ...lines,
    '',
    pairs.length ? `연결: ${pairs.join(', ')}` : '연결: 없음',
    '',
    direction ? `사용자가 준 방향: ${direction}` : '사용자가 준 방향: 없음',
  ].join('\n');

  const tool = mode === 'essay' ? ESSAY_TOOL : IDEAS_TOOL;
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4096,
      system: mode === 'essay' ? ESSAY_SYSTEM : IDEAS_SYSTEM,
      tools: [tool],
      tool_choice: { type: 'tool', name: tool.name },
      messages: [{ role: 'user', content: text }],
    }),
  });
  const out = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = out?.error?.message ?? `AI 요청이 실패했어요 (${res.status})`;
    return json({ error: 'anthropic', message: msg }, 502);
  }
  const call = out?.content?.find((c: { type: string }) => c.type === 'tool_use');
  if (!call) return json({ error: 'empty', message: 'AI가 답을 내지 못했어요. 다시 해 보세요.' }, 502);

  if (mode === 'essay') {
    return json({ essay: { title: String(call.input.title ?? '').trim(), body: String(call.input.body ?? '').trim() } });
  }
  const byNum = new Map(items.map((it, i) => [i + 1, it.id]));
  const ideas = (call.input.words ?? []).map((w: { title?: string; body?: string; related?: number[] }) => ({
    title: String(w.title ?? '').trim(),
    body: String(w.body ?? '').trim(),
    related: [...new Set((w.related ?? []).map((n) => byNum.get(n)).filter(Boolean))],
  })).filter((w: { title: string }) => w.title);
  return json({ ideas });
});
