'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNavigationGuard } = require('../sessions/codex-navigation');

function fixture() {
  // 列表按最近操作顺序返回，两扇子窗在主窗之前。
  const s = {
    windows: new Map([[5, 42], [4, 42], [1, 42]]),
    children: new Set([4, 5]), pending: new Set(), minimized: new Set(),
    foreground: 5, enabled: true, locked: false, started: 100,
    actions: [], waits: [], logs: [],
  };
  const native = {
    isLocked: () => s.locked,
    enumCodexWindows: () => [...s.windows].map(([hwnd, pid]) => ({ hwnd, pid })),
    windowPid: (h) => s.windows.get(h),
    processStartedAt: () => s.started,
    isCodexWindow: (h) => s.windows.has(h),
    isIconic: (h) => s.minimized.has(h),
    foreground: () => s.foreground,
    restoreIfMinimized(h) {
      s.actions.push(['restore', h]);
      return s.minimized.delete(h);
    },
    bringToFront(h, alt) {
      s.actions.push(['activate', h, alt]);
      if (!s.delayed) s.foreground = h;
      return !s.delayed;
    },
  };
  const prepare = createNavigationGuard({
    native, enabled: () => s.enabled,
    isIndependent: (h, pid) => pid === s.windows.get(h) && s.children.has(h),
    isPending: (h, pid) => pid === s.windows.get(h) && s.pending.has(h),
    wait: async (ms) => { s.waits.push(ms); s.onWait?.(ms); },
    log: (message) => s.logs.push(message),
  });
  return { s, native, prepare };
}

test('无窗口、单个普通窗口均沿用原有深链行为，不强制还原或激活', async () => {
  const { s, prepare } = fixture();
  s.windows = new Map([[1, 42]]);
  s.minimized.add(1);
  assert.equal(await prepare(), true);
  s.windows.clear();
  assert.equal(await prepare(), true);
  assert.deepEqual(s.actions, []);
  assert.deepEqual(s.waits, []);
});

test('最近焦点在子窗时只激活一次同进程的唯一主窗，不发 Alt，等待焦点稳定', async () => {
  const { s, prepare } = fixture();
  s.children.delete(4);
  s.pending.add(4);
  s.minimized.add(4);
  assert.equal(await prepare(), true);
  assert.deepEqual(s.actions, [['activate', 1, false]]);
  assert.deepEqual(s.waits, [100]);
  assert.equal(s.minimized.has(4), true);
  assert.equal(await prepare(), true);
  assert.deepEqual(s.actions, [['activate', 1, false]]);
  assert.deepEqual(s.waits, [100, 100]);
});

test('还原最小化主窗后等异步前台切换，不受枚举顺序变化影响', async () => {
  const { s, prepare } = fixture();
  s.minimized.add(1);
  s.delayed = true;
  s.onWait = () => {
    s.windows = new Map([...s.windows].reverse());
    if (s.waits.length === 2) s.foreground = 0;
    if (s.waits.length === 3) s.foreground = 1;
  };
  assert.equal(await prepare(), true);
  assert.deepEqual(s.actions, [['restore', 1], ['activate', 1, false]]);
  assert.deepEqual(s.waits, [100, 50, 50, 100]);
});

test('主窗已关、子窗尚在核验、多个未登记窗口、进程不符及锁屏时不猜主窗', async () => {
  for (const change of [
    (s) => s.windows.delete(1),
    (s) => { s.windows = new Map([[5, 42]]); },
    (s) => { s.windows = new Map([[2, 42]]); s.pending.add(2); },
    (s) => s.windows.set(2, 42),
    (s) => s.children.clear(),
    (s) => s.windows.set(4, 7),
    (s) => { s.locked = true; },
    (s) => { s.enabled = false; },
    (_, n) => { n.windowPid = () => 11; },
    (_, n) => { n.isCodexWindow = () => false; },
    (_, n) => { n.enumCodexWindows = () => [{ hwnd: 0, pid: 42 }]; },
    (_, n) => { n.enumCodexWindows = () => [{ hwnd: 1, pid: 42 }, { hwnd: 1, pid: 42 }]; },
  ]) {
    const { s, native, prepare } = fixture();
    change(s, native);
    assert.equal(await prepare(), false, change.toString());
    assert.deepEqual(s.actions, []);
  }
});

test('主窗还原过程中焦点、标记或身份变化时，不再抢焦点', async () => {
  for (const change of [
    (s) => { s.foreground = 999; },
    (s) => s.minimized.add(1),
    (s) => s.pending.add(1),
    (s) => s.windows.delete(4),
    (s) => s.windows.set(1, 12),
    (s) => { s.locked = true; },
  ]) {
    const { s, prepare } = fixture();
    s.minimized.add(1);
    s.onWait = () => change(s);
    assert.equal(await prepare(), false, change.toString());
    assert.deepEqual(s.actions, [['restore', 1]]);
  }
});

test('主窗激活至稳定期间切窗、最小化、失联、开关窗、标记改变或 PID 复用均阻止发送', async () => {
  for (const change of [
    (s) => { s.foreground = 5; },
    (s) => { s.foreground = 999; },
    (s) => s.minimized.add(1),
    (s) => { s.enabled = false; },
    (s) => { s.locked = true; },
    (s) => s.windows.delete(1),
    (s) => s.windows.set(7, 42),
    (s) => { s.windows.delete(5); s.windows.set(6, 42); },
    (s) => s.children.add(1),
    (s) => s.children.delete(5),
    (s) => s.pending.add(5),
    (s) => { s.started++; },
  ]) {
    const { s, prepare } = fixture();
    s.onWait = () => change(s);
    assert.equal(await prepare(), false, change.toString());
    assert.deepEqual(s.actions, [['activate', 1, false]]);
  }
});

test('前台切换失败有界退出，用户改切时立即中止，不重发激活', async () => {
  for (const interrupted of [true, false]) {
    const { s, prepare } = fixture();
    s.delayed = true;
    if (interrupted) s.onWait = () => { s.foreground = 4; };
    assert.equal(await prepare(), false);
    assert.equal(s.waits.length, interrupted ? 1 : 20);
    assert.deepEqual(s.actions, [['activate', 1, false]]);
  }
});

test('原生异常不泄露窗口名或错误详情', async () => {
  const { s, native, prepare } = fixture();
  native.foreground = () => { throw new Error('private-window-name'); };
  assert.equal(await prepare(), false);
  assert.ok(s.logs.length);
  assert.doesNotMatch(s.logs.join(''), /private-window-name/);
  assert.deepEqual(s.actions, []);
});
