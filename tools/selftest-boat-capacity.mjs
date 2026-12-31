// 船只采集的原料上限以服务器给出的数值为准。
import assert from 'node:assert/strict';
import { serviceBoats } from '../src/boats.mjs';
const table = data => ({ data });
const config = { materialName: id => id, tables: { BuildingCfg: table(['仓库', '潜水船'].map(buildingType => ({ buildingType }))), BuildingUpgradeCfg: table([{ buildingType: '仓库', level: 1, effect: [['资源储量上限', 1000]] }]),
  DiveLevelCfg: table([{ level: 2, reduceTime: 300 }]), DiveParamCfg: table([{ paramName: '自动潜水', paramValue: 2 }]), SalvageLevelCfg: table([]), SalvageParamCfg: table([]) } };
async function run(effects, stock = 1100) {
  let sent = null; const reports = [];
  await serviceBoats({ request: async (name, body) => {
    if (name === 'OnWaterRequest') return { building: [{ buildingId: '1仓库', level: 1 }, { buildingId: '1潜水船', level: 1 }], divingLevel: { level: 2 } };
    if (name === 'AllItemRequest') return { items: ['海藻', '金属', '玻璃'].map(itemId => ({ itemId, num: stock })) };
    if (name === 'GameEffectRequest') { if (!effects) throw new Error('未同步'); return { effects }; }
    sent = body.reward.asset; return { reward: { asset: sent } };
  } }, config, key => key === 'autoDive', entry => reports.push(entry));
  return { sent, reports };
}
assert.equal((await run([{ id: 16, value: 1500 }])).sent.reduce((n, a) => n + a.num, 0), 300, '超过建筑估算仍有空间就继续采');
assert.equal((await run([{ id: 16, value: 1150 }])).sent[0].num, 50, '不超过服务器上限');
const full = await run([{ id: 16, value: 1100 }]); assert.equal(full.sent, null); assert.match(full.reports[0].reason, /没有可补空间/);
assert.equal((await run(null)).sent, null, '读不到上限时按建筑保守估算');
console.log('船只原料上限专项通过');
