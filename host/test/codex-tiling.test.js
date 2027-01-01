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

function fixture(t, { previous = [], marked = [], enabled = true, restore } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const windows = new Map([[10, titleHash(rows[1])]]);
  for (const h of previous) windows.set(h, titleHash(rows[1]));
  const marks = new Map(marked.map((h) => [h, pid]));
  const state = { online: true, enabled, now: 0, fg: 10, opened: [], collapsed: [], logs: 0, restores: 0 };
  const native = {
    enumCodexWindows: () => [...windows.keys()].map((hwnd) => ({ hwnd, pid })),
    windowPid: (h) => windows.has(h) ? pid : 0,
    markCodexTiled(h, p) { marks.set(h, p); return true; },
    isCodexTiled: (h, p) => windows.has(h) && marks.get(h) === p,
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
    native, enabled: () => state.online, onPopout: (h) => tiling.opened(h), probe, wait: async () => {},
    invoke: async () => { show(12, rows[1]); return true; },
  });
  const codex = createCodex({
    native, enabled: () => true, bindings: automatic, read, log, wait: async () => {},
    openUrl: async () => { state.fg = 10; },
  });
  const deps = {
    './codex-windows': { createProbe: () => probe },
    './codex-restore': { findPreviousPopouts: async (args) => { state.restores++; return restore?.(args) ?? []; } },
    './codex-manual': { createManualWindows: (opts) => createManualWindows({
      ...opts, probe, read, createReader: () => async () => { state.logs++; return rows[0].id; },
    }) },
    './codex-sidebar': { createCodexSidebar: (opts) => createCodexSidebar({
      ...opts, run: async ({ hwnd }) => { state.collapsed.push(hwnd); return 'collapsed'; },
    }) },
  };
  const instance = { exports: {} };
  source.runInNewContext({ module: instance, require: (name) => deps[name], setTimeout, clearTimeout });
  const tiling = instance.exports.createCodexTiling({
    native, codex, automatic, enabled: () => state.enabled, onPopout, log, now: () => state.now,
  });
  tiling.start('tiler.log');
  t.after(() => { tiling.stop(); automatic.forget(); });
  const tick = async (ms) => { state.now += ms; t.mock.timers.tick(ms); await new Promise(setImmediate); };
  const openPhone = () => codex.navigate('codex:' + rows[1].id, false);
  const arrange = () => tiling.hooks.onCodexArranged(native.enumCodexWindows());
  return { windows, marks, state, codex, automatic, tiling, show, openPhone, tick, arrange };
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

test('服务器断开撤销手机绑定，重启后凭标记只恢复平铺，保留用户重新展开的侧栏', async (t) => {
  const { state, marks, codex, automatic, tiling, show, openPhone, tick, arrange } = fixture(t);
  assert.equal((await openPhone()).hwnd, 12);
  show(11, rows[0]);
  await tick(1000);
  arrange();
  state.online = false;
  tiling.offline();
  automatic.forget();
  await tick(1500);
  assert.deepEqual(state.collapsed, [11]);
  assert.equal(tiling.hooks.isCodexPopout(12, pid), true);
  assert.equal(automatic.forWindow(12, pid), undefined);
  show(13, rows[0]);
  await tick(1000);
  assert.equal(tiling.hooks.isCodexPopout(13, pid), true);
  arrange();
  tiling.stop();
  assert.equal(tiling.hooks.isCodexPopout(13, pid), false);
  state.online = true;
  tiling.start('tiler.log');
  assert.equal(tiling.hooks.pendingCodexRestore(), null);
  assert.equal(state.restores, 0);
  tiling.hooks.onCodexShown(13, pid);
  arrange();
  await tick(3000);
  assert.deepEqual(state.collapsed, [11]);
  assert.deepEqual([10, 11, 12, 13].map((h) => tiling.hooks.isCodexPopout(h, pid)), [false, true, true, true]);
  assert.ok(codex.windows().every((w) => !w.closable));
  marks.delete(13);
  assert.equal(tiling.hooks.isCodexPopout(13, pid), false);
});

