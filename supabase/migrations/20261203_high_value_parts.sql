-- ============================================================================
-- 高价值配件电子档案（轮胎 / 电瓶 / 火花塞）
-- 2026-12-03
--
-- 设计：
--   vehicle_high_value        每台车一行，保存当前车型（默认 t6）
--   vehicle_high_value_items  每个胎位 / 电瓶 / 火花塞一行
--                             item_type = tire | battery | plug
--                             tire 用 position 区分胎位（1L / 2LO ...），
--                             battery / plug 的 position 固定为 ''
--   一个条目包含当前后五位编码、首次登记时间、最近修改时间、操作人、
--   history jsonb（每次修改的旧码 → 新码、时间、操作人、备注）。
--
-- 在 Supabase SQL Editor 执行本文件，或使用 `supabase db push`。
-- 重复执行安全（if not exists / drop policy if exists）。
-- ============================================================================

begin;

create table if not exists public.vehicle_high_value (
  vehicle_id text primary key references public.vehicles(id) on delete cascade,
  model text not null default 't6',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.vehicle_high_value_items (
  id text primary key default gen_random_uuid()::text,
  vehicle_id text not null references public.vehicles(id) on delete cascade,
  item_type text not null check (item_type in ('tire', 'battery', 'plug')),
  position text not null default '',
  code text not null,
  first_at timestamptz,
  updated_at timestamptz not null default now(),
  created_by text,
  history jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  unique (vehicle_id, item_type, position)
);

create index if not exists vehicle_high_value_items_vehicle_idx
  on public.vehicle_high_value_items (vehicle_id, item_type);
create index if not exists vehicle_high_value_items_updated_idx
  on public.vehicle_high_value_items (updated_at desc);

-- ---------------------------------------------------------------------------
-- RLS：管理员 / 员工可写，访客只读（与其它业务表一致）
-- ---------------------------------------------------------------------------
alter table public.vehicle_high_value enable row level security;
drop policy if exists vehicle_high_value_app_write on public.vehicle_high_value;
create policy vehicle_high_value_app_write on public.vehicle_high_value
  for all to authenticated
  using (public.current_app_role() in ('admin', 'staff'))
  with check (public.current_app_role() in ('admin', 'staff'));
drop policy if exists vehicle_high_value_app_read on public.vehicle_high_value;
create policy vehicle_high_value_app_read on public.vehicle_high_value
  for select to authenticated
  using (public.current_app_role() in ('admin', 'staff', 'viewer'));

alter table public.vehicle_high_value_items enable row level security;
drop policy if exists vehicle_high_value_items_app_write on public.vehicle_high_value_items;
create policy vehicle_high_value_items_app_write on public.vehicle_high_value_items
  for all to authenticated
  using (public.current_app_role() in ('admin', 'staff'))
  with check (public.current_app_role() in ('admin', 'staff'));
drop policy if exists vehicle_high_value_items_app_read on public.vehicle_high_value_items;
create policy vehicle_high_value_items_app_read on public.vehicle_high_value_items
  for select to authenticated
  using (public.current_app_role() in ('admin', 'staff', 'viewer'));

grant select, insert, update, delete on public.vehicle_high_value to authenticated;
grant select, insert, update, delete on public.vehicle_high_value_items to authenticated;
revoke all on public.vehicle_high_value from anon;
revoke all on public.vehicle_high_value_items from anon;

-- ---------------------------------------------------------------------------
-- Realtime：新增 / 修改后其它标签页可收到变更
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['vehicle_high_value', 'vehicle_high_value_items'] loop
      if not exists (
        select 1 from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = t
      ) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

-- 让 PostgREST 立即刷新 schema cache（新表 / 新列）
notify pgrst, 'reload schema';

commit;
