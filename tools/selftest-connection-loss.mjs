// 掉线、被顶号和登录失败时停止挂机且不重连。经真实控制台路由驱动，全程离线。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-connection-loss-'));
process.env.CW_DATA_DIR = dir;
process.env.CW_CONFIG_PACK = path.join(dir, 'config.json');
fs.writeFileSync(process.env.CW_CONFIG_PACK, '[]');

// ---- 控制台路由 ----
const { GameClient } = await import('../src/client.mjs');
const { loadStore, saveStore } = await import('../src/accounts.mjs');
const { createConsole } = await import('../src/server.mjs');
const { PAGE } = await import('../src/page.mjs');
const { operationLabels } = await import('../src/operation-labels.mjs');

let logins = 0;
let loginError = null;
const live = new Set();
// 心跳：15 秒没有任何数据才算断线；本进程自己停顿过后，先处理积压数据，下一次再判断。
{
  const realNow = Date.now, closed = [];
  const check = (silent, sinceTick) => {
    const c = { stopping: false, connected: true, lastPingTimestamp: 1e6, lastResponseAt: 1e6, lastTickAt: 1e6 + silent - sinceTick, emit() {}, snapshot() {}, sendPing() {}, failConnection: m => closed.push(m) };
    Date.now = () => 1e6 + silent; closed.length = 0;
    try { GameClient.prototype.tick.call(c); } finally { Date.now = realNow; }
    return closed.length;
  };
  assert.equal(check(10000, 1000), 0); assert.equal(check(15001, 1000), 1); assert.equal(check(20000, 20000), 0);
}
Object.defineProperty(GameClient.prototype, 'connected', { get() { return live.has(this); } });
GameClient.prototype.connect = async function () {
  logins++;
  if (loginError) throw loginError;
  live.add(this);
  return { playerInfo: { nickname: '测试', level: 5 } };
};
GameClient.prototype.send = () => {};
GameClient.prototype.request = async () => ({});
GameClient.prototype.sendWatch = async () => ({});
GameClient.prototype.stop = function () { this.stopping = true; live.delete(this); };
const dropConnection = client => { live.delete(client); client.emit('close', {}); };
const kick = client => { live.delete(client); client.emit('fatal', { reason: 'SCChannelExpired' }); client.emit('close', {}); };

// 旧账号文件里已保存的重连设置不再生效，也不能被改写。
const legacyReconnect = { enabled: true, baseSeconds: 1, maxSeconds: 1, maxAttempts: 0, kicked: 'retry', kickedMinutes: 1 };
saveStore({ activeId: 'a', accounts: [{ id: 'a', url: 'ws://invalid.invalid', login: {}, automation: {
  enabled: false, everySeconds: 3600, reconnect: legacyReconnect, tasks: Object.fromEntries((await import('../src/automation.mjs')).automationTasks.map(t => [t.key, t.key === 'mail'])) } }] });
