import { supabase } from './supabase-client.js';
import {
  newId, num, readClients, readClient, writeClient, deleteClient,
  readDrivers, readDriver, writeDriver, deleteDriver,
  readVehicles, readVehicle, writeVehicle, writeVehicleDocs, deleteVehicle,
  readDispatch, readDispatchOne, writeDispatch, deleteDispatch,
  readOrders, readOrder, writeOrder, deleteOrder,
  readOrderLocation, writeOrderLocationPublic, deleteOrderLocation,
  readOrderLocks, readOrderLock, deleteOrderLock, claimOrderDevice,
  confirmOrderDevice, driverSelfCheck, closeDriverDispatch, submitDriverExpense,
  updateOrderPayments, updateOrderExpenses,
  readFleetLogs, writeFleetLog, deleteFleetLog,
  readParts, writePart, deletePart, readPartQty, writePartQty,
  readPartMoves, writePartMove,
  readMaintenanceLogs, writeMaintenanceLog, deleteMaintenanceLog,
  readOa, writeOa, deleteOa,
  readAttendanceUsers, readAttendanceUser, writeAttendanceUser, deleteAttendanceUser,
  readAttendanceLocations, readAttendanceLocation, writeAttendanceLocation, deleteAttendanceLocation,
  readAttendanceSchedule, writeAttendanceSchedule, deleteAttendanceSchedule,
  readAttendanceSchedules,
  readAttendanceSettings, writeAttendanceSettings,
  readAttendanceLogs, readAttendanceLogsAll, readAttendanceLog, writeAttendanceLog,
  deleteAttendanceLog, deleteAttendanceLogsByDate,
  readFxRates, writeFxRate, readFxCurrencies, writeFxCurrencies,
  readSla, writeSla, readFuel, writeFuel,
  readAudit, writeAudit,
  readDriverAdvances, writeDriverAdvance, deleteDriverAdvance,
  writeOrderDraft, readOrderDrafts, readOrderDraft, deleteOrderDraft,
  getSchemaWarnings
} from './supabase-mappers.js';

function segs(path) {
  let p = String(path || '').replace(/^\/+|\/+$/g, '');
  if (p === 'tms') p = '';
  else if (p.startsWith('tms/')) p = p.slice(4);
  return p ? p.split('/').filter(Boolean) : [];
}

function makeSnapshot(value) {
  return {
    val: () => value === undefined ? null : value,
    exists: () => value !== undefined && value !== null
  };
}

function makeRef(path) {
  const full = String(path || '').replace(/^\/+|\/+$/g, '');
  const parts = segs(full);
  const ref = {
    __isRef: true,
    path: full ? (full.startsWith('tms/') ? full : 'tms/' + full) : '',
    key: parts.length ? parts[parts.length - 1] : null,
    child(childPath) {
      const p = String(childPath || '').replace(/^\/+|\/+$/g, '');
      return makeRef((this.path ? this.path + '/' : '') + p);
    },
    push(value) { return push(this, value); },
    set(value) { return set(this, value); },
    update(value) { return update(this, value); },
    remove() { return remove(this); },
    on(event, callback, errorCallback) {
      if (event === 'value') return onValue(this, callback);
      return () => {};
    },
    once(event, callback) {
      if (event === 'value') return get(this).then(callback);
      return Promise.resolve();
    },
    toString() { return this.path; }
  };
  return ref;
}

const DATABASE = {
  __isDatabase: true,
  ref(path = '') { return makeRef(path); },
  app: { name: 'unionstar-supabase' }
};

export function initializeApp(config) {
  return { name: 'unionstar-supabase', options: config || {} };
}

export function getDatabase() {
  return DATABASE;
}

export function ref(dbOrPath, path) {
  if (dbOrPath && dbOrPath.__isDatabase) return makeRef(path || '');
  if (dbOrPath && dbOrPath.__isRef) return makeRef((dbOrPath.path || '') + '/' + (path || ''));
  if (typeof dbOrPath === 'string') {
    if (!path) return makeRef(dbOrPath);
    return makeRef(String(dbOrPath).replace(/\/+$/, '') + '/' + path);
  }
  return makeRef(path || '');
}

