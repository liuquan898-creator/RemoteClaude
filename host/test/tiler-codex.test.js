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

function setup(t, { options, hooks, ...config } = {}, monitor = { rect: [0, 0, 1800, 900], work: [0, 0, 1800, 860], dpi: 96 }) {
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
    ...hooks,
    setWindowPos(h, after, x, y, width, height, flags) {
      if (flags & C.SWP_NOMOVE) actions.push(['raise', h]);
      else {
        actions.push(['move', h]);
        const w = windows.get(h);
        w.flags = flags;
        if (w.minWidth && !(flags & C.SWP_NOSENDCHANGING)) width = Math.max(width, w.minWidth);
        if (!w.refuseMove) w.rect = [x, y, x + width, y + height];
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
    ...options,
  });
  const started = tiler.start();
  t.after(() => tiler.stop());
  return { add, trusted, names, windows, actions, advance, tiler, started, event: (type, h) => callback(1, type, h, 0, 0) };
}

function recordPositions(arranged) {
  return (windows) => arranged.push(Array.from(windows, (w) => ({ hwnd: w.hwnd, pid: w.pid })));
}

// 只加载主进程的菜单、快捷键与平铺命令处理器，用内存替身接收注册的回调。
function controls(tiler) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  function section(from, until) {
    const start = source.indexOf(from);
    const end = source.indexOf(until, start);
    assert.ok(start >= 0 && end > start, from);
    return source.slice(start, end);
  }
  const keys = new Map(), commands = new Map();
  const context = {
    tiler, tray: null, tilerHotkey: '', showWindow() {}, editServer() {}, refreshTrayMenu() {},
    Menu: { buildFromTemplate: (items) => items }, updateMenuItems: () => [],
    globalShortcut: { register: (key, handler) => keys.set(key, handler) },
    ipcMain: { handle: (key, handler) => commands.set(key, handler) },
    platform: { features: { tiler: true } }, isOwnSender: () => true,
  };
  vm.runInNewContext([
    section('function tileOrderItems()', 'function editServer()'),
    section('function registerTileHotkey()', 'function createAndStartTiler()'),
    section("ipcMain.handle('rc:tile',", "ipcMain.handle('rc:hide-main-set',"),
    'registerTileHotkey();',
  ].join('\n'), context);
  return {
    item: (label) => context.trayMenu().find((item) => item.label?.startsWith(label)),
    hotkey: keys.get('Control+Alt+Shift+T'),
    remote: (op) => commands.get('rc:tile')({}, op),
  };
}

test('托盘、快捷键、控制端指令都重新枚举已恢复的旧子窗，始终不操作 Codex 主窗口', async (t) => {
  const f = setup(t, { hide_main_window: true, include_main_window: true });
  const ui = controls(f.tiler);
  f.add(10, 2, 'ChatGPT');
  const old = f.add(11, 2, 'ChatGPT', { rect: [0, 0, 600, 860] });
  const fresh = f.add(12, 2, 'ChatGPT');
  f.trusted.set(12, 2);
  f.tiler.codexOpened(12);
  await f.advance(200);
  const arrange = ui.item('立即重排').click();
  await f.advance(200);
  await arrange;
  assert.equal(f.tiler.stats.lastPlanSize, 1);
  assert.deepEqual(old.rect, [0, 0, 600, 860], '未核验的窗口保持原位');
  assert.deepEqual(fresh.rect, [600, 0, 1200, 860], '新子窗避让原来被占用的整列');
  assert.equal(ui.item('把所有会话').click(), 1);

  f.trusted.set(11, 2); // 旧窗重新核验成功，但下一次重排尚未发生
  assert.equal(ui.item('把所有会话').click(), 2);
  assert.equal(f.tiler.stats.lastPlanSize, 1, '提到最前不依赖或修改上次计划');
  assert.deepEqual(f.actions.slice(-2), [['raise', 12], ['raise', 11]]);
  ui.item('暂停自动平铺').click({ checked: true });
  assert.ok(f.tiler.paused);
  const key = ui.hotkey();
  await f.advance(200);
  await key;
  assert.deepEqual(fresh.rect, [600, 0, 1200, 860]);
  assert.deepEqual(old.rect, [0, 0, 600, 860]);
  for (const action of [
    () => ui.item('立即重排').click(),
    () => ui.item('屏幕顺序').submenu.find((item) => item.checked).click(),
    () => ui.remote('arrange'),
  ]) {
    fresh.rect = old.rect.slice();
    const result = action();
    await f.advance(200);
    await result;
    assert.deepEqual(fresh.rect, [600, 0, 1200, 860]);
    assert.ok(f.tiler.paused);
  }
  old.iconic = true;
  assert.ok(ui.remote('raise'));
  assert.deepEqual(f.actions.slice(-3), [['restore', 11], ['raise', 12], ['raise', 11]]);
  assert.ok(ui.remote('resume'));
  assert.ok(!f.tiler.paused);
  assert.ok(f.actions.every(([op, hwnd]) => op !== 'close' && hwnd !== 10));
});

