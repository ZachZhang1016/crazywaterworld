// 每天向盟友求助，做满每日任务的次数。不花资源；发布、计数核对和未知结果防重沿用互助模块。
import { normalize } from './worlds.mjs';
import { helpMaterials, runGuildMutual } from './guild-mutual.mjs';

const key = 'guildAidAsk', label = '联盟求助', ASK_TASK = 1014;

export async function serviceGuildAidAsk(client, config, { player, ledger, enabled = () => false, report = () => {}, scheduler, wait } = {}) {
  const later = seconds => scheduler?.defer(key, scheduler.now() + seconds);
  const finish = entry => { const result = { key, label, ...entry }; report(result); return result; };
  if (!enabled()) return finish({ skipped: true, reason: '已暂停' });
  try {
    const target = config?.tables?.DailyTaskCfg?.data?.find(r => r.taskId === ASK_TASK)?.descParams?.[0];
    if (!Number.isSafeInteger(target) || target < 1 || target > 20) { later(1800); return finish({ skipped: true, reason: '每日求助任务次数未确认' }); }
    const { items } = normalize(await client.request('AllItemRequest', {}, 'AllItemResponse', 8000));
    if (!Array.isArray(items)) throw new Error('库存未完整同步');
    const stock = new Map();
    for (const r of items) stock.set(r.itemId, (stock.get(r.itemId) ?? 0) + r.num);
    // 要手头最少的材料。
    const [pick] = helpMaterials(config, player).sort((a, b) => (stock.get(a.id) ?? 0) - (stock.get(b.id) ?? 0));
    if (!pick) { later(1800); return finish({ skipped: true, reason: '当前赛季没有可求助的材料' }); }
    const result = await runGuildMutual({ client, config, player, ledger, enabled }, { target: 0, askEnabled: true, askTarget: target, askItemId: pick.id }, wait ? { wait } : {});
    later(result.pending ? 600 : 1800);
    if (result.published) return finish({ ok: true, label: label + ' · 向盟友求助 ' + pick.name + ' ' + result.published + ' 次' });
    return result.pending ? finish({ ok: false, status: 'unknown', error: result.reason }) : finish({ skipped: true, reason: '今日求助次数已够，或暂时不能再发（' + result.reason + '）' });
  } catch (error) {
    later(600);
    return finish(enabled() ? { ok: false, error: error.message } : { skipped: true, reason: '账号已暂停或连接已更换' });
  }
}
