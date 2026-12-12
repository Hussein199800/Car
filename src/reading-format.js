// تحويل القياسات المجمّعة إلى أسماء ووحدات القراءة المعتادة.
// https://github.com/davidsmfreire/shinemonitor-api/blob/main/python/shinemonitor_api/models.py
import { fmt, parseTs } from './model.js';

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