test('主窗和两个子窗挤在第二列时，按屏幕顺序使用空列，保留主窗位置并避让边框', async (t) => {
  const center = { handle: 3, number: 3, rect: [2560, 0, 5120, 1440], work: [2560, 0, 5120, 1380], dpi: 120 };
  const right = { handle: 2, number: 2, rect: [5120, 273, 7040, 1353], work: [5120, 273, 7040, 1305], dpi: 96 };
  const left = { handle: 1, number: 1, rect: [0, 0, 2560, 1440], work: [0, 0, 2560, 1380], dpi: 120 };
  const f = setup(t, { monitor_order: 'center-right-left', hooks: {
    enumMonitors: () => [left, right, center], monitorFromPoint: (x) => x >= 5120 ? 2 : x < 2560 ? 1 : 3,
  } });
  const main = f.add(10, 2, 'ChatGPT', { rect: [3414, 0, 4271, 1380] });
  const first = f.add(11, 2, 'ChatGPT', { rect: [2560, 0, 3414, 1380] });
  const second = f.add(12, 2, 'ChatGPT', { rect: [3414, 0, 4267, 1380] });
  const third = f.add(13, 2, 'ChatGPT', { rect: [3414, 0, 4273, 1380] });
  for (const hwnd of [11, 12, 13]) f.trusted.set(hwnd, 2);
  f.tiler.scheduleCodexResume();
  await f.advance(700);
  assert.deepEqual(main.rect, [3414, 0, 4271, 1380]);
  assert.deepEqual(first.rect, [2560, 0, 3414, 1380]);
  assert.deepEqual(second.rect, [4271, 0, 5120, 1380]);
  assert.deepEqual(third.rect, [5120, 273, 5760, 1305]);
  assert.ok(!f.actions.some(([, hwnd]) => hwnd === 10));
  main.iconic = true;
  const manual = f.tiler.arrange();
  await f.advance(700);
  await manual;
  assert.deepEqual(second.rect, [3414, 0, 4267, 1380]);
  assert.deepEqual(third.rect, [4267, 0, 5120, 1380]);
});

test('列位不足时不为主窗保留空格，别的进程、最大化和普通浮动窗不改变平铺', async (t) => {
  const f = setup(t, { keep_monitor: true });
  const main = f.add(10, 2, 'ChatGPT', { rect: [0, 0, 600, 860] });
  for (const h of [11, 12, 13]) {
    f.add(h, 2, 'ChatGPT');
    f.trusted.set(h, 2);
  }
  async function check() {
    const manual = f.tiler.arrange();
    await f.advance(700);
    await manual;
    assert.deepEqual(f.windows.get(11).rect, [0, 0, 600, 860]);
    assert.deepEqual(f.windows.get(12).rect, [600, 0, 1200, 860]);
  }
  await check();
  f.windows.delete(13);
  main.zoomed = true;
  await check();
  main.zoomed = false;
  main.pid = 3;
  await check();
  main.pid = 2;
  main.rect = [20, 30, 530, 730];
  await check();
});

test('启动核验等待期间合并重排和提到最前，旧子窗占原位，保留新窗口顺序及所有手动请求', async (t) => {
  const gate = Promise.withResolvers();
  const f = setup(t, { arrange_on_start: true, raise_all: true, options: { pendingCodexRestore: () => gate.promise } });
  const old = f.add(11, 2, '旧子窗', { rect: [900, 30, 1400, 650] });
  const fresh = f.add(12, 2, '新子窗');
  f.trusted.set(12, 2);
  f.tiler.codexOpened(12);
  await f.advance(100);
  let answered = false;
  const first = f.tiler.arrange('托盘菜单').then((result) => { answered = true; return result; });
  const second = f.tiler.arrange('控制端');
  assert.equal(f.tiler.raiseAll(), 0);
  assert.equal(f.tiler.raiseAll(), 0);
  await f.advance(500);
  assert.equal(answered, false);
  assert.equal(f.tiler.stats.arranges, 0);
  assert.deepEqual(f.actions, []);
  f.trusted.set(11, 2);
  gate.resolve();
  await new Promise(setImmediate);
  await f.advance(2000);
  assert.ok(await first);
  assert.equal(await first, await second);
  assert.equal(f.tiler.stats.arranges, 1);
  assert.equal(f.tiler.stats.raises, 1);
  assert.deepEqual(old.rect, [0, 0, 600, 860]);
  assert.deepEqual(fresh.rect, [600, 0, 1200, 860]);
  assert.equal(f.tiler.raiseAll(), 2, '重复返回同一已就绪的 Promise 仍可直接操作');
});