test('旧版有两个子窗，核对后保留两个位置，但同一会话的主窗不参与，也不获得手机关窗权限', async (t) => {
  const { state, marks, codex, tiling, arrange, tick } = fixture(t, {
    previous: [11, 12],
    restore: ({ windows }) => windows.filter((w) => w.hwnd !== 10),
  });
  const hooks = tiling.hooks;
  const pending = hooks.pendingCodexRestore();
  assert.ok(pending && pending === hooks.pendingCodexRestore());
  assert.equal(hooks.isCodexPopout(12, pid), false);
  await pending;
  assert.deepEqual([...marks], [[11, pid], [12, pid]]);
  assert.equal(hooks.isCodexPopout(10, pid), false);
  assert.equal(hooks.isCodexPopout(12, pid + 1), false);
  assert.ok(hooks.isCodexPopout(11, pid) && hooks.isCodexPopout(12, pid));
  assert.deepEqual(state.opened, []);
  arrange();
  await tick(3000);
  assert.deepEqual(state.collapsed, []);
  assert.ok(codex.windows().every((w) => !w.closable));
  state.enabled = false;
  assert.equal(hooks.isCodexPopout(12, pid), false);
  tiling.stop();
  state.enabled = true;
  tiling.start('tiler.log');
  assert.equal(hooks.pendingCodexRestore(), null);
  assert.equal(state.restores, 1);
  assert.ok(hooks.isCodexPopout(11, pid) && hooks.isCodexPopout(12, pid));
});

for (const action of ['销毁后复用', '停机', '超时', '日志异常']) {
  test('旧版窗口核对期间发生' + action + '，禁止迟到的核对结果恢复旧句柄', async (t) => {
    let finish;
    const { marks, tiling, tick } = fixture(t, {
      previous: [11], restore: () => {
        if (action === '日志异常') throw new Error('read');
        return new Promise((resolve) => { finish = () => resolve([{ hwnd: 11, pid }]); });
      },
    });
    const pending = tiling.hooks.pendingCodexRestore();
    if (action === '停机') tiling.stop();
    if (action === '销毁后复用') tiling.hooks.onCodexDestroyed(11);
    if (action === '超时') await tick(5000);
    if (action === '停机' || action === '超时') await pending;
    finish?.();
    await pending;
    await tick(1);
    assert.equal(tiling.hooks.pendingCodexRestore(), null);
    if (action === '销毁后复用') {
      await tick(6000);
      assert.equal(tiling.beforeNavigate(), null);
    }
    assert.equal(tiling.hooks.isCodexPopout(11, pid), false);
    assert.equal(marks.size, 0);
  });
}

test('启动时锁屏，解锁时核对整个进程，保留已登记窗口，只给未登记子窗补标', async (t) => {
  let checked;
  const { state, marks, tiling, codex } = fixture(t, {
    previous: [11, 12], marked: [12], enabled: false,
    restore: ({ windows, valid }) => {
      checked = windows.map(({ hwnd, pid }) => [hwnd, valid(hwnd, pid)]);
      return [{ hwnd: 11, pid }];
    },
  });
  assert.equal(tiling.hooks.pendingCodexRestore(), null);
  assert.equal(tiling.resume(), null);
  assert.equal(state.restores, 0);
  state.enabled = true;
  await tiling.resume();
  assert.deepEqual(checked, [[10, true], [11, true], [12, false]]);
  assert.deepEqual([...marks], [[12, pid], [11, pid]]);
  assert.equal(tiling.hooks.isCodexPopout(10, pid), false);
  assert.ok(tiling.resume()?.then);
  assert.equal(state.restores, 1);
  assert.deepEqual(state.opened, []); // 由解锁回调统一调度，恢复本身不再触发重排。
  assert.ok(codex.windows().every((w) => !w.closable));
});

