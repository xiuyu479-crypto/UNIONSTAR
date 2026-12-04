import { supabase } from './supabase-client.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const newId = () => {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
};

export const num = (v, fallback = 0) => {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : fallback;
};

export const ms = (v) => {
  if (!v) return null;
  if (typeof v === 'number') return v;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
};

export const iso = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return new Date(v).toISOString();
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};

export const clean = (obj) => {
  const out = {};
  Object.keys(obj || {}).forEach((k) => {
    if (obj[k] !== undefined) out[k] = obj[k];
  });
  return out;
};

async function expect(result) {
  const resolved = await result;
  if (resolved && resolved.error) {
    // 保留 PostgREST 的 code / details / hint，方便上层判断「缺表 / 缺列」
    const err = new Error(resolved.error.message || String(resolved.error));
    err.code = resolved.error.code;
    err.details = resolved.error.details;
    err.hint = resolved.error.hint;
    throw err;
  }
  return resolved ? resolved.data : null;
}

async function all(table, select = '*') {
  return (await expect(supabase.from(table).select(select))) || [];
}

async function one(table, column, value, select = '*') {
  const rows = (await expect(supabase.from(table).select(select).eq(column, value).limit(1))) || [];
  return rows[0] || null;
}

/* ------------------------------------------------------------------ */
/* 新增列的缺列降级                                                     */
/* ------------------------------------------------------------------ */
/* 20261205 迁移给 dispatch_orders / orders 加了货物种类、装卸货点坐标、
   路线里程等列。若数据库还没执行该迁移，直接 upsert 带新列的行会整条失败，
   连带原有功能（新建订单、派车、归档）一起写不进去。
   这里在遇到「找不到列」时自动去掉新列重试一次：老功能不受影响，
   只是新字段暂时不落库，并把提示暴露给页面（getSchemaWarnings）。 */
const OPTIONAL_COLUMNS = {
  dispatch_orders: [
    'cargo_type', 'load_lat', 'load_lng', 'off_lat', 'off_lng',
    'route_distance_km', 'route_duration_min', 'route_source'
  ],
  orders: [
    'cargo_type', 'pickup_lat', 'pickup_lng', 'dropoff_lat', 'dropoff_lng'
  ]
};

const MIGRATION_HINT = 'supabase/migrations/20261205_order_cargo_route.sql';
const schemaWarnings = [];

export function getSchemaWarnings() {
  return schemaWarnings.slice();
}

function isMissingColumnError(e) {
  const text = String((e && (e.message || e.details || e.hint)) || e || '');
  return (e && (e.code === 'PGRST204' || e.code === '42703')) ||
    /could not find the .* column|column .* does not exist|schema cache/i.test(text);
}

function noteSchemaWarning(table) {
  if (schemaWarnings.some((w) => w.table === table)) return;
  schemaWarnings.push({ table, at: Date.now(), migration: MIGRATION_HINT });
  console.warn('[TMS] 数据库缺少新列（' + table + '）：货物种类 / 坐标 / 路线里程暂不落库，请执行 ' + MIGRATION_HINT);
  try { window.__TMS_SCHEMA_WARN__ = schemaWarnings.slice(); } catch (e) { /* ignore */ }
}

async function upsertRow(table, row, onConflict) {
  try {
    await expect(supabase.from(table).upsert(clean(row), { onConflict }));
  } catch (e) {
    const optional = OPTIONAL_COLUMNS[table];
    if (!optional || !isMissingColumnError(e)) throw e;
    const slim = Object.assign({}, row);
    optional.forEach((c) => { delete slim[c]; });
    await expect(supabase.from(table).upsert(clean(slim), { onConflict }));
    noteSchemaWarning(table);
  }
}

// 坐标 / 里程：空值保持 null（0,0 是无效坐标，不能当成"已选点"）
const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function parseAmount(value, fallbackCurrency = 'ZMW') {
  const raw = String(value ?? '');
  const hit = raw.toUpperCase().match(/(ZMW|USD|NGN|TZS|MZN|ZAR|CDF)/);
  return {
    amount: num(raw, 0),
    currency: hit ? hit[1] : String(fallbackCurrency || 'ZMW').toUpperCase()
  };
}

function currencyAmount(amount, currency) {
  return Number(amount || 0).toFixed(2).replace(/\.00$/, '') + ' ' + String(currency || 'ZMW').toUpperCase();
}

/* ------------------------------------------------------------------ */
/* Clients                                                             */
/* ------------------------------------------------------------------ */
function clientShape(row, contacts = []) {
  return {
    name: row.name || '',
    tpin: row.tpin || '',
    industry: row.industry || '',
    address: row.address || '',
    contacts: contacts.map((c) => ({
      name: c.name || '',
      job: c.job_title || '',
      phone: c.phone || '',
      wechat: c.wechat || ''
    })),
    updatedAt: ms(row.updated_at)
  };
}

export async function readClients() {
  const [rows, contacts] = await Promise.all([
    all('clients'),
    all('client_contacts')
  ]);
  const byClient = {};
  contacts.forEach((c) => {
    (byClient[c.client_id] = byClient[c.client_id] || []).push(c);
  });
  const out = {};
  rows.forEach((r) => { out[r.id] = clientShape(r, byClient[r.id] || []); });
  return out;
}

export async function readClient(id) {
  const row = await one('clients', 'id', id);
  if (!row) return null;
  const contacts = (await expect(supabase.from('client_contacts').select('*').eq('client_id', id).order('sort_order'))) || [];
  return clientShape(row, contacts);
}

export async function writeClient(id, payload, partial = false) {
  const row = { id };
  const map = {
    name: 'name', tpin: 'tpin', industry: 'industry', address: 'address'
  };
  Object.keys(map).forEach((k) => {
    if (!partial || Object.prototype.hasOwnProperty.call(payload, k)) {
      if (payload[k] !== undefined) row[map[k]] = payload[k];
    }
  });
  if (Object.keys(row).length > 1) {
    await expect(supabase.from('clients').upsert(clean(row), { onConflict: 'id' }));
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'contacts')) {
    await expect(supabase.from('client_contacts').delete().eq('client_id', id));
    const contacts = (payload.contacts || []).filter((c) => c && c.name).map((c, i) => ({
      client_id: id,
      name: c.name || '',
      job_title: c.job || '',
      phone: c.phone || '',
      wechat: c.wechat || '',
      sort_order: i
    }));
    if (contacts.length) await expect(supabase.from('client_contacts').insert(contacts));
  }
}

export async function deleteClient(id) {
  await expect(supabase.from('clients').delete().eq('id', id));
}

/* ------------------------------------------------------------------ */
/* Drivers                                                             */
/* ------------------------------------------------------------------ */
function driverShape(row) {
  return {
    name: row.name || '',
    dob: row.date_of_birth || '',
    passport: row.passport_no || '',
    passportExpiry: row.passport_expiry || '',
    nation: row.nationality || '',
    experience: row.experience_years || '',
    phone: row.phone || '',
    licenseNo: row.license_no || '',
    licenseExpiry: row.license_expiry || '',
    permitExpiry: row.work_permit_expiry || '',
    medicalExpiry: row.medical_expiry || ''
  };
}

export async function readDrivers() {
  const rows = await all('drivers');
  const out = {};
  rows.forEach((r) => {
    const group = r.group_name || 'default';
    out[group] = out[group] || {};
    out[group][r.id] = driverShape(r);
  });
  return out;
}

export async function readDriver(id) {
  const row = await one('drivers', 'id', id);
  return row ? driverShape(row) : null;
}

export async function writeDriver(id, payload, partial = false, groupName = null) {
  const row = { id };
  const map = {
    name: 'name', dob: 'date_of_birth', passport: 'passport_no',
    passportExpiry: 'passport_expiry', nation: 'nationality',
    experience: 'experience_years', phone: 'phone', licenseNo: 'license_no',
    licenseExpiry: 'license_expiry', permitExpiry: 'work_permit_expiry',
    medicalExpiry: 'medical_expiry'
  };
  Object.keys(map).forEach((k) => {
    if (!partial || Object.prototype.hasOwnProperty.call(payload, k)) {
      if (payload[k] !== undefined) row[map[k]] = payload[k] || null;
    }
  });
  if (groupName) row.group_name = groupName;
  await expect(supabase.from('drivers').upsert(clean(row), { onConflict: 'id' }));
}

