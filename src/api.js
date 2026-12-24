import { groupedPoints } from './reading-format.js';
import pkg from '../package.json' with { type: 'json' };
import { parseTs } from './model.js';

// عميل خوادم WatchPower (منصة DessMonitor / ShineMonitor)
// التوقيع: sha1(salt + sha1(password) + actionString) عند الدخول،
// ثم sha1(salt + secret + token + actionString) لبقية الطلبات.

const COMPANY_KEY = 'bnrl_frRFjEz8Mkn';

export const PROFILES = {
  dess: { base: 'https://api.dessmonitor.com/public/', authAction: 'authSource', source: '1' },
  dessWeb: { base: 'https://web.dessmonitor.com/public/', authAction: 'authSource', source: '1' },
  // خادم تطبيق WatchPower نفسه. الأجهزة والحسابات تتبع التطبيق الذي سجّلها، ويحدده _app_id_.
  // https://github.com/davidsmfreire/shinemonitor-api/blob/main/python/shinemonitor_api/_protocol.py
  watchpower: {
    base: 'https://android.shinemonitor.com/public/', authAction: 'authSource', source: '1',
    context: { i18n: 'en_US', lang: 'en_US', source: '1', _app_client_: 'android', _app_id_: 'wifiapp.volfw.watchpower', _app_version_: '1.0.6.3' },
  },
  shine: { base: 'https://ios.shinemonitor.com/public/', authAction: 'auth', source: '0' },
};

const APP = { _app_client_: 'android', _app_id_: 'com.taqati.solar', _app_version_: pkg.version };

// مسارات بديلة للقراءة فقط: لا تمر منها أوامر التحكم أبداً
const READ_ONLY = ['dessWeb', 'watchpower'];
const READ_ACTIONS = ['authSource', 'webQueryDeviceEs', 'queryDeviceLastData', 'queryDeviceDataOneDay'];

// «لا توجد بيانات» من الرمز الخام للخادم، لا من الرسالة المترجمة
export const isNoRecord = (e) => e?.code === 12 || /NO_RECORD/.test(String(e?.desc || ''));

export class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export async function sha1(text) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// مطابق لـ quote_plus في بايثون حتى يطابق التوقيع ما يُرسل حرفياً
export function quotePlus(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}

const ERROR_AR = {
  ERR_PASSWORD_VERIF_FAIL: 'اسم المستخدم أو كلمة المرور غير صحيحة',
  ERR_USR_NOT_FOUND: 'المستخدم غير موجود',
  ERR_NO_RECORD: 'لا توجد بيانات',
  ERR_NOT_FOUND_COMPANY_KEY: 'مفتاح الشركة غير معروف',
  ERR_SIGN: 'رفض WatchPower توقيع الطلب (ERR_SIGN)',
  ERR_TOKEN_EXPIRE: 'انتهت الجلسة',
  ERR_NO_AUTH: 'لا توجد صلاحية',
  ERR_DEV_OFFLINE: 'الجهاز غير متصل',
  ERR_UNSUPPORTED: 'هذا الإعداد لا يدعم قراءة قيمته الحالية',
  ERR_SYSTEM_EXCEPTION: 'لم يستطع خادم WatchPower قراءة هذه القيمة من الإنفرتر الآن',
  ERR_DEVICE_RESPONSE_TIMEOUT: 'الإنفرتر لم يرد في الوقت المحدد، حاول بعد قليل',
  ERR_FORMAT_ERROR: 'صيغة القيمة غير مقبولة',
  ERR_NOT_FOUND_DEVICE: 'الجهاز غير موجود في الحساب',
};

