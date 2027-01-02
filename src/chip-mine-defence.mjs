// 硅矿被打记录：来自个人战报（type 11、mySide 1 为防守方），只保留在内存里。
// 战报详情只有对手名字和战力，没有联盟；联盟从已收到的硅矿占位名单里对上，对不上就不写。
import { exactAutomationId } from './automation-policy.mjs';

const CHIP_WAR = 11, DEFENDER = 1, KEEP_SECONDS = 7 * 86400, DETAILS_PER_RUN = 6, MAX_PAGES = 200;
const MINES = { 3: '低矿', 4: '中矿', 5: '高矿' };
const integer = (n, min = 0) => Number.isSafeInteger(n) && n >= min;
const serverNow = client => Math.floor((Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
const number = value => { const id = exactAutomationId(value); return id === null ? null : Number(id); };
const watched = new WeakMap();
// 重连后是新的连接对象；按角色接着用已读到的记录，不从头翻 7 天战报。只存在内存里，重启后重新读取。
const kept = new Map();
function resume(state, player) {
  const key = exactAutomationId(player?.playerId);
  if (!key || kept.get(key) === state) return;
  const before = kept.get(key);
  kept.set(key, state);
  if (!before || state.scannedTo) return;
  state.scannedTo = before.scannedTo; state.since = before.since; state.ready = before.ready;
  for (const field of ['pending', 'attacks', 'holders', 'guilds']) state[field] = new Map([...before[field], ...state[field]]);
}

export function watchMineDefence(client) {
  if (watched.has(client)) return watched.get(client);
  const state = { stale: true, ready: false, scannedTo: 0, since: serverNow(client), pending: new Map(), attacks: new Map(), holders: new Map(), guilds: new Map(), grids: [] };
  watched.set(client, state);
  client.on?.('login', () => { state.stale = true; });
  client.on?.('message', ({ name, body }) => {
    if (name === 'SCNewCampaignReport') state.stale = true;
    else if (name === 'ChipMineResponse') for (const { player } of body.occupiedPositions ?? []) { if (player?.nickname && player.guildIdx > 0) state.holders.set(player.nickname, player.guildIdx); }
    else if (name === 'ChipMineListResponse') state.grids = (body.chipMines ?? []).filter(m => m.color >= 4).map(m => m.gridId);
    else if (name === 'AllGuildAbstractionResponse') for (const g of body.guilds ?? []) { const id = exactAutomationId(g.id); if (id && g.name) state.guilds.set(Number(BigInt(id) % 1000n), g.name); }
  });
  return state;
}

const guildOf = (state, nickname) => { const idx = state.holders.get(nickname); return idx ? state.guilds.get(idx) ?? idx + ' 号联盟' : null; };
export const mineAttacks = state => state?.ready ? [...state.attacks.values()].sort((a, b) => b.at - a.at).map(a => ({ ...a, guild: a.nickname ? guildOf(state, a.nickname) : null })) : null;

// 读详情会把这份战报标为已读，与在游戏里点开相同，所以只在挂机队列里执行，且只读采矿防守战报。
export async function serviceMineDefence(client, player, { enabled = () => true, report = () => {} } = {}) {
  const state = watchMineDefence(client);
  resume(state, player);
  if (!enabled() || !state.stale && !state.pending.size) return;
  const now = serverNow(client), oldest = now - KEEP_SECONDS;
  for (const [id, a] of state.attacks) if (a.at < oldest) state.attacks.delete(id);
  if (state.stale) {
    state.stale = false;
    try {
      const from = Math.max(oldest, state.scannedTo - 60);
      let newest = state.scannedTo, received = 0;
      for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
        if (!enabled()) { state.stale = true; return; }
        const page = await client.request('CampaignReportsRequest', { pageNo }, 'CampaignReportsResponse', 8000);
        if (!Array.isArray(page?.reports) || !integer(page.total)) throw new Error('战报列表未完整返回');
        received += page.reports.length;
        let reachedOld = false;
        for (const r of page.reports) {
          const at = number(r.createTime), id = exactAutomationId(r.uid);
          if (!integer(at, 1) || !id) continue;
          newest = Math.max(newest, at);
          if (at < from) { reachedOld = true; continue; }
          if (r.type === CHIP_WAR && r.mySide === DEFENDER && r.chipWar && !state.attacks.has(id)) state.pending.set(id, { uid: r.uid, at, fleet: r.chipWar.fleetId, mine: MINES[r.chipWar.color] ?? '硅矿', win: r.win === true });
        }
        if (reachedOld || !page.reports.length || received >= page.total) break;
      }
      state.scannedTo = newest;
    } catch (error) { state.stale = true; throw error; }
  }
  const fresh = [];
  for (const [id, { uid, ...entry }] of [...state.pending].sort((a, b) => b[1].at - a[1].at).slice(0, DETAILS_PER_RUN)) {
    if (!enabled()) return;
    let battle = null;
    try { battle = (await client.request('CampaignReportDetailRequest', { campaignId: uid }, 'CampaignReportDetailResponse', 8000)).battles?.at(-1); }
    catch (error) { if (!error.prompt) throw error; }
    // 左右阵营按名字认：不是自己的那一边就是对手，认不出时不猜。
    const camps = [battle?.leftCamp, battle?.rightCamp], own = camps.findIndex(c => c?.player?.nickname && c.player.nickname === player?.nickname);
    const rival = own < 0 ? null : camps[1 - own];
    const attack = { ...entry, nickname: rival?.player?.nickname || null, power: number(rival?.power), own: own < 0 ? null : number(camps[own].power) };
    state.pending.delete(id); state.attacks.set(id, attack); fresh.push(attack);
  }
  // 抢赢的人多半还占着位置：有对不上联盟的新记录时，把中、高矿占位名单各读一次（由上面的消息监听记下）。
  if (fresh.some(a => a.nickname && !state.holders.has(a.nickname))) for (const gridId of state.grids) {
    if (!enabled()) break;
    try { await client.request('ChipMineRequest', { gridId }, 'ChipMineResponse', 8000); } catch (error) { if (!error.prompt) break; }
  }
  for (const attack of fresh) {
    if (attack.at >= state.since) {
      const guild = attack.nickname && guildOf(state, attack.nickname);
      report({ label: '采矿被打 · ' + attack.fleet + ' 在' + attack.mine + (attack.win ? '守住了 ' : '被 ') + (guild ? guild + ' ' : '') + (attack.nickname ?? '未知对手') + (attack.win ? ' 的进攻' : ' 打下来')
        + (attack.power && attack.own ? '（对方战力 ' + attack.power + '，我方 ' + attack.own + '）' : ''), ok: true });
    }
  }
  state.ready = true;
}