export function serverTimestamp() {
  return Date.now();
}

export function query(refObj, ...mods) {
  return {
    __isQuery: true,
    ref: refObj,
    limit: mods.find((m) => m && m.__limitToLast)?.n || null
  };
}

export function limitToLast(n) {
  return { __limitToLast: true, n: Number(n) || 1 };
}

async function readValue(path) {
  const s = segs(path);
  const root = s[0];
  switch (root) {
    case 'clients': {
      if (s.length === 1) return readClients();
      const c = await readClient(s[1]);
      if (!c) return null;
      if (s[2] === 'contacts') return c.contacts || [];
      return s[2] ? c[s[2]] : c;
    }
    case 'drivers': {
      if (s.length === 1) return readDrivers();
      if (s.length >= 3) return readDriver(s[2]);
      return readDriver(s[1]);
    }
    case 'vehicles': {
      if (s.length === 1) return readVehicles();
      const v = await readVehicle(s[1]);
      if (!v) return null;
      if (s[2] === 'docs') return v.docs || {};
      return s[2] ? v[s[2]] : v;
    }
    case 'dispatch': {
      if (s.length === 1) return readDispatch();
      const d = await readDispatchOne(s[1]);
      if (!d) return null;
      return s[2] ? d[s[2]] : d;
    }
    case 'orders':
    case 'completed_orders': {
      const archived = root === 'completed_orders';
      if (s.length === 1) return readOrders(archived);
      const o = await readOrder(s[1]);
      if (!o) return null;
      return s[2] ? o[s[2]] : o;
    }
    case 'order_locations': {
      if (s.length === 1) return {};
      return readOrderLocation(s[1]);
    }
    case 'order_locks': {
      if (s.length <= 1) return readOrderLocks();
      return readOrderLock(s[1]);
    }
    case 'fleetFinance': {
      const all = await readFleetLogs();
      if (s.length <= 1) return all;
      const row = all[s[1]];
      return s[2] && row ? row[s[2]] : row;
    }
    case 'parts_catalog': {
      const all = await readParts();
      if (s.length === 1) return all;
      const row = all[s[1]];
      return s[2] && row ? row[s[2]] : row;
    }
    case 'parts_moves': {
      const all = await readPartMoves();
      if (s.length === 1) return all;
      return all[s[1]] || null;
    }
    case 'maintenance_logs': {
      const all = await readMaintenanceLogs();
      if (s.length === 1) return all;
      return all[s[1]] || null;
    }
    case 'oa': {
      if (!s[1]) {
        const types = ['driver_expenses', 'public_expenses', 'vehicle_requests', 'leave_requests', 'outing_requests'];
        const pairs = await Promise.all(types.map(async (t) => [t, await readOa(t)]));
        return Object.fromEntries(pairs);
      }
      const all = await readOa(s[1]);
      if (s.length <= 2) return all;
      const row = all[s[2]];
      return s[3] && row ? row[s[3]] : row;
    }
    case 'attendance': {
      if (s[1] === 'users') {
        if (s.length <= 2) return readAttendanceUsers();
        return readAttendanceUser(s[2]);
      }
      if (s[1] === 'locations') {
        if (s.length <= 2) return readAttendanceLocations();
        return readAttendanceLocation(s[2]);
      }
      if (s[1] === 'schedules') {
        if (s.length <= 2) return readAttendanceSchedules();
        return readAttendanceSchedule(s[2]);
      }
      if (s[1] === 'settings') return readAttendanceSettings();
      if (s[1] === 'logs') {
        if (s.length <= 2) return readAttendanceLogsAll();
        if (s.length === 3) return readAttendanceLogs(s[2]);
        return readAttendanceLog(s[2], s[3]);
      }
      return null;
    }
    case 'fx': {
      if (s[1] === 'rates') return readFxRates();
      if (s[1] === 'currencies') return readFxCurrencies();
      return null;
    }
    case 'timeliness': {
      if (s[1] === 'sla') return readSla();
      if (s[1] === 'fuel') return readFuel();
      return null;
    }
    case 'audit_logs':
      return readAudit();
    case 'driver_advances':
      return readDriverAdvances();
    case 'order_drafts':
      if (s.length <= 1) return readOrderDrafts();
      return readOrderDraft(s[1]);
    default:
      throw new Error('Unsupported Supabase path: ' + path);
  }
}

