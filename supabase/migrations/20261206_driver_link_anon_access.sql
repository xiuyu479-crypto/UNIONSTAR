-- ---------------------------------------------------------------------------
-- UNIONSTAR TMS: 司机端（免登录）链接的设备码授权
-- ---------------------------------------------------------------------------
-- 背景
--   司机端 report.html?id=... 是扫码直开、不登录的页面。但 20261201 的迁移
--   执行了 `revoke all on all tables in schema public from anon`，所有订单表只
--   授权给 authenticated。结果是：设备码能绑定（bind_order_device 是 security
--   definer），但紧接着读取订单就被拒绝（permission denied for table orders），
--   任何设备第一次打开都必然失败。
--
-- 本迁移做的事
--   1) 用请求头 x-device-code 作为司机端令牌：浏览器端 supabase-client.js 会
--      自动带上本机设备码（localStorage: tms_device_code_v1）。
--   2) 给 anon 开放"仅限已被本机设备码锁定的那一单"的读写策略：
--      - 读：orders / order_status_events / order_issues / order_expenses /
--            payments / order_locations
--      - 写：orders（仅 status/status_step/has_active_issue/archived_at）
--            order_status_events、order_issues（增删）
--            order_locations（增改删）
--            oa_driver_expenses / dispatch_orders 不开放任何表级权限
--      费用申请与派车单归档改状态走 security definer 函数。
--   3) 修掉"绑定早于校验"的副作用：设备锁增加 confirmed 标记。
--      - bind_order_device() 只做"待确认"占位，未确认的锁可以被新设备接管，
--        所以读取失败不会再把这个订单永久烧在某台测试机上。
--      - 司机端读取成功后才调用 confirm_order_device() 确认；确认之后其它设备
--        才会看到「链接已绑定其他设备」。
--      - 写操作要求 confirmed = true，避免"还没打开成功就写库"。
--
-- 应用方式：
--   - Supabase Dashboard → SQL Editor 整段粘贴执行；或 supabase db push
--   - 迁移可重复执行（create or replace / drop policy if exists）
--
-- 验证（在浏览器控制台或 curl）：
--   curl -s "https://<project>.supabase.co/rest/v1/orders?select=id&limit=1" \
--        -H "apikey: <publishable key>" -H "Authorization: Bearer <publishable key>" \
--        -H "x-device-code: <本机设备码>"
--   没有 x-device-code 时仍应返回 401（permission denied），带上已绑定该单的
--   设备码时才会返回该订单。
-- ---------------------------------------------------------------------------

begin;

-- ===========================================================================
-- 0. 设备锁：增加"已确认"标记
-- ===========================================================================
alter table public.order_device_locks
  add column if not exists confirmed boolean not null default false;
alter table public.order_device_locks
  add column if not exists confirmed_at timestamptz;

comment on column public.order_device_locks.confirmed is
  '司机端成功读取订单后确认绑定；未确认的锁可被新设备接管，避免读取失败也把订单锁死。';

-- ===========================================================================
-- 1. 请求头里的设备码
-- ===========================================================================
create or replace function public.driver_device_code()
returns text
language plpgsql
stable
as $$
declare
  v_raw text := current_setting('request.headers', true);
  v_json jsonb;
  v_key text;
  v_val text;
begin
  if v_raw is null or btrim(v_raw) = '' then
    return null;
  end if;
  begin
    v_json := v_raw::jsonb;
  exception when others then
    return null;
  end;
  -- 头名大小写不敏感：网关/代理可能把它规范成 X-Device-Code
  for v_key, v_val in select key, value from jsonb_each_text(v_json) loop
    if lower(v_key) = 'x-device-code' then
      return nullif(btrim(v_val), '');
    end if;
  end loop;
  return null;
end;
$$;

comment on function public.driver_device_code() is
  '读取 PostgREST 请求头 x-device-code（司机端设备码令牌）。';

-- ===========================================================================
-- 2. 行级守卫：这一行是否属于本机设备
-- ===========================================================================
create or replace function public.driver_can_read(p_order_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.order_device_locks l
     where l.order_id = p_order_id
       and l.device_code = public.driver_device_code()
  );
