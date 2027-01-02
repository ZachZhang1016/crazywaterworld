// 种子最低备货、中型货轮与资源田补占。受控数据，不连接真实游戏。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GameClient } from '../src/client.mjs';
import { loadProtocol } from '../src/proto.mjs';
import { createUsageLedger, defaultSettings, importAutomationSettings, SETTINGS_FORMAT, validateSettings } from '../src/automation-settings.mjs';
import { worldActionAllowed } from '../src/automation-policy.mjs';
import { planWorld, runWorld } from '../src/world.mjs';
import { planTreasureLoot, readTreasureLoot } from '../src/treasure-loot.mjs';
import { readResourceFields, runResourceFields } from '../src/resource-field-auto.mjs';
import { fleetRecordReason, reserveDispatch } from '../src/fleet-availability.mjs';
import { treasureConfig, treasureFixture, treasureSettings } from './fixtures/treasure-loot.mjs';

const protocol = loadProtocol(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-seed-cargo-field-'));
let passed = 0, serial = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };
const ledgerOf = () => createUsageLedger('test', { file: path.join(dir, ++serial + '.json') });

const recipe = (itemId, produceTime) => ({ itemId, buildType: '种子厂', unlockLevel: 1, costItem: [['种子', 10]], produceTime });
const farmConfig = { materialName: id => id, tables: {
  BuildingCfg: { data: [{ buildingType: '种子厂', name: '选种厂' }] },
  BuildingProduceCfg: { data: [recipe('番茄种子', 50), recipe('小麦种子', 60), recipe('花肥', 10)] },
  FarmlandPlantCfg: { data: [{ id: '番茄', material: ['番茄种子', 1], produceNum: 5, time: 60 }, { id: '小麦', material: ['小麦种子', 1], produceNum: 5, time: 60 }] },
} };
function seedPlan({ stock, reserve, keepStock = 0, slots = 6, queue = [], auto = '', last = [], crops = null, order = null, farm = null, rights = !!auto, config = farmConfig }) {
  const have = new Map(Object.entries({ 种子: 1000, 番茄: 50, 小麦: 50, ...stock })), settings = defaultSettings();
  Object.assign(settings.factory, { keepStock, cooperateNative: false, speedUp: false });
  settings.building.build = settings.building.upgrade = settings.building.speedUp = settings.resident.enabled = false;
  settings.farm.seedReserve = reserve; settings.farm.seedReserveLast = last;
  settings.factory.merchantFirst = !!order; settings.farm.enabled = !!farm;
  if (crops) Object.assign(settings.farm, { autoPlant: false, customPlant: true, crops });
  const plant = { buildingId: '1种子厂', type: '种子厂', level: 1, buildStartTime: 0, buildFinishTime: 0, factory: { autoProductId: auto, factoryQ: queue.map(productId => ({ productId })), finishedProducts: [] } };
  const survey = { now: 100, serverNow: 100, player: { level: 30 }, stock: have, have: id => have.get(id) ?? 0, buildings: farm ? [plant, ...farm] : [plant], factories: [plant], orders: [], notes: [], weekOrder: new Map(order ?? []), cargoOrder: new Map(),
    orderOfTheDay: { orderNum: 0, rewardedNum: 0 }, stockCap: 50, factorySlots: slots, population: 1, futurePopulation: 1, maxPopulation: 10, autoProduceForever: rights, autoProduceEndTime: 0, cropIds: new Set(['番茄', '小麦']), floaters: [], fleets: [] };
  return planWorld(survey, { config, settings, enabled: key => farm ? key === 'farm' : key === 'startProduce' }).actions.filter(a => a.kind === (farm ? 'farm' : 'startProduce'));
}
await test('自动种植保持游戏内开关打开，只为商人缺料补种，没有权限时由工具种', () => {
  const survey = (over = {}) => { const have = new Map(Object.entries({ 番茄种子: 9, 小麦种子: 9, 番茄: 0, 小麦: 0 }));
    return { now: 100, serverNow: 100, player: { level: 30 }, stock: have, have: id => have.get(id) ?? 0, buildings: [1, 2].map(n => ({ buildingId: n + '农田', type: '农田', level: 1, product: [], farm: {} })), factories: [], orders: [], notes: [], weekOrder: new Map(), cargoOrder: new Map(),
      orderOfTheDay: { orderNum: 0, rewardedNum: 0 }, stockCap: 50, factorySlots: 1, population: 1, futurePopulation: 1, maxPopulation: 10, autoFarming: false, autoFarmRight: true, cropIds: new Set(['番茄', '小麦']), floaters: [], fleets: [], ...over }; };
  const s = defaultSettings(); s.farm.enabled = true; s.resident.enabled = false; s.factory.merchantFirst = true; assert.equal(s.farm.autoPlant, true);
  const go = over => planWorld(survey(over), { config: farmConfig, settings: s, enabled: key => key === 'farm' }).actions.filter(a => a.kind === 'farm').map(a => [a.request, a.body.isOn ?? a.body.args[0].productId]);
  assert.deepEqual(go(), [['SetAutoFarmingRequest', true]]);
  assert.deepEqual(go({ autoFarming: true }), [], '已开启时不重复发送');
  const order = new Map([['小麦', 3]]);
  assert.deepEqual(go({ weekOrder: order }), [['FarmPlantRequest', '小麦'], ['SetAutoFarmingRequest', true]], '先补商人作物再开启');
  assert.deepEqual(go({ autoFarming: true, weekOrder: order }), [['FarmPlantRequest', '小麦']]);
  assert.deepEqual(go({ autoFarmRight: false }).map(a => a[0]), ['FarmPlantRequest', 'FarmPlantRequest']);
  Object.assign(s.farm, { autoPlant: false, customPlant: true, crops: [{ id: '番茄', target: 1 }] });
  assert.deepEqual(go({ autoFarming: true }), [['SetAutoFarmingRequest', false]]);
});
await test('不差钱商人缺作物时先造它的种子，原料不够就等着攒，齐了恢复备货，关闭后不发送', async () => {
  const base = { reserve: 8, auto: '花肥', last: [{ id: '小麦', target: 2 }], stock: { 番茄种子: 0, 小麦种子: 0, 小麦: 0 } };
  assert.equal(seedPlan(base)[0].body.productId, '番茄种子');
  const [step] = seedPlan({ ...base, order: [['小麦', 3]] });
  assert.equal(step.body.productId, '小麦种子'); assert.match(step.label, /不差钱商人/);
  const short = { ...base, order: [['小麦', 3]], stock: { ...base.stock, 种子: 5 } }, pause = seedPlan(short);
  assert.deepEqual(pause.map(a => a.request), ['CancelFactoryAutoProduceRequest'], '原料不够时暂停游戏自动生产');
  const cheap = { ...farmConfig, tables: { ...farmConfig.tables, BuildingProduceCfg: { data: [recipe('番茄种子', 50), { ...recipe('小麦种子', 60), costItem: [['种子', 100]] }, recipe('花肥', 10)] } } };
  assert.equal(seedPlan({ ...short, auto: '', stock: { ...base.stock, 种子: 50 }, config: cheap }).length, 0, '攒料时不做便宜种子');
  assert.deepEqual(seedPlan({ ...short, auto: '', stock: { ...base.stock, 种子: 105 }, slots: 1, config: cheap }).map(a => [a.request, a.body.productId]), [['StartFactoryProduceRequest', '小麦种子']]);
  const back = seedPlan({ ...short, auto: '', rights: true, queue: ['小麦种子'] }); assert.deepEqual(back.map(a => [a.request, a.body.productId]), [['SetFactoryAutoProduceRequest', '番茄种子']]);
  assert.equal(typeof protocol.CancelFactoryAutoProduceRequest, 'function');
  let native = '花肥', cancels = 0; const cs = defaultSettings(); Object.assign(cs.factory, { cooperateNative: false, merchantFirst: true });
  const water = { request: async () => ({ autoProduceForever: true, building: [{ buildingId: '1种子厂', factory: { autoProductId: native } }] }), sendWatch: async (n, body) => { cancels++; assert.deepEqual([n, body], ['CancelFactoryAutoProduceRequest', { buildingId: '1种子厂' }]); native = ''; } };
  const go = c => runWorld(c, protocol, { actions: pause }, { allowMutate: true, window: 0, settings: cs, getSettings: () => cs, config: farmConfig });
  cs.factory.merchantFirst = false; await go({ ...water }); assert.equal(cancels, 0); cs.factory.merchantFirst = true;
  assert.equal((await go(water)).results[0].status, 'confirmed'); assert.equal(cancels, 1);
  assert.equal(seedPlan({ ...base, order: [['小麦', 3]], queue: ['小麦种子'] })[0].body.productId, '番茄种子', '已在产即不再占用');
  assert.equal(seedPlan({ ...base, order: [['小麦', 3]], auto: '', slots: 2 })[0].body.productId, '小麦种子');
  const s = defaultSettings(); s.factory.cooperateNative = false; assert.equal(worldActionAllowed(s, step, farmConfig), false); s.factory.merchantFirst = true; assert.equal(worldActionAllowed(s, step, farmConfig), true);
  const plots = [1, 2].map(n => ({ buildingId: n + '农田', type: '农田', level: 1, product: [], farm: {} })), crops = [{ id: '番茄', target: 90 }];
  const planted = seedPlan({ reserve: 0, stock: { 番茄: 0, 小麦: 0, 番茄种子: 5, 小麦种子: 5 }, crops, farm: plots, order: [['小麦', 3]] }).filter(a => a.request === 'FarmPlantRequest').map(a => a.body.args[0].productId);
  assert.deepEqual(planted, ['小麦', '番茄'], '商人缺的作物先种一块，不在自定义列表也能种');
  const old = defaultSettings(); delete old.factory.merchantFirst;
  for (const v of [validateSettings(old, { partial: true }), importAutomationSettings({ format: SETTINGS_FORMAT, version: 1, settings: structuredClone(old) })]) assert.equal(v.factory.merchantFirst, false);
});
await test('作物已满仍为每种种子备足数量，先补最少的，在产计入，够数即停', () => {
  assert.equal(seedPlan({ stock: { 番茄种子: 6, 小麦种子: 5 }, reserve: 0 }).length, 0, '关闭时保持原有水位规则');
  const plan = seedPlan({ stock: { 番茄种子: 6, 小麦种子: 5 }, reserve: 8 });
  assert.deepEqual(plan.map(a => a.body.productId).sort(), ['小麦种子', '小麦种子', '小麦种子', '番茄种子', '番茄种子']);
  assert.equal(plan[0].body.productId, '小麦种子'); assert.match(plan[0].label, /种子备货/);
  assert.equal(seedPlan({ stock: { 番茄种子: 8, 小麦种子: 6 }, reserve: 8, queue: ['小麦种子', '小麦种子'] }).length, 0);
  assert.equal(seedPlan({ stock: { 番茄种子: 0, 小麦种子: 8 }, reserve: 8, keepStock: 50, slots: 1 })[0].body.productId, '番茄种子', '低于备货量的种子排在普通补库存之前');
  assert.equal(seedPlan({ stock: { 种子: 15 }, reserve: 8 }).length, 1, '原料不足时不超排');

});