test('只要求提到最前时也等旧子窗恢复，然后按当前登记重新枚举，不启动重排', async (t) => {
  const gate = Promise.withResolvers();
  const f = setup(t, { options: { pendingCodexRestore: () => gate.promise } });
  f.add(11, 2, '旧窗');
  f.add(12, 2, '后来失效');
  f.trusted.set(12, 2);
  assert.equal(f.tiler.raiseAll(), 0);
  f.tiler.setPaused(true);
  f.trusted.delete(12);
  f.trusted.set(11, 2);
  gate.resolve();
  await new Promise(setImmediate);
  await f.advance(250);
  assert.deepEqual(f.actions, [['raise', 11]]);
  assert.equal(f.tiler.stats.arranges, 0);
});

test('自动重排和手动提到最前一起等待时，核验结束前后暂停都只取消自动请求', async (t) => {
  for (const before of [true, false]) {
    const gate = Promise.withResolvers();
    const f = setup(t, { arrange_on_start: true, raise_all: true, options: { pendingCodexRestore: () => gate.promise } });
    f.add(11, 2, '恢复的旧窗');
    await f.advance(200);
    assert.equal(f.tiler.raiseAll(), 0);
    if (before) f.tiler.setPaused(true);
    f.trusted.set(11, 2);
    gate.resolve();
    await new Promise(setImmediate);
    if (!before) f.tiler.setPaused(true); // 恢复已完成，合并的重排计时器尚未执行
    await f.advance(300);
    assert.deepEqual(f.actions, [['raise', 11]]);
    assert.equal(f.tiler.stats.arranges, 0);
  }
});

test('同一平铺引擎里重新启用 Codex，新的核验也要等，已完成的同一个 Promise 不再等待', async (t) => {
  let current = Promise.withResolvers();
  const f = setup(t, { options: { pendingCodexRestore: () => current.promise } });
  for (const h of [11, 12]) {
    if (h === 12) current = Promise.withResolvers();
    f.add(h, 2, '待恢复');
    const action = f.tiler.arrange();
    assert.equal(f.tiler.raiseAll(), 0);
    await f.advance(150);
    assert.deepEqual(f.actions, []);
    f.trusted.set(h, 2);
    current.resolve();
    await new Promise(setImmediate);
    await f.advance(300);
    assert.ok(await action);
    assert.equal(f.tiler.stats.lastPlanSize, h - 10);
    assert.ok(f.actions.some(([op, hwnd]) => op === 'raise' && hwnd === h));
    assert.equal(f.tiler.raiseAll(), h - 10);
    f.actions.length = 0;
  }
});

test('启动核验未完时暂停会取消自动重排和前台联动，保留手动重排', async (t) => {
  for (const manual of [false, true]) {
    const gate = Promise.withResolvers();
    const f = setup(t, { raise_all: true, options: { pendingCodexRestore: () => gate.promise } });
    f.add(11, 2, '子窗');
    f.trusted.set(11, 2);
    f.tiler.codexOpened(11);
    f.event(C.EVENT_SYSTEM_FOREGROUND, 11);
    const action = manual && f.tiler.arrange();
    await f.advance(200);
    f.tiler.setPaused(true);
    gate.resolve();
    await new Promise(setImmediate);
    await f.advance(250);
    if (!manual) {
      assert.deepEqual(f.actions, []);
      f.tiler.setPaused(false);
      await f.advance(250);
    } else assert.ok(await action);
    assert.deepEqual(f.actions, [['move', 11], ['raise', 11]]);
  }
});

test('停机清理旧核验和等待者，重启后旧 Promise 返回不干扰新一轮', async (t) => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  let current = first;
  const f = setup(t, { options: { pendingCodexRestore: () => current.promise } });
  f.add(11, 2, '旧子窗');
  f.trusted.set(11, 2);
  const aborted = f.tiler.arrange();
  f.tiler.raiseAll();
  await f.advance(100);
  f.tiler.stop();
  assert.equal(await aborted, null);
  current = second;
  f.tiler.start();
  const active = f.tiler.arrange();
  await f.advance(100);
  first.resolve();
  await new Promise(setImmediate);
  await f.advance(200);
  assert.deepEqual(f.actions, []);
  second.resolve();
  await new Promise(setImmediate);
  await f.advance(200);
  assert.ok(await active);
  assert.deepEqual(f.actions, [['move', 11]]);
});