const app = createConsole({ port: 0, recoveryUnitMs: 5 });
const waitFor = async (check, label) => {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await sleep(50);
  }
  assert.fail('超时：' + label);
};
const automation = () => loadStore().accounts[0].automation;
try {
  await app.listen();
  const url = pathname => 'http://127.0.0.1:' + app.server.address().port + pathname;
  const post = (pathname, body) => fetch(url(pathname), { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const session = () => app.sessions.get('a') ?? null;
  const startLoop = () => post('/api/loop/start?account=a', { confirm: true, rounds: 0, everySeconds: 3600 });
  const startAndConnect = async label => {
    assert.equal((await startLoop()).status, 200);
    await waitFor(() => session().client?.connected && session().loop.running, label);
    assert.equal(automation().enabled, true, '持续挂机要记住开关，控制台重启后才能恢复');
  };
  const assertStayedStopped = async (loginsBefore, label) => {
    await session().loop.job;
    assert.equal(session().loop.running, false, label);
    assert.equal(automation().enabled, false, label + '：不能在控制台重启时恢复');
    await sleep(1300);
    assert.equal(logins, loginsBefore, label + '：不能自动重新登录');
  };

  // 网络掉线
  await startAndConnect('首次连接');
  assert.equal(logins, 1);
  let before = logins;
  dropConnection(session().client);
  await assertStayedStopped(before, '掉线后停止挂机');

  // 被顶号，旧账号设置为“等待后重连”也不再生效
  await startAndConnect('重新开始');
  before = logins;
  kick(session().client);
  await assertStayedStopped(before, '被顶号后停止挂机');

  // 持续挂机的登录网络错误不再重试
  session().client?.stop();
  session().client = null;
  loginError = new Error('socket error during login');
  before = logins;
  assert.equal((await startLoop()).status, 200);
  await waitFor(() => !session().loop.running, '登录失败后结束');
  assert.equal(logins, before + 1);
  await assertStayedStopped(before + 1, '登录失败后停止挂机');

  // 服务器拒绝登录
  loginError = Object.assign(new Error('login rejected'), { loginResponse: { result: 2 } });
  before = logins;
  assert.equal((await startLoop()).status, 200);
  await waitFor(() => !session().loop.running, '登录被拒后结束');
  await assertStayedStopped(before + 1, '登录被拒后停止挂机');
  loginError = null;

  // 用户主动停止不受影响
  await startAndConnect('恢复后再次开始');
  assert.equal((await post('/api/loop/stop?account=a', { confirm: true })).status, 200);
  await session().loop.job;
  assert.equal(automation().enabled, false);

  // 模块接口与界面已移除，账号里的旧设置原样保留
  for (const pathname of ['/api/loop/reconnect?account=a', '/api/notify/save', '/api/notify/test']) {
    assert.equal((await post(pathname, {})).status, 404, pathname);
  }
  assert.equal((await fetch(url('/api/notify'))).status, 404);
  assert.equal((await fetch(url('/api/income?account=a'))).status, 404);
  const view = await (await fetch(url('/api/loop?account=a'))).json();
  assert.equal('reconnect' in view, false);
  assert.equal('recovery' in view, false);
  assert.deepEqual(automation().reconnect, legacyReconnect, '恢复功能时旧设置还能用');
  for (const id of ['reconnect-form', 'notify-form', 'reconnect-enabled', 'notify-webhook']) assert.ok(!PAGE.includes('id="' + id + '"'), id);
  assert.ok(!PAGE.includes('连接与通知'));
  assert.ok(!PAGE.includes('收益日报'));
  assert.ok(!PAGE.includes('id="income-view"'));
  for (const route of ['/api/loop/reconnect', '/api/notify', '/api/notify/save', '/api/notify/test', '/api/income']) assert.equal(operationLabels[route], undefined, route);

  // 主动开启“网络断开后自动重连”：只恢复网络掉线
  const { loadAutomationSettings, saveAutomationSettings } = await import('../src/automation-settings.mjs');
  const saved = loadAutomationSettings('a'); assert.equal(saved.settings.loop.autoReconnect, false, '默认不重连');
  saved.settings.loop.autoReconnect = true; saved.settings.loop.everySeconds = 3600;
  session().preferences = saveAutomationSettings('a', saved.settings, { revision: saved.revision }).settings;
  await startAndConnect('开启重连后开始');
  before = logins; loginError = new Error('socket error during login');
  dropConnection(session().client);
  await waitFor(() => logins >= before + 2, '登录仍失败时继续重试');
  assert.equal(automation().enabled, true); loginError = null;
  await waitFor(() => session().client?.connected && session().loop.running, '网络恢复后自动继续挂机');
  before = logins; kick(session().client);
  await assertStayedStopped(before, '开启重连后被顶号仍停止');
  await startAndConnect('再次开始'); before = logins; loginError = Object.assign(new Error('login rejected'), { loginResponse: { result: 2 } });
  dropConnection(session().client);
  await waitFor(() => logins === before + 1 && !session().loop.running, '重连时登录被拒');
  await assertStayedStopped(before + 1, '登录被拒后不再重连'); loginError = null;
  for (const [stop, enabled] of [[() => post('/api/loop/stop?account=a', { confirm: true }), false], [() => post('/api/accounts/pause?account=a', { paused: true }), true]]) {
    await startAndConnect('停止前'); before = logins; loginError = new Error('socket error during login');
    dropConnection(session().client); await stop(); await session().loop.job; await sleep(400);
    assert.equal(session().recovery, null); assert.ok(logins <= before + 1); before = logins; await sleep(300);
    assert.equal(logins, before, '停止或暂停托管后取消重连'); assert.equal(automation().enabled, enabled); loginError = null;
  }

  // 被顶号后不抢回；用户点“恢复托管”才接着挂机。手动停止的不会被恢复托管重新开始。
  const pause = paused => post('/api/accounts/pause?account=a', { paused });
  await pause(false); if (session().loop.running) { await post('/api/loop/stop?account=a', { confirm: true }); await session().loop.job; }
  await startAndConnect('顶号前'); before = logins; kick(session().client); await assertStayedStopped(before, '顶号后不抢回');
  await pause(true); assert.equal(session().loop.running, false); await pause(false);
  await waitFor(() => session().client?.connected && session().loop.running, '恢复托管后接着挂机'); assert.equal(automation().enabled, true);
  await post('/api/loop/stop?account=a', { confirm: true }); await session().loop.job; await pause(true); await pause(false); await sleep(200);
  assert.equal(session().loop.running, false, '手动停止后恢复托管不自动开始');

  // 凭证被拒：页面刷新不反复登录，用户主动连接或换凭证才再试；换好后恢复托管接着跑。
  const overview = () => fetch(url('/api/overview?account=a'), { signal: AbortSignal.timeout(5000) });
  await startAndConnect('凭证失效前'); loginError = Object.assign(new Error('登录参数无效'), { loginResponse: { result: 2 } }); before = logins;
  dropConnection(session().client); await waitFor(() => logins === before + 1 && !session().loop.running, '凭证被拒后停止');
  for (let i = 0; i < 3; i++) assert.match((await (await overview()).json()).error, /登录参数无效/);
  assert.equal(logins, before + 1, '被拒后页面刷新不再登录');
  await post('/api/connect?account=a', {}); assert.equal(logins, before + 2, '手动连接仍可重试');
  loginError = null; await pause(true); await pause(false);
  await waitFor(() => session().client?.connected && session().loop.running, '换好凭证后恢复托管接着挂机');
  // 海商王开放期单独推送，活动目录里没有时也要记住。
  const trade = { period: 10005, startTime: 100, endTime: 200 }, message = (name, body) => session().client.emit('message', { seq: 0, name, body });
  message('SCTradeOpen', { trade }); message('SCAllActivity', { festivalActivities: [] }); assert.deepEqual(session().client.tradeWindow, trade);

  // 服务器维护：继续重试，恢复后自动接着跑。
  before = logins; loginError = Object.assign(new Error('服务器维护中'), { loginResponse: { result: 1 } }); dropConnection(session().client);
  await waitFor(() => logins >= before + 3, '维护时继续重试'); assert.equal(automation().enabled, true); loginError = null;
  await waitFor(() => session().client?.connected && session().loop.running, '维护结束后继续挂机');
  await post('/api/loop/stop?account=a', { confirm: true }); await session().loop.job;

} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('connection loss ok: stops without reconnect by default; optional reconnect only recovers network drops');
