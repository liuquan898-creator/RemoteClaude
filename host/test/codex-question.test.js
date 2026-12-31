'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCodex } = require('../sessions/codex');
const { createSubmit, displayQuestion } = require('../sessions/codex-question');

const sessionId = '01999888-8888-7777-8888-111111111111';
const question = '选择交付方式？', options = ['服务器和本地', '仅服务器', '仅本地'];
function setup() {
  const events = [];
  const state = { foreground: 42, locked: false, enabled: true, valid: true };
  const native = {
    foreground: () => state.foreground, isCodexWindow: (hwnd) => hwnd === 42,
    enumCodexWindows: () => [{ hwnd: 42, minimized: false, title: 'Codex' }],
  };
  const codex = createCodex({
    native, enabled: () => state.enabled, log: () => {}, wait: async () => {},
    read: () => [{ id: sessionId, title: '模拟会话', cwd: '' }],
    openUrl: async (url) => events.push(url),
  });
  const run = async (hwnd, data) => {
    events.push({ hwnd, ...data });
    if (data.action === 'inspect') {
      if (state.before) await state.before();
      return state.match || { ok: true };
    }
    if (data.action === 'prepare') return state.onPrepare ? state.onPrepare() : { ok: true, cardId: '12,34' };
    return state.result || { ok: true };
  };
  const logs = [];
  const submit = createSubmit({ native, codex, enabled: () => state.enabled, locked: () => state.locked, run,
    log: (entry) => logs.push(entry) });
  const req = { sessionId, question, options, label: options[1], current: () => state.valid };
  return { events, state, submit, req, codex, logs };
}

test('仅转换配对的行内代码并统一空白，路径、标点、运算符和数字原样保留', () => {
  assert.equal(displayQuestion(question), question);
  assert.equal(displayQuestion(' \t先看\r\n 第  13 项？  '), '先看 第 13 项？');
  assert.equal(displayQuestion('确认`C:\\src\\a_b-2.cpp`里的 `x + 1 >= y && x != 0`？'),
    '确认C:\\src\\a_b-2.cpp里的 x + 1 >= y && x != 0？');
  assert.equal(displayQuestion('**选项** [文档](url) `v1.2.3` __x__'), '**选项** [文档](url) v1.2.3 __x__');
});

test('出现不完整、转义、连续或跨行的反引号时保留整道题的标记', () => {
  for (const raw of ['`已配对` 和 `残缺', '\\`转义`', '`转义\\`', '``含`反引号``',
    '```代码```', '`a``b`', '` `', '`a\nb`']) {
    assert.equal(displayQuestion(raw), raw.replace(/\s+/g, ' '));
  }
});

test('长题核对和作答都携带完整原题与显示文本，原选项和自填内容不参与转换', async () => {
  const prefix = '原文'.repeat(950);
  const raw = prefix + '\n确认`a_b += 2`？';
  const choices = ['保留`a_b`', '改成`a_2`'];
  for (const custom of [false, true]) {
    const { events, submit, req } = setup();
    const reply = custom ? { text: '使用`a_1`。\n保留两行。', label: undefined } : { label: choices[0] };
    assert.deepEqual(await submit({ ...req, question: raw, options: choices, ...reply }), { ok: true });
    const data = { hwnd: 42, question: raw, displayQuestion: prefix + ' 确认a_b += 2？', options: choices,
      index: custom ? -1 : 0, ...(custom ? { text: reply.text } : {}) };
    assert.deepEqual(events.slice(1), [{ ...data, action: 'inspect' }, { ...data, action: 'answer' }]);
  }
});

test('手机选择原题第二项，切到该会话，完整核对后才发送，导航全程串行', async () => {
  const { events, submit, state, req, codex } = setup();
  state.before = async () => {
    assert.equal((await submit(req)).code, 'busy');
    assert.equal((await codex.navigate('codex:' + sessionId, false)).code, 'busy');
  };
  assert.deepEqual(await submit(req), { ok: true });
  assert.deepEqual(events, [
    'codex://threads/' + sessionId,
    { hwnd: 42, action: 'inspect', question, options, index: 1 },
    { hwnd: 42, action: 'answer', question, options, index: 1 },
  ]);
});

