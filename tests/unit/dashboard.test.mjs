import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WatchPowerApi } from '../../src/api.js';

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
    await assert.rejects(api.dashboardReading({}, ['2026-12-05']), (e) => e === err);
  }
});
