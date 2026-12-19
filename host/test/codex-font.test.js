'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCodexFont, fontKey } = require('../sessions/codex-font');

function desktop() {
  const original = { left: 2560, top: -234, width: 3840, height: 2088 };
  const placement = { showCmd: 3, rcNormalPosition: { left: 2344, top: -55, right: 4015, bottom: 1036 } };
  const sample = { box: { left: 1508, right: 2698, width: 3840, height: 2088 }, areaLeft: 365, areaRight: 3840 };
  const state = { frame: original, pid: 101, front: 42, dpi: 144, enabled: true, accepted: true, measured: sample };
  const calls = [];
  const keys = [];
  const native = {
    MOD_CTRL: 1,
    keyToVk: (key) => ({ '=': 187, '-': 189, '0': 48 })[key],
    tapInputs: (vk, mod) => [mod, vk, -vk, -mod],
    sendInputs: (inputs) => {
      keys.push(['tap', ...inputs]);
      return state.sent ?? inputs.length;
    },
    isCodexWindow: (h) => h === 42 && state.accepted,
    isIconic: () => state.minimized,
    foreground: () => state.front,
    windowPid: () => state.pid,
    frameBounds: () => state.frame,
    windowDpi: () => state.dpi,
    getWindowPlacement: () => placement,
    setNormalFrame: (h, frame) => {
      calls.push(['resize', h, frame]);
      state.frame = state.jump && calls.length === 1 ? { ...frame, width: 1800 } : frame;
      state.onResize?.();
      return true;
    },
    restoreWindowPlacement: (h, wp) => {
      calls.push(['restore', h, wp]);
      state.frame = original;
      return true;
    },
  };
  const layout = { current: () => state.measured };
  const font = createCodexFont({
    native, layout, enabled: () => state.enabled,
    canPress: (h) => native.isCodexWindow(h) && !state.locked,
    async ensureFront(h) {
      keys.push(['activate', h]);
      state.onActivate?.();
      return state.front === h;
    },
    async settleKeyboard(h) { keys.push(['settle', h]); },
    async sleep(ms) { keys.push(['wait', ms]); state.duringGap?.(); },
    later(fn) { state.retry = fn; return {}; },
  });
  return { state, native, font, original, placement, calls, keys };
}

test('只有显式的 Codex 字号栏 Ctrl + 等号、减号、数字零走辅助排版', () => {
  const key = { t: 'k', k: '=', m: 1, font: true };
  for (const k of ['=', '-', '0']) assert.equal(fontKey({ ...key, k }), true);
  for (const other of [{ t: 't' }, { k: 'O' }, { k: '+' }, { m: 3 }, { font: 1 }, { font: undefined }]) {
    assert.equal(fontKey({ ...key, ...other }), false);
  }
});

test('4K 跨屏放大保留正文、侧栏与原高度，重复按键不重复改宽，默认还原完整位置', () => {
  const { font, original, calls, placement } = desktop();
  font.prepare('a', 42, '=');
  font.prepare('a', 42, '=');
  assert.deepEqual(calls, [['resize', 42, { left: 3702, top: -234, width: 1555, height: 2088 }]]);
  assert.equal(font.width(42), 1190);
  font.prepare('a', 42, '0');
  assert.deepEqual(calls[1], ['restore', 42, placement]);
  assert.equal(font.width(42), 0);
  font.release('a');
  assert.equal(calls.length, 2);
  assert.equal(original.width, 3840);
});

test('先缩小只保持取景宽度，回到原档不收窄，最后一个调整人离开才恢复', () => {
  const { font, calls } = desktop();
  font.prepare('a', 42, '-');
  assert.equal(font.width(42), 1190);
  font.prepare('b', 42, '=');
  assert.deepEqual(calls, []);
  font.prepare('a', 42, '=');
  font.release('a');
  assert.equal(calls.length, 1);
  font.release('b');
  assert.equal(calls[1][0], 'restore');
});

