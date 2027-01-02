import fs from 'node:fs';
import path from 'node:path';

// 结果与 JSON.stringify(value).slice(0, limit) 相同，但写够长度就停，不为大消息生成完整文本。
export function jsonPrefix(value, limit) {
  let text = '';
  const write = (item, inArray) => {
    if (typeof item?.toJSON === 'function') item = item.toJSON();
    if (typeof item === 'string') text += JSON.stringify(item.length > limit ? item.slice(0, limit + 1) : item);
    else if (item === null || typeof item !== 'object') text += JSON.stringify(item) ?? (inArray ? 'null' : '');
    else if (Array.isArray(item)) {
      text += '[';
      for (let i = 0; i < item.length && text.length < limit; i++) { if (i) text += ','; write(item[i], true); }
      text += ']';
    } else {
      text += '{';
      let first = true;
      for (const key in item) {
        if (text.length >= limit) break;
        if (!Object.hasOwn(item, key) || item[key] === undefined || ['function', 'symbol'].includes(typeof item[key])) continue;
        text += (first ? '' : ',') + JSON.stringify(key) + ':';
        first = false;
        write(item[key], false);
      }
      text += '}';
    }
  };
  write(value, false);
  return text.slice(0, limit);
}

// Two files alternate so a long-running console never has to rename an open
// stream on Windows. Each file is capped independently.
export function createTraceLog(file, { maxBytes = 5 * 1024 * 1024 } = {}) {
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : 5 * 1024 * 1024;
  const files = [file, file + '.1'];
  let index = 0, fd = null, bytes = 0, initialized = false;

  function trim(target) {
    try { if (fs.statSync(target).size > limit) fs.truncateSync(target, 0); } catch { /* 文件不存在 */ }
  }
  function open(truncate = false) {
    const target = files[index];
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (truncate) { try { fs.truncateSync(target, 0); } catch { /* 文件不存在 */ } }
    fd = fs.openSync(target, 'a');
    bytes = (() => { try { return fs.statSync(target).size; } catch { return 0; } })();
  }
  function initialize() {
    if (initialized) return;
    initialized = true;
    for (const target of files) trim(target);
  }
  function rotate() {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 忽略关闭错误 */ } fd = null; }
    index = 1 - index;
    try { fs.rmSync(files[index], { force: true }); } catch { /* 下一次打开会截断 */ }
    try { open(true); } catch { fd = null; bytes = 0; }
  }

  return {
    write(text) {
      initialize();
      const size = Buffer.byteLength(text);
      if (fd === null) {
        try { open(); } catch { return; }
      }
      if (bytes > 0 && bytes + size > limit) rotate();
      if (fd === null) return;
      try { fs.writeSync(fd, text); bytes += size; } catch { /* 协议日志不是功能 */ }
    },
    close() {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* 忽略关闭错误 */ } }
      fd = null;
      return Promise.resolve();
    },
    get files() { return [...files]; },
    get current() { return files[index]; },
  };
}
