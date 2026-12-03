/* ==========================================================================
   高价值配件 · 本地演示数据层
   仅用于 highvalue_test.html：数据存 localStorage，不连接 Firebase、不写云端。
   接口与生产页的 Firebase store 完全一致，便于同一套 UI 逻辑做验收。
   ========================================================================== */
(function (global) {
    'use strict';

    var DEFAULT_KEY = 'tms_hv_demo_v1';
    var BY = '本地测试员';
    var DAY = 86400000;

    function clone(v) {
        return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    }

    function makeRecord(code, firstDaysAgo, changes, by) {
        var now = Date.now();
        var author = by || BY;
        var firstAt = now - Number(firstDaysAgo || 0) * DAY;
        var history = [{ at: firstAt, by: author, from: '', to: code, note: '' }];
        var current = code;
        var lastAt = firstAt;
        var lastBy = author;

        (changes || []).forEach(function (c) {
            var at = now - Number(c.days || 0) * DAY;
            var nextBy = c.by || author;
            history.push({
                at: at,
                by: nextBy,
                from: current,
                to: c.code,
                note: c.note || ''
            });
            current = c.code;
            lastAt = at;
            lastBy = nextBy;
        });

        history.sort(function (a, b) { return a.at - b.at; });
        return {
            code: current,
            firstAt: firstAt,
            updatedAt: lastAt,
            by: lastBy,
            history: history
        };
    }

    function seed() {
        var vehicles = {
            v1: { head: 'BAK8067ZM', trailer: 'T-01', km: 328500 },
            v2: { head: 'BAX4210ZM', trailer: 'T-02', km: 214300 },
            v3: { head: 'BAT3391ZM', trailer: 'T-03', km: 402100 },
            v4: { head: 'BAJ7702ZM', trailer: 'T-04', km: 175800 },
            v5: { head: 'BAK1188ZM', trailer: 'T-05', km: 289400 },
            v6: { head: 'BAL6625ZM', trailer: 'T-06', km: 96400 },
            v7: { head: 'BAM2048ZM', trailer: '', km: 152600 },
            v8: { head: 'BAZ5530ZM', trailer: 'T-08', km: 366900 }
        };

        var archive = {};

        // v1：6 轴半挂，已登记 14 / 22 个胎位，含多次换胎记录
        archive.v1 = {
            model: 't6',
            tires: {
                '1L': makeRecord('A7K2M', 240, [{ days: 130, code: 'A7K9P', note: '更换前轮' }]),
                '1R': makeRecord('A7K2N', 240, []),
                '2LO': makeRecord('T4R8K', 210, [
                    { days: 120, code: 'T4R8M', note: '补胎后换位' },
                    { days: 12, code: 'T9X2C', note: '更换新胎' }
                ]),
                '2LI': makeRecord('T4R9A', 210, []),
                '2RI': makeRecord('T4R9B', 210, []),
                '2RO': makeRecord('T4R9C', 210, [{ days: 90, code: 'T6M3K', note: '侧壁鼓包更换' }]),
                '3LO': makeRecord('T5K1D', 190, []),
                '3LI': makeRecord('T5K1E', 190, []),
                '3RI': makeRecord('T5K1F', 190, []),
                '3RO': makeRecord('T5K1G', 190, []),
                '4LO': makeRecord('H8N2Q', 160, []),
                '4LI': makeRecord('H8N2R', 160, []),
                '4RI': makeRecord('H8N2S', 160, []),
                '4RO': makeRecord('H8N2T', 160, [{ days: 35, code: 'H8P7L', note: '挂车换位' }])
            },
            battery: makeRecord('B7K2M', 180, [{ days: 45, code: 'B7K9Q', note: '更换副电瓶' }]),
            plug: makeRecord('P9X4T', 60, []),
            updatedAt: 0
        };

        // v2：5 轴单驱，部分胎位
        archive.v2 = {
            model: 't5',
            tires: {
                '1L': makeRecord('C2M8K', 150, []),
                '1R': makeRecord('C2M8L', 150, []),
                '2LO': makeRecord('D4N1P', 150, [{ days: 22, code: 'D7Q3R', note: '更换驱动胎' }]),
                '2LI': makeRecord('D4N1Q', 150, []),
                '2RI': makeRecord('D4N1R', 150, []),
                '2RO': makeRecord('D4N1S', 150, []),
                '3LO': makeRecord('E6P2T', 140, []),
                '3LI': makeRecord('E6P2U', 140, [])
            },
            battery: makeRecord('B2M8K', 120, [{ days: 30, code: 'B2N4P', note: '更换电瓶' }]),
            plug: null,
            updatedAt: 0
        };

        // v3：前四后八 8×4，12 个胎位全部建档
        archive.v3 = {
            model: 't8',
            tires: {
                '1L': makeRecord('F1A7K', 300, []),
                '1R': makeRecord('F1A7L', 300, []),
                '2L': makeRecord('F2B8M', 300, []),
                '2R': makeRecord('F2B8N', 300, []),
                '3LO': makeRecord('F3C9P', 280, [{ days: 40, code: 'F3D2Q', note: '更换后桥胎' }]),
                '3LI': makeRecord('F3C9Q', 280, []),
                '3RI': makeRecord('F3C9R', 280, []),
                '3RO': makeRecord('F3C9S', 280, []),
                '4LO': makeRecord('F4D1T', 280, []),
                '4LI': makeRecord('F4D1U', 280, []),
                '4RI': makeRecord('F4D1V', 280, []),
                '4RO': makeRecord('F4D1W', 280, [])
            },
            battery: makeRecord('B8R3L', 260, []),
            plug: makeRecord('P2C7V', 95, [{ days: 8, code: 'P5N1K', note: '保养更换火花塞' }]),
            updatedAt: 0
        };

        // v4：6 轴半挂，建档中
        archive.v4 = {
            model: 't6',
            tires: {
                '1L': makeRecord('G5T2M', 80, []),
                '1R': makeRecord('G5T2N', 80, []),
                '2LO': makeRecord('G6U3P', 80, []),
                '2LI': makeRecord('G6U3Q', 80, [{ days: 5, code: 'G9V7R', note: '更换新胎' }])
            },
            battery: makeRecord('B4T1N', 70, []),
            plug: null,
            updatedAt: 0
        };

        // v5：6 轴半挂，近期集中换胎
        archive.v5 = {
            model: 't6',
            tires: {
                '1L': makeRecord('J1K8M', 120, [{ days: 3, code: 'J8L2N', note: '更换前轮' }]),
                '1R': makeRecord('J1K8N', 120, []),
                '2LO': makeRecord('J2L9P', 120, []),
                '2LI': makeRecord('J2L9Q', 120, []),
                '2RI': makeRecord('J2L9R', 120, [{ days: 2, code: 'J9M4S', note: '爆胎更换' }]),
                '2RO': makeRecord('J2L9S', 120, []),
                '3LO': makeRecord('J3M1T', 110, []),
                '3LI': makeRecord('J3M1U', 110, []),
                '3RI': makeRecord('J3M1V', 110, []),
                '3RO': makeRecord('J3M1W', 110, [])
            },
            battery: null,
            plug: makeRecord('P4D9L', 50, []),
            updatedAt: 0
        };

        // v6：未建档（默认 6 轴）

        // v7：8×4，全部建档
        archive.v7 = {
            model: 't8',
            tires: {
                '1L': makeRecord('K2P7A', 200, []),
                '1R': makeRecord('K2P7B', 200, []),
                '2L': makeRecord('K3Q8C', 200, []),
                '2R': makeRecord('K3Q8D', 200, []),
                '3LO': makeRecord('K4R9E', 180, []),
                '3LI': makeRecord('K4R9F', 180, []),
                '3RI': makeRecord('K4R9G', 180, []),
                '3RO': makeRecord('K4R9H', 180, []),
                '4LO': makeRecord('K5S1J', 180, []),
                '4LI': makeRecord('K5S1K', 180, []),
                '4RI': makeRecord('K5S1L', 180, []),
                '4RO': makeRecord('K5S1M', 180, [])
            },
            battery: makeRecord('B1L9P', 190, []),
            plug: makeRecord('P7F2M', 140, [])
        };

        // v8：5 轴单驱，全部建档
        archive.v8 = {
            model: 't5',
            tires: {
                '1L': makeRecord('L3N6Q', 220, []),
                '1R': makeRecord('L3N6R', 220, []),
                '2LO': makeRecord('L4P7S', 220, []),
                '2LI': makeRecord('L4P7T', 220, []),
                '2RI': makeRecord('L4P7U', 220, []),
                '2RO': makeRecord('L4P7V', 220, []),
                '3LO': makeRecord('L5Q8W', 210, []),
                '3LI': makeRecord('L5Q8X', 210, []),
                '3RI': makeRecord('L5Q8Y', 210, []),
                '3RO': makeRecord('L5Q8Z', 210, []),
                '4LO': makeRecord('L6R1A', 210, []),
                '4LI': makeRecord('L6R1B', 210, []),
                '4RI': makeRecord('L6R1C', 210, []),
                '4RO': makeRecord('L6R1D', 210, []),
                '5LO': makeRecord('L7S2E', 200, [{ days: 6, code: 'L9T5F', note: '更换挂车胎' }]),
                '5LI': makeRecord('L7S2F', 200, []),
                '5RI': makeRecord('L7S2G', 200, []),
                '5RO': makeRecord('L7S2H', 200, [])
            },
            battery: makeRecord('B6N2Q', 210, []),
            plug: makeRecord('P1H8R', 160, [])
        };

        Object.keys(archive).forEach(function (key) {
            var arc = archive[key] || {};
            var latest = Number(arc.updatedAt) || 0;
            Object.keys(arc.tires || {}).forEach(function (pos) {
                var rec = arc.tires[pos];
                if (rec && Number(rec.updatedAt) > latest) latest = Number(rec.updatedAt);
            });
            ['battery', 'plug'].forEach(function (p) {
                if (arc[p] && Number(arc[p].updatedAt) > latest) latest = Number(arc[p].updatedAt);
            });
            arc.updatedAt = latest;
        });

        return { vehicles: vehicles, archive: archive, audit: [] };
    }

    function createDemoStore(opts) {
        opts = opts || {};
        var storageKey = opts.storageKey || DEFAULT_KEY;
        var listeners = [];
        var data = null;

        function load() {
            try {
                var raw = localStorage.getItem(storageKey);
                if (raw) {
                    var parsed = JSON.parse(raw);
                    if (parsed && parsed.vehicles && parsed.archive) return parsed;
                }
            } catch (e) { /* 隐私模式 / 脏数据 -> 重新播种 */ }
            var fresh = seed();
            persist(fresh);
            return fresh;
        }

        function persist(d) {
            try { localStorage.setItem(storageKey, JSON.stringify(d)); } catch (e) { /* ignore */ }
        }

        function payload() {
            return {
                vehicles: clone(data.vehicles || {}),
                archive: clone(data.archive || {})
            };
        }

        function emit() {
            var p = payload();
            listeners.slice().forEach(function (fn) {
                try { fn(p); } catch (e) { console.error('[HV demo] listener', e); }
            });
        }

        function ensure(key) {
            if (!data.archive[key]) data.archive[key] = { model: '', tires: {}, battery: null, plug: null, updatedAt: 0 };
            if (!data.archive[key].tires) data.archive[key].tires = {};
            return data.archive[key];
        }

        function save() {
            persist(data);
            emit();
        }

        data = load();

        return {
            watch: function (cb) {
                if (typeof cb !== 'function') return function () { };
                listeners.push(cb);
                setTimeout(function () {
                    if (listeners.indexOf(cb) >= 0) {
                        try { cb(payload()); } catch (e) { console.error('[HV demo] initial', e); }
                    }
                }, 30);
                return function () {
                    var i = listeners.indexOf(cb);
                    if (i >= 0) listeners.splice(i, 1);
                };
            },

            saveTire: function (key, pos, rec) {
                var arc = ensure(key);
                arc.tires[pos] = clone(rec);
                arc.updatedAt = Math.max(Number(arc.updatedAt) || 0, Number(rec.updatedAt) || Date.now());
                save();
                return Promise.resolve();
            },

            saveModel: function (key, modelId) {
                var arc = ensure(key);
                arc.model = modelId;
                arc.updatedAt = Date.now();
                save();
                return Promise.resolve();
            },

            saveSimple: function (key, part, rec) {
                var arc = ensure(key);
                arc[part] = clone(rec);
                arc.updatedAt = Math.max(Number(arc.updatedAt) || 0, Number(rec.updatedAt) || Date.now());
                save();
                return Promise.resolve();
            },

            audit: function (action, target, detail) {
                try {
                    if (!data.audit) data.audit = [];
                    data.audit.push({ at: Date.now(), by: BY, action: action, target: target, detail: detail });
                    if (data.audit.length > 300) data.audit.shift();
                    persist(data);
                } catch (e) { /* ignore */ }
                if (global.console) console.info('[HV audit]', action, target, detail);
            },

            reset: function () {
                data = seed();
                persist(data);
                emit();
                return Promise.resolve();
            },

            _dump: function () { return clone(data); }
        };
    }

    global.HVDemo = { createStore: createDemoStore };
})(window);