test('无旧窗、查询出错或核验失败时 Claude 仍可正常重排', async (t) => {
  for (const mode of ['none', 'throw', 'reject']) {
    const logs = [];
    const f = setup(t, { options: {
      log: (msg) => logs.push(msg),
      pendingCodexRestore() {
        if (mode === 'throw') throw new Error('query');
        if (mode === 'reject') return Promise.reject(new Error('restore'));
        return null;
      },
    } });
    f.add(1, 1, 'Claude');
    f.add(2, 1, '写测试');
    f.add(10, 2, 'Codex');
    const action = f.tiler.arrange();
    await f.advance(300);
    assert.ok(await action);
    assert.deepEqual(f.actions, [['move', 2]]);
    assert.equal(logs.filter((s) => s.startsWith('错误')).length, mode === 'none' ? 0 : 1);
    f.tiler.raiseAll();
    await new Promise(setImmediate);
    assert.deepEqual(f.actions.slice(1), [['raise', 2]]);
  }
});

test('连续开窗时各自在最初的期限复查，按最新列宽纠偏，不再挪动后来手动移动的窗口', async (t) => {
  const f = setup(t, { fill_screen: true });
  const first = f.add(11, 2, '先开');
  f.trusted.set(11, 2);
  f.tiler.codexOpened(11);
  await f.advance(55);
  const second = f.add(12, 2, '先开窗仍在落位时打开');
  f.trusted.set(12, 2);
  f.tiler.codexOpened(12);
  await f.advance(545);
  assert.equal(f.tiler.stats.arranges, 2);
  assert.deepEqual(first.rect, [0, 0, 900, 860]);
  assert.deepEqual(second.rect, [900, 0, 1800, 860]);
  for (let i = 0; i < 3; i++) {
    const done = f.tiler.arrange();
    await f.advance(200);
    await done;
  }
  first.rect = second.rect.slice(); // 第一扇窗加载完，自行挪回第二扇窗的位置
  await f.advance(200); // 1400 ms。第一扇窗复查的期限 1370 ms，第二扇 1540 ms
  assert.deepEqual(first.rect, [0, 0, 900, 860]);
  second.rect = first.rect.slice();
  await f.advance(350);
  assert.deepEqual(second.rect, [900, 0, 1800, 860]);
  first.rect = [120, 40, 1020, 860];
  await f.advance(2000);
  assert.deepEqual(first.rect, [120, 40, 1020, 860]);
});

test('后续重排保留复查时，用户拖动、隐藏、暂停、停机仍取消纠偏', async (t) => {
  for (const mode of ['drag', 'hide', 'pause', 'stop']) {
    let dragging = false;
    const f = setup(t, { hooks: { inMoveSize: () => dragging } });
    const w = f.add(11, 2, '新窗');
    f.trusted.set(11, 2);
    f.tiler.codexOpened(11);
    await f.advance(200);
    const next = f.tiler.arrange();
    await f.advance(200);
    await next;
    w.rect = [240, 0, 840, 860];
    if (mode === 'drag') dragging = true;
    if (mode === 'hide') f.event(C.EVENT_OBJECT_HIDE, 11);
    if (mode === 'pause') f.tiler.setPaused(true);
    if (mode === 'stop') f.tiler.stop();
    if (mode === 'hide') w.hidden = true;
    await f.advance(1800);
    dragging = false;
    await f.advance(1000);
    assert.deepEqual(w.rect, [240, 0, 840, 860], mode);
  }
});

// 这台电脑两次真实的三屏布局，主屏都在最左。枚举故意按设备号返回，不能依赖数组顺序。
function threeScreens(replaced) {
  const screen = (n, rect, work, dpi, primary = false) =>
    ({ handle: 100 + n, device: '\\\\.\\DISPLAY' + n, rect, work, dpi, primary });
  const left = screen(replaced ? 1 : 2, [0, 0, 2560, 1440], [0, 0, 2560, 1380], 120, true);
  return replaced ? [
    left,
    screen(2, [5120, 273, 7040, 1353], [5120, 273, 7040, 1305], 96),
    screen(3, [2560, 0, 5120, 1440], [2560, 0, 5120, 1380], 120),
  ] : [
    screen(1, [2560, -234, 6400, 1926], [2560, -234, 6400, 1854], 144),
    left,
    screen(3, [6400, 0, 8320, 1080], [6400, 0, 8320, 1032], 96),
  ];
}

