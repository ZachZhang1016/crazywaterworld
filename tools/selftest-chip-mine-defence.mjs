// 采矿被打记录：受控连接，不连接真实游戏。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mineAttacks, serviceMineDefence, watchMineDefence } from '../src/chip-mine-defence.mjs';
import { focusProgress, watchFocus } from '../src/focus-progress.mjs';
import { defaultSettings } from '../src/automation-settings.mjs';
import { loadProtocol } from '../src/proto.mjs';

const protocol = loadProtocol(), now = Math.floor(Date.now() / 1000), long = n => ({ low: Number(BigInt.asIntN(32, BigInt(n))), high: Number(BigInt(n) >> 32n), unsigned: false });
for (const name of ['CampaignReportsRequest', 'CampaignReportsResponse', 'CampaignReportDetailRequest', 'CampaignReportDetailResponse', 'SCNewCampaignReport', 'ChipMineResponse', 'AllGuildAbstractionResponse']) assert.ok(protocol[name], name);
assert.equal(protocol.CampaignType.CHIP_WAR, 11);
const ID = 123261900000000n; // 超过 32 位，确认原样带回
// 请求编号必须能被真实协议精确编码。
assert.deepEqual(protocol.CampaignReportDetailRequest.decode(protocol.CampaignReportDetailRequest.encode({ campaignId: long(ID) }).finish()).campaignId.high, long(ID).high);

const report = (n, ago, extra = {}) => ({ uid: long(ID + BigInt(n)), type: 11, win: false, createTime: long(now - ago), mySide: 1, chipWar: { fleetId: '1远征船', color: 4 }, ...extra });
const camp = (nickname, power) => ({ player: { nickname }, power: long(power) });
function setup(pages, details = {}) {
  const client = new EventEmitter(), sent = []; client.serverClockOffsetMs = 0; client.connected = true;
  client.pages = pages; client.details = details;
  client.request = async (name, body) => {
    sent.push(name === 'ChipMineRequest' ? 'M' : name === 'CampaignReportsRequest' ? 'P' + body.pageNo : 'D' + (BigInt(body.campaignId.high) * 4294967296n + BigInt(body.campaignId.low >>> 0) - ID));
    if (name === 'ChipMineRequest') { sent[sent.length - 1] = 'M' + body.gridId; client.emit('message', { name: 'ChipMineResponse', body: client.mine }); return client.mine; }
    if (name === 'CampaignReportsRequest') return { reports: client.pages[body.pageNo] ?? [], total: client.pages.flat().length };
    const d = client.details[sent.at(-1).slice(1)]; if (d instanceof Error) throw d;
    return { battles: d ? [d] : [] };
  };
  return { client, sent };
}
const me = { nickname: '我' };

