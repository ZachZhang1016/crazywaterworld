// 家园工坊：用模拟棋盘驱动真实协议编解码，验证合成、交单、生产选择和结果不明时停手。
import assert from 'node:assert/strict';
import { loadProtocol } from '../src/proto.mjs';
import { planWorkshop, serviceHomeWorkshop, workshopState } from '../src/home-workshop.mjs';
import { taskSettings } from '../src/automation.mjs';

const protocol = loadProtocol(), T = data => ({ data });
const chain = (group, max, type = () => '普通') => Array.from({ length: max }, (_, i) => ({ pieceGroup: group, pieceId: group + (i + 1), level: i + 1, type: type(i + 1), nextId: i + 1 < max ? group + (i + 2) : '' }));
const config = { tables: {
  ModuleOpenCfg: T([{ moduleId: '二合玩法', playerLevel: 20 }]),
  DualCombinePieceCfg: T([...chain('鱼', 5), ...chain('水', 4), ...chain('玻璃', 5, n => n > 4 ? '生产器' : '普通'), ...chain('塑料', 5, n => n > 4 ? '生产器' : '普通'), ...chain('钩', 6, n => n > 3 ? '生产器' : '普通'), ...chain('体力瓶', 2, () => '可使用').map(r => ({ ...r, pieceGroup: '体力' })), ...chain('金币', 2, () => '可使用'), { pieceGroup: '宝箱', pieceId: '宝箱1', level: 1, type: '生产器', nextId: '' }]),
  DualCombineProduceCfg: T([['钩4', 1, 0], ['钩5', 1, 0], ['玻璃5', 1, 12], ['塑料5', 1, 0], ['宝箱1', 0, 5]].map(([produceid, cost, count]) => ({ produceid, libId: produceid, cost, count }))),
  DualCombineProduceLibCfg: T([['钩4', '鱼1'], ['钩5', '鱼1'], ['玻璃5', '水1'], ['塑料5', '玻璃1'], ['宝箱1', '金币1']].map(([libId, pieceId]) => ({ libId, pieceId, weight: 1 }))) } };
const now = Math.floor(Date.now() / 1000), next = id => config.tables.DualCombinePieceCfg.data.find(r => r.pieceId === id).nextId;
let uid = 0;
const piece = (id, extra = {}) => ({ pieceCfgId: id, uid: ++uid, produceLeft: 0, ...extra });

// 模拟服务器：只执行收到的请求，规则与协议回包一致。
function game({ board, orders = [], stamina = 0, chest = 0, freeAt = now, fail = '' }) {
  const cells = board.map((c, i) => { const [id, state = 2] = Array.isArray(c) ? c : [c]; return { cellId: 101 + i, state, piece: id ? (typeof id === 'string' ? piece(id) : id) : null }; });
  const s = { cells, orders: orders.map((reqs, i) => ({ slot: i + 1, orderId: 50 + i, reqs: Object.entries(reqs).map(([pieceCfgId, count]) => ({ pieceCfgId, count })) })), stamina, chest, freeAt, finished: 0 };
  const at = id => cells.find(c => c.cellId === id), sent = [];
  const act = {
    DualCombineInfoRequest: () => ({ cells, orders: s.orders, chestCount: s.chest, lastFreeStaminaTime: s.freeAt }),
    AllResourceRequest: () => ({ list: [{ res: 8, amount: s.stamina }] }),
    DualCombineMoveRequest: ({ fromCellId, toCellId }) => { const a = at(fromCellId), b = at(toCellId); assert.equal(a.state, 2, '只能从已解锁格子移动'); assert.equal(a.piece.pieceCfgId, b.piece.pieceCfgId); assert(b.state >= 1); b.piece = piece(next(b.piece.pieceCfgId)); a.piece = null; b.state = 2; return { cells: [a, b] }; },
    DualCombineProduceRequest: ({ cellId }) => { const c = at(cellId), id = c.piece.pieceCfgId, cfg = config.tables.DualCombineProduceCfg.data.find(r => r.produceid === id); assert(s.stamina >= cfg.cost); s.stamina -= cfg.cost;
      const empty = cells.find(x => x.state === 2 && !x.piece); assert(empty, '没有空格不能生产'); empty.piece = piece(config.tables.DualCombineProduceLibCfg.data.find(r => r.libId === id).pieceId);
      if (cfg.count && --c.piece.produceLeft === 0) { c.piece = null; return { cellId, newPiece: empty }; } return { cellId, newPiece: empty, produceCell: c }; },
    DualCombineUsePieceRequest: ({ cellId }) => { const c = at(cellId); if (c.piece.pieceCfgId.startsWith('体力瓶')) s.stamina += 6; c.piece = null; return { cell: c }; },
    DualCombineBuyStaminaRequest: ({ isDailyFree }) => { assert.equal(isDailyFree, true, '绝不付费买体力'); s.stamina += 100; s.freeAt = now; return { lastFreeStaminaTime: now }; },
    DualCombineSubmitOrderRequest: ({ slot }) => { if (fail === 'submit') return; const o = s.orders.find(x => x.slot === slot); for (const r of o.reqs) for (let i = 0; i < r.count; i++) { const c = cells.find(x => x.state === 2 && x.piece?.pieceCfgId === r.pieceCfgId); assert(c); c.piece = null; } s.orders = s.orders.filter(x => x !== o); s.finished++; },
    DualCombineTakeFromChestRequest: () => { cells.find(c => c.state === 2 && !c.piece).piece = piece('鱼1'); s.chest--; },
  };
  const take = (name, body) => { assert(protocol[name], name); const decoded = protocol[name].decode(protocol[name].encode(body).finish()); if (!/Info|AllResource/.test(name)) sent.push(name.replace(/DualCombine|Request/g, '')); return act[name](decoded); };
  const client = { connected: true,
    request: async (name, body, reply) => { if (fail === name) throw Error('timeout'); return protocol[reply].decode(protocol[reply].encode(take(name, body)).finish()); },
    sendWatch: async (name, body) => { take(name, body); } };
  const reports = [], waits = [];
  return { s, sent, reports, waits, run: extra => serviceHomeWorkshop(client, config, { player: { level: 100 }, enabled: () => true, report: e => reports.push(e), scheduler: { now: () => now, defer: (k, t) => waits.push(t - now) }, ...extra }) };
}
const empty = n => Array(n).fill(null);
const plan = options => { const g = game(options); return planWorkshop(workshopState({ cells: g.s.cells, orders: g.s.orders, chestCount: g.s.chest, lastFreeStaminaTime: g.s.freeAt }, g.s.stamina), config, now); };