function threeScreenTiler(t, replaced, order = 'center-right-left') {
  let monitors = threeScreens(replaced);
  const f = setup(t, {
    monitor_order: order,
    hooks: {
      enumMonitors: () => monitors,
      // 中间屏从 4K 换成 2K 后，原来最右侧的坐标会超出桌面，和 Win32 一样取最近的屏。
      monitorFromPoint: (x, y) => monitors[layout.monitorIndexOf([x, y, x, y], monitors)].handle,
    },
    options: {
      onCodexShown(hwnd, pid) {
        f.trusted.set(hwnd, pid);
        f.tiler.codexOpened(hwnd);
      },
    },
  });
  f.add(10, 2, '主窗口');
  async function open(hwnd, mobile = false) {
    f.add(hwnd, 2, '会话 ' + hwnd);
    f.event(C.EVENT_OBJECT_SHOW, hwnd);
    if (mobile) {
      f.trusted.set(hwnd, 2);
      f.tiler.codexOpened(hwnd);
    }
    await f.advance(250);
  }
  return { ...f, open, replace: () => { monitors = threeScreens(true); } };
}

test('三屏编号从左到右由 2/1/3 变为 1/3/2 后，右键和手机新窗仍按中、右、左每屏三个放置', async (t) => {
  const left = [0, 0, 854, 1380];
  const middle = [2560, 0, 3414, 1380];
  const right = [5120, 273, 5760, 1305];
  for (const [replaced, order, expected] of [
    [false, 'center-right-left', [[2560, -234, 3840, 1854], [6400, 0, 7040, 1032], left]],
    [true, 'center-right-left', [middle, right, left]],
    [true, [1, 3, 2], [left, middle, right]], // 用户明确指定编号时仍然按数字排
  ]) {
    const f = threeScreenTiler(t, replaced, order);
    for (let hwnd = 11; hwnd <= 17; hwnd++) await f.open(hwnd, hwnd % 2 === 0);
    assert.equal(f.tiler.stats.arranges, 7);
    assert.deepEqual([11, 14, 17].map((hwnd) => f.windows.get(hwnd).rect), expected, String(order));
    assert.ok(f.actions.every(([, hwnd]) => hwnd !== 10));
  }
});

test('多次显示器变更合并刷新一次菜单，有已平铺的窗口时按新屏幕位置重排，停机取消通知', async (t) => {
  const f = threeScreenTiler(t, false);
  let refreshed = 0;
  f.tiler.onChange(({ what }) => { if (what === 'displays') refreshed++; });
  f.tiler.displaysChanged();
  await f.advance(1300);
  assert.equal(refreshed, 1);
  assert.equal(f.tiler.stats.arranges, 0, '没有排过窗口时只刷新菜单');
  for (let hwnd = 11; hwnd <= 17; hwnd++) await f.open(hwnd);
  await f.advance(1500);
  assert.deepEqual(f.windows.get(11).rect, [2560, -234, 3840, 1854]);
  f.replace();
  f.tiler.displaysChanged();
  await f.advance(300);
  f.tiler.displaysChanged();
  await f.advance(300);
  assert.equal(refreshed, 1);
  await f.advance(1300);
  assert.equal(refreshed, 2);
  assert.equal(f.tiler.stats.arranges, 8, '七次新开和一次换屏重排');
  assert.deepEqual(f.windows.get(11).rect, [2560, 0, 3414, 1380]);
  assert.deepEqual(f.windows.get(14).rect, [5120, 273, 5760, 1305]);
  assert.deepEqual(f.windows.get(17).rect, [0, 0, 854, 1380]);
  f.tiler.displaysChanged();
  f.tiler.stop();
  await f.advance(1500);
  assert.equal(refreshed, 2);
  assert.equal(f.tiler.stats.arranges, 8);
});

test('暂停期间换屏只刷新菜单，重新点选同一个屏幕顺序仍按新布局手动重排', async (t) => {
  const f = threeScreenTiler(t, false);
  let refreshed = 0;
  f.tiler.onChange(({ what }) => { if (what === 'displays') refreshed++; });
  await f.open(11);
  f.tiler.setPaused(true);
  f.replace();
  f.tiler.displaysChanged();
  await f.advance(1300);
  assert.equal(refreshed, 1);
  assert.equal(f.tiler.stats.arranges, 1);
  assert.deepEqual(f.windows.get(11).rect, [2560, -234, 3840, 1854]);
  assert.equal(f.tiler.setMonitorOrder('center-right-left'), true);
  await f.advance(300);
  assert.equal(f.tiler.stats.arranges, 2);
  assert.equal(f.tiler.paused, true);
  assert.deepEqual(f.windows.get(11).rect, [2560, 0, 3414, 1380]);
});