// 只读防守的采矿战报，超过 7 天的页之后不再翻；左右两边都能认出对手。
{
  const { client, sent } = setup([[report(1, 100), report(2, 200, { mySide: 0 }), report(3, 300, { type: 2, chipWar: null })], [report(4, 4000, { win: true }), report(5, 8 * 86400)], [report(6, 9 * 86400)]],
    { 1: { leftCamp: camp('甲', 2500000000), rightCamp: camp('我', 2400000000) }, 4: { leftCamp: camp('我', 2400000000), rightCamp: camp('乙', 1000000000) } });
  const state = watchMineDefence(client), logs = [];
  assert.equal(mineAttacks(state), null);
  client.emit('message', { name: 'AllGuildAbstractionResponse', body: { guilds: [{ id: long(2010000999001n), name: '测试盟' }] } });
  client.emit('message', { name: 'ChipMineResponse', body: { occupiedPositions: [{ index: 0, player: { nickname: '甲', guildIdx: 1 } }] } });
  await serviceMineDefence(client, me, { report: e => logs.push(e) });
  assert.deepEqual(sent, ['P0', 'P1', 'D1', 'D4']);
  assert.deepEqual(mineAttacks(state).map(a => [a.nickname, a.guild, a.power, a.own, a.win, a.mine]), [['甲', '测试盟', 2500000000, 2400000000, false, '中矿'], ['乙', null, 1000000000, 2400000000, true, '中矿']]);
  assert.equal(logs.length, 0, '启动前的旧战报不补日志');
  await serviceMineDefence(client, me); assert.equal(sent.length, 4, '没有新战报不重复读取');
  // 新战报推送后只翻到上次位置，只读新的一份，并写一条日志。
  client.pages = [[report(7, -2), report(1, 100)], ...client.pages.slice(1)]; client.details[7] = { leftCamp: camp('甲', 2600000000), rightCamp: camp('我', 2400000000) };
  client.emit('message', { name: 'SCNewCampaignReport', body: {} });
  await serviceMineDefence(client, me, { report: e => logs.push(e) });
  assert.deepEqual(sent.slice(4), ['P0', 'P1', 'D7']); assert.match(logs[0].label, /采矿被打 · 1远征船 在中矿被 测试盟 甲 打下来（对方战力 2600000000/);

  const settings = defaultSettings(); settings.chipMine.enabled = true;
  const lines = focusProgress(watchFocus(client), { settings, config: { tables: {} }, player: {}, now }).find(r => r.key === 'mine').lines.join('｜');
  assert.match(lines, /最近 7 天采矿被打 3 次/); assert.match(lines, /1 队在中矿 被 甲（测试盟，26\.0 亿，我方 24\.0 亿） 打：没守住，矿位被抢/); assert.match(lines, /被 乙（10\.0 亿，我方 24\.0 亿） 打：守住了/);
}
// 认不出自己那一边时不猜对手；被拒绝的详情不反复读；断线则保留待读。
{
  const refused = Object.assign(new Error('战报不存在'), { prompt: { id: 1 } });
  const { client, sent } = setup([[report(1, 10), report(2, 20), report(3, 30)]], { 1: { leftCamp: camp('甲', 1), rightCamp: camp('丙', 2) }, 2: refused, 3: new Error('超时') });
  await assert.rejects(serviceMineDefence(client, me), /超时/); assert.deepEqual(sent, ['P0', 'D1', 'D2', 'D3']);
  client.details[3] = { leftCamp: camp('甲', 5), rightCamp: camp('我', 6) };
  await serviceMineDefence(client, me); assert.deepEqual(sent.slice(4), ['D3']);
  assert.deepEqual(mineAttacks(watchMineDefence(client)).map(a => a.nickname), [null, null, '甲']);
}
// 对不上联盟时各读一次中高矿占位名单；仍对不上的用以前抢占记录补。
{
  const { client, sent } = setup([[report(1, 10), report(2, 20)]], { 1: { leftCamp: camp('丁', 5), rightCamp: camp('我', 6) }, 2: { leftCamp: camp('戊', 5), rightCamp: camp('我', 6) } });
  client.mine = { occupiedPositions: [{ index: 0, player: { nickname: '丁', guildIdx: 3 } }] }; const data = watchFocus(client);
  client.emit('message', { name: 'ChipMineListResponse', body: { chipMines: [{ gridId: 30, color: 3 }, { gridId: 40, color: 4 }] } });
  await serviceMineDefence(client, me); assert.deepEqual(sent, ['P0', 'D1', 'D2', 'M40']);
  const settings = defaultSettings(); settings.chipMine.enabled = true;
  const text = focusProgress(data, { settings, config: { tables: {} }, player: {}, now, records: { a: { details: { kind: 'chipMine', target: '1:戊', guild: '测试盟', sentAt: now - 9e5 } } } }).find(r => r.key === 'mine').lines.join('｜');
  assert.match(text, /丁（3 号联盟/); assert.match(text, /戊（测试盟/);
}
// 列表不完整时报错并在下次重读；关闭后不发请求。
{
  const { client, sent } = setup([[]]); const request = client.request; client.request = async () => ({});
  await assert.rejects(serviceMineDefence(client, me), /未完整返回/); client.request = request;
  await serviceMineDefence(client, me, { enabled: () => false }); assert.equal(sent.length, 0);
  await serviceMineDefence(client, me); assert.deepEqual(mineAttacks(watchMineDefence(client)), []);
}
// 重连后换了连接对象：同一角色接着用旧记录，只翻到上次位置；别的角色不共用。
{
  const hero = { ...me, playerId: '9007199254740993' }, pages = [[report(2, 10)], [report(1, 3000)], [report(3, 86400)]];
  const d = { leftCamp: camp('甲', 5), rightCamp: camp('我', 6) }, first = setup(pages, { 1: d, 2: d, 3: d });
  await serviceMineDefence(first.client, hero); assert.equal(first.sent.filter(s => s[0] === 'P').length, 3);
  const next = setup([[report(4, -5), report(2, 10)], ...pages.slice(1)], { 4: d }), logs = [];
  await serviceMineDefence(next.client, hero, { report: e => logs.push(e) });
  assert.deepEqual(next.sent, ['P0', 'P1', 'D4']); assert.equal(mineAttacks(watchMineDefence(next.client)).length, 4); assert.equal(logs.length, 1);
  const other = setup([[]]); await serviceMineDefence(other.client, { ...me, playerId: '2' }); assert.deepEqual(mineAttacks(watchMineDefence(other.client)), []);
}
console.log('chip mine defence ok: 防守战报、对手识别、联盟对应、增量读取、拒绝与断线');