// 从生产器开始，自己产出、合成并交完两单，体力只花必要的数量。
let g = game({ board: ['钩4', ...empty(10)], orders: [{ 鱼3: 1 }, { 鱼2: 2 }], stamina: 8 });
let r = await g.run(); assert.equal(g.s.finished, 2); assert.equal(g.s.stamina, 0); assert.equal(r.ok, true); assert.match(r.label, /交 2 单、合成 5 次、生产 8 次（用体力 8）/); assert.deepEqual(g.waits, [600]);
// 订单要的棋子留着，只合多出来的；高级生产器优先。
assert.equal(plan({ board: ['鱼2', '鱼2', '鱼2', ...empty(5)], orders: [{ 鱼2: 2, 水1: 1 }] }).kind, undefined);
assert.deepEqual(plan({ board: ['鱼2', '鱼2', ...empty(5)], orders: [{ 鱼4: 1 }] }), { kind: 'merge', from: 102, to: 101, piece: '鱼2' });
assert.deepEqual(plan({ board: ['钩4', '钩5', ...empty(5)], orders: [{ 鱼4: 1 }], stamina: 5 }), { kind: 'produce', cell: 102, piece: '钩5', cost: 1 });
// 半锁格子可以作为合成目标，两个半锁不行，全锁不碰。
assert.deepEqual(plan({ board: [['鱼1', 1], '鱼1', ...empty(5)] }), { kind: 'merge', from: 102, to: 101, piece: '鱼1', unlock: true });
assert.equal(plan({ board: [['鱼1', 1], ['鱼1', 1], ['鱼2', 0], '鱼2', ...empty(5)] }).kind, undefined);
// 水要靠玻璃生产器，玻璃又要靠塑料生产器：缺玻璃生产器时先做玻璃。
assert.equal(plan({ board: ['钩4', '塑料5', ...empty(6)], orders: [{ 水1: 1 }], stamina: 5 }).piece, '塑料5');
assert.equal(plan({ board: ['塑料5', piece('玻璃5', { produceLeft: 3 }), ...empty(6)], orders: [{ 水1: 1 }], stamina: 5 }).piece, '玻璃5');
assert.equal(plan({ board: ['塑料5', piece('玻璃5', { produceLeft: 0 }), ...empty(6)], orders: [{ 水1: 1 }], stamina: 5 }).piece, '塑料5', '次数用完的生产器不点');
// 体力瓶没体力才用；每日免费体力只领一次，用完就停，不付费。
assert.equal(plan({ board: ['钩4', '体力瓶1', ...empty(6)], stamina: 3 }).piece, '钩4'); assert.equal(plan({ board: ['钩4', '体力瓶1', ...empty(6)] }).piece, '体力瓶1');
g = game({ board: ['钩4', ...empty(30)], freeAt: now - 2 * 86400 }); await g.run({ limit: 1000 }); assert.equal(g.sent.filter(n => n === 'BuyStamina').length, 1); assert.equal(g.s.stamina, 0);
// 箱子用完消失、奖励棋子取出、棋盘满时停下且从不卖棋子。
g = game({ board: [piece('宝箱1', { produceLeft: 2 }), ...empty(6)], chest: 1 }); await g.run(); assert.equal(g.s.chest, 0); assert(!g.s.cells.some(c => c.piece?.pieceCfgId === '宝箱1'));
g = game({ board: ['钩4', '鱼1', '鱼2', '鱼3', null, null], stamina: 50 }); r = await g.run(); assert.match(r.reason, /棋盘快满/); assert.deepEqual(g.sent, []);
// 单轮有上限；交单未确认或请求超时立即停手，10 分钟后重新读取，不连发。
g = game({ board: ['钩4', ...empty(30)], stamina: 500 }); await g.run(); assert.equal(g.sent.length, 60); assert.deepEqual(g.waits, [60]);
g = game({ board: ['鱼1', ...empty(4)], orders: [{ 鱼1: 1 }], fail: 'submit' }); r = await g.run(); assert.equal(r.ok, false); assert.match(r.error, /未确认订单已提交/); assert.equal(g.sent.length, 1); assert.deepEqual(g.waits, [600]);
g = game({ board: ['钩4', ...empty(6)], stamina: 9, fail: 'DualCombineProduceRequest' }); r = await g.run(); assert.equal(r.ok, false); assert.deepEqual(g.sent, []);
// 中途关闭立即停；等级不够不请求；默认关闭。
let left = 4; g = game({ board: ['钩4', ...empty(9)], stamina: 50 }); await g.run({ enabled: () => left-- > 0 }); assert.equal(g.sent.length, 3);
g = game({ board: ['钩4'] }); assert.match((await g.run({ player: { level: 5 } })).reason, /尚未开放/); assert.equal(taskSettings({}).homeWorkshop, false);
console.log('家园工坊专项通过');
