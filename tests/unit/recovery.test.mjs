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
  api.lastData = failure;
  api.groupedData = failure;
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
    assert.equal(this.profile, 'dessWeb');
    assert.equal(this.token, '');
    this.token = 'secondary';
  });
  t.mock.method(WatchPowerApi.prototype, 'listDevices', async () => [{ ...dev, pn: 'other' }]);
  t.mock.method(WatchPowerApi.prototype, 'dashboardReading', async () => sample());
  t.mock.method(WatchPowerApi.prototype, 'dayHistory', async function (d) { return [this.token, d.pn]; });
  for (let i = 0; i < 2; i++) assert.equal((await readDashboard(api, dev, [])).readSource, 'DessMonitor Web');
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
  assert.equal(auth.mock.callCount(), 8);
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

test('language recovery reuses existing session without discovery', async () => {
  const api = primary();
  api.listDevices = assert.fail;
  api.lastData = async (d, lang) => {
    assert.equal(lang, 'en');
    assert.equal(d.sn, dev.sn);
    return sample().points;
  };
  assert.equal((await readDashboard(api, dev, [])).readSource, 'DessMonitor (en)');
  api.dashboardReading = assert.fail;
  assert.equal((await readDashboard(api, dev, [])).points[2].val, '18');
});

test('DessMonitor Web recovers dated history with isolated auth and no control permission', async (t) => {
  const api = primary();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { host, searchParams: q } = new URL(url);
    calls.push([host, q.get('action'), q.get('token'), q.get('source')]);
    const data = {
      authSource: { token: 'web', secret: 'web-secret', expire: 3600 },
      webQueryDeviceEs: { device: [dev] },
      queryDeviceDataOneDay: { title: sample().points.map(({title}) => ({title})), row: [{field: sample().points.map(p => p.val)}] },
    }[q.get('action')];
    return { ok: true, json: async () => data ? { err: 0, dat: data } : {err: 1, desc: 'ERR_SYSTEM_EXCEPTION'} };
  });
  const r = await readDashboard(api, dev, ['2026-12-12']);
  assert.equal(r.historical, true);
  assert.equal(r.readSource, 'DessMonitor Web');
  assert.equal(r.points[2].val, '18');
  const web = new WatchPowerApi({profile:'dessWeb'});
  await assert.rejects(web.request('setDeviceCtrlValue'), /للقراءة فقط/);
  assert.deepEqual(calls, [
    ['web.dessmonitor.com', 'authSource', null, '1'],
    ['web.dessmonitor.com', 'webQueryDeviceEs', 'web', null],
    ['web.dessmonitor.com', 'queryDeviceLastData', 'web', null],
    ['web.dessmonitor.com', 'queryDeviceDataOneDay', 'web', null],
  ]);
});

test('unknown Shine account is not retried after cooldown and failure messages contain no raw secrets', async (t) => {
  const api = primary();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  t.mock.method(WatchPowerApi.prototype, 'authenticate', async function () {
    calls.push(this.profile);
    throw Object.assign(new Error('secret'), {desc: this.profile === 'shine' ? 'ERR_NOT_FOUND_USR' : 'ERR_SYSTEM_EXCEPTION(secret)'});
  });
  for (let i=0; i<2; i++) {
    await assert.rejects(readDashboard(api, dev, []), e => /DessMonitor Web/.test(e.message) && !e.message.includes('secret'));
    now += 610000;
  }
  assert.deepEqual(calls, ['dessWeb', 'shine', 'dessWeb']);
});

test('grouped response uses absolute sample time, ignores mismatched units and rejects stale or missing timestamps', async () => {
  const {groupedPoints} = await import('../../src/reading-format.js');
  const {normalize} = await import('../../src/model.js');
  const pars = {bt_: [
    {id:'bt_grid_voltage',val:'184.6'}, {par:'bt_battery_capacity', val:'44'},
    {id:'bt_load_active_power_sole',val:'266'}, {id:'bt_input_power',val:'2',unit:'kW'},
  ]};
  const epoch = Date.now()-180000;
  const m = normalize(groupedPoints({pars,gts:String(epoch)}),15,10800000);
  assert.equal(m.ts,epoch);
  assert.equal(m.gridV,184.6);
  assert.equal(m.soc,44);
  assert.equal(m.outW,266);
  assert.equal(m.pvW,null);
  assert.equal(normalize(groupedPoints({pars,gts:epoch-3600000})).stale,true);
  assert.deepEqual(groupedPoints({pars}),[]);
  assert.deepEqual(groupedPoints({pars,gts:'2026-02-31 01:01:01'}),[]);
  assert.equal(normalize(groupedPoints({pars,gts:fmt.iso(epoch)})).stale,false);
});

