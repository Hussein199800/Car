import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WatchPowerApi, sha1 } from '../../src/api.js';

const failure = (desc) => Object.assign(new Error(desc), { desc });

test('dashboard prefers the live response', async () => {
  const api = new WatchPowerApi();
  const points = [{ title: 'Grid Voltage', val: '185' }];
  api.lastData = async () => points;
  assert.deepEqual(await api.dashboardReading({}, []), { points, historical: false });
});

test('server exception falls back to the newest valid timestamp across midnight', async () => {
  const api = new WatchPowerApi();
  api.lastData = async () => { throw failure('ERR_SYSTEM_EXCEPTION'); };
  api.dayHistory = async (_, day) => ({
    titles: ['Grid Voltage', 'Timestamp'],
    rows: day === '2026-12-05' ? [] : [
      ['185', '2026-12-04 23:59:00'], ['200', '2026-12-04 23:55:00'], ['220', 'unknown'],
    ],
  });
  const result = await api.dashboardReading({}, ['2026-12-05', '2026-12-04']);
  assert.ok(result.historical);
  assert.deepEqual(result.points.map((p) => p.val), ['185', '2026-12-04 23:59:00']);
});

test('unrelated errors and missing history stay visible', async () => {
  const api = new WatchPowerApi();
  for (const desc of ['ERR_NO_AUTH', 'ERR_SYSTEM_EXCEPTION']) {
    const err = failure(desc);
    api.lastData = async () => { throw err; };
    api.dayHistory = async () => {
      assert.equal(desc, 'ERR_SYSTEM_EXCEPTION');
      return { titles: [], rows: [] };
    };
    await assert.rejects(api.dashboardReading({}, ['2026-12-05']), (e) => desc === 'ERR_NO_AUTH' ? e === err : /لا توجد عيّنة مؤرّخة/.test(e.message));
  }
});

test('a concurrent session change cannot mix the signature and transmitted token', async (t) => {
  const token = 'old+token&1';
  const api = new WatchPowerApi({ token, secret: 'old-secret', expire: Date.now() + 3600000 });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const params = new URL(url).searchParams;
    assert.equal(params.get('token'), token);
    assert.equal(params.get('sign'), await sha1(params.get('salt') + 'old-secret' + token + '&action=queryPlants'));
    return { ok: true, json: async () => ({ err: 0 }) };
  });
  const pending = api.request('queryPlants');
  api.token = 'new-token';
  api.secret = 'new-secret';
  await pending;
});

test('dashboard identifies whether live read or history failed after a signature rejection', async () => {
  const api = new WatchPowerApi();
  api.lastData = async () => { throw failure('ERR_SIGN'); };
  api.dayHistory = async () => { throw failure('ERR_SYSTEM_EXCEPTION'); };
  await assert.rejects(api.dashboardReading({}, ['2026-12-05']), /القراءة المباشرة \(ERR_SIGN\).*سجل القراءات \(ERR_SYSTEM_EXCEPTION\)/);
});

test('late rejection for an old session retries with the current session', async (t) => {
  const api = new WatchPowerApi({ token: 'old', secret: 'a', expire: Date.now() + 3600000 });
  const tokens = [];
  api.authenticate = async () => assert.fail('current session should be reused');
  t.mock.method(globalThis, 'fetch', async (url) => {
    const token = new URL(url).searchParams.get('token');
    tokens.push(token);
    if (token === 'old') {
      api.token = 'new';
      api.secret = 'b';
      return { ok: true, json: async () => ({ err: 1, desc: 'ERR_SIGN' }) };
    }
    return { ok: true, json: async () => ({ err: 0 }) };
  });
  await api.request('queryPlants');
  assert.deepEqual(tokens, ['old', 'new']);
});

test('both system exceptions recover through a single full-day history request', async () => {
  const api = new WatchPowerApi();
  const dev = { sn: 'test', pn: 'collector', devaddr: 2, devcode: 2451 };
  const actions = [];
  api.request = async (action, params) => {
    actions.push(action);
    if (action !== 'queryDeviceDataOneDay') throw Object.assign(failure('ERR_SYSTEM_EXCEPTION'), { action });
    assert.deepEqual(params, { ...dev, date: '2026-12-05', i18n: 'en_US', source: '1',
      _app_id_: 'com.taqati.solar', _app_client_: 'android', _app_version_: '4.0.14' });
    return { dat: { title: [{ title: 'Timestamp' }, { title: 'Grid Voltage' }], row: [
      { field: ['2026-12-05 11:33:42', '202.3'] }, { field: ['2026-12-05 10:19:38', '204.2'] },
    ] } };
  };
  const result = await api.dashboardReading(dev, ['2026-12-05']);
  assert.ok(result.historical);
  assert.deepEqual(result.points.map((p) => p.val), ['2026-12-05 11:33:42', '202.3']);
  assert.deepEqual(actions, ['queryDeviceLastData', 'queryDeviceDataOneDayPaging', 'queryDeviceDataOneDay']);
});

test('a full-day result replaces earlier pages instead of double-counting them', async () => {
  const api = new WatchPowerApi();
  api.request = async (action, params) => {
    if (params.page === 1) throw Object.assign(failure('ERR_SYSTEM_EXCEPTION'), { action });
    const batch = action === 'queryDeviceDataOneDay' ? 210 : 200;
    return { dat: { title: [{ title: 'Time' }], row: Array.from({ length: batch }, (_, i) => ({ field: [i] })) } };
  };
  const { rows } = await api.dayHistory({}, '2026-12-05');
  assert.equal(rows.length, 210);
  assert.deepEqual(rows[209], [209]);
});

test('a server exception for one day does not hide a sample from the other day', async () => {
  const api = new WatchPowerApi();
  api.lastData = async () => { throw failure('ERR_SYSTEM_EXCEPTION'); };
  api.dayHistory = async (_, day) => {
    if (day === '2026-12-13') throw failure('ERR_SYSTEM_EXCEPTION');
    return { titles: ['Timestamp', 'Grid Voltage'], rows: [['2026-12-12 23:58:34', '212']] };
  };
  const r = await api.dashboardReading({}, ['2026-12-13', '2026-12-12']);
  assert.equal(r.points[1].val, '212');
});
