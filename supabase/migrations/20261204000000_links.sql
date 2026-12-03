-- 항목 사이의 연결(망). 방향 없는 연결이라 a_id < b_id로 한 쌍만 저장
create table public.links (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  a_id uuid not null references public.items(id) on delete cascade,
  b_id uuid not null references public.items(id) on delete cascade,
  origin text not null default 'manual' check (origin in ('manual', 'ai')),
  created_at timestamptz not null default now(),
  constraint links_ordered check (a_id < b_id),
  constraint links_unique unique (a_id, b_id)
);
create index links_user_id_idx on public.links(user_id);
create index links_b_id_idx on public.links(b_id);

alter table public.links enable row level security;

create policy "links_select_own" on public.links for select to authenticated
  using (user_id = (select auth.uid()));
create policy "links_insert_own" on public.links for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.items i where i.id = a_id and i.user_id = (select auth.uid()))
    and exists (select 1 from public.items i where i.id = b_id and i.user_id = (select auth.uid()))
  );
create policy "links_delete_own" on public.links for delete to authenticated
  using (user_id = (select auth.uid()));
