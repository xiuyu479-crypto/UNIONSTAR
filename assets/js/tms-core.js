/* ==========================================================================
   tms-core.js — TMS 公共底座
   1) session : 会话态凭证（sessionStorage，关闭浏览器即失效）+ 空闲超时
   2) util    : 转义、日期（本地时区）、金额、CSV
   3) fx      : 汇率历史取值（按事件发生时间取当时汇率）
   3.5 currencies : 自定义货币（克瓦查 / 美金 / 奈拉 / 坦桑尼亚先令 / 梅蒂卡尔 / 兰特 / 刚果法郎）
   3.6 fuel   : 油量口径（预设油量 / 额外油量 / 基准油量 / 是否超油）
   4) audit   : 修改记录写入（由页面注册实际写库函数，兼容 module / compat 两种 SDK）
   版本：2026-11 统一改造
   ========================================================================== */
(function (global) {
    'use strict';

    var TMS = global.TMS = global.TMS || {};

    /* ------------------------------------------------------------------
       1. 会话 / Session
       ------------------------------------------------------------------
       规则（按业务要求）：
         - 凭证只存 sessionStorage：关闭浏览器/标签页后必然重新输密码
         - 主动登出清空全部凭证（含财务二级验证）
         - 旧版 localStorage 里的凭证一律清除，避免"缓存里有证就一直免密"
         - 另加空闲超时（默认 8 小时），防止笔记本长期挂机被直接接管
    */
    var SESSION_KEYS = ['tms_auth', 'tms_role', 'tms_username', 'tms_loginAt', 'tms_lastActive'];
    var FIN_KEYS = ['tms_fin_auth', 'tms_fin_at'];
    var IDLE_MS = 8 * 60 * 60 * 1000;
    var LAST_TOUCH = 0;

    function ss() { return global.sessionStorage; }

    function dropLegacy() {
        // 升级后必须重新登录一次：清掉旧版持久化凭证
        try {
            ['tms_auth', 'tms_role', 'tms_username'].forEach(function (k) {
                global.localStorage.removeItem(k);
            });
        } catch (e) { /* 隐私模式下忽略 */ }
    }

    var session = TMS.session = {
        idleMs: IDLE_MS,

        init: function () {
            dropLegacy();
            this._bindActivity();
            return this;
        },

        _bindActivity: function () {
            var self = this;
            if (this._bound) return;
            this._bound = true;
            var handler = function () {
                var now = Date.now();
                if (now - LAST_TOUCH < 30000) return; // 节流，避免频繁写 storage
                LAST_TOUCH = now;
                if (ss().getItem('tms_auth')) ss().setItem('tms_lastActive', String(now));
            };
            ['click', 'keydown', 'touchstart', 'mousemove'].forEach(function (ev) {
                global.addEventListener(ev, handler, { passive: true });
            });
        },

        login: function (token, role, username) {
            var now = Date.now();
            ss().setItem('tms_auth', token || 'ok');
            ss().setItem('tms_role', role || 'viewer');
            ss().setItem('tms_username', username || '');
            ss().setItem('tms_loginAt', String(now));
            ss().setItem('tms_lastActive', String(now));
            LAST_TOUCH = now;
        },

        token: function () { return ss().getItem('tms_auth'); },
        role: function () { return ss().getItem('tms_role') || 'viewer'; },
        name: function () { return ss().getItem('tms_username') || ''; },
        isAdmin: function () { return this.role() === 'admin'; },
        isStaff: function () { return this.role() === 'staff'; },

        valid: function () {
            if (!ss().getItem('tms_auth')) return false;
            var last = Number(ss().getItem('tms_lastActive') || 0);
            if (last && Date.now() - last > this.idleMs) {
                this.clear();
                return false;
            }
            return true;
        },

        clear: function () {
            try {
                SESSION_KEYS.concat(FIN_KEYS).forEach(function (k) { ss().removeItem(k); });
            } catch (e) { /* ignore */ }
            try {
                FIN_KEYS.forEach(function (k) { global.localStorage.removeItem(k); });
            } catch (e) { /* ignore */ }
            try {
                if (global.__TMS_SUPABASE__ && global.__TMS_SUPABASE__.auth) {
                    global.__TMS_SUPABASE__.auth.signOut({ scope: 'local' }).catch(function () {});
                }
            } catch (e) { /* ignore */ }
        },

        loginUrl: function () {
            var page = location.pathname.split('/').pop() + location.search;
            return 'password.html?redirect=' + encodeURIComponent(page);
        },

        // 未登录 -> 登录页（保留回跳地址）
        requireLogin: function () {
            if (!this.valid()) {
                location.replace(this.loginUrl());
                return false;
            }
            return true;
        },

        // 角色白名单；不满足则回首页
        requireRole: function (roles) {
            if (!this.requireLogin()) return false;
            var r = this.role();
            if (roles && roles.indexOf(r) === -1) {
                alert('权限不足：仅 ' + roles.join(' / ') + ' 可访问。');
                location.replace('index.html');
                return false;
            }
            return true;
        },

        logout: function () {
            this.clear();
            location.replace('password.html');
        },

        // 财务二级验证（同样放 sessionStorage，关掉浏览器即失效）
        finValid: function () {
            var tk = ss().getItem('tms_fin_auth');
            var at = Number(ss().getItem('tms_fin_at') || 0);
            return !!tk && at > 0 && (Date.now() - at < 12 * 3600 * 1000);
        },
        setFin: function (token) {
            ss().setItem('tms_fin_auth', token || 'ok');
            ss().setItem('tms_fin_at', String(Date.now()));
        }
    };

    session.init();

    /* ------------------------------------------------------------------
       1.5 调试钩子（可选）
       ------------------------------------------------------------------
       打开方式：任意页面 URL 加 ?__debug=1，或先执行
         sessionStorage.setItem('tms_debug','1')
       作用：把 JS 运行时错误 / Promise 失败写到页面右上角，方便现场排障。
    */
    (function debugHook() {
        var on = false;
        try {
            on = /[?&]__debug=1/.test(location.search) || sessionStorage.getItem('tms_debug') === '1';
        } catch (e) { /* ignore */ }
        if (!on) return;

        var box = null;
        function panel() {
            if (box && document.body) return box;
            box = document.createElement('div');
            box.id = 'tms-debug-panel';
            box.style.cssText = 'position:fixed;right:10px;bottom:10px;max-width:420px;max-height:40vh;overflow:auto;' +
                'background:#fff5f5;border:1px solid #f3b4ae;border-radius:8px;padding:10px;font:12px/1.5 monospace;' +
                'color:#b42318;z-index:99999;box-shadow:0 8px 24px rgba(0,0,0,.12)';
            box.innerHTML = '<b>TMS 调试信息</b>';
            (document.body || document.documentElement).appendChild(box);
            return box;
        }
        function push(msg) {
            var p = panel();
            var line = document.createElement('div');
            line.style.cssText = 'border-top:1px dashed #f3b4ae;padding-top:4px;margin-top:4px;word-break:break-all';
            line.textContent = msg;
            p.appendChild(line);
            console.error('[TMS]', msg);
        }

        window.addEventListener('error', function (e) {
            push('错误: ' + (e.message || '') + ' @ ' + (e.filename || '').split('/').pop() + ':' + (e.lineno || ''));
        });
        window.addEventListener('unhandledrejection', function (e) {
            var r = e.reason;
            push('Promise 失败: ' + (r && (r.code || r.message) ? (r.code || '') + ' ' + (r.message || '') : String(r)));
        });
    })();

    /* ------------------------------------------------------------------
       2. 工具
       ------------------------------------------------------------------ */
    var util = TMS.util = {
        esc: function (v) {
            return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
                return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
            });
        },

        // 本地时区 YYYY-MM-DD（不要用 toISOString，UTC 会把凌晨记到前一天）
        ymd: function (ts) {
            var d = (ts === undefined || ts === null || ts === '' || ts === 0) ? new Date() : new Date(Number(ts));
            if (isNaN(d.getTime())) return '';
            return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        },

        // 本地时区 YYYY-MM
        ym: function (ts) {
            return this.ymd(ts).slice(0, 7);
        },

        today: function () { return this.ymd(); },

        dt: function (ts) {
            var n = Number(ts);
            if (!n) return '-';
            var d = new Date(n);
            if (isNaN(d.getTime())) return '-';
            return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
                + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
        },

        time: function (ts) {
            var d = new Date(Number(ts) || Date.now());
            return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
        },

        num: function (v) {
            if (typeof v === 'number') return isFinite(v) ? v : 0;
            var n = parseFloat(String(v === null || v === undefined ? '' : v).replace(/[^0-9.\-]/g, ''));
            return isFinite(n) ? n : 0;
        },

        // 从 "500 ZMW" / "300 usd" / "150000 NGN" / 120 这类记录里拆出金额与币种
        // 支持 tms-core 里登记的全部自定义货币（见 TMS.currencies），未知则回落到 fallbackUnit
        parseAmount: function (v, fallbackUnit) {
            var raw = String(v === null || v === undefined ? '' : v);
            var unit = fallbackUnit || 'ZMW';
            var hit = raw.toUpperCase().match(/(ZMW|USD|NGN|TZS|MZN|ZAR|CDF)/);
            if (hit) unit = hit[1];
            else if (/kwacha/i.test(raw)) unit = 'ZMW';
            else if (/\$/.test(raw)) unit = 'USD';
            return { amount: this.num(raw), unit: unit };
        },

        money: function (n, digits) {
            var d = digits === undefined ? 2 : digits;
            return (Number(n) || 0).toFixed(d);
        },

        daysUntil: function (ts) {
            if (!ts) return null;
            var d = new Date(String(ts).length <= 10 ? String(ts) + 'T00:00:00' : Number(ts));
            if (isNaN(d.getTime())) return null;
            var t = new Date(); t.setHours(0, 0, 0, 0);
            return Math.round((d.getTime() - t.getTime()) / 86400000);
        },

        download: function (filename, text, mime) {
            var blob = new Blob(['\uFEFF' + text], { type: (mime || 'text/csv') + ';charset=utf-8;' });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
        },

        csvCell: function (v) {
            var s = String(v === null || v === undefined ? '' : v);
            return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
        },

        q: function (name) {
            return new URLSearchParams(location.search).get(name);
        }
    };

    /* ------------------------------------------------------------------
       3. 汇率历史
       ------------------------------------------------------------------
       数据：tms/fx/rates/{pushKey} = { rate: 21.5, effectiveAt: ts, by: '用户名' }
       rateAt(rates, ts) 取"事件发生当时"生效的汇率，保证历史费用不被新汇率改写。
    */
    var DEFAULT_RATE = 20;

    var fx = TMS.fx = {
        DEFAULT: DEFAULT_RATE,

        normalize: function (raw) {
            if (!raw) return [];
            var arr = Array.isArray(raw) ? raw.slice() : Object.keys(raw).map(function (k) {
                var o = raw[k] || {};
                return { key: k, rate: util.num(o.rate), effectiveAt: Number(o.effectiveAt || o.at || 0), by: o.by || '' };
            });
            return arr.filter(function (r) { return r.rate > 0; })
                .map(function (r) {
                    return { key: r.key || '', rate: util.num(r.rate), effectiveAt: Number(r.effectiveAt || 0), by: r.by || '' };
                })
                .sort(function (a, b) { return a.effectiveAt - b.effectiveAt; });
        },

        // 取 ts 当时生效的汇率；早于首条记录则用首条，无记录用默认值
        rateAt: function (rates, ts) {
            if (!rates || !rates.length) return DEFAULT_RATE;
            var t = Number(ts) || Date.now();
            var pick = rates[0];
            for (var i = 0; i < rates.length; i++) {
                if (rates[i].effectiveAt <= t) pick = rates[i];
                else break;
            }
            return pick.rate || DEFAULT_RATE;
        },

        current: function (rates) {
            return this.rateAt(rates, Date.now());
        },

        toUSD: function (amount, unit, rate) {
            var a = util.num(amount), r = Number(rate) || DEFAULT_RATE;
            return String(unit || 'USD').toUpperCase() === 'ZMW' ? a / r : a;
        },

        toZMW: function (amount, unit, rate) {
            var a = util.num(amount), r = Number(rate) || DEFAULT_RATE;
            return String(unit || 'ZMW').toUpperCase() === 'USD' ? a * r : a;
        }
    };

    /* ------------------------------------------------------------------
       3.5 自定义货币（司机结算等场景）
       ------------------------------------------------------------------
       业务口径：车队在赞比亚运营，但司机常在周边国家用车加油 / 借支，
       因此除 ZMW(克瓦查) 与 USD(美金) 外，还需要以下货币：
           NGN 奈拉 / TZS 坦桑尼亚先令 / MZN 梅蒂卡尔 / ZAR 兰特 / CDF 刚果法郎

       汇率口径（与现有 tms/fx/rates 保持一致）：
         - tms/fx/rates      : 1 USD = ? ZMW，带生效时间，历史费用按发生时汇率快照
         - tms/fx/currencies : { NGN: { usd: 1600 }, ... } 即 1 USD = ? 该货币（当前值）
       取值优先级：ZMW 用历史汇率（无历史时才用 currencies / 默认值），其余货币用 currencies / 默认值。
    */
    var CURRENCY_LIST = [
        { code: 'ZMW', zh: '克瓦查', en: 'Kwacha', symbol: 'K', usd: DEFAULT_RATE },
        { code: 'USD', zh: '美金', en: 'US Dollar', symbol: '$', usd: 1 },
        { code: 'NGN', zh: '奈拉', en: 'Naira', symbol: '₦', usd: 1600 },
        { code: 'TZS', zh: '坦桑尼亚先令', en: 'Tanzanian Shilling', symbol: 'TSh', usd: 2700 },
        { code: 'MZN', zh: '梅蒂卡尔', en: 'Metical', symbol: 'MT', usd: 64 },
        { code: 'ZAR', zh: '兰特', en: 'Rand', symbol: 'R', usd: 18.5 },
        { code: 'CDF', zh: '刚果法郎', en: 'Congolese Franc', symbol: 'FC', usd: 2800 }
    ];
    var CURRENCY_BY_CODE = {};
    CURRENCY_LIST.forEach(function (c) { CURRENCY_BY_CODE[c.code] = c; });

    var currencies = TMS.currencies = {
        LIST: CURRENCY_LIST,
        CODES: CURRENCY_LIST.map(function (c) { return c.code; }),

        // 1 USD = ? 该货币的出厂默认值
        DEFAULTS: (function () {
            var m = {};
            CURRENCY_LIST.forEach(function (c) { m[c.code] = c.usd; });
            return m;
        })(),

        meta: function (code) {
            return CURRENCY_BY_CODE[String(code || 'USD').toUpperCase()] || null;
        },

        label: function (code, lang) {
            var m = this.meta(code);
            if (!m) return String(code || '');
            return m.code + ' · ' + (String(lang || '').toLowerCase() === 'en' ? m.en : m.zh);
        },

        symbol: function (code) {
            var m = this.meta(code);
            return m ? m.symbol : '';
        },

        // 云端配置归一：兼容 { NGN:1600 } / { NGN:{usd:1600} } / 数组
        normalize: function (raw) {
            var out = {};
            if (!raw) return out;
            var put = function (code, v) {
                var c = String(code || '').toUpperCase();
                if (!c) return;
                var n = util.num(v && typeof v === 'object' ? (v.usd !== undefined ? v.usd : v.rate) : v);
                if (n > 0) out[c] = n;
            };
            if (Array.isArray(raw)) raw.forEach(function (it) { if (it) put(it.code, it); });
            else Object.keys(raw).forEach(function (k) { put(k, raw[k]); });
            return out;
        },

        // 1 USD = ? code（含默认值兜底；USD 恒为 1）
        rateOf: function (code, map) {
            var c = String(code || 'USD').toUpperCase();
            if (c === 'USD') return 1;
            var n = util.num(map && map[c]);
            if (n > 0) return n;
            return util.num(this.DEFAULTS[c]) || 1;
        },

        // 折算成 USD：opts = { rates, zmwRate }
        // zmwRate 传入"事件发生时的历史汇率"时优先用它，保证历史金额不被新汇率改写
        toUSD: function (amount, code, opts) {
            var c = String(code || 'USD').toUpperCase();
            var a = util.num(amount);
            if (c === 'USD') return a;
            var o = opts || {};
            if (c === 'ZMW' && util.num(o.zmwRate) > 0) return a / util.num(o.zmwRate);
            var r = this.rateOf(c, o.rates);
            return r > 0 ? a / r : a;
        },

        fromUSD: function (usd, code, opts) {
            var c = String(code || 'USD').toUpperCase();
            var a = util.num(usd);
            if (c === 'USD') return a;
            var o = opts || {};
            if (c === 'ZMW' && util.num(o.zmwRate) > 0) return a * util.num(o.zmwRate);
            return a * this.rateOf(c, o.rates);
        },

        // <select> 选项文案
        options: function (lang) {
            var l = String(lang || '').toLowerCase();
            return CURRENCY_LIST.map(function (c) {
                return { code: c.code, label: c.code + ' · ' + (l === 'en' ? c.en : c.zh) };
            });
        }
    };

    /* ------------------------------------------------------------------
       3.6 油量口径（预设油量 / 额外油量 / 是否超油）
       ------------------------------------------------------------------
       业务背景：派车单按"里程 × 单位油耗"算出预设油量（发车时配给司机的油），
       实际运营中司机常常不够用，需要在司机端 OA 申请"额外加油"。
         - 预设油量 fuelTotal / fuelPreset ：派车单填写（dispatch.html 计算并写入订单）
         - 额外油量                   ：OA 审批通过的燃油费用里的 liters 之和
         - 基准油量 standard          ：订单里程 × 单位油耗（L/km）
         - 是否超油                   ：实际油量 > 基准 × (1 + 允许浮动)
       这里只做纯计算，读写库由各页面负责。
    */
    var fuel = TMS.fuel = {
        // 默认单位油耗（与 dispatch.html 表单默认值一致）
        DEFAULT_RATES: { empty: 0.39, loaded: 0.5 },
        // 允许超油浮动（5% 以内不算超油）
        DEFAULT_TOLERANCE: 0.05,

        // 页面加载到云端基准后写入这里，作为未显式传 cfg 时的默认值
        cfg: { empty: 0.39, loaded: 0.5, tolerance: 0.05 },

        setConfig: function (c) {
            var src = c || {};
            this.cfg = {
                empty: util.num(src.empty) || this.DEFAULT_RATES.empty,
                loaded: util.num(src.loaded) || this.DEFAULT_RATES.loaded,
                tolerance: (src.tolerance === undefined || src.tolerance === null || !isFinite(Number(src.tolerance)))
                    ? this.DEFAULT_TOLERANCE : Math.max(0, Number(src.tolerance))
            };
            return this.cfg;
        },

        // 费用数组归一（Firebase 可能返回对象 / 稀疏数组）
        expenses: function (order) {
            var raw = order && order.expenses;
            if (!raw) return [];
            if (Array.isArray(raw)) return raw.filter(Boolean);
            if (typeof raw === 'object') {
                return Object.keys(raw).map(function (k) { return raw[k]; }).filter(Boolean);
            }
            return [];
        },

        // 一条费用里的油量(L)：优先 liters / fuelLiters / volume，其次按 金额 ÷ 单价 反推
        litersOf: function (e) {
            if (!e) return 0;
            var l = util.num(e.liters !== undefined ? e.liters
                : (e.fuelLiters !== undefined ? e.fuelLiters : e.volume));
            if (l > 0) return l;
            var price = util.num(e.unitPrice);
            var amt = util.num(e.amount);
            return (price > 0 && amt > 0) ? amt / price : 0;
        },

        isFuelExpense: function (e) {
            if (!e) return false;
            if (e.isFuel === true) return true;
            if (this.litersOf(e) > 0) return true;
            return /fuel|diesel|petrol|燃油|加油|油料|汽油|柴油/i
                .test(String(e.name || e.type || e.category || ''));
        },

        kmOf: function (order) {
            var o = order || {};
            return util.num(o.emptyKm) + util.num(o.loadedKm);
        },

        // 单位油耗：订单自带优先（派车单当时填的），否则用云端基准 / 默认值
        ratesOf: function (order, cfg) {
            var o = order || {};
            var c = cfg || this.cfg || {};
            var e = util.num(o.emptyFuelRate), l = util.num(o.loadedFuelRate);
            var tol = Number(c.tolerance);
            if (!isFinite(tol) || tol < 0) tol = this.DEFAULT_TOLERANCE;
            return {
                empty: e > 0 ? e : (util.num(c.empty) || this.DEFAULT_RATES.empty),
                loaded: l > 0 ? l : (util.num(c.loaded) || this.DEFAULT_RATES.loaded),
                tolerance: tol
            };
        },

        // 基准油量：空车里程 × 空车单耗 + 重车里程 × 重车单耗
        standardLiters: function (order, cfg) {
            var o = order || {};
            var r = this.ratesOf(o, cfg);
            return util.num(o.emptyKm) * r.empty + util.num(o.loadedKm) * r.loaded;
        },

        // 预设油量：派车单填写的值；旧订单只有 fuelTotal（口径相同）
        presetLiters: function (order, cfg) {
            var o = order || {};
            var p = (o.fuelPreset !== undefined && o.fuelPreset !== null)
                ? util.num(o.fuelPreset) : util.num(o.fuelTotal);
            if (p > 0) return p;
            return this.standardLiters(o, cfg);
        },

        // 额外油量：OA 审批通过的燃油费用油量之和
        extraLiters: function (order) {
            var self = this;
            return this.expenses(order).reduce(function (s, e) {
                return s + (self.isFuelExpense(e) ? self.litersOf(e) : 0);
            }, 0);
        },

        // 汇总：{ presetL, extraL, standardL, actualL, over, overL, ... }
        summary: function (order, cfg) {
            var o = order || {};
            var r = this.ratesOf(o, cfg);
            var emptyKm = util.num(o.emptyKm), loadedKm = util.num(o.loadedKm);
            var km = emptyKm + loadedKm;
            var standard = this.standardLiters(o, cfg);
            var preset = this.presetLiters(o, cfg);
            var extra = this.extraLiters(o);
            var actual = preset + extra;
            var limit = standard * (1 + r.tolerance);
            var hasBaseline = standard > 0 || preset > 0;
            var over = hasBaseline && actual > limit + 1e-6;
            return {
                emptyKm: emptyKm,
                loadedKm: loadedKm,
                km: km,
                emptyRate: r.empty,
                loadedRate: r.loaded,
                tolerance: r.tolerance,
                standardL: standard,
                presetL: preset,
                extraL: extra,
                actualL: actual,
                limitL: limit,
                hasBaseline: hasBaseline,
                over: over,
                overL: over ? actual - standard : 0,
                overPct: standard > 0 ? (actual - standard) / standard : 0,
                stdPerKm: km > 0 ? standard / km : 0,
                actualPerKm: km > 0 ? actual / km : 0
            };
        },

        // 是否燃油类费用（供 OA 明细 / 动态监控展示）
        isFuelName: function (name) {
            return /fuel|diesel|petrol|燃油|加油|油料|汽油|柴油/i.test(String(name || ''));
        }
    };

    /* ------------------------------------------------------------------
       4. 车辆位置
       ------------------------------------------------------------------
       数据：tms/orders/{id}/location = { lat, lng, acc, at, speed, heading, by }
       司机端 watchPosition 上报，动态监控端按 at 显示"位置 + 更新时间"。
    */
    var geo = TMS.geo = {
        // 浏览器是否支持定位（file:// 或 http 非 localhost 会被浏览器禁用）
        available: function () {
            return !!(global.navigator && global.navigator.geolocation) && global.isSecureContext !== false;
        },

        // 统一成 { lat, lng, acc, at, speed, heading, by }；无效返回 null
        parse: function (raw) {
            if (!raw) return null;
            var lat = Number(raw.lat !== undefined ? raw.lat : raw.latitude);
            var lng = Number(raw.lng !== undefined ? raw.lng : raw.longitude);
            if (!isFinite(lat) || !isFinite(lng) || (lat === 0 && lng === 0)) return null;
            return {
                lat: lat,
                lng: lng,
                acc: Number(raw.acc || raw.accuracy) || 0,
                at: Number(raw.at || raw.updatedAt) || 0,
                speed: raw.speed === undefined || raw.speed === null ? null : Number(raw.speed),
                heading: raw.heading === undefined || raw.heading === null ? null : Number(raw.heading),
                by: raw.by || ''
            };
        },

        fmt: function (lat, lng, digits) {
            var d = digits === undefined ? 5 : digits;
            return Number(lat).toFixed(d) + ', ' + Number(lng).toFixed(d);
        },

        mapUrl: function (lat, lng) {
            return 'https://www.google.com/maps/search/?api=1&query=' + Number(lat) + ',' + Number(lng);
        },

        // 距今多少分钟（向下取整），无效时间返回 null
        minutesAgo: function (ts) {
            var t = Number(ts);
            if (!t) return null;
            var m = Math.floor((Date.now() - t) / 60000);
            return m < 0 ? 0 : m;
        },

        // 两点距离（米），用于"移动超过阈值才上报"，避免静止时刷库
        distance: function (a, b) {
            if (!a || !b) return Infinity;
            var R = 6371000, rad = Math.PI / 180;
            var dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
            var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
            return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
        }
    };

    /* ------------------------------------------------------------------
       4.5 设备码 / 考勤地理围栏
       ------------------------------------------------------------------
       设备码（TMS.device）：
         司机端链接锁定用。首次打开链接时生成并持久化在 localStorage，
         "一个设备一个码"；服务端把订单与首次打开的设备码绑定，之后只有
         同一设备码能打开。清浏览器数据会生成新码，需要管理员在
         「动态监控 → 设备绑定」里重置。

       地理围栏（TMS.geofence）：
         考勤打卡不再写死坐标，改由管理员配置多个定位点（每个点独立
         半径，单位米）。员工打卡时按"任一启用定位点半径内"判定。
    */
    var DEVICE_KEY = 'tms_device_code_v1';

    var device = TMS.device = {
        KEY: DEVICE_KEY,

        // 32 位十六进制随机码；crypto 不可用时退回时间戳 + Math.random
        makeCode: function () {
            var hex = '';
            var c = global.crypto || global.msCrypto;
            if (c && typeof c.getRandomValues === 'function') {
                var buf = new Uint8Array(16);
                c.getRandomValues(buf);
                for (var i = 0; i < buf.length; i++) hex += ('0' + buf[i].toString(16)).slice(-2);
            } else {
                for (var j = 0; j < 4; j++) {
                    hex += ('00000000' + Math.floor(Math.random() * 0xffffffff).toString(16)).slice(-8);
                }
            }
            return 'DV-' + hex.toUpperCase();
        },

        // 读取或生成并持久化；storage 可注入（单测用）
        ensure: function (storage) {
            var st = storage;
            if (st === undefined) {
                try { st = global.localStorage; } catch (e) { st = null; }
            }
            if (!st) return this.makeCode();
            var code = '';
            try { code = String(st.getItem(DEVICE_KEY) || '').trim(); } catch (e) { code = ''; }
            if (!/^[A-Za-z0-9-]{8,128}$/.test(code)) {
                code = this.makeCode();
                try { st.setItem(DEVICE_KEY, code); } catch (e) { /* 隐私模式：仅本次会话有效 */ }
            }
            return code;
        },

        // 展示用短码，便于管理员比对又不方便被人抄走完整码
        short: function (code) {
            var s = String(code || '');
            if (!s) return '—';
            return s.length <= 14 ? s : s.slice(0, 12) + '…';
        },

        // 设备描述（给管理员看是哪台手机）：机型 / 系统 / 浏览器
        label: function (ua) {
            var s = String(ua === undefined ? ((global.navigator && global.navigator.userAgent) || '') : ua);
            var os = /Android/i.test(s) ? 'Android'
                : /iPhone|iPad|iPod/i.test(s) ? 'iOS'
                    : /Windows/i.test(s) ? 'Windows'
                        : /Mac OS X|Macintosh/i.test(s) ? 'macOS'
                            : /Linux/i.test(s) ? 'Linux' : 'Unknown OS';
            var browser = /Edg\//i.test(s) ? 'Edge'
                : /OPR\/|Opera/i.test(s) ? 'Opera'
                    : /Firefox\//i.test(s) ? 'Firefox'
                        : /Chrome\//i.test(s) ? 'Chrome'
                            : /Safari\//i.test(s) ? 'Safari' : 'Browser';
            var m = /Android[^;]*;\s*([^;)]+)/i.exec(s) || /\((iPhone|iPad)[^)]*\)/i.exec(s);
            var model = m ? String(m[1]).replace(/\s+Build.*$/i, '').trim() : '';
            return (model ? model + ' · ' : '') + os + ' · ' + browser;
        }
    };

    var geofence = TMS.geofence = {
        // 兼容 {id:{...}} / [{...}] 两种来源，过滤无效与停用点
        list: function (raw, onlyActive) {
            var arr;
            if (!raw) arr = [];
            else if (Array.isArray(raw)) arr = raw.slice();
            else arr = Object.keys(raw).map(function (k) {
                var x = raw[k];
                if (!x || typeof x !== 'object') return null;
                if (!x.id) x = Object.assign({}, x, { id: k });
                return x;
            });

            return arr.filter(function (p) {
                if (!p || p.lat === undefined || p.lng === undefined) return false;
                var lat = Number(p.lat), lng = Number(p.lng);
                if (!isFinite(lat) || !isFinite(lng)) return false;
                if (lat === 0 && lng === 0) return false;
                return onlyActive === false || p.active !== false;
            }).map(function (p) {
                var r = Number(p.radius || p.radiusM || p.radius_m || 200);
                return {
                    id: String(p.id || ''),
                    name: String(p.name || 'Attendance Point'),
                    lat: Number(p.lat),
                    lng: Number(p.lng),
                    radius: isFinite(r) && r > 0 ? Math.max(10, r) : 200,
                    active: p.active !== false
                };
            });
        },

        distance: function (lat1, lng1, lat2, lng2) {
            return TMS.geo.distance({ lat: Number(lat1), lng: Number(lng1) }, { lat: Number(lat2), lng: Number(lng2) });
        },

        /* 判定当前坐标是否可打卡：
           { configured, inside, location, distance, allowed, count }
           configured=false 表示管理员还没设置任何启用定位点。 */
        evaluate: function (raw, lat, lng) {
            var list = this.list(raw, true);
            if (!isFinite(Number(lat)) || !isFinite(Number(lng))) {
                return { configured: list.length > 0, inside: false, location: null, distance: null, allowed: null, checked: false, count: list.length };
            }
            if (!list.length) {
                return { configured: false, inside: false, location: null, distance: null, allowed: null, checked: true, count: 0 };
            }

            var best = null;
            list.forEach(function (p) {
                p._d = TMS.geofence.distance(lat, lng, p.lat, p.lng);
                if (!best || p._d < best._d) best = p;
            });

            var nearestInside = null;
            list.forEach(function (p) {
                if (p._d <= p.radius && (!nearestInside || p._d < nearestInside._d)) nearestInside = p;
            });

            var hit = nearestInside || best;
            return {
                configured: true,
                inside: !!nearestInside,
                location: hit,
                distance: hit._d,
                allowed: hit.radius,
                checked: true,
                count: list.length
            };
        },

        fmtDistance: function (m) {
            var n = Number(m);
            if (!isFinite(n)) return '—';
            return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + ' km' : Math.round(n) + ' m';
        }
    };

    /* ------------------------------------------------------------------
       5. 审计日志
       ------------------------------------------------------------------
       数据：tms/audit_logs/{pushKey} = { at, by, role, action, target, detail, before, after }
       页面负责注册写库函数（各页 SDK 不同）：
         TMS.audit.bind(function(payload){ return push(ref(db,'tms/audit_logs'), payload); });
    */
    var writer = null;

    var audit = TMS.audit = {
        bind: function (fn) { writer = fn; },

        build: function (action, target, detail, extra) {
            var payload = {
                at: Date.now(),
                by: session.name() || session.role(),
                role: session.role(),
                action: action || '',
                target: target || '',
                detail: detail === undefined || detail === null ? '' : String(detail)
            };
            if (extra && typeof extra === 'object') {
                Object.keys(extra).forEach(function (k) {
                    if (payload[k] === undefined) payload[k] = extra[k];
                });
            }
            return payload;
        },

        log: function (action, target, detail, extra) {
            var payload = this.build(action, target, detail, extra);
            try {
                if (writer) {
                    var p = writer(payload);
                    if (p && p.catch) p.catch(function (e) { console.warn('[audit] 写入失败', e); });
                } else {
                    console.info('[audit]', payload);
                }
            } catch (e) {
                console.warn('[audit] 写入异常', e);
            }
            return payload;
        }
    };

