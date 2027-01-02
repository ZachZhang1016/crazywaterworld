// 总览重点进度：受控数据，不连接真实游戏。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { defaultSettings } from '../src/automation-settings.mjs';
import { clockText, currentWork, focusProgress, watchFocus } from '../src/focus-progress.mjs';
import { loadProtocol } from '../src/proto.mjs';

const at = (h, m = 0) => 1798560000 + (h * 60 + m) * 60; // 北京时间 2026-12-30
const now = at(15), reset = at(24);
const config = { materialName: id => id, tables: {
  TreasureLootParamCfg: { data: [{ paramName: '每日宝藏奖励次数', paramValue: 3 }] }, WeekOrderRwdCfg: { data: [0, 1, 2, 3].map(rwdId => ({ periodId: 9, rwdId })) },
  FarmlandPlantCfg: { data: [{ id: '可可豆', material: ['可可豆种子', 1] }] }, BuildingProduceCfg: { data: [{ itemId: '可可豆种子', costItem: [['种子', 16000]] }] },
  VipLevelCfg: { data: [{ level: 12, effects: [['每日城战委任次数', 22]] }] } } };
const settings = defaultSettings();
Object.assign(settings.chipMine, { enabled: true, recallBeforeWar: true }); settings.treasure.enabled = true;
Object.assign(settings.cityWar, { enabled: true, fleetIds: ['1远征船', '2远征船', '3远征船'] });
const home = n => ({ buildingId: n + '远征船', state: 1, durability: 10, curGridIdx: 0 }), mining = (n, rewardTs, grid = 40) => ({ ...home(n), state: 5, curGridIdx: grid, chipWar: { rewardTs } });
function view({ used = 113, fleets = [mining(1, at(15, 10)), home(2), home(3)], war = true, stock = {}, building = [], cargo = 3, time = now } = {}) {
  const client = new EventEmitter(), data = watchFocus(client), send = (name, body) => { client.emit('message', { name, body }); data.get(name).at = time; };
  send('ChipMineListResponse', { chipMines: [{ gridId: 30, color: 3 }, { gridId: 40, color: 4 }] }); send('ChipMineRewardResponse', { rewardInfo: { myRewardTimes: used, maxRewardTimes: 125, rewardResetTime: reset } });
  send('MyFleetsResponse', { fleets }); send('WarDeclarationResponse', { declarations: [{ attackGuildIdx: war ? 8 : 5, defenceGuildIdx: 7 }], startTime: at(20), endTime: at(21) });
  send('TreasureLootStatsResponse', { todayRewardTimes: cargo, nextRefreshTime: at(16) }); send('WeekInfoResponse', { activityTime: [{ type: 5, period: 9, startTime: at(0), endTime: reset }] });
  send('WeekOrderInfoResponse', { gotRwdId: [2], order: [{ id: '可可豆', num: 3 }], isGotFinal: false });
  send('GameEffectResponse', { effects: [{ id: 16, value: 30900 }] }); send('AllItemResponse', { items: Object.entries({ 种子: 4000, 木材: 30000, ...stock }).map(([itemId, num]) => ({ itemId, num })) }); send('OnWaterResponse', { building: [{ buildingId: '1仓库', level: 1 }, ...building] });
  const rows = () => Object.fromEntries(focusProgress(data, { settings, config, player: { guildId: '2010000999008', vip: { vipLevel: 12 } }, now: time }).map(r => [r.key, { ...r, text: r.lines.join('｜') }]));
  return { client, data, rows, ...rows() };
}
assert.equal(clockText(reset, now), '今晚 24:00');
// 15:10 起每 15 分钟一次，第 12 次在 17:55。
let v = view(); assert.equal(v.mine.value, '113/125 次'); assert.match(v.mine.text, /1 队在中矿，还差 12 次/); assert.match(v.mine.text, /预计 17:55 吃满/);
// 3 支去低矿各 4 次共 60 分钟；城战前 19:35 收队，路程 15 分钟，最迟 18:20；城战后最迟 22:45。
assert.match(v.mine.text, /来得及：3 支一起去，城战前最迟 18:20，城战后最迟 22:45 出发/);
v = view({ used: 100 }); assert.equal(v.mine.state, 'warn'); assert.match(v.mine.text, /到城战撤回前只能再吃 18 次，还差 7 次/);
v = view({ war: false }); assert.doesNotMatch(v.mine.text, /城战/); assert.match(v.mine.text, /最迟 22:45 出发/);
v = view({ used: 40, fleets: [home(1)] }); assert.match(v.mine.text, /没有舰队在采/); assert.match(v.mine.text, /低矿也来不及/);
v = view({ used: 125 }); assert.equal(v.mine.state, 'done'); assert.match(v.mine.text, /已吃满/);
v = view(); assert.match(v.cargo.text, /已领满/); assert.match(view({ cargo: 1 }).cargo.text, /还差 2 次｜下一批货轮 16:00/); assert.equal(view({ cargo: 1, time: at(15) + 0 }).cargo.value, '1/3 次');
assert.match(v.war.text, /今天有宣战/); assert.match(v.war.text, /未读到/); assert.match(view({ fleets: [{ ...home(1), autoFight: { isOn: true, todayTimes: 4 } }] }).war.text, /1 队 4\/22/);
assert.equal(v.merchant.value, '1/3 单'); assert.match(v.merchant.text, /缺 可可豆 3 个｜正在攒可可豆种子的原料：种子 4000\/16000/);
assert.match(view({ building: [{ buildingId: '1农田', level: 1, farm: { productId: '可可豆', ripeTime: at(17) } }] }).merchant.text, /已种下，17:00 成熟/);
assert.match(view({ stock: { 可可豆: 3 } }).merchant.text, /材料已齐/); assert.match(v.raw.text, /每种上限 30900/);
// 推送并入旧回包；重新登录清空，不沿用旧进度。
v.client.emit('message', { name: 'SCUpdateItem', body: { items: [{ itemId: '种子', num: 7000 }] } }); assert.match(v.rows().merchant.text, /7000\/16000/); assert.match(v.rows().raw.text, /木材 30000/);
v.client.emit('login'); assert.equal(v.rows().mine.value, '未同步');
// 原料按实际增减估算；统计不足 10 分钟不给预计。
v = view({ stock: { 金属: 20000, 玻璃: 30000 } }); assert.match(v.raw.text, /金属：正在统计/);
v.data.samples = [{ at: now - 1800, num: { 金属: 18000, 玻璃: 30900, 木材: 30000 } }]; assert.match(v.rows().raw.text, /金属：近 30 分钟净增 2000，照此约 17:43 满/); assert.match(v.rows().raw.text, /金属主要靠潜水船补/);
v.data.samples = [{ at: now - 1800, num: { 金属: 21000 } }]; assert.match(v.rows().raw.text, /净减 1000，工厂用得比补得快/);
// 现在在做什么：舰队、工厂、农田。
v = view({ fleets: [mining(1, at(15, 10)), { ...home(2), state: 2, targetGridIdx: 40, moveEndTs: at(15, 3) }, home(3)], building: [{ buildingId: '1金属厂', level: 1, factory: { factoryQ: [{ productId: '粗铁' }, { productId: '粗铁' }] } }, { buildingId: '1农田', level: 1, farm: { productId: '橡胶', ripeTime: at(16) } }, { buildingId: '2农田', level: 1 }] });
const work = Object.fromEntries(currentWork(v.data, { settings, config, mineReason: '中矿已满；其他', now }).map(r => [r.title, r.text]));
assert.deepEqual(work, { '舰队 1 队': '在中矿采集，下次出奖 15:10', '舰队 2 队': '前往中矿，15:03 到', '舰队 3 队': '在家待命（采矿：中矿已满）', 工厂: '金属厂在做粗铁 ×2；其余 0 家没有在产', 农田: '橡胶 1 块，最早 16:00 成熟；空闲 1 块' });
assert.deepEqual(currentWork(new Map(), { settings, config, now }), []);
// 挂机停着时说明不会派出；采矿一栏列出今日打了谁和输赢，昨天的不列。
assert.equal(currentWork(v.data, { settings, config, mineReason: '旧原因', running: false, now }).find(r => r.title === '舰队 3 队').text, '在家待命（挂机没有运行，不会派出）');
{
  const fight = (target, sentAt, extra) => ({ details: { kind: 'chipMine', attack: true, buildingId: '1远征船', target, sentAt, ...extra } });
  const records = { a: fight('1:甲:乙', at(14), { returned: true, losses: 1, guild: '测试盟', power: 2504442044, own: 2628400862 }), b: fight('6:丙', at(14, 30), { mined: true }), c: fight('5:丁', at(13), { returned: true }), d: fight('1:旧', at(-2), { returned: true }) };
  const text = focusProgress(v.data, { settings, config, player: {}, records, now }).find(r => r.key === 'mine').lines.join('｜');
  assert.match(text, /今日抢过 3 人，最近：｜14:30 1 队 打 丙（6 号联盟）：打赢，占到位｜14:00 1 队 打 甲:乙（测试盟，25\.0 亿，我方 26\.3 亿）：打输（今日第 2 次输）｜13:00 1 队 打 丁（5 号联盟）：打输/); assert.doesNotMatch(text, /旧/);
  records.e = fight('5:戊', at(-30), { mined: true, returned: true, wins: 1 });
  const mine = structuredClone(settings); mine.chipMine.guildIds = ['1001006'];
  assert.match(focusProgress(v.data, { settings: mine, config, player: {}, records, now }).find(r => r.key === 'mine').lines.join('｜'), /本赛季赢过，别人都打不过才再打：戊 ×2｜本赛季赢过的优先联盟，照常打：丙$/);
}
const protocol = loadProtocol(); for (const n of ['ChipMineReward', 'ChipMineList', 'MyFleets', 'WarDeclaration', 'TreasureLootStats', 'WeekOrderInfo', 'WeekInfo', 'AllItem', 'OnWater']) assert.equal(typeof protocol[n + 'Response'], 'function', n);
console.log('总览重点进度专项通过');
