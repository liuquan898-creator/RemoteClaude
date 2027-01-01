'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createCodex, readThreads, buildGroups } = require('../sessions/codex');
const { createWindowSessions } = require('../sessions/codex-windows');
const { createFollow } = require('../sessions/codex-follow');
const { titleHash } = require('../sessions/codex-return');

const start = 1798647159819;
const cwd = path.resolve('测试项目');
const original = { id: '01999888-8888-7777-8888-111111111111', title: '历史会话', cwd };
const fresh = { id: '01999888-8888-7777-8888-222222222222', title: '刚建立的会话', cwd };
const other = { id: '01999888-8888-7777-8888-333333333333', title: '同时建立的会话', cwd };
const env = buildGroups([original])[0].env;
const freshId = 'codex:' + fresh.id;

test('新建索引按创建时间筛选桌面用户记录，兼容空毫秒、秒级旧库，忽略旧聊天更新和子代理', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-codex-new-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads(id TEXT, originator TEXT, thread_source TEXT, archived INTEGER, cwd TEXT, name TEXT, title TEXT, created_at INTEGER, created_at_ms INTEGER, updated_at INTEGER)');
    const add = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const sec = Math.floor(start / 1000);
    for (const [id, ms, seconds = sec, origin = 'Codex Desktop', kind = 'user', archived = 0] of [
      ['fresh', start], ['old', start - 1], ['null', null], ['seconds', sec], ['updated', null, sec - 20],
      ['sub', start, sec, 'Codex Desktop', 'subagent'], ['cli', start, sec, 'codex_exec'], ['archived', start, sec, 'Codex Desktop', 'user', 1],
    ]) add.run(id, origin, kind, archived, cwd, '名称', '标题', seconds, ms, sec + 1);
    const read = () => readThreads(home, { createdSince: start }).map((r) => r.id).sort();
    assert.deepEqual(read(), ['fresh', 'null', 'seconds']);
    db.exec('ALTER TABLE threads DROP COLUMN created_at_ms');
    assert.deepEqual(read(), ['fresh', 'null', 'old', 'seconds']);
    db.exec('ALTER TABLE threads DROP COLUMN thread_source');
    assert.deepEqual(read(), []);
  } finally { db.close(); }
});

function fixture() {
  const state = {
    time: start, enabled: true, fg: 10, rows: [{ ...original }], invoked: [], tiled: [], urls: [],
    windows: new Map([[10, { pid: 42, hash: '' }]]),
  };
  const native = {
    windowPid: (h) => state.windows.get(h)?.pid,
    isCodexWindow: (h) => state.windows.has(h),
    foreground: () => state.fg, windowTitle: () => 'ChatGPT',
    isIconic: (h) => !!state.windows.get(h)?.minimized,
    enumCodexWindows: () => [...state.windows].map(([hwnd, w]) => ({ hwnd, pid: w.pid, title: 'ChatGPT' })),
  };
  const enabled = () => state.enabled;
  const now = () => state.time;
  const wait = async (ms) => { state.time += ms; state.tick?.(ms); };
  const bindings = createWindowSessions({
    enabled, native, wait, now, onPopout: (h) => state.tiled.push(h),
    isIndependent: (h, pid) => state.tiled.includes(h) && state.windows.get(h)?.pid === pid,
    probe: { header: async (h) => {
      state.probing?.(h);
      return state.windows.get(h)?.hash || '';
    }, close() {} },
    invoke: async (h, pid, hash) => {
      state.invoked.push({ h, pid, hash, at: now(), busy: api.navigating() });
      state.fg = h + 1;
      state.windows.set(h + 1, { pid, hash: state.slow ? '' : hash });
      return true;
    },
  });
  const api = createCodex({
    enabled, native, bindings, now, wait, log() {}, isDir: () => true, openUrl: (url) => state.urls.push(url),
    pendingRestore: () => state.restoring,
    read: (_, options) => {
      if (options?.createdSince !== undefined) state.since = options.createdSince;
      return state.rows;
    },
  });
  function send(row = fresh) {
    state.rows.push({ ...row });
    state.windows.get(state.fg).hash = titleHash(row);
  }
  return { api, state, send, bindings };
}

