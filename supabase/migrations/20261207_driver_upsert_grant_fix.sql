-- ---------------------------------------------------------------------------
-- 修复：司机端滑动状态报 401 / permission denied for table orders
-- ---------------------------------------------------------------------------
-- 现象
--   手机端能绑定、能进订单，但一滑状态就弹 "Error updating status."，
--   控制台是 POST /rest/v1/orders?on_conflict=id → 401。
--
-- 原因
--   司机端推进状态走的是 supabase 的 upsert，PostgREST 会把它编译成
--     INSERT INTO public.orders (id, status, status_step) VALUES (...)
--     ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id,
--                                    status = EXCLUDED.status,
--                                    status_step = EXCLUDED.status_step;
--   20261206 只授了 status / status_step / has_active_issue / archived_at 的
--   UPDATE，SET 里的 id 没授权，于是整条语句被拒绝（42501 → HTTP 401）。
--   注意它不会退化成"只更新部分列"，而是一条都写不进去。
--
-- 修复
--   把 id 一起授上。这不会让人改单号：orders 的 UPDATE 策略带 WITH CHECK
--   driver_can_write(id)，改成一个没有本机设备绑定的新 id 会被 RLS 拒绝
--   （tools-driver-rls-test.js 里有这条断言）。
--
--   20261206 文件本身已同步修正；这个文件只用于已经跑过旧版 20261206 的库。
-- ---------------------------------------------------------------------------

begin;

grant update (id, status, status_step, has_active_issue, archived_at) on public.orders to anon;

commit;
