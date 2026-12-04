import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './supabase-config.js';

/* 司机端设备码（免登录链接用）。
   存放在 localStorage 的 tms_device_code_v1，由 tms-core.js 的 TMS.device.ensure() 生成。
   这里在每次请求前读一次（而不是建客户端时读），保证首次打开时"先取码再发请求"
   的顺序永远成立，也避免模块加载早于取码导致的空头。 */
const DEVICE_KEY = 'tms_device_code_v1';

function readDeviceCode() {
  try {
    return String(localStorage.getItem(DEVICE_KEY) || '').trim();
  } catch (e) {
    return '';
  }
}

/* 服务端用 request.headers -> x-device-code 做 anon 行级授权：
   只有"本机设备码已绑定"的那一单才会被放行。没有设备码的页面（管理端）不加头，
   行为与之前完全一致。 */
function fetchWithDevice(input, init) {
  const code = readDeviceCode();
  if (!code) return fetch(input, init);
  const options = Object.assign({}, init || {});
  const headers = new Headers((init && init.headers) || {});
  headers.set('x-device-code', code);
  options.headers = headers;
  return fetch(input, options);
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  global: { fetch: fetchWithDevice },
  auth: {
    storage: window.sessionStorage,
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false
  },
  realtime: {
    params: { eventsPerSecond: 5 }
  }
});

window.__TMS_SUPABASE__ = supabase;
window.SUPABASE_CONFIG = { url: SUPABASE_URL, key: SUPABASE_KEY };
