/* 司机端链接设备锁定 + 考勤自定义定位点：离线端到端测试
 *
 * - 拦截 supabase-compat.js，用内存 / localStorage 假数据层替换真实 Supabase
 * - 拦截 FingerprintJS / XLSX / QRCode / Leaflet，验证无网络时的降级逻辑
 * - 只操作假数据，不接触线上数据库
 *
 * 运行：node tools/tools-lock-geofence-test.js
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require(path.join(__dirname, 'node_modules', 'puppeteer-core'));

const ROOT = path.resolve(__dirname, '..');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT || 8913);
const BASE = 'http://127.0.0.1:' + PORT;
const OUT = path.join(ROOT, '.tmp_check');
const DB_KEY = '__TMS_TEST_DB__';

/* ------------------------------------------------------------------ */
/* 假 Supabase 兼容层（与页面实际使用的 API 对齐）                      */
/* ------------------------------------------------------------------ */
const FAKE_COMPAT = `
const KEY = ${JSON.stringify(DB_KEY)};
const listeners = new Set();
function load() { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; } }
function save(db) { localStorage.setItem(KEY, JSON.stringify(db)); }
function split(p) { return String(p || '').split('/').filter(Boolean); }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function getIn(db, parts) { let cur = db; for (const k of parts) { if (cur === null || cur === undefined) return undefined; cur = cur[k]; } return cur; }
function setIn(p, value) {
  const db = load();
  const parts = split(p);
  if (!parts.length) { save(value || {}); notify(); return; }
  let cur = db;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (cur[k] === null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  const last = parts[parts.length - 1];
  if (value === null || value === undefined) delete cur[last];
  else cur[last] = clone(value);
  save(db);
  notify();
}
function notify() {
  const entries = Array.from(listeners);
  entries.forEach(l => setTimeout(() => {
    if (!listeners.has(l)) return;
    try { l.cb(snap(getIn(load(), split(l.path)))); } catch (e) { console.error(e); }
  }, 0));
}
function snap(v) {
  const val = clone(v);
  return { val: () => (val === undefined ? null : val), exists: () => val !== undefined && val !== null };
}
export function initializeApp() { return {}; }
export function getDatabase() { return {}; }
export function ref(db, p) { return { path: String(p === undefined ? ((db && db.path) || '') : p) }; }
export function get(r) {
  if (localStorage.getItem('__TMS_FAKE_READ_FAIL__') === '1' && String(r.path || '').indexOf('tms/orders/') === 0) {
    const e = new Error('permission denied for table orders');
    e.code = '42501';
    return Promise.reject(e);
  }
  return Promise.resolve(snap(getIn(load(), split(r.path))));
}
export function set(r, v) { setIn(r.path, v); return Promise.resolve(); }
export function update(r, obj) {
  const base = r.path ? r.path + '/' : '';
  Object.keys(obj || {}).forEach(k => {
    if (k.indexOf('/') >= 0 && !base) setIn(k, obj[k]);
    else setIn(base + k, obj[k]);
  });
  return Promise.resolve();
}
export function push(r, v) {
  const key = 'K' + Math.random().toString(36).slice(2, 9);
  const p = (r.path ? r.path + '/' : '') + key;
  if (v !== undefined) setIn(p, v);
  const pr = Promise.resolve({ key: key });
  pr.key = key;
  return pr;
}
export function remove(r) { setIn(r.path, null); return Promise.resolve(); }
export function runTransaction(r, fn) {
  const cur = clone(getIn(load(), split(r.path)));
  const next = fn(cur);
  if (next === undefined) return Promise.resolve({ committed: false });
  setIn(r.path, next);
  return Promise.resolve({ committed: true });
}
export function serverTimestamp() { return Date.now(); }
export function onValue(r, cb) {
  const entry = { path: r.path, cb: cb };
  listeners.add(entry);
  setTimeout(() => { try { cb(snap(getIn(load(), split(r.path)))); } catch (e) { console.error(e); } }, 0);
  return () => listeners.delete(entry);
}
export function off() {}
export async function claimOrderDevice(orderId, deviceCode, deviceLabel) {
  if (localStorage.getItem('__TMS_FAKE_NO_RPC__') === '1') {
    const e = new Error('Could not find the function public.bind_order_device(p_device_code, p_device_label, p_order_id) in the schema cache');
    e.code = 'PGRST202';
    throw e;
  }
  const db = load();
  const orders = (db.tms && db.tms.orders) || {};
  if (!orders[orderId]) return { status: 'not_found' };
  if (!db.tms.order_locks) db.tms.order_locks = {};
  const locks = db.tms.order_locks;
  if (!locks[orderId]) {
    locks[orderId] = {
      orderId: orderId, deviceCode: deviceCode, deviceLabel: deviceLabel || '',
      boundAt: Date.now(), lastSeenAt: Date.now(), confirmed: false
    };
    save(db);
    notify();
    return { status: 'bound', boundAt: locks[orderId].boundAt, confirmed: false };
  }
  if (locks[orderId].deviceCode === deviceCode) {
    locks[orderId].lastSeenAt = Date.now();
    save(db);
    return { status: 'ok', boundAt: locks[orderId].boundAt, confirmed: !!locks[orderId].confirmed };
  }
  // 与服务端一致：未确认的绑定可以被新设备接管
  if (!locks[orderId].confirmed) {
    locks[orderId] = {
      orderId: orderId, deviceCode: deviceCode, deviceLabel: deviceLabel || '',
      boundAt: Date.now(), lastSeenAt: Date.now(), confirmed: false
    };
    save(db);
    notify();
    return { status: 'bound', boundAt: locks[orderId].boundAt, confirmed: false };
  }
  return { status: 'locked', boundAt: locks[orderId].boundAt };
}
export async function confirmOrderDevice(orderId, deviceCode) {
  const db = load();
  const lock = db.tms && db.tms.order_locks && db.tms.order_locks[orderId];
  if (!lock) return { status: 'error', message: 'lock missing' };
  if (lock.deviceCode !== deviceCode) return { status: 'locked', boundAt: lock.boundAt };
  if (localStorage.getItem('__TMS_FAKE_CONFIRM_FAIL__') === '1') {
    const e = new Error('failed to fetch');
    throw e;
  }
  lock.confirmed = true;
  save(db);
  return { status: 'ok', boundAt: lock.boundAt };
}
export async function driverSelfCheck(orderId) {
  const db = load();
  const lock = db.tms && db.tms.order_locks && db.tms.order_locks[orderId];
  return { deviceCodeSeen: true, canRead: !!lock, canWrite: !!(lock && lock.confirmed) };
}
export async function closeDriverDispatch(orderId) {
  const db = load();
  const disp = (db.tms && db.tms.dispatch) || {};
  const hit = Object.keys(disp).find(k => (disp[k] || {}).confirmedOrderId === orderId);
  if (!hit) return '';
  if (!disp[hit]) disp[hit] = {};
  disp[hit].status = 'completed';
  save(db);
  notify();
  return hit;
}
export async function submitDriverExpense(orderId, payload) {
  const db = load();
  if (!db.tms) db.tms = {};
  if (!db.tms.oa) db.tms.oa = {};
  if (!db.tms.oa.driver_expenses) db.tms.oa.driver_expenses = {};
  const id = 'E' + Math.random().toString(36).slice(2, 9);
  db.tms.oa.driver_expenses[id] = Object.assign({}, payload, { orderId: orderId, status: 'pending' });
  save(db);
  notify();
  return id;
}
`;