export async function deleteDriver(id) {
  await expect(supabase.from('drivers').delete().eq('id', id));
}

/* ------------------------------------------------------------------ */
/* Vehicles                                                            */
/* ------------------------------------------------------------------ */
function vehicleShape(row, docs = []) {
  const docMap = {};
  docs.forEach((d) => {
    docMap[d.doc_type] = { no: d.doc_no || '', expiry: d.expiry_date || null };
  });
  return {
    head: row.head || '',
    trailer: row.trailer || '',
    km: Number(row.km || 0),
    maintaining: !!row.maintaining,
    startTime: ms(row.maintenance_started_at),
    driver: row.maintenance_driver || '',
    serviceType: row.service_type || '',
    mechanic: row.mechanic || '',
    pendingParts: row.pending_parts || '',
    report: row.maintenance_report || '',
    lastServiceOdo: row.last_service_odo === null ? null : Number(row.last_service_odo || 0),
    nextServiceOdo: row.next_service_odo === null ? null : Number(row.next_service_odo || 0),
    docs: docMap
  };
}

export async function readVehicles() {
  const [rows, docs] = await Promise.all([all('vehicles'), all('vehicle_documents')]);
  const byVehicle = {};
  docs.forEach((d) => { (byVehicle[d.vehicle_id] = byVehicle[d.vehicle_id] || []).push(d); });
  const out = {};
  rows.forEach((r) => { out[r.id] = vehicleShape(r, byVehicle[r.id] || []); });
  return out;
}

export async function readVehicle(id) {
  const row = await one('vehicles', 'id', id);
  if (!row) return null;
  const docs = (await expect(supabase.from('vehicle_documents').select('*').eq('vehicle_id', id))) || [];
  return vehicleShape(row, docs);
}

export async function writeVehicle(id, payload, partial = false) {
  const row = { id };
  const map = {
    head: 'head', trailer: 'trailer', km: 'km', maintaining: 'maintaining',
    startTime: 'maintenance_started_at', driver: 'maintenance_driver',
    serviceType: 'service_type', mechanic: 'mechanic',
    pendingParts: 'pending_parts', report: 'maintenance_report',
    lastServiceOdo: 'last_service_odo', nextServiceOdo: 'next_service_odo'
  };
  Object.keys(map).forEach((k) => {
    if (!partial || Object.prototype.hasOwnProperty.call(payload, k)) {
      if (payload[k] !== undefined) {
        let v = payload[k];
        if (k === 'startTime') v = iso(v);
        if (v === '') v = null;
        row[map[k]] = v;
      }
    }
  });
  if (Object.keys(row).length > 1) {
    await expect(supabase.from('vehicles').upsert(clean(row), { onConflict: 'id' }));
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'docs')) {
    await writeVehicleDocs(id, payload.docs || {});
  }
}

export async function writeVehicleDocs(vehicleId, docs) {
  await expect(supabase.from('vehicle_documents').delete().eq('vehicle_id', vehicleId));
  const rows = Object.keys(docs || {}).map((type) => ({
    vehicle_id: vehicleId,
    doc_type: type,
    doc_no: docs[type] && docs[type].no ? docs[type].no : null,
    expiry_date: docs[type] && docs[type].expiry ? docs[type].expiry : null
  })).filter((r) => r.doc_no || r.expiry_date);
  if (rows.length) await expect(supabase.from('vehicle_documents').insert(rows));
}

export async function deleteVehicle(id) {
  await expect(supabase.from('vehicles').delete().eq('id', id));
}

/* ------------------------------------------------------------------ */
/* Dispatch orders                                                     */
/* ------------------------------------------------------------------ */
function dispatchShape(row) {
  return {
    projectName: row.project_name || '',
    client: row.client_name || '',
    loadP: row.load_point || '',
    offP: row.offload_point || '',
    head: row.head || '',
    trailer: row.trailer || '',
    status: row.status || 'pending',
    createdAt: ms(row.created_at),
    batchId: row.batch_id ? Number(row.batch_id) : null,
    fRate: { val: Number(row.f_rate_amount || 0), unit: row.f_rate_currency || 'USD' },
    fTrip: { val: Number(row.f_trip_amount || 0), unit: row.f_trip_currency || 'ZMW' },
    fBonus: { val: Number(row.f_bonus_amount || 0), unit: row.f_bonus_currency || 'ZMW' },
    transit: { val: Number(row.transit_amount || 0), unit: row.transit_currency || 'USD' },
    confirmedOrderId: row.confirmed_order_id || '',
    // 20261205：货物种类 + 地图选点坐标 + 路线里程（未迁移时这些列不存在，返回空）
    cargoType: row.cargo_type || '',
    loadLat: numOrNull(row.load_lat),
    loadLng: numOrNull(row.load_lng),
    offLat: numOrNull(row.off_lat),
    offLng: numOrNull(row.off_lng),
    routeKm: numOrNull(row.route_distance_km),
    routeMin: numOrNull(row.route_duration_min),
    routeSource: row.route_source || ''
  };
}

export async function readDispatch() {
  const rows = await all('dispatch_orders');
  const out = {};
  rows.forEach((r) => { out[r.id] = dispatchShape(r); });
  return out;
}

export async function readDispatchOne(id) {
  const row = await one('dispatch_orders', 'id', id);
  return row ? dispatchShape(row) : null;
}

export async function writeDispatch(id, payload, partial = false) {
  const row = { id };
  const map = {
    projectName: 'project_name', client: 'client_name', loadP: 'load_point',
    offP: 'offload_point', head: 'head', trailer: 'trailer', status: 'status',
    batchId: 'batch_id', confirmedOrderId: 'confirmed_order_id',
    // 20261205：货物种类 + 地图选点坐标 + 路线里程
    cargoType: 'cargo_type', loadLat: 'load_lat', loadLng: 'load_lng',
    offLat: 'off_lat', offLng: 'off_lng',
    routeKm: 'route_distance_km', routeMin: 'route_duration_min', routeSource: 'route_source'
  };
  Object.keys(map).forEach((k) => {
    if (!partial || Object.prototype.hasOwnProperty.call(payload, k)) {
      if (payload[k] !== undefined) row[map[k]] = payload[k] === '' ? null : payload[k];
    }
  });
  ['load_lat', 'load_lng', 'off_lat', 'off_lng', 'route_distance_km', 'route_duration_min'].forEach((c) => {
    if (row[c] !== undefined) row[c] = numOrNull(row[c]);
  });
  const pairs = [
    ['fRate', 'f_rate_amount', 'f_rate_currency'],
    ['fTrip', 'f_trip_amount', 'f_trip_currency'],
    ['fBonus', 'f_bonus_amount', 'f_bonus_currency'],
    ['transit', 'transit_amount', 'transit_currency']
  ];
  pairs.forEach(([key, amountCol, currencyCol]) => {
    if (!partial || Object.prototype.hasOwnProperty.call(payload, key)) {
      const v = payload[key];
      if (v && typeof v === 'object') {
        row[amountCol] = num(v.val, 0);
        row[currencyCol] = v.unit || 'USD';
      }
    }
  });
  if (Object.prototype.hasOwnProperty.call(payload, 'createdAt') && !partial) row.created_at = iso(payload.createdAt);
  if (Object.keys(row).length > 1) {
    await upsertRow('dispatch_orders', row, 'id');
  }
}

export async function deleteDispatch(id) {
  await expect(supabase.from('dispatch_orders').delete().eq('id', id));
}

/* ------------------------------------------------------------------ */
/* Orders                                                              */
/* ------------------------------------------------------------------ */
function eventMaps(events) {
  const statusTimestamps = {};
  const durations = {};
  (events || []).forEach((e) => {
    const key = e.node_key;
    if (!key) return;
    const item = statusTimestamps[key] = statusTimestamps[key] || {};
    if (e.started_at) item.startedAt = ms(e.started_at);
    if (e.ended_at) {
      item.end = ms(e.ended_at);
      item.endedAt = ms(e.ended_at);
    } else if (e.started_at) {
      item.start = ms(e.started_at);
    }
    if (e.start_lat !== null && e.start_lat !== undefined) {
      item.startLat = Number(e.start_lat);
      // 兼容旧页面（dynamic / timeliness / client_view）读取的 lat / lng 口径
      item.lat = Number(e.start_lat);
    }
    if (e.start_lng !== null && e.start_lng !== undefined) {
      item.startLng = Number(e.start_lng);
      item.lng = Number(e.start_lng);
    }
    if (e.end_lat !== null && e.end_lat !== undefined) item.endLat = Number(e.end_lat);
    if (e.end_lng !== null && e.end_lng !== undefined) item.endLng = Number(e.end_lng);
    if (e.duration_seconds !== null && e.duration_seconds !== undefined) durations[key] = Number(e.duration_seconds) * 1000;
  });
  return { statusTimestamps, durations };
}