// الخادم يضيف أحياناً تفاصيل بعد الرمز مثل «ERR_UNSUPPORTED(cmd is null!!)»
export function errorAr(desc, code) {
  const key = String(desc || '').match(/^ERR_[A-Z_]+/)?.[0];
  if (ERROR_AR[desc] || (key && ERROR_AR[key])) return ERROR_AR[desc] || ERROR_AR[key];
  // رمز غير معروف: رسالة عربية مع الرمز للمساعدة في التشخيص بدل عرض الرمز الإنجليزي وحده
  if (key) return `رفض خادم WatchPower الطلب (${desc})`;
  return desc || `خطأ من الخادم (${code})`;
}

export class WatchPowerApi {
  constructor(session = {}) {
    this.profile = session.profile || 'dess';
    this.usr = session.usr || '';
    this.pwdHash = session.pwdHash || '';
    this.token = session.token || '';
    this.secret = session.secret || '';
    this.expire = session.expire || 0;
  }

  get session() {
    const { profile, usr, pwdHash, token, secret, expire } = this;
    return { profile, usr, pwdHash, token, secret, expire };
  }

  async login(usr, password) {
    return this.loginWithHash(usr, await sha1(password));
  }

  // الدخول ببصمة كلمة المرور (من النسخة الاحتياطية) دون معرفة كلمة المرور نفسها
  async loginWithHash(usr, pwdHash, preferred = 'dess') {
    this.usr = usr.trim();
    this.pwdHash = pwdHash;
    let lastErr;
    // بعض الحسابات تعمل على خادم DessMonitor وأخرى على ShineMonitor
    for (const profile of preferred === 'shine' ? ['shine', 'dess'] : ['dess', 'shine']) {
      this.profile = profile;
      try {
        await this.authenticate();
        return this.session;
      } catch (err) {
        lastErr = err;
        if (err.code === undefined) throw err; // خطأ شبكة: لا داعي لتجربة الخادم الآخر
      }
    }
    throw lastErr;
  }

  // عدة طلبات متزامنة (التحديث والتقارير والإعدادات) قد تكتشف انتهاء الجلسة معاً؛
  // نجعلها تنتظر دخولاً واحداً بدل أن يُبطل كل دخول رمز الآخر
  authenticate() {
    if (!this.authPromise) this.authPromise = this.doAuthenticate().finally(() => { this.authPromise = null; });
    return this.authPromise;
  }

  async doAuthenticate() {
    this.token = '';
    this.secret = '';
    const p = PROFILES[this.profile];
    const res = await this.request(p.authAction, {
      usr: this.usr,
      'company-key': COMPANY_KEY,
      source: p.source,
      ...APP,
      ...(this.profile === 'dessWeb' ? { lang: 'en_US' } : {}),
    }, false);
    const dat = res.dat || {};
    if (!dat.token || !dat.secret) throw new ApiError('استجابة دخول غير صالحة', -1);
    this.token = dat.token;
    this.secret = dat.secret;
    this.expire = Date.now() + (Number(dat.expire) || 3600) * 1000;
  }

  async request(action, params = {}, retry = true) {
    const p = PROFILES[this.profile];
    const isAuth = action === p.authAction;
    if (READ_ONLY.includes(this.profile) && !READ_ACTIONS.includes(action))
      throw new ApiError('هذا المسار للقراءة فقط');
    // سياق التطبيق كاملاً في آخر كل طلب وداخل التوقيع، دون تكرار أي حقل
    if (p.context) {
      const own = Object.entries(params).filter(([k]) => !(k in p.context));
      params = { ...Object.fromEntries(own), ...p.context };
    }
    if (!isAuth && (!this.token || Date.now() > this.expire - 120000)) await this.authenticate();

    const salt = String(Date.now());
    let actionStr = `&action=${action}`;
    for (const [k, v] of Object.entries(params)) actionStr += `&${k}=${quotePlus(v)}`;
    const { token, secret } = this;
    const sign = isAuth
      ? await sha1(salt + this.pwdHash + actionStr)
      : await sha1(salt + secret + token + actionStr);
    let url = `${p.base}?sign=${sign}&salt=${salt}`;
    if (!isAuth) url += `&token=${quotePlus(token)}`;
    url += actionStr;

    let data;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    try {
      const resp = await fetch(url, { signal: ctrl.signal });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      data = await resp.json();
    } catch (e) {
      throw new ApiError('تعذّر الاتصال بالخادم، تحقق من الإنترنت');
    } finally {
      clearTimeout(timer);
    }

    if (data.err && data.err !== 0) {
      // انتهاء الجلسة أو رفض التوقيع: نعيد الدخول مرة واحدة
      const sessionErr = /TOKEN|AUTH|SIGN|VERIF/.test(data.desc || '');
      if (!isAuth && retry && sessionErr) {
        if (!this.token || (this.token === token && this.secret === secret)) await this.authenticate();
        return this.request(action, params, false);
      }
      const err = new ApiError(errorAr(data.desc, data.err), data.err);
      err.desc = data.desc || '';
      err.action = action;
      throw err;
    }
    return data;
  }

