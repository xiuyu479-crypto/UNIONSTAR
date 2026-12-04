/* 司机端免登录授权的 SQL 级回归测试。
 *
 * 为什么需要它：前端测试（tools-lock-geofence-test.js 等）会把
 * assets/js/supabase-compat.js 整个替换成本地假后端，RLS、GRANT、
 * 策略这些真正决定"能不能读"的东西一次都没被覆盖 —— 20261206 之前的
 * 「任何设备打开都 permission denied」正是这样漏到线上的。
 *
 * 这里用 @electric-sql/pglite（编译成 WASM 的 Postgres）真实执行：
 *   20261201_initial_schema → 20261204 → 20261205 → 20261206
 * 然后以 anon 角色 + x-device-code 跑一遍司机的读写路径。
 *
 * 跑：npm run test:sql
 */
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const ROOT = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, 'supabase/migrations', f), 'utf8');

const results = [];
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(v => { results.push({ ok: true, name, v }); console.log('  PASS', name, v === undefined ? '' : '· ' + JSON.stringify(v)); })
    .catch(e => { results.push({ ok: false, name, v: e.message }); console.log('  FAIL', name, '·', e.message.split('\n')[0]); });
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function expectErr(sql, re, msg) {
  try { await db.exec(sql); } catch (e) {
    if (re && !re.test(e.message)) throw new Error(msg + ' · 错误信息不符: ' + e.message);
    return;
  }
  throw new Error(msg + ' · 期望报错但成功了');
}

let db;