await test('选种厂开着游戏自动生产时换自动目标，未备够不来回切换，关闭备货后不发送', async () => {
  const [step] = seedPlan({ stock: { 番茄种子: 2, 小麦种子: 9 }, reserve: 8, auto: '小麦种子' });
  assert.deepEqual([step.request, step.body.productId], ['SetFactoryAutoProduceRequest', '番茄种子']);
  assert.equal(seedPlan({ stock: { 番茄种子: 5, 小麦种子: 1 }, reserve: 8, auto: '番茄种子' }).length, 0);
  assert.equal(seedPlan({ stock: { 番茄种子: 8, 小麦种子: 8 }, reserve: 8, auto: '番茄种子' }).length, 0);
  assert.equal(seedPlan({ stock: { 番茄种子: 2, 小麦种子: 9 }, reserve: 0, auto: '小麦种子' }).length, 0);
  const s = defaultSettings(); s.factory.cooperateNative = false; s.farm.seedReserve = 8;
  assert.equal(worldActionAllowed(s, step, farmConfig), true); assert.equal(worldActionAllowed(s, { ...step, seedReserve: undefined }, farmConfig), false);
  let target = '小麦种子', sent = 0;
  const client = { request: async () => ({ autoProduceForever: true, building: [{ buildingId: '1种子厂', factory: { autoProductId: target } }] }), sendWatch: async (name, body) => { sent++; target = body.productId; } };
  const run = c => runWorld(c, { SetFactoryAutoProduceRequest: true }, { actions: [step] }, { allowMutate: true, window: 0, settings: s, getSettings: () => s, config: farmConfig });
  s.farm.seedReserve = 0; await run({ ...client }); assert.equal(sent, 0);
  s.farm.seedReserve = 8; assert.equal((await run(client)).results[0].status, 'confirmed'); assert.equal(target, '番茄种子');
});

