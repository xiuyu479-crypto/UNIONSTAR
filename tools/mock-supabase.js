/* 离线测试用的假 Supabase 客户端（浏览器内运行，数据落 localStorage）
 *
 * 目的：在不接触线上数据库的前提下，跑通「真实的 supabase-mappers.js +
 * supabase-compat.js」这条数据链路，并能模拟「数据库还没执行 20261205 迁移」
 * 的缺列场景（upsert 带未知列 → 返回 PGRST204）。
 *
 * 用法（puppeteer 请求拦截）：
 *   if (url.endsWith('/assets/js/supabase-client.js')) return js(clientModule());
 *
 * 种子数据：localStorage['__TMS_FAKE_PG__'] = { 表名: [行, ...] }
 * 迁移开关：localStorage['__TMS_FAKE_MIGRATED__'] === '1' 表示已执行 20261205 迁移
 */
const DB_KEY = '__TMS_FAKE_PG__';
const MIGRATED_KEY = '__TMS_FAKE_MIGRATED__';

/* 表的已知列（未列出的表不做列校验） */
const SCHEMA = {
    clients: ['id', 'name', 'tpin', 'industry', 'address', 'created_at', 'updated_at'],
    client_contacts: ['id', 'client_id', 'name', 'job_title', 'phone', 'wechat', 'sort_order', 'created_at'],
    drivers: ['id', 'group_name', 'name', 'date_of_birth', 'passport_no', 'passport_expiry', 'nationality',
        'experience_years', 'phone', 'license_no', 'license_expiry', 'work_permit_expiry', 'medical_expiry',
        'active', 'created_at', 'updated_at'],
    vehicles: ['id', 'head', 'trailer', 'km', 'maintaining', 'maintenance_started_at', 'maintenance_driver',
        'service_type', 'mechanic', 'pending_parts', 'maintenance_report', 'last_service_odo',
        'next_service_odo', 'created_at', 'updated_at'],
    dispatch_orders: ['id', 'project_name', 'client_id', 'client_name', 'load_point', 'offload_point',
        'vehicle_id', 'head', 'trailer', 'status', 'batch_id', 'f_rate_amount', 'f_rate_currency',
        'f_trip_amount', 'f_trip_currency', 'f_bonus_amount', 'f_bonus_currency', 'transit_amount',
        'transit_currency', 'confirmed_order_id', 'created_at', 'updated_at'],
    orders: ['id', 'order_type', 'client_id', 'client_name', 'vehicle_id', 'tractor', 'trailer', 'driver_id',
        'driver_name', 'driver_phone', 'pickup_address', 'pickup_contact', 'pickup_phone', 'dropoff_address',
        'dropoff_contact', 'dropoff_phone', 'route', 'empty_km', 'loaded_km', 'fuel_preset_l', 'fuel_empty_l',
        'fuel_loaded_l', 'empty_fuel_rate', 'loaded_fuel_rate', 'allowance_zmw', 'transit_usd', 'notes',
        'dispatch_id', 'f_rate_amount', 'f_rate_currency', 'f_trip_amount', 'f_trip_currency',
        'f_bonus_amount', 'f_bonus_currency', 'status', 'status_step', 'has_active_issue', 'started_at',
        'archived_at', 'manual_extra_amount', 'manual_extra_currency', 'manual_extra_rate',
        'manual_extra_at', 'manual_extra_by', 'invoice_no', 'invoice_status', 'invoice_at', 'invoice_by',
        'rate_fixed_at', 'rate_fixed_by', 'created_at', 'updated_at'],
    order_status_events: ['id', 'order_id', 'node_key', 'label', 'started_at', 'ended_at', 'duration_seconds',
        'start_lat', 'start_lng', 'end_lat', 'end_lng', 'created_at'],
    order_issues: ['id', 'order_id', 'issue_type', 'type_zh', 'type_en', 'message', 'reported_by',
        'reported_at', 'resolved_at', 'created_at'],
    order_locations: ['order_id', 'lat', 'lng', 'accuracy_m', 'speed_mps', 'heading', 'reported_at', 'updated_at'],
    order_expenses: ['id', 'order_id', 'oa_request_id', 'name', 'amount', 'currency', 'usd_amount',
        'exchange_rate', 'remark', 'source', 'plate', 'is_fuel', 'liters', 'unit_price', 'occurred_at',
        'created_by', 'created_at'],
    payments: ['id', 'order_id', 'amount', 'currency', 'exchange_rate', 'usd_amount', 'paid_at', 'note',
        'created_by', 'created_at'],
    order_drafts: ['id', 'payload', 'created_by', 'created_at'],
    order_device_locks: ['order_id', 'device_code', 'device_label', 'bound_at', 'last_seen_at'],
    fx_rates: ['id', 'rate', 'effective_at', 'created_by', 'created_at'],
    fx_currencies: ['code', 'usd_rate', 'updated_at', 'updated_by'],
    fuel_settings: ['id', 'empty_rate', 'loaded_rate', 'tolerance', 'updated_at', 'updated_by'],
    audit_logs: ['id', 'occurred_at', 'actor_name', 'actor_role', 'action', 'target', 'detail',
        'before_data', 'after_data']
};