test('仅 SHOW/DESTROY 钩子失败即启动失败并清理回调，主进程重试后可正常平铺', async (t) => {
  let missing = true, released = 0;
  const active = new Set(), logs = [];
  const f = setup(t, {
    arrange_on_start: true,
    options: { log: (msg) => logs.push(msg) },
    hooks: {
      setWinEventHook(min, max) {
        if (missing && min === C.EVENT_OBJECT_CREATE && max === C.EVENT_OBJECT_HIDE) return 0;
        active.add(min);
        return min;
      },
      unhookWinEvent: (h) => active.delete(h),
      unregisterCallback: () => released++,
    },
  });
  assert.equal(f.started, false);
  assert.equal(active.size, 0);
  assert.ok(logs.some((line) => line.includes('窗口创建/销毁/显示/隐藏')));
  f.add(11, 2, '独立会话');
  f.trusted.set(11, 2);
  f.event(C.EVENT_OBJECT_SHOW, 11);
  await f.advance(2050);
  assert.equal(released, 1);
  assert.equal(f.tiler.stats.arranges, 0);
  missing = false;
  assert.equal(f.tiler.start(), true);
  assert.equal(active.size, 3);
  await f.advance(200);
  assert.deepEqual(f.actions, [['move', 11]]);
  f.tiler.stop();
  assert.equal(active.size, 0);
});

test('最小化和前台切换钩子失败仍保留 SHOW 自动平铺与 DESTROY 清理', async (t) => {
  const logs = [], destroyed = [];
  const f = setup(t, {
    options: { log: (msg) => logs.push(msg), onCodexDestroyed: (h) => destroyed.push(h) },
    hooks: {
      setWinEventHook(min) {
        if (min === C.EVENT_SYSTEM_MINIMIZESTART) return 0;
        if (min === C.EVENT_SYSTEM_FOREGROUND) throw new Error('unavailable');
        return 1;
      },
    },
  });
  assert.equal(f.started, true);
  assert.equal(logs.filter((line) => line.includes('安装窗口事件钩子失败')).length, 2);
  f.add(11, 2, '独立会话');
  f.trusted.set(11, 2);
  f.event(C.EVENT_OBJECT_SHOW, 11);
  await f.advance(200);
  assert.deepEqual(f.actions, [['move', 11]]);
  f.event(C.EVENT_OBJECT_DESTROY, 11);
  assert.deepEqual(destroyed, [11]);
});

test('手动弹出的 Codex 顶层窗口在 SHOW 回调外核验，重复 SHOW 和核验通知只重排一次', async (t) => {
  const shown = [], arranged = [];
  const f = setup(t, { options: {
    onCodexShown: (hwnd, pid) => shown.push([hwnd, pid]),
    onCodexArranged: recordPositions(arranged),
  } });
  f.add(10, 2, 'ChatGPT');
  f.add(11, 2, 'ChatGPT'); // 同名，未核验前均不得平铺
  f.add(12, 2, '提示', { ex: C.WS_EX_NOACTIVATE });
  f.add(13, 2, '工具', { ex: C.WS_EX_TOOLWINDOW });
  f.add(14, 2, '对话框', { owner: 10 });
  f.add(15, 2, '隐藏', { hidden: true });
  f.names.set(2, 'claude.exe'); // 刚好复用 Claude 的 PID
  for (const hwnd of [10, 11, 11, 12, 13, 14, 15]) f.event(C.EVENT_OBJECT_SHOW, hwnd);
  assert.deepEqual(shown, []);
  await f.advance(100);
  f.event(C.EVENT_OBJECT_SHOW, 11);
  await f.advance(100);
  assert.deepEqual(shown, [[10, 2], [11, 2]]);
  assert.equal(f.tiler.stats.arranges, 0);
  f.trusted.set(11, 2);
  f.tiler.codexOpened(11);
  await f.advance(30);
  f.event(C.EVENT_OBJECT_SHOW, 11);
  await f.advance(20);
  assert.deepEqual(f.actions, [['move', 11]]);
  assert.deepEqual(arranged, []);
  await f.advance(120);
  f.event(C.EVENT_OBJECT_SHOW, 11);
  f.tiler.codexOpened(11);
  await f.advance(500);
  assert.equal(f.tiler.stats.arranges, 1);
  assert.deepEqual(arranged, [[{ hwnd: 11, pid: 2 }]]);
});

