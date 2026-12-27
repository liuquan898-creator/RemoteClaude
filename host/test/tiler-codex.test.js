'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const layout = require('../tiler/layout');
const { DEFAULTS } = require('../tiler/config');

// 运行实际的平铺引擎和布局算法。Win32、配置、时钟全部由内存替身提供，不加载原生模块。
const engine = new vm.Script(fs.readFileSync(path.join(__dirname, '..', 'tiler', 'index.js'), 'utf8'));
const C = {
  WS_CHILD: 1, WS_CAPTION: 2, WS_EX_TOOLWINDOW: 4, WS_EX_NOACTIVATE: 8,
  SWP_NOMOVE: 0x02, SWP_NOZORDER: 0x04, SWP_NOACTIVATE: 0x10, SWP_NOOWNERZORDER: 0x200, SWP_NOSENDCHANGING: 0x400,
  EVENT_OBJECT_CREATE: 1, EVENT_OBJECT_DESTROY: 2, EVENT_OBJECT_SHOW: 3, EVENT_OBJECT_HIDE: 4,
  EVENT_SYSTEM_MINIMIZESTART: 5, EVENT_SYSTEM_MINIMIZEEND: 6, EVENT_SYSTEM_FOREGROUND: 7,
};

function setup(t, config = {}, monitor = { rect: [0, 0, 1800, 900], work: [0, 0, 1800, 860], dpi: 96 }) {
  const windows = new Map();
  const trusted = new Map();
  const names = new Map();
  const actions = [], errors = [];
  const timers = new Set();
  let now = 1, callback;
  const noop = () => {};
  function add(hwnd, pid, title, extra = {}) {
    const w = { pid, title, rect: [10, 20, 410, 420], ...extra };
    windows.set(hwnd, w);
    return w;
  }
  function timer(fn, ms) {
    const entry = { at: now + ms, fn };
    timers.add(entry);
    return entry;
  }
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      now = next.at;
      timers.delete(next);
      next.fn();
      await new Promise(setImmediate);
    }
    now = end;
    assert.deepEqual(errors, []);
  }
  const win = {
    C, ensureDpiAware: noop, num: Number,
    enumTopWindows: () => [...windows.keys()],
    getClass: (h) => windows.get(h)?.cls || 'Chrome_WidgetWin_1',
    getTitle: (h) => windows.get(h).title,
    getPidTid: (h) => ({ pid: windows.get(h)?.pid, tid: h }),
    processName(pid, refresh) {
      if (refresh || !names.has(pid)) names.set(pid, ({ 1: 'claude.exe', 2: 'chatgpt.exe', 3: 'codex.exe' })[pid]);
      return names.get(pid);
    },
    getStyle: () => C.WS_CAPTION, getExStyle: (h) => windows.get(h).ex || 0,
    getOwner: (h) => windows.get(h).owner || 0, getRoot: (h) => h,
    frameRect: (h) => windows.get(h).rect, windowRect: (h) => windows.get(h).rect,
    isWindow: (h) => windows.has(h), isWindowVisible: (h) => !windows.get(h).hidden,
    isCloaked: () => false, isHungAppWindow: () => false,
    isIconic: (h) => !!windows.get(h).iconic, isZoomed: (h) => !!windows.get(h).zoomed,
    anyMouseButtonDown: () => false, inMoveSize: () => false, foregroundWindow: () => 0,
    enumMonitors: () => [{ handle: 1, number: 1, ...monitor }],
    monitorFromPoint: () => 1,
    registerWinEventProc: (cb) => (callback = cb), setWinEventHook: () => 1,
    unhookWinEvent: noop, unregisterCallback: noop,
    setWindowPos(h, after, x, y, width, height, flags) {
      if (flags & C.SWP_NOMOVE) actions.push(['raise', h]);
      else {
        actions.push(['move', h]);
        const w = windows.get(h);
        w.flags = flags;
        if (w.minWidth && !(flags & C.SWP_NOSENDCHANGING)) width = Math.max(width, w.minWidth);
        w.rect = [x, y, x + width, y + height];
      }
    },
    showWindow: (h) => { actions.push(['restore', h]); windows.get(h).zoomed = false; },
    showWindowAsync: (h) => actions.push(['restore', h]),
    postMessage: (h) => actions.push(['close', h]),
  };
  class Config {
    data = { ...DEFAULTS, arrange_on_start: false, delay_ms: 50, raise_all: false, ...config };
    reload() { return false; }
  }
  const module = { exports: {} };
  const deps = { fs: {}, path, './win': win, './layout': layout, './config': { Config } };
  engine.runInNewContext({
    module, require: (id) => deps[id], Date: { now: () => now },
    setTimeout: timer, clearTimeout: (entry) => timers.delete(entry),
  });
  const tiler = module.exports.createTiler({
    configPath: 'mock', logFile: false, log: (msg) => { if (msg.startsWith('错误')) errors.push(msg); },
    isCodexPopout: (hwnd, pid) => trusted.get(hwnd) === pid,
  });
  tiler.start();
  t.after(() => tiler.stop());
  return { add, trusted, names, windows, actions, advance, tiler, event: (type, h) => callback(1, type, h, 0, 0) };
}