test('手机新建、发送、核验、保护源窗口、平铺并换画面全流程；再次打开复用独立窗', async () => {
  const { api, state, send, bindings } = fixture();
  const events = [];
  const follow = createFollow({
    codex: api, enabled: () => state.enabled, log: assert.fail,
    notify: (...args) => events.push([...args, state.invoked.length, state.tiled.length]),
  });
  const opened = await follow.navigate(env, true);
  assert.equal(opened.hwnd, 10);
  assert.equal(opened.codexSession, undefined);
  assert.ok(opened.codexDraft);
  follow.watch('phone', 10, opened.codexDraft);
  const intent = follow.input('phone', 10);
  assert.ok(intent);
  assert.equal(api.hasPendingNew(10), true);
  assert.equal(await api.afterSend(11), null);
  assert.equal(state.invoked.length, 0);
  state.rows.push({ ...other, cwd: path.resolve('别的项目') });
  let repeats = 0;
  let lastTap;
  state.tick = (ms) => {
    if (ms !== 650) return;
    if (++repeats === 1) {
      lastTap = state.time;
      void follow.sent(intent);
    }
    if (repeats === 2) send({ ...fresh, title: '' });
    if (repeats === 3) {
      state.rows.at(-1).title = fresh.title;
      state.windows.get(10).hash = titleHash(fresh);
    }
  };
  await follow.sent(intent);
  assert.equal(state.since, start);
  assert.deepEqual(events, [
    ['bind', 'phone', opened.codexDraft, { id: freshId, pid: 42 }, 0, 0],
    ['opened', 'phone', opened.codexDraft, {
      ok: true, hwnd: 11, title: 'Codex · ' + fresh.title, codexSession: freshId, created: true, envOk: true,
    }, 1, 1],
  ]);
  assert.equal(follow.input('phone', 10), null);
  assert.deepEqual(state.invoked, [{ h: 10, pid: 42, hash: titleHash(fresh), at: lastTap + 1300, busy: true }]);
  assert.deepEqual(state.tiled, [11]);
  assert.equal(api.navigating(), false);
  assert.equal(api.hasPendingNew(10), false);
  assert.equal(await api.afterSend(10), null);
  assert.equal(bindings.lookup(freshId).hwnd, 11);
  const again = await follow.navigate(freshId, false);
  assert.equal(again.hwnd, 11);
  assert.equal(again.created, false);
  assert.equal(state.invoked.length, 1);
  assert.deepEqual(state.tiled, [11]);
  assert.equal(state.urls.length, 1);
});

test('升级后手机新建先等已有窗口恢复，连点不重复发链接，草稿落在恢复的子窗时不再弹出', async () => {
  const { api, state, send } = fixture();
  const ready = Promise.withResolvers();
  state.restoring = ready.promise;
  const opening = api.navigate(env, true);
  assert.deepEqual(await api.navigate(env, true), { ok: false, code: 'busy' });
  assert.deepEqual(state.urls, []);
  state.tiled.push(10);
  ready.resolve();
  const draft = await opening;
  assert.equal(draft.hwnd, 10);
  send();
  const selected = await api.afterSend(10);
  assert.equal(selected.hwnd, 10);
  assert.equal(selected.created, false);
  assert.equal((await api.navigate(freshId, false)).hwnd, 10);
  assert.equal(state.urls.length, 1);
  assert.deepEqual(state.invoked, []);
});

test('未选项目允许桌面端分配目录；轻点没有产生新记录时可再次触发，原记录不会被当成新会话', async () => {
  const { api, state, send } = fixture();
  await api.navigate('codex:new', true);
  state.windows.get(10).hash = titleHash(original);
  assert.equal(await api.afterSend(10), null);
  assert.ok(api.hasPendingNew(10));
  send();
  assert.equal((await api.afterSend(10)).codexSession, freshId);
  assert.equal(state.invoked.length, 1);
});

