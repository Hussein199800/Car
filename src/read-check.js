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
  const pointInfo = (points) => {
    const sn = points.find(p => /^sn$/i.test(p.title))?.val;
    if (sn && String(sn).trim() !== String(dev.sn).trim()) return 'جهاز مختلف';
    const m = normalize(points, options.staleMin, options.offset);
    const count = [m.soc, m.gridV, m.pvW, m.outW, m.batV].filter(Number.isFinite).length;
    return (m.ts ? fmt.dateTime(m.ts) + (m.stale ? ' · خارج المدة' : '') : 'وقت غير متاح') + ' · ' + count + '/5 قياسات';
  };
  await run('القراءة المباشرة', async () => pointInfo(await api.lastData(dev)));
  if (api.profile === 'dess') await run('القياسات المجمّعة', async () => pointInfo(await api.groupedData(dev)));
  for (const date of dates) {
    await run('السجل · ' + date, async () => {
      const history = await api.dayHistory(dev, date);
      const idx = history.titles.findIndex(t => /^sn$/i.test(String(t).trim()));
      const rows = history.rows.filter(row => row.length === history.titles.length &&
        (idx < 0 || !row[idx] || String(row[idx]).trim() === String(dev.sn).trim()));
      const samples = rowsToSamples({ ...history, rows }).filter(s =>
        [s.soc, s.gridV, s.pvW, s.outW, s.batV].some(Number.isFinite));
      return 'وصلت ' + history.rows.length + ' · صالحة ' + samples.length +
        (samples.length ? ' · آخرها ' + fmt.time(samples[samples.length - 1].ts + options.offset) : '');
    });
  }
}
