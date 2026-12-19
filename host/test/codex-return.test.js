'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createCodex } = require('../sessions/codex');
const { createAnswerView } = require('../sessions/codex-return');

const original = '01999888-8888-7777-8888-111111111111';
const target = '01999888-8888-7777-8888-222222222222';
const third = '01999888-8888-7777-8888-333333333333';
const url = (id) => 'codex://threads/' + id;
const ready = { hwnd: 42, thread: target };

// 模拟复用同一个 Codex 窗口。系统标题固定，只有会话标题的摘要能辨认当前聊天。
function setup(active = original) {
  const threads = [
    { id: original, title: '正在阅读的会话', cwd: '' },
    { id: target, title: '等待答复的会话', cwd: '' },
    { id: third, title: '用户另外打开的会话', cwd: '' },
  ];
  const state = { active, fg: 42, pid: 517, appPid: 826, enabled: true };
  const events = [];
  const native = {
    enumCodexWindows: () => [{ hwnd: 42, title: 'Codex', minimized: false }],
    isCodexWindow: (h) => h === 42,
    windowPid: (h) => h === 42 ? state.pid : state.appPid,
    isIconic: () => false,
    foreground: () => state.fg,
    restoreForeground(h, pid) {
      events.push({ restore: h, pid });
      state.fg = h;
      return true;
    },
  };
  const wait = async () => {};
  const answerView = createAnswerView({
    native, enabled: () => state.enabled, idleMs: () => Infinity, wait,
    header: async (hwnd) => {
      const row = threads.find((t) => t.id === state.active);
      return hwnd === 42 && row ? createHash('sha256').update(row.title, 'utf8').digest('hex') : '';
    },
  });
  const api = createCodex({
    native, answerView, enabled: () => true, wait, read: () => threads, log: () => {},
    openUrl: async (link) => {
      events.push(link);
      if (state.failReturn && link === url(original)) throw new Error('模拟恢复失败');
      state.active = threads.find((t) => url(t.id) === link)?.id;
      state.fg = 42;
    },
  });
  function answer(result, change) {
    return api.navigate('codex:' + target, false, async (hwnd) => {
      events.push({ hwnd, thread: state.active });
      if (change) change(state);
      return result;
    });
  }
  return { api, answer, state, events, threads };
}

test('答题时目标会话已在前台，直接核对卡片，不重复打开链接', async () => {
  const { answer, events } = setup(target);
  assert.deepEqual(await answer({ ok: true }), { ok: true });
  assert.deepEqual(events, [ready]);
});

for (const result of [{ ok: true }, { ok: false, code: 'codex-stale' }]) {
  test('答题' + (result.ok ? '成功' : '失败') + '后都恢复原会话并原样返回回执', async () => {
    const { answer, events, state } = setup();
    assert.deepEqual(await answer(result), result);
    assert.deepEqual(events, [url(target), ready, url(original)]);
    assert.equal(state.active, original);
  });
}

for (const [reason, change] of [
  ['用户切换到第三个会话', (s) => { s.active = third; }],
  ['用户切出 Codex', (s) => { s.fg = 99; }],
  ['同一窗口句柄的进程已变', (s) => { s.pid++; }],
  ['电脑锁屏', (s) => { s.enabled = false; }],
]) {
  test('答题期间' + reason + '，不再切换会话或抢回焦点', async () => {
    const { answer, events } = setup();
    assert.deepEqual(await answer({ ok: true }, change), { ok: true });
    assert.deepEqual(events, [url(target), ready]);
  });
}

test('原会话或答题会话标题重名时不猜测应恢复的会话 ID', async () => {
  for (const index of [0, 1]) {
    const { threads, answer, events } = setup();
    threads[2].title = threads[index].title;
    assert.deepEqual(await answer({ ok: true }), { ok: true });
    assert.deepEqual(events, [url(target), ready]);
  }
});

test('原前台是其他应用时先恢复会话，仅在原进程没有变化时归还焦点', async () => {
  for (const replaced of [false, true]) {
    const { state, answer, events } = setup();
    state.fg = 99;
    const expected = [url(target), ready, url(original)];
    if (!replaced) expected.push({ restore: 99, pid: state.appPid });
    assert.deepEqual(await answer({ ok: true }, (s) => { if (replaced) s.appPid++; }), { ok: true });
    assert.deepEqual(events, expected);
  }
});

test('恢复原会话链接失败也不改变成功回执或重新作答', async () => {
  const { state, answer, events } = setup();
  state.failReturn = true;
  assert.deepEqual(await answer({ ok: true }), { ok: true });
  assert.deepEqual(events, [url(target), ready, url(original)]);
  assert.equal(state.active, target);
});

test('显式打开会话始终走原有链接，不因答题优化跳过或恢复', async () => {
  for (const active of [original, target]) {
    const { api, events, state } = setup(active);
    const result = await api.navigate('codex:' + target, false);
    assert.equal(result.ok, true);
    assert.equal(result.hwnd, 42);
    assert.deepEqual(events, [url(target)]);
    assert.equal(state.active, target);
  }
});
