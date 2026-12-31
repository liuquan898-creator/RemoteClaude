'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCodex } = require('../sessions/codex');
const { createWindowSessions } = require('../sessions/codex-windows');
const { createAnswerView, titleHash } = require('../sessions/codex-return');
const { createSubmit } = require('../sessions/codex-question');

const A = 10, B = 11;
const reading = { id: '01234567-1234-1234-1234-000000000001', title: '手机正在查看的 A' };
const target = { id: '01234567-1234-1234-1234-000000000002', title: '待回答的 B' };
const third = { id: '01234567-1234-1234-1234-000000000003', title: '后来切到的 C' };
const targetUrl = 'codex://threads/' + target.id;
const first = { question: '要继续吗？', options: ['继续', '暂停'], label: '继续' };

// 两个窗口属于同一进程，系统标题相同。只有各自的聊天页头能区分 A、B。
// 仅模拟本机索引、窗口、时钟和 UIA 调用，导航、定位、提交、恢复走实际实现。
function fixture({ existing = true, delay = Infinity } = {}) {
  const windows = new Map([[A, reading]]);
  if (existing) windows.set(B, target);
  const state = { fg: A, elapsed: 0, urls: [], steps: [], popouts: [], clock: 0, input: -Infinity,
    activations: [], quiet: 0, headers: [], logs: [] };
  const enabled = () => true;
  const native = {
    foreground: () => state.fg,
    enumCodexWindows: () => [...windows.keys()].map((hwnd) => ({ hwnd, pid: 42, title: 'Codex', minimized: false })),
    windowPid: (hwnd) => windows.has(hwnd) ? (state.replaced === hwnd ? 43 : 42) : 0,
    isCodexWindow: (hwnd) => windows.has(hwnd),
    isIconic: () => false,
    bringToFront(hwnd, allowAlt) {
      state.activations.push({ hwnd, allowAlt, time: state.clock });
      if (state.onActivate) return state.onActivate();
      state.fg = hwnd;
      return true;
    },
    restoreForeground(hwnd, pid) {
      if (native.windowPid(hwnd) !== pid) return false;
      state.fg = hwnd;
      return true;
    },
  };
  const wait = async (ms) => {
    state.clock += ms;
    state.onWait?.();
    if (!state.urls.includes(targetUrl)) return;
    state.elapsed += ms;
    if (state.elapsed >= delay && !windows.has(B)) {
      windows.set(B, target);
      state.fg = B;
    }
  };
  const header = async (hwnd) => {
    state.headers.push(hwnd);
    state.onHeader?.(hwnd);
    return titleHash(windows.get(hwnd));
  };
  const bindings = createWindowSessions({
    native, enabled, wait, probe: { header, close() {} },
    invoke: async (hwnd) => { state.popouts.push(hwnd); return false; },
  });
  const answerView = createAnswerView({
    native, enabled: () => !state.locked, wait, header, idleMs: () => state.clock - state.input,
    now: () => state.clock, beforeActivate: () => { state.quiet++; }, log: (msg) => state.logs.push(msg),
  });
  const codex = createCodex({
    native, enabled, wait, bindings, answerView, read: () => [reading, target, third], log() {},
    openUrl: async (url) => { state.urls.push(url); state.onLink?.(); },
  });
  const submit = createSubmit({
    native, codex, enabled, locked: () => false,
    run: async (hwnd, { action }) => {
      // 刻意让检查可以成功，避免依赖题卡内容不同才阻止在错误窗口操作。
      state.steps.push({ action, hwnd, fg: state.fg, thread: windows.get(hwnd)?.id, elapsed: state.elapsed });
      return state.onStep?.(action) || (action === 'prepare' ? { ok: true, cardId: '42,51' } : { ok: true });
    },
  });
  const answer = (card = first) => submit({ sessionId: target.id, current: () => true, ...card });
  return { state, windows, answer };
}

function assertSteps(state, actions) {
  assert.deepEqual(state.steps.map((s) => s.action), actions);
  for (const step of state.steps) {
    assert.equal(step.hwnd, B);
    assert.equal(step.fg, B);
    assert.equal(step.thread, target.id);
  }
  assert.deepEqual(state.popouts, []);
}

test('手机看 A 时回答 B，直接核对已打开的 B 窗口，完成后恢复 A，不打开链接或重复弹窗', async () => {
  const { state, answer } = fixture();
  assert.deepEqual(await answer(), { ok: true });
  assertSteps(state, ['inspect', 'answer']);
  assert.deepEqual(state.urls, []);
  assert.equal(state.fg, A);
});

test('扫描中出现短暂鼠标活动，静止后复核 B，前台异步生效也只触发一次切换和作答', async () => {
  const { state, answer } = fixture();
  state.onHeader = () => { if (state.headers.length === 2) state.input = state.clock = 100; };
  state.onActivate = () => false; // 调用当下目标尚未激活
  state.onWait = () => {
    if (state.clock <= 350) state.input = state.clock;
    if (state.clock === 1400) state.fg = 0;
    if (state.clock >= 1450) state.fg = B;
  };
  assert.deepEqual(await answer(), { ok: true });
  assert.deepEqual(state.headers.slice(0, 3), [A, B, B]);
  assert.deepEqual(state.activations, [{ hwnd: B, allowAlt: false, time: 700 }]);
  assert.equal(state.quiet, 1);
  assertSteps(state, ['inspect', 'answer']);
  assert.equal(state.fg, A);
  assert.deepEqual(state.urls, []);
});

