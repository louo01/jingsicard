-- =====================================================================
-- 心靈轉折王｜Supabase 跨區域網路即時連線 資料表設定
-- 使用方式：登入 Supabase Dashboard -> SQL Editor -> 貼上本檔全部內容 -> Run
-- =====================================================================

create table if not exists public.jingsi_rooms (
  code text primary key check (code ~ '^[A-Z0-9]{4}$'),
  phase text not null default 'lobby',
  state jsonb not null,
  version bigint not null default 1,
  updated_at timestamptz not null default now()
);

create index if not exists idx_jingsi_rooms_updated_at
  on public.jingsi_rooms (updated_at);

-- 自動更新 updated_at
create or replace function public.jingsi_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_jingsi_rooms_updated_at on public.jingsi_rooms;
create trigger trg_jingsi_rooms_updated_at
  before update on public.jingsi_rooms
  for each row
  execute function public.jingsi_touch_updated_at();

-- 授與 anon / authenticated 角色資料表權限（新版 Supabase 必須明確授權）
grant usage on schema public to anon, authenticated;
grant select, insert, update on table public.jingsi_rooms to anon, authenticated;

-- 啟用 Row Level Security（匿名公開房間遊戲模式）
alter table public.jingsi_rooms enable row level security;

drop policy if exists "jingsi_rooms_select" on public.jingsi_rooms;
create policy "jingsi_rooms_select"
  on public.jingsi_rooms for select
  to anon, authenticated
  using (true);

drop policy if exists "jingsi_rooms_insert" on public.jingsi_rooms;
create policy "jingsi_rooms_insert"
  on public.jingsi_rooms for insert
  to anon, authenticated
  with check (char_length(code) = 4 and version = 1);

drop policy if exists "jingsi_rooms_update" on public.jingsi_rooms;
create policy "jingsi_rooms_update"
  on public.jingsi_rooms for update
  to anon, authenticated
  using (true)
  with check (char_length(code) = 4);

drop policy if exists "jingsi_rooms_delete" on public.jingsi_rooms;
create policy "jingsi_rooms_delete"
  on public.jingsi_rooms for delete
  using (updated_at < now() - interval '6 hours');

-- 啟用 Supabase Realtime 即時推送（若重複執行會自動略過）
do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'jingsi_rooms'
  ) then
    alter publication supabase_realtime add table public.jingsi_rooms;
  end if;
end $$;

-- 選用：手動清理超過 6 小時的閒置房間
create or replace function public.jingsi_cleanup_old_rooms()
returns integer
language plpgsql
security definer
as $$
declare
  deleted_count integer;
begin
  delete from public.jingsi_rooms
  where updated_at < now() - interval '6 hours';
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;
