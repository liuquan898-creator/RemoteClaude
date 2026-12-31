'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFollow } = require('../sessions/codex-follow');

const id = 'codex:11111111-1234-4321-abcd-123456789abc';
const source = { ok: true, hwnd: 10, created: true };
const popup = { ok: true, hwnd: 11, created: true, codexSession: id };
const changed = { ok: false, code: 'codex-changed' };
const tick = () => new Promise(setImmediate);

function setup(reply = source) {
  const events = [];
  const state = { online: true };
  const api = createFollow({
    enabled: () => state.online, notify: (...a) => events.push(a), log: assert.fail,
    codex: {
      navigate: async () => reply,
      cancelNew: () => { state.cancelled = true; },
      hasPendingNew: () => true,
      afterSend: async (hwnd, current, bind) => {
        assert.equal(hwnd, 10);
        assert.equal(current(), true);
        bind({ id, pid: 42 });
        return state.result;
      },
    },
  });
  return { api, events, state };
}

test('慢窗在手机连接前就绪，回执能跨 IPC 且只能交接给选中原窗口的连接一次', async () => {
  const p = Promise.withResolvers();
  const { api, events } = setup({ ...source, created: false, codexSession: id, pending: true, pendingResult: p.promise });
  const reply = structuredClone(await api.navigate(id, false));
  assert.equal(reply.pendingResult, undefined);
  assert.equal(reply.hwnd, 10);
  p.resolve(popup);
  await tick();
  api.watch('b', 15, reply.codexDraft);
  assert.deepEqual(events, []);
  api.watch('a', 10, reply.codexDraft);
  api.watch('b', 10, reply.codexDraft);
  assert.deepEqual(events, [['opened', 'a', reply.codexDraft, popup]]);
});

test('原页已切走时等待真正的目标，核验超时、错会话或中途掉线时拒绝选中', async () => {
  for (const mode of ['success', 'timeout', 'wrong', 'reset']) {
    const p = Promise.withResolvers();
    const { api } = setup({ ...changed, pending: true, pendingResult: p.promise });
    const result = api.navigate(id, false);
    await tick();
    if (mode === 'reset') api.reset();
    p.resolve(mode === 'timeout' ? null : mode === 'wrong' ? { ...popup, codexSession: 'codex:other' } : popup);
    assert.deepEqual(await result, mode === 'success' ? popup : changed);
  }
});

test('首条消息提交后手机换窗、断线、核验失败或返回原窗均不切画面', async () => {
  for (const mode of ['cancel', 'reset', 'offline', 'wrong', 'timeout', 'source', 'ok']) {
    const { api, events, state } = setup();
    const { codexDraft } = await api.navigate('codex:new', true);
    api.watch('a', 10, codexDraft);
    api.watch('b', 10, codexDraft);
    assert.equal(api.input('b', 10), null);
    assert.equal(api.input('a', 11), null);
    const p = Promise.withResolvers();
    state.result = { pending: true, pendingResult: p.promise };
    const target = api.input('a', 10);
    const sent = api.sent(target);
    assert.equal(events[0][0], 'bind');
    assert.deepEqual(target.binding, {id, pid: 42});
    if (mode === 'cancel') api.cancel('a', codexDraft);
    if (mode === 'reset') api.reset();
    if (mode === 'offline') state.online = false;
    p.resolve(mode === 'wrong' ? { ...popup, codexSession: 'codex:other' } :
      mode === 'timeout' ? null : mode === 'source' ? source : popup);
    await sent;
    assert.deepEqual(events.map(([event]) => event), mode === 'ok' ? ['bind', 'opened'] : ['bind']);
  }
});

test('同一窗口重新新建时旧标识不能取消、触发或接管新草稿', async () => {
  const { api, state, events } = setup();
  const first = await api.navigate('codex:new', true);
  api.watch('a', 10, first.codexDraft);
  const stale = api.input('a', 10);
  const next = await api.navigate('codex:new', true);
  api.watch('a', 10, next.codexDraft);
  api.cancel('a', first.codexDraft);
  await api.sent(stale);
  assert.deepEqual(events, []);
  assert.ok(api.input('a', 10));
  assert.ok(!state.cancelled);
  api.cancel('a', next.codexDraft);
  assert.equal(state.cancelled, true);
});
