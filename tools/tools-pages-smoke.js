/* 全页面离线冒烟：每页在真实 Chrome 里加载，检查无 JS 运行时错误、渲染出内容
 * 目的：确认 tms-core 公共改动（油量 / 多币种 / 金额解析）没有波及其它模块。
 * 运行：node tools/tools-pages-smoke.js
 */
const puppeteer = require('puppeteer-core');
const {
    DBKEY, APP_MODULE, DB_MODULE, CHART_STUB, JSPDF_STUB,
    COMPAT_APP_STUB, COMPAT_DB_STUB
} = require('./mock-firebase');
const { compatModule } = require('./mock-compat');
const { clientModule } = require('./mock-supabase');
const { startServer } = require('./mock-server');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT || 8902);
const BASE = 'http://127.0.0.1:' + PORT;

const now = Date.now();
const day = 86400000;

/* 扁平路径 → 嵌套（Firebase 真实结构） */
function nest(flat) {
    const out = {};
    Object.keys(flat).forEach(k => {
        const parts = k.split('/').filter(Boolean);
        let cur = out;
        for (let i = 0; i < parts.length - 1; i++) {
            if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
            cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = flat[k];
    });
    return out;
}

const seed = nest({
    'tms/fx/rates': { k1: { rate: 20, effectiveAt: now - 10 * day, by: 'seed' } },
    'tms/fx/currencies': { NGN: { usd: 1600 }, TZS: { usd: 2700 } },
    'tms/timeliness/sla': { hours: { confirmed: 48 } },
    'tms/timeliness/fuel': { empty: 0.39, loaded: 0.5, tolerance: 0.05 },
    'tms/drivers': { g1: { d1: { name: '测试司机', phone: '0970000000' } } },
    'tms/vehicles': { v1: { head: 'BAK8067ZM', trailer: 'T-01' } },
    'tms/clients': { c1: { name: 'ACME', contact: 'Mr. A' } },

    'tms/orders/LIVE1': {
        orderId: 'LIVE1', orderType: 'domestic', customer: 'ACME', driver: '测试司机',
        tractor: 'BAK8067ZM', trailer: 'T-01', statusStep: 3, status: 'Loading',
        startTime: now - 2 * day, emptyKm: 100, loadedKm: 200,
        emptyFuelRate: 0.39, loadedFuelRate: 0.5, fuelPreset: 139, fuelTotal: 139,
        allowance: 100, transit: 30, route: 'Lusaka → Ndola',
        fRate: { val: 1000, unit: 'USD' }, fTrip: { val: 200, unit: 'ZMW' }, fBonus: { val: 50, unit: 'ZMW' },
        expenses: [
            { name: 'Fuel (燃油)', amount: 900, currency: 'ZMW', rate: 20, usd: 45, liters: 30, isFuel: true, source: 'oa', ts: now - day }
        ],
        statusTimestamps: {
            confirmed: { startedAt: now - 2 * day, end: now - 2 * day + 3600000, lat: -15.4, lng: 28.3 },
            arrived_pickup: { start: now - 2 * day + 3600000, startedAt: now - 2 * day + 3600000 },
            loaded: { start: now - 1.5 * day, startedAt: now - 1.5 * day }
        },
        durations: { confirmed: 3600000 }
    },

    'tms/completed_orders/DONE1': {
        orderId: 'DONE1', orderType: 'cross_border', customer: 'ACME', driver: '测试司机',
        tractor: 'BAK8067ZM', trailer: 'T-01', status: 'Completed', statusStep: 9,
        startTime: now - 6 * day, archivedAt: now - 2 * day,
        emptyKm: 120, loadedKm: 260, emptyFuelRate: 0.39, loadedFuelRate: 0.5,
        fuelPreset: 176.8, fuelTotal: 176.8, allowance: 100, transit: 30, route: 'Lusaka → Lubumbashi',
        relDispatchId: 'D1',
        fRate: { val: 1200, unit: 'USD' }, fTrip: { val: 200, unit: 'ZMW' }, fBonus: { val: 50, unit: 'ZMW' },
        expenses: [
            { name: 'Fuel (燃油)', amount: 600, currency: 'ZMW', rate: 20, usd: 30, liters: 20, isFuel: true, source: 'oa', ts: now - 3 * day },
            { name: 'Toll Gate (过路费)', amount: 100, currency: 'ZMW', rate: 20, usd: 5, source: 'oa', ts: now - 3 * day },
            { name: 'Parking (停车费)', amount: 20, currency: 'USD', rate: 20, usd: 20, ts: now - 3 * day }
        ],
        issues: [{ type: 'breakdown', message: '爆胎', timestamp: now - 4 * day }],
        manualExtra: { val: 10, unit: 'USD', rate: 20, ts: now - 2 * day }
    },

    'tms/dispatch/D1': {
        projectName: 'SMOKE-1', client: 'ACME', loadP: 'Lusaka', offP: 'Lubumbashi',
        head: 'BAK8067ZM', trailer: 'T-01', status: 'completed', createdAt: now - 7 * day,
        confirmedOrderId: 'DONE1',
        fRate: { val: 1200, unit: 'USD' }, fTrip: { val: 200, unit: 'ZMW' },
        fBonus: { val: 50, unit: 'ZMW' }, transit: { val: 30, unit: 'USD' }
    },

    'tms/driver_advances': {
        a1: { driver: '测试司机', type: 'advance', amount: 200, currency: 'ZMW', date: '2026-11-20', at: now - 5 * day, rate: 20, usd: 10, by: 'seed' },
        a2: { driver: '测试司机', type: 'deduction', amount: 160000, currency: 'NGN', date: '2026-11-21', at: now - 4 * day, usd: 100, by: 'seed' }
    },

    'tms/oa/driver_expenses': {
        oa1: {
            driverName: '测试司机', plate: 'BAK8067ZM', orderId: 'DONE1', amount: '600 ZMW',
            currency: 'ZMW', type: 'Fuel (燃油)', remark: '冒烟', status: 'approved',
            timestamp: now - 3 * day, createdStr: '2026-11-20 10:00', liters: 20, unitPrice: 30,
            isFuel: true, appliedAt: now - 3 * day, appliedTo: 'completed'
        }
    },

    'tms/audit_logs': { a1: { at: now - day, by: 'seed', role: 'admin', action: '种子', target: 'smoke', detail: '' } }
});

const PAGES = [
    ['index', 'index.html', '#btnFinReport'],
    ['audit', 'audit.html', '#tbody tr'],
    ['finreport', 'finreport.html', 'body'],
    ['settlement', 'settlement.html', '#tbodyEarn tr'],
    ['profit', 'profit.html', 'body'],
    ['billing', 'billing.html', '#tableBody tr'],
    ['completed', 'completed.html', '#tableBody tr'],
    ['fleetcost', 'fleetcost.html', 'body'],
    ['vehicles', 'vehicles.html', 'body'],
    ['maintenance', 'maintenance.html', 'body'],
    ['oa', 'oa.html', '#listContainer'],
    ['dynamic', 'dynamic.html', '.orderRow'],
    ['neworders', 'neworders.html', '#clientSelect option'],
    ['dispatch', 'dispatch.html', '#orderIdDisplay'],
    ['clients', 'clients.html', 'body'],
    ['tracking', 'tracking.html', 'body'],
    ['attendance', 'attendance.html', 'body'],
    ['client_view', 'client_view.html', 'body'],
    ['timeliness', 'timeliness.html', '#tbFuel'],
    ['report', 'report.html?id=LIVE1', '#dispOrderId'],
    ['password', 'password.html', 'body']
];

(async () => {
    const server = await startServer(PORT);
    const browser = await puppeteer.launch({
        executablePath: CHROME, headless: 'new',
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
    });

    let bad = 0;
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    const CORS = { 'Access-Control-Allow-Origin': '*' };
    page.on('request', req => {
        const url = req.url();
        try {
            // 项目已迁移到 Supabase：页面 import 的是 assets/js/supabase-compat.js，
            // 这里整份替换成离线假实现（数据仍走 localStorage 的 tms/* 树）。
            // 之前这里没拦它，supabase-js 的 ESM 依赖被兜底成 text/plain，
            // 导致所有页面都因模块加载失败而报错。
            if (url.endsWith('/assets/js/supabase-compat.js')) {
                return req.respond({
                    status: 200,
                    contentType: 'application/javascript; charset=utf-8',
                    headers: CORS,
                    body: compatModule(DBKEY)
                });
            }
            // password.html 直接 import supabase-client.js（登录页只用到 auth + profiles 查询），
            // 这里同样替换成离线假客户端，避免 supabase-js 的 CDN ESM 依赖被兜底成 text/plain。
            if (url.endsWith('/assets/js/supabase-client.js')) {
                return req.respond({
                    status: 200,
                    contentType: 'application/javascript; charset=utf-8',
                    headers: CORS,
                    body: clientModule()
                });
            }
            if (url.includes('firebase-app-compat.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: COMPAT_APP_STUB });
            if (url.includes('firebase-database-compat.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: COMPAT_DB_STUB });
            if (url.includes('firebase-app.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: APP_MODULE });
            if (url.includes('firebase-database.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: DB_MODULE });
            if (url.includes('chart.umd.min.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: CHART_STUB });
            if (url.includes('jspdf')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: JSPDF_STUB });
            if (url.includes('bootstrap-icons')) return req.respond({ status: 200, contentType: 'text/css', headers: CORS, body: '/* stub */' });
            if (url.startsWith('http') && !url.startsWith(BASE)) return req.respond({ status: 200, contentType: 'text/plain', headers: CORS, body: '' });
            return req.continue();
        } catch (e) { try { req.continue(); } catch (_) {} }
    });
    page.on('dialog', async d => { try { await d.accept(); } catch (e) {} });

    let errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/Failed to load resource|favicon|net::ERR/i.test(t)) return;
        errors.push('console: ' + t);
    });

    await page.goto(BASE + '/__seed?to=' + encodeURIComponent('index.html') + '&d=' + encodeURIComponent(JSON.stringify(seed)),
        { waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 800));

    for (const [name, file, sel] of PAGES) {
        errors = [];
        try {
            await page.goto(BASE + '/__boot?to=' + encodeURIComponent(file), { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForFunction(() => document.readyState === 'complete', { timeout: 15000 }).catch(() => {});
            if (sel) await page.waitForSelector(sel, { timeout: 12000 }).catch(() => {});
            await new Promise(r => setTimeout(r, 1800));

            const info = await page.evaluate(() => {
                const dbg = document.getElementById('tms-debug-panel');
                return { len: document.body.innerText.replace(/\s+/g, ' ').trim().length, debug: dbg ? dbg.innerText.slice(0, 200) : '' };
            });
            const fail = errors.length || info.len < 30 || info.debug;
            if (fail) bad++;
            console.log((fail ? '[FAIL] ' : '[ OK ] ') + file + '  (' + info.len + ' chars)');
            if (info.debug) console.log('    debug: ' + info.debug.replace(/\n/g, ' | '));
            errors.slice(0, 3).forEach(e => console.log('    ! ' + e));
        } catch (e) {
            bad++;
            console.log('[FAIL] ' + file + ' -> ' + e.message);
            errors.slice(0, 3).forEach(x => console.log('    ! ' + x));
        }
        await page.evaluate(() => { try { localStorage.removeItem('tms_expanded_orders'); } catch (e) {} });
    }

    await browser.close();
    server.close();
    console.log(`\n==== 页面 ${PAGES.length} 个，异常 ${bad} 个 ====`);
    process.exit(bad ? 1 : 0);
})();
