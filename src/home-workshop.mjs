// 家园工坊（协议名 DualCombine，二合玩法）：交齐料的订单、合成相同棋子、用体力生产当前订单缺的棋子。
// 合成与交单规则同客户端 DualCombineView 的自动合成、自动交单。只用体力，不买体力、不扩仓、不卖棋子。
import { toNumber } from './client.mjs';
import { normalize } from './worlds.mjs';

const key = 'homeWorkshop', label = '家园工坊';
const UNLOCKED = 2, LOCKED = 0, STAMINA = 8; // protocol.DualCombineCellState / protocol.Resource
const MAX_ACTIONS = 60, KEEP_EMPTY = 2;
const rows = (config, name) => config?.tables?.[name]?.data ?? [];
const int = value => value == null ? 0 : toNumber(value);
const dayOf = seconds => Math.floor((seconds + 28800) / 86400);
const serverNow = client => Math.floor((Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
const books = new WeakMap();

function book(config) {
  if (books.has(config)) return books.get(config);
  const pieces = new Map(rows(config, 'DualCombinePieceCfg').map(r => [r.pieceId, r])), libs = new Map();
  for (const r of rows(config, 'DualCombineProduceLibCfg')) libs.set(r.libId, [...libs.get(r.libId) ?? [], r]);
  const producers = new Map(rows(config, 'DualCombineProduceCfg').map(r => [r.produceid, { cost: r.cost, limited: r.count > 0, makes: new Set((libs.get(r.libId) ?? []).map(x => pieces.get(x.pieceId)?.pieceGroup)) }]));
  const value = { pieces, producers };
  books.set(config, value);
  return value;
}

export function workshopState(info, stamina) {
  return { cells: new Map((info.cells ?? []).map(c => [int(c.cellId), { id: int(c.cellId), state: int(c.state), piece: c.piece?.pieceCfgId ? { id: c.piece.pieceCfgId, left: int(c.piece.produceLeft), cd: int(c.piece.produceCdTs) } : null }])),
    orders: (info.orders ?? []).filter(o => o.slot != null && o.reqs?.length).map(o => ({ slot: o.slot, id: o.orderId, reqs: o.reqs.map(r => ({ id: r.pieceCfgId, count: int(r.count) })) })),
    chest: int(info.chestCount), stamina, freeAt: int(info.lastFreeStaminaTime) };
}

// 只决定下一步做什么；每一步执行后按服务器返回的棋盘重新计算。
export function planWorkshop(state, config, now) {
  const { pieces, producers } = book(config), cells = [...state.cells.values()].sort((a, b) => a.id - b.id);
  const open = cells.filter(c => c.state === UNLOCKED), have = new Map();
  for (const c of open) if (c.piece) have.set(c.piece.id, (have.get(c.piece.id) ?? 0) + 1);
  const empty = open.filter(c => !c.piece).length;

  const ready = state.orders.find(o => o.reqs.every(r => r.count > 0 && (have.get(r.id) ?? 0) >= r.count));
  if (ready) return { kind: 'submit', slot: ready.slot, orderId: ready.id };

  // 订单要的棋子先留着，多出来的才往上合。
  const reserved = new Map();
  for (const o of state.orders) for (const r of o.reqs) reserved.set(r.id, (reserved.get(r.id) ?? 0) + r.count);
  const mergePair = keep => {
    const groups = new Map();
    for (const c of cells) if (c.piece && c.state !== LOCKED && pieces.get(c.piece.id)?.nextId) groups.set(c.piece.id, [...groups.get(c.piece.id) ?? [], c]);
    for (const [id, list] of groups) {
      const mine = list.filter(c => c.state === UNLOCKED), half = list.filter(c => c.state !== UNLOCKED), spare = mine.length - (keep ? reserved.get(id) ?? 0 : 0);
      // 与半锁格子里的相同棋子合成，可以顺便解锁那一格。
      if (spare >= 1 && half.length) return { kind: 'merge', from: mine[0].id, to: half[0].id, piece: id, unlock: true };
      if (spare >= 2) return { kind: 'merge', from: mine[1].id, to: mine[0].id, piece: id };
    }
    return null;
  };
  const merge = mergePair(true);
  if (merge) return merge;
  // 棋盘快满时，订单留的棋子也先合掉一对，否则无法继续。
  const crowded = empty <= KEEP_EMPTY && mergePair(false);
  if (crowded) return crowded;

  const usable = group => open.filter(c => c.piece && pieces.get(c.piece.id)?.type === '可使用' && pieces.get(c.piece.id).pieceGroup === group).sort((a, b) => pieces.get(b.piece.id).level - pieces.get(a.piece.id).level)[0];
  const coin = usable('金币'), bottle = usable('体力');
  // 金币和体力瓶合得越高越划算，满级、棋盘快满或没体力时才用。
  if (coin && (empty <= KEEP_EMPTY || !pieces.get(coin.piece.id).nextId)) return { kind: 'use', cell: coin.id, piece: coin.piece.id };
  if (bottle && (empty <= KEEP_EMPTY || state.stamina < 1)) return { kind: 'use', cell: bottle.id, piece: bottle.piece.id };
  if (state.stamina < 1 && dayOf(state.freeAt) !== dayOf(now)) return { kind: 'free' };
  if (empty <= KEEP_EMPTY) return { reason: '棋盘快满了，也没有能合成的棋子，请在游戏里卖掉或收进仓库' };

  const working = open.filter(c => c.piece && producers.has(c.piece.id) && (!producers.get(c.piece.id).limited || c.piece.left > 0) && !(c.piece.cd > now))
    .sort((a, b) => pieces.get(b.piece.id).level - pieces.get(a.piece.id).level || a.id - b.id);
  const box = working.find(c => !producers.get(c.piece.id).cost);
  if (box) return { kind: 'produce', cell: box.id, piece: box.piece.id, cost: 0 };
  if (state.chest > 0) return { kind: 'chest' };

  // 产出某一类棋子的生产器；没有时改做能合出该生产器的那一类，例如 塑料 → 玻璃 → 水。
  const source = (group, depth = 0) => {
    const direct = working.find(c => producers.get(c.piece.id).makes.has(group));
    if (direct || depth >= 2) return direct ?? null;
    for (const [id, p] of producers) if (p.cost > 0 && p.makes.has(group) && pieces.get(id)?.pieceGroup !== group) { const found = source(pieces.get(id).pieceGroup, depth + 1); if (found) return found; }
    return null;
  };
  // 折算成最低级棋子：每高一级需要两倍。优先做还差得最少的订单。
  const units = id => 2 ** ((pieces.get(id)?.level ?? 99) - 1);
  const wanted = state.orders.map(o => {
    const lack = o.reqs.filter(r => (have.get(r.id) ?? 0) < r.count).map(r => {
      const group = pieces.get(r.id)?.pieceGroup, level = pieces.get(r.id)?.level ?? 99;
      const stock = open.filter(c => c.piece && pieces.get(c.piece.id)?.pieceGroup === group && pieces.get(c.piece.id).level <= level).reduce((n, c) => n + units(c.piece.id), 0);
      return { cell: source(group), need: Math.max(1, r.count * units(r.id) - stock) };
    });
    return { lack, need: lack.reduce((n, r) => n + r.need, 0) };
  }).filter(o => o.lack.every(r => r.cell)).sort((a, b) => a.need - b.need)[0];
  const cell = wanted?.lack.sort((a, b) => a.need - b.need)[0].cell ?? working[0];
  if (!cell) return { reason: '棋盘上没有可用的生产器' };
  const cost = producers.get(cell.piece.id).cost;
  if (state.stamina < cost) return { reason: '体力不足，等待恢复' };
  return { kind: 'produce', cell: cell.id, piece: cell.piece.id, cost };
}

export async function serviceHomeWorkshop(client, config, { player, enabled = () => false, report = () => {}, scheduler, limit = MAX_ACTIONS } = {}) {
  const later = seconds => scheduler?.defer(key, scheduler.now() + seconds);
  const finish = entry => { const result = { key, label, ...entry }; report(result); return result; };
  if (!enabled()) return finish({ skipped: true, reason: '已暂停' });
  const required = rows(config, 'ModuleOpenCfg').find(r => r.moduleId === '二合玩法')?.playerLevel;
  if (!required || !(player?.level >= required)) { later(1800); return finish({ skipped: true, reason: '家园工坊尚未开放' }); }
  const read = async () => {
    const info = await client.request('DualCombineInfoRequest', {}, 'DualCombineInfoResponse', 8000);
    const list = normalize(await client.request('AllResourceRequest', {}, 'AllResourceResponse', 8000)).list;
    const stamina = Array.isArray(list) ? list.find(r => r.res === STAMINA)?.amount ?? 0 : null;
    if (!Array.isArray(info?.cells) || !info.cells.length || !Number.isSafeInteger(stamina)) throw new Error('家园工坊棋盘或体力未完整同步');
    return workshopState(info, stamina);
  };
  const apply = (state, list) => { for (const c of workshopState({ cells: (list ?? []).filter(Boolean) }, 0).cells.values()) state.cells.set(c.id, c); };
  const done = { submit: 0, merge: 0, produce: 0, use: 0, chest: 0, free: 0, stamina: 0 };
  const text = () => [done.submit && '交 ' + done.submit + ' 单', done.merge && '合成 ' + done.merge + ' 次', done.produce && '生产 ' + done.produce + ' 次（用体力 ' + done.stamina + '）',
    done.use && '使用道具 ' + done.use + ' 次', done.chest && '取出奖励棋子 ' + done.chest + ' 个', done.free && '领取每日免费体力'].filter(Boolean).join('、');
  let reason = '', wait = 60;
  try {
    let state = await read();
    for (let step = 0; step < limit; step++) {
      if (!enabled()) { reason = '已暂停'; break; }
      const next = planWorkshop(state, config, serverNow(client));
      if (!next.kind) { reason = next.reason; wait = 600; break; }
      if (next.kind === 'merge') {
        const reply = await client.request('DualCombineMoveRequest', { fromCellId: next.from, toCellId: next.to }, 'DualCombineMoveResponse', 8000);
        const nextId = book(config).pieces.get(next.piece).nextId;
        if (!reply?.cells?.some(c => int(c.cellId) === next.to && c.piece?.pieceCfgId === nextId)) throw new Error('未确认合成结果');
        // 解锁会连带打开相邻格子，重新读取整张棋盘。
        if (next.unlock) state = await read(); else apply(state, reply.cells);
      } else if (next.kind === 'produce') {
        const reply = await client.request('DualCombineProduceRequest', { cellId: next.cell }, 'DualCombineProduceResponse', 8000);
        if (!reply?.newPiece?.piece) throw new Error('未确认生产结果');
        apply(state, [reply.produceCell, reply.newPiece]);
        // 用完即消失的箱子可能只返回新棋子。
        if (!next.cost && !reply.produceCell) state = await read();
        state.stamina -= next.cost; done.stamina += next.cost;
      } else if (next.kind === 'use') {
        await client.request('DualCombineUsePieceRequest', { cellId: next.cell }, 'DualCombineUsePieceResponse', 8000);
        state = await read();
      } else if (next.kind === 'free') {
        const before = state.freeAt;
        await client.request('DualCombineBuyStaminaRequest', { isDailyFree: true }, 'DualCombineBuyStaminaResponse', 8000);
        state = await read();
        if (state.freeAt === before) throw new Error('未确认领取免费体力');
      } else {
        const chest = state.chest;
        await client.sendWatch(next.kind === 'submit' ? 'DualCombineSubmitOrderRequest' : 'DualCombineTakeFromChestRequest', next.kind === 'submit' ? { slot: next.slot } : {}, { window: 400 });
        state = await read();
        if (next.kind === 'submit' ? state.orders.some(o => o.slot === next.slot && o.id === next.orderId) : state.chest >= chest) throw new Error(next.kind === 'submit' ? '未确认订单已提交' : '未确认取出奖励棋子');
      }
      done[next.kind]++;
    }
  } catch (error) {
    // 下次从服务器重新读取棋盘再决定，不沿用本次推算，也不连续重试。
    later(600);
    return finish({ ok: false, error: error.message + (text() ? '（此前已' + text() + '）' : '') });
  }
  later(wait);
  return text() ? finish({ ok: true, label: label + ' · ' + text() + (reason ? '；' + reason : '') }) : finish({ skipped: true, reason: reason || '当前没有可执行动作' });
}
