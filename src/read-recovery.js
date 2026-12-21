import { adjustGrouped } from './reading-format.js';
import { ApiError, WatchPowerApi } from './api.js';
import { normalize } from './model.js';

// جلسات القراءة البديلة مؤقتة. لا تُسلَّم إلى التحكم أو التخزين أو العامل الأصلي.
const routes = new WeakMap();
export function resetRoute(api) { routes.delete(api); }
const cooldown = 10 * 60000;
const label = (client) => ({ shine: 'ShineMonitor', watchpower: 'خادم WatchPower', dessWeb: 'DessMonitor Web', dess: 'DessMonitor' })[client.profile];
const same = (a, b) => String(a).trim() === String(b).trim();
const recoverable = (e) => /^ERR_(SYSTEM_EXCEPTION|SIGN|NOT_FOUND_DEVICE)\b/.test(e.desc || '');
const reason = (e) => e.desc?.match(/^ERR_[A-Z_]+/)?.[0] ||
  (e instanceof ApiError && !e.desc && !e.message.includes('ERR_') ? e.message : 'تعذّر الاتصال أو القراءة');

function valid(result, dev, options) {
  const serial = result.points.find((p) => /^sn$/i.test(String(p.title).trim()))?.val;
  if (serial && !same(serial, dev.sn)) throw new ApiError('الرقم التسلسلي غير مطابق');
  const m = normalize(result.points, options.staleMin, options.offset);
  if (m.stale || ![m.gridV, m.pvW, m.outW, m.soc, m.batV].some(Number.isFinite))
    throw new ApiError('لا توجد قراءة حديثة صالحة');
}

function routeState(api, dev) {
  const key = JSON.stringify([dev.sn, dev.pn, dev.devcode, dev.devaddr]);
  let state = routes.get(api);
  if (state?.key !== key) {
    state = { key, retryAt: 0 };
    routes.set(api, state);
  }
  return state;
}

