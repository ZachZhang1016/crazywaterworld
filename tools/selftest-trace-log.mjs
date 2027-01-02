import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTraceLog, jsonPrefix } from '../src/trace-log.mjs';

// 截断文本必须与原写法逐字相同，海盗首杀恢复要靠它解析。
class Row { constructor() { this.a = 1; this.skip = undefined; this.fn = () => 1; } }
Row.prototype.inherited = 9;
const samples = [{}, [], null, 5, '字"\n', new Row(), [undefined, () => 1, null, NaN], { d: new Date(0), n: { x: [1, [2, { y: '引"号' }]] }, u: undefined, z: false },
  { b: Buffer.from('abc'), t: new Uint8Array([1, 2]) }, { s: '😀'.repeat(300) }, { rows: Array.from({ length: 500 }, (_, i) => ({ uid: { low: i, high: 1, unsigned: false }, name: '玩家' + i })) }];
for (const value of samples) for (const limit of [1, 7, 50, 400]) assert.equal(jsonPrefix(value, limit), JSON.stringify(value).slice(0, limit));
let touched = 0;
jsonPrefix(Array.from({ length: 10000 }, () => ({ get v() { touched++; return 1; } })), 400);
assert(touched < 300, '写够长度后不再遍历剩余内容');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-trace-log-'));
const file = path.join(dir, 'protocol.log');
const log = createTraceLog(file, { maxBytes: 1024 });
log.write('a'.repeat(700) + '\n');
log.write('b'.repeat(700) + '\n');
log.write('c'.repeat(700) + '\n');
await log.close();
const files = [file, file + '.1'];
assert.deepEqual(log.files, files);
for (const target of files) {
  const stat = fs.statSync(target);
  assert(stat.size > 0 && stat.size <= 1024, target + ' must stay within the size limit');
}
assert.match(fs.readFileSync(file, 'utf8'), /^c+$/m);
assert.match(fs.readFileSync(file + '.1', 'utf8'), /^b+$/m);

const oversized = path.join(dir, 'oversized.log');
fs.writeFileSync(oversized, 'o'.repeat(4096));
const trimmed = createTraceLog(oversized, { maxBytes: 1024 });
trimmed.write('z\n');
await trimmed.close();
assert(fs.statSync(oversized).size <= 1024);
assert.equal(fs.statSync(oversized).size, 2);

const empty = createTraceLog(path.join(dir, 'empty.log'), { maxBytes: 1024 });
assert.equal(fs.existsSync(path.join(dir, 'empty.log')), false, 'lazy: no file before the first write');
await empty.close();
console.log('protocol log rotation selftest ok: bounded files, rotation, oversized truncation and lazy open');