await test('作物未满先补它的种子，满了才备货，指定作物最后且不阻塞其他种子', () => {
  const crops = [{ id: '番茄', target: 16 }, { id: '小麦', target: 16 }], pick = o => seedPlan({ reserve: 8, auto: '花肥', crops, ...o })[0]?.body.productId;
  assert.equal(pick({ stock: { 番茄: 6, 番茄种子: 1, 小麦种子: 0 } }), '番茄种子', '番茄还缺两次播种');
  assert.equal(pick({ stock: { 番茄: 6, 番茄种子: 2, 小麦种子: 0 } }), undefined, '作物未满时不开始备货');
  assert.equal(pick({ stock: { 番茄种子: 2, 小麦种子: 0 } }), '小麦种子');
  assert.equal(pick({ stock: { 番茄: 0, 番茄种子: 0, 小麦种子: 5 }, last: [{ id: '番茄', target: 2 }] }), '小麦种子');
  assert.equal(pick({ stock: { 番茄: 0, 番茄种子: 0, 小麦种子: 8 }, last: [{ id: '番茄', target: 2 }] }), '番茄种子');
  assert.equal(pick({ stock: { 番茄: 0, 番茄种子: 2, 小麦种子: 8 }, last: [{ id: '番茄', target: 2 }] }), undefined, '备够各自数量即停');
  const both = [{ id: '小麦', target: 8 }, { id: '番茄', target: 2 }];
  assert.equal(pick({ stock: { 番茄: 0, 番茄种子: 0, 小麦种子: 7 }, last: both }), '小麦种子', '按列表顺序');
  assert.equal(pick({ stock: { 番茄: 0, 番茄种子: 0, 小麦种子: 8 }, last: both }), '番茄种子');
  assert.equal(pick({ stock: { 种子: 0, 番茄种子: 8, 小麦种子: 0 }, auto: '番茄种子' }), '小麦种子', '原料不足也先换目标攒料');
});