async function writeValue(path, payload, partial = false) {
  const s = segs(path);
  const root = s[0];
  switch (root) {
    case 'clients':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writeClient(id, value, false);
      } else {
        await writeClient(s[1], payload, partial);
      }
      return;
    case 'drivers':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writeDriver(id, value, false);
      } else if (s.length === 2) {
        await writeDriver(s[1], payload, partial);
      } else {
        await writeDriver(s[2], payload, partial, s[1]);
      }
      return;
    case 'vehicles':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writeVehicle(id, value, false);
      } else if (s.length === 2) {
        await writeVehicle(s[1], payload, partial);
      } else if (s[2] === 'docs') {
        await writeVehicleDocs(s[1], payload || {});
      } else {
        await writeVehicle(s[1], { [s[2]]: payload }, true);
      }
      return;
    case 'dispatch':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writeDispatch(id, value, false);
      } else if (s.length === 2) {
        await writeDispatch(s[1], payload, partial);
      } else {
        await writeDispatch(s[1], { [s[2]]: payload }, true);
      }
      return;
    case 'orders':
    case 'completed_orders':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writeOrder(id, value, false);
      } else if (s.length === 2) {
        await writeOrder(s[1], payload, partial);
      } else if (s[2] === 'payments') {
        await updateOrderPayments(s[1], payload || []);
      } else if (s[2] === 'expenses') {
        await updateOrderExpenses(s[1], payload || []);
      } else if (s[2] === 'issues') {
        await writeOrder(s[1], { issues: payload || [] }, true);
      } else if (s[2] === 'statusTimestamps') {
        await writeOrder(s[1], { statusTimestamps: payload || {} }, true);
      } else if (s[2] === 'location') {
        await writeOrderLocationPublic(s[1], payload);
      } else {
        await writeOrder(s[1], { [s[2]]: payload }, true);
      }
      return;
    case 'order_locations':
      if (s.length === 2) await writeOrderLocationPublic(s[1], payload);
      return;
    case 'order_locks':
      // 设备绑定只能通过 bind_order_device() 建立或校验，客户端不可直接写入
      throw new Error('order_locks is write-protected; use claimOrderDevice()');
    case 'fleetFinance':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writeFleetLog(id, value, false);
      } else if (s.length === 2) {
        await writeFleetLog(s[1], payload, partial);
      } else if (s.length === 3) {
        await writeFleetLog(s[1], { [s[2]]: payload }, true);
      }
      return;
    case 'parts_catalog':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writePart(id, value, false);
      } else if (s.length === 2) {
        await writePart(s[1], payload, partial);
      } else if (s[2] === 'qty') {
        await writePartQty(s[1], num(payload, 0));
      } else {
        await writePart(s[1], { [s[2]]: payload }, true);
      }
      return;
    case 'parts_moves':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writePartMove(id, value);
      } else {
        await writePartMove(s[1], payload);
      }
      return;
    case 'maintenance_logs':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writeMaintenanceLog(id, value);
      } else {
        await writeMaintenanceLog(s[1], payload);
      }
      return;
    case 'oa':
      if (s.length === 2) {
        for (const [id, value] of Object.entries(payload || {})) await writeOa(s[1], id, value, false);
      } else {
        await writeOa(s[1], s[2], payload, partial);
      }
      return;
    case 'attendance':
      if (s[1] === 'users') {
        if (s.length === 2) {
          for (const [id, value] of Object.entries(payload || {})) await writeAttendanceUser(id, value);
        } else {
          await writeAttendanceUser(s[2], payload);
        }
      } else if (s[1] === 'schedules') {
        if (s.length === 2) {
          for (const [id, value] of Object.entries(payload || {})) await writeAttendanceSchedule(id, value, false);
        } else {
          await writeAttendanceSchedule(s[2], payload, partial);
        }
      } else if (s[1] === 'locations') {
        if (s.length === 2) {
          for (const [id, value] of Object.entries(payload || {})) await writeAttendanceLocation(id, value, false);
        } else {
          await writeAttendanceLocation(s[2], payload, partial);
        }
      } else if (s[1] === 'settings') {
        await writeAttendanceSettings(payload, partial);
      } else if (s[1] === 'logs') {
        await writeAttendanceLog(s[2], s[3], payload, partial);
      }
      return;
    case 'fx':
      if (s[1] === 'rates') {
        if (s.length === 2) {
          for (const [id, value] of Object.entries(payload || {})) await writeFxRate(id, value);
        } else {
          await writeFxRate(s[2], payload);
        }
      } else if (s[1] === 'currencies') {
        await writeFxCurrencies(payload);
      }
      return;
    case 'timeliness':
      if (s[1] === 'sla') await writeSla(payload);
      if (s[1] === 'fuel') await writeFuel(payload);
      return;
    case 'audit_logs':
      await writeAudit(payload);
      return;
    case 'driver_advances':
      if (s.length === 1) {
        for (const [id, value] of Object.entries(payload || {})) await writeDriverAdvance(id, value);
      } else {
        await writeDriverAdvance(s[1], payload);
      }
      return;
    case 'order_drafts':
      await writeOrderDraft(s[1], payload);
      return;
    default:
      throw new Error('Unsupported Supabase path: ' + path);
  }
}

