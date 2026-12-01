/* 油耗 / 自定义货币 纯逻辑单测
 * 不连数据库、不启动浏览器、不写任何线上数据。
 * 覆盖：TMS.fuel（预设 / 额外 / 基准 / 超油）、TMS.currencies（多币种折算）、util.parseAmount
 * 运行：node tools/tools-fuel-unit-test.js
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
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

/* ---------------- 自定义货币 ---------------- */
ok('货币清单包含业务要求的 7 种', () => {
    // 跨 realm 的数组原型不同，按字符串比较
    assert.strictEqual(TMS.currencies.CODES.slice().sort().join(','),
        'CDF,MZN,NGN,TZS,USD,ZAR,ZMW');
});

ok('美元恒等（不折算）', () => {
    assert.strictEqual(TMS.currencies.toUSD(120, 'USD'), 120);
    assert.strictEqual(TMS.currencies.fromUSD(120, 'USD'), 120);
});

ok('克瓦查优先用发生时历史汇率', () => {
    const o = { zmwRate: 20, rates: { ZMW: 25 } };
    assert.ok(near(TMS.currencies.toUSD(500, 'ZMW', o), 25));
    assert.ok(near(TMS.currencies.fromUSD(25, 'ZMW', o), 500));
});

ok('克瓦查无历史汇率时回落自定义 / 默认值', () => {
    assert.ok(near(TMS.currencies.toUSD(200, 'ZMW', { zmwRate: 0, rates: { ZMW: 25 } }), 8));
    assert.ok(near(TMS.currencies.toUSD(200, 'ZMW'), 200 / 20));
});

ok('周边国家货币按 1 USD = ? 折算', () => {
    const map = TMS.currencies.normalize({ NGN: 1600, TZS: { usd: 2500 }, MZN: 64, ZAR: 18, CDF: 2800 });
    assert.ok(near(TMS.currencies.toUSD(160000, 'NGN', { rates: map }), 100));
    assert.ok(near(TMS.currencies.toUSD(250000, 'TZS', { rates: map }), 100));
    assert.ok(near(TMS.currencies.fromUSD(100, 'MZN', { rates: map }), 6400));
    assert.strictEqual(TMS.currencies.rateOf('ZAR', map), 18);
});

ok('自定义货币配置归一兼容三种写法', () => {
    assert.strictEqual(TMS.currencies.normalize({ NGN: 1600 }).NGN, 1600);
    assert.strictEqual(TMS.currencies.normalize({ NGN: { usd: 1500 } }).NGN, 1500);
    assert.strictEqual(TMS.currencies.normalize([{ code: 'cdf', rate: 2700 }]).CDF, 2700);
    assert.strictEqual(TMS.currencies.normalize({ NGN: 0 }).NGN, undefined);
    assert.strictEqual(TMS.currencies.normalize(null).NGN, undefined);
});

ok('未知货币回落默认值，不做零除', () => {
    assert.ok(isFinite(TMS.currencies.toUSD(100, 'XYZ')));
    assert.strictEqual(TMS.currencies.toUSD(100, 'USD'), 100);
});

ok('货币展示文案：中文名 + symbol', () => {
    assert.ok(TMS.currencies.label('NGN', 'zh').indexOf('奈拉') >= 0);
    assert.ok(TMS.currencies.label('TZS', 'en').indexOf('Tanzanian') >= 0);
    assert.strictEqual(TMS.currencies.symbol('ZMW'), 'K');
    assert.strictEqual(TMS.currencies.options('zh').length, 7);
});

