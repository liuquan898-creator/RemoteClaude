'use strict';
/**
 * 被控端窗口里"自动隐藏主窗口"开关用的接口：改的是平铺配置文件的 hide_main_window。
 * 只建引擎、不 start()，不动任何窗口；配置写在系统临时目录里。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const opts = { skip: process.platform === 'win32' ? false : '平铺只有 Windows 版有' };

function setup(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-hidemain-'));
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, text, 'utf8');
  const logs = [];
  const tiler = require('../tiler').createTiler({ configPath: file, logFile: false, log: (m) => logs.push(m) });
  const changes = [];
  tiler.onChange((c) => changes.push(c.what));
  return { tiler, file, logs, changes, text: () => fs.readFileSync(file, 'utf8'), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('读出配置里现在开没开；旧模板留下的 true 照实显示成开着', opts, (t) => {
  const on = setup('# 改成 false 就不收。\nhide_main_window = true\n');
  t.after(on.done);
  assert.equal(on.tiler.hideMainWindow, true);
  const none = setup('gap = 8\n');
  t.after(none.done);
  assert.equal(none.tiler.hideMainWindow, false, '没写就是默认不收');
});

test('改开关：写进配置文件，注释和别的设置不动，并通知界面', opts, (t) => {
  const s = setup('# 说明\nhide_main_window = true # 行尾注释\ngap = 8\n');
  t.after(s.done);
  assert.equal(s.tiler.setHideMainWindow(false), true);
  assert.equal(s.tiler.hideMainWindow, false);
  assert.equal(s.text(), '# 说明\nhide_main_window = false # 行尾注释\ngap = 8\n');
  assert.deepEqual(s.changes, ['hide-main']);
  assert.equal(s.tiler.setHideMainWindow(false), true, '已经是这个值也算成功');
  assert.deepEqual(s.changes, ['hide-main'], '没变就不通知');
  assert.equal(s.tiler.setHideMainWindow(true), true);
  assert.equal(s.tiler.hideMainWindow, true);
});

test('配置文件写错了：改不成回 false，文件保持原样，日志里有原因', opts, (t) => {
  const broken = 'hide_main_window = = true\n';
  const s = setup(broken);
  t.after(s.done);
  assert.equal(s.tiler.setHideMainWindow(true), false);
  assert.equal(s.text(), broken);
  assert.ok(s.logs.some((m) => m.includes('自动隐藏主窗口没改成')), s.logs.join('\n'));
});
