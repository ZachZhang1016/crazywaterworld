// 总览“重点进度”：只整理挂机已经收到的回包，不发请求。推算只用服务器给的次数和时间，数据缺失就写“未同步”。
import { guildIndex, recordWins } from './chip-mine-auto.mjs';
import { mineAttacks, watchMineDefence } from './chip-mine-defence.mjs';
import { exactAutomationId } from './automation-policy.mjs';
import { displayMaterial } from './config.mjs';
import { normalize } from './worlds.mjs';

const NAMES = new Set(['ChipMineListResponse', 'ChipMineRewardResponse', 'MyFleetsResponse', 'WarDeclarationResponse', 'TreasureLootStatsResponse',
  'WeekInfoResponse', 'WeekOrderInfoResponse', 'AllItemResponse', 'OnWaterResponse', 'GameEffectResponse']);
const RAW = ['碎布', '木材', '海藻', '塑料', '鱼', '金属', '玻璃'];
// 与 chip-mine-auto.mjs 相同：每 15 分钟 1 次奖励，路程未知按 15 分钟，城战前另留 10 分钟。
const REWARD = 900, TRAVEL = 900, WAR_BUFFER = 600, LOW_FLEETS = 3;
const integer = (n, min = 0) => Number.isSafeInteger(n) && n >= min;
const rows = (config, name) => config?.tables?.[name]?.data ?? [];
const seen = new WeakMap();