(async () => {
  db = new PGlite();
  // ---- Supabase 环境的最小替身 ----
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create schema if not exists auth;
    create table auth.users (
      id uuid primary key,
      email text,
      raw_user_meta_data jsonb default '{}'::jsonb
    );
    create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  `);

  console.log('\n[1] 应用既有迁移');
  const initial = read('20261201_initial_schema.sql').replace(/create extension if not exists pgcrypto;/i, '');
  await db.exec(initial);
  await db.exec(read('20261204_driver_lock_attendance_geofence.sql'));
  await db.exec(read('20261205_order_cargo_route.sql'));
  console.log('  PASS 初始 schema + 20261204 + 20261205');

  console.log('\n[2] 应用本次迁移 20261206');
  await db.exec(read('20261206_driver_link_anon_access.sql'));
  await db.exec(read('20261207_driver_upsert_grant_fix.sql'));
  console.log('  PASS 迁移执行成功');

  // ---- 准备数据（以 owner 身份，等价于管理端写入）----
  await db.exec(`
    insert into public.orders (id, client_name, status, status_step, dispatch_id, driver_name)
    values ('ORD-DRV', 'Test Client', 'dispatched', 1, null, 'Driver A'),
           ('ORD-OTHER', 'Other Client', 'dispatched', 1, null, 'Driver B');

    insert into public.dispatch_orders (id, client_name, status, confirmed_order_id)
    values ('DSP1', 'Test Client', 'dispatched', 'ORD-DRV');

    insert into public.dispatch_orders (id, client_name, status)
    values ('DSP2', 'Other Client', 'dispatched');

    update public.orders set dispatch_id = 'DSP1' where id = 'ORD-DRV';
  `);

  const CODE_A = 'DV-' + 'A'.repeat(32);
  const CODE_B = 'DV-' + 'B'.repeat(32);

  // 切换成匿名 + 带上请求头
  const asAnon = async (code) => {
    await db.exec(`reset role; set role anon;`);
    const headers = code ? JSON.stringify({ 'x-device-code': code, host: 'localhost' }) : '{}';
    await db.query(`select set_config('request.headers', $1, false)`, [headers]);
  };
  const asOwner = async () => { await db.exec('reset role;'); };

  console.log('\n[3] 无请求头：仍然读不到订单（权限没有放开）');
  await asAnon(null);
  await check('无设备码时读不到任何订单（0 行，权限仍是被策略挡住的）', async () => {
    const r = await db.query('select id from public.orders');
    assert(r.rows.length === 0, '不该看到任何订单，实际 ' + r.rows.length);
    const ins = await db.query(`select public.driver_self_check('ORD-DRV') as j`);
    assert(ins.rows[0].j.device_code_seen === false, '自检应报告没有收到设备码');
    return '0 rows';
  });

  console.log('\n[4] 首次打开：占位绑定 → 读取 → 确认');
  await asAnon(CODE_A);
  await check('bind_order_device 返回 bound', async () => {
    const r = await db.query(`select public.bind_order_device('ORD-DRV', $1, 'Windows · Chrome') as j`, [CODE_A]);
    const j = r.rows[0].j;
    assert(j.status === 'bound', 'status=' + j.status);
    assert(j.confirmed === false, 'confirmed 应为 false');
    return j.status;
  });
  await check('未确认时写不进去（0 行受影响）', async () => {
    const r = await db.query(`update public.orders set status = 'hacked' where id = 'ORD-DRV' returning id`);
    assert(r.rows.length === 0, '未确认时不该写到任何行，实际 ' + r.rows.length);
    return '0 rows';
  });
  await check('读取订单成功（1 行）', async () => {
    const r = await db.query('select id, driver_name from public.orders order by id');
    assert(r.rows.length === 1 && r.rows[0].id === 'ORD-DRV', '只应看到自己那一单，实际 ' + r.rows.map(x => x.id).join(','));
    return r.rows[0].driver_name;
  });
  await check('子表读取放行（时效/异常/费用/收款/位置）', async () => {
    for (const t of ['order_status_events', 'order_issues', 'order_expenses', 'payments', 'order_locations']) {
      await db.query(`select * from public.${t}`);
    }
    return 'ok';
  });
  await check('confirm_order_device 把占位确认', async () => {
    const r = await db.query(`select public.confirm_order_device('ORD-DRV', $1) as j`, [CODE_A]);
    assert(r.rows[0].j.status === 'ok', JSON.stringify(r.rows[0].j));
    return r.rows[0].j.status;
  });
  await check('确认后可以推进状态 + 写时效节点', async () => {
    await db.exec(`update public.orders set status = 'Loading in Progress', status_step = 2 where id = 'ORD-DRV'`);
    await db.exec(`delete from public.order_status_events where order_id = 'ORD-DRV'`);
    await db.exec(`insert into public.order_status_events (order_id, node_key, started_at) values ('ORD-DRV','confirmed', now())`);
    return 'ok';
  });
  await check('PostgREST upsert 路径（INSERT .. ON CONFLICT）', async () => {
    // 司机端每次写入都是 supabase.from('orders').upsert({id,...},{onConflict:'id'})
    // 注意：PostgREST 会把冲突键一起写进 SET（id = EXCLUDED.id），
    // 少了 update(id) 授权整条 upsert 会 401 —— 这正是 20261207 修的问题。
    await db.exec(`insert into public.orders (id, status, status_step) values ('ORD-DRV', 'Loading', 3)
                   on conflict (id) do update set id = excluded.id, status = excluded.status, status_step = excluded.status_step`);
    // 归档时只带 archived_at
    await db.exec(`insert into public.orders (id, archived_at) values ('ORD-DRV', now())
                   on conflict (id) do update set id = excluded.id, archived_at = excluded.archived_at`);
    const r = await db.query(`select status, status_step, archived_at is not null as archived from public.orders where id = 'ORD-DRV'`);
    assert(r.rows[0].status === 'Loading' && r.rows[0].status_step === 3 && r.rows[0].archived === true, JSON.stringify(r.rows[0]));
    return 'upsert ok';
  });
  await check('补授 id 之后仍然不能改单号（WITH CHECK 拦住）', async () => {
    await expectErr(`update public.orders set id = 'ORD-STOLEN' where id = 'ORD-DRV'`,
      /row-level security/i, '不该能改单号');
    return 'blocked';
  });
  await check('没有锁的订单 upsert 会被 RLS 拒绝（不能凭空建单）', async () => {
    await expectErr(`insert into public.orders (id, status) values ('ORD-NEW','hacked')`,
      /row-level security/i, '不该能新建订单');
    await expectErr(`insert into public.orders (id, status) values ('ORD-OTHER','hacked')
                     on conflict (id) do update set status = excluded.status`,
      /row-level security/i, '不该能改没锁定的订单');
    return 'blocked';
  });
  await check('位置 upsert / 删除', async () => {
    await db.exec(`insert into public.order_locations (order_id, lat, lng, reported_at) values ('ORD-DRV', -15.28, 28.27, now())
                   on conflict (order_id) do update set lat = excluded.lat, reported_at = excluded.reported_at`);
    await db.exec(`delete from public.order_locations where order_id = 'ORD-DRV'`);
    return 'ok';
  });
  await check('异常上报（先删后插）', async () => {
    await db.exec(`delete from public.order_issues where order_id = 'ORD-DRV'`);
    await db.exec(`insert into public.order_issues (order_id, issue_type, message) values ('ORD-DRV','other','test')`);
    return 'ok';
  });
  await check('改不了别的订单', async () => {
    const r = await db.query(`update public.orders set status = 'x' where id = 'ORD-OTHER' returning id`);
    assert(r.rows.length === 0, '不该更新到别的单');
    return '0 rows';
  });
  await check('费用申请走 RPC（pending + 挂在本单）', async () => {
    const r = await db.query(`select public.driver_submit_expense('ORD-DRV', $1::jsonb) as j`,
      [JSON.stringify({ driverName: 'Driver A', plate: 'ABC-123', amountValue: 500, amount: '500 ZMW', currency: 'ZMW', type: 'fuel', liters: 60, unitPrice: 8.3, isFuel: true, status: 'approved' })]);
    assert(r.rows[0].j.status === 'ok', JSON.stringify(r.rows[0].j));
    await asOwner();
    const row = await db.query(`select status, amount, order_id, is_fuel from public.oa_driver_expenses where id = $1`, [r.rows[0].j.id]);
    await asAnon(CODE_A);
    assert(row.rows[0].status === 'pending', '状态必须被服务端压成 pending，实际 ' + row.rows[0].status);
    assert(Number(row.rows[0].amount) === 500 && row.rows[0].is_fuel === true, '金额/燃油标记不对');
    assert(row.rows[0].order_id === 'ORD-DRV', 'order_id 不对');
    return 'pending / 500';
  });
  await check('直接写 oa_driver_expenses 被拒', async () => {
    await expectErr(`insert into public.oa_driver_expenses (driver_name) values ('x')`, /permission denied/i, '不应开放直接写');
  });
  await check('归档：把本单派车单改成 completed', async () => {
    const r = await db.query(`select public.driver_close_dispatch('ORD-DRV') as j`);
    assert(r.rows[0].j.status === 'ok' && r.rows[0].j.dispatch_id === 'DSP1', JSON.stringify(r.rows[0].j));
    await asOwner();
    const row = await db.query(`select status from public.dispatch_orders where id = 'DSP1'`);
    assert(row.rows[0].status === 'completed', '派车单状态没改');
    const other = await db.query(`select status from public.dispatch_orders where id = 'DSP2'`);
    assert(other.rows[0].status === 'dispatched', '不该动别的派车单');
    await asAnon(CODE_A);
    return 'DSP1 completed';
  });
  await check('anon 不能直接读写派车单', async () => {
    await expectErr(`select * from public.dispatch_orders`, /permission denied/i, '不应开放派车单读取');
    await expectErr(`update public.dispatch_orders set status = 'cancelled' where id = 'DSP2'`, /permission denied/i, '不应开放派车单写入');
    return 'blocked';
  });

  console.log('\n[5] 换设备：已确认的锁不能被抢');
  await asAnon(CODE_B);
  await check('另一台设备拿到 locked', async () => {
    const r = await db.query(`select public.bind_order_device('ORD-DRV', $1, 'Android') as j`, [CODE_B]);
    assert(r.rows[0].j.status === 'locked', JSON.stringify(r.rows[0].j));
    return 'locked';
  });
  await check('另一台设备读不到订单（0 行，不报权限错）', async () => {
    const r = await db.query('select id from public.orders');
    assert(r.rows.length === 0, '不应看到别人的单，实际 ' + r.rows.length);
    return '0 rows';
  });
  await check('另一台设备确认失败', async () => {
    const r = await db.query(`select public.confirm_order_device('ORD-DRV', $1) as j`, [CODE_B]);
    assert(r.rows[0].j.status === 'locked', JSON.stringify(r.rows[0].j));
    return 'locked';
  });

  console.log('\n[6] 回归：读取失败的占位可以被新设备接管');
  await asOwner();
  await db.exec(`delete from public.order_device_locks where order_id = 'ORD-DRV'`);
  // 设备 C 只占位、不确认（模拟读取失败）
  await asAnon('DV-' + 'C'.repeat(32));
  await db.query(`select public.bind_order_device('ORD-DRV', $1, 'old phone')`, ['DV-' + 'C'.repeat(32)]);
  // 设备 D 打开：应能接管
  await asAnon('DV-' + 'D'.repeat(32));
  await check('未确认的占位被新设备接管', async () => {
    const r = await db.query(`select public.bind_order_device('ORD-DRV', $1, 'new phone') as j`, ['DV-' + 'D'.repeat(32)]);
    assert(r.rows[0].j.status === 'bound', JSON.stringify(r.rows[0].j));
    await asOwner();
    const row = await db.query(`select device_code from public.order_device_locks where order_id = 'ORD-DRV'`);
    assert(row.rows[0].device_code === 'DV-' + 'D'.repeat(32), '设备码没被接管');
    await asAnon('DV-' + 'D'.repeat(32));
    return 'bound';
  });

  console.log('\n[7] 自检函数');
  await asAnon('DV-' + 'D'.repeat(32));
  await check('driver_self_check 反映真实权限', async () => {
    const r = await db.query(`select public.driver_self_check('ORD-DRV') as j`);
    const j = r.rows[0].j;
    assert(j.device_code_seen === true, 'device_code_seen 应为 true');
    assert(j.can_read === true && j.can_write === false, '占位未确认时 can_write 应为 false');
    return j;
  });

  const failed = results.filter(r => !r.ok);
  console.log('\n================ 结果 ================');
  console.log('通过 ' + (results.length - failed.length) + ' / 失败 ' + failed.length);
  if (failed.length) { failed.forEach(f => console.log(' - ' + f.name + ': ' + f.v)); process.exit(1); }
})().catch(e => { console.error('执行异常:', e); process.exit(1); });
