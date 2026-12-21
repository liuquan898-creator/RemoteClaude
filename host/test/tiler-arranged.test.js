'use strict';
/**
 * 平铺的 onArranged：每次重排摆完窗口以后通知（被控端用它收手机新建的会话窗口的侧边栏，sessions 的 afterArrange）。
 * 用演练模式（dryRun）：只读窗口、只算排法，不挪任何窗口；不 start()，不挂窗口事件。配置写在系统临时目录里。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const opts = { skip: process.platform === 'win32' ? false : '平铺只有 Windows 版有' };

test('重排完调 onArranged 的回调（带上原因）；取消订阅后不再调；回调出错不影响重排', opts, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-arranged-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, 'hide_main_window = false\nraise_all = false\n', 'utf8');
  const logs = [];
  const tiler = require('../tiler').createTiler({ configPath: file, logFile: false, log: (m) => logs.push(m), dryRun: true });
  const seen = [];
  const off = tiler.onArranged((e) => seen.push(e));
  tiler.onArranged(() => {
    throw new Error('boom');
  });
  const summary = await tiler.arrange('测试');
  assert.equal(typeof summary, 'string');
  assert.deepEqual(seen, [{ reason: '测试' }]);
  assert.ok(logs.some((m) => m.includes('onArranged 回调出错')), logs.join('\n'));
  off();
  await tiler.arrange('再一次');
  assert.deepEqual(seen, [{ reason: '测试' }]);
  tiler.stop();
});