/* ------------------------------------------------------------------
   6. 数据路径 / 位置读写 / 订单号 / 归档
   ------------------------------------------------------------------
   背景与约定：
   - 高频 GPS 上报原本写在 tms/orders/{id}/location，任何一次上报都会让
     所有监听 tms/orders 根节点的页面收到回调并重建整份快照。
     现改为写 tms/order_locations/{id}（与订单同 key、独立节点），
     订单树只在业务状态变化时更新。
   - 历史订单的 location 字段不迁移：读取时"新节点优先、旧字段回落"。
   - 归档必须一次多路径原子 update，避免 set + remove 中途失败造成
     订单重复或丢失，并同步回写派车单状态、清理位置节点。
   ------------------------------------------------------------------ */
var PATHS = TMS.paths = {
    ORDERS: 'tms/orders',
    COMPLETED: 'tms/completed_orders',
    DISPATCH: 'tms/dispatch',
    LOCATIONS: 'tms/order_locations'
};

var loc = TMS.loc = {
    path: function (orderId) {
        return PATHS.LOCATIONS + '/' + orderId;
    },

    // order 可来自订单快照（带 _id）或单条监听（带 orderId）
    keyOf: function (order) {
        if (!order) return '';
        return String(order._id || order.orderId || '');
    },

    // 新位置节点优先，取不到时回落订单内旧字段（兼容历史数据）
    of: function (order, map) {
        var key = this.keyOf(order);
        var fresh = map && key ? map[key] : null;
        return geo.parse(fresh) || geo.parse(order && order.location);
    }
};