test('自填和选项互斥，仍需核对全部选项和会话后才能使用卡片输入框', async () => {
  const { events, submit, state, req } = setup();
  const text = '两项都不选。\n这是自填内容 🙂';
  assert.equal((await submit({ ...req, text })).code, 'bad');
  const custom = { ...req, label: undefined, text };
  for (const invalid of ['  ', 'x'.repeat(2001), 'x\0x', '\ud800', true, []]) {
    assert.equal((await submit({ ...custom, text: invalid })).code, 'bad');
  }
  assert.deepEqual(events, []);
  assert.deepEqual(await submit(custom), { ok: true });
  assert.deepEqual(events, [
    'codex://threads/' + sessionId,
    { hwnd: 42, action: 'inspect', question, options, index: -1, text },
    { hwnd: 42, action: 'answer', question, options, index: -1, text },
  ]);
  state.before = () => { state.valid = false; };
  assert.equal((await submit(custom)).code, 'codex-stale');
  assert.equal(events.at(-1).action, 'inspect');
});

test('禁止伪造选项、过期问题、未授权或锁屏时的导航和回答', async () => {
  const { req, submit, state, events } = setup();
  for (const invalid of [{ label: '1' }, { options: ['重复', '重复'], label: '重复' }, { sessionId: '../unsafe' }]) {
    assert.equal((await submit({ ...req, ...invalid })).code, 'bad');
  }
  state.locked = true;
  assert.equal((await submit(req)).code, 'locked');
  state.locked = false;
  state.valid = false;
  assert.equal((await submit(req)).code, 'codex-stale');
  state.enabled = false;
  assert.equal((await submit(req)).code, 'codex-unavailable');
  assert.deepEqual(events, []);
});

test('桌面卡片不符、检查期间被回答、切出、锁屏或停用，均不得发送', async () => {
  for (const change of [{ valid: false }, { foreground: 15 }, { locked: true }, { enabled: false }, { match: { ok: false, code: 'codex-stale' } }]) {
    const { events, submit, state, req } = setup();
    state.before = () => Object.assign(state, change);
    assert.equal((await submit(req)).ok, false);
    assert.equal(events.length, 2);
    assert.equal(events[1].action, 'inspect');
  }
});

test('单选题只读检查不通过时明确告知未发送，日志只记录失败阶段', async () => {
  const { events, submit, state, req, logs } = setup();
  state.match = { ok: false, code: 'codex-unavailable' };
  assert.deepEqual(await submit(req), { ok: false, code: 'codex-unavailable', notSent: true });
  assert.equal(events.some((v) => v.action === 'answer'), false);
  assert.deepEqual(logs, ['读取题卡失败（codex-unavailable）']);
});

test('桌面端没有确认发送成功时不自动重试或报告未发送', async () => {
  const { events, submit, state, req, logs } = setup();
  state.result = { ok: false, code: 'codex-unavailable' };
  assert.deepEqual(await submit(req), state.result);
  assert.equal(events.filter((v) => v.action === 'answer').length, 1);
  assert.deepEqual(logs, ['发送或确认答案失败（codex-unavailable）']);
});

const pages = Array.from({ length: 5 }, (_, i) => ({ question: '第 ' + (i + 1) + ' 项？', options, label: options[i % 3] }));

test('五题共用一次导航，检查、准备，再确认会话后只发送一次', async () => {
  const { req, events, submit } = setup();
  assert.deepEqual(await submit({ sessionId, current: req.current, pages }), { ok: true });
  assert.equal(events[0], 'codex://threads/' + sessionId);
  assert.deepEqual(events.slice(1).map(e => e.action), ['inspect', 'prepare', 'answer']);
  assert.equal(events[3].cardId, '12,34');
  for (const step of events.slice(1)) assert.deepEqual(step.pages.map(p => p.index), [0, 1, 2, 0, 1]);
});

test('题组内容无效时不导航，准备后锁屏、切出、失效或选项核对失败时不发送', async () => {
  const { req, events, submit, state } = setup();
  for (const bad of [[], pages.slice(0, 1), [...pages, pages[0]], [pages[0], pages[0]],
    [pages[0], { ...pages[1], label: '不存在' }], [pages[0], { ...pages[1], label: undefined, text: '其他' }]]) {
    assert.deepEqual(await submit({ sessionId, current: req.current, pages: bad }), { ok: false, code: 'bad' });
  }
  assert.deepEqual(events, []);
  for (const change of [{ locked: true }, { foreground: 18 }, { enabled: false }, { valid: false }, null]) {
    Object.assign(state, { locked: false, foreground: 42, enabled: true, valid: true });
    state.onPrepare = () => {
      if (!change) return { ok: false, code: 'codex-stale' };
      Object.assign(state, change);
      return { ok: true, cardId: '12,34' };
    };
    assert.equal((await submit({ sessionId, current: req.current, pages })).ok, false);
    assert.equal(events.at(-1).action, 'prepare');
  }
  assert.equal(events.some(e => e.action === 'answer'), false);
});
