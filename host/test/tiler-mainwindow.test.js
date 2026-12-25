'use strict';
/**
 * 平铺引擎认主窗口：窗口列表换成假的，照 2026-12-24 那台电脑上的实际情况摆（docs/05 的 2.85）。
 * 只建引擎、看 status()，不 start()，不动任何窗口。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const opts = { skip: process.platform === 'win32' ? false : '平铺只有 Windows 版有' };

/** 主窗口、会话窗口、Claude 自己藏着的小辅助窗口（标题也是"Claude"，有标题栏样式，但不能激活） */
const MAIN = { hwnd: 1, title: '会话甲 — Claude', style: 0x14c70000, ex: 0x00280100, visible: true, rect: [0, 0, 865, 1398] };
const SESSION = { hwnd: 2, title: '会话甲', style: 0x14c70000, ex: 0x00200100, visible: true, rect: [865, 0, 1730, 1398] };
const HELPER = { hwnd: 3, title: 'Claude', style: 0x04c70000, ex: 0x08200100, visible: false, rect: [3044, 266, 3122, 337] };

function fakeWindows(t, windows) {
  const win = require('../tiler/win');
  const of = (hwnd) => windows.find((w) => w.hwnd === hwnd);
  const fakes = {
    enumTopWindows: () => windows.map((w) => w.hwnd),
    getClass: () => 'Chrome_WidgetWin_1',
    getPidTid: () => ({ pid: 9, tid: 1 }),
    processName: () => 'claude.exe',
    getStyle: (h) => of(h).style,
    getExStyle: (h) => of(h).ex,
    getTitle: (h) => of(h).title,
    frameRect: (h) => of(h).rect,
    windowRect: (h) => of(h).rect,
    isWindow: (h) => !!of(h),
    isWindowVisible: (h) => of(h).visible,
    isIconic: (h) => !!of(h).iconic,
    isZoomed: () => false,
    isCloaked: () => false,
    isHungAppWindow: () => false,
    getOwner: () => 0,
  };
  for (const [name, fn] of Object.entries(fakes)) t.mock.method(win, name, fn);
}

test('启动时主窗口是最小化的：不把藏着的小辅助窗口认成主窗口，主窗口还原以后也不参与平铺', opts, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-mainwin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = [{ ...MAIN, iconic: true, rect: [-32000, -32000, -31842, -31974] }, SESSION, HELPER]; // 最小化的窗口只有 158x26，比辅助窗口还小
  fakeWindows(t, windows);
  const tiler = require('../tiler').createTiler({ configPath: path.join(dir, 'config.toml'), logFile: false, log: () => {}, dryRun: true });
  const skipOf = (hwnd) => tiler.status().split('\n').find((l) => l.startsWith(`  ${hwnd} `))?.trim().split(/\s+/)[1];
  assert.equal(skipOf(1), '主窗口');
  windows[0] = MAIN;
  assert.equal(skipOf(1), '主窗口');
  assert.equal(skipOf(2), '参与平铺');
  assert.equal(skipOf(3), undefined, '辅助窗口不列出来');
});