test('Codex 先显示后核验才重排，沿用 Claude 的格子和新窗口顺序，不收起任何主窗口', async (t) => {
  const f = setup(t, { hide_main_window: true });
  f.add(1, 1, 'Claude');
  const claude = f.add(2, 1, '写测试', { rect: [800, 10, 1200, 510] });
  f.add(10, 2, 'ChatGPT');
  const popout = f.add(11, 2, '会话 — Claude'); // 标题像 Claude 主窗口也不能套用它的判定
  f.event(C.EVENT_OBJECT_SHOW, 11);
  f.tiler.codexOpened(10);
  await f.advance(100);
  assert.equal(f.tiler.stats.arranges, 0);
  f.trusted.set(11, 2);
  f.tiler.codexOpened(11);
  await f.advance(200);
  assert.deepEqual(f.actions, [['move', 2], ['move', 11]]);
  assert.deepEqual(claude.rect, [0, 0, 600, 860]);
  assert.deepEqual(popout.rect, [600, 0, 1200, 860]);
  f.windows.delete(11);
  f.event(C.EVENT_OBJECT_DESTROY, 11);
  await f.advance(100);
  assert.equal(f.tiler.stats.arranges, 2);
  assert.equal(f.tiler.stats.lastPlanSize, 1);
});

test('350% 缩放下自动平铺按三等分落位，仅核验过的 Codex 独立窗口跳过最小宽度调整', async (t) => {
  const f = setup(t, {}, { rect: [0, 0, 3840, 2160], work: [0, 0, 3840, 1992], dpi: 336 });
  const main = f.add(10, 2, 'ChatGPT');
  const first = f.add(11, 2, 'ChatGPT', { minWidth: 1680 });
  f.trusted.set(11, 2);
  f.tiler.codexOpened(11);
  await f.advance(500);
  assert.deepEqual(first.rect, [0, 0, 1280, 1992]);
  const claude = f.add(2, 1, '写测试', { rect: [1400, 0, 2200, 960] });
  const second = f.add(12, 2, 'ChatGPT', { minWidth: 1680 });
  f.trusted.set(12, 2);
  f.tiler.codexOpened(12);
  await f.advance(2000);
  assert.deepEqual(first.rect, [0, 0, 1280, 1992]);
  assert.deepEqual(claude.rect, [1280, 0, 2560, 1992]);
  assert.deepEqual(second.rect, [2560, 0, 3840, 1992]);
  const ordinary = C.SWP_NOZORDER | C.SWP_NOACTIVATE | C.SWP_NOOWNERZORDER;
  assert.equal(claude.flags, ordinary);
  assert.equal(second.flags, ordinary | C.SWP_NOSENDCHANGING);
  assert.equal(main.flags, undefined);
});

test('暂停时不自动平铺，手动重排和提到最前仍只处理已核验的独立窗口', async (t) => {
  const f = setup(t, {
    process_names: ['claude.exe', 'chatgpt.exe', 'codex.exe'], include_main_window: true,
    skip_maximized: true, raise_all: true, fill_screen: true,
  });
  f.add(10, 2, 'ChatGPT');
  f.add(12, 3, 'Codex');
  const popout = f.add(13, 3, '独立会话');
  f.add(14, 3, '另一个窗口');
  f.add(15, 3, '最大化', { zoomed: true });
  f.add(16, 2, '工具窗口', { ex: C.WS_EX_TOOLWINDOW });
  f.trusted.set(13, 3).set(14, 2).set(15, 3).set(16, 2);
  f.tiler.codexOpened(13);
  f.event(C.EVENT_SYSTEM_FOREGROUND, 13);
  f.tiler.setPaused(true);
  f.event(C.EVENT_OBJECT_SHOW, 13);
  f.tiler.codexOpened(13);
  await f.advance(500);
  assert.deepEqual(f.actions, []);
  const manual = f.tiler.arrange();
  await f.advance(200);
  assert.ok(await manual);
  assert.deepEqual(popout.rect, [0, 0, 1800, 860]);
  assert.deepEqual(f.actions, [['move', 13], ['raise', 15], ['raise', 13]]);
  f.trusted.clear();
  assert.equal(f.tiler.raiseAll(), 0);
});

test('核验在还原或延迟复查期间失效，停止对旧窗口的位置调整', async (t) => {
  const f = setup(t);
  const popout = f.add(11, 2, '会话', { zoomed: true });
  f.trusted.set(11, 2);
  f.tiler.codexOpened(11);
  await f.advance(50);
  assert.deepEqual(f.actions, [['restore', 11]]);
  f.trusted.clear();
  await f.advance(300);
  assert.deepEqual(f.actions, [['restore', 11]]);
  f.trusted.set(11, 2);
  f.event(C.EVENT_OBJECT_SHOW, 11);
  await f.advance(200);
  assert.deepEqual(f.actions, [['restore', 11], ['move', 11]]);
  popout.rect = [30, 0, 430, 400];
  f.trusted.clear();
  await f.advance(1500);
  assert.deepEqual(popout.rect, [30, 0, 430, 400]);
});

test('Codex 主窗口复用 Claude 的进程号，手动重排和提到最前时刷新缓存并排除', async (t) => {
  const f = setup(t, { include_main_window: true });
  f.add(10, 2, 'ChatGPT');
  f.names.set(2, 'claude.exe');
  const manual = f.tiler.arrange();
  await f.advance(200);
  await manual;
  f.names.set(2, 'claude.exe');
  assert.equal(f.tiler.raiseAll(), 0);
  assert.deepEqual(f.actions, []);
});

test('最小化还原事件服从暂停和临时保持设置，只有已核验窗口可触发重排', async (t) => {
  const f = setup(t);
  f.add(10, 2, '主窗口');
  f.add(11, 2, '独立会话');
  f.trusted.set(11, 2);
  f.tiler.hold(100);
  f.event(C.EVENT_SYSTEM_MINIMIZEEND, 11);
  await f.advance(150);
  f.event(C.EVENT_SYSTEM_MINIMIZEEND, 10);
  await f.advance(150);
  assert.equal(f.tiler.stats.arranges, 0);
  f.event(C.EVENT_SYSTEM_MINIMIZEEND, 11);
  await f.advance(200);
  assert.deepEqual(f.actions, [['move', 11]]);
});
