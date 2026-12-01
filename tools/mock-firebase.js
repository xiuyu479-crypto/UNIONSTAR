/* 离线联调用的 Firebase 兼容层（浏览器内运行，数据落 localStorage，跨页共享）
 * 仅实现本项目页面实际用到的 API：ref / onValue / get / set / update / push / remove
 * / runTransaction / query+limitToLast / serverTimestamp。
 */
const DBKEY = '__TMS_MOCKDB__';

const APP_MODULE = `
export function initializeApp() { return { name: '[DEFAULT]' }; }
`;

const DB_MODULE = `
const KEY = ${JSON.stringify(DBKEY)};
const listeners = [];
let LAST = null;

function load() {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; }
}
function save(db) { localStorage.setItem(KEY, JSON.stringify(db)); }
function split(p) { return String(p || '').split('/').filter(Boolean); }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function getIn(db, parts) {
  let cur = db;
  for (let i = 0; i < parts.length; i++) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}
function writeAt(p, value) {
  const db = load();
  const parts = split(p);
  if (!parts.length) { save(value || {}); return; }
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
}
function readAt(p) {
  const v = getIn(load(), split(p));
  return v === undefined ? null : v;
}
function snapOf(val, refObj) {
  const v = clone(val);
  return {
    val: () => v,
    exists: () => v !== null && v !== undefined,
    key: split(refObj && refObj.path).pop() || null
  };
}
function maybeLimit(refObj, val) {
  if (!refObj || !refObj.__limitLast || val === null || typeof val !== 'object') return val;
  const keys = Object.keys(val).sort();
  const keep = keys.slice(-refObj.__limitLast);
  const out = {};
  keep.forEach(k => { out[k] = val[k]; });
  return out;
}
function notify() {
  listeners.slice().forEach(l => {
    try { l.cb(snapOf(maybeLimit(l.ref, readAt(l.ref.path)), l.ref)); } catch (e) { console.error('mock listener', e); }
  });
}
LAST = localStorage.getItem(KEY) || '';
setInterval(() => {
  const raw = localStorage.getItem(KEY) || '';
  if (raw === LAST) return;
  LAST = raw;
  notify();
}, 80);

export function initializeApp() { return { name: '[DEFAULT]' }; }

export function getDatabase() {
  return { ref: p => ({ path: p || '' }) };
}

export function ref(db, p) {
  return { path: p === undefined ? (db && db.path) || '' : String(p) };
}

export function onValue(r, cb, opt) {
  const onlyOnce = !!(opt && typeof opt === 'object' && opt.onlyOnce);
  const entry = { path: r.path, cb: cb, ref: r };
  if (onlyOnce) { setTimeout(() => cb(snapOf(maybeLimit(r, readAt(r.path)), r)), 0); return () => {}; }
  listeners.push(entry);
  setTimeout(() => { try { cb(snapOf(maybeLimit(r, readAt(r.path)), r)); } catch (e) { console.error(e); } }, 0);
  return () => {
    const i = listeners.indexOf(entry);
    if (i >= 0) listeners.splice(i, 1);
  };
}

export function get(r) {
  return Promise.resolve(snapOf(maybeLimit(r, readAt(r.path)), r));
}

export function set(r, val) {
  writeAt(r.path, val);
  return Promise.resolve();
}

export function update(r, obj) {
  const base = r.path ? r.path + '/' : '';
  Object.keys(obj || {}).forEach(k => {
    writeAt(k.indexOf('/') >= 0 && !base ? k : base + k, obj[k]);
  });
  return Promise.resolve();
}

export function push(r, val) {
  const key = '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const p = (r.path ? r.path + '/' : '') + key;
  if (val !== undefined) writeAt(p, val);
  const promise = Promise.resolve({ key: key, name: key });
  promise.key = key;
  promise.name = key;
  return promise;
}

export function remove(r) {
  writeAt(r.path, null);
  return Promise.resolve();
}

export function runTransaction(r, fn) {
  return new Promise(resolve => {
    const cur = readAt(r.path);
    const next = fn(clone(cur));
    if (next === undefined) { resolve({ committed: false, snapshot: snapOf(cur, r) }); return; }
    writeAt(r.path, next);
    resolve({ committed: true, snapshot: snapOf(next, r) });
  });
}

export function query(r, limit) {
  return Object.assign({}, r, { __limitLast: limit && limit.__n });
}

export function limitToLast(n) { return { __n: n }; }

export function serverTimestamp() { return Date.now(); }

export function off(r, ev, cb) {
  if (!cb) return;
  const i = listeners.findIndex(l => l.cb === cb);
  if (i >= 0) listeners.splice(i, 1);
}

export function child(r, p) { return { path: (r.path ? r.path + '/' : '') + p }; }
`;

