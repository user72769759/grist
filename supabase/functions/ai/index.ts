// 맷돌: 모아 둔 조각으로 에세이·세계관을 쓰거나 비슷한 아이디어를 찾는다.
// 필요한 비밀값: ANTHROPIC_API_KEY (선택: ANTHROPIC_MODEL)
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { encodeBase64 } from 'jsr:@std/encoding@1/base64';

const MODEL = Deno.env.get('ANTHROPIC_MODEL') ?? 'claude-sonnet-5-5';
const MAX_ITEMS = 60;
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 3_500_000;
const MAX_TEXT_PER_ITEM = 4000;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const KIND_LABEL: Record<string, string> = { text: '글', image: '사진', video: '영상', audio: '음악' };

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const SYSTEM_BASE = `너는 한 사람이 모아 둔 아이디어 조각(글, 단어, 사진, 영상, 음악)을 읽는 편집자이자 동료 창작자다.
조각은 [번호]로 구분된다. 사진은 이미지를 직접 보고, 영상과 음악은 제목과 파일 이름만 알 수 있으니 그 내용을 지어내지 말고 제목이 주는 인상 정도로만 다룬다.
"연결" 목록은 이 사람이 직접 이어 둔 조각 쌍이다. 왜 이었을지 짐작하는 것도 좋은 단서가 된다.
한국어로 쓴다. 뻔한 칭찬, 일반론, 과장된 수사는 피하고 구체적으로 쓴다.`;

const ESSAY_SYSTEM = `${SYSTEM_BASE}

할 일: 이 조각들을 관통하는 감각·가치·긴장을 찾아, 이 사람의 세계관을 드러내는 에세이 한 편을 쓴다.
- 조각을 하나씩 나열하거나 요약하지 말고, 그것들을 꿰는 생각을 쓴다. 필요하면 조각을 구체적으로 불러와 근거로 삼는다.
- 이 사람이 아직 말로 하지 않았지만 조각들이 가리키는 방향을 한 걸음 더 밀고 나간다.
- 분량은 1,200~2,000자. 문단 사이는 빈 줄로 나눈다. 마크다운 기호는 쓰지 않는다.
- 사용자가 방향을 주면 그 방향을 우선한다.
write_essay 도구로 제목과 본문을 낸다.`;

const IDEAS_SYSTEM = `${SYSTEM_BASE}

할 일: 이 조각들과 결이 맞지만 아직 모아 두지 않은 새 아이디어 6개를 제안한다.
- 각 아이디어는 구체적이어야 한다: 실제 인물·작품·장소·개념·기법·실험을 가리키거나, 바로 해 볼 수 있는 만들기 아이디어여야 한다.
- 이미 있는 조각을 다시 말하지 않는다. 서로 다른 방향 여섯 개로 넓힌다.
- 본문(body)은 2~4문장: 무엇인지, 그리고 이 사람의 어떤 조각과 왜 이어지는지.
- related에는 이 아이디어가 이어지는 조각 번호를 1~4개 넣는다.
- 사용자가 방향을 주면 그 방향을 우선한다.
suggest_ideas 도구로 낸다.`;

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
  name: 'suggest_ideas',
  description: '제안할 아이디어 목록을 낸다.',
  input_schema: {
    type: 'object',
    properties: {
      ideas: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '짧은 이름 (단어나 짧은 구)' },
            body: { type: 'string' },
            related: { type: 'array', items: { type: 'integer' }, description: '이어지는 조각 번호' },
          },
          required: ['title', 'body', 'related'],
        },
      },
    },
    required: ['ideas'],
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
  if (!ids.length) return json({ error: 'no_items', message: '조각을 하나 이상 골라 주세요.' }, 400);
  const direction = typeof payload.direction === 'string' ? payload.direction.slice(0, 500).trim() : '';

  // RLS 덕분에 본인 항목만 읽힌다
  const { data: rows, error: itemsError } = await sb.from('items').select('*').in('id', ids);
  if (itemsError) return json({ error: 'db', message: itemsError.message }, 500);
  const order = new Map(ids.map((id, i) => [id, i]));
  const items = (rows ?? []).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  if (!items.length) return json({ error: 'no_items', message: '조각을 찾지 못했어요.' }, 404);

  const { data: folders } = await sb.from('folders').select('id,name');
  const folderName = new Map((folders ?? []).map((f) => [f.id, f.name]));
  const { data: links } = await sb.from('links').select('a_id,b_id');

  const num = new Map(items.map((it, i) => [it.id, i + 1]));
  const content: Array<Record<string, unknown>> = [];
  content.push({ type: 'text', text: `모아 둔 조각 ${items.length}개:` });

  let images = 0;
  for (const it of items) {
    const n = num.get(it.id);
    const head = `[${n}] ${KIND_LABEL[it.kind] ?? it.kind}` +
      (it.folder_id ? ` · 폴더: ${folderName.get(it.folder_id) ?? ''}` : '') +
      (it.title ? ` · 제목: ${it.title}` : '');
    if (it.kind === 'text') {
      const body = (it.body ?? '').slice(0, MAX_TEXT_PER_ITEM);
      content.push({ type: 'text', text: `${head}\n${body}` });
    } else if (it.kind === 'image' && images < MAX_IMAGES && IMAGE_TYPES.has(it.mime_type) && (it.size_bytes ?? 0) <= MAX_IMAGE_BYTES) {
      const { data: blob } = await sb.storage.from('media').download(it.storage_path);
      if (blob) {
        images++;
        content.push({ type: 'text', text: `${head} (아래 이미지)` });
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: it.mime_type, data: encodeBase64(new Uint8Array(await blob.arrayBuffer())) },
        });
      } else {
        content.push({ type: 'text', text: `${head} · 파일: ${it.file_name ?? ''}` });
      }
    } else {
      content.push({ type: 'text', text: `${head} · 파일: ${it.file_name ?? ''}` });
    }
  }

  const pairs = (links ?? [])
    .filter((l) => num.has(l.a_id) && num.has(l.b_id))
    .map((l) => `[${num.get(l.a_id)}]—[${num.get(l.b_id)}]`);
  if (pairs.length) content.push({ type: 'text', text: `연결: ${pairs.join(', ')}` });
  content.push({ type: 'text', text: direction ? `사용자가 준 방향: ${direction}` : '사용자가 준 방향: 없음' });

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
      messages: [{ role: 'user', content }],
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
  const ideas = (call.input.ideas ?? []).map((idea: { title?: string; body?: string; related?: number[] }) => ({
    title: String(idea.title ?? '').trim(),
    body: String(idea.body ?? '').trim(),
    related: [...new Set((idea.related ?? []).map((n) => byNum.get(n)).filter(Boolean))],
  })).filter((idea: { title: string }) => idea.title);
  return json({ ideas });
});
