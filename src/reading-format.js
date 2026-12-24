// تحويل القياسات المجمّعة إلى أسماء ووحدات القراءة المعتادة.
// https://github.com/davidsmfreire/shinemonitor-api/blob/main/python/shinemonitor_api/models.py
import { fmt, parseTs, validity } from './model.js';

const fields = new Map(Object.entries({
  bt_grid_voltage: ['Grid Voltage', 'V'],
  bt_grid_frequency: ['Grid Frequency', 'Hz'],
  bt_voltage_1: ['PV1 Input Voltage', 'V'],
  bt_input_power: ['PV1 Input Power', 'W'],
  pv_input_current: ['PV1 Input Current', 'A'],
  bt_battery_voltage: ['Battery Voltage', 'V'],
  bt_battery_capacity: ['Battery Capacity', '%'],
  bt_battery_charging_current: ['Battery Charging Current', 'A'],
  bt_battery_discharge_current: ['Battery Discharge Current', 'A'],
  bt_ac_output_voltage: ['AC Output Voltage', 'V'],
  bt_grid_AC_frequency: ['AC Output Frequency', 'Hz'],
  bt_ac_output_apparent_power: ['AC Output Apparent Power', 'VA'],
  bt_load_active_power_sole: ['AC Output Active Power', 'W'],
  bt_output_load_percent: ['Output Load Percent', '%'],
  gd_battery_rating_voltage: ['Battery Rating Voltage', 'V'],
  gd_grid_rating_voltage: ['Grid Rating Voltage', 'V'],
  gd_ac_output_rating_active_power: ['AC Output Rating Active Power', 'W'],
}));

export function groupedPoints(dat) {
  // التوقيت الرقمي لحظة مطلقة. لا نضيف فرق المحطة إليها مرة ثانية.
  const raw = String(dat?.gts ?? '').trim();
  const epoch = /^\d{13}$/.test(raw) ? Number(raw) : null;
  const val = epoch ? fmt.iso(epoch) : raw.replace('T', ' ');
  const ts = parseTs(val);
  if (!ts || fmt.iso(ts) !== val) return [];
  const points = [{ title: 'Timestamp', val, unit: '', epoch }];
  if (dat.sn != null) points.push({title: 'SN', val: String(dat.sn), unit: ''});
  for (const group of Object.values(dat.pars || {})) {
    if (!Array.isArray(group)) continue;
    for (const row of group) {
      const field = fields.get(row?.id) || fields.get(row?.par);
      if (!field || !/^-?\d+(\.\d+)?$/.test(String(row.val).trim())) continue;
      const [title, unit] = field;
      if (row.unit && String(row.unit).trim().toLowerCase() !== unit.toLowerCase()) continue;
      points.push({ title, unit, val: String(row.val) });
    }
  }
  return points;
}

// الخادم الصيني يأخذ ساعة المحطة المكتوبة ويحوّلها إلى وقت رقمي كأنها بتوقيت الصين (UTC+8).
// لذلك يتأخر الوقت الرقمي بمقدار (8 ساعات − توقيت المحطة): خمس ساعات في سوريا (UTC+3).
// هذا فرق ثابت محسوب من توقيت المحطة، لا مستنتج من عمر العينة، فلا يحتاج مطابقة يدوية.
const SERVER_UTC_MIN = 480;
export function autoClock(stationUtcMin, offset) {
  const delta = (SERVER_UTC_MIN - stationUtcMin) * 60000;
  return delta ? { delta, offset, epoch: true, start: 0, auto: true } : null;
}
// عاكس متوقف منذ خمس ساعات قد يشبه عينة حديثة متأخرة الساعة. العينة المتوقفة لا تتقدّم،
// فلا نؤكد الفرق (للسجل والتنبيهات) إلا بعد عينتين مختلفتين كلتاهما حديثة بعد التصحيح.
export function confirmClock(clock, raw) {
  if (clock.confirmed) return clock;
  if (!clock.start) return { ...clock, start: raw };
  return raw > clock.start ? { ...clock, confirmed: true } : clock;
}

// لا نستنتج فرق الساعة من عمر العينة. نطابق وقت السجل الرسمي لنفس العينة حتى الثانية.
export function matchClock(m, official, offset, staleMin, now = Date.now()) {
  const t = parseTs(official);
  if (!t || fmt.iso(t) !== official || !m.ts || !m.stale) return null;
  const difference = t + offset - Math.floor(m.ts / 1000) * 1000;
  const delta = Math.round(difference / 900000) * 900000;
  if (Math.abs(difference - delta) > 5000) return null;
  const age = now - (m.ts + delta);
  if (age < 0 || age >= staleMin * 60000 || !delta || Math.abs(delta) > 14 * 3600000) return null;
  return { delta, offset, epoch: !!m.epoch, start: m.ts, confirmed: true };
}

export function adjustGrouped(points, clock, offset, staleMin) {
  if (!clock || clock.offset !== offset || !(clock.confirmed || clock.auto)) return points;
  const p = points.find(p => p.title === 'Timestamp');
  if (!p || !!p.epoch !== clock.epoch) return points;
  const raw = p.epoch || (parseTs(p.val) + offset);
  if (!raw || Math.floor(raw / 1000) < Math.floor(clock.start / 1000) || !validity(raw, staleMin).stale) return points;
  const epoch = raw + clock.delta;
  if (validity(epoch, staleMin).stale) return points;
  return points.map(x => x === p ? { ...p, epoch, raw, val: fmt.iso(epoch), adjusted: true } : x);
}

// لا نُعاير استناداً إلى عمر القراءة وحده. يجب تطابق خمس قيم والوقت حتى الثانية.
export function pairedClock(reference, grouped, offset, staleMin) {
  if (reference.stale || !grouped.epoch || !grouped.stale || !reference.ts) return null;
  const keys = ['soc', 'outW', 'gridV', 'pvW', 'batV'];
  if (!keys.every(k => Number.isFinite(reference[k]) && reference[k] === grouped[k])) return null;
  if (Math.floor(reference.ts / 1000) % 900 !== Math.floor(grouped.ts / 1000) % 900) return null;
  return matchClock(grouped, fmt.iso(reference.ts - offset), offset, staleMin);
}
