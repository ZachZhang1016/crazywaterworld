import { displayMaterial } from './config.mjs';
import { toNumber } from './client.mjs';
import { uidText } from './hero-equipment.mjs';
import { beijingDay } from './automation-settings.mjs';
import { beginOrderMaterialSpend, acknowledgeOrderMaterialSpend, cancelOrderMaterialSpend, readOrderReservedStock } from './order-reservations.mjs';

const key = 'guildAidHelp';
const label = '联盟互助';
const MERIT = '功勋';
export const maxAidHelpsPerRound = 30;
const busy = new WeakSet();
// 当天功勋已经打折的账号；游戏每天前 50 次给足额，之后 25%、5%，超过 200 次没有。
const reducedDays = new Map();
const rows = (config, name) => config?.tables?.[name]?.data ?? [];

// 作物、种子，以及配方里（含多级半成品）用到作物的材料。
export function needsSeed(config, id, seen = new Set()) {
  if (seen.has(id)) return false;
  seen.add(id);
  if (rows(config, 'FarmlandPlantCfg').some(crop => crop.id === id || crop.material?.[0] === id)) return true;
  const recipe = rows(config, 'BuildingProduceCfg').find(row => row.itemId === id);
  return (recipe?.costItem ?? []).some(([material]) => needsSeed(config, material, seen));
}

// 互助功勋没有单独的配置：多数材料与联盟订单同值；金锭等不在订单里的按居民订单经验折算（金锭实得 415）。
export function aidMerit(config, id) {
  const order = rows(config, 'GuildOrderCfg').find(row => row.itemId === id)?.reward;
  if (order?.[0] === MERIT && order[1] > 0) return order[1];
  const exp = rows(config, 'WorkerOrderCfg').find(row => row.itemId === id)?.reward?.find(([name]) => name === 'EXP')?.[1];
  return exp > 0 ? Math.floor(exp / 0.6 / 5) * 5 : null;
}

export function aidAllowed(config, id, options = {}) {
  if (options.skipItems?.includes(id)) return false;
  if (options.skipSeedMaterials && needsSeed(config, id)) return false;
  return !(options.minMerit > 0) || (aidMerit(config, id) ?? 0) >= options.minMerit;
}

// 只用预留之外的余量；功勋高的优先，同样功勋先帮快过期的。
export function planGuildAid(asks, available, me, now, limit = 1, { allowed = () => true, merit = () => 0 } = {}) {
  const left = new Map(available);
  const picked = [];
  const sorted = [...asks].sort((a, b) => (merit(b.reqItemId) ?? 0) - (merit(a.reqItemId) ?? 0) || a.endTime - b.endTime);
  for (const ask of sorted) {
    if (picked.length >= limit) break;
    if (!ask?.reqItemId || !(ask.endTime >= now) || uidText(ask.asker?.playerId) === me || !allowed(ask.reqItemId)) continue;
    const count = left.get(ask.reqItemId) ?? 0;
    if (count < 1) continue;
    left.set(ask.reqItemId, count - 1);
    picked.push(ask);
  }
  return picked;
}