/* 20261205 迁移新增的列 */
const NEW_COLUMNS = {
    dispatch_orders: ['cargo_type', 'load_lat', 'load_lng', 'off_lat', 'off_lng',
        'route_distance_km', 'route_duration_min', 'route_source'],
    orders: ['cargo_type', 'pickup_lat', 'pickup_lng', 'dropoff_lat', 'dropoff_lng']
};

function clientModule() {
    return `
const DB_KEY = ${JSON.stringify(DB_KEY)};
const MIGRATED_KEY = ${JSON.stringify(MIGRATED_KEY)};
const SCHEMA = ${JSON.stringify(SCHEMA)};
const NEW_COLUMNS = ${JSON.stringify(NEW_COLUMNS)};

function load() {
  try { return JSON.parse(localStorage.getItem(DB_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function save(db) { localStorage.setItem(DB_KEY, JSON.stringify(db)); }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function rows(table) {
  const db = load();
  if (!db[table]) db[table] = [];
  return db[table];
}
function commit(table, list) {
  const db = load();
  db[table] = list;
  save(db);
}
function migrated() { return localStorage.getItem(MIGRATED_KEY) === '1'; }

function missingColumnError(table, key) {
  return {
    code: 'PGRST204',
    message: "Could not find the '" + key + "' column of '" + table + "' in the schema cache",
    details: null,
    hint: null
  };
}

function validate(table, list) {
  const base = SCHEMA[table];
  if (!base) return null;
  const allowed = migrated() ? base.concat(NEW_COLUMNS[table] || []) : base;
  for (const row of list) {
    for (const k of Object.keys(row || {})) {
      if (allowed.indexOf(k) === -1) return missingColumnError(table, k);
    }
  }
  return null;
}

function match(row, filters) {
  return filters.every(f => {
    const v = row[f.c];
    if (f.t === 'eq') return String(v) === String(f.v);
    if (f.t === 'in') return (f.v || []).map(String).indexOf(String(v)) >= 0;
    if (f.t === 'is') return f.v === null ? (v === null || v === undefined) : v === f.v;
    if (f.t === 'not') {
      if (f.op === 'is') return !(f.v === null ? (v === null || v === undefined) : v === f.v);
      return String(v) !== String(f.v);
    }
    return true;
  });
}

function run(table, st) {
  const list = rows(table);
  const filtered = () => list.filter(r => match(r, st.filters));

  if (st.op === 'select') {
    let out = clone(filtered());
    if (st.orderBy) {
      const c = st.orderBy.c;
      out.sort((a, b) => {
        const av = a[c], bv = b[c];
        if (av === bv) return 0;
        const cmp = (av === null || av === undefined) ? -1 : (bv === null || bv === undefined) ? 1 : (av < bv ? -1 : 1);
        return st.orderBy.asc ? cmp : -cmp;
      });
    }
    if (st.limitN) out = out.slice(0, st.limitN);
    return Promise.resolve({ data: out, error: null });
  }

  if (st.op === 'insert') {
    const err = validate(table, st.payload);
    if (err) return Promise.resolve({ data: null, error: err });
    const next = list.slice();
    st.payload.forEach(r => {
      const row = clone(r);
      if (row.id === undefined) row.id = 'id-' + Math.random().toString(36).slice(2, 10);
      next.push(row);
    });
    commit(table, next);
    return Promise.resolve({ data: clone(st.payload), error: null });
  }

  if (st.op === 'upsert') {
    const err = validate(table, st.payload);
    if (err) return Promise.resolve({ data: null, error: err });
    const keys = String(st.conflict || 'id').split(',').map(s => s.trim()).filter(Boolean);
    const next = list.slice();
    st.payload.forEach(r => {
      const row = clone(r);
      const idx = next.findIndex(existing => keys.every(k => String(existing[k]) === String(row[k])));
      if (idx >= 0) next[idx] = Object.assign({}, next[idx], row);
      else {
        if (row.id === undefined) row.id = 'id-' + Math.random().toString(36).slice(2, 10);
        next.push(row);
      }
    });
    commit(table, next);
    return Promise.resolve({ data: clone(st.payload), error: null });
  }

  if (st.op === 'update') {
    const err = validate(table, [st.payload]);
    if (err) return Promise.resolve({ data: null, error: err });
    const next = list.map(r => (match(r, st.filters) ? Object.assign({}, r, clone(st.payload)) : r));
    commit(table, next);
    return Promise.resolve({ data: clone(st.payload), error: null });
  }

  if (st.op === 'delete') {
    const next = list.filter(r => !match(r, st.filters));
    commit(table, next);
    return Promise.resolve({ data: [], error: null });
  }

  return Promise.resolve({ data: [], error: null });
}

function builder(table) {
  const st = { op: 'select', filters: [], orderBy: null, limitN: null, payload: null, conflict: 'id' };
  const api = {
    select(cols) { st.op = 'select'; return api; },
    insert(v) { st.op = 'insert'; st.payload = Array.isArray(v) ? v : [v]; return api; },
    upsert(v, opt) {
      st.op = 'upsert';
      st.payload = Array.isArray(v) ? v : [v];
      st.conflict = (opt && opt.onConflict) || 'id';
      return api;
    },
    update(v) { st.op = 'update'; st.payload = v; return api; },
    delete() { st.op = 'delete'; return api; },
    eq(c, v) { st.filters.push({ t: 'eq', c: c, v: v }); return api; },
    in(c, v) { st.filters.push({ t: 'in', c: c, v: v }); return api; },
    is(c, v) { st.filters.push({ t: 'is', c: c, v: v }); return api; },
    not(c, op, v) { st.filters.push({ t: 'not', c: c, op: op, v: v }); return api; },
    order(c, opt) { st.orderBy = { c: c, asc: !opt || opt.ascending !== false }; return api; },
    limit(n) { st.limitN = Number(n) || null; return api; },
    maybeSingle() { st.limitN = 1; st.single = true; return api; },
    single() { st.limitN = 1; st.single = true; return api; },
    then(resolve, reject) { return run(table, st).then(resolve, reject); }
  };
  return api;
}

const channels = new Set();

export const supabase = {
  from(table) { return builder(table); },
  rpc(name, args) {
    if (name === 'bind_order_device') return Promise.resolve({ data: { status: 'ok', bound_at: new Date().toISOString() }, error: null });
    return Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'Could not find the function ' + name } });
  },
  channel(name) {
    const ch = { name: name, handlers: [], on(ev, cfg, cb) { ch.handlers.push(cb); return ch; }, subscribe() { channels.add(ch); return ch; } };
    return ch;
  },
  removeChannel(ch) { channels.delete(ch); return Promise.resolve(); },
  auth: {
    signOut() { return Promise.resolve({ error: null }); },
    getSession() { return Promise.resolve({ data: { session: null }, error: null }); }
  }
};

window.__TMS_SUPABASE__ = supabase;
window.SUPABASE_CONFIG = { url: 'fake://local', key: 'fake' };
`;
}

module.exports = { clientModule, DB_KEY, MIGRATED_KEY, SCHEMA, NEW_COLUMNS };
