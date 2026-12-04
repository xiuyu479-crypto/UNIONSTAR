# UNIONSTAR TMS

UNIONSTAR 运输管理系统（TMS）前端项目。

## 仓库

https://github.com/xiuyu479-crypto/UNIONSTAR

## Supabase

- 前端配置：`assets/js/supabase-config.js`
- 初始化表结构：`supabase/migrations/20261201_initial_schema.sql`
- 登录：Supabase Auth 邮箱密码；登录页会把用户名映射为 `<username>@unionstar.local`
- 浏览器端使用 publishable key，所有业务表均启用 RLS

如果所在网络无法直连 `*.supabase.co`，可在加载页面前设置
`window.SUPABASE_URL_OVERRIDE` 为可访问的 Supabase 代理地址。

## 司机端链接设备锁定

- 页面：`report.html?id=<订单号>`（派车单保存后生成链接 / 二维码）
- 迁移：
  - `supabase/migrations/20261204_driver_lock_attendance_geofence.sql`（设备锁表 + 绑定函数）
  - `supabase/migrations/20261206_driver_link_anon_access.sql`（**必跑**：司机端免登录的匿名授权）
  - `supabase/migrations/20261207_driver_upsert_grant_fix.sql`（已跑过旧版 20261206 的库需补跑：
    PostgREST 的 upsert 会写 `id = EXCLUDED.id`，orders 的 UPDATE 授权必须包含 `id` 列）
- 规则：
  - 司机**第一次**打开链接时，浏览器生成并保存一个设备码（`localStorage` 中的 `tms_device_code_v1`），
    服务端 `bind_order_device()` 先把订单与该设备码**占位**（此时 `confirmed = false`）。
  - 页面读到订单后调用 `confirm_order_device()` 把占位**确认**下来；此后只有同一设备码能打开，
    其它手机看到「链接已绑定其他设备」。
  - **未确认的占位可以被新设备接管**：权限/网络/中途关页导致的失败不会再把订单永久锁死在测试机上。
    管理员在「动态监控 → 设备绑定」看到的「待确认」就是这种占位。
  - 一个设备一个码；同一台手机的不同订单各自绑定。
  - 设备码不会回传，客户端无法读取别人绑定的设备码，也无法直接改表覆盖绑定。
- 免登录怎么访问数据库：`assets/js/supabase-client.js` 会在每个请求上带 `x-device-code` 头，
  Supabase 侧用 `driver_can_read()` / `driver_can_write()` 判定"这一单是否属于本机设备"，
  只对**这一单**开放读写（`orders` 仅 status / status_step / has_active_issue / archived_at 等列，
  子表按 order_id 判定）。费用申请走 `driver_submit_expense()`，归档改派车单状态走
  `driver_close_dispatch()`，`oa_driver_expenses` / `dispatch_orders` 都不开放表级权限。
- 排障：在浏览器控制台执行
  `await window.__TMS_SUPABASE__.rpc('driver_self_check', { p_order_id: '订单号' })`
  应返回 `{device_code_seen: true, can_read: true, can_write: true}`。
  若 `device_code_seen` 为 false，说明请求头没带上，检查是否有代理/网关吞掉了自定义头。
- 换机 / 丢手机：管理员在「动态监控 → 订单详情 → 设备绑定」点「重置绑定」，下一次打开链接的设备会重新绑定。
- 注意：
  - 请勿在电脑或办公手机上“预览”司机链接，首次成功打开即会绑定该设备。
  - 清除浏览器数据 / 换浏览器会生成新设备码，需要管理员重置。
  - 不执行上述迁移时，司机端会明确提示「设备绑定服务未就绪」，不会静默放行。
  - 免登录页面拿不到 Realtime 事件（Realtime 判定看不到请求头），司机端对调度侧改动靠 30 秒轮询兜底，
    自己滑动产生的状态变更通过本地通知即时刷新。

## 考勤自定义定位点

- 页面：`attendance.html` → 管理员「管理」→「考勤定位点 / 打卡范围」
- 迁移：同 `20261204_driver_lock_attendance_geofence.sql`
- 规则：
  - 已移除代码里写死的打卡坐标，改由管理员配置**多个**定位点；每个点可单独设置允许半径（10 ~ 20000 米）。
  - 员工打卡时按「任一启用定位点半径内」判定；打卡瞬间会重新取一次定位并重新读取定位点，避免进入范围后又离开仍能打卡。
  - 支持「读取当前坐标」直接取本机经纬度，也支持 OpenStreetMap + Leaflet 地图点选（CDN 不可用时自动降级为手工填经纬度）。
  - 未配置任何启用定位点时，员工端会提示并禁止打卡。
- 数据表：`attendance_locations`（`id / name / lat / lng / radius_m / active`），管理端可停用 / 删除。
- 员工端扫码入口仍是 `attendance.html?access=secure`。

## 高价值配件电子档案

- 页面：`highvalue.html`（维护中心「高价值配件」入口）
- 表结构迁移：`supabase/migrations/20261203_high_value_parts.sql`
- 本地测试页：`highvalue_test.html`（仅本机 / 内网，数据存 localStorage）
- 如果正式页提示缺少表，请先在 Supabase SQL Editor 执行上述迁移，或运行 `supabase db push`。
- 数据表：`vehicle_high_value`（车型）、`vehicle_high_value_items`（胎位 / 电瓶 / 火花塞编码与修改记录）