// 逐份发送并在每份之前重新读取求助和库存，直到没有合适的求助、到达上限或结果不明。
export async function serviceGuildAid(client, protocol, config, { player, enabled = () => false, report = () => {}, scheduler, ledger = null, getOptions = () => null } = {}) {
  const finish = entry => { const result = { key, label, ...entry }; report(result); return result; };
  const skip = reason => finish({ skipped: true, reason });
  const later = seconds => scheduler?.defer(key, scheduler.now() + seconds);
  if (!enabled()) return skip('已暂停');
  if (!(toNumber(player?.guildId) > 0)) { later(1800); return skip('当前账号未加入联盟'); }
  if (busy.has(client)) return skip('正在核对联盟互助');
  busy.add(client);
  const used = new Map(), gained = new Map();
  let sent = 0;
  const nowSeconds = () => Math.floor((Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
  const me = uidText(player.playerId), account = uidText(player.worldId) + ':' + me;
  const text = counts => [...counts].map(([id, count]) => displayMaterial(config, id) + ' ×' + count).join('、');
  const done = () => finish({ ok: true, label: label + ' · 响应 ' + sent + ' 次，用去 ' + text(used) + (gained.size ? '，获得 ' + text(gained) : '') });
  // 已送出的先如实报告；之后停下的原因留到下一次检查再说明。
  const stop = (reason, seconds) => { if (seconds) later(seconds); return sent ? done() : skip(reason); };
  try {
    while (sent < maxAidHelpsPerRound) {
      const options = getOptions() ?? {}, limit = options.dailyLimit ?? 0;
      const day = beijingDay(nowSeconds() * 1000);
      if (limit > 0) {
        if (!ledger) return stop('今日帮忙次数无法核对', 300);
        if ((ledger.snapshot().counters.guildAidHelps ?? 0) >= limit) return stop('今天已自动帮忙 ' + limit + ' 次，其余次数留给你手动用', 300);
      }
      if ((limit > 0 || options.minMerit > 0) && reducedDays.get(account) === day) return stop('今天的足额功勋次数已用完，明天再帮', 300);
      const list = await client.request('GuildAidListRequest', { type: 0 }, 'GuildAidListResponse');
      if (!Array.isArray(list?.askItems)) throw new Error('服务器未返回联盟求助列表');
      if (!list.askItems.length) return stop('当前没有成员求助', 300);
      const allowed = id => aidAllowed(config, id, options);
      if (!list.askItems.some(ask => ask?.reqItemId && uidText(ask.asker?.playerId) !== me && allowed(ask.reqItemId))) return stop('现有求助都不符合你设的条件', 300);
      const { stock, available } = await readOrderReservedStock(client, protocol, config, { player, enabled });
      if (!enabled()) return stop('账号已暂停或连接已更换');
      const [ask] = planGuildAid(list.askItems, available, me, nowSeconds(), 1, { allowed, merit: id => aidMerit(config, id) });
      if (!ask) return stop('留足周订单、贸易港和居民订单后，没有可用于互助的材料', 300);
      const id = ask.reqItemId;
      const debit = beginOrderMaterialSpend(player, [{ id, need: 1, have: stock.get(id) ?? 0 }], label);
      let ticket = null, reply;
      try { ticket = ledger?.reserve({ guildAidHelps: 1 }, limit > 0 ? { guildAidHelps: limit } : {}); }
      catch (error) { cancelOrderMaterialSpend(debit); throw error; }
      try {
        reply = await client.request('GuildAidHelpRequest', { reqId: [ask.reqId] }, ['GotRewardResponse', 'OkResponse']);
      } catch (error) {
        // 明确被拒才释放；超时等未知结果保留材料和次数。
        if (error.prompt && error.request === 'GuildAidHelpRequest') { cancelOrderMaterialSpend(debit); if (ticket) ledger.cancel(ticket); }
        later(300);
        if (sent) done();
        return finish({ ok: false, error: error.message });
      }
      acknowledgeOrderMaterialSpend(debit);
      if (ticket) ledger.confirm(ticket);
      sent++;
      used.set(id, (used.get(id) ?? 0) + 1);
      let merit = 0;
      for (const item of reply?.reward?.asset ?? []) {
        const num = toNumber(item.num);
        gained.set(item.id, (gained.get(item.id) ?? 0) + num);
        if (item.id === MERIT) merit += num;
      }
      const expected = aidMerit(config, id);
      if (reply?.reward && expected && merit <= expected * 0.35) reducedDays.set(account, day);
    }
    later(60);
    return done();
  } catch (error) {
    later(error.code === 'ORDER_MATERIAL_SPEND_PENDING' && sent ? 60 : 300);
    if (sent) {
      const result = done();
      if (!enabled() || error.code === 'ORDER_MATERIAL_SPEND_PENDING') return result;
      return finish({ ok: false, error: error.message });
    }
    if (!enabled()) return skip('账号已暂停或连接已更换');
    if (error.code === 'ORDER_MATERIAL_SPEND_PENDING') return skip(error.message);
    if (client.promptNames?.[error.prompt?.prompt] === 'NO_GUILD') { later(1800); return skip('当前账号未加入联盟'); }
    return finish({ ok: false, error: error.message });
  } finally {
    busy.delete(client);
  }
}