var orders = TMS.orders = {
    // 本地时区生成订单号：SRZM<YYYYMMDD>-<HHMMSS>-<4位36进制随机>
    // 不使用 toISOString()，避免 UTC 把当地凌晨记到前一天。
    genId: function (now) {
        var d = new Date(Number(now) || Date.now());
        var day = util.ymd(d.getTime()).replace(/-/g, '');
        var hms = [d.getHours(), d.getMinutes(), d.getSeconds()]
            .map(function (n) { return String(n).padStart(2, '0'); }).join('');
        var rnd = Math.floor(Math.random() * 1679616).toString(36)
            .padStart(4, '0').toUpperCase();
        return 'SRZM' + day + '-' + hms + '-' + rnd;
    },

    // 从派车单表里反查关联派车单（兜底，订单自带 relDispatchId 时优先用）
    findDispatchId: function (dispatchMap, orderId) {
        var keys = Object.keys(dispatchMap || {});
        for (var i = 0; i < keys.length; i++) {
            var d = dispatchMap[keys[i]] || {};
            if (d.confirmedOrderId === orderId) return keys[i];
        }
        return '';
    },

    /* 构造一次原子归档的 update 载荷（纯函数，便于单测）。
       o = { orderId, order, updates, status, archivedAt, dispatchMap }
       返回对象交给 update(ref(db), payload) 一次写入：
         tms/completed_orders/{id}  归档快照
         tms/orders/{id}            null（删除）
         tms/order_locations/{id}   null（清理位置，避免孤儿节点）
         tms/dispatch/{did}/status 'completed'（若可定位到派车单）
    */
    archivePayload: function (o) {
        var cfg = o || {};
        var orderId = String(cfg.orderId || '');
        if (!orderId) return {};
        var order = cfg.order || {};
        var updates = cfg.updates || {};
        var archivedAt = cfg.archivedAt || order.archivedAt || Date.now();
        var dispatchId = String(order.relDispatchId || '') ||
            this.findDispatchId(cfg.dispatchMap, orderId);

        var snapshot = Object.assign({}, order, updates, {
            archivedAt: archivedAt,
            status: cfg.status || updates.status || order.status || 'Completed'
        });
        delete snapshot.location; // 位置是易失数据，归档快照不再内嵌

        var payload = {};
        payload[PATHS.COMPLETED + '/' + orderId] = snapshot;
        payload[PATHS.ORDERS + '/' + orderId] = null;
        payload[PATHS.LOCATIONS + '/' + orderId] = null;
        if (dispatchId) {
            payload[PATHS.DISPATCH + '/' + dispatchId + '/status'] = 'completed';
        }
        return payload;
    }
};

})(window);