$$;

create or replace function public.driver_can_write(p_order_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.order_device_locks l
     where l.order_id = p_order_id
       and l.device_code = public.driver_device_code()
       and l.confirmed
  );
$$;

comment on function public.driver_can_read(text) is '匿名司机端：本机设备码是否已占用该订单（读取阶段）。';
comment on function public.driver_can_write(text) is '匿名司机端：本机设备码是否已确认绑定该订单（写入阶段）。';

revoke all on function public.driver_device_code() from public;
revoke all on function public.driver_can_read(text) from public;
revoke all on function public.driver_can_write(text) from public;
grant execute on function public.driver_device_code() to anon, authenticated;
grant execute on function public.driver_can_read(text) to anon, authenticated;
grant execute on function public.driver_can_write(text) to anon, authenticated;

-- ===========================================================================
-- 3. bind_order_device：未确认的锁允许新设备接管
-- ===========================================================================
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
      return jsonb_build_object('status', 'ok', 'bound_at', v_row.bound_at, 'confirmed', v_row.confirmed);
    end if;

    -- 已确认的绑定不可覆盖：先到先得
    if v_row.confirmed then
      return jsonb_build_object('status', 'locked', 'bound_at', v_row.bound_at);
    end if;

    -- 未确认 = 上一次打开没读成功（权限 / 网络 / 中途关页），允许换机接管
    update public.order_device_locks
       set device_code = v_code,
           device_label = v_label,
           bound_at = now(),
           last_seen_at = now(),
           confirmed = false,
           confirmed_at = null
     where order_id = v_order;
    return jsonb_build_object('status', 'bound', 'bound_at', now(), 'confirmed', false);
  end if;

  begin
    insert into public.order_device_locks (order_id, device_code, device_label, bound_at, last_seen_at, confirmed)
    values (v_order, v_code, v_label, now(), now(), false);
    return jsonb_build_object('status', 'bound', 'bound_at', now(), 'confirmed', false);
  exception when unique_violation then
    -- 两台设备同时首次打开：后到者按当前记录判断
    select * into v_row from public.order_device_locks where order_id = v_order;
    if v_row.device_code = v_code then
      return jsonb_build_object('status', 'ok', 'bound_at', v_row.bound_at, 'confirmed', v_row.confirmed);
    end if;
    if v_row.confirmed then
      return jsonb_build_object('status', 'locked', 'bound_at', v_row.bound_at);
    end if;
    update public.order_device_locks
       set device_code = v_code, device_label = v_label, bound_at = now(),
           last_seen_at = now(), confirmed = false, confirmed_at = null
     where order_id = v_order;
    return jsonb_build_object('status', 'bound', 'bound_at', now(), 'confirmed', false);
  end;
end;
$$;