await test('中型货轮默认不参与；勾选后先万吨再中型，名单跟随同样适用', async () => {
  const setup = async change => {
    const f = treasureFixture(), s = treasureSettings();
    f.protocol = { ...f.protocol, Color: { ORANGE: 5, PURPLE: 4 } };
    f.config = structuredClone(treasureConfig); f.config.tables.TreasureLootCfg.data.push({ quality: 'PURPLE', name: '中型货轮' });
    f.state.targets[0].color = 4; change?.(f, s);
    const snapshot = await readTreasureLoot(f.client, f.protocol, f.config, f.player, { preferences: s.treasure });
    return { snapshot, plan: planTreasureLoot(snapshot, f.config, s) };
  };
  const old = await setup();
  assert.deepEqual(old.snapshot.targets.map(t => String(t.uid)), ['72']);
  const both = await setup((f, s) => { s.treasure.qualities = ['PURPLE', 'ORANGE']; f.state.targets[0].progress = 0; });
  const sends = both.plan.actions.filter(a => a.kind === 'treasureDispatch');
  assert(sends.length > 0 && sends.every(a => /万吨货轮/.test(a.label)), '有万吨可打时不分兵');
  const only = await setup((f, s) => { s.treasure.qualities = ['ORANGE', 'PURPLE']; s.treasure.allowHostile = true; f.state.targets.pop(); });
  assert(only.plan.actions.length > 0 && only.plan.actions.every(a => /中型货轮/.test(a.label)), only.plan.notes.join());
  const follow = await setup((f, s) => Object.assign(s.treasure, { qualities: ['PURPLE'], follow: true, followNames: ['同行者甲'] }));
  assert.equal(follow.plan.actions.length > 0 && follow.plan.actions.every(a => /中型货轮/.test(a.label)), true);
});

