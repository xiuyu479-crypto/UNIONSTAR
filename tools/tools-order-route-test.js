/* 新功能离线端到端测试（不接触线上数据库）
 *
 * 覆盖：
 *   1) 首页隐藏「行驶数据」+ 新增「高价值配件追踪」入口（维护中心入口移除）
 *   2) 新建订单：多地图源选点 → 逆地理取地名 → 自动算路径与距离 → 流转待发车
 *      单证点待发车 → 派车单自动带出装卸货地点 + 重车里程
 *   3) 货物种类：新建订单 → 派车单 → 订单 → 已完成订单留存
 *   4) 动态监控「地图事件」：车辆节点位置 / 状态 / 异常红点
 *   5) 缺列降级：数据库未执行 20261205 迁移时，老功能不受影响
 *
 * 真实的 supabase-mappers.js / supabase-compat.js 参与运行，
 * 只把 supabase-client.js（网络层）换成 tools/mock-supabase.js 的内存实现。
 *
 * 运行：node tools/tools-order-route-test.js
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const puppeteer = require(path.join(__dirname, 'node_modules', 'puppeteer-core'));
const { clientModule, DB_KEY, MIGRATED_KEY } = require('./mock-supabase');

const ROOT = path.resolve(__dirname, '..');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT || 8921);
const BASE = 'http://127.0.0.1:' + PORT;
const OUT = path.join(ROOT, '.tmp_check');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg'
};

const PNG_1X1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64'
);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const iso = (ts) => new Date(ts).toISOString();

let pass = 0, fail = 0;
const failures = [];
function assert(cond, label, extra) {
    if (cond) { pass++; console.log('  PASS ' + label); }
    else { fail++; failures.push(label + (extra ? ' → ' + extra : '')); console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
}

function startServer() {
    return new Promise(resolve => {
        const srv = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            const url = decodeURIComponent(u.pathname);

            if (url === '/__seed' || url === '/__boot') {
                const to = u.searchParams.get('to') || 'index.html';
                const role = u.searchParams.get('role') || 'admin';
                const raw = u.searchParams.get('d') || '';
                const migrated = u.searchParams.get('migrated') || '';
                const seedScript = url === '/__seed'
                    ? `localStorage.setItem(${JSON.stringify(DB_KEY)}, ${JSON.stringify(raw || '{}')});`
                    : '';
                const migScript = migrated
                    ? `localStorage.setItem(${JSON.stringify(MIGRATED_KEY)}, ${JSON.stringify(migrated)});`
                    : `localStorage.removeItem(${JSON.stringify(MIGRATED_KEY)});`;
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<!doctype html><meta charset="utf-8"><body>boot
<script>
${seedScript}
${migScript}
sessionStorage.setItem('tms_auth','test');
sessionStorage.setItem('tms_role',${JSON.stringify(role)});
sessionStorage.setItem('tms_username','测试管理员');
sessionStorage.setItem('tms_loginAt', String(Date.now()));
sessionStorage.setItem('tms_lastActive', String(Date.now()));
sessionStorage.setItem('tms_debug','1');
location.replace(${JSON.stringify(to)});
</script></body>`);
                return;
            }

            const p = url === '/' ? '/index.html' : url;
            const file = path.join(ROOT, p);
            if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
                res.writeHead(404); res.end('not found'); return;
            }
            res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
            fs.createReadStream(file).pipe(res);
        });
        srv.listen(PORT, '127.0.0.1', () => resolve(srv));
    });
}

/* ---------------- 地图 / 地理服务桩 ---------------- */
const PHOTON_REVERSE = (lat) => ({
    type: 'FeatureCollection',
    features: [{
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [28.2833, lat] },
        properties: lat > -14
            ? { name: 'Ndola', city: 'Ndola', state: 'Copperbelt Province', country: 'Zambia' }
            : { name: 'Lusaka', city: 'Lusaka', state: 'Lusaka Province', country: 'Zambia' }
    }]
});

const BDC_REVERSE = {
    locality: 'Lusaka', city: 'Lusaka', principalSubdivision: 'Lusaka Province', countryName: 'Zambia'
};