test('隐藏、销毁、PID 变更、自动弹窗已核验和停机均取消待核验通知，销毁同步释放旧句柄', async (t) => {
  const shown = [], destroyed = [];
  const f = setup(t, { options: {
    onCodexShown: (hwnd, pid) => shown.push([hwnd, pid]),
    onCodexDestroyed: (hwnd) => {
      destroyed.push(hwnd);
      f.trusted.delete(hwnd);
    },
  } });
  for (const hwnd of [11, 12, 13, 14]) {
    f.add(hwnd, 3, 'Codex');
    f.event(C.EVENT_OBJECT_SHOW, hwnd);
  }
  f.event(C.EVENT_OBJECT_HIDE, 11);
  f.event(C.EVENT_OBJECT_DESTROY, 12);
  f.add(13, 2, 'ChatGPT');
  f.trusted.set(14, 3);
  f.tiler.codexOpened(14);
  await f.advance(200);
  assert.deepEqual(shown, []);
  assert.deepEqual(f.actions, [['move', 14]]);
  f.event(C.EVENT_OBJECT_DESTROY, 14);
  assert.deepEqual(destroyed, [12, 14]);
  assert.equal(f.trusted.has(14), false);
  f.add(14, 3, '同进程复用旧句柄');
  for (const hwnd of [11, 13, 14]) f.event(C.EVENT_OBJECT_SHOW, hwnd);
  await f.advance(100);
  assert.deepEqual(shown, [[11, 3], [13, 2], [14, 3]]);
  f.event(C.EVENT_OBJECT_SHOW, 12);
  f.tiler.stop();
  f.event(C.EVENT_OBJECT_SHOW, 12);
  await f.advance(100);
  assert.equal(shown.length, 3);
});

test('暂停期间核验不自动重排，手动重排通知真实落位的 Codex，Claude 回调独立执行', async (t) => {
  const arranged = [], reasons = [];
  const f = setup(t, { auto_arrange: false, options: {
    onCodexShown: (hwnd, pid) => {
      f.trusted.set(hwnd, pid);
      f.tiler.codexOpened(hwnd);
    },
    onCodexArranged: recordPositions(arranged),
  } });
  f.tiler.onArranged(({ reason }) => reasons.push(reason));
  f.add(1, 1, 'Claude');
  f.add(2, 1, 'Claude 会话');
  f.add(10, 3, 'Codex');
  f.add(11, 3, 'Codex');
  f.event(C.EVENT_OBJECT_SHOW, 11);
  await f.advance(500);
  assert.equal(f.trusted.get(11), 3);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(arranged, []);
  const manual = f.tiler.arrange('快捷键');
  await f.advance(200);
  assert.ok(await manual);
  assert.deepEqual(f.actions, [['move', 2], ['move', 11]]);
  assert.deepEqual(reasons, ['快捷键']);
  assert.deepEqual(arranged, [[{ hwnd: 11, pid: 3 }]]);
  f.tiler.setPaused(false);
  await f.advance(200);
  assert.equal(f.tiler.stats.arranges, 1, '手动已落位，恢复不重复重排');
});

test('暂停打断自动重排时，恢复后已经在格子里的 Codex 也能收到落位通知', async (t) => {
  const arranged = [];
  const f = setup(t, { options: { onCodexArranged: recordPositions(arranged) } });
  f.add(11, 2, '正在落位');
  f.trusted.set(11, 2);
  f.tiler.codexOpened(11);
  await f.advance(55);
  assert.deepEqual(f.actions, [['move', 11]]);
  f.tiler.setPaused(true);
  await f.advance(200);
  assert.deepEqual(arranged, []);
  f.tiler.setPaused(false);
  await f.advance(200);
  assert.deepEqual(arranged, [[{ hwnd: 11, pid: 2 }]]);
  assert.deepEqual(f.actions, [['move', 11]], '原有格子无需再次挪动');
});

test('暂停取消延迟复查时，恢复只补排仍未落位的 Codex', async (t) => {
  const arranged = [];
  const f = setup(t, { options: { onCodexArranged: recordPositions(arranged) } });
  const w = f.add(11, 2, '跨屏校正中', { refuseMove: true });
  f.trusted.set(11, 2);
  f.tiler.codexOpened(11);
  await f.advance(500);
  f.tiler.setPaused(true);
  w.refuseMove = false;
  await f.advance(2000);
  assert.deepEqual(arranged, []);
  f.tiler.setPaused(false);
  await f.advance(200);
  assert.deepEqual(w.rect, [0, 0, 600, 860]);
  assert.deepEqual(arranged, [[{ hwnd: 11, pid: 2 }]]);
});