function orderShape(row, children = {}) {
  const maps = eventMaps(children.events);
  const manual = (row.manual_extra_at || row.manual_extra_by || Number(row.manual_extra_amount || 0))
    ? {
        val: Number(row.manual_extra_amount || 0),
        unit: row.manual_extra_currency || 'USD',
        rate: row.manual_extra_rate === null ? null : Number(row.manual_extra_rate || 0),
        ts: ms(row.manual_extra_at),
        by: row.manual_extra_by || ''
      }
    : null;
  return {
    _id: row.id,
    orderId: row.id,
    orderType: row.order_type || 'cross_border',
    customer: row.client_name || '',
    tractor: row.tractor || '',
    trailer: row.trailer || '',
    driver: row.driver_name || '',
    driverPhone: row.driver_phone || '',
    pickupAddr: row.pickup_address || '',
    pickupContact: row.pickup_contact || '',
    pickupPhone: row.pickup_phone || '',
    dropoffAddr: row.dropoff_address || '',
    dropoffContact: row.dropoff_contact || '',
    dropoffPhone: row.dropoff_phone || '',
    route: row.route || '',
    // 20261205：货物种类 + 装卸货点坐标（随订单归档留存）
    cargoType: row.cargo_type || '',
    pickupLat: numOrNull(row.pickup_lat),
    pickupLng: numOrNull(row.pickup_lng),
    dropoffLat: numOrNull(row.dropoff_lat),
    dropoffLng: numOrNull(row.dropoff_lng),
    emptyKm: Number(row.empty_km || 0),
    loadedKm: Number(row.loaded_km || 0),
    fuelPreset: Number(row.fuel_preset_l || 0),
    fuelTotal: Number(row.fuel_preset_l || 0),
    fuelEmptyL: Number(row.fuel_empty_l || 0),
    fuelLoadedL: Number(row.fuel_loaded_l || 0),
    emptyFuelRate: Number(row.empty_fuel_rate || 0.39),
    loadedFuelRate: Number(row.loaded_fuel_rate || 0.5),
    allowance: Number(row.allowance_zmw || 0),
    transit: Number(row.transit_usd || 0),
    notes: row.notes || '',
    relDispatchId: row.dispatch_id || '',
    fRate: { val: Number(row.f_rate_amount || 0), unit: row.f_rate_currency || 'USD' },
    fTrip: { val: Number(row.f_trip_amount || 0), unit: row.f_trip_currency || 'ZMW' },
    fBonus: { val: Number(row.f_bonus_amount || 0), unit: row.f_bonus_currency || 'ZMW' },
    status: row.status || 'dispatched',
    statusStep: Number(row.status_step || 1),
    hasActiveIssue: !!row.has_active_issue,
    startTime: ms(row.started_at),
    archivedAt: ms(row.archived_at),
    finishTime: ms(row.archived_at),
    createdAt: ms(row.created_at),
    manualExtra: manual,
    invoiceNo: row.invoice_no || '',
    invoiceStatus: row.invoice_status || '',
    invoiceAt: ms(row.invoice_at),
    invoiceBy: row.invoice_by || '',
    rateFixedAt: ms(row.rate_fixed_at),
    rateFixedBy: row.rate_fixed_by || '',
    statusTimestamps: maps.statusTimestamps,
    durations: maps.durations,
    issues: (children.issues || []).map((i) => ({
      type: i.issue_type || 'other',
      typeZh: i.type_zh || '',
      typeEn: i.type_en || '',
      message: i.message || '',
      timestamp: ms(i.reported_at),
      dateStr: i.reported_at ? new Date(i.reported_at).toLocaleString() : '',
      reportedBy: i.reported_by || ''
    })),
    expenses: (children.expenses || []).map((e) => ({
      name: e.name || '',
      amount: Number(e.amount || 0),
      currency: e.currency || 'ZMW',
      usd: Number(e.usd_amount || 0),
      rate: e.exchange_rate === null ? null : Number(e.exchange_rate || 0),
      remark: e.remark || '',
      ts: ms(e.occurred_at),
      source: e.source || 'manual',
      oaId: e.oa_request_id || '',
      orderId: e.order_id || '',
      plate: e.plate || '',
      by: e.created_by || '',
      isFuel: !!e.is_fuel,
      liters: e.liters === null ? 0 : Number(e.liters || 0),
      unitPrice: e.unit_price === null ? 0 : Number(e.unit_price || 0)
    })),
    payments: (children.payments || []).map((p) => ({
      amount: Number(p.amount || 0),
      currency: p.currency || 'USD',
      rate: p.exchange_rate === null ? null : Number(p.exchange_rate || 0),
      at: ms(p.paid_at),
      note: p.note || '',
      by: p.created_by || ''
    })),
    location: children.location ? {
      lat: Number(children.location.lat),
      lng: Number(children.location.lng),
      acc: Number(children.location.accuracy_m || 0),
      at: ms(children.location.reported_at),
      speed: children.location.speed_mps === null ? null : Number(children.location.speed_mps),
      heading: children.location.heading === null ? null : Number(children.location.heading),
      by: ''
    } : undefined
  };
}

async function orderChildren(ids) {
  if (!ids.length) return { events: [], issues: [], expenses: [], payments: [], locations: [] };
  const [events, issues, expenses, payments, locations] = await Promise.all([
    expect(supabase.from('order_status_events').select('*').in('order_id', ids)),
    expect(supabase.from('order_issues').select('*').in('order_id', ids).order('reported_at', { ascending: true })),
    expect(supabase.from('order_expenses').select('*').in('order_id', ids).order('occurred_at', { ascending: true })),
    expect(supabase.from('payments').select('*').in('order_id', ids).order('paid_at', { ascending: true })),
    expect(supabase.from('order_locations').select('*').in('order_id', ids))
  ]);
  return {
    events: events || [], issues: issues || [], expenses: expenses || [],
    payments: payments || [], locations: locations || []
  };
}

function groupChildren(rows, key = 'order_id') {
  const out = {};
  (rows || []).forEach((r) => { (out[r[key]] = out[r[key]] || []).push(r); });
  return out;
}

export async function readOrders(archived = null) {
  let q = supabase.from('orders').select('*');
  if (archived === false) q = q.is('archived_at', null);
  if (archived === true) q = q.not('archived_at', 'is', null);
  const rows = (await expect(q.order('created_at', { ascending: true }))) || [];
  const ids = rows.map((r) => r.id);
  const c = await orderChildren(ids);
  const byEvent = groupChildren(c.events);
  const byIssue = groupChildren(c.issues);
  const byExpense = groupChildren(c.expenses);
  const byPayment = groupChildren(c.payments);
  const byLocation = {};
  c.locations.forEach((l) => { byLocation[l.order_id] = l; });
  const out = {};
  rows.forEach((r) => {
    out[r.id] = orderShape(r, {
      events: byEvent[r.id] || [],
      issues: byIssue[r.id] || [],
      expenses: byExpense[r.id] || [],
      payments: byPayment[r.id] || [],
      location: byLocation[r.id] || null
    });
  });
  return out;
}

export async function readOrder(id) {
  const row = await one('orders', 'id', id);
  if (!row) return null;
  const c = await orderChildren([id]);
  return orderShape(row, {
    events: c.events, issues: c.issues, expenses: c.expenses,
    payments: c.payments, location: c.locations[0] || null
  });
}

