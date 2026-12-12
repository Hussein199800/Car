import { ApiError, WatchPowerApi } from './api.js';
import { normalize } from './model.js';

// جلسات القراءة البديلة مؤقتة. لا تُسلَّم إلى التحكم أو التخزين أو العامل الأصلي.
const routes = new WeakMap();
const cooldown = 10 * 60000;
const label = (client) => client.profile === 'shine' ? 'ShineMonitor' : 'DessMonitor';
const same = (a, b) => String(a).trim() === String(b).trim();
const recoverable = (e) => /^ERR_(SYSTEM_EXCEPTION|SIGN|NOT_FOUND_DEVICE)\b/.test(e.desc || '');
const reason = (e) => e.desc?.match(/^ERR_[A-Z_]+/)?.[0] || (e instanceof ApiError ? e.message : 'تعذّر الاتصال');

function valid(result, dev, options) {
  const serial = result.points.find((p) => /^sn$/i.test(String(p.title).trim()))?.val;
  if (serial && !same(serial, dev.sn)) throw new ApiError('الرقم التسلسلي غير مطابق');
  const m = normalize(result.points, options.staleMin, options.offset);
  if (m.stale || ![m.gridV, m.pvW, m.outW, m.soc, m.batV].some(Number.isFinite))
    throw new ApiError('لا توجد قراءة حديثة صالحة');
}

export async function readDashboard(api, dev, dates, options = {}) {
  const active = options.active || (() => true);
  const key = JSON.stringify([dev.sn, dev.pn, dev.devcode, dev.devaddr]);
  let state = routes.get(api);
  if (state?.key !== key) {
    state = { key, retryAt: 0 };
    routes.set(api, state);
  }
  const read = async (client, device) => {
    const result = await client.dashboardReading(device, dates);
    valid(result, dev, options);
    state.route = { client, device };
    return { ...result, readSource: label(client) };
  };
  if (state.route) {
    const { client, device } = state.route;
    try { return await read(client, device); }
    catch { state.route = null; } // العودة إلى الأصل قبل محاولة اكتشاف جديدة
  }
  try {
    return await api.dashboardReading(dev, dates);
  } catch (error) {
    if (!recoverable(error) || !active() || !dev.sn) throw error;
    const now = Date.now();
    if (now < state.retryAt) {
      throw new ApiError([error.message, state.note].filter(Boolean).join(' · '), error.code);
    }
    state.retryAt = now + cooldown;
    const notes = [];
    const other = new WatchPowerApi({
      profile: api.profile === 'dess' ? 'shine' : 'dess', usr: api.usr, pwdHash: api.pwdHash,
    });
    for (const client of [api, other]) {
      if (!active()) throw error;
      if (client === other && (!api.usr || !api.pwdHash)) break;
      let stage = 'الدخول';
      try {
        if (client === other) await other.authenticate();
        if (!active()) throw error;
        stage = 'اكتشاف الجهاز';
        const devices = await client.listDevices();
        const device = devices.find((d) => same(d.sn, dev.sn));
        if (!device) throw new ApiError('لم يظهر الجهاز في القائمة');
        if (client === api && ['pn', 'devcode', 'devaddr'].every((k) => same(dev[k], device[k]))) {
          notes.push(label(client) + ' · عنوان الجهاز لم يتغيّر');
          continue;
        }
        if (!active()) throw error;
        stage = 'القراءة';
        return await read(client, device);
      } catch (e) {
        if (!active()) throw error;
        notes.push(label(client) + ' · ' + stage + ' (' + reason(e) + ')');
      }
    }
    state.note = notes.join(' · ');
    throw new ApiError([error.message, state.note].filter(Boolean).join(' · '), error.code);
  }
}

export function readHistory(api, dev, date) {
  const route = routes.get(api)?.route;
  if (route && same(route.device.sn, dev.sn)) return route.client.dayHistory(route.device, date);
  return api.dayHistory(dev, date);
}
