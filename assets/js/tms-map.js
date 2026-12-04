/* ==========================================================================
   tms-map.js — 公开地图能力（多地图源，互为兜底）
   --------------------------------------------------------------------------
   1) 底图：Leaflet（jsDelivr → unpkg 两个 CDN 依次尝试）
   2) 瓦片：OpenStreetMap / CARTO Voyager / Esri World Street 三个公开源，
           手动切换 + 连续加载失败自动切到下一个源（防单一源限流/被墙）
   3) 逆地理编码（坐标 → 最近地名）：Nominatim → Photon → BigDataCloud
   4) 路径规划（距离 + 路线）：OSRM 官方 → OSRM 镜像 → 直线估算兜底
   5) 地点搜索（地名 → 坐标）：Nominatim → Photon

   所有网络请求都有超时；全部失败时返回 null / 估算值，页面据此降级，
   不会阻塞原有业务（选点失败仍可手工填地址）。
   依赖：仅浏览器原生 API。经典脚本，挂在 window.TMS.map 上。
   ========================================================================== */
(function (global) {
    'use strict';

    var TMS = global.TMS = global.TMS || {};

    var LEAFLET_VERSION = '1.9.4';
    var LEAFLET_BASES = [
        'https://cdn.jsdelivr.net/npm/leaflet@' + LEAFLET_VERSION + '/dist/leaflet',
        'https://unpkg.com/leaflet@' + LEAFLET_VERSION + '/dist/leaflet'
    ];

    /* 公开底图源：至少两个，避免单一源访问受限 */
    var TILE_SOURCES = [
        {
            key: 'osm',
            label: 'OpenStreetMap',
            url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
            options: {
                maxZoom: 19,
                attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
            }
        },
        {
            key: 'carto',
            label: 'CARTO Voyager',
            url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
            options: {
                maxZoom: 19,
                subdomains: 'abcd',
                attribution: '&copy; OpenStreetMap &copy; <a href="https://carto.com/attributions" target="_blank" rel="noopener">CARTO</a>'
            }
        },
        {
            key: 'esri',
            label: 'Esri World Street',
            url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
            options: {
                maxZoom: 19,
                attribution: '&copy; <a href="https://www.esri.com/" target="_blank" rel="noopener">Esri</a>'
            }
        }
    ];

    /* 车队在赞比亚运营，默认中心放在卢萨卡 */
    var DEFAULT_CENTER = [-15.4167, 28.2833];

    var REQUEST_TIMEOUT = 9000;

    function withTimeout(promise, ms) {
        return new Promise(function (resolve, reject) {
            var done = false;
            var timer = setTimeout(function () {
                if (done) return;
                done = true;
                reject(new Error('timeout'));
            }, ms || REQUEST_TIMEOUT);
            promise.then(function (v) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(v);
            }, function (e) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                reject(e);
            });
        });
    }

    function fetchJson(url, options) {
        var opts = options || {};
        var controller = (typeof AbortController === 'function') ? new AbortController() : null;
        var init = { method: opts.method || 'GET', headers: opts.headers || {} };
        if (opts.body) init.body = opts.body;
        if (controller) init.signal = controller.signal;
        var p = fetch(url, init).then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        });
        return withTimeout(p, opts.timeout || REQUEST_TIMEOUT).catch(function (e) {
            if (controller) { try { controller.abort(); } catch (err) { /* ignore */ } }
            throw e;
        });
    }

    function isNum(v) {
        return typeof v === 'number' && isFinite(v);
    }

    function validPoint(p) {
        return !!p && isNum(Number(p.lat)) && isNum(Number(p.lng)) &&
            !(Number(p.lat) === 0 && Number(p.lng) === 0);
    }

    /* ------------------------------------------------------------------
       Leaflet 懒加载（两个 CDN 依次尝试，全部失败返回 false）
    ------------------------------------------------------------------ */
    var leafletPromise = null;

    function loadLeafletFrom(base) {
        return new Promise(function (resolve) {
            var settled = false;
            function done(ok) {
                if (settled) return;
                settled = true;
                resolve(!!ok && !!global.L);
            }
            var css = document.createElement('link');
            css.rel = 'stylesheet';
            css.href = base + '.css';
            document.head.appendChild(css);
            var js = document.createElement('script');
            js.src = base + '.js';
            js.async = true;
            js.onload = function () { done(true); };
            js.onerror = function () { done(false); };
            document.head.appendChild(js);
            setTimeout(function () { done(!!global.L); }, 7000);
        });
    }

    function ensureLeaflet() {
        if (global.L) return Promise.resolve(true);
        if (leafletPromise) return leafletPromise;
        leafletPromise = LEAFLET_BASES.reduce(function (chain, base) {
            return chain.then(function (ok) { return ok ? true : loadLeafletFrom(base); });
        }, Promise.resolve(false)).then(function (ok) {
            if (!ok) leafletPromise = null; // 允许下次重试
            return ok;
        });
        return leafletPromise;
    }

    /* ------------------------------------------------------------------
       底图源探测：并行探一次瓦片，按原顺序取第一个可达的源
       （很多网络里 openstreetmap.org 的瓦片被墙，等 tileerror 会白屏很久）
    ------------------------------------------------------------------ */
    function tileUrlFor(src, z, x, y) {
        var sub = (src.options && src.options.subdomains) ? String(src.options.subdomains).charAt(0) : 'a';
        return src.url
            .replace('{s}', sub)
            .replace('{z}', String(z))
            .replace('{x}', String(x))
            .replace('{y}', String(y))
            .replace('{r}', '');
    }

    function probeSource(src, timeoutMs) {
        var controller = (typeof AbortController === 'function') ? new AbortController() : null;
        var init = { mode: 'no-cors' };
        if (controller) init.signal = controller.signal;
        var p;
        try { p = fetch(tileUrlFor(src, 6, 33, 31), init); } catch (e) { return Promise.resolve(false); }
        return withTimeout(p, timeoutMs || 3500).then(function () {
            return true;
        }, function () {
            if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
            return false;
        });
    }

    function pickReachableSource(preferredKey, timeoutMs) {
        var probes = TILE_SOURCES.map(function (src) {
            return probeSource(src, timeoutMs).then(function (ok) { return { src: src, ok: ok }; });
        });
        return Promise.all(probes).then(function (results) {
            var okKeys = results.filter(function (r) { return r.ok; }).map(function (r) { return r.src.key; });
            if (preferredKey && okKeys.indexOf(preferredKey) >= 0) {
                return TILE_SOURCES.filter(function (s) { return s.key === preferredKey; })[0];
            }
            for (var i = 0; i < TILE_SOURCES.length; i++) {
                if (okKeys.indexOf(TILE_SOURCES[i].key) >= 0) return TILE_SOURCES[i];
            }
            return TILE_SOURCES[0]; // 全不可达：先用第一个，靠 tileerror 自动换源兜底
        });
    }

    /* ------------------------------------------------------------------
       创建地图：返回 { map, getSource, setSource, onSourceChange, sources }
       - 连续瓦片失败自动切到下一个源
    ------------------------------------------------------------------ */
    function createMap(container, opts) {
        var o = opts || {};
        if (!global.L) throw new Error('Leaflet 未加载');
        var el = (typeof container === 'string') ? document.getElementById(container) : container;
        if (!el) throw new Error('地图容器不存在');

        var center = (o.center && isNum(Number(o.center[0])) && isNum(Number(o.center[1])))
            ? [Number(o.center[0]), Number(o.center[1])]
            : DEFAULT_CENTER.slice();
        var map = global.L.map(el, {
            zoomControl: o.zoomControl !== false,
            attributionControl: true
        }).setView(center, o.zoom || 12);

        var sourceIndex = 0;
        var layer = null;
        var listeners = [];
        var errCount = 0;
        var errTimer = null;
        var autoSwitch = o.autoSwitch !== false;

        if (o.sourceKey) {
            var idx = TILE_SOURCES.map(function (s) { return s.key; }).indexOf(o.sourceKey);
            if (idx >= 0) sourceIndex = idx;
        }

        function notify() {
            var src = TILE_SOURCES[sourceIndex];
            listeners.slice().forEach(function (fn) {
                try { fn(src); } catch (e) { /* ignore */ }
            });
        }

        function applySource() {
            var src = TILE_SOURCES[sourceIndex];
            if (layer) { try { map.removeLayer(layer); } catch (e) { /* ignore */ } }
            layer = global.L.tileLayer(src.url, src.options).addTo(map);
            errCount = 0;
            if (errTimer) { clearTimeout(errTimer); errTimer = null; }
            layer.on('tileerror', function () {
                if (!autoSwitch) return;
                errCount++;
                if (errTimer) return;
                errTimer = setTimeout(function () {
                    errTimer = null;
                    if (errCount >= 6 && sourceIndex < TILE_SOURCES.length - 1) {
                        sourceIndex++;
                        applySource();
                        notify();
                    } else {
                        errCount = 0;
                    }
                }, 2500);
            });
            notify();
        }

        applySource();

        return {
            map: map,
            sources: TILE_SOURCES,
            getSource: function () { return TILE_SOURCES[sourceIndex]; },
            setSource: function (key) {
                var i = TILE_SOURCES.map(function (s) { return s.key; }).indexOf(key);
                if (i < 0 || i === sourceIndex) return;
                sourceIndex = i;
                applySource();
            },
            onSourceChange: function (fn) { if (typeof fn === 'function') listeners.push(fn); },
            invalidate: function () { try { map.invalidateSize(); } catch (e) { /* ignore */ } },
            destroy: function () {
                listeners = [];
                try { map.remove(); } catch (e) { /* ignore */ }
            }
        };
    }

    /* ------------------------------------------------------------------
       逆地理编码：坐标 → 最近地名
       三个服务并行请求，按 Nominatim → Photon → BigDataCloud 的顺序取第一个成功的结果
       （并行是为了在某个源被墙 / 超时时不必干等它超时）
       返回 { name, source } 或 null
    ------------------------------------------------------------------ */
    function pick(addr, keys) {
        for (var i = 0; i < keys.length; i++) {
            var v = addr && addr[keys[i]];
            if (v && String(v).trim()) return String(v).trim();
        }
        return '';
    }

    function composeName(parts) {
        var out = [];
        parts.forEach(function (p) {
            if (p && out.indexOf(p) === -1) out.push(p);
        });
        return out.join(', ');
    }

    function reverseNominatim(lat, lng, lang) {
        var url = 'https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=' + lat + '&lon=' + lng +
            '&zoom=18&addressdetails=1&accept-language=' + encodeURIComponent(lang || 'zh-CN,zh,en');
        return fetchJson(url).then(function (j) {
            if (!j || (!j.display_name && !j.address)) throw new Error('empty');
            var a = j.address || {};
            var place = pick(a, ['city', 'town', 'village', 'municipality', 'suburb', 'neighbourhood', 'hamlet', 'county', 'state_district']);
            var state = pick(a, ['state', 'region', 'province']);
            var country = pick(a, ['country']);
            var road = pick(a, ['road', 'pedestrian', 'industrial', 'amenity']);
            var name = composeName([road, place, state, country]) || String(j.display_name || '').split(',').slice(0, 3).join(',').trim();
            if (!name) throw new Error('empty');
            return { name: name, source: 'Nominatim (OpenStreetMap)' };
        });
    }

    function reversePhoton(lat, lng) {
        var url = 'https://photon.komoot.io/reverse?lon=' + lng + '&lat=' + lat + '&lang=en';
        return fetchJson(url).then(function (j) {
            var f = j && j.features && j.features[0];
            if (!f || !f.properties) throw new Error('empty');
            var p = f.properties;
            var name = composeName([p.name, p.city || p.town || p.village || p.county, p.state, p.country]);
            if (!name) throw new Error('empty');
            return { name: name, source: 'Photon (OpenStreetMap)' };
        });
    }

    function reverseBigDataCloud(lat, lng, lang) {
        var url = 'https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=' + lat + '&longitude=' + lng +
            '&localityLanguage=' + encodeURIComponent((lang || 'zh').slice(0, 2));
        return fetchJson(url).then(function (j) {
            if (!j) throw new Error('empty');
            var name = composeName([
                j.locality || j.city || j.principalSubdivision,
                j.principalSubdivision,
                j.countryName
            ]);
            if (!name) throw new Error('empty');
            return { name: name, source: 'BigDataCloud' };
        });
    }

    // 并行尝试多个来源，按 tries 的顺序取第一个成功结果
    function firstOf(tries) {
        var jobs = tries.map(function (fn) {
            return fn().then(function (v) { return { ok: true, v: v }; }, function () { return { ok: false }; });
        });
        return Promise.all(jobs).then(function (rs) {
            for (var i = 0; i < rs.length; i++) if (rs[i].ok) return rs[i].v;
            return null;
        });
    }

    function reverseGeocode(lat, lng, lang) {
        if (!isNum(Number(lat)) || !isNum(Number(lng))) return Promise.resolve(null);
        var la = Number(lat), ln = Number(lng);
        return firstOf([
            function () { return reverseNominatim(la, ln, lang); },
            function () { return reversePhoton(la, ln); },
            function () { return reverseBigDataCloud(la, ln, lang); }
        ]);
    }

    /* ------------------------------------------------------------------
       路径规划：返回 { distanceKm, durationMin, geometry:[[lat,lng],...], source, approx }
       - OSRM 官方 → OSRM 镜像 → 直线距离估算（approx=true）
    ------------------------------------------------------------------ */
    function osrmRoute(base, from, to) {
        var url = base + '/route/v1/driving/' + from.lng + ',' + from.lat + ';' + to.lng + ',' + to.lat +
            '?overview=full&geometries=geojson&alternatives=false&steps=false';
        return fetchJson(url).then(function (j) {
            var r = j && j.routes && j.routes[0];
            if (!r || !r.geometry || !r.geometry.coordinates || !r.geometry.coordinates.length) throw new Error('no route');
            return {
                distanceKm: Math.round((Number(r.distance) / 1000) * 10) / 10,
                durationMin: r.duration ? Math.round(Number(r.duration) / 60) : null,
                geometry: r.geometry.coordinates.map(function (c) { return [Number(c[1]), Number(c[0])]; }),
                source: base.indexOf('routing.openstreetmap.de') >= 0 ? 'OSRM (openstreetmap.de)' : 'OSRM (project-osrm.org)',
                approx: false
            };
        });
    }

    function haversineKm(a, b) {
        var R = 6371, rad = Math.PI / 180;
        var dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
        var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
        return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
    }

    function estimateRoute(from, to) {
        var straight = haversineKm(from, to);
        // 公路里程通常比直线长 20%~30%，取 1.25 作为估算系数
        var km = Math.round(straight * 1.25 * 10) / 10;
        return {
            distanceKm: km,
            durationMin: Math.round(km / 45 * 60), // 按 45 km/h 粗估
            geometry: [[from.lat, from.lng], [to.lat, to.lng]],
            source: '直线估算（地图路径服务不可用）',
            approx: true
        };
    }

    function route(from, to) {
        if (!validPoint(from) || !validPoint(to)) return Promise.resolve(null);
        var a = { lat: Number(from.lat), lng: Number(from.lng) };
        var b = { lat: Number(to.lat), lng: Number(to.lng) };
        return firstOf([
            function () { return osrmRoute('https://router.project-osrm.org', a, b); },
            function () { return osrmRoute('https://routing.openstreetmap.de/routed-car', a, b); }
        ]).then(function (hit) {
            return hit || estimateRoute(a, b);
        });
    }

    /* ------------------------------------------------------------------
       地点搜索：地名 → 候选坐标
    ------------------------------------------------------------------ */
    function searchNominatim(q) {
        var url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&addressdetails=0&q=' + encodeURIComponent(q);
        return fetchJson(url).then(function (arr) {
            if (!arr || !arr.length) throw new Error('empty');
            return arr.map(function (it) {
                return { name: String(it.display_name || ''), lat: Number(it.lat), lng: Number(it.lon), source: 'Nominatim' };
            }).filter(function (it) { return validPoint(it); });
        });
    }

    function searchPhoton(q) {
        var url = 'https://photon.komoot.io/api/?limit=6&lang=en&q=' + encodeURIComponent(q);
        return fetchJson(url).then(function (j) {
            var list = (j && j.features) || [];
            if (!list.length) throw new Error('empty');
            return list.map(function (f) {
                var p = f.properties || {};
                var c = (f.geometry && f.geometry.coordinates) || [];
                return {
                    name: composeName([p.name, p.city || p.town || p.village, p.state, p.country]),
                    lat: Number(c[1]),
                    lng: Number(c[0]),
                    source: 'Photon'
                };
            }).filter(function (it) { return validPoint(it); });
        });
    }

    function searchPlace(q) {
        var text = String(q || '').trim();
        if (!text) return Promise.resolve([]);
        return firstOf([
            function () { return searchNominatim(text); },
            function () { return searchPhoton(text); }
        ]).then(function (hit) { return hit || []; });
    }

    function fmtKm(km) {
        var n = Number(km);
        if (!isFinite(n)) return '—';
        return (Math.round(n * 10) / 10) + ' km';
    }

    function fmtMin(min) {
        var n = Number(min);
        if (!isFinite(n) || n <= 0) return '—';
        var h = Math.floor(n / 60), m = Math.round(n % 60);
        return (h ? h + ' h ' : '') + m + ' min';
    }

    TMS.map = {
        TILE_SOURCES: TILE_SOURCES,
        DEFAULT_CENTER: DEFAULT_CENTER,
        ensureLeaflet: ensureLeaflet,
        pickReachableSource: pickReachableSource,
        createMap: createMap,
        reverseGeocode: reverseGeocode,
        route: route,
        searchPlace: searchPlace,
        validPoint: validPoint,
        haversineKm: haversineKm,
        fmtKm: fmtKm,
        fmtMin: fmtMin
    };

})(window);