const ORDER_COLUMNS = {
  orderType: 'order_type', customer: 'client_name', tractor: 'tractor',
  trailer: 'trailer', driver: 'driver_name', driverPhone: 'driver_phone',
  pickupAddr: 'pickup_address', pickupContact: 'pickup_contact', pickupPhone: 'pickup_phone',
  dropoffAddr: 'dropoff_address', dropoffContact: 'dropoff_contact', dropoffPhone: 'dropoff_phone',
  route: 'route', emptyKm: 'empty_km', loadedKm: 'loaded_km',
  // 20261205：货物种类 + 装卸货点坐标
  cargoType: 'cargo_type', pickupLat: 'pickup_lat', pickupLng: 'pickup_lng',
  dropoffLat: 'dropoff_lat', dropoffLng: 'dropoff_lng',
  fuelPreset: 'fuel_preset_l', fuelTotal: 'fuel_preset_l',
  fuelEmptyL: 'fuel_empty_l', fuelLoadedL: 'fuel_loaded_l',
  emptyFuelRate: 'empty_fuel_rate', loadedFuelRate: 'loaded_fuel_rate',
  allowance: 'allowance_zmw', transit: 'transit_usd', notes: 'notes',
  relDispatchId: 'dispatch_id', status: 'status', statusStep: 'status_step',
  hasActiveIssue: 'has_active_issue', startTime: 'started_at', archivedAt: 'archived_at',
  invoiceNo: 'invoice_no', invoiceStatus: 'invoice_status', invoiceAt: 'invoice_at',
  invoiceBy: 'invoice_by', rateFixedAt: 'rate_fixed_at', rateFixedBy: 'rate_fixed_by'
};

function orderRow(id, payload, partial = false) {
  const row = { id };
  Object.keys(ORDER_COLUMNS).forEach((k) => {
    if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) {
      let v = payload[k];
      if (['startTime', 'archivedAt', 'invoiceAt', 'rateFixedAt'].includes(k)) v = iso(v);
      if (v === '') v = null;
      row[ORDER_COLUMNS[k]] = v;
    }
  });
  ['pickup_lat', 'pickup_lng', 'dropoff_lat', 'dropoff_lng'].forEach((c) => {
    if (row[c] !== undefined) row[c] = numOrNull(row[c]);
  });
  const pairs = [
    ['fRate', 'f_rate_amount', 'f_rate_currency'],
    ['fTrip', 'f_trip_amount', 'f_trip_currency'],
    ['fBonus', 'f_bonus_amount', 'f_bonus_currency']
  ];
  pairs.forEach(([key, amountCol, currencyCol]) => {
    if ((!partial || Object.prototype.hasOwnProperty.call(payload, key)) && payload[key] && typeof payload[key] === 'object') {
      row[amountCol] = num(payload[key].val, 0);
      row[currencyCol] = payload[key].unit || 'USD';
    }
  });
  if (payload.transit !== undefined && typeof payload.transit === 'number') row.transit_usd = payload.transit;
  if ((!partial || Object.prototype.hasOwnProperty.call(payload, 'manualExtra')) && payload.manualExtra) {
    row.manual_extra_amount = num(payload.manualExtra.val, 0);
    row.manual_extra_currency = payload.manualExtra.unit || 'USD';
    row.manual_extra_rate = payload.manualExtra.rate === null ? null : num(payload.manualExtra.rate, null);
    row.manual_extra_at = iso(payload.manualExtra.ts);
    row.manual_extra_by = payload.manualExtra.by || null;
  }
  return row;
}

async function replacePayments(orderId, list) {
  await expect(supabase.from('payments').delete().eq('order_id', orderId));
  const rows = (list || []).map((p) => {
    const rate = p.rate === null || p.rate === undefined ? null : num(p.rate, null);
    const amt = num(p.amount, 0);
    return {
      order_id: orderId,
      amount: amt,
      currency: p.currency || 'USD',
      exchange_rate: rate,
      usd_amount: (p.currency || 'USD').toUpperCase() === 'USD' ? amt : (rate ? amt / rate : amt),
      paid_at: iso(p.at) || new Date().toISOString(),
      note: p.note || null,
      created_by: p.by || null
    };
  });
  if (rows.length) await expect(supabase.from('payments').insert(rows));
}

async function replaceExpenses(orderId, list) {
  await expect(supabase.from('order_expenses').delete().eq('order_id', orderId));
  const rows = (list || []).map((e) => ({
    order_id: orderId,
    oa_request_id: e.oaId || e.oa_request_id || null,
    name: e.name || e.type || '费用',
    amount: num(e.amount, 0),
    currency: e.currency || 'ZMW',
    usd_amount: num(e.usd, 0),
    exchange_rate: e.rate === null || e.rate === undefined ? null : num(e.rate, null),
    remark: e.remark || e.note || null,
    source: e.source || 'manual',
    plate: e.plate || null,
    is_fuel: !!e.isFuel || !!e.is_fuel,
    liters: e.liters === undefined ? null : num(e.liters, 0),
    unit_price: e.unitPrice === undefined ? null : num(e.unitPrice, 0),
    occurred_at: iso(e.ts || e.at) || new Date().toISOString(),
    created_by: e.by || null
  }));
  if (rows.length) await expect(supabase.from('order_expenses').insert(rows));
}

async function replaceIssues(orderId, list) {
  await expect(supabase.from('order_issues').delete().eq('order_id', orderId));
  const rows = (list || []).map((i) => ({
    order_id: orderId,
    issue_type: i.type || 'other',
    type_zh: i.typeZh || null,
    type_en: i.typeEn || null,
    message: i.message || '',
    reported_by: i.reportedBy || null,
    reported_at: iso(i.timestamp) || new Date().toISOString(),
    resolved_at: null
  }));
  if (rows.length) await expect(supabase.from('order_issues').insert(rows));
}

async function replaceEvents(orderId, timestamps, durations) {
  await expect(supabase.from('order_status_events').delete().eq('order_id', orderId));
  const keys = Array.from(new Set([...Object.keys(timestamps || {}), ...Object.keys(durations || {})]));
  const rows = keys.map((key) => {
    const t = (timestamps || {})[key] || {};
    return {
      order_id: orderId,
      node_key: key,
      started_at: iso(t.startedAt || t.start),
      ended_at: iso(t.endedAt || t.end),
      duration_seconds: durations && durations[key] !== undefined ? Math.round(num(durations[key], 0) / 1000) : null,
      start_lat: t.startLat !== undefined ? num(t.startLat, 0) : (t.lat !== undefined ? num(t.lat, 0) : null),
      start_lng: t.startLng !== undefined ? num(t.startLng, 0) : (t.lng !== undefined ? num(t.lng, 0) : null),
      end_lat: t.endLat !== undefined ? num(t.endLat, 0) : null,
      end_lng: t.endLng !== undefined ? num(t.endLng, 0) : null
    };
  });
  if (rows.length) await expect(supabase.from('order_status_events').insert(rows));
}

async function writeOrderLocation(orderId, loc) {
  const row = {
    order_id: orderId,
    lat: num(loc.lat, 0),
    lng: num(loc.lng, 0),
    accuracy_m: loc.acc === undefined ? null : num(loc.acc, 0),
    speed_mps: loc.speed === undefined || loc.speed === null ? null : num(loc.speed, 0),
    heading: loc.heading === undefined || loc.heading === null ? null : num(loc.heading, 0),
    reported_at: iso(loc.at) || new Date().toISOString()
  };
  await expect(supabase.from('order_locations').upsert(row, { onConflict: 'order_id' }));
}

export async function writeOrder(id, payload, partial = false) {
  const row = orderRow(id, payload, partial);
  if (Object.keys(row).length > 1) {
    await upsertRow('orders', row, 'id');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'payments')) await replacePayments(id, payload.payments);
  if (Object.prototype.hasOwnProperty.call(payload, 'expenses')) await replaceExpenses(id, payload.expenses);
  if (Object.prototype.hasOwnProperty.call(payload, 'issues')) await replaceIssues(id, payload.issues);
  if (Object.prototype.hasOwnProperty.call(payload, 'statusTimestamps') || Object.prototype.hasOwnProperty.call(payload, 'durations')) {
    let tsPayload = payload.statusTimestamps;
    let durPayload = payload.durations;
    if (!tsPayload || !durPayload) {
      const current = await readOrder(id);
      if (!tsPayload) tsPayload = current ? current.statusTimestamps : {};
      if (!durPayload) durPayload = current ? current.durations : {};
    }
    await replaceEvents(id, tsPayload || {}, durPayload || {});
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'location') && payload.location) {
    await writeOrderLocation(id, payload.location);
  }
}

export async function deleteOrder(id) {
  await expect(supabase.from('orders').delete().eq('id', id));
}