export async function readDashboard(api, dev, dates, options = {}) {
  const active = options.active || (() => true);
  const state = routeState(api, dev);
  const read = async (client, device, method = 'regular') => {
    const result = method === 'grouped'
      ? { points: await client.groupedData(device), historical: false }
      : method === 'english' ? { points: await client.lastData(device, 'en'), historical: false }
      : await client.dashboardReading(device, dates);
    if (method === 'grouped' && options.clock) {
      result.points = adjustGrouped(result.points, options.clock, options.offset, options.staleMin);
    }
    valid(result, dev, options);
    state.route = { client, device, method, until: state.route?.until ?? Date.now() + cooldown };
    return { ...result, grouped: method === 'grouped', readSource: method === 'grouped' ? 'DessMonitor · القياسات المجمّعة' : method === 'english' ? 'DessMonitor (en)' : label(client) };
  };
  let groupedTried = false;
  // بعد استئناف التطبيق قد يتغير العميل. جرّب المسار المؤكد أولاً دون تأخير تسجيل دخول بديل.
  if (!state.route && options.clock && api.profile === 'dess' && dev.sn && dev.pn && dev.devcode != null &&
      options.clock.confirmed && !state.probed) {
    state.probed = true;
    state.route = { client: api, device: dev, method: 'grouped', until: Date.now() + cooldown };
  }
  if (state.route && state.route.method === 'grouped' && Date.now() >= state.route.until) state.route = null;
  if (state.route) {
    groupedTried = state.route.method === 'grouped';
    const { client, device, method } = state.route;
    try { return await read(client, device, method); }
    catch (e) {
      state.route = null;
      if (!active() || e.action === 'authSource') throw e;
      if (groupedTried && options.clock && recoverable(e)) groupedTried = false;
    } // العودة إلى الأصل قبل محاولة اكتشاف جديدة
  }
  try {
    const result = await api.dashboardReading(dev, dates);
    if (options.clock && !groupedTried && active() && normalize(result.points, options.staleMin, options.offset).stale) {
      try { return await read(api, dev, 'grouped'); }
      catch (e) { if (e.action === 'authSource') throw e; }
    }
    return result;
  } catch (error) {
    if (!recoverable(error) || !active() || !dev.sn) throw error;
    const now = Date.now();
    const notes = [];
    // تغيير لغة طلب القراءة لا يحتاج دخولاً جديداً. لا نعيد محاولة عنوان فشل للتو.
    const tryDess = api.profile === 'dess' && error.desc.startsWith('ERR_SYSTEM_EXCEPTION') && dev.pn && dev.devcode != null;
    // خادم أعاد السجل الكامل لهذا الجهاز يعيد القراءة بكل حقولها، فنفضّله على القياسات المجمّعة
    if (state.history) {
      try { return await read(state.history, dev); }
      catch (e) { if (!active()) throw e; }
    }
    if (tryDess && !groupedTried) {
      try { return await read(api, dev, 'grouped'); }
      catch (e) {
        if (!active() || e.action === 'authSource') throw e;
        notes.push('القياسات المجمّعة · ' + reason(e));
      }
    }
    if (now < state.retryAt) {
      throw new ApiError([error.message, state.note].filter(Boolean).join(' · '), error.code);
    }
    state.retryAt = now + cooldown;
    if (tryDess) {
      try { return await read(api, dev, 'english'); }
      catch (e) {
        if (e.action === 'authSource') throw e;
        notes.push('DessMonitor (en) · ' + reason(e));
      }
    }
    const profiles = api.profile === 'dess' ? ['dess', 'watchpower', 'dessWeb', 'shine'] : ['shine', 'dess'];
    for (const profile of profiles) {
      if (!active()) throw error;
      if (profile === 'shine' && state.noShine) {
        notes.push('ShineMonitor · الحساب غير موجود في هذه الجلسة');
        continue;
      }
      if (profile !== api.profile && (!api.usr || !api.pwdHash)) break;
      const client = profile === api.profile ? api : new WatchPowerApi({ profile, usr: api.usr, pwdHash: api.pwdHash });
      let stage = 'الدخول';
      try {
        if (client !== api) await client.authenticate();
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
        if (profile === 'shine' && stage === 'الدخول' && e.desc === 'ERR_NOT_FOUND_USR') state.noShine = true;
        notes.push(label(client) + ' · ' + stage + ' (' + reason(e) + ')');
      }
    }
    state.note = notes.join(' · ');
    throw new ApiError([error.message, state.note].filter(Boolean).join(' · '), error.code);
  }
}

// السجل مستقل عن القراءة الحية: القياسات المجمّعة لا تحمل سجلاً، فنبحث عن خادم يعيده لنفس الجهاز.
async function findHistory(api, dev, date, state) {
  for (const profile of ['watchpower', 'dessWeb']) {
    const client = new WatchPowerApi({ profile, usr: api.usr, pwdHash: api.pwdHash });
    try {
      await client.authenticate();
      const history = await client.dayHistory(dev, date);
      // يوم فارغ لا يثبت أن المسار يعمل
      if (history.rows.length) { state.history = client; return; }
    } catch { /* نجرب الخادم التالي */ }
  }
  state.historyRetryAt = Date.now() + cooldown;
}

export async function readHistory(api, dev, date) {
  const state = routeState(api, dev);
  const route = state.route;
  if (route && route.method !== 'grouped') return route.client.dayHistory(route.device, date);
  if (state.history) {
    try { return await state.history.dayHistory(dev, date); }
    catch { state.history = null; }
  }
  try { return await api.dayHistory(dev, date); }
  catch (error) {
    if (api.profile !== 'dess' || !recoverable(error) || !api.usr || !api.pwdHash) throw error;
    if (!state.finding && Date.now() >= (state.historyRetryAt || 0)) {
      state.finding = findHistory(api, dev, date, state).finally(() => { state.finding = null; });
    }
    await state.finding;
    if (!state.history) throw error;
    return state.history.dayHistory(dev, date);
  }
}