  // ---------- الأجهزة ----------
  async listDevices() {
    const devices = [];
    const seen = new Set();
    const add = (d) => {
      if (!d || !d.sn || seen.has(d.sn) || !d.pn) return;
      seen.add(d.sn);
      devices.push({
        pn: d.pn, sn: d.sn, devcode: d.devcode, devaddr: d.devaddr ?? 1,
        alias: d.devalias || d.alias || d.sn, status: d.status ?? 0, pid: d.pid,
      });
    };

    // واجهة الويب تعرض أجهزة الحساب مباشرة، دون طلب معرّف محطة.
    if (READ_ONLY.includes(this.profile)) {
      const r = await this.request('webQueryDeviceEs');
      (r.dat?.device || []).forEach(add);
      return devices;
    }
    let plants = [];
    try {
      const r = await this.request('queryPlants', { pagesize: 50 });
      plants = r.dat?.plant || [];
    } catch (e) {
      if (e.code === undefined) throw e;
    }

    for (const plant of plants) {
      const before = devices.length; // لكل محطة: إن لم تُعد أجهزتها مباشرة نجرب مجمّعاتها
      try {
        const r = await this.request('webQueryDeviceEs', { pid: plant.pid, page: 0, pagesize: 50 });
        (r.dat?.device || []).forEach(add);
      } catch (e) { /* نجرب طريقة المجمّعات */ }
      if (devices.length > before) continue;
      try {
        const r = await this.request('webQueryCollectorsEs', { pid: plant.pid, page: 0, pagesize: 50 });
        for (const c of r.dat?.collector || []) {
          const d = await this.request('queryCollectorDevices', { pn: c.pn });
          (d.dat?.dev || []).forEach((x) => add({ ...x, pn: x.pn || c.pn, pid: plant.pid }));
        }
      } catch (e) { /* تجاهل */ }
    }

    if (!devices.length) {
      try {
        const r = await this.request('webQueryDeviceEs', { page: 0, pagesize: 50 });
        (r.dat?.device || []).forEach(add);
      } catch (e) { /* تجاهل */ }
    }
    return devices;
  }

  devParams(dev) {
    return { pn: dev.pn, devcode: dev.devcode, devaddr: dev.devaddr, sn: dev.sn };
  }

  // توثيق المنصة يضع بيانات التطبيق بعد معرّفات الجهاز وداخل التوقيع.
  async contextualRead(action, dev, extra = {}) {
    const params = { i18n: 'en_US', ...this.devParams(dev), ...extra, source: PROFILES[this.profile].source, ...APP };
    return this.request(action, params);
  }

  async groupedData(dev) {
    const r = await this.contextualRead('querySPDeviceLastData', dev);
    return groupedPoints(r.dat);
  }

  // آخر قراءة: مصفوفة من {title, val, unit}
  async lastData(dev, i18n = 'en_US') {
    const r = this.profile === 'dess' && i18n === 'en_US'
      ? await this.contextualRead('queryDeviceLastData', dev)
      : await this.request('queryDeviceLastData', { ...this.devParams(dev), i18n });
    const dat = r.dat;
    if (Array.isArray(dat)) return dat;
    if (Array.isArray(dat?.data)) return dat.data;
    return [];
  }