export function watchFocus(client) {
  if (seen.has(client)) return seen.get(client);
  const data = new Map(); data.samples = []; data.defence = watchMineDefence(client); seen.set(client, data);
  client.on('login', () => { data.clear(); data.samples = []; });
  const sample = at => {
    const items = data.get('AllItemResponse')?.body.items; if (!Array.isArray(items) || at - (data.samples.at(-1)?.at ?? 0) < 60) return;
    data.samples = [...data.samples.filter(s => at - s.at <= 3600), { at, num: Object.fromEntries(RAW.map(id => [id, items.find(r => r.itemId === id)?.num ?? 0])) }];
  };
  client.on('message', ({ name, body }) => {
    const at = Math.floor((Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
    if (NAMES.has(name)) { data.set(name, { at, body: normalize(body) }); if (name === 'AllItemResponse') sample(at); return; }
    const merge = (target, list, key, id) => {
      const old = data.get(target); if (!old || !Array.isArray(old.body[list])) return;
      const map = new Map(old.body[list].map(row => [row[id], row]));
      for (const row of normalize(body)[key] ?? []) map.set(row[id], row);
      data.set(target, { at, body: { ...old.body, [list]: [...map.values()] } });
    };
    if (name === 'SCUpdateItem') merge('AllItemResponse', 'items', 'items', 'itemId'), sample(at);
    else if (name === 'SCMyFleetUpdate') merge('MyFleetsResponse', 'fleets', 'fleets', 'buildingId');
    else if (name === 'SCUpdateWaterBuilding') merge('OnWaterResponse', 'building', 'building', 'buildingId');
  });
  return data;
}

const dayOf = seconds => Math.floor((seconds + 28800) / 86400);
export function clockText(seconds, now) {
  const local = new Date((seconds + 28800) * 1000).toISOString(), time = local.slice(11, 16), days = dayOf(seconds) - dayOf(now);
  if (days === 1 && time === '00:00') return '今晚 24:00';
  return (days === 0 ? '' : days === 1 ? '明天 ' : local.slice(5, 10) + ' ') + time;
}
const fleetName = id => String(id).replace('远征船', ' 队');

const powerText = n => n >= 1e8 ? (n / 1e8).toFixed(1) + ' 亿' : n >= 1e4 ? Math.round(n / 1e4) + ' 万' : String(n);
// 今日抢占记录：每个对手只留最近一仗，最新的在前。
function fightLines(records, now) {
  const list = Object.values(records).map(r => r.details).filter(d => d?.kind === 'chipMine' && d.attack && d.target && dayOf(d.sentAt) === dayOf(now)).sort((a, b) => b.sentAt - a.sentAt);
  if (!list.length) return [];
  const result = d => d.mined ? '打赢，占到位' + (d.returned ? '，后来已离开' : '') : d.returned ? '打输' + (d.losses ? '（今日第 ' + (d.losses + 1) + ' 次输）' : '') : '在路上，等结果';
  return ['今日抢过 ' + list.length + ' 人，最近：', ...list.slice(0, 6).map(d => { const at = d.target.indexOf(':');
    return clockText(d.sentAt, now) + ' ' + fleetName(d.buildingId) + ' 打 ' + d.target.slice(at + 1) + '（' + (d.guild ?? d.target.slice(0, at) + ' 号联盟') + (d.power ? '，' + powerText(d.power) + '，我方 ' + powerText(d.own) : '') + '）：' + result(d); })];
}

// 采矿时被别人打的记录；战报还没读到时不下结论。
function attackedLines(list, records, now) {
  if (!list) return [];
  // 占位名单里对不上的，再看以前抢占过的同名对手。
  const known = new Map(Object.values(records).map(r => r.details).filter(d => d?.kind === 'chipMine' && d.target && d.guild).map(d => [d.target.slice(d.target.indexOf(':') + 1), d.guild]));
  list = list.map(a => ({ ...a, guild: a.guild ?? known.get(a.nickname) ?? null }));
  if (!list.length) return ['最近 7 天采矿没有被打'];
  return ['最近 7 天采矿被打 ' + list.length + ' 次，最近：', ...list.slice(0, 6).map(a => clockText(a.at, now) + ' ' + fleetName(a.fleet) + '在' + a.mine + ' 被 ' + (a.nickname ?? '未知对手')
    + ([a.guild, a.power && powerText(a.power), a.own && '我方 ' + powerText(a.own)].some(Boolean) ? '（' + [a.guild, a.power && powerText(a.power), a.own && '我方 ' + powerText(a.own)].filter(Boolean).join('，') + '）' : '') + ' 打：' + (a.win ? '守住了' : '没守住，矿位被抢'))];
}

// 本赛季抢占赢过的人；优先联盟照常打，不受“留到最后”限制。
function wonLines(records, guildIds, worldId) {
  const preferred = new Set(guildIds.map(guildIndex)), won = new Map();
  for (const [key, r] of Object.entries(records)) if (!(worldId && key.startsWith('chip-mine:') && key.split(':')[1] !== String(worldId)) && r.details?.kind === 'chipMine' && r.details.target && recordWins(r)) won.set(r.details.target, (won.get(r.details.target) ?? 0) + recordWins(r));
  const names = keep => [...won].filter(([target]) => preferred.has(parseInt(target, 10)) === keep).sort((a, b) => b[1] - a[1]).map(([target, n]) => target.slice(target.indexOf(':') + 1) + (n > 1 ? ' ×' + n : ''));
  const text = list => list.slice(0, 12).join('、') + (list.length > 12 ? ' 等 ' + list.length + ' 人' : '');
  const last = names(false), always = names(true);
  return [last.length && '本赛季赢过，别人都打不过才再打：' + text(last), always.length && '本赛季赢过的优先联盟，照常打：' + text(always)].filter(Boolean);
}

export function focusProgress(data, { settings, config, player, usage = { counters: {} }, records = {}, now }) {
  if (!data || !settings) return [];
  const get = name => data.get(name)?.body, out = [];
  const fleets = get('MyFleetsResponse')?.fleets, war = get('WarDeclarationResponse');
  let own = null; try { own = Number(BigInt(exactAutomationId(player?.guildId)) % 1000n); } catch { /* 联盟未同步 */ }
  const warKnown = integer(war?.startTime, 1) && integer(war?.endTime, 1);
  const warToday = warKnown && own && (war.declarations ?? []).some(d => [d.attackGuildIdx, d.defenceGuildIdx].includes(own)) && now < war.endTime;
  const push = (key, title, value, percent, lines, state = '') => out.push({ key, title, value, percent, lines: lines.filter(Boolean), state,
    at: Math.min(...{ mine: ['ChipMineRewardResponse'], cargo: ['TreasureLootStatsResponse'], war: ['MyFleetsResponse'], merchant: ['WeekOrderInfoResponse'], raw: ['AllItemResponse'] }[key].map(n => data.get(n)?.at ?? 0)) || null });

  if (settings.chipMine.enabled) {
    const attacked = mineAttacks(data.defence);
    const reward = get('ChipMineRewardResponse')?.rewardInfo, mines = get('ChipMineListResponse')?.chipMines;
    const used = reward?.myRewardTimes, max = reward?.maxRewardTimes, resetAt = reward?.rewardResetTime;
    if (!integer(used) || !integer(max, 1) || !integer(resetAt) || resetAt <= now || !Array.isArray(fleets) || !Array.isArray(mines)) push('mine', '采矿', '未同步', null, ['等待挂机下一次检查硅矿', ...attackedLines(attacked, records, now), ...fightLines(records, now)]);
    else {
      const color = new Map(mines.map(m => [m.gridId, m.color])), label = { 3: '低矿', 4: '中矿', 5: '高矿' };
      const lowGrid = mines.find(m => m.color === 3)?.gridId, need = Math.max(0, max - used);
      const travel = grid => Math.max(0, ...Object.values(records).filter(r => r.details?.kind === 'chipMine' && r.details.grid === grid && integer(r.details.travel, 1)).map(r => r.details.travel)) || TRAVEL;
      const recalled = id => warToday && settings.chipMine.recallBeforeWar && settings.cityWar.enabled && settings.cityWar.fleetIds.includes(id);
      const active = fleets.filter(f => f.state === 5 && color.has(f.curGridIdx));
      const until = f => recalled(f.buildingId) ? Math.min(resetAt, war.startTime - travel(f.curGridIdx) - WAR_BUFFER) : resetAt;
      const ticks = active.flatMap(f => {
        const list = []; for (let t = Math.max(f.chipWar?.rewardTs || now + REWARD, now); t <= until(f); t += REWARD) list.push(t);
        return list;
      }).sort((a, b) => a - b);
      const lines = [], where = active.map(f => fleetName(f.buildingId) + '在' + label[color.get(f.curGridIdx)]).join('、');
      let state = '';
      if (!need) { lines.push('本期已吃满，' + clockText(resetAt, now) + ' 重置'); state = 'done'; }
      else {
        lines.push(active.length ? where + '，还差 ' + need + ' 次，' + clockText(resetAt, now) + ' 重置' : '现在没有舰队在采，还差 ' + need + ' 次，' + clockText(resetAt, now) + ' 重置');
        if (ticks.length >= need) lines.push('照现在这样，预计 ' + clockText(ticks[need - 1], now) + ' 吃满');
        else {
          state = 'warn';
          lines.push('照现在这样' + (warToday && active.some(f => recalled(f.buildingId)) ? '，到城战撤回前' : '，到重置前') + '只能再吃 ' + ticks.length + ' 次，还差 ' + (need - ticks.length) + ' 次');
        }
        // 低矿不限位置：从某一刻派出 k 支，扣掉路程和城战时段后还能吃几次。
        const usable = fleets.filter(f => f.durability > 0 && (!settings.chipMine.fleetIds.length || settings.chipMine.fleetIds.includes(f.buildingId))).slice(0, LOW_FLEETS);
        const lowTravel = travel(lowGrid), gained = start => usable.reduce((sum, f) => {
          const cut = recalled(f.buildingId) ? war.startTime - lowTravel - WAR_BUFFER : resetAt, begin = start + lowTravel;
          const end = recalled(f.buildingId) && start < war.startTime ? Math.min(cut, resetAt) : resetAt;
          return sum + Math.max(0, Math.floor((end - begin) / REWARD));
        }, 0);
        if (lowGrid && usable.length) {
          const latest = (from, to) => { for (let t = to; t >= from; t -= 60) if (gained(t) >= need) return t; return null; };
          const before = latest(now, warToday && settings.chipMine.recallBeforeWar ? war.startTime - 60 : resetAt);
          const after = warToday && settings.chipMine.recallBeforeWar ? latest(Math.max(now, war.endTime), resetAt) : null;
          const times = warToday && settings.chipMine.recallBeforeWar
            ? [before && '城战前最迟 ' + clockText(before, now), after && '城战后最迟 ' + clockText(after, now)].filter(Boolean).join('，') : before && '最迟 ' + clockText(before, now);
          lines.push(times ? '改去低矿还来得及：' + usable.length + ' 支一起去，' + times + ' 出发，能吃满' : '改去低矿也来不及吃满：现在 ' + usable.length + ' 支都去，约能再吃 ' + gained(now) + ' 次');
          if (!times) state = 'warn';
        }
      }
      lines.push(...attackedLines(attacked, records, now), ...fightLines(records, now), ...wonLines(records, settings.chipMine.guildIds, exactAutomationId(player?.worldId)));
      push('mine', '采矿（本期）', used + '/' + max + ' 次', used / max, lines, state);
    }
  }

  if (settings.treasure.enabled) {
    const stats = get('TreasureLootStatsResponse'), limit = rows(config, 'TreasureLootParamCfg').find(r => r.paramName === '每日宝藏奖励次数')?.paramValue, used = stats?.todayRewardTimes;
    const synced = integer(used) && integer(limit, 1) && dayOf(data.get('TreasureLootStatsResponse').at) === dayOf(now);
    if (!synced) push('cargo', '货轮（今日）', '未同步', null, ['等待挂机下一次检查货轮']);
    else push('cargo', '货轮（今日）', used + '/' + limit + ' 次', Math.min(1, used / limit), [
      used >= limit ? '今日奖励已领满' : '还差 ' + (limit - used) + ' 次',
      integer(stats.nextRefreshTime) && stats.nextRefreshTime > now && used < limit ? '下一批货轮 ' + clockText(stats.nextRefreshTime, now) : '',
      '工具今日已派 ' + (usage.counters.treasureDispatches ?? 0) + ' 次',
    ], used >= limit ? 'done' : '');
  }

  if (settings.cityWar.enabled) {
    const vip = rows(config, 'VipLevelCfg').find(r => r.level === player?.vip?.vipLevel)?.effects?.find(e => e[0] === '每日城战委任次数')?.[1];
    const value = !warKnown ? '未同步' : now < war.startTime ? clockText(war.startTime, now) + ' 开始' : now < war.endTime ? '进行中' : '今日已结束';
    const list = (Array.isArray(fleets) ? fleets : []).filter(f => settings.cityWar.fleetIds.includes(f.buildingId)).map(f => fleetName(f.buildingId) + ' ' +
      (integer(f.autoFight?.todayTimes) ? f.autoFight.todayTimes + '/' + (vip ?? '?') + (f.autoFight.isOn ? '' : '（委任未开）') : '（委任未读到，请在游戏里看一眼）'));
    push('war', '城战', value, null, [
      warKnown && now < war.endTime ? (warToday ? '本联盟今天有宣战' : '本联盟今天没有宣战') + '，' + clockText(war.endTime, now) + ' 结束' : '',
      list.length ? '自动委任：' + list.join('、') : '', '委任用完后工具已接着派 ' + (usage.counters.cityWarDispatches ?? 0) + ' 次',
    ], warKnown && war.startTime <= now && now < war.endTime ? 'live' : '');
  }

  const bag = get('AllItemResponse')?.items, have = id => Array.isArray(bag) ? bag.filter(r => r.itemId === id).reduce((n, r) => n + (r.num || 0), 0) : null;
  const water = get('OnWaterResponse')?.building;
  const week = get('WeekInfoResponse')?.activityTime?.find(r => r.type === 5 && r.startTime <= now && now < r.endTime);
  if (week) {
    const order = get('WeekOrderInfoResponse'), total = rows(config, 'WeekOrderRwdCfg').filter(r => r.periodId === week.period && r.rwdId > 0).length, done = order?.gotRwdId?.length ?? 0;
    if (!order || !total) push('merchant', '不差钱商人（本期）', '未同步', null, ['等待挂机下一次检查订单']);
    else {
      const name = id => displayMaterial(config, id), lines = [];
      if (done >= total || order.isGotFinal) lines.push(order.isGotFinal ? '全部完成，大奖已领' : '全部完成，等待领取大奖');
      else {
        const missing = bag ? (order.order ?? []).filter(r => have(r.id) < r.num) : null;
        lines.push(missing === null ? '仓库未同步' : missing.length ? '这一单还缺 ' + missing.map(r => name(r.id) + ' ' + (r.num - have(r.id)) + ' 个').join('、') : settings.schedule?.weekOrderSubmit ? '这一单材料已齐，等待自动交单' : '这一单材料已齐，自动交单未开');
        for (const { id } of missing ?? []) {
          const crop = rows(config, 'FarmlandPlantCfg').find(r => r.id === id), recipe = rows(config, 'BuildingProduceCfg').find(r => r.itemId === (crop?.material?.[0] ?? id));
          const plot = (water ?? []).filter(b => b.farm?.productId === id).map(b => b.farm.ripeTime).filter(t => integer(t, 1)).sort((a, b) => a - b)[0];
          const jobs = (water ?? []).flatMap(b => b.factory?.factoryQ ?? []).filter(j => j.productId === recipe?.itemId);
          const seed = crop && have(crop.material[0]) >= crop.material[1];
          if (plot) lines.push(name(id) + (plot > now ? '已种下，' + clockText(plot, now) + ' 成熟' : '已成熟，等待收割'));
          else if (jobs.length) lines.push(name(recipe.itemId) + '正在制作' + (jobs[0].finishTime > now ? '，' + clockText(jobs[0].finishTime, now) + ' 完成' : ''));
          else if (seed) lines.push(name(crop.material[0]) + '已有，等待播种');
          else if (recipe) lines.push('正在攒' + name(recipe.itemId) + '的原料：' + (recipe.costItem ?? []).map(([item, n]) => name(item) + ' ' + Math.min(have(item), n) + '/' + n).join('、'));
        }
      }
      lines.push('本期 ' + clockText(week.endTime, now) + ' 结束');
      push('merchant', '不差钱商人（本期）', done + '/' + total + ' 单', done / total, lines, done >= total ? 'done' : '');
    }
  }

  if (bag) {
    // 与钓鱼相同，以服务器给出的单种原料上限为准。
    const cap = get('GameEffectResponse')?.effects?.find(e => e.id === 16)?.value;
    if (cap > 0) {
      const name = id => displayMaterial(config, id), list = RAW.map(id => ({ id, name: name(id), num: have(id) })).sort((a, b) => a.num - b.num), low = list.filter(r => r.num < Math.min(25000, cap));
      // 用挂机期间的实际增减估算，工厂用料已算在内。
      const first = data.samples?.[0], span = first ? now - first.at : 0, trend = [];
      for (const row of list.filter(r => r.num < cap * 0.95)) {
        if (span < 600) { trend.push(row.name + '：正在统计增减速度'); continue; }
        const gain = row.num - first.num[row.id], minutes = Math.round(span / 60);
        trend.push(row.name + '：近 ' + minutes + ' 分钟' + (gain > 0 ? '净增 ' + gain + '，照此约 ' + clockText(now + Math.ceil((cap - row.num) * span / gain), now) + ' 满' : gain < 0 ? '净减 ' + -gain + '，工厂用得比补得快' : '没有变化'));
      }
      const dive = list.filter(r => ['金属', '玻璃'].includes(r.id) && r.num < cap * 0.95).map(r => r.name);
      if (dive.length) trend.push(dive.join('、') + '主要靠潜水船补，每轮捞一次，同时工厂在用');
      push('raw', '基础原料', low.length ? low.length + ' 种不到 2.5 万' : '都在 2.5 万以上', null, [list.map(r => r.name + ' ' + r.num).join('、'), '每种上限 ' + cap, ...trend], low.length ? '' : 'done');
    }
  }
  return out;
}

// 舰队、工厂和农田此刻的状态。
export function currentWork(data, { settings, config, mineReason = '', running = true, now }) {
  const get = name => data?.get(name)?.body, lines = [], fleets = get('MyFleetsResponse')?.fleets, water = get('OnWaterResponse')?.building;
  const mine = new Map((get('ChipMineListResponse')?.chipMines ?? []).map(m => [m.gridId, { 3: '低矿', 4: '中矿', 5: '高矿' }[m.color] ?? '硅矿']));
  const reward = get('ChipMineRewardResponse')?.rewardInfo, name = id => displayMaterial(config, id);
  for (const f of Array.isArray(fleets) ? [...fleets].sort((a, b) => a.buildingId.localeCompare(b.buildingId)) : []) {
    const moving = f.state === 2, grid = moving ? f.targetGridIdx : f.curGridIdx;
    let text;
    if (f.treasureLootUid > 0) text = moving ? '前往货轮' : '在货轮上';
    else if (moving) text = mine.has(grid) ? '前往' + mine.get(grid) : mine.has(f.startGridIdx) ? '从' + mine.get(f.startGridIdx) + '返回' : '行军中';
    else if (f.state === 5 && mine.has(grid)) text = '在' + mine.get(grid) + '采集' + (f.chipWar?.rewardTs > now ? '，下次出奖 ' + clockText(f.chipWar.rewardTs, now) : '');
    else if (f.state === 5) text = '排队中';
    else if (f.state === 1 && !(grid > 0)) {
      const waiting = settings?.chipMine.enabled && integer(reward?.maxRewardTimes, 1) && mineReason ? '（采矿：' + mineReason.split('；')[0] + '）' : '';
      text = f.durability > 0 ? '在家待命' + (running ? waiting : '（挂机没有运行，不会派出）') : '在家，等待维修';
    } else text = f.state === 1 ? '驻守在外' : '执行任务中';
    if (moving && f.moveEndTs > now) text += '，' + clockText(f.moveEndTs, now) + ' 到';
    lines.push({ title: '舰队 ' + fleetName(f.buildingId), text });
  }
  if (Array.isArray(water)) {
    const types = rows(config, 'BuildingCfg'), label = id => { const type = types.filter(r => id.endsWith(r.buildingType)).sort((a, b) => b.buildingType.length - a.buildingType.length)[0]; return type?.name || id.replace(/^\d+/, ''); };
    const busy = water.filter(b => b.factory?.factoryQ?.length).map(b => {
      const count = new Map(); for (const job of b.factory.factoryQ) count.set(job.productId, (count.get(job.productId) ?? 0) + 1);
      return label(b.buildingId) + '在做' + [...count].map(([id, n]) => name(id) + (n > 1 ? ' ×' + n : '')).join('、');
    });
    const total = water.filter(b => b.factory && b.level > 0).length;
    if (total) lines.push({ title: '工厂', text: busy.length ? busy.slice(0, 6).join('；') + (busy.length > 6 ? '；等 ' + busy.length + ' 家' : '') + '；其余 ' + (total - busy.length) + ' 家没有在产' : '目前没有工厂在产' });
    const plots = water.filter(b => b.level > 0 && /农田$/.test(b.buildingId)), crops = new Map();
    for (const b of plots) if (b.farm?.productId) { const row = crops.get(b.farm.productId) ?? { n: 0, at: Infinity }; row.n++; row.at = Math.min(row.at, b.farm.ripeTime || Infinity); crops.set(b.farm.productId, row); }
    if (plots.length) lines.push({ title: '农田', text: [...[...crops].map(([id, r]) => name(id) + ' ' + r.n + ' 块' + (Number.isFinite(r.at) ? (r.at > now ? '，最早 ' + clockText(r.at, now) + ' 成熟' : '，已有成熟') : '')), '空闲 ' + (plots.length - [...crops.values()].reduce((n, r) => n + r.n, 0)) + ' 块'].join('；') });
  }
  return lines;
}
