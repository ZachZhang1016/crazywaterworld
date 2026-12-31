// 自动采集硅矿：空位优先、联盟名单、战力比较、逐支派遣与未知结果防重。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';
import { createUsageLedger, defaultSettings, importAutomationSettings, SETTINGS_FORMAT, validateSettings } from '../src/automation-settings.mjs';
import { readChipMineGuilds, readChipMines, runChipMines } from '../src/chip-mine-auto.mjs';
import { fleetRecordReason, reserveDispatch } from '../src/fleet-availability.mjs';

const protocol = loadProtocol(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-chip-mine-'));
let passed = 0, serial = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };
const now = () => Math.floor(Date.now() / 1000);
const player = { playerId: '9001', guildId: '1001007', worldId: 1001001, scenarioId: 1, level: 60 };
const config = { tables: { WorldParamCfg: { data: [{ paramName: '采集硅矿消耗汽油', paramValue: 500 }] }, TreasureLootParamCfg: { data: [{ paramName: '每日宝藏奖励次数', paramValue: 3 }] }, '1_WorldInitialForceCfg': { data: [{ id: 8, forceColor: 'FFD400' }] }, '1_CityCfg': { data: [{ id: 1, name: '乙港', guildIndex: 9 }] } } };
const holder = (index, guildIdx, power, nickname = '玩家' + index) => ({ index, player: { nickname, avatar: { head: '1', headFrame: '1' }, power, rewardTimes: 10, guildIdx, title: 0, skinId: 0 } });
const full = () => [holder(0, 8, 700), holder(1, 8, 400), holder(2, 9, 100), holder(3, 7, 50)];

function fixture({ positions = full(), powers = [500, 900], mode = 'ok', set = {} } = {}) {
  const client = new EventEmitter(), settings = defaultSettings(), output = [], ledger = createUsageLedger('test', { file: path.join(dir, ++serial + '.json') });
  Object.assign(settings.chipMine, { enabled: true, guildIds: ['1001008'], maxFleets: 3 }, set);
  const state = { fuel: 9000, positions, reward: [5, 100], resetAt: now() + 2 * 86400, small: [], war: null, cargo: 0, fights: [0, 30], executeTs: 0, asked: [], fleets: powers.map((power, i) => ({ buildingId: i + 1 + '远征船', state: 1, curGridIdx: 0, durability: 100, maxDura: 100, power })) };
  const answer = {
    ChipMineListRequest: () => ({ chipMines: [{ gridId: 30, color: 3, occupiedNum: 9, positionNum: 0 }, { gridId: 40, color: 4, occupiedNum: 4, positionNum: 4 }, { gridId: 50, color: 5, occupiedNum: 0, positionNum: 4 }] }),
    WarDeclarationRequest: () => ({ declarations: [{ attackGuildIdx: 8, defenceGuildIdx: 7, cityId: 1 }], ...state.war, assembleCityId: 0 }),
    TreasureLootStatsRequest: () => ({ todayRewardTimes: state.cargo, nextRefreshTime: 0 }),
    ChipMineRewardRequest: () => ({ rewardInfo: { myRewardTimes: state.reward[0], maxRewardTimes: state.reward[1], rewardResetTime: state.resetAt } }),
    ChipMineRequest: body => { state.asked.push(body.gridId); if (body.gridId === 30) return { occupiedNum: 45, positionNum: 0, occupiedPositions: state.small, rewardInfo: { myRewardTimes: 0, maxRewardTimes: 1, rewardResetTime: 0 }, fightTimes: 0, maxFightTimes: 30 }; return { occupiedNum: state.positions.length, positionNum: 4, occupiedPositions: state.positions, rewardInfo: { myRewardTimes: state.reward[0], maxRewardTimes: state.reward[1], rewardResetTime: 0 }, fightTimes: state.fights[0], maxFightTimes: state.fights[1] }; },
    MyFleetsRequest: () => ({ fleets: state.fleets }),
    AllGuildAbstractionRequest: () => ({ guilds: [[1001007, '本盟'], [1001008, '甲盟'], [1001009, '']].map(([id, name]) => ({ id, name, flagBackground: '1', flagPattern: '1', level: 1, nameplate: 0 })) }),
    OnWaterRequest: () => ({ building: state.fleets.map(f => ({ buildingId: f.buildingId, level: 1, fleet: { formation: { heroPositions: [{ heroId: '瑞文', pos: { x: 1, y: 1 } }] } } })) }),
    AllItemRequest: () => ({ items: [{ itemId: '汽油', num: state.fuel }] }),
    UniteWorldsPlanRequest: () => ({ worldIds: state.executeTs ? [1] : [], matchMaking: false, executeTs: state.executeTs }),
  };
  client.connected = true; client.writes = []; client.retreats = [];
  client.request = async (name, body = {}, reply) => { assert(protocol[name], name); return protocol[reply].decode(protocol[reply].encode(answer[name](body)).finish()); };
  client.sendWatch = async (name, body) => {
    if (name === 'ChipMineRetreatRequest') { client.retreats.push(protocol[name].decode(protocol[name].encode(body).finish()).fleetId); if (mode !== 'stuck') Object.assign(state.fleets.find(f => f.buildingId === body.fleetId), { state: 2, curGridIdx: 0, targetGridIdx: 1, chipWar: null }); return; }
    assert.equal(name, 'ChipMineSendFleetRequest');
    const sent = protocol[name].decode(protocol[name].encode(body).finish()); client.writes.push(sent);
    if (mode === 'rejected') throw Object.assign(Error('次数不足'), { prompt: true, request: name });
    if (mode === 'unknown') throw Error('timeout');
    Object.assign(state.fleets.find(f => f.buildingId === sent.fleetId), { state: 2, targetGridIdx: sent.gridId, moveStartTs: now(), moveEndTs: now() + 200 });
  };
  const fleet = n => state.fleets[n - 1];
  return { client, settings, output, ledger, state, fleet,
    mine: n => Object.assign(fleet(n), { state: 5, curGridIdx: 40, targetGridIdx: 0, chipWar: { rewardTs: now() + 900 } }),
    home: n => { delete fleet(n).chipWar; Object.assign(fleet(n), { state: 1, curGridIdx: 0, targetGridIdx: 0 }); },
    age: seconds => { for (const [k, r] of Object.entries(ledger.keyRecords())) ledger.updateKeyDetails(k, { ...r.details, sentAt: r.details.sentAt - seconds }); },
    run: extra => runChipMines(client, config, player, { getSettings: () => settings, ledger, report: e => output.push(e), ...extra }),
    read: () => readChipMines(client, config, player, settings, ledger) };
}
const sent = f => f.client.writes.map(w => [w.gridId, w.index, w.fleetId]);