const CHART_STUB = `
window.Chart = function (ctx, cfg) { this.ctx = ctx; this.config = cfg; window.__chartCount = (window.__chartCount || 0) + 1; };
window.Chart.prototype.destroy = function () { window.__chartDestroyed = (window.__chartDestroyed || 0) + 1; };
window.Chart.prototype.update = function () {};
`;

const JSPDF_STUB = `
window.jspdf = window.jspdf || {};
window.jspdf.jsPDF = function () {
  return { addImage(){}, setFont(){}, setFontSize(){}, setTextColor(){}, text(){}, setDrawColor(){},
           setLineWidth(){}, line(){}, rect(){}, setFillColor(){}, save(){} };
};
`;

/* 兼容 SDK（index.html / fleetcost.html 用的是 firebase-app-compat.js 全局版） */
const COMPAT_APP_STUB = `
window.firebase = window.firebase || {};
window.firebase.initializeApp = function () { return { name: '[DEFAULT]' }; };
`;

const COMPAT_DB_STUB = `
(function () {
  const KEY = ${JSON.stringify(DBKEY)};
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; } }
  function save(db) { localStorage.setItem(KEY, JSON.stringify(db)); }
  function split(p) { return String(p || '').split('/').filter(Boolean); }
  function clone(v) { return v === undefined ? null : JSON.parse(JSON.stringify(v)); }
  function getIn(db, parts) { let c = db; for (let i = 0; i < parts.length; i++) { if (c == null) return undefined; c = c[parts[i]]; } return c; }
  function writeAt(p, v) {
    const db = load(); const parts = split(p); let c = db;
    for (let i = 0; i < parts.length - 1; i++) { const k = parts[i]; if (c[k] == null || typeof c[k] !== 'object') c[k] = {}; c = c[k]; }
    const last = parts[parts.length - 1];
    if (v === null || v === undefined) delete c[last]; else c[last] = clone(v);
    save(db);
  }
  function snap(v) { const val = clone(v); return { val: () => val, exists: () => val !== null }; }
  function Ref(p) { this.path = p; }
  Ref.prototype.on = function (ev, cb) {
    window.__compatRefs = window.__compatRefs || [];
    window.__compatRefs.push({ path: this.path, cb: cb });
    cb(snap(getIn(load(), split(this.path))));
    if (!window.__compatPoll) {
      window.__compatLast = localStorage.getItem(KEY) || '';
      window.__compatPoll = setInterval(function () {
        const raw = localStorage.getItem(KEY) || '';
        if (raw === window.__compatLast) return;
        window.__compatLast = raw;
        (window.__compatRefs || []).forEach(function (r) {
          try { r.cb(snap(getIn(load(), split(r.path)))); } catch (e) {}
        });
      }, 120);
    }
    return cb;
  };
  Ref.prototype.off = function () {};
  Ref.prototype.once = function () { return Promise.resolve(snap(getIn(load(), split(this.path)))); };
  Ref.prototype.push = function (v) {
    const key = '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const p = (this.path ? this.path + '/' : '') + key;
    if (v !== undefined) writeAt(p, v);
    const pr = Promise.resolve({ key: key }); pr.key = key; return pr;
  };
  Ref.prototype.set = function (v) { writeAt(this.path, v); return Promise.resolve(); };
  Ref.prototype.update = function (o) {
    const base = this.path ? this.path + '/' : '';
    Object.keys(o || {}).forEach(k => writeAt(base + k, o[k]));
    return Promise.resolve();
  };
  Ref.prototype.remove = function () { writeAt(this.path, null); return Promise.resolve(); };
  Ref.prototype.child = function (c) { return new Ref((this.path ? this.path + '/' : '') + c); };
  Ref.prototype.orderByChild = function () { return this; };
  Ref.prototype.limitToLast = function () { return this; };
  window.firebase = window.firebase || {};
  window.firebase.database = function () { return { ref: function (p) { return new Ref(p || ''); } }; };
})();
`;

module.exports = {
    DBKEY, APP_MODULE, DB_MODULE, CHART_STUB, JSPDF_STUB,
    COMPAT_APP_STUB, COMPAT_DB_STUB
};
