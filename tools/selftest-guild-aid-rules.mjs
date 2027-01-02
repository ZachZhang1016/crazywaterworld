// 自动帮盟友：材料黑名单、种子类材料、最低功勋、每日次数与功勋打折后停止。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';
import { needsSeed, aidMerit, serviceGuildAid } from '../src/guild-aid.mjs';
import { createUsageLedger, validateSettings, defaultSettings, importAutomationSettings, exportAutomationSettings } from '../src/automation-settings.mjs';

const protocol = loadProtocol(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-aid-'));
const order = (itemId, merit) => ({ itemId, reward: ['功勋', merit] });
const make = (itemId, ...costs) => ({ itemId, costItem: costs.map(id => [id, 1]) });
const config = { tables: {
  CargoUnlockCfg: { data: [{ index: 1, playerLevel: 9 }] }, ModuleOpenCfg: { data: [] },
  FarmlandPlantCfg: { data: [{ id: '橡胶', material: ['橡胶种子', 1] }] },
  BuildingProduceCfg: { data: [make('橡胶圈', '橡胶', '塑料'), make('马桶', '黏土', '橡胶圈'), make('灭火器', '轻质钢'), make('金锭', '金属'), make('粗铁', '金属'), make('遥控船', '电机')] },
  GuildOrderCfg: { data: [order('橡胶圈', 1095), order('马桶', 1245), order('灭火器', 1900), order('粗铁', 35), order('遥控船', 1745)] },
  WorkerOrderCfg: { data: [{ itemId: '金锭', reward: [['EXP', 250], ['GOLD', 1050]] }] },
} };
assert.deepEqual(['橡胶', '橡胶种子', '橡胶圈', '马桶'].map(id => needsSeed(config, id)), [true, true, true, true], '逐级配方里有作物都算');
assert.deepEqual(['灭火器', '金锭', '粗铁'].map(id => needsSeed(config, id)), [false, false, false]);
assert.equal(aidMerit(config, '金锭'), 415, '与真实回包一致'); assert.equal(aidMerit(config, '未知'), null);

let uid = 500;
function game(asks, { options = {}, stock = {}, reward, fail, onHelp } = {}) {
  const id = ++uid, bag = { 金锭: 99, 灭火器: 99, 橡胶圈: 99, 马桶: 99, 粗铁: 99, 遥控船: 99, ...stock };
  let list = asks.map((item, i) => ({ reqId: { low: i + 1, high: 0 }, reqItemId: item, endTime: 4_000_000_000, asker: { playerId: { low: 99, high: 0 } } }));
  const sent = [], reports = [], ledger = createUsageLedger('a' + id, { file: path.join(dir, id + '.json') }), live = { on: true };
  const client = { serverClockOffsetMs: 0, promptNames: {}, async request(name, body) {
    protocol[name].encode(body).finish();
    if (name === 'GuildAidListRequest') return { askItems: list };
    if (name === 'OnWaterRequest') return { building: [], workerOrder: [] };
    if (name === 'AllItemRequest') return { items: Object.entries(bag).map(([itemId, num]) => ({ itemId, num })) };
    if (name === 'WeekInfoRequest') return { activityTime: [] };
    if (name === 'CargoShipsRequest') return { ship: [] };
    assert.equal(name, 'GuildAidHelpRequest'); assert.equal(body.reqId.length, 1);
    if (fail) throw fail;
    const ask = list.find(row => row.reqId.low === body.reqId[0].low);
    list = list.filter(row => row !== ask); bag[ask.reqItemId]--; sent.push(ask.reqItemId); onHelp?.(sent, live);
    return { reward: { asset: [{ id: '功勋', num: reward?.(ask.reqItemId) ?? aidMerit(config, ask.reqItemId) }] } };
  } };
  const player = { level: 20, playerId: { low: id, high: 0 }, worldId: { low: 5, high: 0 }, guildId: { low: 7, high: 0 } };
  return { sent, reports, ledger,
    run: () => serviceGuildAid(client, protocol, config, { player, ledger, enabled: () => live.on, getOptions: () => options, report: r => reports.push(r) }) };
}
const rules = { skipItems: ['灭火器'], skipSeedMaterials: true, minMerit: 400, dailyLimit: 30 };
{
  const g = game(['灭火器', '橡胶圈', '马桶', '粗铁', '金锭', '遥控船', '金锭'], { options: rules });
  { const r = await g.run(); assert.equal(r.ok, true, JSON.stringify(r)); }
  assert.deepEqual(g.sent, ['遥控船', '金锭', '金锭'], '一轮送完，功勋高的先送，其余按条件不送');
  assert.match(g.reports[0].label, /响应 3 次.*×2575/);
  assert.match((await g.run()).reason, /不符合你设的条件/);
}
{
  const g = game(Array(8).fill('金锭'), { options: { ...rules, dailyLimit: 5 } });
  await g.run(); assert.equal(g.sent.length, 5); assert.equal(g.ledger.snapshot().counters.guildAidHelps, 5);
  assert.match((await g.run()).reason, /今天已自动帮忙 5 次/); assert.equal(g.sent.length, 5);
}
{
  const g = game(Array(5).fill('金锭'), { options: rules, reward: () => 103 });
  await g.run(); assert.equal(g.sent.length, 1, '功勋打到 25% 后当天停止');
  assert.match((await g.run()).reason, /足额功勋次数已用完/);
}
{
  const g = game(['灭火器', '粗铁'], {}); await g.run(); assert.deepEqual(g.sent, ['灭火器', '粗铁'], '默认不筛选');
}
{
  const g = game(Array(4).fill('金锭'), { options: rules, onHelp: (sent, live) => { if (sent.length === 2) live.on = false; } });
  await g.run(); assert.equal(g.sent.length, 2, '中途关闭立即停'); assert.match(g.reports[0].label, /响应 2 次/);
}
{
  const g = game(['金锭'], { options: rules, fail: new Error('请求超时') });
  assert.equal((await g.run()).ok, false); assert.equal(g.ledger.snapshot().counters.guildAidHelps, 1, '结果未知仍占次数');
  const h = game(['金锭'], { options: rules, fail: Object.assign(new Error('拒绝'), { prompt: { prompt: 1 }, request: 'GuildAidHelpRequest' }) });
  await h.run(); assert.equal(h.ledger.snapshot().counters.guildAidHelps ?? 0, 0, '明确被拒退回次数');
}
{
  const old = defaultSettings(); delete old.guildAid;
  assert.deepEqual(validateSettings(old, { partial: true }).guildAid, { skipItems: [], skipSeedMaterials: false, minMerit: 0, dailyLimit: 0 });
  const doc = exportAutomationSettings(defaultSettings()); delete doc.settings.guildAid;
  assert.equal(importAutomationSettings(doc).guildAid.dailyLimit, 0);
  const bad = defaultSettings(); bad.guildAid.dailyLimit = 201; assert.throws(() => validateSettings(bad));
}
fs.rmSync(dir, { recursive: true, force: true });
console.log('帮盟友送材料规则测试通过');