await test('只看中矿，有空位先占空位，派最强的空闲舰队去守', async () => {
  const f = fixture({ positions: full().filter(x => x.index !== 2) });
  await f.run(); assert.deepEqual(sent(f), [[40, 2, '2远征船']]); assert.equal(f.output[0].status, 'confirmed');
  assert(f.state.asked.every(g => g === 40)); assert.equal(f.ledger.snapshot().counters.chipMineAttacks ?? 0, 0);
});
await test('无空位时只打名单内联盟里战力更低的人，从弱到强，不打本盟与未选联盟', async () => {
  const f = fixture();
  await f.run(); assert.deepEqual(sent(f), [[40, 1, '1远征船']], '未选联盟 100、本盟 50 更弱也不打');
  assert.match((await f.run()).reason, /上一支/); assert.equal(f.client.writes.length, 1);
  f.mine(1); f.state.positions = [holder(0, 8, 700), holder(2, 9, 100), holder(3, 7, 50), { index: 1, player: { ...holder(1, 7, 500).player, fleetId: '1远征船' } }];
  assert.match((await f.run()).reason, /间隔未到/); f.age(301);
  await f.run(); assert.deepEqual(sent(f)[1], [40, 0, '2远征船']);
});
await test('先打优先联盟，打不过才打其他联盟中更弱的人，仍不打本盟', async () => {
  const f = fixture({ set: { attackOthers: true } }); await f.run(); assert.deepEqual(sent(f), [[40, 1, '1远征船']]);
  const g = fixture({ powers: [300], set: { attackOthers: true } }); await g.run(); assert.deepEqual(sent(g), [[40, 2, '1远征船']]);
  const h = fixture({ positions: [holder(0, 7, 50), holder(1, 7, 50), holder(2, 7, 50), holder(3, 7, 50)], set: { attackOthers: true } }); assert.match((await h.run()).reason, /没有人占位/); assert.equal(h.client.writes.length, 0);
});
await test('上限 110%：先打更弱的，没有才用最强空闲舰队打略强的，超过一成不打', async () => {
  const only = (...rows) => rows.map(([guild, power], i) => holder(i, guild, power)), run = async (powers, positions, set = {}) => { const f = fixture({ powers, positions, set: { maxPowerPercent: 110, ...set } }); return { f, state: await f.run() }; };
  let r = await run([900, 1000], only([8, 1100], [8, 1101], [7, 50], [7, 50])); assert.deepEqual(sent(r.f), [[40, 0, '2远征船']]);
  assert.equal(r.f.ledger.snapshot().counters.chipMineAttacks, 1);
  r = await run([1000], only([8, 1101], [7, 50], [7, 50], [7, 50])); assert.match(r.state.reason, /不低于设定比例（110%）/); assert.equal(r.f.client.writes.length, 0);
  r = await run([1000], only([8, 1050], [9, 300], [7, 50], [7, 50]), { attackOthers: true }); assert.deepEqual(sent(r.f), [[40, 1, '1远征船']], '先打有把握的');
  r = await run([1000], only([8, 1050], [7, 50], [7, 50], [7, 50]), { maxPowerPercent: 100 }); assert.equal(r.f.client.writes.length, 0);
});
await test('战力相等、超过比例、未选联盟、未占空位均不出征', async () => {
  const cases = [
    [{ powers: [400] }, /战力都不低于/], [{ powers: [50], set: { attackOthers: true } }, /战力都不低于/], [{ powers: [420], set: { maxPowerPercent: 90 } }, /战力都不低于/],
    [{ set: { guildIds: [] } }, /未选择可抢占/], [{ set: { guildIds: ['1001007'] } }, /没有可抢占/], [{ set: { guildIds: ['2001008'] } }, /没有可抢占/],
    [{ set: { petrolReserve: 8600 } }, /汽油不足/], [{ set: { maxFleets: 1 } }, /达到设置/, f => f.mine(2)],
    [{}, /已领满/, f => { f.state.reward = [100, 100]; }], [{}, /次数已用完/, f => { f.state.fights = [30, 30]; }],
    [{}, /合服/, f => { f.state.executeTs = now() + 60; }], [{ positions: full().slice(1), set: { occupyEmpty: false, guildIds: ['1001009'] , fleetIds: ['3远征船'] } }, /没有空闲/],
    [{}, /没有空闲/, f => { f.settings.treasure.enabled = true; reserveDispatch(f.client, 'treasure', ['1远征船', '2远征船']); }],
  ];
  for (const [options, reason, change] of cases) { const f = fixture(options); change?.(f); assert.match((await f.run()).reason, reason); assert.equal(f.client.writes.length, 0); assert.deepEqual(f.ledger.keyRecords(), {}); }
  const off = fixture({ set: { enabled: false } }); assert.equal(await off.run(), null);
  let reads = 0; const f = fixture(); await f.run({ enabled: () => ++reads < 2 }); assert.equal(f.client.writes.length, 0);
});
await test('两次读取之间占位者换人则放弃', async () => {
  const f = fixture(), request = f.client.request; let mines = 0;
  f.client.request = async (name, ...rest) => { if (name === 'ChipMineRequest' && ++mines === 2) f.state.positions[1] = holder(1, 8, 390, '新来的'); return request(name, ...rest); };
  assert.match((await f.run()).reason, /已变化/); assert.equal(f.client.writes.length, 0);
});
await test('占位成功后被赶走不算打输；空位落空后有空位马上再派', async () => {
  const g = fixture(); await g.run(); g.mine(1); await g.run(); g.home(1); g.age(400);
  assert.equal((await g.read()).next.slot.index, 1); assert.equal((await g.read()).next.buildingId, '1远征船');
  const e = fixture({ positions: [], set: { guildIds: [] } }); await e.run(); e.home(2); e.age(60);
  assert.equal((await e.read()).next.slot.attack, false);
});
await test('先把更弱的各打一遍（优先联盟在前），再打略强的；全输过歇 30 分钟，用最强舰队从头打；换位置也认得', async () => {
  const f = fixture({ powers: [500, 1000], positions: [holder(0, 8, 450), holder(1, 9, 100), holder(2, 8, 1050), holder(3, 7, 50)], set: { attackOthers: true, maxPowerPercent: 110, attackIntervalMinutes: 0 } });
  const lose = async () => { await f.run(); const w = sent(f).at(-1); f.home(parseInt(w[2], 10)); f.age(10); return w.slice(1); };
  assert.deepEqual([await lose(), await lose(), await lose()], [[0, '1远征船'], [1, '1远征船'], [2, '2远征船']]);
  assert.match((await f.run()).reason, /都打输过，\d\d:\d\d 起从头再打/); assert.equal(f.client.writes.length, 3);
  f.age(1000); assert.match((await f.run()).reason, /都打输过/);
  const wait = f.state.positions; f.state.positions = wait.slice(0, 3); assert.equal((await f.read()).next.slot.attack, false, '休息时有空位照样进'); f.state.positions = wait;
  f.age(1100); assert.deepEqual(await lose(), [0, '2远征船'], '从头重打，用最强的空闲舰队');
  f.state.positions = [holder(0, 9, 100, '玩家1'), holder(1, 8, 450, '玩家0'), holder(2, 8, 1050), holder(3, 7, 50)];
  assert.deepEqual([await lose(), await lose()], [[0, '2远征船'], [2, '2远征船']]);
  assert.match((await f.run()).reason, /都打输过/); assert.equal(f.client.writes.length, 6);
  const fights = f.output.filter(e => /打输给/.test(e.label)); assert.equal(fights.length, 6, '每仗写一条结果'); assert.match(fights[0].label, /1远征船 打输给 甲盟 玩家0（对方战力 450，我方 500）/);
  f.state.positions[3] = holder(3, 9, 300, '新来的'); assert.equal((await f.read()).next.slot.nickname, '新来的', '换了人继续打');
  f.state.positions[3] = holder(3, 7, 50); f.age(86400); assert.deepEqual([(await f.read()).next.slot.index, (await f.read()).next.buildingId], [1, '1远征船'], '次日重新计算');
  f.age(86400); await f.run(); assert.equal(Object.keys(f.ledger.keyRecords()).length, 1, '隔天的对手记录已清理');
});
await test('本赛季赢过的其他联盟的人留到最后，别人都打不过才再打；优先联盟照打；换赛季重新记', async () => {
  const f = fixture({ powers: [1000], positions: [holder(0, 9, 100), holder(1, 9, 300), holder(2, 9, 1050), holder(3, 7, 50)], set: { guildIds: ['1001008'], attackOthers: true, maxPowerPercent: 110, attackIntervalMinutes: 0 } });
  const fight = async win => { await f.run(); const index = sent(f).at(-1)[1]; if (win) { f.mine(1); await f.read(); } f.home(1); f.age(10); await f.read(); return index; };
  assert.equal(await fight(true), 0); assert.equal(await fight(true), 1, '赢过的不接着打'); assert.equal(await fight(false), 2, '略强但没赢过的也排在赢过的前面');
  assert.equal(await fight(true), 0, '别人都打不过才再打，不用等 30 分钟'); assert.match(f.output.filter(e => /抢占/.test(e.label)).at(-1).label, /本赛季赢过，其他人都打不过才再打/);
  assert.equal((await f.read()).next.slot.index, 1, '赢得少的先打');
  f.age(3 * 86400); f.state.positions[2] = holder(2, 9, 500, '新来的'); assert.equal(await fight(true), 2, '隔几天仍记得，先打没赢过的'); assert.equal((await f.read()).next.slot.index, 1);
  f.state.positions[0] = holder(0, 8, 900); assert.equal(await fight(true), 0); assert.equal((await f.read()).next.slot.index, 0, '优先联盟赢过也照常先打');
  const old = Object.keys(f.ledger.keyRecords()).length; assert(old >= 4); f.age(3 * 86400);
  const next = { ...player, worldId: 1002001, guildId: '1002007' }; f.settings.chipMine.guildIds = [];
  f.state.positions = [holder(0, 9, 100), holder(1, 9, 300), holder(2, 7, 50), holder(3, 7, 50)];
  await runChipMines(f.client, config, next, { getSettings: () => f.settings, ledger: f.ledger, report: e => f.output.push(e) });
  assert.equal(sent(f).at(-1)[1], 0, '新赛季重新开始'); assert.equal(Object.keys(f.ledger.keyRecords()).length, 1, '上赛季记录已清理');
});
await test('结果未知保留舰队、汽油和次数且不再派；明确拒绝退回；每日上限生效', async () => {
  const f = fixture({ mode: 'unknown' });
  await f.run(); assert.equal(f.ledger.pendingCounters().chipMinePetrol, 500);
  assert.match(fleetRecordReason(f.ledger.keyRecords(), '1远征船', '1001001'), /待确认/);
  await f.run(); assert.equal(f.client.writes.length, 1);
  const r = fixture({ mode: 'rejected' }); assert.equal((await r.run()).rejected, true); assert.deepEqual(r.ledger.keyRecords(), {}); assert.equal(r.ledger.snapshot().counters.chipMineAttacks, 0);
  const d = fixture({ set: { dailyAttackLimit: 1, attackIntervalMinutes: 0 } }); await d.run(); d.mine(1);
  assert.match((await d.run()).reason, /设置上限 1/); assert.equal(d.client.writes.length, 1);
});
await test('平时等中矿；重置前吃不满才去低矿，中矿有空位或打得过仍优先', async () => {
  const late = (extra = {}) => { const f = fixture({ powers: [50, 60], set: { lowMineFallback: true, ...extra } }); f.state.reward = [90, 100]; f.state.resetAt = now() + 5000; return f; };
  const early = late(); early.state.resetAt = now() + 86400; assert.match((await early.run()).reason, /战力都不低于/); assert.equal(early.client.writes.length, 0);
  const off = late({ lowMineFallback: false }); await off.run(); assert.equal(off.client.writes.length, 0);
  const enough = late(); enough.state.reward = [95, 100]; Object.assign(enough.fleet(2), { state: 5, curGridIdx: 40, chipWar: { rewardTs: now() + 9 } }); await enough.run(); assert.equal(enough.client.writes.length, 0, '中矿舰队自己能吃满');
  const f = late(); await f.run(); assert.deepEqual(sent(f), [[30, 0, '1远征船']]);
  const empty = late(); empty.state.positions = full().slice(1); await empty.run(); assert.deepEqual(sent(empty), [[40, 0, '2远征船']]);
  const beat = late(); beat.fleet(2).power = 900; await beat.run(); assert.deepEqual(sent(beat), [[40, 1, '2远征船']]);
});
await test('来得及吃中矿或领满后撤回低矿舰队，采到一次后才撤，结果不明不连发', async () => {
  const setup = async mode => {
    const f = fixture({ powers: [50, 60], set: { lowMineFallback: true }, mode }); f.state.reward = [90, 100]; f.state.resetAt = now() + 5000;
    await f.run(); Object.assign(f.fleet(1), { state: 5, curGridIdx: 30, targetGridIdx: 0, chipWar: { rewardTs: now() + 9 } });
    f.state.small = [{ index: 0, player: { ...holder(0, 7, 50).player, fleetId: '1远征船', rewardTimes: 0 } }]; return f;
  };
  const f = await setup(); f.settings.chipMine.maxFleets = 1; await f.run(); assert.deepEqual(f.client.retreats, [], '本期未结束不撤');
  f.state.resetAt += 3 * 86400; f.state.reward = [0, 100]; await f.run(); assert.deepEqual(f.client.retreats, [], '未采到奖励不撤');
  f.state.small[0].player.rewardTimes = 2; await f.run(); assert.deepEqual(f.client.retreats, ['1远征船']); assert.equal(f.output.at(-1).status, 'confirmed');
  f.home(1); f.age(60); await f.run(); assert.equal(Object.values(f.ledger.keyRecords())[0].details.returned, true); assert.equal(f.client.retreats.length, 1);
  const g = await setup('stuck'); g.state.small[0].player.rewardTimes = 2; await g.run(); g.state.reward = [100, 100]; await g.run(); await g.run(); assert.equal(g.client.retreats.length, 1); assert.equal(g.output.at(-1).status, 'unknown');
  const manual = (set, resetIn) => { const m = fixture({ powers: [900, 50], set }); m.state.reward = [90, 100]; m.state.resetAt = now() + resetIn; m.mine(1); Object.assign(m.fleet(2), { state: 5, curGridIdx: 30, chipWar: { rewardTs: now() + 9 } }); m.state.small = [{ index: 0, player: { ...holder(0, 7, 50).player, fleetId: '2远征船', rewardTimes: 1 } }]; return m; };
  const early = manual({ lowMineFallback: true }, 86400); await early.run(); assert.deepEqual(early.client.retreats, ['2远征船'], '手动派去低矿的也撤，中矿的不撤');
  for (const [set, time] of [[{ lowMineFallback: false }, 86400], [{ lowMineFallback: true }, 5000]]) { const m = manual(set, time); await m.run(); assert.equal(m.client.retreats.length, 0); }
});
await test('城战前按路程提前撤回城战舰队，开战前一小时起不派矿；无本盟宣战时照常', async () => {
  const setup = async (startsIn, extra = {}) => { const f = fixture({ powers: [900, 50], set: { recallBeforeWar: true } }); Object.assign(f.settings.cityWar, { enabled: true, fleetIds: ['1远征船', '2远征船'] });
    f.state.war = { startTime: now() + startsIn, endTime: now() + startsIn + 3600, ...extra }; f.mine(1); f.state.positions = [holder(0, 7, 1), holder(1, 7, 1), { index: 2, player: { ...holder(2, 7, 900).player, fleetId: '1远征船', rewardTimes: 1 } }]; return f; };
  const early = await setup(3000); assert.match((await early.run()).reason, /城战前后/); assert.deepEqual([early.client.retreats, early.client.writes], [[], []]);
  const due = await setup(1400); await due.run(); assert.deepEqual(due.client.retreats, ['1远征船']); assert.equal(due.output.at(-1).status, 'confirmed');
  const far = await setup(9000); await far.run(); assert.equal(far.client.writes.length, 1);
  const calm = await setup(1400, { declarations: [{ attackGuildIdx: 8, defenceGuildIdx: 9, cityId: 1 }] }); await calm.run(); assert.equal(calm.client.retreats.length, 0); assert.equal(calm.client.writes.length, 1);
  // 实测单程 200 秒：提前 800 秒才撤，不必按默认 15 分钟。
  const known = fixture({ positions: [], powers: [900], set: { recallBeforeWar: true } }); await known.run(); known.mine(1); known.state.positions = [{ index: 0, player: { ...holder(0, 7, 900).player, fleetId: '1远征船', rewardTimes: 1 } }];
  Object.assign(known.settings.cityWar, { enabled: true, fleetIds: ['1远征船'] }); known.state.war = { startTime: now() + 1000, endTime: now() + 5000 }; await known.run(); assert.equal(known.client.retreats.length, 0);
  known.state.war.startTime = now() + 700; await known.run(); assert.equal(known.client.retreats.length, 1);
});
await test('城战后货轮未领满先不派矿，领满即恢复，次日时段不影响判断', async () => {
  for (const shift of [0, 86400]) { const f = fixture({ positions: [], set: { cargoAfterWar: true } }); Object.assign(f.settings.treasure, { enabled: true, fleetIds: ['1远征船', '2远征船'] });
    const second = (now() + 28800) % 86400, end = now() - Math.min(60, second) + shift; f.state.war = { startTime: end - 3600, endTime: end }; f.state.cargo = 2;
    assert.match((await f.run()).reason, /先跟货轮（今日 2\/3）/); assert.equal(f.client.writes.length, 0); f.state.cargo = 3; await f.run(); assert.equal(f.client.writes.length, 1); }
  const before = fixture({ positions: [], set: { cargoAfterWar: true } }); Object.assign(before.settings.treasure, { enabled: true, fleetIds: ['1远征船'] });
  if ((now() + 28800) % 86400 < 86000) { before.state.war = { startTime: now() + 100, endTime: now() + 300 }; await before.run(); assert.equal(before.client.writes.length, 1); }
});
await test('联盟名单不含本盟；旧设置和旧导出默认关闭，配置错误被拒绝', async () => {
  assert.deepEqual(await readChipMineGuilds(fixture().client, config, player), [{ value: '1001008', label: '甲盟（8 号，黄色）' }, { value: '1001009', label: '乙港（9 号）' }]);
  const old = defaultSettings(); delete old.chipMine;
  for (const s of [importAutomationSettings({ format: SETTINGS_FORMAT, version: 1, settings: structuredClone(old) }), validateSettings(old, { partial: true })]) assert.deepEqual([s.chipMine.enabled, s.chipMine.qualities], [false, ['PURPLE']]);
  for (const bad of [{ qualities: ['BLUE'] }, { guildIds: ['甲盟'] }, { enabled: true, occupyEmpty: false }]) { const s = defaultSettings(); Object.assign(s.chipMine, bad); assert.throws(() => validateSettings(s)); }
});
fs.rmSync(dir, { recursive: true, force: true });
console.log('自动采矿专项 ' + passed + '/15 通过');
