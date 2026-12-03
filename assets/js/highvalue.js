/* ==========================================================================
   高价值配件电子档案 / High-value Parts Registry
   轮胎胎位图 + 编码登记 + 修改留痕；电瓶 / 火花塞为轻量单编码档案。

   设计要点：
   1. 本文件只负责 UI 与业务规则，数据读写全部走 mount() 传入的 store，
      生产页用 Firebase，测试页用 localStorage，逻辑完全同一套。
   2. 每个配件记录统一为：
      { code, firstAt, updatedAt, by, history:[{at,by,from,to,note}] }
      firstAt 为首次登记时间，updatedAt 为最近一次修改时间，history 不覆盖。
   3. 所有改动同时写入本模块的 history 与全局 audit（由 store 适配）。
   ========================================================================== */
(function (global) {
    'use strict';

    /* ------------------------------------------------------------------
       0. 基础工具
       ------------------------------------------------------------------ */
    var TMSU = (global.TMS && global.TMS.util) ? global.TMS.util : {};

    function esc(v) {
        return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    // 车牌 / 搜索词归一：忽略空格与大小写
    function norm(v) {
        return String(v === null || v === undefined ? '' : v).replace(/\s+/g, '').toUpperCase();
    }

    // 编码归一：只保留字母数字，最多 5 位，统一大写
    function codeNorm(v) {
        return String(v === null || v === undefined ? '' : v)
            .toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 5);
    }

    function isValidCode(v) {
        return /^[0-9A-Z]{5}$/.test(String(v || ''));
    }

    function ymd(ts) {
        if (TMSU.ymd) return TMSU.ymd(ts);
        var d = ts ? new Date(Number(ts)) : new Date();
        if (isNaN(d.getTime())) return '';
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function dt(ts) {
        if (TMSU.dt) return TMSU.dt(ts);
        var d = new Date(Number(ts));
        if (!ts || isNaN(d.getTime())) return '-';
        return ymd(ts) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    function timeShort(ts) {
        var d = new Date(Number(ts));
        if (!ts || isNaN(d.getTime())) return '';
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    function today() {
        return TMSU.today ? TMSU.today() : ymd(Date.now());
    }

    function csvCell(v) {
        var s = String(v === null || v === undefined ? '' : v);
        if (/^[=+\-@]/.test(s)) s = "'" + s;
        return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }

    function downloadCsv(filename, rows) {
        var csv = rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n');
        if (TMSU.download) {
            TMSU.download(filename, csv);
            return;
        }
        var blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1200);
    }

    /* ------------------------------------------------------------------
       1. 车型 / 胎位定义
       ------------------------------------------------------------------
       编码规则：轴号 + L/R + O(外)/I(内)
         - 转向轴（单胎）：1L / 1R
         - 驱动轴、挂车轴（双胎）：2LO / 2LI / 2RI / 2RO
       默认车型：6 轴 13.5 米平板半挂车（6×4 牵引车 + 3 轴挂车，22 胎）
       ------------------------------------------------------------------ */
    function mkAxle(no, kind) {
        var tires = kind === 'steer'
            ? [no + 'L', no + 'R']
            : [no + 'LO', no + 'LI', no + 'RI', no + 'RO'];
        return { no: no, kind: kind, tires: tires };
    }

    var MODELS = {
        t6: {
            id: 't6',
            short: '6轴半挂',
            name: '6轴 13.5米平板半挂车',
            desc: '6×4 牵引车（10胎）+ 3轴挂车（12胎）',
            coupler: true,
            zones: [
                {
                    id: 'tractor', name: '牵引车', sub: '6×4 · 10胎',
                    axles: [mkAxle(1, 'steer'), mkAxle(2, 'drive'), mkAxle(3, 'drive')]
                },
                {
                    id: 'trailer', name: '13.5米平板挂车', sub: '3轴 · 12胎',
                    axles: [mkAxle(4, 'trailer'), mkAxle(5, 'trailer'), mkAxle(6, 'trailer')]
                }
            ]
        },
        t8: {
            id: 't8',
            short: '前四后八',
            name: '前四后八 8×4 整车',
            desc: '双前转向轴 + 双后驱动轴（12胎）',
            coupler: false,
            zones: [
                {
                    id: 'body', name: '整车货厢 / 车架', sub: '8×4 · 12胎',
                    axles: [mkAxle(1, 'steer'), mkAxle(2, 'steer'), mkAxle(3, 'drive'), mkAxle(4, 'drive')]
                }
            ]
        },
        t5: {
            id: 't5',
            short: '5轴单驱',
            name: '5轴 13.5米平板半挂车（单驱）',
            desc: '4×2 牵引车（6胎）+ 3轴挂车（12胎）',
            coupler: true,
            zones: [
                {
                    id: 'tractor', name: '牵引车', sub: '4×2 · 6胎',
                    axles: [mkAxle(1, 'steer'), mkAxle(2, 'drive')]
                },
                {
                    id: 'trailer', name: '13.5米平板挂车', sub: '3轴 · 12胎',
                    axles: [mkAxle(3, 'trailer'), mkAxle(4, 'trailer'), mkAxle(5, 'trailer')]
                }
            ]
        }
    };

    var DEFAULT_MODEL = 't6';

    Object.keys(MODELS).forEach(function (id) {
        var m = MODELS[id];
        m.positions = [];
        m.axleCount = 0;
        m.zones.forEach(function (z) {
            z.axles.forEach(function (a) {
                m.axleCount++;
                a.tires.forEach(function (pos) {
                    m.positions.push({ pos: pos, kind: a.kind, axle: a.no, zone: z.id });
                });
            });
        });
        m.total = m.positions.length;
    });

    function modelOf(arc) {
        return MODELS[arc && arc.model] || MODELS[DEFAULT_MODEL];
    }

    function kindName(kind) {
        if (kind === 'steer') return '转向轴';
        if (kind === 'drive') return '驱动轴';
        return '挂车轴';
    }

    function kindShort(kind) {
        if (kind === 'steer') return '转向';
        if (kind === 'drive') return '驱动';
        return '挂车';
    }

    function posLabel(pos) {
        var p = String(pos || '');
        var side = p.charAt(1) === 'L' ? '左' : '右';
        if (/O$/.test(p)) return side + '外';
        if (/I$/.test(p)) return side + '内';
        return side + '前';
    }

    function infoForModel(model, pos) {
        var m = model || MODELS[DEFAULT_MODEL];
        for (var i = 0; i < m.positions.length; i++) {
            if (m.positions[i].pos === pos) return m.positions[i];
        }
        // 根据编码推断，兼容切换车型后遗留的胎位
        var no = parseInt(String(pos).replace(/[^0-9]/g, ''), 10) || 0;
        if (/O$|I$/.test(pos)) return { pos: pos, kind: 'drive', axle: no, zone: '' };
        return { pos: pos, kind: 'steer', axle: no, zone: '' };
    }

    /* ------------------------------------------------------------------
       2. 配件类型
       ------------------------------------------------------------------ */
    var PART_ORDER = ['tire', 'battery', 'plug'];

    var PARTS = {
        tire: {
            key: 'tire', name: '轮胎', en: 'Tires', icon: 'bi-circle',
            short: '按胎位建立编码档案'
        },
        battery: {
            key: 'battery', name: '电瓶', en: 'Batteries', icon: 'bi-battery-charging',
            short: '一车一码，换件留痕'
        },
        plug: {
            key: 'plug', name: '火花塞', en: 'Spark Plugs', icon: 'bi-lightning-charge',
            short: '一车一码，换件留痕'
        }
    };

    /* ------------------------------------------------------------------
       3. 记录读取 / 历史归一
       ------------------------------------------------------------------ */
    function historyOf(rec) {
        if (!rec) return [];
        var raw = rec.history;
        var arr = [];
        if (Array.isArray(raw)) arr = raw.slice();
        else if (raw && typeof raw === 'object') {
            arr = Object.keys(raw).sort(function (a, b) { return Number(a) - Number(b); })
                .map(function (k) { return raw[k]; });
        }
        return arr.filter(function (x) { return x && typeof x === 'object'; })
            .map(function (x) {
                return {
                    at: Number(x.at) || 0,
                    by: x.by || '',
                    from: x.from ? codeNorm(x.from) : '',
                    to: x.to ? codeNorm(x.to) : '',
                    note: x.note || ''
                };
            })
            .sort(function (a, b) { return a.at - b.at; });
    }

    function firstAtOf(rec) {
        if (!rec) return 0;
        var h = historyOf(rec);
        return Number(rec.firstAt) || Number(rec.at) || (h[0] && h[0].at) || 0;
    }

    function updatedAtOf(rec) {
        if (!rec) return 0;
        var h = historyOf(rec);
        return Number(rec.updatedAt) || Number(rec.at) || (h[h.length - 1] && h[h.length - 1].at) || 0;
    }

    function byOf(rec) {
        if (!rec) return '';
        if (rec.by) return rec.by;
        var h = historyOf(rec);
        return (h[h.length - 1] && h[h.length - 1].by) || '';
    }

    function makeRecord(old, code, note, user, now) {
        var history = historyOf(old);
        if (old && old.code && !history.length) {
            history.push({
                at: firstAtOf(old) || now, by: byOf(old) || '—',
                from: '', to: codeNorm(old.code), note: '历史登记'
            });
        }
        var from = old && old.code ? codeNorm(old.code) : '';
        history.push({ at: now, by: user, from: from, to: code, note: note || '' });
        return {
            code: code,
            firstAt: firstAtOf(old) || now,
            updatedAt: now,
            by: user,
            history: history
        };
    }

    /* ------------------------------------------------------------------
       4. 状态
       ------------------------------------------------------------------ */
    var state = null;
    var overlays = [];
    var escBound = false;

    function ensureArc(key) {
        var arc = state.archive[key];
        if (!arc || typeof arc !== 'object') {
            arc = state.archive[key] = {};
        }
        if (!arc.tires || typeof arc.tires !== 'object' || Array.isArray(arc.tires)) {
            arc.tires = {};
        }
        return arc;
    }

    function plateOf(key) {
        var v = state.vehicles[key] || {};
        return v.head || '未命名车辆';
    }

    function trailerOf(key) {
        var v = state.vehicles[key] || {};
        return v.trailer || '';
    }

    function tireRec(key, pos) {
        var arc = state.archive[key] || {};
        var tires = arc.tires || {};
        return tires[pos] || null;
    }

    function simpleRec(key, part) {
        var arc = state.archive[key] || {};
        var rec = arc[part];
        return (rec && typeof rec === 'object' && rec.code) ? rec : null;
    }

    function countTiresForModel(arc, model) {
        var tires = (arc && arc.tires) || {};
        var n = 0;
        model.positions.forEach(function (p) {
            if (tires[p.pos] && tires[p.pos].code) n++;
        });
        return n;
    }

    function countAllTires(arc) {
        var tires = (arc && arc.tires) || {};
        return Object.keys(tires).filter(function (p) { return tires[p] && tires[p].code; }).length;
    }

    function latestTireAt(arc) {
        var tires = (arc && arc.tires) || {};
        var latest = 0;
        Object.keys(tires).forEach(function (p) {
            latest = Math.max(latest, updatedAtOf(tires[p]));
        });
        return latest;
    }

    function latestTireAtForModel(arc, model) {
        var tires = (arc && arc.tires) || {};
        var latest = 0;
        model.positions.forEach(function (p) {
            if (tires[p.pos]) latest = Math.max(latest, updatedAtOf(tires[p.pos]));
        });
        return latest;
    }

    /* ------------------------------------------------------------------
       5. 外壳
       ------------------------------------------------------------------ */
    function shellHtml() {
        return '' +
            '<div class="hv-banner">' +
                '<div class="hv-banner-icon"><i class="bi bi-shield-lock"></i></div>' +
                '<div class="hv-banner-text">' +
                    '<b id="hvBannerTitle">一车一档 · 一胎一码</b>' +
                    '<span id="hvBannerDesc">登记轮胎 / 电瓶 / 火花塞的后五位编码。换件、调位后更新，系统保留每次修改的日期与操作人，防止旧件冒充。</span>' +
                '</div>' +
                '<div class="hv-banner-tip" id="hvBannerTip"><i class="bi bi-info-circle"></i> 编码规则：轴号 + L/R + O(外)/I(内)</div>' +
            '</div>' +
            '<div class="hv-tabs" id="hvTabs" role="tablist">' +
                PART_ORDER.map(function (part) {
                    var p = PARTS[part];
                    return '<button type="button" class="hv-tab' + (part === 'tire' ? ' active' : '') + '" data-part="' + part + '" role="tab">' +
                        '<span class="hv-tab-icon"><i class="bi ' + p.icon + '"></i></span>' +
                        '<span class="hv-tab-main"><b>' + p.name + '</b><small>' + p.en + '</small></span>' +
                        '<span class="hv-tab-count" data-part-count="' + part + '">—</span>' +
                    '</button>';
                }).join('') +
            '</div>' +
            '<div class="hv-kpis" id="hvKpis"></div>' +
            '<div class="hv-toolbar">' +
                '<div class="hv-search"><i class="bi bi-search"></i>' +
                    '<input id="hvSearch" type="search" placeholder="搜索车牌号 / 挂车号" autocomplete="off">' +
                '</div>' +
                '<div class="hv-filter-group" id="hvFilters">' +
                    '<button type="button" class="hv-chip active" data-status="all">全部</button>' +
                    '<button type="button" class="hv-chip" data-status="done">已建档</button>' +
                    '<button type="button" class="hv-chip" data-status="todo">待建档</button>' +
                '</div>' +
                '<div class="hv-toolbar-spacer"></div>' +
                '<button type="button" class="btn btn-outline" id="hvExportAll"><i class="bi bi-download"></i> 导出总表</button>' +
            '</div>' +
            '<div class="hv-grid" id="hvGrid">' +
                '<div class="hv-empty"><i class="bi bi-hourglass-split"></i><b>正在读取车辆档案…</b><span>请稍候</span></div>' +
            '</div>';
    }

    function bindShell() {
        var el = state.el;

        var tabs = el.querySelector('#hvTabs');
        if (tabs) {
            tabs.addEventListener('click', function (e) {
                var btn = e.target.closest('[data-part]');
                if (btn) setPart(btn.getAttribute('data-part'));
            });
        }

        var filters = el.querySelector('#hvFilters');
        if (filters) {
            filters.addEventListener('click', function (e) {
                var btn = e.target.closest('[data-status]');
                if (!btn) return;
                state.status = btn.getAttribute('data-status');
                filters.querySelectorAll('[data-status]').forEach(function (b) {
                    b.classList.toggle('active', b === btn);
                });
                renderGrid();
            });
        }

        var search = el.querySelector('#hvSearch');
        if (search) {
            search.addEventListener('input', function () {
                state.search = search.value;
                renderGrid();
            });
        }

        var exportAll = el.querySelector('#hvExportAll');
        if (exportAll) {
            exportAll.addEventListener('click', function () { exportAllRows(state.part); });
        }

        var grid = el.querySelector('#hvGrid');
        if (grid) {
            grid.addEventListener('click', function (e) {
                var card = e.target.closest('[data-vehicle]');
                if (!card) return;
                openPartModal(card.getAttribute('data-vehicle'));
            });
        }
    }

    /* ------------------------------------------------------------------
       6. 渲染：页签 / KPI / 车辆列表
       ------------------------------------------------------------------ */
    function vehicleRowsRaw() {
        return Object.keys(state.vehicles).map(function (key) {
            var v = state.vehicles[key] || {};
            var arc = state.archive[key] || {};
            return {
                key: key,
                plate: v.head || '未命名车辆',
                trailer: v.trailer || '',
                arc: arc
            };
        }).sort(function (a, b) {
            return String(a.plate).localeCompare(String(b.plate), 'zh-Hans-CN', { numeric: true });
        });
    }

    function partStats(part) {
        var rows = vehicleRowsRaw();
        var total = 0, done = 0, doneVehicles = 0, latest = 0;

        rows.forEach(function (row) {
            var arc = row.arc;
            if (part === 'tire') {
                var m = modelOf(arc);
                total += m.total;
                var d = countTiresForModel(arc, m);
                done += d;
                if (d > 0) doneVehicles++;
                latest = Math.max(latest, latestTireAtForModel(arc, m));
            } else {
                total++;
                var rec = simpleRec(row.key, part);
                if (rec) {
                    done++;
                    doneVehicles++;
                    latest = Math.max(latest, updatedAtOf(rec));
                }
            }
        });

        return {
            vehicles: rows.length,
            total: total,
            done: done,
            doneVehicles: doneVehicles,
            latest: latest
        };
    }

    function renderTabs() {
        var counts = {};
        PART_ORDER.forEach(function (p) { counts[p] = partStats(p); });

        state.el.querySelectorAll('[data-part]').forEach(function (btn) {
            var part = btn.getAttribute('data-part');
            btn.classList.toggle('active', part === state.part);
            btn.setAttribute('aria-selected', part === state.part ? 'true' : 'false');
            var c = btn.querySelector('[data-part-count]');
            if (c) c.textContent = counts[part].doneVehicles + '/' + counts[part].vehicles;
        });
    }

    function kpiHtml(icon, label, value, unit, extraClass) {
        return '<div class="hv-kpi ' + (extraClass || '') + '">' +
            '<div class="hv-kpi-icon"><i class="bi ' + icon + '"></i></div>' +
            '<div class="hv-kpi-body"><span>' + esc(label) + '</span>' +
            '<div class="hv-kpi-value"><b>' + value + '</b>' +
            (unit ? '<small>' + esc(unit) + '</small>' : '') +
            '</div></div></div>';
    }

    function renderKpis() {
        var box = state.el.querySelector('#hvKpis');
        if (!box) return;
        var s = partStats(state.part);
        var html = '';

        if (state.part === 'tire') {
            var pct = s.total ? Math.round(s.done / s.total * 100) : 0;
            html += kpiHtml('bi-truck', '车辆总数', s.vehicles, '台');
            html += kpiHtml('bi-clipboard-check', '已建档车辆', s.doneVehicles, '台');
            html += kpiHtml('bi-circle-square', '胎位覆盖', s.done + ' / ' + s.total, pct + '%');
            html += kpiHtml('bi-clock-history', '最近更新',
                s.latest ? ymd(s.latest) : '—', s.latest ? timeShort(s.latest) : '', 'hv-kpi--date');
        } else {
            html += kpiHtml('bi-truck', '车辆总数', s.vehicles, '台');
            html += kpiHtml('bi-clipboard-check', '已登记', s.done, '台');
            html += kpiHtml('bi-exclamation-circle', '待登记', s.vehicles - s.done, '台');
            html += kpiHtml('bi-clock-history', '最近更新',
                s.latest ? ymd(s.latest) : '—', s.latest ? timeShort(s.latest) : '', 'hv-kpi--date');
        }

        box.innerHTML = html;
    }

    function filteredRows() {
        var q = norm(state.search);
        return vehicleRowsRaw().filter(function (row) {
            if (q) {
                if (norm(row.plate).indexOf(q) < 0 && norm(row.trailer).indexOf(q) < 0) return false;
            }
            var done;
            if (state.part === 'tire') {
                done = countTiresForModel(row.arc, modelOf(row.arc)) > 0;
            } else {
                done = !!simpleRec(row.key, state.part);
            }
            if (state.status === 'done' && !done) return false;
            if (state.status === 'todo' && done) return false;
            return true;
        });
    }

    function tireCardHtml(row) {
        var m = modelOf(row.arc);
        var done = countTiresForModel(row.arc, m);
        var pct = m.total ? Math.round(done / m.total * 100) : 0;
        var latest = latestTireAtForModel(row.arc, m);
        var lastTxt = latest ? '最近更新 ' + ymd(latest) : '尚未建档';

        return '<button type="button" class="hv-vehicle" data-vehicle="' + esc(row.key) + '">' +
            '<div class="hv-vehicle-top">' +
                '<span class="hv-plate"><i class="bi bi-truck-front"></i><span>' + esc(row.plate) + '</span></span>' +
                '<span class="hv-model-tag">' + esc(m.short) + '</span>' +
            '</div>' +
            '<div class="hv-vehicle-sub"><i class="bi bi-link-45deg"></i>' +
                (row.trailer ? '挂车 ' + esc(row.trailer) : '未登记挂车') + ' · ' + esc(m.desc) +
            '</div>' +
            '<div class="hv-progress' + (pct === 100 ? ' is-full' : '') + '"><span style="width:' + pct + '%"></span></div>' +
            '<div class="hv-progress-meta"><span><b>' + done + '</b> / ' + m.total + ' 胎位已建档</span><span>' + pct + '%</span></div>' +
            '<div class="hv-card-foot"><span>' + lastTxt + '</span>' +
                '<span class="hv-open">进入档案 <i class="bi bi-arrow-right"></i></span>' +
            '</div>' +
        '</button>';
    }

    function simpleCardHtml(row, part) {
        var rec = simpleRec(row.key, part);
        var m = modelOf(row.arc);
        var latest = rec ? updatedAtOf(rec) : 0;

        return '<button type="button" class="hv-vehicle" data-vehicle="' + esc(row.key) + '">' +
            '<div class="hv-vehicle-top">' +
                '<span class="hv-plate"><i class="bi bi-truck-front"></i><span>' + esc(row.plate) + '</span></span>' +
                '<span class="hv-model-tag">' + esc(m.short) + '</span>' +
            '</div>' +
            '<div class="hv-vehicle-sub"><i class="bi bi-link-45deg"></i>' +
                (row.trailer ? '挂车 ' + esc(row.trailer) : '未登记挂车') +
            '</div>' +
            '<div class="hv-card-code' + (rec ? '' : ' is-empty') + '">' +
                '<span class="hv-label">' + PARTS[part].name + '后五位</span>' +
                '<span class="hv-code-text">' + (rec ? esc(rec.code) : '未登记') + '</span>' +
                '<span class="hv-state ' + (rec ? 'is-ok' : 'is-missing') + '">' + (rec ? '已建档' : '待建档') + '</span>' +
            '</div>' +
            '<div class="hv-card-foot"><span>' + (latest ? '最近更新 ' + ymd(latest) : '尚未建档') + '</span>' +
                '<span class="hv-open">' + (rec ? '查看档案' : '立即登记') + ' <i class="bi bi-arrow-right"></i></span>' +
            '</div>' +
        '</button>';
    }

    function renderGrid() {
        var grid = state.el.querySelector('#hvGrid');
        if (!grid) return;
        var rows = filteredRows();
        var allCount = vehicleRowsRaw().length;

        if (!allCount) {
            grid.innerHTML = '<div class="hv-empty">' +
                '<i class="bi bi-truck"></i><b>车辆档案中还没有车辆</b>' +
                '<span>请先到 <a href="vehicles.html">车辆档案</a> 添加车头号，再回来建立配件档案。</span>' +
            '</div>';
            return;
        }

        if (!rows.length) {
            grid.innerHTML = '<div class="hv-empty">' +
                '<i class="bi bi-search"></i><b>没有匹配的车辆</b>' +
                '<span>换个车牌关键词，或把筛选切回「全部」。</span>' +
            '</div>';
            return;
        }

        grid.innerHTML = rows.map(function (row) {
            return state.part === 'tire' ? tireCardHtml(row) : simpleCardHtml(row, state.part);
        }).join('');
    }

    function updateBanner() {
        var title = state.el.querySelector('#hvBannerTitle');
        var desc = state.el.querySelector('#hvBannerDesc');
        var tip = state.el.querySelector('#hvBannerTip');
        if (!title || !desc || !tip) return;

        if (state.part === 'tire') {
            title.textContent = '一车一档 · 一胎一码';
            desc.textContent = '登记轮胎后五位编码。换胎、补胎或调位后更新，系统保留每次修改的日期与操作人，防止旧件冒充。';
            tip.innerHTML = '<i class="bi bi-info-circle"></i> 编码规则：轴号 + L/R + O(外)/I(内)';
        } else if (state.part === 'battery') {
            title.textContent = '一车一档 · 一电一码';
            desc.textContent = '登记每台车电瓶的后五位编码。更换后更新，旧编码、更换日期与操作人都会完整保留。';
            tip.innerHTML = '<i class="bi bi-info-circle"></i> 一车一码 · 换件留痕';
        } else {
            title.textContent = '一车一档 · 一塞一码';
            desc.textContent = '登记每台车火花塞的后五位编码。保养更换后更新，历史记录可随时追溯。';
            tip.innerHTML = '<i class="bi bi-info-circle"></i> 一车一码 · 换件留痕';
        }
    }

    function renderAll() {
        if (!state || !state.started) return;
        updateBanner();
        renderTabs();
        renderKpis();
        renderGrid();
    }

    function setPart(part) {
        if (!PARTS[part] || state.part === part) return;
        state.part = part;
        state.status = 'all';
        state.search = '';
        var search = state.el.querySelector('#hvSearch');
        if (search) search.value = '';
        var filters = state.el.querySelector('#hvFilters');
        if (filters) {
            filters.querySelectorAll('[data-status]').forEach(function (b) {
                b.classList.toggle('active', b.getAttribute('data-status') === 'all');
            });
        }
        renderAll();
    }

    /* ------------------------------------------------------------------
       7. 弹窗 / toast / 确认
       ------------------------------------------------------------------ */
    function openOverlay(dialogHtml, opts) {
        opts = opts || {};
        var ov = document.createElement('div');
        ov.className = 'hv-overlay';
        ov.innerHTML = dialogHtml;
        ov.style.zIndex = String(9000 + overlays.length);
        document.body.appendChild(ov);
        document.body.classList.add('hv-lock');

        var entry = { el: ov, opts: opts, closed: false, onClose: null };
        overlays.push(entry);

        if (!opts.noBackdrop) {
            ov.addEventListener('mousedown', function (e) {
                if (e.target === ov) closeOverlay(entry);
            });
        }

        ov.querySelectorAll('[data-hv-close]').forEach(function (btn) {
            btn.addEventListener('click', function () { closeOverlay(entry); });
        });

        var focusEl = ov.querySelector('[autofocus]');
        if (focusEl) setTimeout(function () { try { focusEl.focus(); } catch (e) { } }, 60);

        return entry;
    }

    // 弹窗内容后续重绘时，重新绑定关闭按钮
    function bindClose(entry) {
        if (!entry || !entry.el) return;
        entry.el.querySelectorAll('[data-hv-close]').forEach(function (btn) {
            if (btn.getAttribute('data-hv-close-bound') === '1') return;
            btn.setAttribute('data-hv-close-bound', '1');
            btn.addEventListener('click', function () { closeOverlay(entry); });
        });
    }

    function closeOverlay(entry) {
        if (!entry || entry.closed) return;
        entry.closed = true;
        var i = overlays.indexOf(entry);
        if (i >= 0) overlays.splice(i, 1);
        entry.el.remove();
        if (!overlays.length) document.body.classList.remove('hv-lock');
        if (typeof entry.onClose === 'function') {
            var fn = entry.onClose;
            entry.onClose = null;
            try { fn(); } catch (e) { }
        }
    }

    function bindEscapeOnce() {
        if (escBound) return;
        escBound = true;
        document.addEventListener('keydown', function (e) {
            if (e.key !== 'Escape' || !overlays.length) return;
            closeOverlay(overlays[overlays.length - 1]);
        });
    }

    function toast(msg, type) {
        var box = document.querySelector('.hv-toasts');
        if (!box) {
            box = document.createElement('div');
            box.className = 'hv-toasts';
            document.body.appendChild(box);
        }
        var el = document.createElement('div');
        el.className = 'hv-toast ' + (type === 'error' ? 'is-error' : 'is-success');
        var icon = type === 'error' ? 'bi-exclamation-circle' : 'bi-check2-circle';
        el.innerHTML = '<i class="bi ' + icon + '"></i><span>' + esc(msg) + '</span>';
        box.appendChild(el);
        while (box.children.length > 3) box.removeChild(box.firstElementChild);
        setTimeout(function () {
            el.style.transition = 'opacity .18s ease';
            el.style.opacity = '0';
            setTimeout(function () { el.remove(); }, 220);
        }, 2800);
    }

    function confirmDialog(opts) {
        opts = opts || {};
        return new Promise(function (resolve) {
            var settled = false;
            var entry = openOverlay(
                '<div class="hv-dialog hv-dialog--confirm">' +
                    '<div class="hv-confirm' + (opts.danger ? ' is-danger' : '') + '">' +
                        '<div class="hv-confirm-icon"><i class="bi ' + (opts.danger ? 'bi-exclamation-triangle' : 'bi-question-lg') + '"></i></div>' +
                        '<h3>' + esc(opts.title || '请确认') + '</h3>' +
                        '<p>' + (opts.messageHtml || esc(opts.message || '')) + '</p>' +
                        '<div class="hv-confirm-actions">' +
                            '<button type="button" class="btn btn-outline" data-cancel>' + esc(opts.cancelText || '取消') + '</button>' +
                            '<button type="button" class="btn" data-ok style="' + (opts.danger ? 'background:var(--c-danger)' : '') + '">' + esc(opts.confirmText || '确定') + '</button>' +
                        '</div>' +
                    '</div>' +
                '</div>',
                { noBackdrop: false }
            );
            entry.el.classList.add('hv-overlay--confirm');

            function done(val) {
                if (settled) return;
                settled = true;
                closeOverlay(entry);
                resolve(val);
            }

            entry.onClose = function () { done(false); };
            entry.el.querySelector('[data-ok]').addEventListener('click', function () { done(true); });
            entry.el.querySelector('[data-cancel]').addEventListener('click', function () { done(false); });
            setTimeout(function () {
                var ok = entry.el.querySelector('[data-ok]');
                if (ok) ok.focus();
            }, 40);
        });
    }

    function busy(btn, on, textOn, textOff) {
        if (!btn) return;
        btn.disabled = !!on;
        if (on) {
            btn.setAttribute('data-saved-label', btn.innerHTML);
            btn.innerHTML = textOn || '保存中…';
        } else {
            btn.innerHTML = textOff || btn.getAttribute('data-saved-label') || btn.innerHTML;
            btn.removeAttribute('data-saved-label');
        }
    }

    function showFieldError(field, msg) {
        if (!field) return;
        field.classList.add('has-error');
        var err = field.querySelector('.hv-error');
        if (!err) {
            err = document.createElement('div');
            err.className = 'hv-error';
            field.appendChild(err);
        }
        err.textContent = msg;
    }

    function clearFieldError(field) {
        if (!field) return;
        field.classList.remove('has-error');
        var err = field.querySelector('.hv-error');
        if (err) err.textContent = '';
    }

    /* ------------------------------------------------------------------
       8. 车辆入口
       ------------------------------------------------------------------ */
    function openPartModal(key) {
        if (state.part === 'tire') openTireModal(key);
        else openSimpleModal(key, state.part);
    }

    /* ------------------------------------------------------------------
       9. 轮胎档案
       ------------------------------------------------------------------ */
    function openTireModal(key) {
        var entry = openOverlay('<div class="hv-dialog"></div>');
        entry.kind = 'tire';
        entry.key = key;
        renderTireDialog(entry);
        return entry;
    }

    function renderTireDialog(entry) {
        var key = entry.key;
        var v = state.vehicles[key] || {};
        var arc = state.archive[key] || {};
        var model = modelOf(arc);
        var dialog = entry.el.querySelector('.hv-dialog');

        var scrollEl = dialog.querySelector('.hv-modal-scroll');
        var scrollTop = scrollEl ? scrollEl.scrollTop : 0;

        dialog.className = 'hv-dialog';
        dialog.innerHTML = tireDialogHtml(key, v, arc, model);

        var newScroll = dialog.querySelector('.hv-modal-scroll');
        if (newScroll) newScroll.scrollTop = scrollTop;

        bindTireDialog(entry);
    }

    function tireDialogHtml(key, v, arc, model) {
        var tires = arc.tires || {};
        var done = countTiresForModel(arc, model);
        var pct = model.total ? Math.round(done / model.total * 100) : 0;
        var readOnly = state.readOnly;
        var modelButtons = Object.keys(MODELS).map(function (id) {
            var m = MODELS[id];
            return '<button type="button" data-model="' + id + '"' + (id === model.id ? ' class="active"' : '') + '>' + esc(m.short) + '</button>';
        }).join('');

        return '' +
            '<div class="hv-dialog-head">' +
                '<div style="min-width:0">' +
                    '<div class="hv-dialog-title">' +
                        '<span class="hv-plate"><i class="bi bi-truck-front"></i><span>' + esc(v.head || '未命名车辆') + '</span></span>' +
                        '<span class="hv-model-tag">' + esc(model.short) + '</span>' +
                        (readOnly ? '<span class="hv-state is-off">只读</span>' : '') +
                    '</div>' +
                    '<div class="hv-dialog-sub">' +
                        (v.trailer ? '挂车 ' + esc(v.trailer) + ' · ' : '') +
                        esc(model.name) + ' · ' + esc(model.desc) + ' · 共 ' + model.total + ' 个胎位' +
                    '</div>' +
                '</div>' +
                '<div class="hv-dialog-actions">' +
                    '<button type="button" class="btn btn-outline" data-export><i class="bi bi-download"></i><span>导出</span></button>' +
                    '<button type="button" class="hv-icon-btn" data-hv-close aria-label="关闭"><i class="bi bi-x-lg"></i></button>' +
                '</div>' +
            '</div>' +
            '<div class="hv-modal-toolbar">' +
                '<div class="hv-seg" role="group" aria-label="车型切换">' + modelButtons + '</div>' +
                (!readOnly ? '<button type="button" class="btn hv-register" data-register><i class="bi bi-plus-lg"></i> 轮胎登记</button>' : '') +
            '</div>' +
            '<div class="hv-legend-bar">' +
                '<span><i class="hv-legend-dot is-steer"></i>转向轴</span>' +
                '<span><i class="hv-legend-dot is-drive"></i>驱动轴</span>' +
                '<span><i class="hv-legend-dot is-trailer"></i>挂车轴</span>' +
                '<span><i class="hv-legend-dot is-ok"></i>已建档</span>' +
                '<span><i class="hv-legend-dot is-empty"></i>待建档</span>' +
                '<span class="hv-legend-note">点击胎位可登记 / 修改</span>' +
            '</div>' +
            '<div class="hv-modal-scroll">' +
                '<div class="hv-modal-grid">' +
                    '<div class="hv-schematic-col">' +
                        '<div class="hv-schematic"><div class="hv-schematic-inner">' +
                            schematicHtml(model, tires) +
                        '</div></div>' +
                    '</div>' +
                    '<aside class="hv-side">' +
                        sideHtml(key, arc, model, done, pct) +
                    '</aside>' +
                '</div>' +
                tireTableHtml(model, tires) +
            '</div>';
    }

    function schematicHtml(model, tires) {
        var coupler = '<div class="hv-coupler"><i></i><span>牵引销 / 鞍座</span></div>';
        var zones = model.zones.map(function (z) {
            return zoneHtml(z, tires);
        }).join(model.coupler ? coupler : '');

        return '' +
            '<div class="hv-compass">' +
                '<span class="hv-side-label">L 左侧</span>' +
                '<span class="hv-dir"><i class="bi bi-arrow-up"></i> 车头方向</span>' +
                '<span class="hv-side-label">右侧 R</span>' +
            '</div>' +
            zones +
            '<div class="hv-schematic-foot">' +
                '<span><i class="hv-legend-dot is-steer"></i>转向轴</span>' +
                '<span><i class="hv-legend-dot is-drive"></i>驱动轴</span>' +
                '<span><i class="hv-legend-dot is-trailer"></i>挂车轴</span>' +
                '<span class="hv-foot-tip">点击胎位登记 / 修改编码</span>' +
            '</div>';
    }

    function zoneHtml(zone, tires) {
        var done = 0, total = 0;
        zone.axles.forEach(function (a) {
            total += a.tires.length;
            a.tires.forEach(function (pos) {
                if (tires[pos] && tires[pos].code) done++;
            });
        });

        var axles = zone.axles.map(function (a) {
            var half = a.kind === 'steer' ? 1 : 2;
            var left = a.tires.slice(0, half);
            var right = a.tires.slice(half);
            var leftHtml = left.map(function (pos) { return tireChipHtml(pos, a.kind, tires); }).join('');
            var rightHtml = right.map(function (pos) { return tireChipHtml(pos, a.kind, tires); }).join('');

            return '<div class="hv-axle hv-axle--' + a.kind + '">' +
                '<div class="hv-axle-label"><b>' + a.no + '轴</b><span>' + kindShort(a.kind) + '</span></div>' +
                '<div class="hv-axle-track">' +
                    '<div class="hv-tire-group hv-tire-group--left">' + leftHtml + '</div>' +
                    '<div class="hv-axle-beam"><i></i></div>' +
                    '<div class="hv-tire-group hv-tire-group--right">' + rightHtml + '</div>' +
                '</div>' +
            '</div>';
        }).join('');

        return '<section class="hv-zone">' +
            '<div class="hv-zone-head">' +
                '<span class="hv-zone-name">' + esc(zone.name) + '</span>' +
                '<span class="hv-zone-sub">' + esc(zone.sub) + '</span>' +
                '<span class="hv-zone-count">已登记 <b>' + done + '</b> / ' + total + '</span>' +
            '</div>' +
            '<div class="hv-axles">' + axles + '</div>' +
        '</section>';
    }

    function tireChipHtml(pos, kind, tires) {
        var rec = tires[pos];
        var code = rec && rec.code ? codeNorm(rec.code) : '';
        var title = pos + ' · ' + (code ? '编码 ' + code : '待登记');
        return '<button type="button" class="hv-tire hv-tire--' + kind + ' ' + (code ? 'is-set' : 'is-empty') + '"' +
            ' data-pos="' + esc(pos) + '" title="' + esc(title) + '">' +
            '<span class="hv-tire-pos">' + esc(pos) + '<i class="hv-tire-dot"></i></span>' +
            '<span class="hv-tire-code">' + (code ? esc(code) : '点击登记') + '</span>' +
        '</button>';
    }

    function sideHtml(key, arc, model, done, pct) {
        var tires = arc.tires || {};
        var missing = model.positions.filter(function (p) {
            return !(tires[p.pos] && tires[p.pos].code);
        }).map(function (p) { return p.pos; });

        var changes = collectTireHistory(key).slice(0, 5);
        var changeHtml = changes.length ? changes.map(function (c) {
            return '<li class="hv-change-item">' +
                '<span class="hv-change-pos">' + esc(c.pos) + '</span>' +
                '<div class="hv-change-main">' +
                    '<div class="hv-change-code">' +
                        (c.from ? '<code>' + esc(c.from) + '</code><span class="hv-arrow">→</span>' : '<span class="hv-change-first">首次</span>') +
                        '<code>' + esc(c.to) + '</code>' +
                    '</div>' +
                    '<small>' + esc(dt(c.at)) + ' · ' + esc(c.by || '—') + (c.note ? ' · ' + esc(c.note) : '') + '</small>' +
                '</div>' +
            '</li>';
        }).join('') : '<li class="hv-empty-mini">暂无变更记录</li>';

        var missingHtml = missing.length ? missing.map(function (pos) {
            return '<button type="button" class="hv-mini-pos" data-pos="' + esc(pos) + '">' + esc(pos) + '</button>';
        }).join('') : '<span><i class="bi bi-check2-circle"></i> 全部胎位已建档</span>';

        return '' +
            '<div class="hv-panel">' +
                '<div class="hv-panel-head"><h4>建档概况</h4><span class="hv-pill">' + pct + '%</span></div>' +
                '<div class="hv-progress' + (pct === 100 ? ' is-full' : '') + '"><span style="width:' + pct + '%"></span></div>' +
                '<div class="hv-progress-meta"><span><b>' + done + '</b> / ' + model.total + ' 胎位已建档</span><span>' + pct + '%</span></div>' +
                '<div class="hv-stat-row' + (missing.length ? ' is-warn' : '') + '"><span>待登记胎位</span><b>' + missing.length + '</b></div>' +
                '<div class="hv-missing' + (missing.length ? '' : ' is-all-ok') + '">' + missingHtml + '</div>' +
            '</div>' +
            '<div class="hv-panel">' +
                '<div class="hv-panel-head"><h4>最近变更</h4>' +
                    '<button type="button" class="hv-link" data-all-history>全部记录</button>' +
                '</div>' +
                '<ul class="hv-change-list">' + changeHtml + '</ul>' +
            '</div>' +
            '<div class="hv-hint"><i class="bi bi-shield-check"></i><span>换胎、补胎或前后调位后请及时更新；每次修改都会保留日期、操作人与原编码，历史不会被覆盖。</span></div>';
    }

    function tireTableHtml(model, tires) {
        var showOps = !state.readOnly;
        var rows = [];
        model.zones.forEach(function (z) {
            z.axles.forEach(function (a) {
                a.tires.forEach(function (pos) {
                    var rec = tires[pos];
                    var code = rec && rec.code ? codeNorm(rec.code) : '';
                    var first = rec ? firstAtOf(rec) : 0;
                    var updated = rec ? updatedAtOf(rec) : 0;
                    rows.push('<tr>' +
                        '<td><span class="hv-pos-badge">' + esc(pos) + '</span></td>' +
                        '<td>' + esc(posLabel(pos)) + '</td>' +
                        '<td><span class="hv-kind is-' + a.kind + '">' + kindName(a.kind) + '</span></td>' +
                        '<td>' + (code ? '<span class="hv-mono">' + esc(code) + '</span>' : '<span class="hv-faint">未登记</span>') + '</td>' +
                        '<td class="hv-time' + (first ? '' : ' hv-faint') + '">' + (first ? ymd(first) : '—') + '</td>' +
                        '<td class="hv-time' + (updated ? '' : ' hv-faint') + '">' +
                            (updated ? ymd(updated) + '<br><span class="hv-faint" style="font-size:10px">' + esc(byOf(rec)) + '</span>' : '—') +
                        '</td>' +
                        (showOps ? '<td>' +
                            '<button type="button" class="hv-row-btn" data-pos="' + esc(pos) + '">' +
                            (code ? '修改' : '登记') + '</button>' +
                        '</td>' : '') +
                    '</tr>');
                });
            });
        });

        return '<div class="hv-panel hv-table-panel">' +
            '<div class="hv-panel-head"><h4>胎位清单</h4><span class="hv-muted">共 ' + model.total + ' 个胎位</span></div>' +
            '<div class="hv-table-scroll"><table class="hv-table">' +
                '<thead><tr>' +
                    '<th>胎位</th><th>位置</th><th>类型</th><th>后五位编码</th>' +
                    '<th>首次登记</th><th>最近修改</th>' + (showOps ? '<th>操作</th>' : '') +
                '</tr></thead>' +
                '<tbody>' + rows.join('') + '</tbody>' +
            '</table></div>' +
        '</div>';
    }

    function collectTireHistory(key) {
        var arc = state.archive[key] || {};
        var tires = arc.tires || {};
        var model = modelOf(arc);
        var list = [];
        Object.keys(tires).forEach(function (pos) {
            var rec = tires[pos];
            if (!rec) return;
            var h = historyOf(rec);
            if (!h.length && rec.code) {
                h = [{ at: firstAtOf(rec), by: byOf(rec), from: '', to: codeNorm(rec.code), note: '' }];
            }
            h.forEach(function (item) {
                list.push({
                    pos: pos, at: item.at, by: item.by,
                    from: item.from, to: item.to, note: item.note,
                    kind: infoForModel(model, pos).kind
                });
            });
        });
        return list.sort(function (a, b) { return b.at - a.at; });
    }

    function bindTireDialog(entry) {
        var key = entry.key;
        var dialog = entry.el.querySelector('.hv-dialog');
        var v = state.vehicles[key] || {};
        bindClose(entry);

        dialog.querySelectorAll('[data-model]').forEach(function (btn) {
            if (state.readOnly) {
                btn.disabled = true;
                btn.title = '只读权限，不能切换车型';
                return;
            }
            btn.addEventListener('click', async function () {
                var id = btn.getAttribute('data-model');
                var target = MODELS[id];
                if (!target) return;
                var cur = modelOf(state.archive[key] || {});
                if (cur.id === id) return;

                var registered = countTiresForModel(state.archive[key] || {}, cur);
                if (registered > 0) {
                    var ok = await confirmDialog({
                        title: '切换车型',
                        message: '当前「' + cur.name + '」已登记 ' + registered + ' 个胎位。切换后示意图按「' + target.name + '」显示；已登记的其它车型胎位数据会保留，不会删除。',
                        confirmText: '切换车型'
                    });
                    if (!ok) return;
                }

                try {
                    await state.store.saveModel(key, id);
                    ensureArc(key).model = id;
                    audit('切换轮胎车型', plateOf(key), cur.name + ' → ' + target.name);
                    toast('已切换为 ' + target.short);
                    renderTireDialog(entry);
                    renderAll();
                } catch (e) {
                    toast('车型切换失败：' + (e && e.message ? e.message : '请检查网络'), 'error');
                }
            });
        });

        var register = dialog.querySelector('[data-register]');
        if (register) {
            register.addEventListener('click', function () { openTireRegister(key, entry); });
        }

        var exportBtn = dialog.querySelector('[data-export]');
        if (exportBtn) {
            exportBtn.addEventListener('click', function () { exportTire(key); });
        }

        dialog.querySelectorAll('.hv-tire[data-pos]').forEach(function (chip) {
            chip.addEventListener('click', function () {
                openTireDetail(key, chip.getAttribute('data-pos'), entry);
            });
        });

        dialog.querySelectorAll('.hv-mini-pos[data-pos]').forEach(function (chip) {
            chip.addEventListener('click', function () {
                openTireDetail(key, chip.getAttribute('data-pos'), entry);
            });
        });

        dialog.querySelectorAll('.hv-row-btn[data-pos]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                openTireDetail(key, btn.getAttribute('data-pos'), entry);
            });
        });

        var allHistory = dialog.querySelector('[data-all-history]');
        if (allHistory) {
            allHistory.addEventListener('click', function () { openTireHistory(key); });
        }
    }

    /* ------------------------------------------------------------------
       10. 单个胎位详情 / 修改
       ------------------------------------------------------------------ */
    function openTireDetail(key, pos, parent) {
        var entry = openOverlay('<div class="hv-dialog hv-dialog--detail"></div>');
        entry.kind = 'tire-detail';
        entry.key = key;
        entry.pos = pos;
        entry.parent = parent;
        renderTireDetail(entry);
        return entry;
    }

    function renderTireDetail(entry) {
        var key = entry.key;
        var pos = entry.pos;
        var arc = state.archive[key] || {};
        var model = modelOf(arc);
        var info = infoForModel(model, pos);
        var rec = tireRec(key, pos);
        var code = rec && rec.code ? codeNorm(rec.code) : '';
        var history = historyOf(rec);
        if (rec && !history.length && code) {
            history = [{ at: firstAtOf(rec), by: byOf(rec), from: '', to: code, note: '' }];
        }
        var dialog = entry.el.querySelector('.hv-dialog');
        var scrollEl = dialog.querySelector('.hv-modal-scroll');
        var scrollTop = scrollEl ? scrollEl.scrollTop : 0;

        var meta = rec
            ? '首次登记 ' + dt(firstAtOf(rec)) + ' · 最近修改 ' + dt(updatedAtOf(rec)) + ' · ' + esc(byOf(rec) || '—')
            : '填写后五位编码即可建档';

        var formHtml = state.readOnly
            ? '<div class="hv-readonly-note"><i class="bi bi-lock"></i><span>当前账号为只读权限，不能修改配件编码。</span></div>'
            : '<div class="hv-form-card">' +
                '<div class="hv-section-title">' + (code ? '更新编码' : '登记编码') +
                    '<span class="hv-muted">保存后自动留痕</span>' +
                '</div>' +
                '<div class="hv-field" data-field>' +
                    '<label>后五位编码 <span class="req">*</span></label>' +
                    '<input class="hv-code-input" data-code maxlength="5" inputmode="text" autocomplete="off" spellcheck="false" value="' + esc(code) + '" placeholder="例如 A1B2C">' +
                    '<p class="hv-help">仅支持 5 位字母或数字，输入时自动转大写；保存后记录日期、操作人与原编码。</p>' +
                '</div>' +
                '<div class="hv-field">' +
                    '<label>备注 <span class="hv-optional">可选</span></label>' +
                    '<input data-note maxlength="60" placeholder="如：更换新胎 / 补胎 / 前后调位">' +
                '</div>' +
                '<div class="hv-form-actions">' +
                    '<button type="button" class="btn" data-save>' + (code ? '保存修改' : '确认登记') + '</button>' +
                    '<span class="hv-muted">' + (code ? '当前编码 ' + esc(code) : '首次登记将记录日期与操作人') + '</span>' +
                '</div>' +
            '</div>';

        dialog.className = 'hv-dialog hv-dialog--detail';
        dialog.innerHTML = '' +
            '<div class="hv-dialog-head">' +
                '<div style="min-width:0">' +
                    '<div class="hv-dialog-title">' +
                        '<span class="hv-plate"><i class="bi bi-truck-front"></i><span>' + esc(plateOf(key)) + '</span></span>' +
                        '<span class="hv-model-tag">胎位 ' + esc(pos) + '</span>' +
                    '</div>' +
                    '<div class="hv-dialog-sub">' + esc(model.name) + ' · ' + esc(posLabel(pos)) + ' · ' + kindName(info.kind) + '</div>' +
                '</div>' +
                '<div class="hv-dialog-actions">' +
                    '<button type="button" class="hv-icon-btn" data-hv-close aria-label="关闭"><i class="bi bi-x-lg"></i></button>' +
                '</div>' +
            '</div>' +
            '<div class="hv-modal-scroll"><div class="hv-pad">' +
                '<div class="hv-tire-hero hv-tire-hero--' + info.kind + '">' +
                    '<div class="hv-tire-hero-pos">' + esc(pos) + '</div>' +
                    '<div class="hv-tire-hero-body">' +
                        '<div class="hv-label">' + esc(model.short) + ' · ' + esc(posLabel(pos)) + ' · ' + kindName(info.kind) + '</div>' +
                        '<div class="hv-big-code' + (code ? '' : ' is-empty') + '">' + (code ? esc(code) : '尚未登记') + '</div>' +
                        '<div class="hv-tire-hero-meta">' + meta + '</div>' +
                    '</div>' +
                    '<span class="hv-state ' + (code ? 'is-ok' : 'is-missing') + '">' + (code ? '已建档' : '待建档') + '</span>' +
                '</div>' +
                '<div class="hv-detail-grid">' +
                    '<div>' + formHtml + '</div>' +
                    '<div class="hv-panel">' +
                        '<div class="hv-panel-head"><h4>修改记录</h4><span class="hv-pill">' + history.length + '</span></div>' +
                        '<div style="max-height:320px;overflow:auto">' + timelineHtml(history) + '</div>' +
                    '</div>' +
                '</div>' +
            '</div></div>';

        var newScroll = dialog.querySelector('.hv-modal-scroll');
        if (newScroll) newScroll.scrollTop = scrollTop;

        bindTireDetail(entry);
    }

    function bindTireDetail(entry) {
        bindClose(entry);
        if (state.readOnly) return;
        var dialog = entry.el.querySelector('.hv-dialog');
        var input = dialog.querySelector('[data-code]');
        var noteInput = dialog.querySelector('[data-note]');
        var field = dialog.querySelector('[data-field]');
        var saveBtn = dialog.querySelector('[data-save]');

        if (input) {
            input.addEventListener('input', function () {
                var normalized = codeNorm(input.value);
                if (input.value !== normalized) input.value = normalized;
                clearFieldError(field);
            });
            input.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    if (saveBtn) saveBtn.click();
                }
            });
        }

        if (saveBtn) {
            saveBtn.addEventListener('click', function () {
                saveTireDetail(entry, input, noteInput, field, saveBtn);
            });
        }
    }

    async function saveTireDetail(entry, input, noteInput, field, saveBtn) {
        var key = entry.key;
        var pos = entry.pos;
        var code = codeNorm(input.value);
        var note = (noteInput && noteInput.value.trim()) || '';
        var old = tireRec(key, pos);
        var model = modelOf(state.archive[key] || {});

        if (!isValidCode(code)) {
            showFieldError(field, '请输入 5 位字母或数字编码');
            input.focus();
            return;
        }

        if (old && codeNorm(old.code) === code) {
            toast('编码未变化，无需重复保存');
            return;
        }

        var dup = findTireDuplicate(key, pos, code);
        if (dup) {
            showFieldError(field, '该编码已登记在本车 ' + dup + ' 胎位，请核对后重试');
            return;
        }

        var other = findOtherCode(key, 'tire', code);
        if (other) {
            var ok = await confirmDialog({
                title: '编码重复提醒',
                message: '编码 ' + code + ' 已登记在「' + plateOf(other.key) + '」' +
                    (other.pos ? ' 的 ' + other.pos + ' 胎位' : '') +
                    '。继续保存会形成跨车重复编码，请确认这是同一配件调换。',
                confirmText: '仍然保存',
                danger: true
            });
            if (!ok) return;
        }

        var now = Date.now();
        var rec = makeRecord(old, code, note, state.user, now);

        busy(saveBtn, true, '保存中…', old ? '保存修改' : '确认登记');
        try {
            var arc = ensureArc(key);
            if (!arc.model) {
                await state.store.saveModel(key, model.id);
                arc.model = model.id;
            }
            await state.store.saveTire(key, pos, rec);
            ensureArc(key).tires[pos] = rec;
            audit(old ? '轮胎编码修改' : '轮胎登记', plateOf(key) + ' · ' + pos,
                (old && old.code ? codeNorm(old.code) : '空') + ' → ' + code + (note ? '（' + note + '）' : ''));
            toast(old ? '胎位 ' + pos + ' 编码已更新' : '胎位 ' + pos + ' 登记成功');
            renderTireDetail(entry);
            if (entry.parent) renderTireDialog(entry.parent);
            renderAll();
        } catch (e) {
            toast('保存失败：' + (e && e.message ? e.message : '请检查网络后重试'), 'error');
            busy(saveBtn, false, '保存中…', old ? '保存修改' : '确认登记');
        }
    }

    function findTireDuplicate(key, pos, code) {
        var arc = state.archive[key] || {};
        var tires = arc.tires || {};
        var model = modelOf(arc);
        var target = norm(code);
        var hit = null;
        model.positions.forEach(function (p) {
            if (p.pos === pos) return;
            if (tires[p.pos] && norm(tires[p.pos].code) === target) hit = p.pos;
        });
        return hit;
    }

    function findOtherCode(excludeKey, part, code) {
        var target = norm(code);
        var keys = Object.keys(state.archive);

        for (var i = 0; i < keys.length; i++) {
            var key = keys[i];
            if (key === excludeKey) continue;
            if (!state.vehicles[key]) continue;
            var arc = state.archive[key] || {};
            if (part === 'tire') {
                var tires = arc.tires || {};
                var positions = Object.keys(tires);
                for (var j = 0; j < positions.length; j++) {
                    var p = positions[j];
                    if (tires[p] && norm(tires[p].code) === target) {
                        return { key: key, pos: p };
                    }
                }
            } else if (arc[part] && norm(arc[part].code) === target) {
                return { key: key, pos: '' };
            }
        }
        return null;
    }

    function timelineHtml(history) {
        if (!history || !history.length) {
            return '<div class="hv-empty-mini">暂无修改记录</div>';
        }
        return '<ul class="hv-timeline">' + history.slice().sort(function (a, b) { return b.at - a.at; }).map(function (h) {
            return '<li class="hv-tl-item">' +
                '<div class="hv-tl-date">' + esc(dt(h.at)) + '</div>' +
                '<div class="hv-tl-main">' +
                    (h.from ? '<code>' + esc(h.from) + '</code><span class="hv-arrow">→</span>' : '<span class="hv-tl-first">首次登记</span>') +
                    '<code>' + esc(h.to) + '</code>' +
                    (h.note ? ' · ' + esc(h.note) : '') +
                '</div>' +
                '<div class="hv-tl-by">操作人：' + esc(h.by || '—') + '</div>' +
            '</li>';
        }).join('') + '</ul>';
    }

    /* ------------------------------------------------------------------
       11. 轮胎批量登记
       ------------------------------------------------------------------ */
    function openTireRegister(key, parent) {
        var entry = openOverlay('<div class="hv-dialog hv-dialog--register"></div>');
        entry.kind = 'tire-register';
        entry.key = key;
        entry.parent = parent;
        renderTireRegister(entry);
        return entry;
    }

    function renderTireRegister(entry) {
        var key = entry.key;
        var arc = state.archive[key] || {};
        var model = modelOf(arc);
        var tires = arc.tires || {};
        var done = countTiresForModel(arc, model);
        var dialog = entry.el.querySelector('.hv-dialog');

        var groups = model.zones.map(function (z) {
            var rows = [];
            z.axles.forEach(function (a) {
                a.tires.forEach(function (pos) {
                    var rec = tires[pos];
                    var code = rec && rec.code ? codeNorm(rec.code) : '';
                    var updated = rec ? updatedAtOf(rec) : 0;
                    rows.push('<div class="hv-reg-row' + (code ? ' is-set-row' : '') + '" data-pos="' + esc(pos) + '" data-old="' + esc(code) + '">' +
                        '<span class="hv-pos-badge">' + esc(pos) + '</span>' +
                        '<span class="hv-reg-pos">' + esc(posLabel(pos)) + '<small>' + kindName(a.kind) + ' · ' + a.no + '轴</small></span>' +
                        '<input maxlength="5" inputmode="text" autocomplete="off" spellcheck="false" value="' + esc(code) + '" placeholder="后五位编码" aria-label="' + esc(pos) + ' 编码">' +
                        '<span class="hv-reg-date">' + (updated ? ymd(updated) : '未登记') + '</span>' +
                    '</div>');
                });
            });
            return '<div class="hv-reg-group" data-zone="' + z.id + '">' +
                '<div class="hv-reg-group-head">' + esc(z.name) +
                    '<span class="hv-muted">' + esc(z.sub) + '</span>' +
                '</div>' + rows.join('') +
            '</div>';
        }).join('');

        dialog.innerHTML = '' +
            '<div class="hv-dialog-head">' +
                '<div style="min-width:0">' +
                    '<div class="hv-dialog-title"><i class="bi bi-plus-square"></i> 轮胎登记' +
                        '<span class="hv-model-tag">' + esc(model.short) + '</span>' +
                    '</div>' +
                    '<div class="hv-dialog-sub">' + esc(plateOf(key)) +
                        (trailerOf(key) ? ' · 挂车 ' + esc(trailerOf(key)) : '') +
                        ' · 共 ' + model.total + ' 个胎位，已建档 ' + done + ' 个' +
                    '</div>' +
                '</div>' +
                '<div class="hv-dialog-actions">' +
                    '<button type="button" class="hv-icon-btn" data-hv-close aria-label="关闭"><i class="bi bi-x-lg"></i></button>' +
                '</div>' +
            '</div>' +
            '<div class="hv-modal-scroll">' +
                '<div class="hv-reg-summary">' +
                    '<span><i class="bi bi-info-circle"></i> 填写后五位编码；留空表示不修改已有编码。</span>' +
                    '<label class="hv-switch"><input type="checkbox" data-only-missing> 仅显示未登记</label>' +
                    '<span style="margin-left:auto">已填 <b data-changed-count>0</b> 项</span>' +
                '</div>' +
                '<div class="hv-reg-list" data-reg-list>' + groups + '</div>' +
            '</div>' +
            '<div class="hv-dialog-foot">' +
                '<div class="hv-note"><input data-reg-note maxlength="60" placeholder="本次备注（可选，应用到本次所有变更）"></div>' +
                '<span class="hv-foot-info" data-changed-info>0 个胎位待保存</span>' +
                '<button type="button" class="btn btn-outline" data-hv-close>取消</button>' +
                '<button type="button" class="btn" data-save disabled>保存登记</button>' +
            '</div>';

        bindTireRegister(entry);
    }

    function bindTireRegister(entry) {
        bindClose(entry);
        var dialog = entry.el.querySelector('.hv-dialog');
        var rows = Array.prototype.slice.call(dialog.querySelectorAll('.hv-reg-row'));
        var saveBtn = dialog.querySelector('[data-save]');
        var onlyMissing = dialog.querySelector('[data-only-missing]');
        var countEl = dialog.querySelector('[data-changed-count]');
        var infoEl = dialog.querySelector('[data-changed-info]');
        var noteInput = dialog.querySelector('[data-reg-note]');

        function changed() {
            return rows.filter(function (row) {
                var input = row.querySelector('input');
                var old = codeNorm(row.getAttribute('data-old'));
                var now = codeNorm(input.value);
                return now && now !== old;
            });
        }

        function refreshCount() {
            var list = changed();
            if (countEl) countEl.textContent = String(list.length);
            if (infoEl) infoEl.textContent = list.length + ' 个胎位待保存';
            if (saveBtn) {
                saveBtn.disabled = list.length === 0;
                saveBtn.textContent = list.length ? '保存登记（' + list.length + '）' : '保存登记';
            }
            rows.forEach(function (row) {
                var input = row.querySelector('input');
                var old = codeNorm(row.getAttribute('data-old'));
                var now = codeNorm(input.value);
                row.classList.toggle('is-changed', !!now && now !== old);
                if (now && now.length === 5) row.classList.remove('is-invalid');
            });
        }

        rows.forEach(function (row) {
            var input = row.querySelector('input');
            if (!input) return;
            input.addEventListener('input', function () {
                var normalized = codeNorm(input.value);
                if (input.value !== normalized) input.value = normalized;
                refreshCount();
            });
            input.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    var idx = rows.indexOf(row);
                    var next = rows[idx + 1];
                    if (next) {
                        var nextInput = next.querySelector('input');
                        if (nextInput) nextInput.focus();
                    } else if (saveBtn) {
                        saveBtn.click();
                    }
                }
            });
        });

        if (onlyMissing) {
            onlyMissing.addEventListener('change', function () {
                dialog.querySelectorAll('.hv-reg-group').forEach(function (group) {
                    var visible = 0;
                    group.querySelectorAll('.hv-reg-row').forEach(function (row) {
                        var hide = onlyMissing.checked && row.classList.contains('is-set-row');
                        row.classList.toggle('is-hidden', hide);
                        if (!hide) visible++;
                    });
                    group.classList.toggle('is-hidden', visible === 0);
                });
            });
        }

        if (saveBtn) {
            saveBtn.addEventListener('click', function () {
                saveTireRegister(entry, rows, noteInput, saveBtn);
            });
        }

        refreshCount();
    }

    async function saveTireRegister(entry, rows, noteInput, saveBtn) {
        var key = entry.key;
        var arc = state.archive[key] || {};
        var model = modelOf(arc);
        var note = (noteInput && noteInput.value.trim()) || '';
        var changes = [];
        var invalid = [];

        rows.forEach(function (row) {
            var pos = row.getAttribute('data-pos');
            var input = row.querySelector('input');
            var old = codeNorm(row.getAttribute('data-old'));
            var code = codeNorm(input ? input.value : '');
            if (!code || code === old) return;
            if (!isValidCode(code)) {
                invalid.push({ row: row, pos: pos });
                row.classList.add('is-invalid');
            } else {
                changes.push({ row: row, pos: pos, old: old, code: code });
            }
        });

        if (invalid.length) {
            toast('有 ' + invalid.length + ' 个胎位编码格式不正确，请输入 5 位字母或数字', 'error');
            if (invalid[0].row) invalid[0].row.scrollIntoView({ block: 'center', behavior: 'smooth' });
            return;
        }

        if (!changes.length) {
            toast('没有需要保存的变更');
            return;
        }

        // 同一辆车内不允许两个胎位使用同一个后五位编码（仅比对当前车型胎位）
        var finalMap = {};
        var tires = arc.tires || {};
        model.positions.forEach(function (p) {
            if (tires[p.pos] && tires[p.pos].code) finalMap[p.pos] = norm(tires[p.pos].code);
        });
        changes.forEach(function (c) { finalMap[c.pos] = norm(c.code); });

        var seen = {};
        var dup = null;
        Object.keys(finalMap).forEach(function (p) {
            var c = finalMap[p];
            if (seen[c]) dup = { a: seen[c], b: p, code: c };
            else seen[c] = p;
        });
        if (dup) {
            toast('编码 ' + dup.code + ' 在本车 ' + dup.a + '、' + dup.b + ' 重复，请核对', 'error');
            return;
        }

        // 跨车重复只提醒，不阻止（可能是同一配件调换）
        var collisions = [];
        changes.forEach(function (c) {
            var other = findOtherCode(key, 'tire', c.code);
            if (other) collisions.push({ pos: c.pos, code: c.code, other: other });
        });
        if (collisions.length) {
            var names = collisions.slice(0, 3).map(function (x) {
                return x.code + '（' + plateOf(x.other.key) + (x.other.pos ? ' ' + x.other.pos : '') + '）';
            }).join('；');
            var ok = await confirmDialog({
                title: '编码重复提醒',
                message: '以下编码已在其他车辆登记：' + names +
                    (collisions.length > 3 ? ' 等 ' + collisions.length + ' 项' : '') +
                    '。继续保存会形成跨车重复编码，请确认是同一配件调换。',
                confirmText: '仍然保存',
                danger: true
            });
            if (!ok) return;
        }

        var now = Date.now();
        var savedCount = 0;
        busy(saveBtn, true, '保存中…');
        try {
            var arcNow = ensureArc(key);
            if (!arcNow.model) {
                await state.store.saveModel(key, model.id);
                arcNow.model = model.id;
            }
            for (var i = 0; i < changes.length; i++) {
                var c = changes[i];
                var oldRec = tireRec(key, c.pos);
                var rec = makeRecord(oldRec, c.code, note, state.user, now);
                await state.store.saveTire(key, c.pos, rec);
                ensureArc(key).tires[c.pos] = rec;
                savedCount++;
            }
            audit('轮胎批量登记', plateOf(key),
                '本次登记 ' + changes.length + ' 个胎位：' +
                changes.map(function (c) { return c.pos + '=' + c.code; }).join('、') +
                (note ? '；备注：' + note : ''));
            toast('已保存 ' + changes.length + ' 个胎位');
            closeOverlay(entry);
            if (entry.parent) renderTireDialog(entry.parent);
            renderAll();
        } catch (e) {
            toast('保存失败：' + (e && e.message ? e.message : '请检查网络后重试'), 'error');
            busy(saveBtn, false, '保存中…');
            if (savedCount > 0) {
                audit('轮胎批量登记（部分）', plateOf(key), '已保存 ' + savedCount + ' 个胎位后中断');
                renderTireRegister(entry);
            }
            if (entry.parent && !entry.parent.closed) renderTireDialog(entry.parent);
            renderAll();
        }
    }

    /* ------------------------------------------------------------------
       12. 轮胎变更记录
       ------------------------------------------------------------------ */
    function openTireHistory(key) {
        var list = collectTireHistory(key);
        var entry = openOverlay('<div class="hv-dialog hv-dialog--history"></div>');
        entry.kind = 'tire-history';
        entry.key = key;
        entry.list = list;

        var rows = list.map(function (c) {
            return '<tr>' +
                '<td class="hv-time">' + esc(dt(c.at)) + '</td>' +
                '<td><span class="hv-pos-badge">' + esc(c.pos) + '</span></td>' +
                '<td>' + (c.from ? '<span class="hv-mono">' + esc(c.from) + '</span>' : '<span class="hv-faint">—</span>') + '</td>' +
                '<td><span class="hv-mono">' + esc(c.to) + '</span></td>' +
                '<td>' + esc(c.by || '—') + '</td>' +
                '<td class="hv-note-cell">' + (c.note ? esc(c.note) : '<span class="hv-faint">—</span>') + '</td>' +
            '</tr>';
        }).join('');

        var body = list.length
            ? '<div class="hv-table-scroll"><table class="hv-table hv-history-table">' +
                '<thead><tr><th>时间</th><th>胎位</th><th>变更前</th><th>变更后</th><th>操作人</th><th>备注</th></tr></thead>' +
                '<tbody>' + rows + '</tbody></table></div>'
            : '<div class="hv-empty" style="border:0;background:none"><i class="bi bi-clock-history"></i><b>还没有变更记录</b><span>完成第一次轮胎登记后，这里会按时间倒序显示全部变更。</span></div>';

        entry.el.querySelector('.hv-dialog').innerHTML = '' +
            '<div class="hv-dialog-head">' +
                '<div style="min-width:0">' +
                    '<div class="hv-dialog-title"><i class="bi bi-clock-history"></i> 轮胎变更记录' +
                        '<span class="hv-model-tag">' + esc(plateOf(key)) + '</span>' +
                    '</div>' +
                    '<div class="hv-dialog-sub">共 ' + list.length + ' 次登记 / 修改，按时间倒序</div>' +
                '</div>' +
                '<div class="hv-dialog-actions">' +
                    '<button type="button" class="btn btn-outline" data-export><i class="bi bi-download"></i><span>导出记录</span></button>' +
                    '<button type="button" class="hv-icon-btn" data-hv-close aria-label="关闭"><i class="bi bi-x-lg"></i></button>' +
                '</div>' +
            '</div>' +
            '<div class="hv-modal-scroll"><div class="hv-pad">' + body + '</div></div>';

        entry.el.querySelectorAll('[data-hv-close]').forEach(function (btn) {
            btn.addEventListener('click', function () { closeOverlay(entry); });
        });

        var exportBtn = entry.el.querySelector('[data-export]');
        if (exportBtn) {
            exportBtn.addEventListener('click', function () {
                var csvRows = [['时间', '车牌', '胎位', '变更前', '变更后', '操作人', '备注']];
                list.forEach(function (c) {
                    csvRows.push([dt(c.at), plateOf(key), c.pos, c.from, c.to, c.by, c.note]);
                });
                downloadCsv('轮胎变更记录_' + plateOf(key) + '_' + today() + '.csv', csvRows);
                toast('变更记录已导出');
            });
        }

        return entry;
    }

    /* ------------------------------------------------------------------
       13. 电瓶 / 火花塞
       ------------------------------------------------------------------ */
    function openSimpleModal(key, part) {
        var entry = openOverlay('<div class="hv-dialog hv-dialog--simple"></div>');
        entry.kind = 'simple';
        entry.key = key;
        entry.part = part;
        renderSimpleDialog(entry);
        return entry;
    }

    function renderSimpleDialog(entry) {
        var key = entry.key;
        var part = entry.part;
        var meta = PARTS[part];
        var rec = simpleRec(key, part);
        var code = rec ? codeNorm(rec.code) : '';
        var history = rec ? historyOf(rec) : [];
        if (rec && !history.length && code) {
            history = [{ at: firstAtOf(rec), by: byOf(rec), from: '', to: code, note: '' }];
        }
        var v = state.vehicles[key] || {};
        var dialog = entry.el.querySelector('.hv-dialog');
        var scrollEl = dialog.querySelector('.hv-modal-scroll');
        var scrollTop = scrollEl ? scrollEl.scrollTop : 0;

        var metaLine = rec
            ? '首次登记 ' + dt(firstAtOf(rec)) + ' · 最近修改 ' + dt(updatedAtOf(rec)) + ' · ' + esc(byOf(rec) || '—')
            : '尚未登记，填写后五位编码即可建档';

        var formHtml = state.readOnly
            ? '<div class="hv-readonly-note"><i class="bi bi-lock"></i><span>当前账号为只读权限，不能修改配件编码。</span></div>'
            : '<div class="hv-form-card">' +
                '<div class="hv-section-title">' + (code ? '更新编码' : '登记编码') +
                    '<span class="hv-muted">保存后自动留痕</span>' +
                '</div>' +
                '<div class="hv-field" data-field>' +
                    '<label>' + meta.name + '后五位编码 <span class="req">*</span></label>' +
                    '<input class="hv-code-input" data-code maxlength="5" inputmode="text" autocomplete="off" spellcheck="false" value="' + esc(code) + '" placeholder="例如 B7K2M">' +
                    '<p class="hv-help">仅支持 5 位字母或数字，输入时自动转大写；同一编码会提示跨车重复。</p>' +
                '</div>' +
                '<div class="hv-field">' +
                    '<label>备注 <span class="hv-optional">可选</span></label>' +
                    '<input data-note maxlength="60" placeholder="如：更换新电瓶 / 保养更换">' +
                '</div>' +
                '<div class="hv-form-actions">' +
                    '<button type="button" class="btn" data-save>' + (code ? '保存修改' : '确认登记') + '</button>' +
                    '<span class="hv-muted">' + (code ? '当前编码 ' + esc(code) : '首次登记将记录日期与操作人') + '</span>' +
                '</div>' +
            '</div>';

        dialog.className = 'hv-dialog hv-dialog--simple';
        dialog.innerHTML = '' +
            '<div class="hv-dialog-head">' +
                '<div style="min-width:0">' +
                    '<div class="hv-dialog-title">' +
                        '<span class="hv-plate"><i class="bi bi-truck-front"></i><span>' + esc(v.head || '未命名车辆') + '</span></span>' +
                        '<span class="hv-model-tag">' + esc(meta.name) + '</span>' +
                        (state.readOnly ? '<span class="hv-state is-off">只读</span>' : '') +
                    '</div>' +
                    '<div class="hv-dialog-sub">' +
                        (v.trailer ? '挂车 ' + esc(v.trailer) + ' · ' : '') + meta.name + '电子档案 · 一车一码' +
                    '</div>' +
                '</div>' +
                '<div class="hv-dialog-actions">' +
                    '<button type="button" class="btn btn-outline" data-export><i class="bi bi-download"></i><span>导出</span></button>' +
                    '<button type="button" class="hv-icon-btn" data-hv-close aria-label="关闭"><i class="bi bi-x-lg"></i></button>' +
                '</div>' +
            '</div>' +
            '<div class="hv-modal-scroll"><div class="hv-pad">' +
                '<div class="hv-simple-hero">' +
                    '<div class="hv-simple-icon"><i class="bi ' + meta.icon + '"></i></div>' +
                    '<div class="hv-simple-hero-body">' +
                        '<div class="hv-label">' + meta.name + '编码后五位</div>' +
                        '<div class="hv-big-code' + (code ? '' : ' is-empty') + '">' + (code ? esc(code) : '— — — — —') + '</div>' +
                        '<div class="hv-tire-hero-meta">' + metaLine + '</div>' +
                    '</div>' +
                    '<span class="hv-state ' + (code ? 'is-ok' : 'is-missing') + '">' + (code ? '已建档' : '待建档') + '</span>' +
                '</div>' +
                '<div class="hv-detail-grid">' +
                    '<div>' + formHtml + '</div>' +
                    '<div class="hv-panel hv-simple-history">' +
                        '<div class="hv-panel-head"><h4>修改记录</h4><span class="hv-pill">' + history.length + '</span></div>' +
                        '<div style="max-height:320px;overflow:auto">' + timelineHtml(history) + '</div>' +
                    '</div>' +
                '</div>' +
            '</div></div>';

        var newScroll = dialog.querySelector('.hv-modal-scroll');
        if (newScroll) newScroll.scrollTop = scrollTop;

        bindSimpleDialog(entry);
    }

    function bindSimpleDialog(entry) {
        bindClose(entry);
        var dialog0 = entry.el.querySelector('.hv-dialog');
        var exportBtn = dialog0.querySelector('[data-export]');
        if (exportBtn) {
            exportBtn.addEventListener('click', function () { exportSimple(entry.key, entry.part); });
        }
        if (state.readOnly) return;
        var dialog = entry.el.querySelector('.hv-dialog');
        var input = dialog.querySelector('[data-code]');
        var noteInput = dialog.querySelector('[data-note]');
        var field = dialog.querySelector('[data-field]');
        var saveBtn = dialog.querySelector('[data-save]');

        if (input) {
            input.addEventListener('input', function () {
                var normalized = codeNorm(input.value);
                if (input.value !== normalized) input.value = normalized;
                clearFieldError(field);
            });
            input.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    if (saveBtn) saveBtn.click();
                }
            });
        }

        if (saveBtn) {
            saveBtn.addEventListener('click', function () {
                saveSimple(entry, input, noteInput, field, saveBtn);
            });
        }
    }

    async function saveSimple(entry, input, noteInput, field, saveBtn) {
        var key = entry.key;
        var part = entry.part;
        var meta = PARTS[part];
        var code = codeNorm(input.value);
        var note = (noteInput && noteInput.value.trim()) || '';
        var old = simpleRec(key, part);

        if (!isValidCode(code)) {
            showFieldError(field, '请输入 5 位字母或数字编码');
            input.focus();
            return;
        }

        if (old && codeNorm(old.code) === code) {
            toast('编码未变化，无需重复保存');
            return;
        }

        var other = findOtherCode(key, part, code);
        if (other) {
            var ok = await confirmDialog({
                title: '编码重复提醒',
                message: '编码 ' + code + ' 已登记在「' + plateOf(other.key) + '」的' + meta.name +
                    '档案中。继续保存会形成跨车重复编码，请确认这是同一配件调换。',
                confirmText: '仍然保存',
                danger: true
            });
            if (!ok) return;
        }

        var rec = makeRecord(old, code, note, state.user, Date.now());
        busy(saveBtn, true, '保存中…', old ? '保存修改' : '确认登记');
        try {
            await state.store.saveSimple(key, part, rec);
            ensureArc(key)[part] = rec;
            audit(old ? meta.name + '编码修改' : meta.name + '登记', plateOf(key),
                (old && old.code ? codeNorm(old.code) : '空') + ' → ' + code + (note ? '（' + note + '）' : ''));
            toast(old ? meta.name + '编码已更新' : meta.name + '登记成功');
            renderSimpleDialog(entry);
            renderAll();
        } catch (e) {
            toast('保存失败：' + (e && e.message ? e.message : '请检查网络后重试'), 'error');
            busy(saveBtn, false, '保存中…', old ? '保存修改' : '确认登记');
        }
    }

    /* ------------------------------------------------------------------
       14. 导出
       ------------------------------------------------------------------ */
    function exportTire(key) {
        var arc = state.archive[key] || {};
        var model = modelOf(arc);
        var tires = arc.tires || {};
        var v = state.vehicles[key] || {};

        var rows = [['车牌', '挂车', '车型', '胎位', '位置', '类型', '编码后五位', '首次登记', '最近修改', '登记人']];
        model.positions.forEach(function (p) {
            var rec = tires[p.pos];
            var code = rec && rec.code ? codeNorm(rec.code) : '';
            rows.push([
                v.head || '', v.trailer || '', model.name, p.pos, posLabel(p.pos), kindName(p.kind),
                code,
                rec ? dt(firstAtOf(rec)) : '',
                rec ? dt(updatedAtOf(rec)) : '',
                rec ? byOf(rec) : ''
            ]);
        });
        downloadCsv('轮胎档案_' + (v.head || key) + '_' + today() + '.csv', rows);
        toast('本车轮胎档案已导出');
    }

    function exportSimple(key, part) {
        var arc = state.archive[key] || {};
        var rec = simpleRec(key, part);
        var v = state.vehicles[key] || {};
        var meta = PARTS[part];
        var rows = [
            ['车牌', '挂车', '配件', '编码后五位', '首次登记', '最近修改', '登记人'],
            [v.head || '', v.trailer || '', meta.name, rec ? codeNorm(rec.code) : '',
                rec ? dt(firstAtOf(rec)) : '', rec ? dt(updatedAtOf(rec)) : '', rec ? byOf(rec) : '']
        ];
        downloadCsv(meta.name + '档案_' + (v.head || key) + '_' + today() + '.csv', rows);
        toast('本车' + meta.name + '档案已导出');
    }

    function exportAllRows(part) {
        var rows = vehicleRowsRaw();
        if (!rows.length) {
            toast('车辆档案中还没有可导出的车辆');
            return;
        }

        if (part === 'tire') {
            var csv = [['车牌', '挂车', '车型', '胎位', '位置', '类型', '编码后五位', '首次登记', '最近修改', '登记人']];
            rows.forEach(function (row) {
                var m = modelOf(row.arc);
                var tires = row.arc.tires || {};
                m.positions.forEach(function (p) {
                    var rec = tires[p.pos];
                    var code = rec && rec.code ? codeNorm(rec.code) : '';
                    csv.push([
                        row.plate, row.trailer, m.name, p.pos, posLabel(p.pos), kindName(p.kind),
                        code,
                        rec ? dt(firstAtOf(rec)) : '',
                        rec ? dt(updatedAtOf(rec)) : '',
                        rec ? byOf(rec) : ''
                    ]);
                });
            });
            downloadCsv('轮胎档案总表_' + today() + '.csv', csv);
        } else {
            var meta = PARTS[part];
            var csv2 = [['车牌', '挂车', meta.name + '编码后五位', '首次登记', '最近修改', '登记人']];
            rows.forEach(function (row) {
                var rec = simpleRec(row.key, part);
                csv2.push([
                    row.plate, row.trailer,
                    rec ? codeNorm(rec.code) : '',
                    rec ? dt(firstAtOf(rec)) : '',
                    rec ? dt(updatedAtOf(rec)) : '',
                    rec ? byOf(rec) : ''
                ]);
            });
            downloadCsv(meta.name + '档案总表_' + today() + '.csv', csv2);
        }
        toast('已导出 ' + rows.length + ' 台车的' + PARTS[part].name + '档案');
    }

    /* ------------------------------------------------------------------
       15. 审计
       ------------------------------------------------------------------ */
    function audit(action, target, detail) {
        try {
            if (state.store.audit) state.store.audit(action, target, detail);
        } catch (e) {
            // 审计失败不影响业务保存
        }
    }

    /* ------------------------------------------------------------------
       16. 对外接口
       ------------------------------------------------------------------ */
    function mount(opts) {
        if (!opts || !opts.el) throw new Error('HV.mount 需要 el');
        if (!opts.store || typeof opts.store.watch !== 'function') throw new Error('HV.mount 需要 store.watch');

        state = {
            el: opts.el,
            store: opts.store,
            user: opts.user || (global.TMS && global.TMS.session ? (global.TMS.session.name() || global.TMS.session.role()) : '') || '未登录',
            readOnly: !!opts.readOnly,
            mode: opts.mode || 'live',
            vehicles: {},
            archive: {},
            part: 'tire',
            search: '',
            status: 'all',
            started: false,
            unsub: null
        };

        state.el.innerHTML = shellHtml();
        bindShell();
        bindEscapeOnce();

        state.unsub = state.store.watch(function (payload) {
            var vehicles = (payload && payload.vehicles) || {};
            var rawArchive = (payload && payload.archive) || {};
            var archive = {};

            Object.keys(rawArchive).forEach(function (key) {
                var arc = rawArchive[key] || {};
                archive[key] = {
                    model: arc.model || '',
                    tires: (arc.tires && typeof arc.tires === 'object' && !Array.isArray(arc.tires)) ? arc.tires : {},
                    battery: arc.battery || null,
                    plug: arc.plug || null,
                    updatedAt: arc.updatedAt || 0
                };
            });

            state.vehicles = vehicles;
            state.archive = archive;
            state.started = true;
            renderAll();
        });
    }

    global.HV = {
        mount: mount,
        MODELS: MODELS,
        PARTS: PARTS,
        DEFAULT_MODEL: DEFAULT_MODEL
    };
})(window);
