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

## 高价值配件电子档案

- 页面：`highvalue.html`（维护中心「高价值配件」入口）
- 表结构迁移：`supabase/migrations/20261203_high_value_parts.sql`
- 本地测试页：`highvalue_test.html`（仅本机 / 内网，数据存 localStorage）
- 如果正式页提示缺少表，请先在 Supabase SQL Editor 执行上述迁移，或运行 `supabase db push`。
- 数据表：`vehicle_high_value`（车型）、`vehicle_high_value_items`（胎位 / 电瓶 / 火花塞编码与修改记录）
