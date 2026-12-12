// التخزين المحلي، تسجيل القراءات، ملخصات الأيام، والتصدير
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { gridPresent } from './model.js';
import { MAX_GAP_MS } from './timeline.js';

const P = 'taqati.';
export const store = {
  get(k, d) {
    try { const v = localStorage.getItem(P + k); return v ? JSON.parse(v) : d; } catch { return d; }
  },
  set(k, v) {
    try { localStorage.setItem(P + k, JSON.stringify(v)); return true; } catch { return false; }
  },
  del(k) { try { localStorage.removeItem(P + k); } catch { /* تجاهل */ } },
  keys(prefix) {
    const out = [];
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith(P + prefix)) out.push(k.slice(P.length)); } } catch { /* تجاهل */ }
    return out;
  },
};

export function dayKey(t = Date.now()) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export const today = (offset = 0) => dayKey(Date.now() + offset * 864e5);
// سجل الخادم بتوقيته هو: نطبّق فرق توقيت المحطة، ثم نُبقي فقط ما يقع في اليوم المعروض بتوقيت الهاتف
export function shiftToDay(samples, off, date) {
  if (off) samples.forEach((x) => { x.ts += off; });
  return samples.filter((x) => dayKey(x.ts) === date);
}

export function addDays(date, n) {
  const d = new Date(date + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return dayKey(d.getTime());
}

// ---------- تسجيل القراءات محلياً (يعمل كاحتياط عند تعذّر سجل الخادم) ----------
// تُضاف الحقول الجديدة في آخر القائمة فقط حتى تبقى السجلات القديمة مقروءة
const REC_FIELDS = ['ts', 'pvW', 'outW', 'soc', 'batV', 'gridV', 'batW', 'todayWh', 'mode', 'gridRatedV', 'temp'];
const KEEP_DAYS = 62;

export function recordSample(sn, s) {
  if (!s.ts || s.stale) return;
  const key = `rec.${sn}.${dayKey(s.ts)}`;
  const rows = store.get(key, []);
  if (rows.length && rows[rows.length - 1][0] >= s.ts) return; // نفس القراءة سبق تسجيلها
  rows.push(REC_FIELDS.map((f) => s[f] ?? null));
  if (!store.set(key, rows)) { pruneRecords(sn, 20); store.set(key, rows); }
  if (Math.random() < 0.02) pruneRecords(sn, KEEP_DAYS);
}

export function localDay(sn, date) {
  return store.get(`rec.${sn}.${date}`, []).map((r) => Object.fromEntries(REC_FIELDS.map((f, i) => [f, r[i]])));
}

function pruneRecords(sn, keepDays) {
  const cutoff = today(-keepDays);
  store.keys(`rec.${sn}.`).forEach((k) => { if (k.slice(-10) < cutoff) store.del(k); });
}

// ---------- ملخص يوم ----------
const MAX_GAP_H = MAX_GAP_MS / 36e5; // فجوة أكبر من 20 دقيقة تعني انقطاع البيانات فلا نحسبها

// «Line Mode»: البيت يتغذى من كهرباء الشبكة مباشرة عبر الإنفرتر
const isLine = (m) => /line|utility|bypass/i.test(m || '');

export function summarize(date, samples, source) {
  const s = samples.filter((x) => x.ts).sort((a, b) => a.ts - b.ts);
  let loadH = 0, pvH = 0, gridSampleH = 0, batSampleH = 0, energyH = 0;
  let loadWh = null, pvWh = null, gridH = 0, batH = 0, coveredH = 0;
  let chgWh = null, disWh = null, solarChgWh = null, gridChgWh = null, gridLoadWh = 0, nightLoadWh = null, modeH = 0, nightH = 0, inferH = 0;
  for (let i = 1; i < s.length; i++) {
    const dt = (s[i].ts - s[i - 1].ts) / 36e5;
    if (dt <= 0 || dt > MAX_GAP_H) continue;
    const x = s[i];
    coveredH += dt;
    if (x.outW != null) loadH += dt;
    if (x.pvW != null) pvH += dt;
    if (x.gridV != null) gridSampleH += dt;
    if (x.batW != null || x.mode) batSampleH += dt;
    const grid = gridPresent(x.gridV, x.gridRatedV);
    if (x.outW != null) loadWh = (loadWh ?? 0) + x.outW * dt;
    if (x.pvW != null) pvWh = (pvWh ?? 0) + x.pvW * dt;
    if (grid) gridH += dt;
    if (/battery/i.test(x.mode || '') || (x.batW != null && x.batW < -20)) batH += dt;
    // من أين جاء شحن البطارية؟ الألواح تشحن بما لا يتجاوز إنتاجها، والباقي من الكهرباء
    // ولا يحدث شحن من الكهرباء إلا في وضع الشبكة (Line Mode)
    // هل البيت على الشبكة في هذه القراءة؟ من وضع التشغيل إن أُرسل، وإلا استنتاجاً:
    // لا شبكة ← لا. شبكة والبطارية تُفرّغ ← لا. شبكة والبطارية لا تُفرّغ والألواح أقل من الحمل ← نعم.
    let line = x.mode ? isLine(x.mode) : null;
    if (line === null) {
      if (x.gridV == null) { /* جهد الشبكة غير مقروء: يبقى غير معروف */ } else if (!grid) line = false;
      else if (x.batW != null && x.batW < -20) line = false;
      else if (x.batW != null && x.outW != null && x.pvW != null && x.pvW + 50 < x.outW) line = true;
      if (line !== null) inferH += dt;
    }
    if (x.batW != null) {
      const chg = Math.max(0, x.batW), dis = Math.max(0, -x.batW);
      chgWh = (chgWh ?? 0) + chg * dt;
      disWh = (disWh ?? 0) + dis * dt;
      // في وضع الشبكة يمرّ الحمل من الشبكة، والألواح تشحن البطارية أولاً وما نقص فمن الشبكة
      if (chg === 0 || line === false || (line === true && x.pvW != null)) {
        if (line !== null && x.outW != null) energyH += dt;
        const solar = line ? Math.min(chg, Math.max(0, x.pvW)) : chg;
        solarChgWh = (solarChgWh ?? 0) + solar * dt;
        gridChgWh = (gridChgWh ?? 0) + (chg - solar) * dt;
      }
    }
    if (line !== null && (!line || x.outW != null)) {
      modeH += dt;
      if (line && x.outW != null) gridLoadWh += x.outW * dt;
    }
    if (x.pvW != null && x.outW != null) {
      nightLoadWh ??= 0;
      if (x.pvW < 20) { nightLoadWh += x.outW * dt; nightH += dt; }
    }
  }
  // عدّاد «إنتاج اليوم» في الجهاز قد يحمل قيمة الأمس لدقائق بعد منتصف الليل قبل أن يُصفَّر،
  // فنأخذ القيم بعد آخر تصفير فقط
  let meter = s.map((x) => x.todayWh).filter((v) => v != null);
  for (let i = meter.length - 1; i > 0; i--) {
    if (meter[i] < meter[i - 1]) { meter = meter.slice(i); break; }
  }
  const today = meter;
  // نسبة 0% مع جهد بطارية صفر أو غير مقروء تعني أن الإنفرتر لم يقرأ البطارية (مطفأ أو فاصل)، لا أنها فرغت فعلاً
  const socOk = (x) => Number.isFinite(x.soc) && x.soc >= 0 && x.soc <= 100 && !(x.soc === 0 && !(x.batV > 5));
  const socs = s.filter(socOk).map((x) => x.soc);
  const loads = s.map((x) => x.outW).filter((v) => v != null);
  // أول وقت لأدنى وأعلى نسبة شحن، ووقت امتلاء البطارية
  let minAt = null, maxAt = null, fullAt = null;
  for (const x of s) {
    if (!socOk(x)) continue;
    if (minAt === null || x.soc < minAt.soc) minAt = x;
    if (maxAt === null || x.soc > maxAt.soc) maxAt = x;
    if (fullAt === null && x.soc >= 100) fullAt = x;
  }
  const temps = s.map((x) => x.temp).filter((v) => v != null);
  const kwh = (wh) => (coveredH > 0 && wh != null ? wh / 1000 : null);
  // الاستقلالية: نسبة استهلاك البيت التي لم تأتِ من كهرباء الشبكة (لا مباشرة ولا عبر شحن البطارية).
  // نحسبها فقط إذا كان وضع التشغيل معروفاً في معظم الوقت، وإلا لا يمكن الفصل بدقة
  const knownPct = coveredH > 0 ? modeH / coveredH : 0;
  const modeKnown = knownPct >= 0.8;
  // مصدر رقم الشبكة: لا يرسل الجهاز عدّاد استيراد، فالرقم تقديري دائماً.
  // «جزئي» إذا غطّت القراءات أقل من 22 ساعة من يوم مضى، أو عُرف وضع الشبكة في أقل من 95% منها
  const past = date < dayKey();
  const gridBasis = knownPct < 0.5 || s.length < 2 ? null : (knownPct >= 0.95 && (!past || coveredH >= 22)) ? 'estimated' : 'partial';
  const independence = modeKnown && energyH >= coveredH - 1e-6 && gridChgWh != null && loadWh > 0 ? Math.max(0, Math.min(100, (1 - (gridLoadWh + gridChgWh) / loadWh) * 100)) : null;
  return {
    v: SUMMARY_V,
    date,
    source,
    count: s.length,
    // الإنتاج من عدّاد الجهاز نفسه إن وُجد، وإلا بالتكامل على قدرة الألواح
    pvKwh: today.length ? Math.max(...today) / 1000 : kwh(pvWh),
    pvFromMeter: today.length > 0,
    loadKwh: kwh(loadWh),
    socMin: socs.length ? Math.min(...socs) : null,
    socMax: socs.length ? Math.max(...socs) : null,
    peakW: loads.length ? Math.max(...loads) : null,
    gridH,
    batH,
    coveredH, loadH, pvH, gridSampleH, batSampleH, energyH,
    socMinAt: minAt?.ts ?? null,
    socMaxAt: maxAt?.ts ?? null,
    fullAt: fullAt?.ts ?? null,
    chgKwh: kwh(chgWh),
    disKwh: kwh(disWh),
    solarChgKwh: kwh(solarChgWh),
    gridChgKwh: kwh(gridChgWh),
    gridLoadKwh: gridBasis ? kwh(gridLoadWh) : null,
    // سحب الشبكة الكلي = حمل البيت في وضع الشبكة + ما شحن البطارية منها (بلا عدّ مرتين)
    gridKwh: gridBasis && gridChgWh != null ? kwh(gridLoadWh + gridChgWh) : null,
    gridBasis,
    gridKnownPct: Math.round(knownPct * 100),
    inferredPct: coveredH > 0 ? Math.round((inferH / coveredH) * 100) : 0,
    nightLoadKwh: kwh(nightLoadWh),
    // ساعات بلا إنتاج (ليل أو غيم كثيف): لحساب معدل استهلاك الليل
    nightH,
    independence,
    tempMax: temps.length ? Math.max(...temps) : null,
  };
}

// تُعاد حسابات الملخصات القديمة لتمييز القياسات المفقودة من الصفر المقاس.
export const SUMMARY_V = 5;
export function cachedSummary(sn, date) {
  const c = store.get(`sum.${sn}.${date}`, null);
  return c && c.v === SUMMARY_V ? c : null;
}
export function cacheSummary(sn, sum) {
  // نحفظ ملخص الأيام الماضية نهائياً فقط إذا كان من سجل الخادم الكامل؛ القراءات المحلية
  // قد تكون جزئية (التطبيق لم يكن مفتوحاً طوال اليوم) فلا نمنع جلب بيانات أكمل لاحقاً
  if (sum.date < today() && sum.count > 0 && sum.source === 'server') store.set(`sum.${sn}.${sum.date}`, sum);
}

// ---------- التصدير ----------
export function toCsv(header, rows) {
  const q = (v) => {
    // الأرقام (ومنها السالبة كتفريغ البطارية) تبقى أرقاماً
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
    let s = v === null || v === undefined ? '' : String(v);
    // نص يبدأ بعلامة صيغة (ولو بعد مسافات أو محارف ضابطة) لا يُنفَّذ في برامج الجداول
    if (!/^-?\d+(\.\d+)?$/.test(s) && /^[\s\u0000-\u001f]*[=+\-@]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + [header, ...rows].map((r) => r.map(q).join(',')).join('\r\n');
}

// text: نص (CSV) أو Uint8Array (PDF). الملف الثنائي يُكتب بترميز base64 دون Encoding
export async function shareFile(name, text, { mime = 'text/csv;charset=utf-8', dialog = 'مشاركة التقرير' } = {}) {
  const bin = text instanceof Uint8Array;
  if (Capacitor.isNativePlatform()) {
    let data = text;
    if (bin) { let s = ''; for (let i = 0; i < text.length; i += 0x8000) s += String.fromCharCode(...text.subarray(i, i + 0x8000)); data = btoa(s); }
    const res = await Filesystem.writeFile({ path: name, data, directory: Directory.Cache, ...(bin ? {} : { encoding: Encoding.UTF8 }) });
    await Share.share({ title: name, url: res.uri, dialogTitle: dialog });
    return;
  }
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function totals(sums) {
  const ok = sums.filter((s) => s.count > 1);
  const values = (days, key) => days.map((s) => s[key]).filter(Number.isFinite);
  const sum = (numbers) => numbers.reduce((a, b) => a + b, 0);
  const add = (key) => {
    const known = values(ok, key);
    return known.length ? sum(known) : null;
  };
  const pv = add('pvKwh');
  const load = add('loadKwh');
  // المتوسط اليومي من الأيام المكتملة فقط؛ اليوم الجاري أو يوم ناقص البيانات يخفض المتوسط خطأً
  const full = ok.filter((s) => s.date < today() && s.coveredH >= 18);
  const base = full.length ? full : ok;
  const avgOf = (key) => {
    const known = values(base, key);
    return known.length ? sum(known) / known.length : null;
  };
  const best = ok.reduce((b, s) => (s.pvKwh != null && (!b || s.pvKwh > b.pvKwh) ? s : b), null);
  // الاستقلالية للفترة: موزونة بالاستهلاك، ومن الأيام التي عُرف فيها وضع التشغيل فقط
  const ind = ok.filter((s) => s.independence != null && s.loadKwh > 0);
  const indLoad = ind.reduce((a, s) => a + s.loadKwh, 0);
  const independence = indLoad > 0 ? ind.reduce((a, s) => a + s.independence * s.loadKwh, 0) / indLoad : null;
  // سحب الشبكة من الأيام التي يُعرف فيها فقط (تقدير)، مع عدد الأيام الناقصة
  const g = ok.filter((s) => s.gridKwh != null);
  const socs = ok.filter((s) => s.socMin != null);
  return { days: ok.length, pv, load, avgPv: avgOf('pvKwh'), avgLoad: avgOf('loadKwh'), gridH: add('gridH'), batH: add('batH'), best,
    solarChg: add('solarChgKwh'), gridChg: add('gridChgKwh'), independence,
    grid: g.length ? g.reduce((a, s) => a + s.gridKwh, 0) : null, gridDays: g.length,
    gridPartial: g.filter((s) => s.gridBasis === 'partial' && s.date < today()).length,
    socMin: socs.length ? socs.reduce((m, s) => (s.socMin < m.socMin ? s : m)) : null };
}
