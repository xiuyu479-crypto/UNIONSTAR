/* tms-core.js 纯逻辑单测
 * 不连数据库、不启动浏览器、不写任何线上数据。
 * 覆盖：位置路径兼容读取、本地时区订单号、原子归档载荷，以及原有工具的回归。
 * 运行：node tools/tools-core-unit-test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const store = () => {
    const m = {};
    return {
        getItem: k => (k in m ? m[k] : null),
        setItem: (k, v) => { m[k] = String(v); },
        removeItem: k => { delete m[k]; }
    };
};

const sandbox = {
    console, Date, Math, JSON, Object, Array, String, Number, RegExp, Error,
    isFinite, isNaN, Promise, setTimeout, clearTimeout,
    addEventListener() {},
    sessionStorage: store(),
    localStorage: store(),
    location: { search: '', pathname: '/index.html' },
    navigator: {},
    document: {},
    isSecureContext: true
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../assets/js/tms-core.js'), 'utf8'),
    sandbox
);
const TMS = sandbox.TMS;

let pass = 0, fail = 0;
function ok(name, fn) {
    try { fn(); console.log('PASS ' + name); pass++; }
    catch (e) { console.log('FAIL ' + name + '\n     ' + e.message); fail++; }
}

/* ---------- 数据路径与位置兼容 ---------- */
ok('路径常量完整', () => {
    assert.strictEqual(TMS.paths.ORDERS, 'tms/orders');
    assert.strictEqual(TMS.paths.COMPLETED, 'tms/completed_orders');
    assert.strictEqual(TMS.paths.DISPATCH, 'tms/dispatch');
    assert.strictEqual(TMS.paths.LOCATIONS, 'tms/order_locations');
});

ok('位置写入路径指向独立节点', () => {
    assert.strictEqual(TMS.loc.path('SRZM1'), 'tms/order_locations/SRZM1');
});

ok('位置读取：历史订单回落旧 location 字段', () => {
    const o = { _id: 'A', location: { lat: -15.28, lng: 28.27, at: 1000 } };
    const loc = TMS.loc.of(o, {});
    assert.strictEqual(loc.lat, -15.28);
    assert.strictEqual(loc.at, 1000);
});

ok('位置读取：新节点优先于旧字段', () => {
    const o = { _id: 'A', location: { lat: 1, lng: 2, at: 1000 } };
    const loc = TMS.loc.of(o, { A: { lat: 9, lng: 8, at: 2000 } });
    assert.strictEqual(loc.lat, 9);
    assert.strictEqual(loc.at, 2000);
});

ok('位置读取：单条订单用 orderId 也能命中', () => {
    const loc = TMS.loc.of({ orderId: 'B' }, { B: { lat: 3, lng: 4, at: 5 } });
    assert.strictEqual(loc.lng, 4);
});

ok('位置读取：无数据 / 无效坐标返回 null', () => {
    assert.strictEqual(TMS.loc.of({ _id: 'A' }, {}), null);
    assert.strictEqual(TMS.loc.of({ _id: 'A', location: { lat: 0, lng: 0 } }, {}), null);
});

ok('位置读取：新节点无效时回落旧字段', () => {
    const o = { _id: 'A', location: { lat: 1, lng: 2, at: 1000 } };
    assert.strictEqual(TMS.loc.of(o, { A: { lat: 0, lng: 0 } }).lat, 1);
});

/* ---------- 订单号 ---------- */
ok('订单号格式 SRZM<YYYYMMDD>-<HHMMSS>-<4位>', () => {
    assert.match(TMS.orders.genId(Date.UTC(2026, 10, 30, 12, 0, 0)),
        /^SRZM\d{8}-\d{6}-[0-9A-Z]{4}$/);
});

ok('订单号使用本地时区日期，不用 UTC 日期', () => {
    const ts = Date.UTC(2026, 0, 1, 23, 30, 0);
    const id = TMS.orders.genId(ts);
    const local = TMS.util.ymd(ts).replace(/-/g, '');
    const utc = new Date(ts).toISOString().slice(0, 10).replace(/-/g, '');
    assert.ok(id.startsWith('SRZM' + local + '-'), id + ' 应使用本地日期 ' + local);
    if (utc !== local) {
        assert.ok(!id.startsWith('SRZM' + utc + '-'), id + ' 不应使用 UTC 日期');
    }
});