/* ---------------- 金额串解析 ---------------- */
ok('金额串解析兼容多币种', () => {
    assert.deepStrictEqual({ ...TMS.util.parseAmount('500 ZMW') }, { amount: 500, unit: 'ZMW' });
    assert.deepStrictEqual({ ...TMS.util.parseAmount('120 USD') }, { amount: 120, unit: 'USD' });
    assert.deepStrictEqual({ ...TMS.util.parseAmount('150000 NGN') }, { amount: 150000, unit: 'NGN' });
    assert.deepStrictEqual({ ...TMS.util.parseAmount('50000 TZS') }, { amount: 50000, unit: 'TZS' });
    assert.deepStrictEqual({ ...TMS.util.parseAmount('$300') }, { amount: 300, unit: 'USD' });
    assert.deepStrictEqual({ ...TMS.util.parseAmount('750', 'USD') }, { amount: 750, unit: 'USD' });
});

/* ---------------- 油量口径 ---------------- */
const baseOrder = {
    emptyKm: 100, loadedKm: 200,
    emptyFuelRate: 0.4, loadedFuelRate: 0.5,
    fuelPreset: 140,
    expenses: []
};

ok('基准油量 = 空车里程×空车单耗 + 重车里程×重车单耗', () => {
    const f = TMS.fuel.summary(baseOrder);
    assert.strictEqual(f.km, 300);
    assert.ok(near(f.standardL, 140));
    assert.ok(near(f.stdPerKm, 140 / 300));
});

ok('预设油量取派车单填写值', () => {
    assert.ok(near(TMS.fuel.summary(baseOrder).presetL, 140));
    assert.ok(near(TMS.fuel.summary({ ...baseOrder, fuelPreset: 150 }).presetL, 150));
});

ok('旧订单只有 fuelTotal 也能取预设油量', () => {
    const o = { emptyKm: 100, loadedKm: 100, emptyFuelRate: 0.4, loadedFuelRate: 0.5, fuelTotal: 90 };
    assert.ok(near(TMS.fuel.summary(o).presetL, 90));
});

ok('缺单耗/缺预设时用默认基准兜底', () => {
    const o = { emptyKm: 100, loadedKm: 200 };
    const f = TMS.fuel.summary(o);
    assert.ok(near(f.standardL, 100 * 0.39 + 200 * 0.5));
    assert.ok(near(f.presetL, f.standardL));
    assert.strictEqual(f.hasBaseline, true);
});

ok('额外油量 = OA 燃油费用 liters 之和', () => {
    const o = {
        ...baseOrder,
        expenses: [
            { name: 'Fuel (燃油)', isFuel: true, liters: 20, amount: 500, currency: 'ZMW', source: 'oa' },
            { name: 'Toll Gate (过路费)', amount: 50, currency: 'ZMW' },
            { name: 'Fuel (燃油)', isFuel: true, liters: 15.5, amount: 400, currency: 'ZMW', source: 'oa' }
        ]
    };
    assert.ok(near(TMS.fuel.extraLiters(o), 35.5));
    const f = TMS.fuel.summary(o);
    assert.ok(near(f.actualL, 175.5));
    assert.strictEqual(f.over, true);
    assert.ok(near(f.overL, 35.5));
    assert.ok(near(f.overPct, 35.5 / 140));
});

ok('费用没有 liters 时用 金额÷单价 反推油量', () => {
    const o = { ...baseOrder, expenses: [{ name: 'Fuel', amount: 600, unitPrice: 30, currency: 'ZMW' }] };
    assert.ok(near(TMS.fuel.extraLiters(o), 20));
    assert.ok(near(TMS.fuel.litersOf({ amount: 600, unitPrice: 30 }), 20));
    assert.strictEqual(TMS.fuel.litersOf({ amount: 600 }), 0);
});

ok('燃油费用识别：类型/名称/明示标记', () => {
    assert.strictEqual(TMS.fuel.isFuelExpense({ name: 'Fuel (燃油)' }), true);
    assert.strictEqual(TMS.fuel.isFuelExpense({ name: 'Diesel' }), true);
    assert.strictEqual(TMS.fuel.isFuelExpense({ name: '加油费' }), true);
    assert.strictEqual(TMS.fuel.isFuelExpense({ isFuel: true }), true);
    assert.strictEqual(TMS.fuel.isFuelExpense({ name: 'Parking (停车费)' }), false);
    assert.strictEqual(TMS.fuel.isFuelExpense(null), false);
});