export async function readOrderLocation(orderId) {
  const row = await one('order_locations', 'order_id', orderId);
  if (!row) return null;
  return {
    lat: Number(row.lat), lng: Number(row.lng), acc: Number(row.accuracy_m || 0),
    at: ms(row.reported_at), speed: row.speed_mps === null ? null : Number(row.speed_mps),
    heading: row.heading === null ? null : Number(row.heading), by: ''
  };
}

export async function writeOrderLocationPublic(orderId, loc) {
  await writeOrderLocation(orderId, loc);
}

export async function deleteOrderLocation(orderId) {
  await expect(supabase.from('order_locations').delete().eq('order_id', orderId));
}

export async function updateOrderPayments(orderId, next) {
  await replacePayments(orderId, next || []);
}

export async function updateOrderExpenses(orderId, next) {
  await replaceExpenses(orderId, next || []);
}

/* ------------------------------------------------------------------ */
/* Driver link device lock                                             */
/* ------------------------------------------------------------------ */
function orderLockShape(row) {
  return {
    orderId: row.order_id,
    deviceCode: row.device_code || '',
    deviceLabel: row.device_label || '',
    boundAt: ms(row.bound_at),
    lastSeenAt: ms(row.last_seen_at),
    confirmed: row.confirmed === true
  };
}

export async function readOrderLocks() {
  const rows = (await expect(supabase.from('order_device_locks').select('*'))) || [];
  const out = {};
  rows.forEach((r) => { out[r.order_id] = orderLockShape(r); });
  return out;
}

export async function readOrderLock(orderId) {
  const row = await one('order_device_locks', 'order_id', orderId);
  return row ? orderLockShape(row) : null;
}

export async function deleteOrderLock(orderId) {
  await expect(supabase.from('order_device_locks').delete().eq('order_id', orderId));
}

/* 首次打开绑定 / 再次打开校验（服务端安全定义函数，客户端拿不到他人设备码） */
export async function claimOrderDevice(orderId, deviceCode, deviceLabel) {
  const order = String(orderId || '').trim();
  const code = String(deviceCode || '').trim();
  if (!order || !code) throw new Error('orderId and deviceCode are required');

  const { data, error } = await supabase.rpc('bind_order_device', {
    p_order_id: order,
    p_device_code: code,
    p_device_label: deviceLabel || null
  });

  if (error) {
    const err = new Error(error.message || String(error));
    err.code = error.code || '';
    err.hint = error.hint || '';
    err.details = error.details || '';
    throw err;
  }

  const payload = Array.isArray(data) ? data[0] : data;
  if (!payload || typeof payload !== 'object') {
    return { status: 'error', message: 'empty response' };
  }
  const status = String(payload.status || '').toLowerCase();
  return {
    status: ['bound', 'ok', 'locked', 'not_found', 'error'].includes(status) ? status : 'error',
    message: payload.message || '',
    boundAt: ms(payload.bound_at),
    confirmed: payload.confirmed === true
  };
}

/* 订单读取成功后才确认绑定。未确认的锁可以被新设备接管，
   所以"打开→读取失败"不会再把这个订单永久锁在测试机上。 */
export async function confirmOrderDevice(orderId, deviceCode) {
  const order = String(orderId || '').trim();
  const code = String(deviceCode || '').trim();
  if (!order || !code) return { status: 'error', message: 'orderId and deviceCode are required' };

  const { data, error } = await supabase.rpc('confirm_order_device', {
    p_order_id: order,
    p_device_code: code
  });
  if (error) {
    const err = new Error(error.message || String(error));
    err.code = error.code || '';
    err.hint = error.hint || '';
    err.details = error.details || '';
    throw err;
  }
  const payload = Array.isArray(data) ? data[0] : data;
  if (!payload || typeof payload !== 'object') return { status: 'error', message: 'empty response' };
  const status = String(payload.status || '').toLowerCase();
  return {
    status: ['ok', 'locked', 'error'].includes(status) ? status : 'error',
    message: payload.message || '',
    boundAt: ms(payload.bound_at)
  };
}

/* 排障用自检：确认 x-device-code 是否被服务端收到、当前是否有该单权限。
   返回 null 表示没装新迁移（函数不存在）。 */
export async function driverSelfCheck(orderId) {
  const order = String(orderId || '').trim();
  const { data, error } = await supabase.rpc('driver_self_check', { p_order_id: order });
  if (error) return null;
  const payload = Array.isArray(data) ? data[0] : data;
  if (!payload || typeof payload !== 'object') return null;
  return {
    deviceCodeSeen: payload.device_code_seen === true,
    canRead: payload.can_read === true,
    canWrite: payload.can_write === true
  };
}

/* 完结归档：把本单对应的派车单标记为 completed（走服务端函数，
   司机端不需要、也拿不到 dispatch_orders 的表级权限）。 */
export async function closeDriverDispatch(orderId) {
  const order = String(orderId || '').trim();
  if (!order) return '';
  const { data, error } = await supabase.rpc('driver_close_dispatch', { p_order_id: order });
  if (error) throw new Error(error.message || String(error));
  const res = Array.isArray(data) ? data[0] : data;
  if (!res || res.status !== 'ok') throw new Error((res && res.message) || 'close dispatch failed');
  return String(res.dispatch_id || '') || '';
}

/* 司机端费用申请：状态固定 pending，金额与订单绑定由服务端校验 */
export async function submitDriverExpense(orderId, payload) {
  const order = String(orderId || '').trim();
  if (!order) throw new Error('orderId is required');
  const body = Object.assign({}, payload || {});
  delete body.status;
  delete body.timestamp;
  delete body.createdStr;

  const { data, error } = await supabase.rpc('driver_submit_expense', {
    p_order_id: order,
    p_payload: body
  });
  if (error) {
    const err = new Error(error.message || String(error));
    err.code = error.code || '';
    err.hint = error.hint || '';
    err.details = error.details || '';
    throw err;
  }
  const res = Array.isArray(data) ? data[0] : data;
  if (!res || res.status !== 'ok') {
    throw new Error((res && res.message) || 'expense rejected by server');
  }
  return String(res.id || '');
}

/* ------------------------------------------------------------------ */
/* Fleet finance                                                       */
/* ------------------------------------------------------------------ */
function fleetShape(row) {
  return {
    type: row.entry_type,
    currency: row.currency || 'ZMW',
    amount: Number(row.amount || 0),
    plate: row.plate || '',
    user: row.user_name || '',
    reason: row.reason || '',
    note: row.note || '',
    status: row.status || '',
    createdAt: ms(row.created_at),
    rate: row.exchange_rate === null ? null : Number(row.exchange_rate || 0),
    usdValue: Number(row.usd_value || 0),
    createdBy: row.created_by || ''
  };
}

export async function readFleetLogs() {
  const rows = await all('fleet_finance_logs');
  const out = {};
  rows.forEach((r) => { out[r.id] = fleetShape(r); });
  return out;
}

export async function writeFleetLog(id, payload, partial = false) {
  const row = { id };
  const map = {
    type: 'entry_type', currency: 'currency', amount: 'amount', plate: 'plate',
    user: 'user_name', reason: 'reason', note: 'note', status: 'status',
    createdAt: 'created_at', rate: 'exchange_rate', usdValue: 'usd_value',
    createdBy: 'created_by'
  };
  Object.keys(map).forEach((k) => {
    if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) {
      let v = payload[k];
      if (k === 'createdAt') v = iso(v) || new Date().toISOString();
      if (v === '') v = null;
      row[map[k]] = v;
    }
  });
  if (!partial && !row.status && row.entry_type === 'spend') row.status = row.currency === 'USD' ? 'fixed' : 'pending';
  await expect(supabase.from('fleet_finance_logs').upsert(clean(row), { onConflict: 'id' }));
}

export async function deleteFleetLog(id) {
  await expect(supabase.from('fleet_finance_logs').delete().eq('id', id));
}

/* ------------------------------------------------------------------ */
/* Parts and maintenance                                               */
/* ------------------------------------------------------------------ */
function partShape(row) {
  return {
    name: row.name || '', sku: row.sku || '', unit: row.unit || '个',
    price: Number(row.price || 0), qty: Number(row.qty || 0),
    minQty: Number(row.min_qty || 0), updatedAt: ms(row.updated_at)
  };
}

export async function readParts() {
  const rows = await all('parts_catalog');
  const out = {};
  rows.forEach((r) => { out[r.id] = partShape(r); });
  return out;
}