async function removeValue(path) {
  const s = segs(path);
  const root = s[0];
  switch (root) {
    case 'clients': return deleteClient(s[1]);
    case 'drivers': return deleteDriver(s[2] || s[1]);
    case 'vehicles': return deleteVehicle(s[1]);
    case 'dispatch': return deleteDispatch(s[1]);
    case 'orders':
    case 'completed_orders': return deleteOrder(s[1]);
    case 'order_locations': return deleteOrderLocation(s[1]);
    case 'order_locks': return deleteOrderLock(s[1]);
    case 'fleetFinance': return deleteFleetLog(s[1]);
    case 'parts_catalog': return deletePart(s[1]);
    case 'maintenance_logs': return deleteMaintenanceLog(s[1]);
    case 'order_drafts': return deleteOrderDraft(s[1]);
    case 'oa': return deleteOa(s[1], s[2]);
    case 'attendance':
      if (s[1] === 'users') return deleteAttendanceUser(s[2]);
      if (s[1] === 'locations') return deleteAttendanceLocation(s[2]);
      if (s[1] === 'schedules') return deleteAttendanceSchedule(s[2]);
      if (s[1] === 'logs') {
        if (s.length === 3) return deleteAttendanceLogsByDate(s[2]);
        if (s.length >= 4) return deleteAttendanceLog(s[2], s[3]);
      }
      return;
    case 'driver_advances': return deleteDriverAdvance(s[1]);
    default:
      throw new Error('Unsupported delete path: ' + path);
  }
}

/* ------------------------------------------------------------------ */
/* Local change notification                                           */
/* ------------------------------------------------------------------ */
/* Firebase 的 onValue 会在写入后立刻把新数据推回页面。
   Supabase 靠 Realtime 推送，但 Realtime 需要表加入 publication，
   且 WebSocket 可能被代理/网络拦截。为保证写完立即刷新，
   这里在写入成功后本地触发一次重新读取，作为实时推送的兜底。 */
const localListeners = new Set();
let notifyTimer = null;

/* 同一浏览器的多个标签页之间同步：任意一页写入后，
   其他页面也会重新读取，避免"这页改了那页不更新"。 */