  async dashboardReading(dev, dates) {
    try {
      return { points: await this.lastData(dev), historical: false };
    } catch (error) {
      if ((error.action && error.action !== 'queryDeviceLastData') ||
          !/^ERR_(SYSTEM_EXCEPTION|SIGN)\b/.test(error.desc || '')) throw error;
      const directCode = error.desc.match(/^ERR_[A-Z_]+/)[0];
      let failure;
      for (const date of dates) {
        let history;
        try {
          history = await this.dayHistory(dev, date);
        } catch (historyError) {
          const stage = historyError.action === 'queryDeviceDataOneDay' ? 'سجل اليوم الكامل'
            : historyError.action === PROFILES[this.profile].authAction ? 'تجديد الجلسة' : 'سجل القراءات';
          const reason = historyError.desc?.match(/^ERR_[A-Z_]+/)?.[0] || 'تعذّر الاتصال';
          const err = new ApiError(`القراءة المباشرة (${directCode}) · ${stage} (${reason})`, historyError.code);
          if (stage !== 'تجديد الجلسة') err.desc = historyError.desc;
          failure ||= err;
          // استثناء الخادم قد يخص يوماً واحداً (كأول دقائق بعد منتصف الليل): نجرّب اليوم التالي في القائمة
          if (!/^ERR_SYSTEM_EXCEPTION\b/.test(err.desc || '')) throw failure;
          continue;
        }
        const { titles, rows } = history;
        const index = titles.findIndex((title) => /^(timestamp|time|date)$/i.test(String(title).trim()));
        let latest;
        let latestTs = 0;
        for (const row of rows) {
          const ts = parseTs(row[index]);
          if (ts > latestTs && row.length === titles.length && row.some((value, i) =>
            i !== index && !/^(id|sn)$/i.test(titles[i]) && value != null && String(value).trim() !== '')) {
            latest = row;
            latestTs = ts;
          }
        }
        if (latest) {
          const points = titles.map((title, i) => ({ title, val: latest[i], unit: '' }));
          return { points, historical: true };
        }
      }
      if (failure) throw failure;
      throw new ApiError(`القراءة المباشرة (${directCode}) · لا توجد عيّنة مؤرّخة صالحة في سجل اليوم أو الأمس`, error.code);
    }
  }

  // سجل يوم كامل: يعيد {titles, rows}
  async dayHistory(dev, date) {
    if (READ_ONLY.includes(this.profile)) {
      try {
        const r = await this.request('queryDeviceDataOneDay', { ...this.devParams(dev), date, i18n: 'en_US' });
        const titles = (r.dat?.title || []).map(t => t.title);
        const rows = (r.dat?.row || []).map(r => r.field || []);
        return { titles, rows };
      } catch (e) {
        if (isNoRecord(e)) return { titles: [], rows: [] };
        throw e;
      }
    }
    const titles = [];
    const rows = [];
    for (let page = 0; page < 30; page++) {
      let r;
      let wholeDay = false;
      try {
        r = await this.request('queryDeviceDataOneDayPaging', {
          ...this.devParams(dev), date, page, pagesize: 200, i18n: 'en_US',
        });
      } catch (e) {
        if (isNoRecord(e)) break;
        if (e.action !== 'queryDeviceDataOneDayPaging' || !/^ERR_SYSTEM_EXCEPTION\b/.test(e.desc)) throw e;
        try {
          r = await this.contextualRead('queryDeviceDataOneDay', dev, { date });
        } catch (fallbackError) {
          if (isNoRecord(fallbackError) && !rows.length) break;
          throw fallbackError;
        }
        wholeDay = true;
        titles.length = 0;
        rows.length = 0;
      }
      const dat = r.dat || {};
      if (!titles.length) (dat.title || []).forEach((t) => titles.push(t.title));
      const batch = dat.row || [];
      batch.forEach((row) => rows.push(row.field || []));
      // بلا total نكمل حتى صفحة ناقصة؛ معه نتوقف عند بلوغه
      const total = Number(dat.total);
      if (wholeDay || !batch.length || (total > 0 ? rows.length >= total : batch.length < 200)) break;
    }
    return { titles, rows };
  }

