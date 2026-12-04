-- ---------------------------------------------------------------------------
-- UNIONSTAR TMS: 司机端链接设备锁定 + 考勤自定义定位点
-- ---------------------------------------------------------------------------
-- 1) order_device_locks：司机端链接（report.html?id=...）首次打开时把订单
--    绑定到当前设备码；之后只有同一设备码可继续打开，防止把链接转发给
--    他人代为滑动 / 推进状态。设备码只通过安全定义函数校验，客户端无法
--    读到其他设备的设备码，也无法改写已绑定记录。
-- 2) attendance_locations：考勤打卡定位点（可多个），每个点独立设置
--    允许半径（米）。管理员在 attendance.html「管理」里用地图 / 当前坐标
--    维护，员工打卡时按"任一启用定位点半径内"判定。
--
-- 应用方式（任选其一）：
--   - Supabase Dashboard → SQL Editor：整段粘贴执行
--   - supabase db push
-- 迁移可重复执行（create if not exists / create or replace）。
-- ---------------------------------------------------------------------------

begin;

-- ===========================================================================
-- 1. 司机端订单设备锁定
-- ===========================================================================
create table if not exists public.order_device_locks (
  order_id text primary key references public.orders(id) on delete cascade,
  device_code text not null,
  device_label text,
  bound_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists order_device_locks_device_idx
  on public.order_device_locks (device_code);

alter table public.order_device_locks enable row level security;

-- 管理端（动态监控）需要看到某订单绑在哪台设备上，便于换机 / 丢机后重置
drop policy if exists order_device_locks_staff_read on public.order_device_locks;
create policy order_device_locks_staff_read on public.order_device_locks
  for select to authenticated
  using (public.current_app_role() in ('admin', 'staff'));

-- 仅管理员可解绑（DELETE）。写入一律走下面的 bind_order_device() 函数，
-- 不允许客户端直接 INSERT / UPDATE，避免链接被转发后改写设备码。
drop policy if exists order_device_locks_admin_delete on public.order_device_locks;
create policy order_device_locks_admin_delete on public.order_device_locks
  for delete to authenticated
  using (public.current_app_role() = 'admin');

revoke all on public.order_device_locks from anon;
grant select, delete on public.order_device_locks to authenticated;

/* 首次打开绑定 / 再次打开校验。
   返回 jsonb：
     { status: 'bound' | 'ok' | 'locked' | 'not_found' | 'error', bound_at }
   - 不返回已绑定的 device_code，防止别人读到设备码后冒充。
   - security definer：司机端即使未登录（anon）也能完成绑定，但只能
     "首次占位"，无法覆盖别人的绑定。 */
create or replace function public.bind_order_device(
  p_order_id text,
  p_device_code text,
  p_device_label text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order text := nullif(btrim(coalesce(p_order_id, '')), '');
  v_code text := nullif(btrim(coalesce(p_device_code, '')), '');
  v_label text := nullif(btrim(coalesce(p_device_label, '')), '');
  v_row public.order_device_locks%rowtype;
begin
  if v_order is null or v_code is null or length(v_code) < 8 or length(v_code) > 128 then
    return jsonb_build_object('status', 'error', 'message', 'invalid order or device code');
  end if;

  if not exists (select 1 from public.orders where id = v_order) then
    return jsonb_build_object('status', 'not_found');
  end if;

  select * into v_row
    from public.order_device_locks
   where order_id = v_order
   for update;

  if found then
    if v_row.device_code = v_code then
      update public.order_device_locks
         set last_seen_at = now(),
             device_label = coalesce(v_label, device_label)
       where order_id = v_order;
      return jsonb_build_object('status', 'ok', 'bound_at', v_row.bound_at);
    end if;
    return jsonb_build_object('status', 'locked', 'bound_at', v_row.bound_at);
  end if;

  begin
    insert into public.order_device_locks (order_id, device_code, device_label, bound_at, last_seen_at)
    values (v_order, v_code, v_label, now(), now());
    return jsonb_build_object('status', 'bound', 'bound_at', now());
  exception when unique_violation then
    -- 两台设备同时首次打开：先写入者获胜，后到者按"已绑定"判断
    select * into v_row from public.order_device_locks where order_id = v_order;
    if v_row.device_code = v_code then
      return jsonb_build_object('status', 'ok', 'bound_at', v_row.bound_at);
    end if;
    return jsonb_build_object('status', 'locked', 'bound_at', v_row.bound_at);
  end;
end;
$$;

revoke all on function public.bind_order_device(text, text, text) from public;
grant execute on function public.bind_order_device(text, text, text) to anon, authenticated;

-- ===========================================================================
-- 2. 考勤自定义定位点（开放范围 = radius_m）
-- ===========================================================================
create table if not exists public.attendance_locations (
  id text primary key default gen_random_uuid()::text,
  name text not null default 'Attendance Point',
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  radius_m integer not null default 200 check (radius_m between 10 and 20000),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by text
);

create index if not exists attendance_locations_active_idx
  on public.attendance_locations (active);

drop trigger if exists trg_attendance_locations_updated_at on public.attendance_locations;
create trigger trg_attendance_locations_updated_at
  before update on public.attendance_locations
  for each row execute function public.set_updated_at();

alter table public.attendance_locations enable row level security;

-- 员工端扫码进入时可能尚未登录，定位点本身不是敏感数据，允许 anon 只读；
-- 任何写操作仍只允许管理员。
drop policy if exists attendance_locations_anon_read on public.attendance_locations;
create policy attendance_locations_anon_read on public.attendance_locations
  for select to anon
  using (true);

drop policy if exists attendance_locations_app_read on public.attendance_locations;
create policy attendance_locations_app_read on public.attendance_locations
  for select to authenticated
  using (public.current_app_role() in ('admin', 'staff', 'viewer'));

drop policy if exists attendance_locations_admin_write on public.attendance_locations;
create policy attendance_locations_admin_write on public.attendance_locations
  for all to authenticated
  using (public.current_app_role() = 'admin')
  with check (public.current_app_role() = 'admin');

grant select on public.attendance_locations to anon;
grant select, insert, update, delete on public.attendance_locations to authenticated;

-- ===========================================================================
-- 3. Realtime（动态监控看绑定状态、员工端看新定位点）
-- ===========================================================================
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      execute 'alter publication supabase_realtime add table public.order_device_locks';
    exception when duplicate_object then null;
    end;
    begin
      execute 'alter publication supabase_realtime add table public.attendance_locations';
    exception when duplicate_object then null;
    end;
  end if;
end $$;

commit;