const FAKE_FP = `
window.FingerprintJS = {
  load: function () {
    return Promise.resolve({
      get: function () {
        var m = /[?&]fp=([^&]+)/.exec(location.search);
        return Promise.resolve({ visitorId: m ? decodeURIComponent(m[1]) : 'FP-DEFAULT' });
      }
    });
  }
};
`;

const FAKE_XLSX = `
window.XLSX = {
  utils: {
    aoa_to_sheet: function (aoa) { return { aoa: aoa }; },
    book_new: function () { return { sheets: [] }; },
    book_append_sheet: function (wb, ws, name) { wb.sheets.push({ name: name, ws: ws }); }
  },
  writeFile: function (wb, name) { window.__lastXlsx = { file: name, sheets: wb.sheets }; }
};
`;

const FAKE_QR = `
window.QRCode = function (el) { el.innerHTML = '<div style="width:200px;height:200px;background:#f2f4f7">QR</div>'; };
`;

/* ------------------------------------------------------------------ */
/* 静态服务 + 会话 / 数据引导                                           */
/* ------------------------------------------------------------------ */
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.sql': 'text/plain; charset=utf-8'
};

function startServer() {
    return new Promise(resolve => {
        const srv = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            if (u.pathname === '/__seed' || u.pathname === '/__boot') {
                const to = u.searchParams.get('to') || 'index.html';
                const role = u.searchParams.get('role') || 'admin';
                const fp = u.searchParams.get('fp') || '';
                const device = u.searchParams.get('device') || '';
                const raw = u.searchParams.get('d') || '';
                const norpc = u.searchParams.get('norpc') || '';
                const seedScript = u.pathname === '/__seed'
                    ? `localStorage.setItem(${JSON.stringify(DB_KEY)}, ${JSON.stringify(raw || '{}')});`
                    : '';
                const deviceScript = device
                    ? `localStorage.setItem('tms_device_code_v1', ${JSON.stringify(device)});`
                    : '';
                const fpScript = fp
                    ? `localStorage.setItem('tms_test_fp', ${JSON.stringify(fp)});`
                    : '';
                const norpcScript = norpc ? `localStorage.setItem('__TMS_FAKE_NO_RPC__', '1');` : `localStorage.removeItem('__TMS_FAKE_NO_RPC__');`;
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<!doctype html><meta charset="utf-8"><body>boot
<script>
${seedScript}
${deviceScript}
${fpScript}
${norpcScript}
sessionStorage.setItem('tms_auth','test');
sessionStorage.setItem('tms_role',${JSON.stringify(role)});
sessionStorage.setItem('tms_username','测试');
sessionStorage.setItem('tms_loginAt', String(Date.now()));
sessionStorage.setItem('tms_lastActive', String(Date.now()));
sessionStorage.setItem('tms_debug','1');
location.replace(${JSON.stringify(to)} + (${JSON.stringify(to)}.indexOf('?') >= 0 ? '&' : '?') + '__debug=1');
</script></body>`);
                return;
            }
            const urlPath = decodeURIComponent(u.pathname.split('/').pop() ? u.pathname : '/index.html');
            const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
            if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('not found');
                return;
            }
            res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
            fs.createReadStream(file).pipe(res);
        });
        srv.listen(PORT, '127.0.0.1', () => resolve(srv));
    });
}

/* ------------------------------------------------------------------ */
/* 测试数据                                                             */
/* ------------------------------------------------------------------ */
const now = Date.now();

function seedData() {
    return {
        tms: {
            orders: {
                ORD1: {
                    orderId: 'ORD1', orderType: 'domestic', customer: 'ACME', driver: 'Driver A',
                    tractor: 'BAK 1234', trailer: 'T-01', pickupAddr: 'Lusaka', dropoffAddr: 'Ndola',
                    pickupContact: 'Mr. P', pickupPhone: '0970000000',
                    dropoffContact: 'Mr. D', dropoffPhone: '0960000000',
                    statusStep: 2, statusTimestamps: { confirmed: { startedAt: now - 3600000 } },
                    durations: {}, startTime: now - 3600000, emptyKm: 10, loadedKm: 20, expenses: []
                },
                ORD2: {
                    orderId: 'ORD2', orderType: 'cross_border', customer: 'ACME', driver: 'Driver B',
                    tractor: 'BAK 5678', pickupAddr: 'Lusaka', dropoffAddr: 'Lubumbashi',
                    statusStep: 1, statusTimestamps: {}, durations: {}, startTime: now, expenses: []
                }
            },
            order_locks: {},
            dispatch: {},
            attendance: {
                users: {
                    'FP-EMP': { name: '张伟', eid: 'E001', dept: 'Fleet', deviceId: 'FP-EMP', boundAt: now - 86400000 }
                },
                schedules: {
                    E001: { eid: 'E001', start: '08:00', end: '17:00', workdays: [1, 2, 3, 4, 5], lateGrace: 0, earlyGrace: 0 }
                },
                settings: {
                    default: { start: '08:30', end: '17:30', workdays: [1, 2, 3, 4, 5], lateGrace: 0, earlyGrace: 0 }
                },
                logs: {},
                locations: {}
            },
            audit_logs: {}
        }
    };
}

/* ------------------------------------------------------------------ */
/* 断言                                                                 */
/* ------------------------------------------------------------------ */
let pass = 0, fail = 0;
const failures = [];
function assert(cond, msg, extra) {
    if (cond) { pass++; console.log('  PASS ' + msg); }
    else {
        fail++;
        failures.push(msg + (extra ? ' :: ' + extra : ''));
        console.log('  FAIL ' + msg + (extra ? ' :: ' + extra : ''));
    }
}
function eq(actual, expected, msg) {
    assert(String(actual) === String(expected), msg,
        'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

(async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const server = await startServer();
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
    });

    const allErrors = [];
    const newPage = async (context) => {
        const page = await (context ? context.newPage() : browser.newPage());
        await page.setViewport({ width: 1280, height: 900 });
        await setupInterception(page);
        await page.evaluateOnNewDocument(() => {
            window.__geo = { lat: -15.283139, lng: 28.272167, accuracy: 8, fail: false };
            const pos = () => ({
                coords: { latitude: window.__geo.lat, longitude: window.__geo.lng, accuracy: window.__geo.accuracy },
                timestamp: Date.now()
            });
            const geo = {
                watchPosition(ok, err) {
                    const id = setInterval(() => {
                        if (window.__geo.fail) { if (err) err({ code: 1, message: 'denied' }); return; }
                        ok(pos());
                    }, 250);
                    return id;
                },
                clearWatch(id) { clearInterval(id); },
                getCurrentPosition(ok, err) {
                    setTimeout(() => {
                        if (window.__geo.fail) { if (err) err({ code: 1, message: 'denied' }); return; }
                        ok(pos());
                    }, 40);
                }
            };
            try {
                Object.defineProperty(navigator, 'geolocation', { value: geo, configurable: true });
            } catch (e) { /* ignore */ }
        });
        page.on('pageerror', e => allErrors.push('pageerror: ' + e.message));
        page.on('console', m => {
            if (m.type() !== 'error') return;
            const t = m.text();
            if (/Failed to load resource|favicon|net::ERR|leaflet|403|404/i.test(t)) return;
            allErrors.push('console: ' + t.slice(0, 200));
        });
        page._dialogs = [];
        page.on('dialog', async d => {
            page._dialogs.push(d.message());
            try { await d.accept(); } catch (e) { /* ignore */ }
        });
        return page;
    };

    const goto = async (page, to, opts = {}) => {
        const params = new URLSearchParams();
        params.set('to', to);
        params.set('role', opts.role || 'admin');
        if (opts.fp) params.set('fp', opts.fp);
        if (opts.device) params.set('device', opts.device);
        if (opts.norpc) params.set('norpc', '1');
        if (opts.seed !== undefined) {
            params.set('d', JSON.stringify(opts.seed));
            await page.goto(BASE + '/__seed?' + params.toString(), { waitUntil: 'domcontentloaded' });
        } else {
            await page.goto(BASE + '/__boot?' + params.toString(), { waitUntil: 'domcontentloaded' });
        }
        await page.waitForFunction(() => document.readyState === 'complete').catch(() => {});
    };

    const dbOf = async page => JSON.parse(await page.evaluate(
        k => localStorage.getItem(k) || '{}', DB_KEY));

    const seed = seedData();
    let adminCtxPage = null;

    try {
        /* ============================================================== */
        console.log('\n[A1] 司机端首次打开：强制绑定设备码');
        adminCtxPage = await newPage();
        await goto(adminCtxPage, 'report.html?id=ORD1', { role: 'driver', seed });
        await adminCtxPage.waitForSelector('#app', { visible: true, timeout: 15000 });
        await adminCtxPage.waitForFunction(
            () => !document.getElementById('gate').classList.contains('show'), { timeout: 10000 });

        const codeA = await adminCtxPage.evaluate(() => localStorage.getItem('tms_device_code_v1'));
        assert(/^DV-[0-9A-F]{32}$/.test(String(codeA)), '设备码已生成并持久化', codeA);
        let db = await dbOf(adminCtxPage);
        const lock1 = db.tms.order_locks && db.tms.order_locks.ORD1;
        assert(!!lock1, '首次打开写入订单设备绑定');
        eq(lock1 && lock1.deviceCode, codeA, '绑定记录使用本机设备码');
        assert((await adminCtxPage.$eval('#deviceBarText', e => e.textContent)).includes('已锁定此订单'), '页面显示已锁定状态');
        eq(await adminCtxPage.$eval('#dispOrderId', e => e.innerText), 'ORD1', '订单正常渲染');
        await adminCtxPage.screenshot({ path: path.join(OUT, 'driver-lock-bound.png'), fullPage: true });

        /* ============================================================== */
        console.log('\n[A2] 另一台手机打开同一链接：拒绝访问');
        const generated = await adminCtxPage.evaluate(() => [
            TMS.device.makeCode(), TMS.device.makeCode(), TMS.device.makeCode()
        ]);
        assert(new Set(generated).size === 3, '每次生成的设备码都不同');

        const codeB = 'DV-' + 'B'.repeat(32);
        await adminCtxPage.evaluate(c => localStorage.setItem('tms_device_code_v1', c), codeB);
        await goto(adminCtxPage, 'report.html?id=ORD1', { role: 'driver' });
        await adminCtxPage.waitForFunction(
            () => document.getElementById('gate').classList.contains('show') &&
                /其他设备/.test(document.getElementById('gateTitle').textContent), { timeout: 15000 });
        assert(true, '另一台设备看到“已绑定其他设备”提示');
        assert(await adminCtxPage.$eval('#app', e => getComputedStyle(e).display === 'none'), '被拒绝时订单界面隐藏');
        await adminCtxPage.screenshot({ path: path.join(OUT, 'driver-lock-denied.png'), fullPage: true });
        db = await dbOf(adminCtxPage);
        eq(db.tms.order_locks.ORD1.deviceCode, codeA, '拒绝访问不会覆盖原绑定');

        await adminCtxPage.evaluate(c => localStorage.setItem('tms_device_code_v1', c), codeA);
        await goto(adminCtxPage, 'report.html?id=ORD1', { role: 'driver' });
        await adminCtxPage.waitForSelector('#app', { visible: true, timeout: 15000 });
        assert(true, '原设备重新打开仍可访问');

        /* ============================================================== */
        console.log('\n[A3] 动态监控：管理员重置设备绑定');
        await goto(adminCtxPage, 'dynamic.html', { role: 'admin' });
        await adminCtxPage.waitForSelector('.orderRow', { timeout: 15000 });
        await adminCtxPage.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('.toggleBtn')).find(b => b.textContent.trim() === '详情');
            if (btn) btn.click();
        });
        await adminCtxPage.waitForSelector('[data-lock-order="ORD1"]', { timeout: 10000 });
        const lockLine = await adminCtxPage.$eval('[data-lock-order="ORD1"]', e => e.innerText);
        assert(lockLine.includes('设备绑定'), '动态监控展示设备绑定行', lockLine.replace(/\s+/g, ' '));
        assert(lockLine.includes(String(codeA).slice(0, 12)), '展示绑定设备短码');

        await adminCtxPage.evaluate(() => {
            const btn = document.querySelector('[data-lock-order="ORD1"] .lockResetBtn');
            if (btn) btn.click();
        });
        await adminCtxPage.waitForFunction(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return !(db.tms.order_locks && db.tms.order_locks.ORD1);
        }, { timeout: 10000 });
        assert(true, '管理员重置后绑定记录已删除');

        await adminCtxPage.evaluate(c => localStorage.setItem('tms_device_code_v1', c), codeB);
        await goto(adminCtxPage, 'report.html?id=ORD1', { role: 'driver' });
        await adminCtxPage.waitForSelector('#app', { visible: true, timeout: 15000 });
        db = await dbOf(adminCtxPage);
        eq(db.tms.order_locks.ORD1.deviceCode, codeB, '重置后由下一台打开的设备重新绑定');

        await adminCtxPage.evaluate(c => localStorage.setItem('tms_device_code_v1', c), codeA);
        await goto(adminCtxPage, 'report.html?id=ORD1', { role: 'driver' });
        await adminCtxPage.waitForFunction(
            () => document.getElementById('gate').classList.contains('show') &&
                /其他设备/.test(document.getElementById('gateTitle').textContent), { timeout: 15000 });
        assert(true, '原设备在他人重新绑定后被拒绝（一单一设备）');

        /* ============================================================== */
        console.log('\n[A4] 数据库缺少 RPC 时给出明确提示（不静默放行）');
        const ctxC = typeof browser.createBrowserContext === 'function'
            ? await browser.createBrowserContext()
            : await browser.createIncognitoBrowserContext();
        const pageC = await newPage(ctxC);
        await goto(pageC, 'report.html?id=ORD2', { role: 'driver', seed, norpc: true });
        await pageC.waitForFunction(
            () => document.getElementById('gate').classList.contains('show') &&
                /服务未就绪/.test(document.getElementById('gateTitle').textContent), { timeout: 15000 });
        assert(true, '缺少 bind_order_device 时提示先执行迁移');
        const dbC = await dbOf(pageC);
        assert(!(dbC.tms.order_locks && dbC.tms.order_locks.ORD2), '未就绪时不会写入半成品绑定');
        await ctxC.close();

        /* ============================================================== */
        console.log('\n[A5] 回归：读取订单失败不能把订单永久锁死在某台设备上');
        const ctxE = typeof browser.createBrowserContext === 'function'
            ? await browser.createBrowserContext()
            : await browser.createIncognitoBrowserContext();
        const pageE = await newPage(ctxE);
        const codeReadFail = 'DV-' + 'C'.repeat(32);
        const codeNext = 'DV-' + 'D'.repeat(32);
        // 先用一个不存在的订单号把种子数据写进 localStorage（不产生绑定）
        await goto(pageE, 'report.html?id=MISSING', { role: 'driver', seed, device: codeReadFail });
        await pageE.waitForFunction(
            () => document.getElementById('gate').classList.contains('show'), { timeout: 15000 });
        // 打开真实订单，但让"读取订单"失败（模拟 RLS / 网络拒绝）
        await pageE.evaluate(() => localStorage.setItem('__TMS_FAKE_READ_FAIL__', '1'));
        await goto(pageE, 'report.html?id=ORD2', { role: 'driver' });
        await pageE.waitForFunction(
            () => document.getElementById('gate').classList.contains('show') &&
                /读取订单失败/.test(document.getElementById('gateTitle').textContent), { timeout: 15000 });
        assert(true, '读取失败时给出明确错误');

        db = await dbOf(pageE);
        const failLock = db.tms.order_locks && db.tms.order_locks.ORD2;
        eq(failLock && failLock.deviceCode, codeReadFail, '失败时写入的是待确认占位');
        eq(failLock && failLock.confirmed, false, '读取失败时绑定保持未确认');

        // 换一台设备（新设备码）打开同一张订单：未确认的占位应可被接管
        await pageE.evaluate(c => {
            localStorage.removeItem('__TMS_FAKE_READ_FAIL__');
            localStorage.setItem('tms_device_code_v1', c);
        }, codeNext);
        await goto(pageE, 'report.html?id=ORD2', { role: 'driver' });
        await pageE.waitForSelector('#app', { visible: true, timeout: 15000 });
        db = await dbOf(pageE);
        eq(db.tms.order_locks.ORD2.deviceCode, codeNext, '未确认的占位可以被新设备接管');
        eq(db.tms.order_locks.ORD2.confirmed, true, '真正打开成功后绑定被确认');
        await pageE.screenshot({ path: path.join(OUT, 'driver-lock-recovered.png'), fullPage: true });
        await ctxE.close();

        /* ============================================================== */
        console.log('\n[B1] 考勤管理员：新增定位点 / 读取坐标 / 保存');
        await goto(adminCtxPage, 'attendance.html', { role: 'admin' });
        await adminCtxPage.waitForFunction(
            () => document.getElementById('managerTabs').style.display === 'flex', { timeout: 15000 });
        await adminCtxPage.evaluate(() => switchView('admin'));
        await adminCtxPage.waitForSelector('#locBody', { timeout: 10000 });
        assert((await adminCtxPage.$eval('#locBody', e => e.innerText)).includes('尚未设置'), '初始为空并提示未设置');

        await adminCtxPage.evaluate(() => openLocationEditor(''));
        await adminCtxPage.waitForFunction(
            () => document.getElementById('locEditor').style.display === 'block');
        await adminCtxPage.evaluate(() => {
            document.getElementById('locName').value = 'Lusaka HQ';
            document.getElementById('locRadius').value = '300';
            document.getElementById('locLat').value = '-15.283139';
            document.getElementById('locLng').value = '28.272167';
            saveLocationEditor();
        });
        await adminCtxPage.waitForFunction(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return db.tms.attendance.locations && Object.keys(db.tms.attendance.locations).length === 1;
        }, { timeout: 10000 });
        db = await dbOf(adminCtxPage);
        let locs = Object.values(db.tms.attendance.locations);
        eq(locs[0].name, 'Lusaka HQ', '定位点名称已保存');
        eq(locs[0].radius, 300, '允许半径已保存');
        assert(Math.abs(locs[0].lat - (-15.283139)) < 1e-9, '纬度已保存', locs[0].lat);
        const locTable = await adminCtxPage.$eval('#locBody', e => e.innerText);
        assert(locTable.includes('Lusaka HQ') && locTable.includes('300 m'), '列表展示定位点与半径');
        await adminCtxPage.screenshot({ path: path.join(OUT, 'attendance-locations.png'), fullPage: true });

        await adminCtxPage.evaluate(() => { window.__geo.lat = -15.4; window.__geo.lng = 28.3; });
        await adminCtxPage.evaluate(() => openLocationEditor(''));
        await adminCtxPage.evaluate(() => {
            document.getElementById('locName').value = 'Ndola Depot';
            document.getElementById('locRadius').value = '150';
        });
        await adminCtxPage.click('#btnReadCoord');
        await adminCtxPage.waitForFunction(
            () => Math.abs(parseFloat(document.getElementById('locLat').value) - (-15.4)) < 1e-6, { timeout: 10000 });
        assert(true, '“读取当前坐标”填入本机位置');
        await adminCtxPage.evaluate(() => saveLocationEditor());
        await adminCtxPage.waitForFunction(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return Object.keys(db.tms.attendance.locations || {}).length === 2;
        }, { timeout: 10000 });
        assert(true, '读取坐标后可保存第二个定位点');

        /* 地图 CDN 不可用时应降级为手工经纬度 */
        await adminCtxPage.evaluate(() => openLocationEditor(''));
        await adminCtxPage.click('#btnOpenMap');
        await adminCtxPage.waitForFunction(
            () => document.getElementById('locMapHint').style.display === 'block' &&
                /地图组件加载失败|初始化失败/.test(document.getElementById('locMapHint').textContent),
            { timeout: 15000 });
        assert(true, 'Leaflet 不可用时显示手工输入降级提示');
        await adminCtxPage.evaluate(() => cancelLocationEditor());

        /* 停用 + 删除 */
        await adminCtxPage.waitForFunction(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return Object.keys(db.tms.attendance.locations || {}).length === 2;
        });
        const ndolaId = await adminCtxPage.evaluate(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return Object.keys(db.tms.attendance.locations).find(
                k => db.tms.attendance.locations[k].name === 'Ndola Depot');
        });
        await adminCtxPage.evaluate(id => toggleLocation(id), ndolaId);
        await adminCtxPage.waitForFunction(id => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return db.tms.attendance.locations[id].active === false;
        }, { timeout: 10000 }, ndolaId);
        assert(true, '定位点可停用');

        await adminCtxPage.evaluate(id => deleteLocation(id), ndolaId);
        await adminCtxPage.waitForFunction(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return Object.keys(db.tms.attendance.locations || {}).length === 1;
        }, { timeout: 10000 });
        assert(true, '定位点可删除');

        /* ============================================================== */
        console.log('\n[B2] 员工端：按定位点半径判定打卡');
        const empPage = await newPage();
        await goto(empPage, 'attendance.html?access=secure&fp=FP-EMP', { role: 'driver' });
        await empPage.waitForSelector('#view-punch', { visible: true, timeout: 15000 });
        await empPage.waitForFunction(
            () => document.getElementById('locStatus').innerText.includes('已进入考勤范围'), { timeout: 15000 });
        const insideText = await empPage.$eval('#locStatus', e => e.innerText);
        assert(insideText.includes('Lusaka HQ') && insideText.includes('300 m'), '范围内提示包含点位与半径', insideText);
        eq(await empPage.$eval('#locStatus', e => e.dataset.ok), '1', '范围内可打卡');

        await empPage.evaluate(() => doPunch('IN'));
        await empPage.waitForFunction(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            const logs = db.tms.attendance.logs || {};
            return Object.values(logs).some(day => day.E001 && day.E001.checkIn);
        }, { timeout: 10000 });
        assert(true, '范围内上班打卡成功');

        await empPage.evaluate(() => { window.__geo.lat = -15.293139; window.__geo.lng = 28.272167; });
        await empPage.waitForFunction(
            () => document.getElementById('locStatus').innerText.includes('不在考勤范围'), { timeout: 10000 });
        eq(await empPage.$eval('#locStatus', e => e.dataset.ok), '0', '范围外禁止打卡');
        const msgBefore = empPage._dialogs.length;
        await empPage.evaluate(() => doPunch('OUT'));
        await new Promise(r => setTimeout(r, 800));
        const outMsgs = empPage._dialogs.slice(msgBefore);
        assert(outMsgs.some(m => m.includes('不在考勤范围')), '范围外打卡被拒绝并提示原因', outMsgs.join(' | '));
        db = await dbOf(empPage);
        const anyOut = Object.values(db.tms.attendance.logs || {}).some(day => day.E001 && day.E001.checkOut);
        assert(!anyOut, '范围外没有写入下班打卡');

        await empPage.evaluate(() => { window.__geo.lat = -15.283139; window.__geo.lng = 28.272167; });
        await empPage.waitForFunction(
            () => document.getElementById('locStatus').innerText.includes('已进入考勤范围'), { timeout: 10000 });
        await empPage.evaluate(() => doPunch('OUT'));
        await empPage.waitForFunction(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            const logs = db.tms.attendance.logs || {};
            return Object.values(logs).some(day => day.E001 && day.E001.checkOut);
        }, { timeout: 10000 });
        assert(true, '回到范围内下班打卡成功');
        await empPage.screenshot({ path: path.join(OUT, 'geofence-punch.png'), fullPage: true });

        /* ============================================================== */
        console.log('\n[B3] 未配置定位点时禁止打卡');
        await goto(adminCtxPage, 'attendance.html', { role: 'admin' });
        await adminCtxPage.waitForFunction(
            () => document.getElementById('managerTabs').style.display === 'flex', { timeout: 15000 });
        await adminCtxPage.evaluate(() => switchView('admin'));
        await adminCtxPage.waitForSelector('#locBody', { timeout: 10000 });
        const hqId = await adminCtxPage.evaluate(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return Object.keys(db.tms.attendance.locations)[0];
        });
        await adminCtxPage.evaluate(id => deleteLocation(id), hqId);
        await adminCtxPage.waitForFunction(() => {
            const db = JSON.parse(localStorage.getItem('__TMS_TEST_DB__') || '{}');
            return Object.keys(db.tms.attendance.locations || {}).length === 0;
        }, { timeout: 10000 });

        const empPage2 = await newPage();
        await goto(empPage2, 'attendance.html?access=secure&fp=FP-EMP', { role: 'driver' });
        await empPage2.waitForSelector('#view-punch', { visible: true, timeout: 15000 });
        await empPage2.waitForFunction(
            () => document.getElementById('locStatus').innerText.includes('尚未设置'), { timeout: 15000 });
        assert(true, '未配置定位点时员工端提示不能打卡');
        const before = empPage2._dialogs.length;
        await empPage2.evaluate(() => doPunch('IN'));
        await new Promise(r => setTimeout(r, 800));
        const msgs = empPage2._dialogs.slice(before);
        assert(msgs.some(m => m.includes('尚未设置')), '未配置定位点时打卡被拒绝', msgs.join(' | '));

        /* ============================================================== */
        const fresh = allErrors.filter(e => !/Failed to load resource|favicon|net::ERR|403|404/i.test(e));
        assert(fresh.length === 0, '全程无页面 JS 错误', fresh.slice(0, 6).join(' | '));
    } catch (e) {
        fail++;
        failures.push('执行异常: ' + e.message);
        console.log('\n执行异常: ' + e.stack);
        try { await adminCtxPage.screenshot({ path: path.join(OUT, 'lock-geofence-error.png'), fullPage: true }); } catch (err) { /* ignore */ }
    } finally {
        console.log('\n================ 结果 ================');
        console.log('通过 ' + pass + ' / 失败 ' + fail);
        if (failures.length) console.log('失败项:\n - ' + failures.join('\n - '));
        await browser.close();
        server.close();
        process.exit(fail ? 1 : 0);
    }
})();

async function setupInterception(page) {
    await page.setRequestInterception(true);
    page.on('request', req => {
        const url = req.url();
        const js = body => req.respond({
            status: 200,
            contentType: 'application/javascript; charset=utf-8',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body
        });
        try {
            if (url.endsWith('/assets/js/supabase-compat.js')) return js(FAKE_COMPAT);
            if (/fingerprintjs/i.test(url)) return js(FAKE_FP);
            if (/xlsx/i.test(url)) return js(FAKE_XLSX);
            if (/qrcode/i.test(url)) return js(FAKE_QR);
            if (/leaflet/i.test(url)) return req.respond({ status: 404, contentType: 'text/plain', body: 'leaflet blocked in test' });
            if (/bootstrap-icons/i.test(url)) return req.respond({ status: 200, contentType: 'text/css', body: '/* stub */' });
            if (url.startsWith('http') && !url.startsWith(BASE)) {
                return req.respond({ status: 200, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
            }
            return req.continue();
        } catch (e) {
            try { req.continue(); } catch (err) { /* ignore */ }
        }
    });
}