const now = () => Math.floor(Date.now() / 1000);
const player = { playerId: '9001', guildId: '1001007', worldId: 1001001, scenarioId: 1, level: 37 };
const fieldConfig = { tables: {
  ModuleOpenCfg: { data: [{ moduleId: '世界', playerLevel: 16 }] }, WorldParamCfg: { data: [{ paramName: '资源地消耗汽油', paramValue: 300 }] },
  '1_CityCfg': { data: [{ id: 1, name: '甲城', guildIndex: 0, level: 3 }, { id: 2, name: '乙城', guildIndex: 0, level: 5 }, { id: 3, name: '敌城', guildIndex: 0, level: 9 }] },
  ResFiledBaseCfg: { data: [{ id: 11, name: '科技田' }, { id: 12, name: '种子田' }] },
  '1_ResFieldTypeCfg': { data: [3, 5, 9].flatMap(level => [{ season: 1, type: 1, level, resId: 11, product: ['公会科技点', level * 10], suggestPower: level * 100 }, { season: 1, type: 2, level, resId: 12, product: ['种子', level * 10], suggestPower: level * 100 }]) },
} };
// 格子：10 甲城种子，11 乙城科技点，12 乙城种子，13 敌城种子，14 甲城科技点（已占）
const cells = { 10: [2, 1], 11: [1, 2], 12: [2, 2], 13: [2, 3], 14: [1, 1] };
const map = { width: 5, height: 4, fieldAt: g => cells[g] ? { gridIdx: g, resType: cells[g][0], cityId: cells[g][1] } : null };
function fieldFixture({ max = 3, mode = 'ok', powers = [600, 900] } = {}) {
  const client = new EventEmitter(), settings = defaultSettings(), output = [], ledger = ledgerOf();
  settings.resourceField.enabled = true;
  const state = { fuel: 5000, max, owned: [14], executeTs: 0, fleets: powers.map((power, i) => ({ buildingId: i + 1 + '远征船', state: 1, curGridIdx: 0, durability: 100, maxDura: 100, power })) };
  const answer = {
    MyResFieldsRequest: () => ({ info: { maxNum: state.max, fields: state.owned.map(g => ({ gridIdx: g, cityId: cells[g][1], type: cells[g][0] })) } }),
    WorldInfoRequest: () => ({ cities: [{ id: 1, guildIdx: 7 }, { id: 2, guildIdx: 7 }, { id: 3, guildIdx: 8 }] }),
    MyFleetsRequest: () => ({ fleets: state.fleets }), AllGuildAbstractionRequest: () => ({ guilds: [] }),
    OnWaterRequest: () => ({ building: state.fleets.map(f => ({ buildingId: f.buildingId, level: 1, fleet: { formation: { heroPositions: [{ heroId: '瑞文', pos: { x: 1, y: 1 } }] } } })) }),
    AllItemRequest: () => ({ items: [{ itemId: '汽油', num: state.fuel }] }),
    UniteWorldsPlanRequest: () => ({ worldIds: state.executeTs ? [1] : [], matchMaking: false, executeTs: state.executeTs }),
  };
  client.connected = true; client.writes = [];
  client.request = async (name, body = {}, reply) => { assert(protocol[name], name); return protocol[reply].decode(protocol[reply].encode(answer[name]()).finish()); };
  client.sendWatch = async (name, body) => {
    assert.equal(name, 'ChallengeResFieldRequest');
    const sent = protocol[name].decode(protocol[name].encode(body).finish()); client.writes.push(sent);
    if (mode === 'rejected') throw Object.assign(Error('不可占领'), { prompt: true, request: name });
    if (mode === 'unknown') throw Error('timeout');
    Object.assign(state.fleets.find(f => f.buildingId === sent.fleetBuildingIds[0]), { state: 2, targetGridIdx: sent.resFieldGridIdx });
  };
  const options = { getSettings: () => settings, ledger, report: e => output.push(e), mapLoader: async () => map };
  return { client, settings, output, ledger, state, options, run: extra => runResourceFields(client, fieldConfig, player, { ...options, ...extra }), read: () => readResourceFields(client, fieldConfig, player, settings, ledger, { mapLoader: options.mapLoader }) };
}
await test('只占本盟城内产量最高的田，用够强的最弱舰队，占满即停且不放弃旧田', async () => {
  const f = fieldFixture();
  await f.run(); assert.deepEqual([f.client.writes[0].resFieldGridIdx, ...f.client.writes[0].fleetBuildingIds], [12, '1远征船']);
  assert.equal(f.output[0].status, 'confirmed');
  await f.run(); assert.deepEqual([f.client.writes[1].resFieldGridIdx, ...f.client.writes[1].fleetBuildingIds], [11, '2远征船'], '不重复派往同一块田');
  assert.match((await f.run()).reason, /已有舰队前往/); assert.equal(f.client.writes.length, 2);
  f.state.owned.push(11, 12);
  assert.match((await f.run()).reason, /已占满 3\/3/); assert.equal(f.client.writes.length, 2);
  assert(!f.client.writes.some(w => w.resFieldGridIdx === 13));
});
await test('关闭、战力不足、汽油保留、合服、预留和出征前关闭均不派遣', async () => {
  const cases = [
    [f => { f.settings.resourceField.enabled = false; }], [f => f.state.fleets.forEach(x => { x.power = 50; }), /战力低于/],
    [f => { f.settings.resourceField.petrolReserve = 4800; }, /汽油不足/], [f => { f.state.executeTs = now() + 60; }, /合服/],
    [f => { f.settings.treasure.enabled = true; reserveDispatch(f.client, 'treasure', ['1远征船', '2远征船']); }, /没有空闲/],
    [f => { f.settings.resourceField.types = ['汽油']; }, /暂无符合/],
  ];
  for (const [change, reason] of cases) { const f = fieldFixture(); change(f); const state = await f.run(); if (reason) assert.match(state.reason, reason); assert.equal(f.client.writes.length, 0); assert.deepEqual(f.ledger.keyRecords(), {}); }
  const f = fieldFixture(); let reads = 0;
  await f.run({ enabled: () => ++reads < 2 }); assert.equal(f.client.writes.length, 0);
});
await test('结果未知保留舰队与汽油，归队后才释放；失败的田冷却后再试；明确拒绝退回预算', async () => {
  const f = fieldFixture({ mode: 'unknown', max: 2 });
  await f.run(); assert.equal(f.ledger.pendingCounters().resourceFieldPetrol, 300);
  assert.match(fleetRecordReason(f.ledger.keyRecords(), '1远征船', '1001001'), /待确认/);
  await f.run(); assert.equal(f.client.writes.length, 1, '刚发送时不重复派遣');
  const key = 'res-field:1001001:12', at = f.ledger.keyRecords()[key].details;
  f.ledger.updateKeyDetails(key, { ...at, sentAt: now() - 200 });
  const next = await f.read(); assert.equal(f.ledger.keyRecords()[key].details.returned, true);
  assert.equal(next.next.target.grid, 11, '刚失败的田冷却，先换一块');
  f.ledger.updateKeyDetails(key, { ...at, returned: true, sentAt: now() - 3600 });
  assert.equal((await f.read()).next.target.grid, 12);
  const r = fieldFixture({ mode: 'rejected' }); assert.equal((await r.run()).rejected, true);
  assert.deepEqual(r.ledger.keyRecords(), {}); assert.equal(r.ledger.snapshot().counters.resourceFieldPetrol ?? 0, 0);
});
await test('旧设置和旧导出补默认值，不改变原有开关', () => {
  const old = defaultSettings(); delete old.resourceField; delete old.farm.seedReserve; delete old.treasure.qualities; old.farm.enabled = true;
  for (const s of [importAutomationSettings({ format: SETTINGS_FORMAT, version: 1, settings: structuredClone(old) }), validateSettings(old, { partial: true })]) {
    assert.equal(s.farm.seedReserve, 0); assert.equal(s.farm.enabled, true); assert.deepEqual(s.treasure.qualities, ['ORANGE']); assert.equal(s.resourceField.enabled, false);
  }
  const bad = defaultSettings(); bad.treasure.qualities = ['BLUE']; assert.throws(() => validateSettings(bad));
});
await test('大包传输时心跳延迟不断线，持续无数据才断线', () => {
  const failed = (ping, data) => {
    const at = Date.now(); let reason = '';
    const fake = { stopping: false, connected: true, lastPingTimestamp: at - ping, lastResponseAt: at - data, emit() {}, snapshot() {}, sendPing() {}, failConnection: text => { reason = text; } };
    GameClient.prototype.tick.call(fake); return reason;
  };
  assert.equal(failed(1500, 1500), ''); assert.equal(failed(20000, 200), '', '仍在收数据');
  assert.equal(failed(9000, 9500), '', '短暂停顿不算断线');
  assert.match(failed(16000, 16500), /心跳超时/);
});
fs.rmSync(dir, { recursive: true, force: true });
console.log(`种子备货、中型货轮与资源田专项：${passed}/${passed} 通过`);
