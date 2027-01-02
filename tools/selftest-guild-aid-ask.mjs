// 每日求助：只补足每日任务次数，挑手头最少的材料，未知结果不重复发布，不赠送材料。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageLedger } from '../src/automation-settings.mjs';
import { taskSettings } from '../src/automation.mjs';
import { serviceGuildAidAsk } from '../src/guild-aid-ask.mjs';
import { guildMutualFixture } from './fixtures/guild-mutual.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-guild-ask-')); let serial = 0;
try {
  const setup = () => {
    const f = guildMutualFixture(), ledger = createUsageLedger('qa', { file: path.join(dir, ++serial + '.json') }), waits = [], reports = [];
    f.config.tables.DailyTaskCfg = { data: [{ taskId: 1014, descParams: [5] }] };
    return { f, ledger, waits, reports, run: extra => serviceGuildAidAsk(f.client, f.config, { player: f.player, ledger, enabled: () => f.client.connected, report: e => reports.push(e), scheduler: { now: () => 0, defer: (k, t) => waits.push(t) }, wait: async () => {}, ...extra }) };
  };
  const asks = f => f.state.writes.filter(w => w.name === 'GuildAidAskRequest').length;
  let t = setup(); t.f.state.askUsed = 2;
  let r = await t.run(); assert.equal(r.ok, true); assert.match(r.label, /求助 .+ 3 次/); assert.equal(t.f.state.askUsed, 5); assert.equal(asks(t.f), 3); assert.deepEqual(t.waits, [1800]);
  const own = t.f.state.own.map(o => o.reqItemId), stock = t.f.state.stock; assert(own.every(id => (stock[id] ?? 0) === Math.min(...t.f.config.tables.GuildHelpCfg.data.map(c => stock[c.id] ?? 0))), '要的是最少的材料');
  assert(t.f.state.writes.every(w => w.name !== 'GuildAidHelpRequest'), '不送材料');
  r = await t.run(); assert.equal(r.skipped, true); assert.equal(asks(t.f), 3, '当天做满后不再发');
  t = setup(); t.f.state.failure = 'askAcceptedUnknown'; r = await t.run(); assert.equal(r.ok, false); assert.equal(asks(t.f), 1); assert.deepEqual(t.waits, [600]);
  t = setup(); r = await t.run({ enabled: () => false }); assert.equal(r.skipped, true); assert.equal(t.f.state.writes.length, 0);
  t = setup(); delete t.f.config.tables.DailyTaskCfg; r = await t.run(); assert.match(r.reason, /未确认/); assert.equal(asks(t.f), 0);
  assert.equal(taskSettings({}).guildAidAsk, false);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log('每日求助专项通过');
