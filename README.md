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