test('short pages still fetch the full 296 samples and local rows do not count as server readings',async () => {
  const {checkReads} = await import('../../src/read-check.js');
  const api = new WatchPowerApi();
  api.lastData = failure;
  api.groupedData = failure;
  const pages = [];
  api.request = async (_, {page}) => {
    pages.push(page);
    return {dat:{total:296,title:[{title:'Timestamp'},{title:'Grid Voltage'}],
      row:Array.from({length:page === 2 ? 96 : 100}, (_,i)=>({
        field:[fmt.iso(Date.now() - (page*100+i)*290000), '184.6']
      }))}};
  };
  const out=[];
  await checkReads(api,dev,['2026-12-11'],{offset:0,staleMin:15},(_,s)=>out.push(s),()=>true);
  assert.deepEqual(pages,[0,1,2]);
  assert.match(out[2], /وصلت 296 · صالحة 296/);
});

test('grouped readings recover before alternate login cooldown ends', async () => {
  const api = primary();
  api.pwdHash = null;
  api.groupedData = async () => sample(dev.sn, 305).points;
  await assert.rejects(readDashboard(api, dev, []));
  api.groupedData = async () => sample(dev.sn, 5).points;
  assert.equal((await readDashboard(api, dev, [])).grouped, true);
});

test('only a matched official timestamp corrects grouped data, without refreshing a frozen sample', async t => {
  const { matchClock, groupedPoints, adjustGrouped } = await import('../../src/reading-format.js');
  const { normalize } = await import('../../src/model.js');
  let now = new Date(2026,11,12,23,21,15).getTime();
  t.mock.method(Date, 'now', () => now);
  const epoch = now - 305*60000 + 432;
  const points = groupedPoints({gts:epoch,pars:{}});
  const m = {...normalize(points), epoch};
  assert.equal(matchClock(m,'2026-12-12 23:16:09',0,15), null);
  assert.equal(matchClock(m,'2026-12-12 23:16:18',0,15).delta, 18000000);
  assert.equal(matchClock(m,'2026-12-12 18:16:15',0,15), null);
  const clock = matchClock(m,'2026-12-12 23:16:15',0,15);
  assert.equal(clock.delta, 5*3600000);
  assert.equal(normalize(adjustGrouped(points,clock,0,15)).ts,epoch+clock.delta);
  assert.equal(adjustGrouped(points,clock,3600000,15),points);
  now += 11*60000;
  assert.equal(adjustGrouped(points,clock,0,15),points);
  assert.equal(normalize(points).stale,true);
});

test('confirmed grouped route survives a new client, a failed poll and midnight without advancing a frozen reading', async t => {
  const { groupedPoints, matchClock } = await import('../../src/reading-format.js');
  const { normalize } = await import('../../src/model.js');
  let now = new Date(2026,11,12,23,59,55).getTime();
  t.mock.method(Date, 'now', () => now);
  let epoch = now - 18060000;
  const points = () => groupedPoints({gts:epoch,sn:dev.sn,pars:{bt_:[{id:'bt_grid_voltage',val:'213.2'}]}});
  const clock = matchClock({...normalize(points()),epoch},fmt.iso(epoch+18000000),0,15);
  const options = {clock,offset:0,staleMin:15};
  const api = primary();
  api.pwdHash = null;
  let n = 0;
  api.groupedData = async () => ++n === 2 ? failure() : points();
  const read = async () => normalize((await readDashboard(api,dev,[],options)).points).ts;
  assert.equal(await read(),epoch+18000000);
  assert.equal(await read(),epoch+18000000);
  assert.equal(n,3);
  now += 300000;
  epoch += 300000;
  assert.equal(await read(),epoch+18000000);
  now += 900000;
  await assert.rejects(read());
});

test('diagnostic and dashboard use the same confirmed time and expiry', async t => {
  const { checkReads } = await import('../../src/read-check.js');
  const { groupedPoints, matchClock } = await import('../../src/reading-format.js');
  const { normalize } = await import('../../src/model.js');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const epoch = now - 18240000;
  const points = groupedPoints({ gts:epoch, pars:{bt_:[{id:'bt_grid_voltage',val:'213'}]} });
  const api = primary();
  api.groupedData = async () => points;
  const official = fmt.iso(epoch+18000000);
  const clock = matchClock({...normalize(points),epoch},official,0,15);
  const lines = [];
  const run = () => checkReads(api,dev,[],{offset:0,staleMin:15,clock},(_,v)=>lines.push(v),()=>true);
  await run();
  assert.ok(lines.at(-1).includes(official));
  assert.doesNotMatch(lines.at(-1),/خارج المدة/);
  now += 11*60000;
  await run();
  assert.match(lines.at(-1),/خارج المدة/);
});

test('matching the two actual sources requires all five fields and the exact same second', async () => {
  const { pairedClock } = await import('../../src/reading-format.js');
  const ref = { ts:Date.now()-90000, soc:99,gridV:212,batV:53.1,pvW:0,outW:1509,stale:false };
  const epoch = ref.ts-18000000;
  const sample = {...ref,epoch,ts:epoch,stale:true};
  assert.equal(pairedClock(ref,sample,0,15).delta,18000000);
  for (const change of [{outW:1278},{batV:null},{ts:epoch-1000},{epoch:null}])
    assert.equal(pairedClock(ref,{...sample,...change},0,15),null);
});