export async function writePart(id, payload, partial = false) {
  const row = { id };
  const map = { name: 'name', sku: 'sku', unit: 'unit', price: 'price', qty: 'qty', minQty: 'min_qty' };
  Object.keys(map).forEach((k) => {
    if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) row[map[k]] = payload[k];
  });
  await expect(supabase.from('parts_catalog').upsert(clean(row), { onConflict: 'id' }));
}

export async function deletePart(id) {
  await expect(supabase.from('parts_catalog').delete().eq('id', id));
}

export async function readPartQty(id) {
  const row = await one('parts_catalog', 'id', id, 'qty');
  return row ? Number(row.qty || 0) : 0;
}

export async function writePartQty(id, qty) {
  await expect(supabase.from('parts_catalog').update({ qty }).eq('id', id));
}

function moveShape(row) {
  return {
    partKey: row.part_id || '', name: row.part_name || '',
    type: row.move_type, qty: Number(row.qty || 0),
    price: Number(row.unit_price || 0), cost: Number(row.cost || 0),
    plate: row.plate || '', note: row.note || '',
    at: ms(row.moved_at), by: row.created_by || ''
  };
}

export async function readPartMoves() {
  const rows = await all('parts_moves');
  const out = {};
  rows.forEach((r) => { out[r.id] = moveShape(r); });
  return out;
}

export async function writePartMove(id, payload) {
  const row = {
    id,
    part_id: payload.partKey || null,
    part_name: payload.name || '',
    move_type: payload.type || 'in',
    qty: num(payload.qty, 0),
    unit_price: num(payload.price, 0),
    cost: num(payload.cost, 0),
    plate: payload.plate || null,
    note: payload.note || null,
    moved_at: iso(payload.at) || new Date().toISOString(),
    created_by: payload.by || null
  };
  await expect(supabase.from('parts_moves').upsert(row, { onConflict: 'id' }));
}

function maintenanceShape(row, parts = []) {
  return {
    plate: row.plate || '', mechanic: row.mechanic || '',
    duration: row.duration_hours === null ? null : Number(row.duration_hours || 0),
    parts: row.parts_note || '',
    partsUsed: parts.map((p) => ({ name: p.part_name || '', qty: Number(p.qty || 0), price: Number(p.unit_price || 0) })),
    partsCost: Number(row.parts_cost || 0), serviceType: row.service_type || '',
    inKm: row.in_km === null ? null : Number(row.in_km || 0),
    outKm: row.out_km === null ? null : Number(row.out_km || 0),
    date: row.service_date || '', at: ms(row.created_at), by: row.created_by || '',
    vehicleId: row.vehicle_id || ''
  };
}

export async function readMaintenanceLogs() {
  const [rows, parts] = await Promise.all([all('maintenance_logs'), all('maintenance_parts_used')]);
  const byLog = {};
  parts.forEach((p) => { (byLog[p.maintenance_log_id] = byLog[p.maintenance_log_id] || []).push(p); });
  const out = {};
  rows.forEach((r) => { out[r.id] = maintenanceShape(r, byLog[r.id] || []); });
  return out;
}

export async function writeMaintenanceLog(id, payload) {
  const row = {
    id,
    vehicle_id: payload.vehicleId || null,
    plate: payload.plate || '',
    mechanic: payload.mechanic || null,
    duration_hours: payload.duration === undefined || payload.duration === null ? null : num(payload.duration, 0),
    parts_note: payload.parts || null,
    parts_cost: num(payload.partsCost, 0),
    service_type: payload.serviceType || null,
    in_km: payload.inKm === undefined ? null : num(payload.inKm, 0),
    out_km: payload.outKm === undefined ? null : num(payload.outKm, 0),
    service_date: payload.date || new Date().toISOString().slice(0, 10),
    created_by: payload.by || null,
    created_at: iso(payload.at) || new Date().toISOString()
  };
  await expect(supabase.from('maintenance_logs').upsert(row, { onConflict: 'id' }));
  await expect(supabase.from('maintenance_parts_used').delete().eq('maintenance_log_id', id));
  const parts = (payload.partsUsed || []).filter((p) => p && p.name).map((p) => ({
    maintenance_log_id: id,
    part_name: p.name,
    qty: num(p.qty, 0),
    unit_price: num(p.price, 0),
    cost: num(p.qty, 0) * num(p.price, 0)
  }));
  if (parts.length) await expect(supabase.from('maintenance_parts_used').insert(parts));
}

export async function deleteMaintenanceLog(id) {
  await expect(supabase.from('maintenance_parts_used').delete().eq('maintenance_log_id', id));
  await expect(supabase.from('maintenance_logs').delete().eq('id', id));
}

/* ------------------------------------------------------------------ */
/* OA requests                                                         */
/* ------------------------------------------------------------------ */
const OA_TABLES = {
  driver_expenses: 'oa_driver_expenses',
  public_expenses: 'oa_public_expenses',
  vehicle_requests: 'oa_vehicle_requests',
  leave_requests: 'oa_leave_requests',
  outing_requests: 'oa_outing_requests'
};

function commonOaShape(row) {
  return {
    status: row.status || 'pending',
    timestamp: ms(row.submitted_at),
    createdStr: row.submitted_at ? new Date(row.submitted_at).toLocaleString() : '',
    approver: row.approver_role || '',
    approverName: row.approver_name || '',
    approveRemark: row.approve_remark || '',
    approveTime: ms(row.approved_at)
  };
}

function oaShape(type, row) {
  const base = commonOaShape(row);
  if (type === 'driver_expenses') {
    return {
      ...base,
      driverName: row.driver_name || '',
      plate: row.plate || '',
      orderId: row.order_id || '',
      amount: row.amount_text || currencyAmount(row.amount, row.currency),
      amountValue: Number(row.amount || 0),
      currency: row.currency || 'ZMW',
      type: row.expense_type || '',
      remark: row.remark || '',
      liters: row.liters === null ? 0 : Number(row.liters || 0),
      unitPrice: row.unit_price === null ? 0 : Number(row.unit_price || 0),
      isFuel: !!row.is_fuel,
      appliedAt: ms(row.applied_at),
      appliedTo: row.applied_to || '',
      appliedNote: row.applied_note || '',
      applyError: row.apply_error || ''
    };
  }
  if (type === 'public_expenses') {
    return {
      ...base,
      applicant: row.applicant || '',
      category: row.category || '',
      currency: row.currency || 'ZMW',
      amount: Number(row.amount || 0),
      date: row.expense_date || '',
      remark: row.remark || ''
    };
  }
  if (type === 'vehicle_requests') {
    return {
      ...base,
      applicant: row.applicant || '',
      vehicle: row.vehicle || '',
      reason: row.reason || '',
      startDate: row.start_at ? new Date(row.start_at).toISOString() : '',
      endDate: row.end_at ? new Date(row.end_at).toISOString() : ''
    };
  }
  if (type === 'leave_requests') {
    return {
      ...base,
      applicant: row.applicant || '',
      dept: row.department || '',
      startDate: row.start_date || '',
      days: Number(row.days || 0),
      reason: row.reason || ''
    };
  }
  return {
    ...base,
    applicant: row.applicant || '',
    purpose: row.purpose || '',
    startDate: row.start_at ? new Date(row.start_at).toISOString() : ''
  };
}

export async function readOa(type) {
  const table = OA_TABLES[type];
  if (!table) return {};
  const rows = await all(table);
  const out = {};
  rows.forEach((r) => { out[r.id] = oaShape(type, r); });
  return out;
}

