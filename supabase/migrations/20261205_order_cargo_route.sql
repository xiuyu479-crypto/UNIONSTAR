-- ============================================================================
-- UNIONSTAR TMS：货物种类 + 装卸货点坐标 + 路线里程
-- 2026-12-05
--
-- 背景：
--   1) 新建订单（neworders.html）新增「货物种类」，并在装货地 / 卸货地旁提供
--      地图选点；选点后读取该坐标最近的地名，自动计算路径与距离。
--   2) 单证人员点「待发车 → 填写派车单」时，派车单自动带出装卸货地点与
--      重车距离（路线里程）。
--   3) 货物种类需要随订单一起流转到「已完成订单」里留存。
--
-- 新增列（全部可空，旧数据不受影响）：
--   dispatch_orders
--     cargo_type          货物种类
--     load_lat / load_lng 装货点坐标
--     off_lat  / off_lng  卸货点坐标
--     route_distance_km   地图路径里程（km）→ 派车单「重车里程」
--     route_duration_min  预计行驶时长（分钟）
--     route_source        里程来源（osrm / valhalla / estimate）
--   orders
--     cargo_type          货物种类（随订单归档留存）
--     pickup_lat / pickup_lng     装货点坐标
--     dropoff_lat / dropoff_lng   卸货点坐标
--
-- 应用方式（任选其一）：
--   - Supabase Dashboard → SQL Editor：整段粘贴执行
--   - supabase db push
-- 迁移可重复执行（add column if not exists）。
--
-- 说明：前端对这几个新列做了「缺列降级」——未执行本迁移时，页面照常可用，
--       只是新字段不会落库（页面会提示需要执行本迁移）。
-- ============================================================================

begin;

alter table public.dispatch_orders
  add column if not exists cargo_type text,
  add column if not exists load_lat double precision,
  add column if not exists load_lng double precision,
  add column if not exists off_lat double precision,
  add column if not exists off_lng double precision,
  add column if not exists route_distance_km numeric(12, 2),
  add column if not exists route_duration_min numeric(12, 1),
  add column if not exists route_source text;

alter table public.orders
  add column if not exists cargo_type text,
  add column if not exists pickup_lat double precision,
  add column if not exists pickup_lng double precision,
  add column if not exists dropoff_lat double precision,
  add column if not exists dropoff_lng double precision;

create index if not exists orders_cargo_type_idx on public.orders (cargo_type);

commit;
