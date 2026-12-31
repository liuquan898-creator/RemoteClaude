'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { createCodex } = require('../sessions/codex');
const { createWindowSessions } = require('../sessions/codex-windows');
const { createManualWindows } = require('../sessions/codex-manual');
const { createCodexSidebar } = require('../sessions/codex-sidebar');
const { titleHash } = require('../sessions/codex-return');

// 用真实的窗口登记、平铺回调和侧栏调度，替换桌面日志、索引、窗口和 UIA。
const source = new vm.Script(fs.readFileSync(path.join(__dirname, '../sessions/codex-tiling.js'), 'utf8'));
const rows = [
  { id: '01234567-1234-1234-1234-000000000001', title: '桌面会话' },
  { id: '01234567-1234-1234-1234-000000000002', title: '手机会话' },
];
const pid = 42;

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const windows = new Map([[10, titleHash(rows[1])]]);
  const state = { online: true, fg: 10, opened: [], collapsed: [], logs: 0 };
  const native = {
    enumCodexWindows: () => [...windows.keys()].map((hwnd) => ({ hwnd, pid })),
    windowPid: (h) => windows.has(h) ? pid : 0,
    isCodexWindow: (h) => windows.has(h), isIconic: () => false, foreground: () => state.fg,
    frameBounds: () => ({ width: 1280 }), windowDpi: () => 336,
  };
  const probe = { header: async (h) => windows.get(h), close() {} };
  const read = () => rows;
  const onPopout = (h) => state.opened.push(h);
  const log = () => {};
  function show(hwnd, row) {
    windows.set(hwnd, titleHash(row));
    state.fg = hwnd;
    tiling.hooks.onCodexShown(hwnd, pid);
  }
  const automatic = createWindowSessions({
    native, enabled: () => state.online, onPopout, probe, wait: async () => {},
    invoke: async () => { show(12, rows[1]); return true; },
  });
  const codex = createCodex({
    native, enabled: () => true, bindings: automatic, read, log, wait: async () => {},
    openUrl: async () => { state.fg = 10; },
  });
  const deps = {
    './codex-manual': { createManualWindows: (opts) => createManualWindows({
      ...opts, probe, read, createReader: () => async () => { state.logs++; return rows[0].id; },
    }) },
    './codex-sidebar': { createCodexSidebar: (opts) => createCodexSidebar({
      ...opts, run: async ({ hwnd }) => { state.collapsed.push(hwnd); return 'collapsed'; },
    }) },
  };
  const instance = { exports: {} };
  source.runInNewContext({ module: instance, require: (name) => deps[name] });
  const tiling = instance.exports.createCodexTiling({ native, codex, automatic, enabled: () => true, onPopout, log });
  tiling.start();
  t.after(() => { tiling.stop(); automatic.forget(); });
  const tick = async (ms) => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
  const openPhone = () => codex.navigate('codex:' + rows[1].id, false);
  const arrange = () => tiling.hooks.onCodexArranged(native.enumCodexWindows());
  return { windows, state, codex, automatic, tiling, show, openPhone, tick, arrange };
}

test('右键弹窗和手机弹窗只各排一次、收一次侧栏，主窗口不动，只有手机弹窗可远程关闭', async (t) => {
  const { state, codex, tiling, show, openPhone, tick, arrange } = fixture(t);
  const hooks = tiling.hooks;
  hooks.onCodexShown(10, pid);
  show(11, rows[0]);
  await tick(1000);
  assert.equal((await openPhone()).hwnd, 12);
  for (const hwnd of [10, 11, 12]) hooks.onCodexShown(hwnd, pid);
  await tick(1000);
  assert.equal(state.logs, 1);
  assert.deepEqual(state.opened, [11, 12]);
  assert.deepEqual([10, 11, 12].map((h) => hooks.isCodexPopout(h, pid)), [false, true, true]);
  assert.deepEqual(codex.windows().filter((w) => w.closable).map((w) => w.hwnd), [12]);
  assert.equal((await codex.closeWindow(11, 'Codex · 桌面会话')).code, 'not-closable');
  assert.deepEqual(state.collapsed, []);
  arrange();
  await tick(1500);
  arrange();
  await tick(1500);
  assert.deepEqual(state.collapsed, [11, 12]);
  for (const hwnd of [11, 12]) {
    hooks.onCodexDestroyed(hwnd);
    assert.equal(hooks.isCodexPopout(hwnd, pid), false);
  }
  assert.ok(codex.windows().every((w) => !w.closable));
});

test('服务器断开撤销手机弹窗任务，桌面右键开窗和收起侧栏仍可用，停止重启不接管旧窗', async (t) => {
  const { state, automatic, tiling, show, openPhone, tick, arrange } = fixture(t);
  assert.equal((await openPhone()).hwnd, 12);
  show(11, rows[0]);
  await tick(1000);
  arrange();
  state.online = false;
  tiling.offline();
  automatic.forget();
  await tick(1500);
  assert.deepEqual(state.collapsed, [11]);
  assert.equal(tiling.hooks.isCodexPopout(12, pid), false);
  show(13, rows[0]);
  await tick(1000);
  assert.equal(tiling.hooks.isCodexPopout(13, pid), true);
  arrange();
  tiling.stop();
  tiling.start();
  tiling.hooks.onCodexShown(13, pid);
  await tick(3000);
  assert.deepEqual(state.collapsed, [11]);
  assert.equal(tiling.hooks.isCodexPopout(13, pid), false);
});

test('手机导航中出现另一个桌面右键弹窗，保留本机候选，跳过手机已核验的窗口', async (t) => {
  const { state, codex, tiling, show, openPhone, tick, arrange } = fixture(t);
  const opening = openPhone();
  assert.ok(codex.navigating());
  show(11, rows[0]);
  assert.equal((await opening).hwnd, 12);
  await tick(1000);
  assert.deepEqual(state.opened, [12, 11]);
  assert.ok(tiling.hooks.isCodexPopout(11, pid));
  assert.ok(tiling.hooks.isCodexPopout(12, pid));
  arrange();
  await tick(1500);
  assert.deepEqual(state.collapsed, [11, 12]);
  assert.deepEqual(codex.windows().filter((w) => w.closable).map((w) => w.hwnd), [12]);
});