ok('费用数组归一：数组 / 对象（Firebase 稀疏）/ 空', () => {
    assert.strictEqual(TMS.fuel.expenses({ expenses: [{ a: 1 }] }).length, 1);
    assert.strictEqual(TMS.fuel.expenses({ expenses: { 0: { a: 1 }, 2: { a: 2 } } }).length, 2);
    assert.strictEqual(TMS.fuel.expenses({}).length, 0);
    assert.strictEqual(TMS.fuel.expenses(null).length, 0);
});

ok('允许浮动内不算超油', () => {
    const o = {
        ...baseOrder,
        expenses: [{ name: 'Fuel', isFuel: true, liters: 5 }] // 145 / 140 = 3.6% < 5%
    };
    const f = TMS.fuel.summary(o);
    assert.strictEqual(f.over, false);
    assert.strictEqual(f.overL, 0);
    assert.ok(f.overPct > 0);
});

ok('允许浮动可配置：10% 时 150L 不算超油', () => {
    const o = { ...baseOrder, expenses: [{ name: 'Fuel', isFuel: true, liters: 10 }] };
    assert.strictEqual(TMS.fuel.summary(o).over, true);              // 默认 5%：150 > 147
    assert.strictEqual(TMS.fuel.summary(o, { tolerance: 0.1 }).over, false);
    assert.strictEqual(TMS.fuel.summary(o, { tolerance: 0 }).over, true);
});

ok('无里程无油量：不参与超油判定', () => {
    const f = TMS.fuel.summary({ customer: 'X' });
    assert.strictEqual(f.hasBaseline, false);
    assert.strictEqual(f.over, false);
    assert.strictEqual(f.km, 0);
    assert.strictEqual(f.stdPerKm, 0);
});

ok('只申请额外油量（无派车单油量）也算基数：有里程即有基准', () => {
    const o = { emptyKm: 10, loadedKm: 10, emptyFuelRate: 0.4, loadedFuelRate: 0.5, expenses: [{ isFuel: true, liters: 100 }] };
    const f = TMS.fuel.summary(o);
    assert.strictEqual(f.hasBaseline, true);
    assert.strictEqual(f.over, true);
});

ok('setConfig 归一：非法值回落默认', () => {
    const cfg = TMS.fuel.setConfig({ empty: 0, loaded: 'x', tolerance: -1 });
    assert.strictEqual(cfg.empty, 0.39);
    assert.strictEqual(cfg.loaded, 0.5);
    assert.strictEqual(cfg.tolerance, 0);
    const cfg2 = TMS.fuel.setConfig(null);
    assert.strictEqual(cfg2.tolerance, 0.05);
});

ok('订单自带单耗优先于云端基准', () => {
    const o = { emptyKm: 100, loadedKm: 100, emptyFuelRate: 0.2, loadedFuelRate: 0.2 };
    const f = TMS.fuel.summary(o, { empty: 0.9, loaded: 0.9 });
    assert.ok(near(f.standardL, 40));
    assert.ok(near(f.stdPerKm, 0.2));
});

/* ---------------- 回归 ---------------- */
ok('回归：汇率历史取值未受影响', () => {
    const rates = TMS.fx.normalize({ a: { rate: 20, effectiveAt: 100 }, b: { rate: 25, effectiveAt: 200 } });
    assert.strictEqual(TMS.fx.rateAt(rates, 50), 20);
    assert.strictEqual(TMS.fx.rateAt(rates, 250), 25);
});

ok('回归：fx.toUSD 仍只处理 ZMW/USD', () => {
    assert.ok(near(TMS.fx.toUSD(500, 'ZMW', 20), 25));
    assert.ok(near(TMS.fx.toUSD(500, 'USD', 20), 500));
});

console.log('\n合计：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