let syncChannel = null;
try {
  if (typeof BroadcastChannel === 'function') {
    syncChannel = new BroadcastChannel('tms-data-sync');
    syncChannel.onmessage = () => notifyLocal(false);
  }
} catch (e) { syncChannel = null; }

function notifyLocal(broadcast = true) {
  if (notifyTimer) return;
  if (broadcast && syncChannel) {
    try { syncChannel.postMessage({ at: Date.now() }); } catch (e) { /* ignore */ }
  }
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    localListeners.forEach((entry) => {
      if (!entry.stopped) entry.emit();
    });
  }, 120);
}

export async function get(refOrQuery) {
  if (refOrQuery && refOrQuery.__isQuery) {
    const value = await readValue(refOrQuery.ref.path);
    if (!value || !refOrQuery.limit) return makeSnapshot(value);
    const entries = Object.entries(value).sort((a, b) => {
      const at = (a[1] && (a[1].createdAt || a[1].at || 0)) || 0;
      const bt = (b[1] && (b[1].createdAt || b[1].at || 0)) || 0;
      return at - bt;
    });
    return makeSnapshot(Object.fromEntries(entries.slice(-refOrQuery.limit)));
  }
  return makeSnapshot(await readValue(refOrQuery.path));
}

export async function set(refObj, value) {
  try {
    if (value === null || value === undefined) {
      await removeValue(refObj.path);
      return;
    }
    await writeValue(refObj.path, value, false);
  } finally {
    notifyLocal();
  }
}

export async function update(refObj, value) {
  try {
    const path = refObj.path;
    if (!path || segs(path).length === 0) {
      for (const [key, val] of Object.entries(value || {})) {
        if (val === null) {
          if (/^tms\/orders\//.test(key)) {
            const id = segs(key)[1];
            await writeOrder(id, { archivedAt: Date.now() }, true);
          } else {
            await removeValue(key);
          }
        } else {
          await writeValue(key, val, false);
        }
      }
      return;
    }
    const parts = segs(path);
    const collectionRoots = ['clients', 'orders', 'completed_orders', 'dispatch', 'vehicles', 'drivers', 'parts_catalog', 'parts_moves', 'maintenance_logs', 'driver_advances', 'audit_logs'];
    if (collectionRoots.includes(parts[0]) && parts.length === 1) {
      for (const [key, val] of Object.entries(value || {})) {
        await writeValue(path + '/' + key, val, false);
      }
      return;
    }
    if (parts[0] === 'fleetFinance' && parts.length === 2) {
      for (const [key, val] of Object.entries(value || {})) {
        await writeValue(path + '/' + key, val, false);
      }
      return;
    }
    await writeValue(path, value, true);
  } finally {
    notifyLocal();
  }
}

/* 不能用 async：Firebase 的 push() 同步返回一个 Ref（可再 .key / .child()），
   同时它又是 thenable，可以 await。若声明成 async，返回值会变成 Promise，
   调用方 push(...) 后取 .key 就得到 undefined，写入路径随之变成 undefined。 */
export function push(refObj, value) {
  let id = newId();
  const parts = segs(refObj.path);
  if (parts[0] === 'fx' && parts[1] === 'rates') id = String(Date.now());
  const child = makeRef(refObj.path + '/' + id);
  if (value !== undefined) {
    const promise = set(child, value);
    child.then = (resolve, reject) => promise.then(resolve, reject);
    child.catch = (reject) => promise.catch(reject);
  }
  return child;
}

export async function remove(refObj) {
  try {
    await removeValue(refObj.path);
  } finally {
    notifyLocal();
  }
}

export async function runTransaction(refObj, updater) {
  const s = segs(refObj.path);
  const current = await readValue(refObj.path);
  const next = updater(current);
  if (next === undefined) return { committed: false };
  if (s[0] === 'orders' || s[0] === 'completed_orders') {
    if (s[2] === 'payments') await updateOrderPayments(s[1], next || []);
    else if (s[2] === 'expenses') await updateOrderExpenses(s[1], next || []);
    else await writeValue(refObj.path, next, false);
  } else if (s[0] === 'order_locations') {
    await writeOrderLocationPublic(s[1], next);
  } else if (s[0] === 'parts_catalog' && s[2] === 'qty') {
    await writePartQty(s[1], num(next, 0));
  } else {
    await writeValue(refObj.path, next, false);
  }
  return { committed: true };
}