test('多个候选、重名、截断、项目不符、页头不符或期间进程、前台、授权有变化时不操作窗口', async () => {
  for (const change of [
    (s) => s.rows.push(other),
    (s) => s.rows.push({ ...other, cwd: path.resolve('另一个项目'), title: fresh.title }),
    (s) => { s.rows[1].title = '长'.repeat(200); },
    (s) => { s.rows[1].cwd = path.resolve('另一个项目'); },
    (s) => { s.windows.get(10).hash = titleHash(original); },
    (s) => { s.windows.get(10).pid = 43; },
    (s) => { s.fg = 11; },
    (s) => { s.windows.get(10).minimized = true; },
    (s) => { s.enabled = false; },
    (s) => { s.time += 16 * 60 * 1000; },
    (s) => { s.probing = () => s.rows.pop(); },
    (s) => { s.probing = () => { s.rows.push(other); }; },
    (s) => { s.probing = () => { s.current = false; }; },
    (s, api) => { s.probing = () => api.cancelNew(10); },
  ]) {
    const { api, state, send } = fixture();
    await api.navigate(env, true);
    send();
    change(state, api);
    const identified = [];
    const result = await api.afterSend(10, () => state.current !== false, (b) => identified.push(b));
    assert.equal(result, null, change.toString());
    assert.deepEqual(identified, [], change.toString());
    assert.deepEqual(state.invoked, [], change.toString());
  }
});

test('验证期间开始新导航，旧草稿不能再弹窗；临时答题不接管新会话', async () => {
  const { api, state, send } = fixture();
  await api.navigate(env, true);
  send();
  const waiting = api.afterSend(10);
  const response = await api.navigate(freshId, false, async (hwnd) => ({ hwnd }));
  assert.equal(await waiting, null);
  assert.deepEqual(response, { hwnd: 10 });
  assert.deepEqual(state.invoked, []);
});

test('慢弹窗结果透传，索引中途出现重名时不能登记或平铺', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const duplicate of [false, true]) {
    const { api, state, send, bindings } = fixture();
    await api.navigate(env, true);
    send();
    state.slow = true;
    const result = await api.afterSend(10);
    assert.equal(result.pending, true);
    assert.equal(api.navigating(), false);
    assert.deepEqual(state.tiled, []);
    if (duplicate) state.rows.push({ ...other, title: fresh.title });
    state.windows.get(11).hash = titleHash(fresh);
    t.mock.timers.tick(1000);
    assert.equal((await result.pendingResult)?.hwnd, duplicate ? undefined : 11);
    assert.deepEqual(state.tiled, duplicate ? [] : [11]);
    assert.equal(state.invoked.length, 1);
    bindings.forget();
  }
});

test('新建链接落在已经登记的子窗时，等旧聊天离开再释放旧绑定，发送后不会再弹一份', async () => {
  for (const switchPage of [true, false]) {
    const { api, state, send, bindings } = fixture();
    const previous = 'codex:' + original.id;
    state.windows.get(10).hash = titleHash(original);
    assert.equal((await api.navigate(previous, false)).hwnd, 11);
    state.tick = (ms) => {
      if (switchPage && ms === 200) state.windows.get(11).hash = '';
    };
    const opened = await api.navigate(env, true);
    assert.equal(opened.ok, switchPage);
    assert.equal(api.hasPendingNew(11), switchPage);
    assert.equal(!!bindings.lookup(previous), !switchPage);
    if (switchPage) {
      assert.equal(opened.title, 'Codex');
      send();
      const selected = await api.afterSend(11);
      assert.equal(selected.hwnd, 11);
      assert.equal(selected.created, false);
      assert.deepEqual(state.tiled, [11]);
      assert.equal(state.invoked.length, 1);
      assert.equal((await api.navigate(freshId, false)).hwnd, 11);
      assert.equal(state.urls.length, 2);
    }
  }
});
