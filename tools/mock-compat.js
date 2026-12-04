/* 离线冒烟用的假 supabase-compat.js（浏览器内运行，数据落 localStorage）
 *
 * 页面 import 的是 ./assets/js/supabase-compat.js，测试时把它整份替换掉，
 * 这样无需网络 / 无需 Supabase 就能把每个页面跑起来。
 * 数据用 Firebase 树形态（tms/orders/xxx）存在 localStorage，跨页共享。
 *
 * 与真实 compat 的差异（测试够用）：
 *   - update() 对「对象 → 对象」做浅合并，模拟 PostgREST 的部分更新
 *   - claimOrderDevice() 走本地 order_locks 节点
 */
function compatModule(dbKey) {
    return `
const KEY = ${JSON.stringify(dbKey)};
const listeners = new Set();

function load() { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; } }
function save(db) { localStorage.setItem(KEY, JSON.stringify(db)); }
function split(p) { return String(p || '').split('/').filter(Boolean); }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function getIn(db, parts) {
  let cur = db;
  for (const k of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[k];
  }
  return cur;
}
function notify() {
  const entries = Array.from(listeners);
  entries.forEach(l => setTimeout(() => {
    if (!listeners.has(l)) return;
    try { l.cb(snap(getIn(load(), split(l.path)))); } catch (e) { console.error(e); }
  }, 0));
}
function setIn(p, value, merge) {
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
  else if (merge && isPlainObject(cur[last]) && isPlainObject(value)) cur[last] = Object.assign({}, cur[last], clone(value));
  else cur[last] = clone(value);
  save(db);
  notify();
}
function snap(v) {
  const val = clone(v);
  return { val: () => (val === undefined ? null : val), exists: () => val !== undefined && val !== null };
}

export function initializeApp() { return { name: 'fake' }; }
export function getDatabase() { return { __isDatabase: true, ref: (p) => makeRef(p || '') }; }
function makeRef(path) {
  const r = {
    __isRef: true,
    path: String(path || ''),
    get key() { const parts = split(r.path); return parts.length ? parts[parts.length - 1] : null; },
    child(p) { return makeRef((r.path ? r.path + '/' : '') + p); },
    push(v) { return push(r, v); },
    set(v) { return set(r, v); },
    update(v) { return update(r, v); },
    remove() { return remove(r); },
    on(event, cb) { if (event === 'value') return onValue(r, cb); return () => {}; },
    once(event, cb) { if (event === 'value') return get(r).then(cb); return Promise.resolve(); },
    toString() { return r.path; }
  };
  return r;
}
export function ref(dbOrPath, path) {
  if (dbOrPath && dbOrPath.__isDatabase) return makeRef(path || '');
  if (dbOrPath && dbOrPath.__isRef) return makeRef((dbOrPath.path || '') + (path ? '/' + path : ''));
  if (typeof dbOrPath === 'string') return makeRef(path ? dbOrPath + '/' + path : dbOrPath);
  return makeRef(path || '');
}
export function child(r, p) { return makeRef((r.path ? r.path + '/' : '') + p); }
export function get(r) {
  const val = getIn(load(), split(r.path));
  if (r.__limit && val && typeof val === 'object') {
    const entries = Object.entries(val).sort((a, b) => {
      const at = (a[1] && (a[1].createdAt || a[1].at || 0)) || 0;
      const bt = (b[1] && (b[1].createdAt || b[1].at || 0)) || 0;
      return at - bt;
    });
    return Promise.resolve(snap(Object.fromEntries(entries.slice(-r.__limit))));
  }
  return Promise.resolve(snap(val));
}
export function set(r, v) { setIn(r.path, v, false); return Promise.resolve(); }
export function update(r, obj) {
  const base = r.path ? r.path + '/' : '';
  Object.keys(obj || {}).forEach(k => {
    const p = (k.indexOf('/') >= 0 && !base) ? k : base + k;
    setIn(p, obj[k], true);
  });
  return Promise.resolve();
}
export function push(r, v) {
  const key = 'K' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const p = (r.path ? r.path + '/' : '') + key;
  if (v !== undefined) setIn(p, v, false);
  const childRef = makeRef(p);
  const promise = Promise.resolve(childRef);
  childRef.then = (res, rej) => promise.then(res, rej);
  childRef.catch = (rej) => promise.catch(rej);
  return childRef;
}
export function remove(r) { setIn(r.path, null, false); return Promise.resolve(); }
export function runTransaction(r, fn) {
  const cur = clone(getIn(load(), split(r.path)));
  const next = fn(cur);
  if (next === undefined) return Promise.resolve({ committed: false });
  setIn(r.path, next, false);
  return Promise.resolve({ committed: true });
}
export function serverTimestamp() { return Date.now(); }
export function query(r, ...mods) {
  const lim = mods.find(m => m && m.__limitToLast);
  const q = makeRef(r.path);
  q.__limit = lim ? lim.n : 0;
  return q;
}
export function limitToLast(n) { return { __limitToLast: true, n: Number(n) || 1 }; }
export function onValue(r, cb, opt) {
  const entry = { path: r.path, cb: cb };
  const once = !!(opt && opt.onlyOnce);
  if (once) {
    setTimeout(() => { try { cb(snap(getIn(load(), split(r.path)))); } catch (e) { console.error(e); } }, 0);
    return () => {};
  }
  listeners.add(entry);
  setTimeout(() => { try { cb(snap(getIn(load(), split(r.path)))); } catch (e) { console.error(e); } }, 0);
  return () => listeners.delete(entry);
}
export function off() {}
export function getSchemaWarnings() { return []; }
export async function claimOrderDevice(orderId, deviceCode, deviceLabel) {
  const db = load();
  const orders = (db.tms && db.tms.orders) || {};
  if (!orders[orderId]) return { status: 'not_found' };
  if (!db.tms) db.tms = {};
  if (!db.tms.order_locks) db.tms.order_locks = {};
  const locks = db.tms.order_locks;
  if (!locks[orderId]) {
    locks[orderId] = { orderId: orderId, deviceCode: deviceCode, deviceLabel: deviceLabel || '', boundAt: Date.now(), lastSeenAt: Date.now(), confirmed: false };
    save(db);
    notify();
    return { status: 'bound', boundAt: locks[orderId].boundAt, confirmed: false };
  }
  if (locks[orderId].deviceCode === deviceCode) {
    return { status: 'ok', boundAt: locks[orderId].boundAt, confirmed: !!locks[orderId].confirmed };
  }
  if (!locks[orderId].confirmed) {
    locks[orderId] = { orderId: orderId, deviceCode: deviceCode, deviceLabel: deviceLabel || '', boundAt: Date.now(), lastSeenAt: Date.now(), confirmed: false };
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
}

module.exports = { compatModule };