export async function writeOa(type, id, payload, partial = false) {
  const table = OA_TABLES[type];
  if (!table) return;
  const row = { id };
  const common = {
    status: 'status', approver: 'approver_role', approverName: 'approver_name',
    approveRemark: 'approve_remark', timestamp: 'submitted_at',
    appliedAt: 'applied_at', appliedTo: 'applied_to', appliedNote: 'applied_note',
    applyError: 'apply_error'
  };
  Object.keys(common).forEach((k) => {
    if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) {
      let v = payload[k];
      if (['timestamp', 'appliedAt', 'approveTime'].includes(k)) v = iso(v);
      if (v === '') v = null;
      row[common[k]] = v;
    }
  });
  if (Object.prototype.hasOwnProperty.call(payload, 'approveTime')) row.approved_at = iso(payload.approveTime);

  if (type === 'driver_expenses') {
    const map = {
      driverName: 'driver_name', plate: 'plate', orderId: 'order_id',
      currency: 'currency', type: 'expense_type', remark: 'remark',
      liters: 'liters', unitPrice: 'unit_price', isFuel: 'is_fuel'
    };
    Object.keys(map).forEach((k) => {
      if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) {
        row[map[k]] = payload[k] === '' ? null : payload[k];
      }
    });
    if (!partial || Object.prototype.hasOwnProperty.call(payload, 'amount')) {
      const parsed = parseAmount(payload.amount, payload.currency || 'ZMW');
      row.amount = payload.amountValue !== undefined ? num(payload.amountValue, 0) : parsed.amount;
      row.amount_text = typeof payload.amount === 'string' ? payload.amount : currencyAmount(row.amount, payload.currency || parsed.currency);
      if (payload.currency) row.currency = payload.currency;
    }
  } else if (type === 'public_expenses') {
    const map = { applicant: 'applicant', category: 'category', currency: 'currency', amount: 'amount', date: 'expense_date', remark: 'remark' };
    Object.keys(map).forEach((k) => {
      if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) {
        row[map[k]] = payload[k] === '' ? null : payload[k];
      }
    });
  } else if (type === 'vehicle_requests') {
    const map = { applicant: 'applicant', vehicle: 'vehicle', reason: 'reason', startDate: 'start_at', endDate: 'end_at' };
    Object.keys(map).forEach((k) => {
      if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) {
        row[map[k]] = ['startDate', 'endDate'].includes(k) ? iso(payload[k]) : (payload[k] === '' ? null : payload[k]);
      }
    });
  } else if (type === 'leave_requests') {
    const map = { applicant: 'applicant', dept: 'department', startDate: 'start_date', days: 'days', reason: 'reason' };
    Object.keys(map).forEach((k) => {
      if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) {
        row[map[k]] = payload[k] === '' ? null : payload[k];
      }
    });
  } else {
    const map = { applicant: 'applicant', purpose: 'purpose', startDate: 'start_at' };
    Object.keys(map).forEach((k) => {
      if ((!partial || Object.prototype.hasOwnProperty.call(payload, k)) && payload[k] !== undefined) {
        row[map[k]] = k === 'startDate' ? iso(payload[k]) : (payload[k] === '' ? null : payload[k]);
      }
    });
  }
  await expect(supabase.from(table).upsert(clean(row), { onConflict: 'id' }));
}

export async function deleteOa(type, id) {
  const table = OA_TABLES[type];
  if (!table) return;
  await expect(supabase.from(table).delete().eq('id', id));
}

/* ------------------------------------------------------------------ */
/* Attendance                                                          */
/* ------------------------------------------------------------------ */
export async function readAttendanceUsers() {
  const rows = await all('attendance_users');
  const out = {};
  rows.forEach((r) => {
    out[r.device_id] = {
      name: r.name || '', eid: r.employee_id || '', dept: r.department || '',
      deviceId: r.device_id, boundAt: ms(r.bound_at)
    };
  });
  return out;
}

export async function readAttendanceUser(deviceId) {
  const row = await one('attendance_users', 'device_id', deviceId);
  return row ? {
    name: row.name || '', eid: row.employee_id || '', dept: row.department || '',
    deviceId: row.device_id, boundAt: ms(row.bound_at)
  } : null;
}

export async function writeAttendanceUser(deviceId, payload) {
  await expect(supabase.from('attendance_users').upsert({
    device_id: deviceId,
    employee_id: payload.eid || '',
    name: payload.name || '',
    department: payload.dept || null,
    bound_at: iso(payload.boundAt) || new Date().toISOString(),
    active: true
  }, { onConflict: 'device_id' }));
}

export async function deleteAttendanceUser(deviceId) {
  await expect(supabase.from('attendance_users').delete().eq('device_id', deviceId));
}

/* 考勤定位点：管理员自定义，多个点各自设置允许半径（米） */
function attendanceLocationShape(row) {
  return {
    id: row.id,
    name: row.name || '',
    lat: Number(row.lat),
    lng: Number(row.lng),
    radius: Number(row.radius_m || 0),
    active: row.active !== false,
    createdAt: ms(row.created_at),
    updatedAt: ms(row.updated_at),
    by: row.updated_by || ''
  };
}

export async function readAttendanceLocations() {
  const rows = (await expect(
    supabase.from('attendance_locations').select('*').order('created_at', { ascending: true })
  )) || [];
  const out = {};
  rows.forEach((r) => { out[r.id] = attendanceLocationShape(r); });
  return out;
}

export async function readAttendanceLocation(id) {
  const row = await one('attendance_locations', 'id', id);
  return row ? attendanceLocationShape(row) : null;
}

export async function writeAttendanceLocation(id, payload, partial = false) {
  const current = partial ? await readAttendanceLocation(id) : null;
  const src = { ...(current || {}), ...(payload || {}) };
  const lat = num(src.lat, NaN);
  const lng = num(src.lng, NaN);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error('invalid latitude');
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) throw new Error('invalid longitude');

  const radius = Math.max(10, Math.min(20000, Math.round(num(src.radius, 200))));
  await expect(supabase.from('attendance_locations').upsert({
    id: id,
    name: String(src.name || 'Attendance Point').slice(0, 120),
    lat: lat,
    lng: lng,
    radius_m: radius,
    active: src.active === undefined ? true : !!src.active,
    updated_by: src.by || null
  }, { onConflict: 'id' }));
}

export async function deleteAttendanceLocation(id) {
  await expect(supabase.from('attendance_locations').delete().eq('id', id));
}

function scheduleShape(row) {
  return {
    start: String(row.start_time || '08:30').slice(0, 5),
    end: String(row.end_time || '17:30').slice(0, 5),
    workdays: (row.workdays || [1, 2, 3, 4, 5]).map(Number),
    lateGrace: Number(row.late_grace_min || 0),
    earlyGrace: Number(row.early_grace_min || 0)
  };
}

export async function readAttendanceSchedule(employeeId) {
  const row = await one('attendance_schedules', 'employee_id', employeeId);
  return row ? scheduleShape(row) : null;
}

/* 整表读取排班：路径 tms/attendance/schedules 返回 { employeeId: schedule } */
export async function readAttendanceSchedules() {
  const rows = await all('attendance_schedules');
  const out = {};
  rows.forEach((r) => {
    if (!r.employee_id) return;
    out[r.employee_id] = scheduleShape(r);
  });
  return out;
}

export async function writeAttendanceSchedule(employeeId, payload, partial = false) {
  const current = partial ? await readAttendanceSchedule(employeeId) : null;
  const src = { ...(current || {}), ...(payload || {}) };
  await expect(supabase.from('attendance_schedules').upsert({
    employee_id: employeeId,
    start_time: src.start || '08:30',
    end_time: src.end || '17:30',
    workdays: src.workdays || [1, 2, 3, 4, 5],
    late_grace_min: num(src.lateGrace, 0),
    early_grace_min: num(src.earlyGrace, 0),
    updated_by: src.by || null
  }, { onConflict: 'employee_id' }));
}

export async function deleteAttendanceSchedule(employeeId) {
  await expect(supabase.from('attendance_schedules').delete().eq('employee_id', employeeId));
}

export async function readAttendanceSettings() {
  const row = await one('attendance_settings', 'id', 1);
  return {
    default: row ? scheduleShape(row) : {
      start: '08:30', end: '17:30', workdays: [1, 2, 3, 4, 5], lateGrace: 0, earlyGrace: 0
    }
  };
}

export async function writeAttendanceSettings(payload, partial = false) {
  const src = payload && payload.default ? payload.default : payload;
  if (!src) return;
  await expect(supabase.from('attendance_settings').upsert({
    id: 1,
    default_start: src.start || '08:30',
    default_end: src.end || '17:30',
    workdays: src.workdays || [1, 2, 3, 4, 5],
    late_grace_min: num(src.lateGrace, 0),
    early_grace_min: num(src.earlyGrace, 0),
    updated_by: payload.by || null
  }, { onConflict: 'id' }));
}

export async function readAttendanceLogs(date) {
  const rows = (await expect(supabase.from('attendance_logs').select('*').eq('work_date', date))) || [];
  const out = {};
  rows.forEach((r) => {
    out[r.employee_id] = {
      name: r.employee_name || '', dept: r.department || '',
      eid: r.employee_id || '',
      checkIn: r.check_in ? String(r.check_in).slice(0, 8) : '',
      checkOut: r.check_out ? String(r.check_out).slice(0, 8) : ''
    };
  });
  return out;
}