const OSRM_ROUTE = {
    code: 'Ok',
    routes: [{
        distance: 350000,
        duration: 12600,
        geometry: {
            type: 'LineString',
            coordinates: [[28.2833, -15.4167], [28.45, -14.2], [28.6486, -12.8384]]
        }
    }]
};

const PHOTON_SEARCH = {
    type: 'FeatureCollection',
    features: [{
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [28.6486, -12.8384] },
        properties: { name: 'Ndola', city: 'Ndola', state: 'Copperbelt Province', country: 'Zambia' }
    }]
};

function setupInterception(page) {
    return page.setRequestInterception(true).then(() => {
        page.on('request', req => {
            const url = req.url();
            const js = (body) => req.respond({
                status: 200,
                contentType: 'application/javascript; charset=utf-8',
                headers: { 'Access-Control-Allow-Origin': '*' },
                body
            });
            const json = (body) => req.respond({
                status: 200,
                contentType: 'application/json; charset=utf-8',
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify(body)
            });
            try {
                if (url.endsWith('/assets/js/supabase-client.js')) return js(clientModule());
                // Leaflet 走真实 CDN（jsDelivr / unpkg），地图交互需要真实实现
                if (/leaflet@1\.9\.4/.test(url)) return req.continue();
                if (/bootstrap-icons/.test(url)) {
                    return req.respond({ status: 200, contentType: 'text/css', body: '/* stub */' });
                }
                // Nominatim 在很多网络里被墙：这里固定返回 404，验证多源兜底真的生效
                if (/nominatim\.openstreetmap\.org/.test(url)) {
                    return req.respond({ status: 404, contentType: 'text/plain', body: 'blocked' });
                }
                if (/photon\.komoot\.io\/reverse/.test(url)) {
                    const m = /lat=(-?[0-9.]+)/.exec(url);
                    return json(PHOTON_REVERSE(m ? Number(m[1]) : -15.4));
                }
                if (/photon\.komoot\.io\/api/.test(url)) return json(PHOTON_SEARCH);
                if (/bigdatacloud\.net/.test(url)) return json(BDC_REVERSE);
                if (/router\.project-osrm\.org|routing\.openstreetmap\.de/.test(url)) return json(OSRM_ROUTE);
                if (/tile\.openstreetmap\.org|basemaps\.cartocdn\.com|arcgisonline\.com/.test(url)) {
                    return req.respond({ status: 200, contentType: 'image/png', body: PNG_1X1 });
                }
                if (/qrserver\.com/.test(url)) {
                    return req.respond({ status: 200, contentType: 'image/png', body: PNG_1X1 });
                }
                if (/jspdf/.test(url)) {
                    return js(`window.jspdf = { jsPDF: function(){ return { addImage(){}, setFont(){}, setFontSize(){}, setTextColor(){}, text(){}, setDrawColor(){}, setLineWidth(){}, line(){}, rect(){}, setFillColor(){}, save(){} }; } };`);
                }
                if (url.startsWith('http') && !url.startsWith(BASE)) {
                    return req.respond({ status: 200, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
                }
                return req.continue();
            } catch (e) {
                try { req.continue(); } catch (err) { /* ignore */ }
            }
        });
    });
}

/* ---------------- 种子数据（列形态，与真实表一致） ---------------- */
function seedData(now) {
    return {
        clients: [{ id: 'c1', name: 'ACME MINING', tpin: '', industry: '', address: '' }],
        client_contacts: [],
        drivers: [{ id: 'd1', group_name: 'G1', name: '测试司机', phone: '0970000000', active: true }],
        vehicles: [
            { id: 'v1', head: 'BAJ5088', trailer: 'T-01', km: 12000, maintaining: false },
            { id: 'v2', head: 'BAK8067ZM', trailer: 'T-02', km: 22000, maintaining: false }
        ],
        dispatch_orders: [],
        orders: [],
        order_status_events: [],
        order_issues: [],
        order_locations: [],
        order_expenses: [],
        payments: [],
        order_drafts: [],
        order_device_locks: [],
        fx_rates: [{ id: 1, rate: 20, effective_at: iso(now - 86400000), created_by: 'seed', created_at: iso(now - 86400000) }],
        fx_currencies: [{ code: 'USD', usd_rate: 1 }, { code: 'ZMW', usd_rate: 20 }],
        fuel_settings: [{ id: 1, empty_rate: 0.39, loaded_rate: 0.5, tolerance: 0.05 }],
        audit_logs: []
    };
}

async function readDb(page) {
    return page.evaluate((key) => JSON.parse(localStorage.getItem(key) || '{}'), DB_KEY);
}

async function boot(page, to, opts) {
    const o = opts || {};
    const q = new URLSearchParams({ to: to, role: o.role || 'admin' });
    if (o.migrated) q.set('migrated', o.migrated);
    if (o.seed) q.set('d', JSON.stringify(o.seed));
    await page.goto(BASE + (o.seed ? '/__seed' : '/__boot') + '?' + q.toString(), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.readyState === 'complete', { timeout: 20000 }).catch(() => {});
    await sleep(500);
}

(async () => {
    const server = await startServer();
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1400, height: 900 });
    await setupInterception(page);

    const dialogs = [];
    page.on('dialog', async d => { dialogs.push(d.message()); try { await d.accept(); } catch (e) { /* ignore */ } });
    let pageErrors = [];
    page.on('pageerror', e => pageErrors.push('pageerror: ' + e.message));
    page.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/Failed to load resource|favicon|net::ERR|404|blocked/i.test(t)) return;
        pageErrors.push('console: ' + t);
    });

    const now = Date.now();

    try {
        /* ============================================================== */
        console.log('\n[A] 首页：隐藏行驶数据 + 高价值配件追踪入口');
        await boot(page, 'index.html', { seed: seedData(now), migrated: '1' });
        await page.waitForSelector('#btnHighValue', { timeout: 10000 });

        const drivingHidden = await page.evaluate(() => {
            const el = document.getElementById('btnDriving');
            return !!el && getComputedStyle(el).display === 'none';
        });
        assert(drivingHidden, '首页「行驶数据」已隐藏');

        const hvText = await page.evaluate(() => {
            const el = document.getElementById('btnHighValue');
            return el ? el.innerText.replace(/\s+/g, ' ').trim() : '';
        });
        assert(/高价值配件追踪/.test(hvText), '首页出现「高价值配件追踪」入口', hvText);

        const hvOnclick = await page.evaluate(() => {
            const el = document.getElementById('btnHighValue');
            return el ? el.getAttribute('onclick') : '';
        });
        assert(/highvalue\.html/.test(hvOnclick || ''), '入口跳转到原有 highvalue.html', hvOnclick);

        await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}),
            page.click('#btnHighValue')
        ]);
        await sleep(1200);
        const hvUrl = page.url();
        assert(/highvalue\.html/.test(hvUrl), '点击后进入高价值配件页面', hvUrl);
        const hvNav = await page.evaluate(() => {
            const el = document.getElementById('hvNavTitle');
            return el ? el.innerText : '';
        });
        assert(/高价值配件/.test(hvNav), '高价值配件页面沿用原有代码并正常渲染', hvNav);

        await boot(page, 'maintenance.html', { migrated: '1' });
        await sleep(800);
        const maintHasEntry = await page.evaluate(() => {
            return Array.from(document.querySelectorAll('[onclick]'))
                .some(el => /highvalue\.html/.test(el.getAttribute('onclick') || ''));
        });
        assert(!maintHasEntry, '维护中心里的高价值配件入口已移除');

        /* ============================================================== */
        console.log('\n[B] 新建订单：地图选点 → 地名 → 路径距离 → 流转待发车');
        await boot(page, 'neworders.html', { seed: seedData(now), migrated: '1' });
        await page.waitForSelector('#clientSelect option', { timeout: 10000 });
        await page.waitForSelector('#vList input', { timeout: 10000 }).catch(() => {});

        await page.type('#projName', 'ROUTE-TEST-1');
        await page.type('#cargoType', '铜精矿 Copper Concentrate');

        // 装货点
        await page.evaluate(() => window.openMapPicker('load'));
        await page.waitForSelector('#pickerMap.leaflet-container', { timeout: 20000 });
        await sleep(600);
        let box = await page.$eval('#pickerMap', el => {
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        });
        await page.mouse.click(box.x + box.w / 2, box.y + box.h * 0.6);
        await page.waitForFunction(
            () => {
                const t = document.getElementById('mapPicked').innerText || '';
                // 必须等到地名真正解析完成：既不是「正在读取…」，也不是失败提示
                return /最近地名：/.test(t) && !/正在读取/.test(t) && !/读取失败/.test(t);
            },
            { timeout: 15000 }
        ).catch(() => {});
        const loadPicked = await page.$eval('#mapPicked', el => el.innerText);
        assert(/坐标/.test(loadPicked) && /Lusaka/.test(loadPicked), '装货点：点击地图取到坐标与最近地名', loadPicked.replace(/\n/g, ' | '));
        await page.click('#mapConfirmBtn');
        await sleep(300);
        const loadVal = await page.$eval('#loadP', el => el.value);
        assert(/Lusaka/.test(loadVal), '装货地输入框自动回填最近地名', loadVal);

        // 卸货点
        await page.evaluate(() => window.openMapPicker('off'));
        await sleep(500);
        box = await page.$eval('#pickerMap', el => {
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
        });
        await page.mouse.click(box.x + box.w / 2, box.y + box.h * 0.2);
        await page.waitForFunction(
            () => /Ndola/.test(document.getElementById('mapPicked').innerText),
            { timeout: 15000 }
        ).catch(() => {});
        const offPicked = await page.$eval('#mapPicked', el => el.innerText);
        assert(/Ndola/.test(offPicked), '卸货点：读取到另一处地名（多源兜底）', offPicked.replace(/\n/g, ' | '));
        await page.click('#mapConfirmBtn');

        // 路径与距离
        await page.waitForFunction(
            () => /里程/.test(document.getElementById('routeSummary').innerText),
            { timeout: 15000 }
        ).catch(() => {});
        const routeText = await page.$eval('#routeSummary', el => el.innerText.replace(/\s+/g, ' '));
        assert(/350(\.0)? km/.test(routeText), '自动算出路线里程 350 km', routeText);
        assert(/OSRM/.test(routeText), '里程来自公开路径服务 OSRM', routeText);
        const routeMapShown = await page.evaluate(() => {
            const el = document.getElementById('routeMap');
            return !!el && el.style.display !== 'none' && el.classList.contains('leaflet-container');
        });
        assert(routeMapShown, '路线预览地图已绘制');

        // 选车 + 费用 + 提交
        await page.evaluate(() => window.openVModal());
        await page.waitForSelector('#vList input', { timeout: 8000 });
        await page.evaluate(() => {
            const boxes = document.querySelectorAll('#vList input[type=checkbox]');
            if (boxes[0]) boxes[0].checked = true;
        });
        await page.evaluate(() => window.confirmV());
        await page.type('#fRate', '1200');
        await page.type('#fTrip', '500');
        dialogs.length = 0;
        await page.evaluate(() => document.getElementById('orderForm').requestSubmit());
        await sleep(2500);

        let db = await readDb(page);
        const dispatches = db.dispatch_orders || [];
        assert(dispatches.length === 1, '待发车列表新增 1 条派车单', 'rows=' + dispatches.length);
        const d0 = dispatches[0] || {};
        assert(d0.status === 'pending', '派车单状态为 pending（待发车）', String(d0.status));
        assert(d0.cargo_type === '铜精矿 Copper Concentrate', '货物种类已落库', String(d0.cargo_type));
        assert(typeof d0.load_lat === 'number' && typeof d0.off_lat === 'number', '装卸货点坐标已落库',
            JSON.stringify([d0.load_lat, d0.load_lng, d0.off_lat, d0.off_lng]));
        assert(Number(d0.route_distance_km) === 350, '路线里程已落库', String(d0.route_distance_km));
        assert(/Lusaka/.test(d0.load_point || '') && /Ndola/.test(d0.offload_point || ''),
            '装卸货地点为地图读取的地名', (d0.load_point || '') + ' → ' + (d0.offload_point || ''));
        assert(!(dialogs[0] || '').includes('20261205'), '已迁移时不提示缺列', dialogs[0] || '');

        const dispatchId = d0.id;

        /* ============================================================== */
        console.log('\n[C] 派车单：自动带出装卸货地点 / 重车里程 / 货物种类');
        await boot(page, 'dispatch.html?orderId=' + encodeURIComponent(dispatchId), { migrated: '1' });
        await page.waitForFunction(
            () => document.getElementById('pickupAddr').value && Number(document.getElementById('loadedKm').value) > 0,
            { timeout: 15000 }
        ).catch(() => {});

        const form = await page.evaluate(() => ({
            pickup: document.getElementById('pickupAddr').value,
            dropoff: document.getElementById('dropoffAddr').value,
            loadedKm: document.getElementById('loadedKm').value,
            cargo: document.getElementById('cargoType').value,
            customer: document.getElementById('customer').value,
            tractor: document.getElementById('tractor').value,
            fuelTotal: document.getElementById('fuelTotal').innerText,
            status: document.getElementById('status').innerText
        }));
        assert(/Lusaka/.test(form.pickup), '装货点地址自动填充', form.pickup);
        assert(/Ndola/.test(form.dropoff), '卸货点地址自动填充', form.dropoff);
        assert(Number(form.loadedKm) === 350, '重车里程自动填入 350 km', form.loadedKm);
        assert(form.cargo === '铜精矿 Copper Concentrate', '货物种类自动带出', form.cargo);
        assert(form.tractor === 'BAJ5088', '车牌自动带出', form.tractor);
        assert(Number(form.fuelTotal.replace(/[^0-9.]/g, '')) > 0, '预设油量已按里程重算', form.fuelTotal);
        assert(/350/.test(form.status), '状态栏提示已带出里程', form.status);

        await page.select('#orderType', 'cross_border');
        await page.type('#driver', '测试司机');
        dialogs.length = 0;
        await page.click('#saveDispatchBtn');
        await sleep(2500);

        db = await readDb(page);
        const orders = db.orders || [];
        assert(orders.length === 1, '订单已创建', 'rows=' + orders.length);
        const o0 = orders[0] || {};
        assert(o0.cargo_type === '铜精矿 Copper Concentrate', '订单携带货物种类', String(o0.cargo_type));
        assert(Number(o0.loaded_km) === 350, '订单重车里程 350 km', String(o0.loaded_km));
        assert(typeof o0.pickup_lat === 'number' && typeof o0.dropoff_lat === 'number', '订单携带装卸货点坐标',
            JSON.stringify([o0.pickup_lat, o0.dropoff_lat]));
        const dd = (db.dispatch_orders || [])[0] || {};
        assert(dd.status === 'dispatched' && dd.confirmed_order_id === o0.id, '派车单回写已发车 + 关联订单号',
            dd.status + ' / ' + dd.confirmed_order_id);

        /* ============================================================== */
        console.log('\n[D] 动态监控：地图事件（节点位置 / 状态 / 异常红点）');
        // 追加一台在途车：已上报异常 + 有实时定位 + 有节点轨迹
        await page.evaluate((key, isoNow) => {
            const db = JSON.parse(localStorage.getItem(key) || '{}');
            db.orders = db.orders || [];
            db.orders.push({
                id: 'LIVE1', order_type: 'domestic', client_name: 'ACME MINING', tractor: 'BAJ5088',
                trailer: 'T-01', driver_name: '测试司机', pickup_address: 'Lusaka', dropoff_address: 'Ndola',
                status: 'dispatched', status_step: 2, has_active_issue: true,
                started_at: isoNow, created_at: isoNow, loaded_km: 350, empty_km: 0, fuel_preset_l: 175,
                empty_fuel_rate: 0.39, loaded_fuel_rate: 0.5, cargo_type: '铜精矿 Copper Concentrate'
            });
            db.order_status_events = db.order_status_events || [];
            db.order_status_events.push(
                { order_id: 'LIVE1', node_key: 'confirmed', started_at: isoNow, ended_at: isoNow, duration_seconds: 3600, start_lat: -15.4167, start_lng: 28.2833 },
                { order_id: 'LIVE1', node_key: 'arrived_pickup', started_at: isoNow, start_lat: -15.3875, start_lng: 28.3228 }
            );
            db.order_locations = db.order_locations || [];
            db.order_locations.push({ order_id: 'LIVE1', lat: -15.3875, lng: 28.3228, accuracy_m: 12, speed_mps: 0, heading: 0, reported_at: isoNow });
            db.order_issues = db.order_issues || [];
            db.order_issues.push({ order_id: 'LIVE1', issue_type: 'breakdown', type_zh: '车辆故障', type_en: 'Breakdown', message: '爆胎', reported_by: '测试司机', reported_at: isoNow });
            localStorage.setItem(key, JSON.stringify(db));
        }, DB_KEY, iso(now));

        await boot(page, 'dynamic.html', { migrated: '1' });
        await page.waitForSelector('.orderRow', { timeout: 15000 });
        const btnText = await page.$eval('#btnMapEvents', el => el.innerText.trim());
        assert(/地图事件/.test(btnText), '右上角出现「地图事件」按钮', btnText);

        await page.click('#btnMapEvents');
        await page.waitForSelector('#mapEventsModal.show', { timeout: 10000 });
        await page.waitForSelector('#mapevMap.leaflet-container', { timeout: 20000 });
        await page.waitForSelector('.mapev-pin', { timeout: 15000 }).catch(() => {});
        await sleep(1200);

        const mapInfo = await page.evaluate(() => ({
            pins: Array.from(document.querySelectorAll('.mapev-pin')).map(el => el.innerText.replace(/\s+/g, ' ').trim()),
            issuePins: document.querySelectorAll('.mapev-pin.issue').length,
            nodes: document.querySelectorAll('.mapev-node').length,
            sideItems: Array.from(document.querySelectorAll('.mapev-item')).map(el => el.innerText.replace(/\s+/g, ' ').trim()),
            sources: Array.from(document.querySelectorAll('#mapevSource option')).map(o => o.textContent),
            count: document.getElementById('mapevCount').innerText
        }));
        assert(mapInfo.pins.length >= 1, '地图上出现车辆标记', JSON.stringify(mapInfo.pins));
        assert(mapInfo.pins.some(t => /BAJ5088/.test(t)), '标记带车牌号', JSON.stringify(mapInfo.pins));
        assert(mapInfo.pins.some(t => /装货/.test(t)), '标记带当前状态（装货中）', JSON.stringify(mapInfo.pins));
        assert(mapInfo.issuePins >= 1, '司机上报异常的车辆为红点标记');
        assert(mapInfo.nodes >= 2, '状态节点位置已标注', 'nodes=' + mapInfo.nodes);
        assert(mapInfo.sources.length >= 2, '底图源可切换（≥2 个公开源）', JSON.stringify(mapInfo.sources));
        assert(mapInfo.sideItems.some(t => /BAJ5088/.test(t) && /异常/.test(t)), '右侧列表展示车辆与异常',
            JSON.stringify(mapInfo.sideItems));

        // 切换底图源
        await page.select('#mapevSource', 'esri');
        await sleep(500);
        const srcNow = await page.evaluate(() => document.getElementById('mapevSource').value);
        assert(srcNow === 'esri', '可手动切换底图源', srcNow);

        await page.click('#mapevClose');
        await sleep(300);
        const closed = await page.evaluate(() => !document.getElementById('mapEventsModal').classList.contains('show'));
        assert(closed, '地图事件弹窗可关闭');

        /* ============================================================== */
        console.log('\n[E] 已完成订单：货物种类留存');
        await page.evaluate((key, isoNow, isoOld) => {
            const db = JSON.parse(localStorage.getItem(key) || '{}');
            db.orders = db.orders || [];
            db.orders.push({
                id: 'DONE1', order_type: 'cross_border', client_name: 'ACME MINING', tractor: 'BAK8067ZM',
                trailer: 'T-02', driver_name: '测试司机', pickup_address: 'Lusaka', dropoff_address: 'Lubumbashi',
                status: 'Completed', status_step: 9, started_at: isoOld, archived_at: isoNow, created_at: isoOld,
                loaded_km: 260, empty_km: 120, fuel_preset_l: 176.8, empty_fuel_rate: 0.39, loaded_fuel_rate: 0.5,
                f_rate_amount: 1200, f_rate_currency: 'USD', cargo_type: '铜精矿 Copper Concentrate'
            });
            localStorage.setItem(key, JSON.stringify(db));
        }, DB_KEY, iso(now), iso(now - 6 * 86400000));

        await boot(page, 'completed.html', { migrated: '1' });
        await page.waitForSelector('#tableBody tr', { timeout: 15000 });
        await sleep(1000);
        const completed = await page.evaluate(() => ({
            headers: Array.from(document.querySelectorAll('thead th')).map(th => th.innerText.trim()),
            rows: Array.from(document.querySelectorAll('#tableBody tr')).map(tr => tr.innerText.replace(/\s+/g, ' '))
        }));
        assert(completed.headers.includes('货物种类'), '已完成订单表头含「货物种类」', JSON.stringify(completed.headers));
        assert(completed.rows.some(r => /DONE1/.test(r) && /铜精矿/.test(r)), '归档订单保留货物种类',
            JSON.stringify(completed.rows).slice(0, 300));

        /* ============================================================== */
        console.log('\n[F] 缺列降级：数据库未执行 20261205 迁移');
        const seed2 = seedData(now);
        await boot(page, 'neworders.html', { seed: seed2, migrated: '0' });
        await page.waitForSelector('#clientSelect option', { timeout: 10000 });
        await page.type('#projName', 'NO-MIGRATION');
        await page.type('#cargoType', '普货 General Cargo');
        await page.type('#loadP', 'Lusaka');
        await page.type('#offP', 'Ndola');
        await page.evaluate(() => window.openVModal());
        await page.waitForSelector('#vList input', { timeout: 8000 });
        await page.evaluate(() => {
            const boxes = document.querySelectorAll('#vList input[type=checkbox]');
            if (boxes[0]) boxes[0].checked = true;
        });
        await page.evaluate(() => window.confirmV());
        dialogs.length = 0;
        await page.evaluate(() => document.getElementById('orderForm').requestSubmit());
        await sleep(2500);

        db = await readDb(page);
        const d2 = (db.dispatch_orders || [])[0];
        assert(!!d2, '未迁移时派车单仍能正常写入（老功能不受影响）');
        assert(d2 && d2.cargo_type === undefined, '未迁移时新列被自动剔除', JSON.stringify(d2 && Object.keys(d2)));
        assert((dialogs[0] || '').includes('20261205'), '页面提示需要执行迁移', dialogs[0] || '');

        const fresh = pageErrors.filter(e => !/Failed to load resource|favicon|net::ERR|404|blocked/i.test(e));
        assert(fresh.length === 0, '全程无页面 JS 错误', fresh.slice(0, 5).join(' | '));
    } catch (e) {
        fail++;
        failures.push('执行异常: ' + e.message);
        console.log('\n执行异常: ' + e.stack);
        try { await page.screenshot({ path: path.join(OUT, 'order-route-error.png'), fullPage: true }); } catch (err) { /* ignore */ }
    } finally {
        console.log('\n================ 结果 ================');
        console.log('通过 ' + pass + ' / 失败 ' + fail);
        if (failures.length) console.log('失败项:\n - ' + failures.join('\n - '));
        await browser.close();
        server.close();
        process.exit(fail ? 1 : 0);
    }
})();