function tablesForPath(path) {
  const s = segs(path);
  switch (s[0]) {
    case 'clients': return ['clients', 'client_contacts'];
    case 'drivers': return ['drivers'];
    case 'vehicles': return ['vehicles', 'vehicle_documents'];
    case 'dispatch': return ['dispatch_orders'];
    case 'orders':
    case 'completed_orders': return ['orders', 'order_status_events', 'order_issues', 'order_expenses', 'payments', 'order_locations'];
    case 'order_locations': return ['order_locations'];
    case 'order_locks': return ['order_device_locks'];
    case 'fleetFinance': return ['fleet_finance_logs'];
    case 'parts_catalog': return ['parts_catalog'];
    case 'parts_moves': return ['parts_moves'];
    case 'maintenance_logs': return ['maintenance_logs', 'maintenance_parts_used'];
    case 'oa': {
      if (!s[1]) return ['oa_driver_expenses', 'oa_public_expenses', 'oa_vehicle_requests', 'oa_leave_requests', 'oa_outing_requests'];
      return [{
        driver_expenses: 'oa_driver_expenses', public_expenses: 'oa_public_expenses',
        vehicle_requests: 'oa_vehicle_requests', leave_requests: 'oa_leave_requests',
        outing_requests: 'oa_outing_requests'
      }[s[1]] || 'oa_driver_expenses'];
    }
    case 'attendance':
      if (s[1] === 'users') return ['attendance_users'];
      if (s[1] === 'locations') return ['attendance_locations'];
      if (s[1] === 'schedules') return ['attendance_schedules'];
      if (s[1] === 'settings') return ['attendance_settings'];
      return ['attendance_logs'];
    case 'fx':
      if (s[1] === 'rates') return ['fx_rates'];
      if (s[1] === 'currencies') return ['fx_currencies'];
      return [];
    case 'timeliness':
      if (s[1] === 'sla') return ['timeliness_sla'];
      if (s[1] === 'fuel') return ['fuel_settings'];
      return [];
    case 'audit_logs': return ['audit_logs'];
    case 'driver_advances': return ['driver_advances'];
    default: return [];
  }
}

export function onValue(refObj, callback, options = {}) {
  const path = refObj.path;
  const entry = { stopped: false, emit: null };
  let timer = null;
  let channel = null;

  entry.emit = async () => {
    if (entry.stopped) return;
    try {
      const snap = await get(refObj);
      if (!entry.stopped) callback(snap);
    } catch (e) {
      console.warn('[TMS supabase] read failed', path, e);
    }
  };
  const emit = entry.emit;

  if (options.onlyOnce) {
    emit();
    return () => { entry.stopped = true; };
  }

  localListeners.add(entry);

  const tables = tablesForPath(path);
  if (tables.length) {
    channel = supabase.channel('tms-' + path.replace(/[^a-z0-9]/gi, '-') + '-' + Math.random().toString(36).slice(2, 7));
    tables.forEach((table) => {
      channel.on('postgres_changes', { event: '*', schema: 'public', table }, () => {
        clearTimeout(timer);
        timer = setTimeout(emit, 120);
      });
    });
    channel.subscribe();
  }
  emit();
  return () => {
    entry.stopped = true;
    localListeners.delete(entry);
    clearTimeout(timer);
    if (channel) supabase.removeChannel(channel);
  };
}

/* 司机端设备绑定：页面直接调用，避免再引一层模块 */
export { claimOrderDevice, confirmOrderDevice, driverSelfCheck, closeDriverDispatch, submitDriverExpense };

/* 缺列降级提示：数据库未执行 20261205 迁移时，页面据此提示"新字段暂不落库" */
export { getSchemaWarnings };
