-- ---------------------------------------------------------------------------
-- Supabase Realtime（跨设备实时刷新，可选）
-- ---------------------------------------------------------------------------
-- 页面已经内置「写入后本地重新读取 + 同浏览器标签页 BroadcastChannel 同步」，
-- 单机多标签场景无需本脚本。
--
-- 当多台设备（例如办公室电脑与司机手机）需要互相实时看到数据变化时，
-- 在 Supabase SQL Editor 执行本脚本，把业务表加入 realtime publication。
-- 执行后前端 onValue 的 postgres_changes 订阅才会真正收到事件。
-- ---------------------------------------------------------------------------

do $$
declare
  t text;
  targets text[] := array[
    'clients', 'client_contacts', 'drivers', 'vehicles', 'vehicle_documents',
    'dispatch_orders', 'orders', 'order_status_events', 'order_issues',
    'order_locations', 'order_expenses', 'payments', 'order_drafts',
    'driver_advances', 'fleet_finance_logs',
    'parts_catalog', 'parts_moves', 'maintenance_logs', 'maintenance_parts_used',
    'oa_driver_expenses', 'oa_public_expenses', 'oa_vehicle_requests',
    'oa_leave_requests', 'oa_outing_requests',
    'attendance_users', 'attendance_schedules', 'attendance_settings', 'attendance_logs',
    'timeliness_sla', 'fuel_settings', 'fx_rates', 'fx_currencies', 'audit_logs'
  ];
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;

  foreach t in array targets loop
    if exists (select 1 from pg_tables where schemaname = 'public' and tablename = t) then
      begin
        execute format('alter publication supabase_realtime add table public.%I', t);
      exception
        when duplicate_object then null;
        when others then null;
      end;
    end if;
  end loop;
end $$;

-- DELETE 事件需要完整旧记录时使用 full；此处仅对关键业务表开启，控制开销
alter table public.orders replica identity full;
alter table public.dispatch_orders replica identity full;
alter table public.clients replica identity full;
alter table public.vehicles replica identity full;
alter table public.drivers replica identity full;

select count(*) as realtime_tables
from pg_publication_tables
where pubname = 'supabase_realtime' and schemaname = 'public';