  // ---------- الإعدادات ----------
  async ctrlFields(dev) {
    const p = PROFILES[this.profile];
    const r = await this.request('queryDeviceCtrlField', { ...this.devParams(dev), i18n: 'en_US', source: p.source });
    return r.dat?.field || [];
  }

  async ctrlValue(dev, id) {
    const p = PROFILES[this.profile];
    const r = await this.request('queryDeviceCtrlValue', { ...this.devParams(dev), id, i18n: 'en_US', source: p.source });
    return r.dat || {};
  }

  // القيم الحالية لكل الإعدادات دفعة واحدة — مصدر احتياطي عندما تتعذّر قراءة إعداد بمفرده
  async parameters(dev) {
    const p = PROFILES[this.profile];
    const r = await this.request('queryDeviceParsEs', { ...this.devParams(dev), i18n: 'en_US', source: p.source });
    return r.dat?.parameter || [];
  }

  // ---------- ميزات إضافية من الخادم ----------
  // كلها اختيارية: بعض الحسابات لا تتيحها، فالواجهة تخفي الميزة عند رفض الخادم ولا تعرض زراً لا يعمل.

  // سجل الأعطال والتحذيرات الذي يحفظه الخادم للجهاز (من أقدم تاريخ يطلبه التطبيق حتى الآن)
  async warnings(dev, sdate, edate) {
    const out = [];
    for (let page = 0; page < 10; page++) {
      let r;
      try {
        r = await this.request('queryDeviceWarning', { ...this.devParams(dev), sdate, edate, i18n: 'en_US', page, pagesize: 50 });
      } catch (e) {
        if (isNoRecord(e)) break;
        throw e;
      }
      const list = r.dat?.warning || [];
      out.push(...list);
      if (list.length < 50 || (r.dat?.total != null && out.length >= Number(r.dat.total))) break;
    }
    return out;
  }

  // إنتاج كل شهر من سنة (كيلوواط ساعة)، ومجموع الإنتاج منذ أول قراءة
  async energyYear(dev, year) {
    const r = await this.request('queryDeviceEnergyYearPerMonth', { ...this.devParams(dev), date: String(year) });
    return (r.dat?.permonth || []).map((x) => ({ month: Number(String(x.ts).slice(5, 7)), kwh: Number(x.val) }));
  }

  async energyTotal(dev) {
    const r = await this.request('queryDeviceEnergyTotal', this.devParams(dev));
    const v = Number(r.dat?.energy);
    return Number.isFinite(v) ? v : null;
  }

  // وحدة الواي فاي (المجمّع): كل كم ثانية ترفع القراءات، وإعادة تشغيلها عن بُعد
  async collectorInfo(pn) {
    const r = await this.request('queryCollectorInfo', { pn });
    return (r.dat?.collector || []).find((c) => c.pn === pn) || null;
  }

  async restartCollector(pn) {
    const r = await this.request('restartCollector', { pn });
    return Number(r.dat?.ret ?? 2);
  }

  // معلومات المنظومة: القدرة المصممة للألواح وتاريخ التركيب
  async plantInfo(pid) {
    const r = await this.request('queryPlantInfo', { plantid: pid });
    return r.dat || null;
  }

  async setCtrl(dev, id, val) {
    const p = PROFILES[this.profile];
    return this.request('ctrlDevice', { ...this.devParams(dev), id, val, i18n: 'en_US', source: p.source });
  }
}