test('本来就在目标窗时不因本机输入再次切换、不等待空闲', async () => {
  const { state, answer } = fixture();
  state.fg = B;
  state.onHeader = () => { state.input = state.clock = 100; };
  assert.deepEqual(await answer(), { ok: true });
  assertSteps(state, ['inspect', 'answer']);
  assert.equal(state.quiet, 0);
  assert.deepEqual(state.activations, []);
  assert.equal(state.fg, B);
});

test('等待空闲期间持续操作、切走、锁屏、进程变更或题目会话变化，均不请求切换', async () => {
  for (const mode of ['busy', 'switch', 'lock', 'origin', 'target', 'thread', 'new-input']) {
    const { state, answer, windows } = fixture();
    state.onHeader = () => {
      if (state.headers.length === 2) state.input = state.clock = 100;
      if (mode === 'new-input' && state.headers.length === 3) state.input = ++state.clock;
    };
    state.onWait = () => {
      if (mode === 'busy') state.input = state.clock;
      if (mode === 'switch') state.fg = 99;
      if (mode === 'lock') state.locked = true;
      if (mode === 'origin') state.replaced = A;
      if (mode === 'target') state.replaced = B;
      if (mode === 'thread') windows.set(B, third);
    };
    assert.deepEqual(await answer(), { ok: false, code: 'codex-unavailable', notSent: true }, mode);
    assertSteps(state, []);
    assert.deepEqual(state.activations, []);
    assert.deepEqual(state.urls, []);
    assert.ok(state.clock <= 1100);
    assert.equal(state.logs.length, 1);
    assert.ok(!state.logs[0].includes(target.id) && !state.logs[0].includes(target.title));
  }
});

test('切换未生效、用户新输入、切到其他窗口或锁屏都不重试激活、不读题也不写答案', async () => {
  for (const mode of ['timeout', 'switch', 'lock', 'origin', 'target', 'input']) {
    const { state, answer } = fixture();
    state.onActivate = () => false;
    state.onWait = () => {
      if (mode === 'switch') state.fg = 99;
      if (mode === 'lock') state.locked = true;
      if (mode === 'origin') state.replaced = A;
      if (mode === 'target') state.replaced = B;
      if (mode === 'input') { state.input = state.clock; state.fg = B; }
    };
    assert.deepEqual(await answer(), { ok: false, code: 'codex-unavailable', notSent: true }, mode);
    assertSteps(state, []);
    assert.deepEqual(state.activations, [{ hwnd: B, allowAlt: false, time: 0 }]);
    assert.deepEqual(state.urls, []);
    assert.equal(state.clock, mode === 'timeout' ? 1000 : 50);
    if (mode === 'switch') assert.equal(state.fg, 99);
    if (mode === 'input') assert.equal(state.fg, B);
  }
});

test('B 尚未打开时只发一次深链，500 毫秒时仍在 A，等 1500 毫秒后 B 到前台才读卡和作答', async () => {
  const { state, answer } = fixture({ existing: false, delay: 1500 });
  assert.deepEqual(await answer(), { ok: true });
  assert.deepEqual(state.urls, [targetUrl]);
  assertSteps(state, ['inspect', 'answer']);
  assert.ok(state.steps[0].elapsed >= 1500);
});

test('深链后前台始终是 A 或读不到页头，不探测题卡也不尝试提交', async () => {
  for (const header of [reading, null]) {
    const { state, windows, answer } = fixture({ existing: false });
    state.onLink = () => { windows.set(A, header); };
    assert.equal((await answer()).ok, false);
    assert.deepEqual(state.urls, [targetUrl]);
    assertSteps(state, []);
  }
});

test('核对题卡后同进程同窗口已切换到 C，不得继续提交 B 的答案', async () => {
  for (const fg of [B, A]) {
    const { state, windows, answer } = fixture();
    state.fg = fg;
    state.onStep = (action) => { if (action === 'inspect') windows.set(B, third); };
    assert.equal((await answer()).ok, false);
    assertSteps(state, ['inspect']);
    assert.deepEqual(state.urls, []);
  }
});

test('多题检查或填写草稿后切到 C，必须在下一次写入前停止', async () => {
  const pages = [first, { question: '选择格式？', options: ['图片', '文字'], label: '文字' }];
  for (const phase of ['inspect', 'prepare']) {
    const { state, windows, answer } = fixture();
    state.onStep = (action) => { if (action === phase) windows.set(B, third); };
    assert.equal((await answer({ pages })).ok, false);
    assertSteps(state, phase === 'inspect' ? ['inspect'] : ['inspect', 'prepare']);
    assert.deepEqual(state.urls, []);
  }
});

test('B 窗口提交失败时原样返回，不能重新导航或再次发送答案', async () => {
  for (const code of ['codex-stale', 'codex-unavailable']) {
    const { state, answer } = fixture();
    const failure = { ok: false, code };
    state.onStep = (action) => action === 'answer' ? failure : null;
    assert.deepEqual(await answer(), failure);
    assertSteps(state, ['inspect', 'answer']);
    assert.deepEqual(state.urls, []);
    assert.equal(state.fg, A);
  }
});

test('回答 B 时用户已切出 Codex，不把前台抢回 A', async () => {
  const { state, answer } = fixture();
  state.onStep = (action) => { if (action === 'answer') state.fg = 99; };
  assert.deepEqual(await answer(), { ok: true });
  assertSteps(state, ['inspect', 'answer']);
  assert.deepEqual(state.urls, []);
  assert.equal(state.fg, 99);
});