test('等待旧窗期间锁屏再解锁，丢弃旧证据，只采用解锁后的核对结果', async (t) => {
  let finish;
  const { tiling, state, marks, tick } = fixture(t, {
    previous: [11, 12],
    restore: () => finish ? [{ hwnd: 12, pid }] : new Promise((resolve) => {
      finish = () => resolve([{ hwnd: 11, pid }]);
    }),
  });
  state.enabled = false;
  tiling.suspend();
  state.enabled = true;
  await tiling.resume();
  finish();
  await tick(1);
  assert.equal(state.restores, 2);
  assert.deepEqual([...marks], [[12, pid]]);
  assert.deepEqual(state.opened, []);
});

test('旧窗页头尚未就绪时重排与导航共用有间隔的三次核对，窗口集合变化后重新核对', async (t) => {
  let ready = false;
  const { state, marks, windows, tiling, tick } = fixture(t, {
    previous: [11], restore: ({ windows }) => ready ? windows.filter((w) => w.hwnd !== 10) : [],
  });
  const { pendingCodexRestore } = tiling.hooks;
  await pendingCodexRestore();
  await tick(4999);
  assert.equal(tiling.beforeNavigate(), null);
  await tick(1);
  await tiling.beforeNavigate();
  await tick(5000);
  await pendingCodexRestore();
  await tick(10000);
  assert.equal(tiling.beforeNavigate(), null);
  assert.equal(state.restores, 3);
  assert.deepEqual(state.opened, []);
  ready = true;
  windows.set(12, titleHash(rows[1]));
  await Promise.all([tiling.beforeNavigate(), tiling.beforeNavigate()]);
  assert.equal(state.restores, 4);
  assert.deepEqual([...marks], [[11, pid], [12, pid]]);
  assert.deepEqual(state.opened, [11]);
  assert.equal(pendingCodexRestore(), null);
});

test('启动时仅有主窗，之后出现未上报 SHOW 的子窗，手动重排可补查且不重复通知', async (t) => {
  const { windows, state, tiling, marks } = fixture(t, {
    restore: () => [{ hwnd: 11, pid }],
  });
  assert.equal(tiling.resume(), null);
  windows.set(11, titleHash(rows[1]));
  await tiling.hooks.pendingCodexRestore();
  assert.deepEqual([...marks], [[11, pid]]);
  assert.deepEqual(state.opened, []);
  assert.equal(tiling.beforeNavigate(), null);
});

test('已收到 SHOW、手机还没进入延迟核验时，重排必须等实时核验自行登记', async (t) => {
  const { tiling, state, show, tick, marks } = fixture(t, {
    restore: () => [{ hwnd: 11, pid }],
  });
  show(11, rows[0]);
  assert.equal(tiling.hooks.pendingCodexRestore(), null);
  assert.equal(state.restores, 0);
  assert.equal(marks.size, 0);
  await tick(1000);
  assert.deepEqual([...marks], [[11, pid]]);
  assert.deepEqual(state.opened, [11]);
});

for (const success of [true, false]) {
  test('手机延迟核验时保留 SHOW 证据，' + (success ? '手机先成功后立即断线仍不重复接管' : '失败后由本地核验补登记'), async (t) => {
    const { tiling, automatic, state, show, tick, marks } = fixture(t);
    automatic.isPending = (h) => h === 11;
    show(11, rows[0]);
    await tick(1000);
    assert.equal(tiling.beforeNavigate(), null);
    assert.equal(state.restores, 0);
    assert.equal(state.logs, 1);
    assert.deepEqual(state.opened, []);
    automatic.isPending = () => false;
    if (success) {
      automatic.forWindow = (h) => h === 11 && { pid };
      tiling.opened(11);
      automatic.forWindow = () => undefined;
    }
    await tick(1000);
    await tick(1000);
    assert.deepEqual([...marks], [[11, pid]]);
    assert.deepEqual(state.opened, [11]);
    assert.equal(state.logs, success ? 1 : 2);
  });
}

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