ok('订单号连续 500 秒不重复', () => {
    const base = Date.UTC(2026, 5, 1, 0, 0, 0);
    const set = new Set();
    for (let i = 0; i < 500; i++) set.add(TMS.orders.genId(base + i * 1000));
    assert.strictEqual(set.size, 500);
});

/* ---------- 原子归档载荷 ---------- */
ok('归档：一次写入覆盖订单/归档/位置/派车单 4 个路径', () => {
    const p = TMS.orders.archivePayload({
        orderId: 'X',
        order: { customer: 'ACME', status: 'dispatched', relDispatchId: 'D1',
                 location: { lat: 1, lng: 2 } },
        status: 'Completed',
        archivedAt: 123
    });
    assert.strictEqual(Object.keys(p).length, 4);
    assert.strictEqual(p['tms/orders/X'], null);
    assert.strictEqual(p['tms/order_locations/X'], null);
    assert.strictEqual(p['tms/dispatch/D1/status'], 'completed');
    const snap = p['tms/completed_orders/X'];
    assert.strictEqual(snap.status, 'Completed');
    assert.strictEqual(snap.archivedAt, 123);
    assert.strictEqual(snap.customer, 'ACME');
    assert.strictEqual(snap.location, undefined, '归档快照不再内嵌易失的 location');
});

ok('归档：合并状态更新且保留原 status', () => {
    const p = TMS.orders.archivePayload({
        orderId: 'X',
        order: { status: 'Loading' },
        updates: { statusStep: 9, durations: { a: 1 } },
        archivedAt: 5
    });
    const snap = p['tms/completed_orders/X'];
    assert.strictEqual(snap.statusStep, 9);
    assert.strictEqual(snap.durations.a, 1);
    assert.strictEqual(snap.status, 'Loading');
    assert.strictEqual(snap.archivedAt, 5);
    assert.strictEqual(Object.keys(p).length, 3, '无派车单时不应写 dispatch');
});

ok('归档：从派车单表反查 dispatchId', () => {
    const p = TMS.orders.archivePayload({
        orderId: 'X',
        order: {},
        dispatchMap: { D9: { confirmedOrderId: 'X' }, D8: { confirmedOrderId: 'Y' } }
    });
    assert.strictEqual(p['tms/dispatch/D9/status'], 'completed');
    assert.strictEqual(p['tms/dispatch/D8/status'], undefined);
});

ok('归档：relDispatchId 优先于反查结果', () => {
    const p = TMS.orders.archivePayload({
        orderId: 'X',
        order: { relDispatchId: 'D1' },
        dispatchMap: { D9: { confirmedOrderId: 'X' } }
    });
    assert.strictEqual(p['tms/dispatch/D1/status'], 'completed');
    assert.strictEqual(p['tms/dispatch/D9/status'], undefined);
});

ok('归档：空订单号返回空载荷', () => {
    // 载荷对象来自 vm 沙箱，按 key 数量断言以避开跨 realm 的原型比较
    assert.strictEqual(Object.keys(TMS.orders.archivePayload({})).length, 0);
});

/* ---------- 原有能力回归 ---------- */
ok('回归：汇率按事件时间取值', () => {
    const rates = TMS.fx.normalize({
        a: { rate: 20, effectiveAt: 100 },
        b: { rate: 25, effectiveAt: 200 }
    });
    assert.strictEqual(TMS.fx.rateAt(rates, 50), 20);
    assert.strictEqual(TMS.fx.rateAt(rates, 150), 20);
    assert.strictEqual(TMS.fx.rateAt(rates, 250), 25);
});

ok('回归：util / geo / audit 未受影响', () => {
    assert.strictEqual(TMS.util.esc('<a>'), '&lt;a&gt;');
    assert.strictEqual(TMS.util.num('500 ZMW'), 500);
    assert.ok(TMS.geo.distance({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }) > 100000);
    assert.strictEqual(TMS.audit.build('测试', 'T', 'D').action, '测试');
});

console.log('\n合计：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
