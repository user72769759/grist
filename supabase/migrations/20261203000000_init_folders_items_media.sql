-- Grist 초기 스키마: 폴더, 항목(글·이미지·영상·음악), 파일 저장소
-- Supabase 프로젝트 grist(ngwyioitdwpgpvihgocw)에 이미 적용됨

-- updated_at 자동 갱신
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- 폴더
create table public.folders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index folders_user_id_idx on public.folders(user_id);
create trigger folders_updated_at before update on public.folders
  for each row execute function public.set_updated_at();

-- 항목: text / image / video / audio
-- folder_id가 null이면 '미분류'
create table public.items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  folder_id uuid references public.folders(id) on delete set null,
  kind text not null check (kind in ('text', 'image', 'video', 'audio')),
  title text not null default '',
  body text,
  storage_path text,
  file_name text,
  mime_type text,
  size_bytes bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint media_has_file check (kind = 'text' or storage_path is not null)
);
create index items_user_id_idx on public.items(user_id);
create index items_folder_id_idx on public.items(folder_id);
create index items_created_at_idx on public.items(user_id, created_at desc);
create trigger items_updated_at before update on public.items
  for each row execute function public.set_updated_at();

-- 행 단위 보안: 본인 데이터만
alter table public.folders enable row level security;
alter table public.items enable row level security;

create policy "folders_select_own" on public.folders for select to authenticated
  using (user_id = (select auth.uid()));
create policy "folders_insert_own" on public.folders for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "folders_update_own" on public.folders for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "folders_delete_own" on public.folders for delete to authenticated
  using (user_id = (select auth.uid()));

create policy "items_select_own" on public.items for select to authenticated
  using (user_id = (select auth.uid()));
create policy "items_insert_own" on public.items for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (folder_id is null or exists (
      select 1 from public.folders f where f.id = folder_id and f.user_id = (select auth.uid())))
  );
create policy "items_update_own" on public.items for update to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and (folder_id is null or exists (
      select 1 from public.folders f where f.id = folder_id and f.user_id = (select auth.uid())))
  );
create policy "items_delete_own" on public.items for delete to authenticated
  using (user_id = (select auth.uid()));

-- 파일 저장소: 비공개 버킷, <user_id>/<파일> 경로로 저장, 파일당 50MB
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', false, 52428800, array['image/*', 'video/*', 'audio/*'])
on conflict (id) do nothing;

create policy "media_select_own" on storage.objects for select to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "media_insert_own" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "media_update_own" on storage.objects for update to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "media_delete_own" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