test('恢复时合并暂停前排队和暂停期间新核验的 Codex，跨屏校正后通知所有落位窗口', async (t) => {
  const arranged = [];
  const f = setup(t, { options: { onCodexArranged: recordPositions(arranged) } });
  for (const hwnd of [11, 12, 13]) {
    f.add(hwnd, 2, '会话');
    f.trusted.set(hwnd, 2);
  }
  f.tiler.codexOpened(11);
  f.tiler.setPaused(true);
  f.tiler.codexOpened(12);
  f.event(C.EVENT_OBJECT_SHOW, 13);
  await f.advance(200);
  assert.deepEqual(f.actions, []);
  f.tiler.setPaused(false);
  await f.advance(80);
  f.windows.get(13).rect = [1200, 0, 1968, 860]; // 跨屏后应用按新 DPI 自行改宽
  await f.advance(100);
  assert.deepEqual(arranged, []);
  assert.deepEqual(f.windows.get(13).rect, [1200, 0, 1800, 860]);
  await f.advance(120);
  assert.equal(f.tiler.stats.arranges, 1);
  assert.deepEqual(arranged, [[{ hwnd: 11, pid: 2 }, { hwnd: 12, pid: 2 }, { hwnd: 13, pid: 2 }]]);
});

test('恢复时仅有 Claude、已失效、隐藏、已最小化或已销毁的 Codex 不触发补排', async (t) => {
  const f = setup(t, { auto_arrange: false });
  f.add(1, 1, 'Claude');
  f.add(2, 1, 'Claude 会话');
  f.event(C.EVENT_OBJECT_SHOW, 2);
  for (const hwnd of [10, 11, 12, 13]) {
    f.add(hwnd, 2, '会话');
    f.trusted.set(hwnd, 2);
    f.tiler.codexOpened(hwnd);
  }
  f.trusted.delete(10);
  f.windows.get(11).hidden = true;
  f.windows.get(12).iconic = true;
  f.event(C.EVENT_OBJECT_DESTROY, 13);
  f.add(13, 2, '同进程复用句柄');
  f.tiler.setPaused(false);
  await f.advance(500);
  assert.equal(f.tiler.stats.arranges, 0);
  assert.deepEqual(f.actions, []);
});

test('只对真实落位且核验仍有效的窗口收侧栏，延迟复查修正后再通知', async (t) => {
  const arranged = [];
  const f = setup(t, { options: { onCodexArranged: recordPositions(arranged) } });
  const popout = f.add(11, 2, '暂时不能移动', { refuseMove: true });
  f.add(12, 2, '核验失效');
  f.add(13, 2, '已最小化');
  f.trusted.set(11, 2).set(12, 2).set(13, 2);
  f.tiler.codexOpened(11);
  await f.advance(50);
  f.trusted.delete(12);
  f.windows.get(13).iconic = true;
  await f.advance(500);
  assert.deepEqual(arranged, []);
  popout.refuseMove = false;
  await f.advance(1500);
  assert.deepEqual(arranged, [[{ hwnd: 11, pid: 2 }]]);
});

test('演练模式、自动重排期间暂停或停机都不通知收侧栏', async (t) => {
  for (const mode of ['dryRun', 'pause', 'stop']) {
    const arranged = [];
    const f = setup(t, { options: { dryRun: mode === 'dryRun', onCodexArranged: recordPositions(arranged) } });
    f.add(11, 2, '独立会话');
    f.trusted.set(11, 2);
    f.tiler.codexOpened(11);
    await f.advance(50);
    if (mode === 'pause') {
      f.add(12, 2, '重排中打开的新会话');
      f.trusted.set(12, 2);
      f.tiler.codexOpened(12);
      await f.advance(50); // 正忙，下一次重排已排队
      f.tiler.setPaused(true);
    }
    if (mode === 'stop') f.tiler.stop();
    await f.advance(2000);
    assert.deepEqual(arranged, [], mode);
    assert.equal(f.tiler.stats.arranges, 1, mode);
  }
});

test('Codex 核验和落位回调失败时，原有重排通知仍独立完成', async (t) => {
  const errors = [], reasons = [];
  const f = setup(t, { options: {
    log: (msg) => { if (msg.startsWith('错误')) errors.push(msg); },
    onCodexShown: async () => { throw new Error('probe failed'); },
    onCodexArranged: () => { throw new Error('sidebar failed'); },
  } });
  f.tiler.onArranged(({ reason }) => reasons.push(reason));
  f.add(10, 2, '主窗口');
  f.add(11, 2, '独立会话');
  f.trusted.set(11, 2);
  f.event(C.EVENT_OBJECT_SHOW, 10);
  f.event(C.EVENT_OBJECT_SHOW, 11);
  await f.advance(200);
  assert.deepEqual(reasons, ['新窗口']);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /onCodexShown/);
  assert.match(errors[1], /onCodexArranged/);
});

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