test('手动移动、最小化、切屏换 DPI 或进程被替换时不再改动窗口', () => {
  for (const change of [{ pid: 102 }, { minimized: true }, { dpi: 120 }, { accepted: false }, { frame: {} }]) {
    const { state, font, calls } = desktop();
    font.prepare('a', 42, '=');
    Object.assign(state, change);
    font.release('a');
    assert.equal(calls.length, 1);
    assert.equal(font.width(42), 0);
  }
});

test('无可靠测量、焦点不是主窗、关闭聚焦及非 Codex 不收窄', () => {
  for (const change of [{ measured: null }, { front: 7 }, { enabled: false }, { accepted: false }, { minimized: true }]) {
    const { state, font, calls } = desktop();
    Object.assign(state, change);
    font.prepare('a', 42, '=');
    assert.equal(font.width(42), 0);
    assert.deepEqual(calls, []);
  }
});

test('跨屏自动改宽只校正一次，失去焦点延后恢复最大化，不能抢前台', () => {
  const { state, font, calls } = desktop();
  state.jump = true;
  font.prepare('a', 42, '=');
  assert.equal(calls.length, 2);
  state.front = 123;
  font.release('a');
  assert.equal(calls.length, 2);
  state.front = 42;
  state.retry();
  assert.equal(calls[2][0], 'restore');
  assert.equal(font.width(42), 0);
});

test('一次放大或缩小分两次发完整 Ctrl 组合键，默认只发一次，排版只收窄和还原一次', async () => {
  const { font, calls, keys } = desktop();
  for (const [key, vk] of [['=', 187], ['-', 189], ['0', 48]]) {
    assert.equal(await font.press('a', 42, key), true);
    const tap = ['tap', 1, vk, -vk, -1];
    const expected = [['activate', 42], tap, ['settle', 42]];
    if (key !== '0') expected.push(['wait', 60], tap, ['settle', 42]);
    assert.deepEqual(keys.splice(0), expected);
  }
  assert.deepEqual(calls.map(([action]) => action), ['resize', 'restore']);
  assert.equal(font.width(42), 0);
});

test('关闭聚焦或没有布局数据时仍按两档调字号，不动窗口', async () => {
  for (const change of [{ enabled: false }, { measured: null }]) {
    const { font, state, calls, keys } = desktop();
    Object.assign(state, change);
    assert.equal(await font.press('a', 42, '='), true);
    assert.equal(keys.filter(([action]) => action === 'tap').length, 2);
    assert.deepEqual(calls, []);
  }
});

test('激活时进程被替换、窗口不可用、排版导致失焦时连第一档也不发', async () => {
  for (const change of [{ pid: 0 }, { front: 7 }, { minimized: true }, { accepted: false }, { locked: true },
    { onActivate: true }, { onResize: true }]) {
    const { font, state, keys } = desktop();
    Object.assign(state, change);
    if (change.onActivate) state.onActivate = () => { state.pid++; };
    if (change.onResize) state.onResize = () => { state.front = 7; };
    assert.equal(await font.press('a', 42, '='), false);
    assert.equal(keys.some(([action]) => action === 'tap'), false);
  }
});

test('两档之间焦点、进程或锁屏状态变化时立即停止，不再尝试激活', async () => {
  for (const change of [{ front: 7 }, { pid: 102 }, { minimized: true }, { accepted: false }, { locked: true }]) {
    const { font, state, keys } = desktop();
    state.duringGap = () => Object.assign(state, change);
    assert.equal(await font.press('a', 42, '-'), false);
    assert.deepEqual(keys, [['activate', 42], ['tap', 1, 189, -189, -1], ['settle', 42], ['wait', 60]]);
  }
});

test('第二档未注入时不多扣一次缩小档位，下一次放大仍能触发布局', async () => {
  const { font, state, calls } = desktop();
  state.duringGap = () => { state.sent = 0; };
  assert.equal(await font.press('a', 42, '-'), false);
  assert.deepEqual(calls, []);
  state.duringGap = undefined;
  state.sent = undefined;
  assert.equal(await font.press('a', 42, '='), true);
  assert.deepEqual(calls.map(([action]) => action), ['resize']);
});
