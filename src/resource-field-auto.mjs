// 资源田补占：只占本盟城池内尚未归自己的田，补满空位；从不放弃已有的田。
import { exactAutomationId } from './automation-policy.mjs';
import { pendingPetrol } from './dispatch-preview.mjs';
import { dispatchReservationReason, fleetRecordReason } from './fleet-availability.mjs';
import { fleetAtHome, recordsInWorld, settleFleetSnapshot } from './fleet-settlement.mjs';
import { resourceFieldRows } from './resource-fields.mjs';
import { loadMapAsset } from './world.mjs';
import { normalize } from './worlds.mjs';

export const RESOURCE_FIELD_TYPES = [['种子', '种子'], ['汽油', '汽油'], ['公会科技点', '科技点']];
const REQUEST = 'ChallengeResFieldRequest';
const RETRY_SECONDS = 1800;
// 客户端 WorldDefines.fixResFieldGridIdx：第 10 赛季这些格子是同一块田的别名，不能重复计算。
const SEASON_10_ALIASES = new Map([[388622, 389029], [174664, 174256], [175072, 174256]]);
const integer = (n, min = 0) => Number.isSafeInteger(n) && n >= min;
const rows = (config, name) => config?.tables?.[name]?.data ?? [];
const serverNow = client => Math.floor((Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
const recordKey = (worldId, grid) => 'res-field:' + worldId + ':' + grid;
const guildIndex = id => Number(BigInt(id) % 1000n);

export async function readResourceFields(client, config, player, settings, ledger, { mapLoader = loadMapAsset, reservedFleetIds = [] } = {}) {
  const worldId = exactAutomationId(player?.worldId), guildId = exactAutomationId(player?.guildId);
  const state = { checkedAt: serverNow(client), worldId, guildId, owned: null, max: null, open: 0, candidates: [], fleets: [], fuel: null, cost: null, reason: '', notes: [] };
  const stop = reason => { state.reason = reason; return state; };
  const required = rows(config, 'ModuleOpenCfg').find(r => r.moduleId === '世界')?.playerLevel;
  if (!required || !(player?.level >= required)) return stop('尚未确认世界玩法开放');
  if (!worldId || !guildId || guildIndex(guildId) === 0) return stop('请先加入联盟，资源田只能占本盟城池内的');
  const get = name => client.request(name + 'Request', {}, name + 'Response', 8000);
  const [map, info, world, own, water, bag, guilds, merge] = await Promise.all([
    mapLoader(player.scenarioId || 1), get('MyResFields'), client.request('WorldInfoRequest', { screenCenter: { x: 0, y: 0 } }, 'WorldInfoResponse', 8000),
    get('MyFleets'), get('OnWater'), get('AllItem'), get('AllGuildAbstraction'), get('UniteWorldsPlan')]);
  if (![info?.info?.fields, world?.cities, own?.fleets, water?.building, bag?.items, guilds?.guilds].every(Array.isArray)) return stop('资源田、城池、舰队或库存未完整同步');
  const day = seconds => Math.floor((seconds + 28800) / 86400);
  if (!merge || (merge.matchMaking || (merge.worldIds?.length && merge.executeTs > 0)) &&
      (state.checkedAt >= (merge.executeTs ?? 0) - 3600 || day(state.checkedAt) === day(merge.executeTs))) return stop('合服匹配或执行期间暂停占田');
  if (!map?.fieldAt) return stop('世界地图未读取，无法确认资源田位置');

  const season = Number(BigInt(worldId) / 1000000n % 1000n), fix = grid => season === 10 ? SEASON_10_ALIASES.get(grid) ?? grid : grid;
  const ownIndex = guildIndex(guildId);
  const cities = new Set(world.cities.filter(c => c.guildIdx === ownIndex).map(c => c.id));
  state.owned = new Set(info.info.fields.map(f => fix(f.gridIdx)));
  state.max = info.info.maxNum;
  if (!integer(state.max, 1)) return stop('资源田数量上限未同步');
  const outside = info.info.fields.filter(f => !cities.has(f.cityId)).length;
  if (outside) state.notes.push(outside + ' 块已占资源田所在城目前不属于本盟，仍占用名额；是否放弃请在游戏内决定');

  settleFleetSnapshot(ledger, { worldId, fleets: own.fleets, now: state.checkedAt, kinds: ['resField'] });
  const records = Object.entries(recordsInWorld(ledger.keyRecords(), worldId)).filter(([, r]) => r.details?.kind === 'resField');
  // 已派出但尚未占到的舰队也占一个名额，避免多派。
  const traveling = records.filter(([, r]) => !state.owned.has(r.details.grid) && r.details.returned !== true).length;
  state.open = Math.max(0, state.max - state.owned.size - traveling);
  state.traveling = traveling;

  const p = settings.resourceField, fields = [];
  for (let grid = 0; grid < map.width * map.height; grid++) {
    const at = map.fieldAt(grid);
    if (!at || !cities.has(at.cityId) || fix(grid) !== grid || state.owned.has(grid)) continue;
    const record = records.find(([, r]) => r.details.grid === grid)?.[1];
    if (record && (record.details.returned !== true || state.checkedAt - record.details.sentAt < RETRY_SECONDS)) continue;
    fields.push({ gridIdx: grid, cityId: at.cityId, type: at.resType });
  }
  const typeRows = rows(config, (player.scenarioId || 1) + '_ResFieldTypeCfg').filter(r => r.season === season);
  const cityRows = rows(config, (player.scenarioId || 1) + '_CityCfg');
  state.candidates = resourceFieldRows(config, player, { fields }, guilds.guilds).map((row, i) => {
    const home = cityRows.find(c => c.id === fields[i].cityId)?.guildIndex > 0;
    // 联盟主城的守卫强度固定按 1 级计算，与客户端推荐战力一致。
    const power = typeRows.find(r => r.type === fields[i].type && r.level === (home ? 1 : row.level))?.suggestPower;
    return { ...row, power };
  }).filter(row => p.types.includes(row.resourceId) && integer(row.perHour, 1) && integer(row.power, 1))
    .sort((a, b) => b.perHour - a.perHour || p.types.indexOf(a.resourceId) - p.types.indexOf(b.resourceId) || a.power - b.power || a.grid - b.grid);

  const items = normalize(bag).items.filter(r => r.itemId === '汽油');
  state.fuel = items.every(r => integer(r.num)) ? items.reduce((n, r) => n + r.num, 0) : null;
  state.cost = rows(config, 'WorldParamCfg').find(r => r.paramName === '资源地消耗汽油')?.paramValue;
  state.fleets = own.fleets.map(f => {
    const power = Number(exactAutomationId(f.power));
    const reason = (p.fleetIds.length && !p.fleetIds.includes(f.buildingId) ? '未选择此舰队' : '')
      || fleetRecordReason(ledger.keyRecords(), f.buildingId, worldId)
      || (reservedFleetIds.includes(f.buildingId) ? '城战时段预留' : dispatchReservationReason(client, settings, 'resourceField', f.buildingId))
      || (!/^[1-9]\d*远征船$/.test(f.buildingId) ? '舰队编号未确认'
        : !fleetAtHome(f) ? '舰队正在执行其他任务'
          : !(f.durability > 0) ? '耐久为 0，需先维修'
            : !integer(power, 1) ? '舰队战力未同步'
              : !water.building.some(b => b.buildingId === f.buildingId && b.level > 0 && b.fleet?.formation?.heroPositions?.some(h => h.heroId)) ? '缺少已保存的编队' : '');
    return { buildingId: f.buildingId, power, reason };
  });
  if (!state.open) return stop(traveling ? '剩余名额已有舰队前往，等待占领结果' : '资源田已占满 ' + state.owned.size + '/' + state.max);
  if (!state.candidates.length) return stop('已占 ' + state.owned.size + '/' + state.max + '，本盟城池内暂无符合所选类型的空余目标');
  if (!integer(state.fuel) || !integer(state.cost, 1)) return stop('占田汽油消耗未确认');
  if (state.fuel - pendingPetrol(ledger) - state.cost < p.petrolReserve) return stop('出征后汽油不足保留量');
  const idle = state.fleets.filter(f => !f.reason);
  if (!idle.length) return stop('已占 ' + state.owned.size + '/' + state.max + '，没有空闲且符合条件的舰队');
  // 取产量最高且有舰队打得过的田；用够强的舰队里最弱的一支，强队留给其他任务。
  for (const target of state.candidates) {
    const fleet = idle.filter(f => f.power >= target.power).sort((a, b) => a.power - b.power)[0];
    if (fleet) { state.next = { target, buildingId: fleet.buildingId, label: '资源田补占 · ' + fleet.buildingId + ' 前往 ' + target.cityName + ' ' + (target.level ?? '?') + ' 级' + target.name + '（' + target.product + '）' }; break; }
  }
  if (!state.next) return stop('空闲舰队战力低于可占资源田的推荐战力');
  return state;
}

export async function runResourceFields(client, config, player, { getSettings, ledger, enabled = () => true, report, mapLoader, canUseFleet = () => true, reservedFleetIds = () => [] }) {
  const on = () => enabled() && client.connected !== false && getSettings()?.resourceField.enabled;
  if (!on()) return null;
  const settings = getSettings(), read = () => readResourceFields(client, config, player, getSettings(), ledger, { mapLoader, reservedFleetIds: reservedFleetIds() });
  const state = await read();
  if (state.reason) return state;
  const fresh = await read();
  if (!on() || settings !== getSettings()) return fresh;
  const { target, buildingId, label } = fresh.next ?? {};
  if (fresh.reason || target.grid !== state.next.target.grid || buildingId !== state.next.buildingId) {
    fresh.reason ||= '出征前资源田或舰队状态已变化，下次重新核对';
    return fresh;
  }
  if (!canUseFleet(buildingId) || exactAutomationId(player.guildId) !== fresh.guildId || exactAutomationId(player.worldId) !== fresh.worldId) {
    fresh.reason = '舰队预留或账号状态已变化，下次重新核对';
    return fresh;
  }
  const key = recordKey(fresh.worldId, target.grid);
  if (ledger.hasKey(key)) ledger.releaseCompletedKey(key);
  const ticket = ledger.reserve({ resourceFieldPetrol: fresh.cost }, {}, {}, { uniqueKey: key, details: { kind: 'resField', buildingId, grid: target.grid, sentAt: fresh.checkedAt } });
  try {
    await client.sendWatch(REQUEST, { resFieldGridIdx: target.grid, fleetBuildingIds: [buildingId] }, { window: 600 });
    const own = await client.request('MyFleetsRequest', {}, 'MyFleetsResponse', 8000);
    settleFleetSnapshot(ledger, { worldId: fresh.worldId, fleets: own.fleets, now: serverNow(client), kinds: ['resField'] });
    const confirmed = ledger.keyRecords()[key]?.confirmed === true;
    report({ label, ok: confirmed, status: confirmed ? 'confirmed' : 'unknown', ...(confirmed ? { reason: '服务器已确认出发，占领结果下次核对' } : { error: '请求已发送，尚未确认出发；保留汽油与舰队占用' }) });
  } catch (error) {
    const rejected = error.prompt && error.request === REQUEST;
    if (rejected) ledger.cancel(ticket);
    report({ label, ok: false, status: rejected ? 'rejected' : 'unknown', error: error.message });
    fresh.rejected = rejected;
  }
  return fresh;
}
