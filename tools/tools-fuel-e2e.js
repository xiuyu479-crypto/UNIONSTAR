/* 油耗 / 货币 全链路联调（离线）
 * 现场网络到不了 Firebase（沙箱无外网），这里用"本地静态服务 + 拦截 CDN 请求，
 * 换成基于 localStorage 的 Firebase 兼容实现"，在真实 Chrome 里把整条业务链跑一遍：
 *   派车单预设油量 → 司机端申请燃油(L) → OA 审批回写订单 → 动态监控显示额外油量
 *   → 强制归档 → 已完成订单明细折叠 → 时效统计油耗指标 → 司机结算多币种
 * 运行：node tools/tools-fuel-e2e.js
 */
const puppeteer = require('puppeteer-core');
const {
    DBKEY, APP_MODULE, DB_MODULE, CHART_STUB, JSPDF_STUB,
    COMPAT_APP_STUB, COMPAT_DB_STUB
} = require('./mock-firebase');
const { startServer } = require('./mock-server');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT || 8901);
const BASE = 'http://127.0.0.1:' + PORT;

let pass = 0, fail = 0;
const ok = (m, c, extra) => {
    if (c) { pass++; console.log('PASS ' + m); }
    else { fail++; console.log('FAIL ' + m + (extra ? '\n     ' + extra : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 把 "tms/orders/X" 这类扁平路径展开成嵌套对象（Firebase 里的真实结构） */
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

async function main() {
    const server = await startServer(PORT);
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
    });

    const page = await browser.newPage();
    await page.setRequestInterception(true);
    const CORS = { 'Access-Control-Allow-Origin': '*' };
    page.on('request', req => {
        const url = req.url();
        try {
            if (url.includes('firebase-app-compat.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: COMPAT_APP_STUB });
            if (url.includes('firebase-database-compat.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: COMPAT_DB_STUB });
            if (url.includes('firebase-app.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: APP_MODULE });
            if (url.includes('firebase-database.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: DB_MODULE });
            if (url.includes('chart.umd.min.js')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: CHART_STUB });
            if (url.includes('jspdf')) return req.respond({ status: 200, contentType: 'application/javascript', headers: CORS, body: JSPDF_STUB });
            if (url.includes('bootstrap-icons')) return req.respond({ status: 200, contentType: 'text/css', headers: CORS, body: '/* icons stub */' });
            if (url.includes('api.qrserver.com')) return req.respond({ status: 204, body: '' });
            if (url.startsWith('http') && !url.startsWith(BASE)) {
                return req.respond({ status: 200, contentType: 'text/plain', headers: CORS, body: '' });
            }
            return req.continue();
        } catch (e) { try { req.continue(); } catch (_) {} }
    });
    page.on('dialog', async d => { try { await d.accept(); } catch (e) {} });

    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });

    const readDb = () => page.evaluate(k => JSON.parse(localStorage.getItem(k) || '{}'), DBKEY);
    const exprText = sel => page.evaluate(s => {
        const n = document.querySelector(s);
        return n ? n.innerText : '';
    }, sel);

    try {
        /* ---------------- 种子数据 ---------------- */
        const now = Date.now();
        const seed = nest({
            'tms/dispatch': {
                D1: {
                    projectName: 'AUTOTEST-FUEL', client: 'ACME', loadP: 'Lusaka', offP: 'Ndola',
                    head: 'BAK8067ZM', trailer: 'T-01', status: 'pending', createdAt: now,
                    fRate: { val: 1000, unit: 'USD' }, fTrip: { val: 200, unit: 'ZMW' },
                    fBonus: { val: 50, unit: 'ZMW' }, transit: { val: 30, unit: 'USD' }
                }
            },
            'tms/fx/rates': { k1: { rate: 20, effectiveAt: now - 86400000, by: 'seed' } },
            'tms/timeliness/fuel': { empty: 0.39, loaded: 0.5, tolerance: 0.05, by: 'seed' },
            'tms/drivers': { g1: { d1: { name: '测试司机', phone: '0970000000' } } },
            'tms/vehicles': { v1: { head: 'BAK8067ZM', trailer: 'T-01' } },
            'tms/clients': { c1: { name: 'ACME' } }
        });

        /* ---------------- 1. 派车单：预设油量写入订单 ---------------- */
        await page.goto(BASE + '/__seed?to=' + encodeURIComponent('dispatch.html?orderId=D1') +
            '&d=' + encodeURIComponent(JSON.stringify(seed)), { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => {
            const t = document.getElementById('orderIdDisplay');
            return t && /^SRZM\d{8}-\d{6}-[0-9A-Z]{4}$/.test(t.innerText);
        }, { timeout: 15000 });

        const orderId = await page.evaluate(() => document.getElementById('orderIdDisplay').innerText);

        await page.evaluate(() => {
            const set = (id, v) => {
                const el = document.getElementById(id);
                el.value = v;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            };
            set('orderType', 'domestic');
            set('customer', 'ACME');
            set('tractor', 'BAK8067ZM');
            set('trailer', 'T-01');
            set('driver', '测试司机');
            set('driverPhone', '0970000000');
            set('pickupAddr', 'Lusaka');
            set('dropoffAddr', 'Ndola');
            set('emptyKm', '100');
            set('loadedKm', '200');
            set('emptyFuel', '0.39');
            set('loadedFuel', '0.5');
            set('allowance', '100');
            set('transit', '30');
        });
        const fuelUi = await page.evaluate(() => document.getElementById('fuelTotal').innerText);
        ok('派车单页面按里程×单耗算出预设油量', /139\.00 L/.test(fuelUi), fuelUi);

        await page.click('#saveDispatchBtn');
        await sleep(1200);

        let db = await readDb();
        const orders = db.tms.orders || {};
        const ord = orders[orderId];
        ok('订单已创建（发车）', !!ord && ord.status === 'dispatched',
            'status=' + (ord && ord.status) + ' keys=' + Object.keys(orders).join(',') +
            ' | ui=' + (await exprText('#status')));
        ok('订单写入 fuelPreset = 139', ord && Math.abs(ord.fuelPreset - 139) < 0.01, ord && String(ord.fuelPreset));
        ok('订单写入 fuelTotal / 单耗快照',
            ord && Math.abs(ord.fuelTotal - 139) < 0.01 &&
            Math.abs(ord.emptyFuelRate - 0.39) < 0.001 && Math.abs(ord.loadedFuelRate - 0.5) < 0.001,
            JSON.stringify({ fuelTotal: ord && ord.fuelTotal, e: ord && ord.emptyFuelRate, l: ord && ord.loadedFuelRate }));
        ok('派车单回写 confirmedOrderId / status',
            db.tms.dispatch.D1.confirmedOrderId === orderId && db.tms.dispatch.D1.status === 'dispatched');

        /* ---------------- 2. 司机端：燃油申请（油量 + 单价 → 金额） ---------------- */
        await page.goto(BASE + '/__boot?to=' + encodeURIComponent('report.html?id=' + orderId), { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => {
            const a = document.getElementById('app');
            const t = document.getElementById('dispOrderId');
            return a && a.style.display !== 'none' && t && t.innerText === new URLSearchParams(location.search).get('id');
        }, { timeout: 15000 });

        await page.click('#openExpenseModal');
        await page.evaluate(() => {
            const sel = document.getElementById('expType');
            sel.value = 'Fuel (燃油)';
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        });
        const fuelRowShown = await page.evaluate(() => document.getElementById('fuelRow').style.display !== 'none');
        ok('司机端选择燃油后出现油量(L)/单价输入', fuelRowShown);

        await page.evaluate(() => {
            const set = (id, v) => {
                const el = document.getElementById(id);
                el.value = v;
                el.dispatchEvent(new Event('input', { bubbles: true }));
            };
            set('expFuelLiters', '30');
            set('expUnitPrice', '30');
        });
        const autoAmount = await page.evaluate(() => document.getElementById('expAmount').value);
        ok('油量 × 单价 自动算出金额', Number(autoAmount) === 900, autoAmount);

        await page.click('#submitExpense');
        await sleep(1200);

        db = await readDb();
        const oaList = db.tms.oa && db.tms.oa.driver_expenses;
        const oaKey = oaList ? Object.keys(oaList).find(k => oaList[k].orderId === orderId) : null;
        const oaRec = oaKey ? oaList[oaKey] : null;
        ok('燃油申请写入 OA（liters / unitPrice / isFuel）',
            oaRec && Math.abs(oaRec.liters - 30) < 0.001 && Math.abs(oaRec.unitPrice - 30) < 0.001 && oaRec.isFuel === true,
            JSON.stringify(oaRec && { l: oaRec.liters, p: oaRec.unitPrice, f: oaRec.isFuel }));
        ok('燃油申请金额为 900 ZMW', oaRec && oaRec.amount === '900 ZMW' && oaRec.currency === 'ZMW');

        /* ---------------- 3. OA 审批通过 → 回写订单费用 ---------------- */
        await page.goto(BASE + '/__boot?to=oa.html', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.openRemarkModal && document.getElementById('listContainer'), { timeout: 15000 });
        await sleep(800);

        await page.evaluate(k => {
            window.openRemarkModal('driverExp', k, 'approved');
            document.getElementById('remarkText').value = '自动化测试通过';
            window.confirmApprove();
        }, oaKey);
        await sleep(1500);

        db = await readDb();
        const liveOrder = (db.tms.orders || {})[orderId] || {};
        const liveExp = liveOrder.expenses;
        const liveExpArr = Array.isArray(liveExp) ? liveExp : Object.values(liveExp || {});
        const fuelItem = liveExpArr.find(e => e && e.isFuel);
        ok('审批通过后油量费用回写到订单 expenses', liveExpArr.length === 1 && !!fuelItem,
            JSON.stringify(liveExpArr));
        ok('回写费用带油量 30L 与 USD 快照（900/20=45）',
            fuelItem && Math.abs(fuelItem.liters - 30) < 0.001 && Math.abs(fuelItem.usd - 45) < 0.01,
            JSON.stringify(fuelItem && { l: fuelItem.liters, usd: fuelItem.usd, rate: fuelItem.rate }));
        ok('OA 记录标记已计入订单',
            db.tms.oa.driver_expenses[oaKey].appliedTo === 'orders' &&
            !!db.tms.oa.driver_expenses[oaKey].appliedAt);

        /* ---------------- 4. 动态监控：预设油量 + 额外油量 ---------------- */
        await page.goto(BASE + '/__boot?to=dynamic.html', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.querySelectorAll('.orderRow .fuel-line').length > 0, { timeout: 15000 });

        let dynText = await page.evaluate(() => {
            const row = document.querySelector('.orderRow');
            return row ? row.innerText : '';
        });
        ok('动态监控任务栏显示「预设油量 139.00 L」', /预设油量\s*139\.00 L/.test(dynText), dynText.slice(0, 200));
        ok('动态监控任务栏显示「额外油量 30.00 L」', /额外油量\s*30\.00 L/.test(dynText), dynText.slice(0, 200));
        ok('动态监控标出超油（实际 169 > 基准 139×1.05）', /超油/.test(dynText), dynText.slice(0, 240));

        // 再加两笔手工费用，用于验证已完成订单的明细折叠
        for (let i = 1; i <= 2; i++) {
            await page.evaluate(idx => {
                const row = document.querySelector('.orderRow');
                const detail = row.nextElementSibling;
                if (detail.style.display === 'none') row.querySelector('.toggleBtn').click();
                const box = detail.querySelector('.expenseForm');
                if (!box) return;
                box.querySelector('.expName').value = 'Toll Gate ' + idx;
                box.querySelector('.expAmt').value = String(20 * idx);
                box.querySelector('.addExpBtn').click();
            }, i);
            await sleep(900);
        }
        db = await readDb();
        const expAfter = ((db.tms.orders || {})[orderId] || {}).expenses;
        const expAfterArr = Array.isArray(expAfter) ? expAfter : Object.values(expAfter || {});
        ok('动态监控可追加手工费用（共 3 笔）', expAfterArr.length === 3, String(expAfterArr.length));

        /* ---------------- 5. 强制归档 → 已完成订单 ---------------- */
        await page.evaluate(() => {
            const row = document.querySelector('.orderRow');
            row.querySelector('.forceBtn').click();
        });
        await sleep(1500);

        db = await readDb();
        const done = db.tms.completed_orders && db.tms.completed_orders[orderId];
        const doneExp = done ? (Array.isArray(done.expenses) ? done.expenses : Object.values(done.expenses || {})) : [];
        ok('订单归档到 completed_orders 且带着 OA 费用', !!done && doneExp.length === 3,
            JSON.stringify(done && Object.keys(done)));
        ok('归档后原订单节点已清理', !db.tms.orders || !db.tms.orders[orderId]);

        await page.goto(BASE + '/__boot?to=completed.html', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(id => {
            const tb = document.getElementById('tableBody');
            return tb && tb.innerText.includes(id);
        }, { timeout: 15000 }, orderId);
        await sleep(500);

        const compText = await page.evaluate(id => {
            const tr = Array.from(document.querySelectorAll('#tableBody tr')).find(t => t.innerText.includes(id));
            return tr ? tr.innerText : '';
        }, orderId);
        ok('已完成订单显示 OA 路上费用合计 $45.00', /\$45\.00/.test(compText), compText.replace(/\n/g, ' | '));
        ok('已完成订单标明含 OA', /含OA/.test(compText));
        ok('已完成订单显示预设 139.0 L / 额外 +30.0 L',
            /预设 139\.0 L/.test(compText) && /额外 \+30\.0 L/.test(compText), compText.replace(/\n/g, ' | '));

        const foldBefore = await page.evaluate(() => {
            const cell = document.querySelector('#tableBody .exp-cell');
            if (!cell) return null;
            const rest = cell.querySelector('.exp-rest');
            const btn = cell.querySelector('.exp-toggle');
            return {
                hasRest: !!rest,
                hidden: rest ? rest.style.display === 'none' : null,
                btn: btn ? btn.innerText : '',
                total: btn ? btn.getAttribute('data-total') : ''
            };
        });
        ok('明细超过 2 笔时默认折叠并给出展开按钮',
            foldBefore && foldBefore.hasRest && foldBefore.hidden && /展开全部 3 笔/.test(foldBefore.btn) && foldBefore.total === '3',
            JSON.stringify(foldBefore));

        const foldAfter = await page.evaluate(() => {
            const btn = document.querySelector('#tableBody .exp-toggle');
            btn.click();
            const cell = btn.closest('.exp-cell');
            const rest = cell.querySelector('.exp-rest');
            return { open: rest.style.display !== 'none', btn: btn.innerText, lines: cell.querySelectorAll('.exp-line').length };
        });
        ok('点击可展开全部明细并切换文案',
            foldAfter.open && /收起明细/.test(foldAfter.btn) && foldAfter.lines === 3,
            JSON.stringify(foldAfter));

        /* ---------------- 6. 时效统计：司机油耗指标 ---------------- */
        await page.goto(BASE + '/__boot?to=timeliness.html', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => {
            const tb = document.getElementById('tbFuel');
            return tb && tb.innerText.trim() !== '' && !tb.innerText.includes('加载中');
        }, { timeout: 20000 });

        await page.evaluate(() => document.querySelector('.tl-tab[data-tab="fuel"]').click());
        await sleep(400);

        let fuelTbl = await page.evaluate(() => document.getElementById('tbFuel').innerText);
        ok('油耗指标报表出现司机行', /测试司机/.test(fuelTbl), fuelTbl.slice(0, 200));
        ok('报表含预设 139.0 / 额外 30.0 / 实际 169.0',
            /139\.0/.test(fuelTbl) && /30\.0/.test(fuelTbl) && /169\.0/.test(fuelTbl), fuelTbl.slice(0, 300));
        ok('报表判定超油单 1 单', /1/.test(fuelTbl));
        ok('油耗分 0 分（唯一 1 单超油）', /\b0\.0\b/.test(fuelTbl), fuelTbl.slice(0, 300));

        const kpiFuel = await page.evaluate(() => ({
            over: document.getElementById('kFuelOver').innerText,
            extra: document.getElementById('kFuelExtra').innerText
        }));
        ok('KPI 超油订单 = 1', kpiFuel.over === '1', JSON.stringify(kpiFuel));
        ok('KPI 额外油量合计 = 30.0 L', /30\.0 L/.test(kpiFuel.extra), JSON.stringify(kpiFuel));

        const chartCount = await page.evaluate(() => window.__chartCount || 0);
        ok('油耗图表已绘制', chartCount >= 5, 'charts=' + chartCount);

        // 调整允许浮动到 40% → 169 < 139×1.4 → 不再算超油
        await page.evaluate(() => document.getElementById('btnFuel').click());
        await sleep(200);
        await page.evaluate(() => {
            document.getElementById('fuelTolerance').value = '40';
            document.getElementById('fuelSave').click();
        });
        await sleep(1500);

        db = await readDb();
        ok('油耗基准保存到云端（tolerance 0.4）',
            db.tms.timeliness.fuel && Math.abs(db.tms.timeliness.fuel.tolerance - 0.4) < 1e-6,
            JSON.stringify(db.tms.timeliness.fuel));

        fuelTbl = await page.evaluate(() => document.getElementById('tbFuel').innerText);
        const kpi2 = await page.evaluate(() => document.getElementById('kFuelOver').innerText);
        ok('基准变化后实时重算：不再超油、KPI 归零', kpi2 === '0', 'over=' + kpi2 + ' | ' + fuelTbl.slice(0, 200));
        ok('基准变化后油耗分回到 100', /100/.test(fuelTbl), fuelTbl.slice(0, 240));

        /* ---------------- 7. 司机结算：7 种自定义货币 ---------------- */
        await page.goto(BASE + '/__boot?to=settlement.html', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => {
            const s = document.getElementById('advCurrency');
            return s && s.options.length > 1 && document.querySelectorAll('#tbodyEarn tr').length > 0;
        }, { timeout: 15000 });

        const curOpts = await page.evaluate(() =>
            Array.from(document.getElementById('advCurrency').options).map(o => o.value));
        ok('结算币种含 7 种自定义货币',
            ['ZMW', 'USD', 'NGN', 'TZS', 'MZN', 'ZAR', 'CDF'].every(c => curOpts.indexOf(c) >= 0) && curOpts.length === 7,
            curOpts.join(','));

        // NGN 预支：默认 1 USD = 1600 NGN → 160000 NGN = 100 USD
        await page.evaluate(() => {
            document.getElementById('advDriver').value = '测试司机';
            document.getElementById('advType').value = 'advance';
            document.getElementById('advAmount').value = '160000';
            document.getElementById('advCurrency').value = 'NGN';
            document.getElementById('advNote').value = '尼日利亚加油';
            document.getElementById('advDate').value = TMS.util.today();
            window.addAdvance();
        });
        await sleep(1200);

        db = await readDb();
        let advs = Object.values(db.tms.driver_advances || {});
        const ngn = advs.find(a => a.currency === 'NGN');
        ok('NGN 预支按 1 USD=1600 折算成 $100', ngn && Math.abs(ngn.usd - 100) < 0.01, JSON.stringify(ngn && { usd: ngn.usd }));

        // ZMW 预支：用历史汇率 20 → 200 ZMW = 10 USD
        await page.evaluate(() => {
            document.getElementById('advAmount').value = '200';
            document.getElementById('advCurrency').value = 'ZMW';
            document.getElementById('advNote').value = '克瓦查借支';
            window.addAdvance();
        });
        await sleep(1000);
        db = await readDb();
        advs = Object.values(db.tms.driver_advances || {});
        const zmw = advs.find(a => a.currency === 'ZMW');
        ok('ZMW 预支按历史汇率折算成 $10', zmw && Math.abs(zmw.usd - 10) < 0.01, JSON.stringify(zmw && { usd: zmw.usd, rate: zmw.rate }));

        const advText = await page.evaluate(() => document.getElementById('tbodyAdv').innerText);
        ok('扣款列表展示原币种 + 折 USD',
            /160000\.00 NGN/.test(advText) && /\$100\.00/.test(advText) && /200\.00 ZMW/.test(advText),
            advText.replace(/\n/g, ' | '));
        ok('扣款合计 = $110.00',
            (await page.evaluate(() => document.getElementById('tDeduct').innerText)) === '$110.00',
            await page.evaluate(() => document.getElementById('tDeduct').innerText));

        // 修改 NGN 汇率 → 新增一笔 2000 NGN = 1 USD
        await page.evaluate(() => window.openCurModal());
        await sleep(300);
        const modalRows = await page.evaluate(() => document.querySelectorAll('#curRows [data-cur]').length);
        ok('汇率弹窗列出 6 种非 USD 货币', modalRows === 6, String(modalRows));
        await page.evaluate(() => {
            document.querySelector('#curRows [data-cur="NGN"]').value = '2000';
            window.saveCurRates();
        });
        await sleep(1200);
        db = await readDb();
        ok('自定义货币汇率保存到云端',
            db.tms.fx.currencies && Number(db.tms.fx.currencies.NGN.usd) === 2000,
            JSON.stringify(db.tms.fx.currencies && db.tms.fx.currencies.NGN));

        await page.evaluate(() => {
            document.getElementById('advAmount').value = '2000';
            document.getElementById('advCurrency').value = 'NGN';
            document.getElementById('advNote').value = '按新汇率';
            window.addAdvance();
        });
        await sleep(1000);
        db = await readDb();
        const ngn2 = Object.values(db.tms.driver_advances || {}).filter(a => a.currency === 'NGN' && a.note === '按新汇率');
        ok('新汇率生效：2000 NGN = $1.00', ngn2.length === 1 && Math.abs(ngn2[0].usd - 1) < 0.01,
            JSON.stringify(ngn2.map(a => a.usd)));

        /* ---------------- 8. 归档后再审批：费用补记到已完成订单 ---------------- */
        // 建一个在途订单，司机提交燃油申请；随后订单先归档，审批才发生 → 必须落到 completed_orders
        await page.evaluate(k => {
            const db = JSON.parse(localStorage.getItem(k) || '{}');
            db.tms.orders = db.tms.orders || {};
            db.tms.orders.LIVE2 = {
                orderId: 'LIVE2', orderType: 'domestic', customer: 'ACME', driver: '测试司机',
                tractor: 'BAK8067ZM', statusStep: 2, status: 'Loading', startTime: Date.now() - 3600000,
                emptyKm: 50, loadedKm: 100, emptyFuelRate: 0.39, loadedFuelRate: 0.5,
                fuelPreset: 69.5, fuelTotal: 69.5, expenses: []
            };
            localStorage.setItem(k, JSON.stringify(db));
        }, DBKEY);
        await sleep(300);

        await page.goto(BASE + '/__boot?to=' + encodeURIComponent('report.html?id=LIVE2'), { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => {
            const a = document.getElementById('app');
            return a && a.style.display !== 'none';
        }, { timeout: 15000 });
        await page.click('#openExpenseModal');
        await page.evaluate(() => {
            const sel = document.getElementById('expType');
            sel.value = 'Fuel (燃油)';
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            const set = (id, v) => {
                const el = document.getElementById(id);
                el.value = v;
                el.dispatchEvent(new Event('input', { bubbles: true }));
            };
            set('expFuelLiters', '12');
            set('expUnitPrice', '25');
        });
        await page.click('#submitExpense');
        await sleep(1200);

        db = await readDb();
        const oa2Key = Object.keys(db.tms.oa.driver_expenses || {}).find(k => db.tms.oa.driver_expenses[k].orderId === 'LIVE2');
        ok('归档前提交的第二笔燃油申请已写入 OA', !!oa2Key);

        // 模拟调度「确认完结」：把在途订单原子搬到 completed_orders
        await page.evaluate(k => {
            const db = JSON.parse(localStorage.getItem(k) || '{}');
            const o = db.tms.orders.LIVE2;
            db.tms.completed_orders = db.tms.completed_orders || {};
            db.tms.completed_orders.LIVE2 = Object.assign({}, o, { status: 'Completed', archivedAt: Date.now() });
            delete db.tms.orders.LIVE2;
            localStorage.setItem(k, JSON.stringify(db));
        }, DBKEY);
        await sleep(400);

        await page.goto(BASE + '/__boot?to=oa.html', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.openRemarkModal, { timeout: 15000 });
        await sleep(700);
        await page.evaluate(k => {
            window.openRemarkModal('driverExp', k, 'approved');
            document.getElementById('remarkText').value = '归档后审批';
            window.confirmApprove();
        }, oa2Key);
        await sleep(1500);

        db = await readDb();
        const arch2 = db.tms.completed_orders.LIVE2 || {};
        const arch2Exp = Array.isArray(arch2.expenses) ? arch2.expenses : Object.values(arch2.expenses || {});
        const archFuel = arch2Exp.find(e => e && e.isFuel);
        ok('订单已归档后再审批，费用补记到已完成订单', arch2Exp.length === 1 && !!archFuel,
            JSON.stringify(arch2Exp));
        ok('补记费用带油量 12L 与 USD 15（300/20）',
            archFuel && Math.abs(archFuel.liters - 12) < 0.001 && Math.abs(archFuel.usd - 15) < 0.01,
            JSON.stringify(archFuel && { l: archFuel.liters, usd: archFuel.usd }));
        ok('OA 记录标记 appliedTo=completed', db.tms.oa.driver_expenses[oa2Key].appliedTo === 'completed',
            db.tms.oa.driver_expenses[oa2Key].appliedTo);

        /* ---------------- 9. 页面无 JS 异常 ---------------- */
        const bad = pageErrors.filter(e => !/favicon|net::ERR|Failed to load resource|icons stub/i.test(e));
        ok('全流程无 JS 运行时报错', bad.length === 0, bad.slice(0, 5).join('\n     '));
    } catch (e) {
        fail++;
        console.log('FAIL 测试异常：' + e.message + '\n' + (e.stack || '').split('\n').slice(1, 4).join('\n'));
        try {
            console.log('  URL: ' + page.url());
            console.log('  BODY: ' + (await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 400))));
        } catch (_) {}
        console.log('  页面错误: ' + (pageErrors.slice(0, 8).join(' || ') || '(无)'));
    } finally {
        await browser.close();
        server.close();
        console.log(`\n==== 通过 ${pass} 项，失败 ${fail} 项 ====`);
    }
    process.exit(fail ? 1 : 0);
}

main();
