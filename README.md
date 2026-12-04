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
- 迁移：`supabase/migrations/20261204_driver_lock_attendance_geofence.sql`
- 规则：
  - 司机**第一次**打开链接时，浏览器生成并保存一个设备码（`localStorage` 中的 `tms_device_code_v1`），
    服务端 `bind_order_device()` 把该订单与设备码原子绑定（先到先得）。
  - 之后只有同一设备码能打开；其它手机打开会看到「链接已绑定其他设备」，不加载订单、不上报定位。
  - 一个设备一个码；同一台手机的不同订单各自绑定。
  - 设备码不会回传，客户端无法读取别人绑定的设备码，也无法直接改表覆盖绑定。
- 换机 / 丢手机：管理员在「动态监控 → 订单详情 → 设备绑定」点「重置绑定」，下一次打开链接的设备会重新绑定。
- 注意：
  - 请勿在电脑或办公手机上“预览”司机链接，首次打开即会绑定该设备。
  - 清除浏览器数据 / 换浏览器会生成新设备码，需要管理员重置。
  - 不执行上述迁移时，司机端会明确提示「设备绑定服务未就绪」，不会静默放行。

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
