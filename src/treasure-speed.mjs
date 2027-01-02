// 前往万吨货轮途中的钻石加速：只在货轮已由本联盟占领时使用，每次让行军速度翻倍。
import { toNumber } from './client.mjs';
import { exactAutomationId } from './automation-policy.mjs';

const MIN_SECONDS = 20;
const serverNow = client => Math.floor((Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
const fleetNumber = id => /^([1-9]\d*)远征船$/.exec(id ?? '')?.[1];
const PREFIX = 'treasure-speed:';

export const treasureSpeedEnabled = settings => settings?.treasure?.enabled === true && settings.treasure.speedUpOwned === true;

export async function runTreasureSpeed(client, protocol, config, player, { getSettings, ledger, enabled = () => true, onStep } = {}) {
  const active = () => enabled() && client.connected && treasureSpeedEnabled(getSettings());
  if (!active()) return { results: [], reason: '' };
  const cost = config?.tables?.WorldParamCfg?.data?.find(row => row.paramName === '行军加速消耗')?.paramValue;
  if (!Number.isSafeInteger(cost) || cost < 1) return { results: [], reason: '行军加速费用未确认' };
  const readFleets = async () => {
    const reply = await client.request('MyFleetsRequest', {}, 'MyFleetsResponse', 8000);
    if (!Array.isArray(reply?.fleets)) throw new Error('舰队状态未同步');
    return reply.fleets;
  };
  const worldId = exactAutomationId(player?.worldId), guildId = exactAutomationId(player?.guildId);
  const guildIdx = guildId ? Number(BigInt(guildId) % 1000n) : 0;
  if (!worldId || !guildIdx) return { results: [], reason: '联盟或区服未确认' };
  const results = [];
  const fleets = await readFleets();
  for (const [key, record] of Object.entries(ledger.keyRecords())) {
    if (!key.startsWith(PREFIX + worldId + ':')) continue;
    const fleet = fleets.find(row => fleetNumber(row.buildingId) === String(record.details?.fleet));
    const sameTrip = fleet?.state === 2 && fleet.treasureLootUid === record.details?.uid;
    // 到港、换目标或到达时间已提前，说明请求已有结果；按已花费登记。
    if (!record.confirmed && (!sameTrip || fleet.moveEndTs < record.details.endTs)) ledger.resolveKey(key, true);
    if (!sameTrip && ledger.keyRecords()[key]?.confirmed) ledger.releaseCompletedKey(key);
  }
  for (const id of getSettings().treasure.fleetIds) {
    if (!active()) break;
    const settings = getSettings(), p = settings.treasure, fleet = fleets.find(row => row.buildingId === id);
    if (fleet?.state !== 2 || !(fleet.treasureLootUid > 0) || !(fleet.moveEndTs - serverNow(client) >= MIN_SECONDS)) continue;
    const step = { kind: 'treasureSpeed', request: 'SpeedUpFleetRequest', label: '远征舰队 ' + fleetNumber(id) + ' 队前往本盟万吨货轮，行军加速', costs: [{ id: 'RUBY', num: cost }] };
    const skip = reason => { const entry = { step, skipped: true, reason }; results.push(entry); onStep?.(entry); };
    const uid = fleet.treasureLootUid, trip = PREFIX + worldId + ':' + uid + ':' + fleetNumber(id) + ':';
    const used = Object.entries(ledger.keyRecords()).filter(([key]) => key.startsWith(trip));
    if (used.length >= p.speedUpPerTrip || used.some(([, record]) => !record.confirmed)) continue;
    const list = await client.request('TreasureLootListRequest', {}, 'TreasureLootListResponse', 8000);
    const target = list?.treasure?.find(row => row.uid === uid);
    if (!target || target.color !== protocol?.Color?.ORANGE || target.ownerGuildIdx !== guildIdx) continue;
    if (!settings.resources.allowDiamonds) { skip('钻石消耗总开关已关闭'); continue; }
    const assets = await client.request('AllResourceRequest', {}, 'AllResourceResponse');
    const entry = (assets?.list ?? []).find(row => row.res === protocol.Resource?.RUBY);
    const ruby = entry ? toNumber(entry.amount) : NaN;
    if (!Number.isSafeInteger(ruby) || ruby - (ledger.pendingCounters().diamonds ?? 0) - cost < settings.resources.diamondThreshold) { skip('钻石不足或会低于保留量'); continue; }
    if (!protocol?.SpeedUpFleetRequest) throw new Error('当前协议不支持行军加速');
    if (!active() || settings !== getSettings()) break;
    let ticket;
    try {
      ticket = ledger.reserve({ diamonds: cost, treasureSpeedDiamonds: cost },
        { diamonds: settings.resources.diamondDailyLimit, treasureSpeedDiamonds: p.speedUpDailyDiamonds }, {},
        { uniqueKey: trip + fleet.moveEndTs, details: { kind: 'treasureSpeed', fleet: fleetNumber(id), uid, endTs: fleet.moveEndTs } });
    } catch (error) { skip(error.message); continue; }
    let result;
    try {
      await client.sendWatch(step.request, { buildingId: id }, { window: 600 });
      const after = (await readFleets().catch(() => null))?.find(row => row.buildingId === id);
      if (after && (after.state !== 2 || after.moveEndTs < fleet.moveEndTs)) {
        ledger.confirm(ticket);
        result = { step, ok: true, status: 'confirmed', note: after.state === 2 ? '剩余 ' + Math.max(0, after.moveEndTs - serverNow(client)) + ' 秒' : '已到达' };
      } else result = { step, ok: true, sent: true, status: 'unknown', note: '已发送，等待到达时间更新，不重复加速' };
    } catch (error) {
      if (error.prompt) { ledger.cancel(ticket); result = { step, ok: false, status: 'rejected', error: '服务器拒绝行军加速：' + error.message }; }
      else result = { step, ok: false, status: 'unknown', error: '加速结果未知，保留钻石预算：' + error.message };
    }
    results.push(result); onStep?.(result);
  }
  return { results, reason: '' };
}
