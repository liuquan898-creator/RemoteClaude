'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCodex } = require('../sessions/codex');
const { createManualWindows } = require('../sessions/codex-manual');
const { createWindowSessions } = require('../sessions/codex-windows');
const { titleHash } = require('../sessions/codex-return');

const uuid = '01234567-1234-1234-1234-000000000001';
const id = 'codex:' + uuid;
const initial = { id: uuid, title: '这是一条很长的第一条消息'.repeat(5) };
const renamed = { id: uuid, title: '整理手机会话列表' };

// 用同一组模拟窗口走手机新建和桌面右键开窗流程。页头与索引更新时机各不相同。
function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = { rows: [], now: 0, fg: 10, opened: [], links: [], invoked: 0 };
  const windows = new Map([[10, '']]);
  const native = {
    isCodexWindow: (h) => windows.has(h), windowPid: (h) => windows.has(h) ? 42 : 0,
    enumCodexWindows: () => [...windows.keys()].map((hwnd) => ({ hwnd, pid: 42, title: 'ChatGPT' })),
    foreground: () => state.fg, isIconic: () => false,
    bringToFront: (h) => { state.fg = h; },
  };
  const enabled = () => true;
  const read = () => state.rows;
  const now = () => state.now;
  const wait = async (ms) => { state.now += ms; };
  const probe = { header: async (h) => windows.get(h) || '', close() {} };
  const onPopout = (h) => state.opened.push(h);
  const bindings = createWindowSessions({
    native, enabled, now, wait, probe, onPopout,
    isIndependent: (h) => state.opened.includes(h),
    invoke: async () => {
      state.invoked++;
      windows.set(11, '');
      state.fg = 11;
      manual.shown(11, 42);
      return true;
    },
  });
  const codex = createCodex({ native, bindings, enabled, now, wait, read, log() {},
    openUrl: async (url) => { state.links.push(url); },
  });
  const manual = createManualWindows({
    native, enabled, now, probe, read, onPopout, navigating: codex.navigating,
    isAutomatic: bindings.isPopout, isPending: bindings.isPending,
    createReader: () => async () => uuid,
  });
  manual.start();
  t.after(() => { manual.stop(); bindings.forget(); });
  const advance = async (ms) => {
    state.now += ms;
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  return { state, windows, manual, bindings, codex, advance };
}

test('手机新建后子窗慢加载，期间同一聊天缩短标题、来源切走，仍平铺原子窗且重开不再弹出', async (t) => {
  const { state, windows, bindings, codex, advance } = fixture(t);
  const draft = await codex.navigate('codex:new', true);
  state.rows = [initial];
  windows.set(10, titleHash(initial));
  const pending = await codex.afterSend(draft.hwnd);
  assert.equal(pending.pending, true);
  await advance(5000);
  state.rows = [renamed];
  windows.set(10, titleHash({ title: '来源已切换' }));
  state.fg = 10;
  await advance(5000);
  assert.deepEqual(state.opened, []);
  windows.set(11, titleHash(renamed));
  await advance(6000);
  assert.deepEqual(state.opened, [11]);
  assert.equal(state.fg, 10);
  assert.equal((await pending.pendingResult).hwnd, 11);
  assert.equal(bindings.lookup(id).hash, titleHash(renamed));
  const reopened = await codex.navigate(id, false);
  assert.equal(reopened.hwnd, 11);
  assert.equal(reopened.created, false);
  assert.equal(state.invoked, 1);
  assert.equal(state.links.length, 1);
});

test('桌面新开窗的索引先于页头改名，在原窗口和首路由都未变化时重试并只平铺一次', async (t) => {
  const { state, windows, manual, advance } = fixture(t);
  state.rows = [renamed];
  windows.set(11, titleHash(initial));
  manual.shown(11, 42);
  await advance(1000);
  assert.deepEqual(state.opened, []);
  windows.set(11, titleHash(renamed));
  await advance(1000);
  await advance(1000);
  assert.deepEqual(state.opened, [11]);
  assert.equal(manual.forWindow(11, 42).id, id);
});
