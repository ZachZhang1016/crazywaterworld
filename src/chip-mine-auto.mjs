// 自动采集硅矿：先占空位；没有空位时抢战力低于我方舰队的采集位，优先名单内联盟，可选再打其他联盟，一次一支。
// 先把打得过的人各打一遍，全打输过就歇 30 分钟再从头打；有空位随时先占。
// 本赛季赢过的人留到最后，其他人都打不过才再打；名单内联盟不受此限。区服编号含赛季号，换赛季后记录自然从零开始。
// 可选在重置前按时间推算：剩余奖励次数靠中高矿吃不满时，才派舰队去初等硅矿补。
import crypto from 'node:crypto';
import { exactAutomationId } from './automation-policy.mjs';
import { pendingPetrol } from './dispatch-preview.mjs';
import { dispatchReservationReason, fleetRecordReason } from './fleet-availability.mjs';
import { fleetAtHome, recordsInWorld, settleFleetSnapshot } from './fleet-settlement.mjs';
import { normalize } from './worlds.mjs';

// protocol.Color：4 中等硅矿，5 高等硅矿。初等硅矿不限位置，不需要争夺。
const COLORS = { PURPLE: [4, '中等硅矿'], ORANGE: [5, '高等硅矿'] };
const REQUEST = 'ChipMineSendFleetRequest', RETREAT = 'ChipMineRetreatRequest';
// 每 15 分钟得 1 次奖励；补低矿时多留 1 小时，抵消行军和逐支派遣的时间。
const REWARD_SECONDS = 900, LOW_MARGIN_SECONDS = 3600, RETREAT_RETRY_SECONDS = 120;
// 城战前撤回：路程未知时按 15 分钟算，另留 10 分钟给检查间隔；开战前 1 小时起不再派矿。
const DEFAULT_TRAVEL_SECONDS = 900, WAR_BUFFER_SECONDS = 600, WAR_QUIET_SECONDS = 3600;
const retreats = new WeakMap();
const ROUND_REST_SECONDS = 1800;
// 与地图上的阵营配色一致，便于按颜色辨认联盟。
const FORCE_COLORS = { FFD400: '黄色', B3603D: '棕色', '69B3A5': '青色', A469B3: '紫色', FF9B49: '橙色', '78CC66': '绿色', '92ACE9': '蓝色', EE4AB4: '粉色' };
const integer = (n, min = 0) => Number.isSafeInteger(n) && n >= min;
const rows = (config, name) => config?.tables?.[name]?.data ?? [];
const serverNow = client => Math.floor((Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
const beijingDay = seconds => Math.floor((seconds + 28800) / 86400);
const targetOf = slot => slot.guildIdx + ':' + slot.nickname;
// 初等硅矿不限位置，按舰队记录；抢占按对手记录，换了采集位也能累计；空位按采集位记录。账本键只允许英文字符，对手名取摘要。
const recordKey = (worldId, slot, buildingId) => 'chip-mine:' + worldId + ':' + slot.grid + ':' + (slot.low ? 'L' + parseInt(buildingId, 10) : slot.attack ? 'T' + crypto.createHash('sha256').update(targetOf(slot)).digest('hex').slice(0, 20) : slot.index);
// 归队前没有采集过算打输；当天更早的次数由同一对手的新记录带着。
const recordLosses = (record, now) => !record?.details?.attack || beijingDay(record.details.sentAt) !== beijingDay(now) ? 0 : (record.details.losses ?? 0) + (record.details.returned && !record.details.mined ? 1 : 0);
// 本赛季赢过几次：同一对手再次出手时由新记录带着。
export const recordWins = record => record?.details?.attack ? (record.details.wins ?? 0) + (record.details.mined ? 1 : 0) : 0;
export const guildIndex = id => Number(BigInt(id) % 1000n);

export async function readChipMines(client, config, player, settings, ledger, { reservedFleetIds = [] } = {}) {
  const worldId = exactAutomationId(player?.worldId), guildId = exactAutomationId(player?.guildId), p = settings.chipMine;
  const state = { checkedAt: serverNow(client), worldId, guildId, mines: [], slots: [], fleets: [], mining: 0, rewards: null, attacksLeft: null, fuel: null, cost: null, reason: '', notes: [] };
  const stop = reason => { state.reason = reason; return state; };
  if (!worldId || !guildId || guildIndex(guildId) === 0) return stop('联盟或区服未同步，无法区分敌我采集位');
  const get = (name, body = {}) => client.request(name + 'Request', body, name + 'Response', 8000);
  let list;
  try { list = await get('ChipMineList'); }
  catch (error) { if (!error.prompt) throw error; return stop('硅矿玩法尚未开放：' + error.message); }
  const warFirst = p.recallBeforeWar && settings.cityWar.enabled, cargoFirst = p.cargoAfterWar && settings.treasure.enabled;
  const [own, water, bag, guilds, merge, war, cargo] = await Promise.all([get('MyFleets'), get('OnWater'), get('AllItem'), get('AllGuildAbstraction'), get('UniteWorldsPlan'),
    warFirst || cargoFirst ? get('WarDeclaration') : null, cargoFirst ? get('TreasureLootStats') : null]);
  if (![list?.chipMines, own?.fleets, water?.building, bag?.items, guilds?.guilds].every(Array.isArray)) return stop('硅矿、舰队、库存或联盟列表未完整同步');
  settleFleetSnapshot(ledger, { worldId, fleets: own.fleets, now: state.checkedAt, kinds: ['chipMine'] });
  if (!merge || (merge.matchMaking || (merge.worldIds?.length && merge.executeTs > 0)) &&
      (state.checkedAt >= (merge.executeTs ?? 0) - 3600 || beijingDay(state.checkedAt) === beijingDay(merge.executeTs))) return stop('合服匹配或执行期间暂停采矿');

  const reward = (await get('ChipMineReward'))?.rewardInfo;
  if (!integer(reward?.myRewardTimes) || !integer(reward.maxRewardTimes, 1) || !integer(reward.rewardResetTime)) return stop('采矿奖励次数未同步');
  state.rewards = { used: reward.myRewardTimes, max: reward.maxRewardTimes, resetAt: reward.rewardResetTime };
  const remaining = Math.max(0, reward.maxRewardTimes - reward.myRewardTimes);
  const grids = new Set(list.chipMines.map(m => m.gridId)), lowMine = list.chipMines.find(m => m.color === 3), left = reward.rewardResetTime - state.checkedAt;
  const atMine = f => f.chipWar?.rewardTs > 0 || (f.state === 2 ? grids.has(f.targetGridIdx) : f.state !== 1 && grids.has(f.curGridIdx));
  const records = Object.values(recordsInWorld(ledger.keyRecords(), worldId)).filter(r => r.details?.kind === 'chipMine');
  const askRetreat = (fleets, mine, why) => {
    for (const { buildingId } of fleets) {
      if (state.checkedAt - (retreats.get(client)?.get(buildingId) ?? 0) < RETREAT_RETRY_SECONDS) continue;
      // 游戏规定至少采集到一次奖励后才能撤回。
      if (!(mine?.occupiedPositions?.find(x => x.player?.fleetId === buildingId)?.player.rewardTimes > 0)) { state.notes.push(buildingId + ' 在硅矿尚未采满一次，暂不能撤回'); continue; }
      state.retreat = { buildingId, label: '自动采矿 · ' + buildingId + why };
      return true;
    }
    return false;
  };
  // 城战与货轮的先后只影响各自勾选的舰队。
  const held = new Map();
  if (war) {
    if (!integer(war.startTime, 1) || !integer(war.endTime, war.startTime + 1) || !Array.isArray(war.declarations)) return stop('城战时间未同步，暂不派矿');
    const involved = war.declarations.some(d => [d.attackGuildIdx, d.defenceGuildIdx].includes(guildIndex(guildId)));
    if (warFirst && involved && state.checkedAt < war.endTime) {
      const travels = records.filter(r => integer(r.details.travel, 1)), travelOf = grid => Math.max(0, ...travels.filter(r => r.details.grid === grid).map(r => r.details.travel)) || DEFAULT_TRAVEL_SECONDS;
      const farthest = Math.max(0, ...[...grids].map(travelOf));
      if (state.checkedAt >= war.startTime - Math.max(WAR_QUIET_SECONDS, 2 * farthest + REWARD_SECONDS + WAR_BUFFER_SECONDS)) for (const id of settings.cityWar.fleetIds) held.set(id, '城战前后不派矿');
      for (const grid of grids) {
        const lead = travelOf(grid) + WAR_BUFFER_SECONDS, there = own.fleets.filter(f => f.state === 5 && f.curGridIdx === grid && settings.cityWar.fleetIds.includes(f.buildingId));
        if (there.length && state.checkedAt >= war.startTime - lead && askRetreat(there, await get('ChipMine', { gridId: grid }), ' 从硅矿撤回，准备城战')) return state;
      }
    }
    // 城战结束后服务器可能已给出次日时段，按当天同一钟点判断。
    const clock = seconds => (seconds + 28800) % 86400, limit = rows(config, 'TreasureLootParamCfg').find(r => r.paramName === '每日宝藏奖励次数')?.paramValue;
    if (cargoFirst && clock(state.checkedAt) >= clock(war.endTime)) {
      if (!integer(cargo?.todayRewardTimes) || !integer(limit, 1)) return stop('今日货轮领奖次数未同步，暂不派矿');
      if (cargo.todayRewardTimes < limit) for (const id of settings.treasure.fleetIds) held.set(id, '城战后先跟货轮（今日 ' + cargo.todayRewardTimes + '/' + limit + '）');
    }
  }
  // 来得及靠中高矿吃满时撤回初等硅矿的舰队。多留 1 小时余量，避免刚派去又撤回。
  const lowFleets = lowMine ? own.fleets.filter(f => f.state === 5 && f.curGridIdx === lowMine.gridId) : [];
  const recallable = lowFleets.filter(f => p.lowMineFallback || records.some(r => r.details.low && !r.details.returned && r.details.buildingId === f.buildingId));
  if (recallable.length) {
    const others = own.fleets.filter(f => atMine(f) && !lowFleets.includes(f)).length;
    const short = remaining - others * Math.floor(Math.max(0, left - LOW_MARGIN_SECONDS) / REWARD_SECONDS);
    const deadline = reward.rewardResetTime - 2 * LOW_MARGIN_SECONDS - Math.ceil(short / lowFleets.length) * REWARD_SECONDS;
    if (short <= 0 || state.checkedAt < deadline) {
      if (askRetreat(recallable, await get('ChipMine', { gridId: lowMine.gridId }), ' 从初等硅矿撤回')) return state;
    }
  }
  if (!remaining) return stop('本期采矿奖励已领满 ' + reward.myRewardTimes + '/' + reward.maxRewardTimes);

  // 手动派去的舰队同样占用设置的数量。
  const flying = records.filter(r => !r.details.returned && !r.details.mined);
  const busy = new Set([...own.fleets.filter(atMine).map(f => f.buildingId), ...flying.map(r => r.details.buildingId)]);
  state.mining = busy.size;
  if (flying.length) return stop('上一支采矿舰队尚未到位或结果待确认，等它结束再派下一支');
  if (state.mining >= p.maxFleets) return stop('已有 ' + state.mining + ' 支舰队在硅矿，达到设置的 ' + p.maxFleets + ' 支');

  const items = normalize(bag).items.filter(r => r.itemId === '汽油');
  state.fuel = items.every(r => integer(r.num)) ? items.reduce((n, r) => n + r.num, 0) : null;
  state.cost = rows(config, 'WorldParamCfg').find(r => r.paramName === '采集硅矿消耗汽油')?.paramValue;
  if (!integer(state.fuel) || !integer(state.cost, 1)) return stop('采矿汽油消耗未确认');
  if (state.fuel - pendingPetrol(ledger) - state.cost < p.petrolReserve) return stop('出征后汽油不足保留量');
  state.fleets = own.fleets.map(f => {
    const power = Number(exactAutomationId(f.power));
    const reason = (p.fleetIds.length && !p.fleetIds.includes(f.buildingId) ? '未选择此舰队' : '')
      || fleetRecordReason(ledger.keyRecords(), f.buildingId, worldId)
      || held.get(f.buildingId)
      || (reservedFleetIds.includes(f.buildingId) ? '城战时段预留' : dispatchReservationReason(client, settings, 'chipMine', f.buildingId))
      || (!/^[1-9]\d*远征船$/.test(f.buildingId) ? '舰队编号未确认'
        : !fleetAtHome(f) ? '舰队正在执行其他任务'
          : !(f.durability > 0) ? '耐久为 0，需先维修'
            : !integer(power, 1) ? '舰队战力未同步'
              : !water.building.some(b => b.buildingId === f.buildingId && b.level > 0 && b.fleet?.formation?.heroPositions?.some(h => h.heroId)) ? '缺少已保存的编队' : '');
    return { buildingId: f.buildingId, power, reason };
  });
  const idle = state.fleets.filter(f => !f.reason).sort((a, b) => a.power - b.power);
  if (!idle.length) return stop([...new Set(state.fleets.map(f => held.get(f.buildingId)).filter(Boolean))][0] ?? '没有空闲且符合条件的舰队');

  // 只认当前区服联盟列表中仍存在的完整编号，合服换赛季后旧名单自动失效。
  const ownIndex = guildIndex(guildId), allowed = new Map(), preferred = new Set();
  for (const g of guilds.guilds) {
    const id = exactAutomationId(g.id);
    if (!id || guildIndex(id) === ownIndex || guildIndex(id) === 0) continue;
    if (p.guildIds.includes(id)) preferred.add(guildIndex(id));
    if (p.guildIds.includes(id) || p.attackOthers) allowed.set(guildIndex(id), g.name || guildIndex(id) + ' 号联盟');
  }
  if (p.guildIds.length && !preferred.size) state.notes.push('所选联盟不在当前区服，请重新选择');
  const mines = p.qualities.flatMap(q => list.chipMines.filter(m => m.color === COLORS[q]?.[0]).map(m => ({ grid: m.gridId, name: COLORS[q][1] })));
  // 已在矿里的舰队到重置前还能吃多少；不够的部分若再等就来不及，才算最后时间。
  const need = remaining - state.mining * Math.floor(Math.max(0, left) / REWARD_SECONDS), spare = Math.min(p.maxFleets - state.mining, idle.length);
  state.low = { need: Math.max(0, need), startAt: need > 0 ? reward.rewardResetTime - LOW_MARGIN_SECONDS - Math.ceil(need / spare) * REWARD_SECONDS : null };
  const lowNow = p.lowMineFallback && lowMine && need > 0 && left > REWARD_SECONDS && state.checkedAt >= state.low.startAt;
  if (!mines.length && !lowNow) return stop('地图上没有所选等级的硅矿');
  // ChipMineResponse 不带格子编号，必须逐个读取。
  for (const mine of mines) {
    const info = await get('ChipMine', { gridId: mine.grid });
    const positions = info?.occupiedPositions;
    if (!Array.isArray(positions) || !integer(info.positionNum, 1) || !integer(info.fightTimes) || !integer(info.maxFightTimes)) return stop('硅矿采集位未完整同步');
    state.attacksLeft = Math.max(0, info.maxFightTimes - info.fightTimes);
    state.mines.push({ ...mine, occupied: positions.length, total: info.positionNum });
    const taken = new Set(positions.map(x => x.index));
    if (p.occupyEmpty) for (let index = 0; index < info.positionNum; index++) if (!taken.has(index)) { state.slots.push({ ...mine, index, attack: false, power: 0 }); break; }
    for (const { index, player: holder } of positions) {
      const power = Number(exactAutomationId(holder?.power));
      if (!holder || holder.fleetId || !allowed.has(holder.guildIdx) || !integer(power, 1) || !integer(index)) continue;
      state.slots.push({ ...mine, index, attack: true, power, nickname: holder.nickname, guildIdx: holder.guildIdx, guild: allowed.get(holder.guildIdx) });
    }
  }
  const lost = new Map();
  for (const r of records) if (r.details.attack) lost.set(r.details.target, (lost.get(r.details.target) ?? 0) + recordLosses(r, state.checkedAt));
  const losses = slot => lost.get(targetOf(slot)) ?? 0;
  const won = new Map();
  for (const r of records) if (recordWins(r)) won.set(r.details.target, (won.get(r.details.target) ?? 0) + recordWins(r));
  const spared = slot => preferred.has(slot.guildIdx) ? 0 : won.get(targetOf(slot)) ?? 0;
  // 相邻间隔不足 30 分钟的败仗算同一轮；这一轮输过的人，等最后一仗过去 30 分钟才重打。
  const defeats = records.filter(r => r.details.attack && r.details.returned && !r.details.mined).map(r => ({ target: r.details.target, at: r.details.sentAt + (r.details.travel ?? 0) })).sort((a, b) => b.at - a.at);
  const lostNow = new Set(), nextRound = (defeats[0]?.at ?? 0) + ROUND_REST_SECONDS;
  for (let i = 0, last = state.checkedAt; i < defeats.length && last - defeats[i].at < ROUND_REST_SECONDS; last = defeats[i++].at) lostNow.add(defeats[i].target);
  const empty = state.slots.find(s => !s.attack);
  const choose = (slot, fleet) => {
    state.next = { slot, buildingId: fleet.buildingId, power: fleet.power, label: '自动采矿 · ' + fleet.buildingId + (slot.attack ? ' 抢占 ' : ' 前往 ') + slot.name + ' ' + (slot.index + 1) + ' 号位' + (slot.attack ? '（' + slot.guild + ' ' + slot.nickname + '，战力 ' + slot.power + '，我方 ' + fleet.power + (losses(slot) ? '，今日第 ' + (losses(slot) + 1) + ' 次打' : '') + (spared(slot) ? '，本赛季赢过，其他人都打不过才再打' : '') + '）' : '（空位）') };
    return state;
  };
  // 空位谁都能来抢，派最强的空闲舰队才守得住。
  if (empty) return choose(empty, idle.at(-1));
  // 中矿此刻进不去：最后时间改去初等硅矿，否则继续等中矿。
  const fallback = async reason => {
    if (!lowNow) return stop(reason);
    const own = (await get('ChipMine', { gridId: lowMine.gridId }))?.occupiedPositions?.filter(x => x.player?.fleetId).length;
    if (!integer(own)) return stop('初等硅矿采集位未完整同步');
    if (own >= 3) return stop('初等硅矿已有 3 支我方舰队');
    choose({ grid: lowMine.gridId, name: '初等硅矿', index: own, attack: false, power: 0, low: true }, idle[0]);
    state.next.label = '自动采矿 · ' + idle[0].buildingId + ' 前往初等硅矿（重置前中矿吃不满，还差 ' + need + ' 次）';
    return state;
  };
  if (!p.guildIds.length && !p.attackOthers) return fallback('没有空采集位，且未选择可抢占的联盟');
  if (!allowed.size) return fallback('没有空采集位，且没有可抢占的联盟');
  if (state.attacksLeft <= 0) return fallback('今日抢占次数已用完');
  const used = Number(ledger.snapshot().counters.chipMineAttacks ?? 0);
  if (p.dailyAttackLimit && used >= p.dailyAttackLimit) return fallback('今日抢占已达设置上限 ' + p.dailyAttackLimit + ' 次');
  const last = Math.max(0, ...records.filter(r => r.details.attack).map(r => r.details.sentAt));
  const wait = last + p.attackIntervalMinutes * 60 - state.checkedAt;
  if (wait > 0) return stop('抢占间隔未到，约 ' + Math.ceil(wait / 60) + ' 分钟后再打');
  const targets = state.slots.filter(s => s.attack);
  if (!targets.length) return fallback('可抢占的联盟当前没有人占位');
  const strongest = idle.at(-1), limit = p.maxPowerPercent / 100;
  const reachable = targets.filter(s => (limit > 1 || s.power < strongest.power) && s.power <= strongest.power * limit);
  if (!reachable.length) return fallback('可抢占的占位者战力都不低于设定比例（' + p.maxPowerPercent + '%）');
  // 本赛季赢过的排在最后，赢得少的先打。其余这一轮没输过的先打：先战力更低的，再略强的。同一档内优先名单内联盟，再从弱到强。
  const [slot] = reachable.filter(s => !lostNow.has(targetOf(s))).sort((a, b) => spared(a) - spared(b) || losses(a) - losses(b) || (a.power >= strongest.power) - (b.power >= strongest.power)
    || preferred.has(b.guildIdx) - preferred.has(a.guildIdx) || a.power - b.power);
  if (!slot) return fallback('打得到的对手都打输过，' + new Date((nextRound + 28800) * 1000).toISOString().slice(11, 16) + ' 起从头再打；中矿有空位会先去占');
  // 第一次用打得过的舰队里最弱的一支，强队留给其他任务；重打或对手略强时用最强的空闲舰队。
  return choose(slot, (!losses(slot) && idle.find(f => slot.power < f.power && slot.power <= f.power * limit)) || strongest);
}

export async function runChipMines(client, config, player, { getSettings, ledger, enabled = () => true, report, canUseFleet = () => true, reservedFleetIds = () => [] }) {
  const on = () => enabled() && client.connected !== false && getSettings()?.chipMine.enabled;
  if (!on()) return null;
  const settings = getSettings(), read = () => readChipMines(client, config, player, getSettings(), ledger, { reservedFleetIds: reservedFleetIds() });
  const state = await read();
  reportFights(ledger, exactAutomationId(player?.worldId), report);
  if (state.reason || !on()) return state;
  if (state.retreat) return retreatFleet(client, state, report);
  // 发送前重新核对占位者和战力，位置换人就放弃本次。
  const fresh = await read();
  if (!on() || settings !== getSettings()) return fresh;
  if (fresh.reason || !fresh.next) return fresh;
  const { slot, buildingId, label } = fresh.next, before = state.next;
  if (['grid', 'index', 'attack', 'nickname', 'guildIdx', 'power'].some(k => slot[k] !== before.slot[k]) || buildingId !== before.buildingId) {
    fresh.reason = '出征前采集位或舰队状态已变化，下次重新核对';
    return fresh;
  }
  if (!canUseFleet(buildingId) || exactAutomationId(player.guildId) !== fresh.guildId || exactAutomationId(player.worldId) !== fresh.worldId) {
    fresh.reason = '舰队预留或账号状态已变化，下次重新核对';
    return fresh;
  }
  const key = recordKey(fresh.worldId, slot, buildingId), p = settings.chipMine;
  const carried = slot.attack ? recordLosses(ledger.keyRecords()[key], fresh.checkedAt) : 0, wins = slot.attack ? recordWins(ledger.keyRecords()[key]) : 0;
  if (ledger.hasKey(key)) ledger.releaseCompletedKey(key);
  // 没赢过的对手隔天清掉，赢过的留到换赛季，避免账本越积越多。
  for (const [old, r] of Object.entries(ledger.keyRecords())) {
    const world = /^chip-mine:(\d+):\d+:T/.exec(old)?.[1];
    if (world && r.confirmed && r.details?.returned && beijingDay(r.details.sentAt) < beijingDay(fresh.checkedAt) - 1 && (world !== fresh.worldId || !recordWins(r))) ledger.releaseCompletedKey(old);
  }
  const ticket = ledger.reserve({ chipMinePetrol: fresh.cost, ...(slot.attack ? { chipMineAttacks: 1 } : {}) }, slot.attack && p.dailyAttackLimit ? { chipMineAttacks: p.dailyAttackLimit } : {}, {},
    { uniqueKey: key, details: { kind: 'chipMine', buildingId, grid: slot.grid, index: slot.index, attack: slot.attack, ...(slot.attack ? { target: targetOf(slot), guild: slot.guild, power: slot.power, own: fresh.next.power, ...(carried ? { losses: carried } : {}), ...(wins ? { wins } : {}) } : {}), ...(slot.low ? { low: true } : {}), sentAt: fresh.checkedAt } });
  try {
    await client.sendWatch(REQUEST, { gridId: slot.grid, index: slot.index, fleetId: buildingId }, { window: 600 });
    const own = await client.request('MyFleetsRequest', {}, 'MyFleetsResponse', 8000);
    settleFleetSnapshot(ledger, { worldId: fresh.worldId, fleets: own.fleets, now: serverNow(client), kinds: ['chipMine'] });
    const confirmed = ledger.keyRecords()[key]?.confirmed === true;
    report({ label, ok: confirmed, status: confirmed ? 'confirmed' : 'unknown', ...(confirmed ? { reason: '服务器已确认出发，占位结果下次核对' } : { error: '请求已发送，尚未确认出发；保留汽油与舰队占用' }) });
  } catch (error) {
    const rejected = error.prompt && error.request === REQUEST;
    if (rejected) ledger.cancel(ticket);
    report({ label, ok: false, status: rejected ? 'rejected' : 'unknown', error: error.message });
    fresh.rejected = rejected;
  }
  return fresh;
}

// 抢占输赢要等舰队到达后才知道，结果出来时补一条日志，每仗只写一次。
function reportFights(ledger, worldId, report) {
  if (!worldId) return;
  for (const [key, r] of Object.entries(recordsInWorld(ledger.keyRecords(), worldId))) {
    const d = r.details;
    if (d?.kind !== 'chipMine' || !d.attack || !d.power || d.reported || !(d.mined || d.returned)) continue;
    ledger.updateKeyDetails(key, { ...d, reported: true });
    const name = d.target.slice(d.target.indexOf(':') + 1);
    report({ label: '自动采矿 · ' + d.buildingId + (d.mined ? ' 打赢 ' : ' 打输给 ') + d.guild + ' ' + name + '（对方战力 ' + d.power + '，我方 ' + d.own + '）' + (d.mined ? '，已占到采集位' : ''), ok: true, status: 'confirmed' });
  }
}

async function retreatFleet(client, state, report) {
  const { buildingId, label } = state.retreat;
  // 先记录时间：结果不明时隔一段时间重新核对，不连续发送。
  if (!retreats.has(client)) retreats.set(client, new Map());
  retreats.get(client).set(buildingId, state.checkedAt);
  try {
    await client.sendWatch(RETREAT, { fleetId: buildingId }, { window: 600 });
    const own = await client.request('MyFleetsRequest', {}, 'MyFleetsResponse', 8000);
    const fleet = own.fleets?.find(f => f.buildingId === buildingId), left = !!fleet && (fleet.state === 2 || fleetAtHome(fleet));
    report({ label, ok: left, status: left ? 'confirmed' : 'unknown', ...(left ? { reason: '服务器已确认撤回' } : { error: '撤回请求已发送，尚未确认；稍后重新核对' }) });
  } catch (error) {
    report({ label, ok: false, status: error.prompt && error.request === RETREAT ? 'rejected' : 'unknown', error: error.message });
  }
  return state;
}

// 供设置页选择可抢占联盟：本盟不列出。
export async function readChipMineGuilds(client, config, player) {
  const own = exactAutomationId(player?.guildId), scenario = player?.scenarioId || 1;
  const { guilds } = await client.request('AllGuildAbstractionRequest', {}, 'AllGuildAbstractionResponse', 8000);
  if (!Array.isArray(guilds)) throw new Error('联盟列表未同步');
  const homes = rows(config, scenario + '_CityCfg'), forces = rows(config, scenario + '_WorldInitialForceCfg');
  const color = index => { const name = FORCE_COLORS[forces.find(f => f.id === index)?.forceColor]; return name ? '，' + name : ''; };
  return guilds.map(g => ({ id: exactAutomationId(g.id), name: g.name })).filter(g => g.id && guildIndex(g.id) > 0 && (!own || guildIndex(g.id) !== guildIndex(own)))
    .map(g => ({ value: g.id, label: (g.name || homes.find(c => c.guildIndex === guildIndex(g.id))?.name || '联盟') + '（' + guildIndex(g.id) + ' 号' + color(guildIndex(g.id)) + '）' }));
}