/* 整表读取考勤历史：路径 tms/attendance/logs 返回 { date: { employeeId: log } } */
export async function readAttendanceLogsAll() {
  const rows = await all('attendance_logs');
  const out = {};
  rows.forEach((r) => {
    const date = r.work_date ? String(r.work_date) : '';
    if (!date || !r.employee_id) return;
    const bucket = out[date] = out[date] || {};
    bucket[r.employee_id] = {
      name: r.employee_name || '', dept: r.department || '',
      eid: r.employee_id || '',
      checkIn: r.check_in ? String(r.check_in).slice(0, 8) : '',
      checkOut: r.check_out ? String(r.check_out).slice(0, 8) : ''
    };
  });
  return out;
}

export async function readAttendanceLog(date, employeeId) {
  const rows = (await expect(supabase.from('attendance_logs').select('*').eq('work_date', date).eq('employee_id', employeeId).limit(1))) || [];
  const row = rows[0];
  if (!row) return null;
  return {
    name: row.employee_name || '', dept: row.department || '', eid: row.employee_id || '',
    checkIn: row.check_in ? String(row.check_in).slice(0, 8) : '',
    checkOut: row.check_out ? String(row.check_out).slice(0, 8) : ''
  };
}

export async function writeAttendanceLog(date, employeeId, payload, partial = false) {
  const row = {
    work_date: date,
    employee_id: employeeId,
    employee_name: payload.name || null,
    department: payload.dept || null,
    check_in: payload.checkIn || null,
    check_out: payload.checkOut || null
  };
  await expect(supabase.from('attendance_logs').upsert(row, { onConflict: 'work_date,employee_id' }));
}

export async function deleteAttendanceLog(date, employeeId) {
  await expect(supabase.from('attendance_logs').delete().eq('work_date', date).eq('employee_id', employeeId));
}

export async function deleteAttendanceLogsByDate(date) {
  await expect(supabase.from('attendance_logs').delete().eq('work_date', date));
}

/* ------------------------------------------------------------------ */
/* FX, SLA, fuel and audit                                             */
/* ------------------------------------------------------------------ */
export async function readFxRates() {
  const rows = (await expect(supabase.from('fx_rates').select('*').order('effective_at', { ascending: true }))) || [];
  const out = {};
  rows.forEach((r) => {
    out[r.id] = {
      rate: Number(r.rate || 0),
      effectiveAt: ms(r.effective_at),
      by: r.created_by || '',
      createdAt: ms(r.created_at)
    };
  });
  return out;
}

export async function writeFxRate(id, payload) {
  await expect(supabase.from('fx_rates').upsert({
    id: /^\d+$/.test(String(id)) ? Number(id) : undefined,
    rate: num(payload.rate, 0),
    effective_at: iso(payload.effectiveAt) || new Date().toISOString(),
    created_by: payload.by || null
  }, id && /^\d+$/.test(String(id)) ? { onConflict: 'id' } : undefined));
}

export async function readFxCurrencies() {
  const rows = await all('fx_currencies');
  const out = {};
  rows.forEach((r) => { out[r.code] = { usd: Number(r.usd_rate || 0) }; });
  return out;
}

export async function writeFxCurrencies(payload) {
  const rows = Object.keys(payload || {}).filter((k) => k !== 'updatedAt' && k !== 'by').map((code) => ({
    code,
    usd_rate: num(payload[code] && payload[code].usd !== undefined ? payload[code].usd : payload[code], 0),
    updated_by: payload.by || null
  })).filter((r) => r.usd_rate > 0);
  if (rows.length) await expect(supabase.from('fx_currencies').upsert(rows, { onConflict: 'code' }));
}

export async function readSla() {
  const rows = await all('timeliness_sla');
  const hours = {};
  let updatedAt = null;
  let by = '';
  rows.forEach((r) => {
    hours[r.node_key] = Number(r.hours || 0);
    if (ms(r.updated_at) > (updatedAt || 0)) { updatedAt = ms(r.updated_at); by = r.updated_by || ''; }
  });
  return { hours, updatedAt, by };
}

export async function writeSla(payload) {
  const rows = Object.keys((payload && payload.hours) || {}).map((key) => ({
    node_key: key,
    label_zh: (payload.labels && payload.labels[key]) || key,
    hours: num(payload.hours[key], 0),
    updated_by: payload.by || null
  })).filter((r) => r.hours > 0);
  if (rows.length) await expect(supabase.from('timeliness_sla').upsert(rows, { onConflict: 'node_key' }));
}

export async function readFuel() {
  const row = await one('fuel_settings', 'id', 1);
  return {
    empty: row ? Number(row.empty_rate || 0.39) : 0.39,
    loaded: row ? Number(row.loaded_rate || 0.5) : 0.5,
    tolerance: row ? Number(row.tolerance || 0.05) : 0.05,
    updatedAt: row ? ms(row.updated_at) : null,
    by: row ? row.updated_by || '' : ''
  };
}

export async function writeFuel(payload) {
  await expect(supabase.from('fuel_settings').upsert({
    id: 1,
    empty_rate: num(payload.empty, 0.39),
    loaded_rate: num(payload.loaded, 0.5),
    tolerance: num(payload.tolerance, 0.05),
    updated_by: payload.by || null
  }, { onConflict: 'id' }));
}

export async function readAudit() {
  const rows = (await expect(supabase.from('audit_logs').select('*').order('occurred_at', { ascending: false }))) || [];
  const out = {};
  rows.forEach((r) => {
    out[r.id] = {
      at: ms(r.occurred_at), by: r.actor_name || '', role: r.actor_role || '',
      action: r.action || '', target: r.target || '', detail: r.detail || '',
      before: r.before_data || undefined, after: r.after_data || undefined
    };
  });
  return out;
}

export async function writeAudit(payload) {
  await expect(supabase.from('audit_logs').insert({
    occurred_at: iso(payload.at) || new Date().toISOString(),
    actor_name: payload.by || null,
    actor_role: payload.role || null,
    action: payload.action || '',
    target: payload.target || null,
    detail: payload.detail === undefined || payload.detail === null ? null : String(payload.detail),
    before_data: payload.before || null,
    after_data: payload.after || null
  }));
}

/* ------------------------------------------------------------------ */
/* Driver advances and order drafts                                    */
/* ------------------------------------------------------------------ */
function advanceShape(row) {
  return {
    driver: row.driver_name || '',
    type: row.advance_type || 'advance',
    amount: Number(row.amount || 0),
    currency: row.currency || 'ZMW',
    date: row.advance_date || '',
    note: row.note || '',
    at: ms(row.created_at),
    rate: row.exchange_rate === null ? null : Number(row.exchange_rate || 0),
    usd: Number(row.usd_value || 0),
    by: row.created_by || '',
    createdAt: ms(row.created_at)
  };
}

export async function readDriverAdvances() {
  const rows = await all('driver_advances');
  const out = {};
  rows.forEach((r) => { out[r.id] = advanceShape(r); });
  return out;
}

export async function writeDriverAdvance(id, payload) {
  await expect(supabase.from('driver_advances').upsert({
    id,
    driver_name: payload.driver || '',
    advance_type: payload.type || 'advance',
    amount: num(payload.amount, 0),
    currency: payload.currency || 'ZMW',
    usd_value: num(payload.usd, 0),
    exchange_rate: payload.rate === null ? null : num(payload.rate, null),
    advance_date: payload.date || new Date().toISOString().slice(0, 10),
    note: payload.note || null,
    created_by: payload.by || null
  }, { onConflict: 'id' }));
}

export async function deleteDriverAdvance(id) {
  await expect(supabase.from('driver_advances').delete().eq('id', id));
}

export async function writeOrderDraft(id, payload) {
  await expect(supabase.from('order_drafts').upsert({
    id,
    payload,
    created_by: payload && payload.by ? payload.by : null
  }, { onConflict: 'id' }));
}

export async function readOrderDrafts() {
  const rows = await all('order_drafts');
  const out = {};
  rows.forEach((r) => { out[r.id] = r.payload || {}; });
  return out;
}

export async function readOrderDraft(id) {
  const row = await one('order_drafts', 'id', id);
  return row ? (row.payload || {}) : null;
}

export async function deleteOrderDraft(id) {
  await expect(supabase.from('order_drafts').delete().eq('id', id));
}