-- ===========================================================================
-- 4. confirm_order_device：读取成功后确认绑定（此后不可再被接管）
-- ===========================================================================
create or replace function public.confirm_order_device(
  p_order_id text,
  p_device_code text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order text := nullif(btrim(coalesce(p_order_id, '')), '');
  v_code text := nullif(btrim(coalesce(p_device_code, '')), '');
  v_row public.order_device_locks%rowtype;
begin
  if v_order is null or v_code is null then
    return jsonb_build_object('status', 'error', 'message', 'invalid order or device code');
  end if;

  update public.order_device_locks
     set confirmed = true,
         confirmed_at = coalesce(confirmed_at, now()),
         last_seen_at = now()
   where order_id = v_order
     and device_code = v_code
   returning * into v_row;

  if found then
    return jsonb_build_object('status', 'ok', 'bound_at', v_row.bound_at, 'confirmed', true);
  end if;

  select * into v_row from public.order_device_locks where order_id = v_order;
  if found then
    return jsonb_build_object('status', 'locked', 'bound_at', v_row.bound_at);
  end if;
  return jsonb_build_object('status', 'error', 'message', 'lock missing');
end;
$$;

revoke all on function public.confirm_order_device(text, text) from public;
grant execute on function public.confirm_order_device(text, text) to anon, authenticated;

-- ===========================================================================
-- 5. 归档用：把本单对应的派车单标记为 completed
-- ---------------------------------------------------------------------------
-- 为什么走函数而不是给 anon 开 dispatch_orders 的权限：
--   RLS 的 UPDATE 策略里引用了列的表达式，Postgres 还要求调用方对这些列有
--   SELECT 权限；而给 anon 开 dispatch_orders 的 SELECT 等于把整张派车单表
--   （含运费）暴露出去。放在 security definer 里只改一行 status 最省事也最安全。
-- ===========================================================================
create or replace function public.driver_close_dispatch(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order text := nullif(btrim(coalesce(p_order_id, '')), '');
  v_id text;
begin
  if v_order is null then
    return jsonb_build_object('status', 'error', 'message', 'missing order id');
  end if;
  if not public.driver_can_write(v_order) then
    return jsonb_build_object('status', 'error', 'message', 'device not authorized');
  end if;

  select d.id into v_id
    from public.dispatch_orders d
   where d.confirmed_order_id = v_order
      or d.id = (select o.dispatch_id from public.orders o where o.id = v_order)
   limit 1;

  if v_id is null then
    return jsonb_build_object('status', 'ok', 'dispatch_id', null);
  end if;

  update public.dispatch_orders set status = 'completed' where id = v_id;
  return jsonb_build_object('status', 'ok', 'dispatch_id', v_id);
end;
$$;

revoke all on function public.driver_close_dispatch(text) from public;
grant execute on function public.driver_close_dispatch(text) to anon, authenticated;

-- ===========================================================================
-- 6. 费用申请：只能以 pending 状态落到本单，金额/状态由服务端决定
-- ===========================================================================
create or replace function public.driver_submit_expense(
  p_order_id text,
  p_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order text := nullif(btrim(coalesce(p_order_id, '')), '');
  v_code text := public.driver_device_code();
  v_amount numeric := 0;
  v_liters numeric;
  v_unit numeric;
  v_fuel boolean := false;
  v_id text := gen_random_uuid()::text;
begin
  if v_order is null or v_code is null then
    return jsonb_build_object('status', 'error', 'message', 'missing order or device code');
  end if;
  if not exists (
    select 1 from public.order_device_locks l
     where l.order_id = v_order
       and l.device_code = v_code
       and l.confirmed
  ) then
    return jsonb_build_object('status', 'error', 'message', 'device not authorized');
  end if;

  begin
    v_amount := coalesce(nullif(p_payload ->> 'amountValue', '')::numeric, 0);
    v_liters := nullif(p_payload ->> 'liters', '')::numeric;
    v_unit := nullif(p_payload ->> 'unitPrice', '')::numeric;
    v_fuel := coalesce((p_payload ->> 'isFuel')::boolean, false);
  exception when others then
    return jsonb_build_object('status', 'error', 'message', 'invalid payload');
  end;

  if v_amount < 0 then
    return jsonb_build_object('status', 'error', 'message', 'invalid amount');
  end if;

  insert into public.oa_driver_expenses (
    id, driver_name, plate, order_id, amount, amount_text, currency,
    expense_type, remark, status, liters, unit_price, is_fuel, submitted_at
  ) values (
    v_id,
    coalesce(nullif(btrim(coalesce(p_payload ->> 'driverName', '')), ''), 'Driver'),
    nullif(btrim(coalesce(p_payload ->> 'plate', '')), ''),
    v_order,
    v_amount,
    nullif(p_payload ->> 'amount', ''),
    coalesce(nullif(p_payload ->> 'currency', ''), 'ZMW'),
    nullif(p_payload ->> 'type', ''),
    nullif(p_payload ->> 'remark', ''),
    'pending',
    v_liters,
    v_unit,
    v_fuel,
    now()
  );

  return jsonb_build_object('status', 'ok', 'id', v_id);
end;
$$;

revoke all on function public.driver_submit_expense(text, jsonb) from public;
grant execute on function public.driver_submit_expense(text, jsonb) to anon, authenticated;

-- ===========================================================================
-- 6.5 自检：确认请求头是否被 PostgREST 收到（排障用，不泄露设备码）
-- ===========================================================================
create or replace function public.driver_self_check(p_order_id text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'device_code_seen', public.driver_device_code() is not null,
    'can_read', public.driver_can_read(p_order_id),
    'can_write', public.driver_can_write(p_order_id)
  );
$$;

revoke all on function public.driver_self_check(text) from public;
grant execute on function public.driver_self_check(text) to anon, authenticated;

-- ===========================================================================
-- 7. anon 行级策略 + 最小列权限
-- ===========================================================================
-- 7.1 订单主表
drop policy if exists orders_driver_read on public.orders;
create policy orders_driver_read on public.orders
  for select to anon
  using (public.driver_can_read(id));

drop policy if exists orders_driver_insert on public.orders;
create policy orders_driver_insert on public.orders
  for insert to anon
  with check (public.driver_can_write(id));

drop policy if exists orders_driver_update on public.orders;
create policy orders_driver_update on public.orders
  for update to anon
  using (public.driver_can_write(id))
  with check (public.driver_can_write(id));

grant select on public.orders to anon;
grant insert (id, status, status_step, has_active_issue, archived_at) on public.orders to anon;
-- 注意：必须包含 id。PostgREST 的 upsert 会把冲突键写进 DO UPDATE SET
-- （id = EXCLUDED.id），缺这一列整条 upsert 会 401（42501 permission denied）。
-- 补授 id 不会让人改单号：UPDATE 策略的 WITH CHECK 要求新 id 也有本机设备绑定。
grant update (id, status, status_step, has_active_issue, archived_at) on public.orders to anon;

-- 7.2 订单子表：一律按 order_id 归属判定
do $$
declare
  t text;
begin
  foreach t in array array[
    'order_status_events', 'order_issues', 'order_expenses', 'payments', 'order_locations'
  ] loop
    execute format('drop policy if exists %I on public.%I', t || '_driver_read', t);
    execute format(
      'create policy %I on public.%I for select to anon using (public.driver_can_read(order_id))',
      t || '_driver_read', t
    );
  end loop;
end $$;

grant select on public.order_status_events to anon;
grant select on public.order_issues to anon;
grant select on public.order_expenses to anon;
grant select on public.payments to anon;
grant select on public.order_locations to anon;

-- 时效节点：滑状态时按"先删后插"整体替换
drop policy if exists order_status_events_driver_insert on public.order_status_events;
create policy order_status_events_driver_insert on public.order_status_events
  for insert to anon
  with check (public.driver_can_write(order_id));

drop policy if exists order_status_events_driver_delete on public.order_status_events;
create policy order_status_events_driver_delete on public.order_status_events
  for delete to anon
  using (public.driver_can_write(order_id));

grant insert, delete on public.order_status_events to anon;

-- 异常上报：按"先删后插"整体替换
drop policy if exists order_issues_driver_insert on public.order_issues;
create policy order_issues_driver_insert on public.order_issues
  for insert to anon
  with check (public.driver_can_write(order_id));

drop policy if exists order_issues_driver_delete on public.order_issues;
create policy order_issues_driver_delete on public.order_issues
  for delete to anon
  using (public.driver_can_write(order_id));

grant insert, delete on public.order_issues to anon;

-- 位置：upsert（增/改）+ 归档时清理
drop policy if exists order_locations_driver_insert on public.order_locations;
create policy order_locations_driver_insert on public.order_locations
  for insert to anon
  with check (public.driver_can_write(order_id));

drop policy if exists order_locations_driver_update on public.order_locations;
create policy order_locations_driver_update on public.order_locations
  for update to anon
  using (public.driver_can_write(order_id))
  with check (public.driver_can_write(order_id));

drop policy if exists order_locations_driver_delete on public.order_locations;
create policy order_locations_driver_delete on public.order_locations
  for delete to anon
  using (public.driver_can_write(order_id));

grant insert, update, delete on public.order_locations to anon;

-- 7.3 派车单：不开放任何表级权限（归档改状态走 driver_close_dispatch()）

commit;
