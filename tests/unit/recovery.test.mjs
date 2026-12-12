import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WatchPowerApi } from '../../src/api.js';
import { readDashboard, readHistory } from '../../src/read-recovery.js';
import { fmt } from '../../src/model.js';

const dev = { sn: 'ABC', pn: 'PN', devcode: 2451, devaddr: 1 };
const sample = (sn = dev.sn, minutes = 1) => ({ points: [
  { title: 'Timestamp', val: fmt.iso(Date.now() - minutes * 60000) },
  { title: 'SN', val: sn }, { title: 'Battery Capacity', val: '18' },
], historical: false });
const failure = () => { throw Object.assign(new Error('error'), { desc: 'ERR_SYSTEM_EXCEPTION' }); };
const primary = () => {
  const api = new WatchPowerApi({ usr: 'user', pwdHash: 'hash', token: 'primary' });
  api.dashboardReading = failure;
  api.listDevices = async () => [dev];
  return api;
};

test('a changed address is used only for readings, not control', async () => {
  const api = primary();
  api.listDevices = async () => [{ ...dev, devaddr: 2 }];
  api.dashboardReading = async (d) => d.devaddr === 2 ? sample() : failure();
  assert.equal((await readDashboard(api, dev, [])).readSource, 'DessMonitor');
  assert.equal(dev.devaddr, 1);
});

test('secondary session stays separate and is reused for the same device and history', async (t) => {
  const api = primary();
  const auth = t.mock.method(WatchPowerApi.prototype, 'authenticate', async function () {
    assert.equal(this.token, '');
    this.token = 'secondary';
  });
  t.mock.method(WatchPowerApi.prototype, 'listDevices', async () => [{ ...dev, pn: 'other' }]);
  t.mock.method(WatchPowerApi.prototype, 'dashboardReading', async () => sample());
  t.mock.method(WatchPowerApi.prototype, 'dayHistory', async function (d) { return [this.token, d.pn]; });
  for (let i = 0; i < 2; i++) assert.equal((await readDashboard(api, dev, [])).readSource, 'ShineMonitor');
  assert.equal(auth.mock.callCount(), 1);
  assert.deepEqual(await readHistory(api, dev, '2026-12-12'), ['secondary', 'other']);
  assert.equal(api.token, 'primary');
  assert.equal(api.profile, 'dess');
});

test('wrong device, stale readings, future times and absent data cannot validate a route', async (t) => {
  const auth = t.mock.method(WatchPowerApi.prototype, 'authenticate', async () => {});
  t.mock.method(WatchPowerApi.prototype, 'listDevices', async () => [dev]);
  for (const result of [sample('other'), sample(dev.sn, 60), sample(dev.sn, -10), { points: [] }]) {
    const api = primary();
    const read = t.mock.method(WatchPowerApi.prototype, 'dashboardReading', async () => result);
    for (let i = 0; i < 2; i++) await assert.rejects(readDashboard(api, dev, []), /ShineMonitor/);
    read.mock.restore();
  }
  assert.equal(auth.mock.callCount(), 4);
});

test('no alternate login after logout, network error or password rejection', async (t) => {
  const api = primary();
  const auth = t.mock.method(WatchPowerApi.prototype, 'authenticate', async () => {});
  let active = true;
  api.listDevices = async () => { active = false; return []; };
  await assert.rejects(readDashboard(api, dev, [], { active: () => active }));
  for (const desc of [undefined, 'ERR_PASSWORD_VERIF_FAIL']) {
    const other = primary();
    other.dashboardReading = async () => { throw Object.assign(new Error('error'), { desc }); };
    await assert.rejects(readDashboard(other, dev, []));
  }
  assert.equal(auth.mock.callCount(), 0);
});
