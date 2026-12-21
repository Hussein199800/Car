import { adjustGrouped } from './reading-format.js';
import { WatchPowerApi } from './api.js';
import { fmt, normalize, rowsToSamples } from './model.js';

// لا نسجّل عنوان الطلب أو نصّ الرد أو نعتمد على نتائج الذاكرة المحلية.
const safeError = (e) => {
  const code = String(e?.desc || '').match(/^ERR_[A-Z_]{2,40}\b/)?.[0];
  const number = Number.isInteger(e?.code) ? ' (' + e.code + ')' : '';
  return (code || 'تعذّر إكمال الطلب') + number;
};

export async function checkReads(api, dev, dates, options, report, active) {
  const run = async (label, read) => {
    if (!active()) return;
    let text;
    try { text = await read(); } catch (e) { text = safeError(e); }
    if (active()) report(label, text);
  };
  const pointInfo = (points, grouped = false) => {
    const sn = points.find(p => /^sn$/i.test(p.title))?.val;
    if (sn && String(sn).trim() !== String(dev.sn).trim()) return 'جهاز مختلف';
    const m = normalize(points, options.staleMin, options.offset);
    const count = [m.soc, m.gridV, m.pvW, m.outW, m.batV].filter(Number.isFinite).length;
    if (grouped && m.ts) {
      const epoch = points.find(p => p.title === 'Timestamp')?.epoch;
      const adjusted = adjustGrouped(points, options.clock, options.offset, options.staleMin);
      const display = adjusted === points ? m : normalize(adjusted, options.staleMin, options.offset);
      if (count >= 3 && display.stale) options.onSample?.({ ...m, epoch });
      const correction = adjusted !== points ? ' · بعد التصحيح ' + fmt.iso(display.ts)
        : options.clock && m.stale ? ' · لم ينطبق التصحيح المحفوظ' : '';
      return 'وقت الخادم ' + fmt.iso(m.ts) + (epoch ? ' · وقت رقمي' : ' · وقت المحطة') + correction +
        (display.stale ? ' · خارج المدة' : ' · ضمن المدة') +
        ' · ' + count + '/5 قياسات · البطارية ' + (m.soc ?? '—') + '% · الحمل ' + (m.outW ?? '—') +
        ' واط · الشبكة ' + (m.gridV ?? '—') + ' فولت · الألواح ' + (m.pvW ?? '—') + ' واط · البطارية ' + (m.batV ?? '—') + ' فولت';
    }
    return (m.ts ? fmt.dateTime(m.ts) + (m.stale ? ' · خارج المدة' : '') : 'وقت غير متاح') + ' · ' + count + '/5 قياسات';
  };
  await run('القراءة المباشرة', async () => pointInfo(await api.lastData(dev)));
  if (api.profile === 'dess') await run('القياسات المجمّعة', async () => pointInfo(await api.groupedData(dev), true));
  const day = async (client, date) => {
    const history = await client.dayHistory(dev, date);
    const idx = history.titles.findIndex(t => /^sn$/i.test(String(t).trim()));
    const rows = history.rows.filter(row => row.length === history.titles.length &&
      (idx < 0 || !row[idx] || String(row[idx]).trim() === String(dev.sn).trim()));
    const samples = rowsToSamples({ ...history, rows }).filter(s =>
      [s.soc, s.gridV, s.pvW, s.outW, s.batV].some(Number.isFinite));
    return 'وصلت ' + history.rows.length + ' · صالحة ' + samples.length +
      (samples.length ? ' · آخرها ' + fmt.time(samples[samples.length - 1].ts + options.offset) : '');
  };
  for (const date of dates) await run('السجل · ' + date, () => day(api, date));
  // خادم تطبيق WatchPower نفسه، بجلسة مؤقتة للقراءة فقط
  if (api.profile !== 'dess' || !api.usr || !api.pwdHash) return;
  const official = new WatchPowerApi({ profile: 'watchpower', usr: api.usr, pwdHash: api.pwdHash });
  await run('خادم WatchPower · المباشرة', async () => pointInfo(await official.lastData(dev)));
  await run('خادم WatchPower · السجل', () => day(official, dates[0]));
}
