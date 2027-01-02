import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageLedger, DEFAULT_SETTINGS } from '../src/automation-settings.mjs';
import { runTreasureSpeed } from '../src/treasure-speed.mjs';
import { loadProtocol } from '../src/proto.mjs';

const protocol = loadProtocol(), folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-speed-'));
for (const name of ['SpeedUpFleetRequest', 'MyFleetsRequest', 'TreasureLootListRequest', 'AllResourceRequest', 'AllResourceResponse']) assert(protocol[name], name);
const config = { tables: { WorldParamCfg: { data: [{ paramName: '行军加速消耗', paramValue: 30 }] } } };
const now = Math.floor(Date.now() / 1000), player = { worldId: 2010000001, guildId: 2010000008 };
let n = 0;
function setup(change = {}) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  Object.assign(settings.treasure, { enabled: true, fleetIds: ['1远征船'], speedUpOwned: true }, change.treasure);
  Object.assign(settings.resources, { allowDiamonds: true }, change.resources);
  const s = { settings, sent: 0, ruby: 1000, apply: true, fleet: { buildingId: '1远征船', state: 2, treasureLootUid: 7, moveEndTs: now + 400 },
    target: { uid: 7, color: protocol.Color.ORANGE, ownerGuildIdx: 8 }, ledger: createUsageLedger('fixture', { file: path.join(folder, n++ + '.json') }) };
  s.client = { connected: true, serverClockOffsetMs: 0,
    async request(name) {
      if (name === 'MyFleetsRequest') return { fleets: [{ ...s.fleet }] };
      if (name === 'TreasureLootListRequest') return { treasure: [s.target] };
      if (name === 'AllResourceRequest') { s.onRuby?.(); return { list: [{ res: protocol.Resource.RUBY, amount: s.ruby }] }; }
      throw Error(name);
    },
    async sendWatch(name, body) {
      assert.equal(name, 'SpeedUpFleetRequest'); assert.deepEqual(body, { buildingId: '1远征船' }); s.sent++;
      if (s.error) throw s.error;
      if (s.apply) s.fleet.moveEndTs -= Math.floor((s.fleet.moveEndTs - now) / 2);
    } };
  s.run = () => runTreasureSpeed(s.client, protocol, config, player, { getSettings: () => s.settings, ledger: s.ledger });
  return s;
}

// 本盟占领的万吨：加速一次，默认每趟只一次，钻石登记。
let s = setup(); assert.equal((await s.run()).results[0].status, 'confirmed'); await s.run();
assert.equal(s.sent, 1); assert.equal(s.ledger.snapshot().counters.diamonds, 30);
// 每趟次数可调，下一趟重新计算。
s = setup({ treasure: { speedUpPerTrip: 2 } }); for (let i = 0; i < 4; i++) await s.run(); assert.equal(s.sent, 2);
s.fleet.state = 1; s.fleet.treasureLootUid = 0; await s.run();
Object.assign(s.fleet, { state: 2, treasureLootUid: 7, moveEndTs: now + 500 }); await s.run(); assert.equal(s.sent, 3);

// 无主、敌盟、中型货轮、快到了、非货轮行军、开关关闭：都不加速。
for (const change of [
  x => { x.target.ownerGuildIdx = 0; }, x => { x.target.ownerGuildIdx = 5; }, x => { x.target.color = protocol.Color.PURPLE; },
  x => { x.fleet.moveEndTs = now + 10; }, x => { x.fleet.treasureLootUid = 0; }, x => { x.fleet.state = 1; },
  x => { x.settings.treasure.speedUpOwned = false; }, x => { x.settings.resources.allowDiamonds = false; }, x => { x.ruby = 29; },
  x => { x.settings.resources.diamondThreshold = 980; }, x => { x.settings.treasure.speedUpDailyDiamonds = 29; }, x => { x.settings.resources.diamondDailyLimit = 0; },
  x => { x.onRuby = () => { x.settings = { ...x.settings, treasure: { ...x.settings.treasure, speedUpOwned: false } }; }; },
]) { s = setup(); change(s); await s.run(); assert.equal(s.sent, 0, String(change)); assert.equal(s.ledger.snapshot().counters.diamonds ?? 0, 0); }

// 结果未知：不重复花钻石；到达后按已花费登记。
s = setup({ treasure: { speedUpPerTrip: 3 } }); s.apply = false; await s.run(); await s.run(); assert.equal(s.sent, 1);
assert.equal(s.ledger.pendingCounters().diamonds, 30);
s.fleet.state = 1; await s.run(); assert.equal(s.ledger.pendingCounters().diamonds ?? 0, 0); assert.equal(s.ledger.snapshot().counters.diamonds, 30);
// 服务器明确拒绝：退回预算。
s = setup(); s.error = Object.assign(Error('拒绝'), { prompt: {} }); assert.equal((await s.run()).results[0].status, 'rejected');
assert.equal(s.ledger.snapshot().counters.diamonds ?? 0, 0);
fs.rmSync(folder, { recursive: true, force: true });
console.log('treasure speed ok: 仅本盟万吨加速、钻石预算、每趟次数与未知结果防重');
