'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWindowTitles } = require('../sessions/codex-titles');
const { titleHash } = require('../sessions/codex-return');

const first = { id: '01999888-8888-7777-8888-111111111111', title: '整理需求' };
const second = { id: '01999888-8888-7777-8888-222222222222', title: '调整配色' };
const third = { id: '01999888-8888-7777-8888-333333333333', title: '测试手机端' };
const name = (row) => 'Codex · ' + row.title;

function fixture(options = {}) {
  const state = {
    enabled: true, time: 0, calls: [], closed: 0, reads: 0,
    windows: new Map(), rows: [first, second, third], duplicates: new Set(),
  };
  const native = {
    isCodexWindow: (h) => state.windows.has(h),
    windowPid: (h) => state.windows.get(h)?.pid,
    isIconic: (h) => !!state.windows.get(h)?.minimized,
  };
  function add(h, row, independent = true) {
    const w = { pid: 42, hash: titleHash(row), independent, minimized: false };
    state.windows.set(h, w);
    return w;
  }
  function list() {
    return [...state.windows].map(([hwnd, w]) => ({
      hwnd, pid: w.pid, minimized: w.minimized, codex: true, title: 'Codex', closable: false,
    }));
  }
  const probe = {
    async header(h, preview) {
      state.calls.push(['header', h, preview]);
      return state.windows.get(h).hash;
    },
    async minimized(h) {
      state.calls.push(['minimized', h]);
      return state.windows.get(h).hash;
    },
    close() { state.closed++; },
  };
  function read(_, { verifyId } = {}) {
    if (state.error) throw new Error('索引暂不可用');
    if (!verifyId) {
      state.reads++;
      return state.rows;
    }
    const matches = state.rows.filter((r) => r.id === verifyId);
    if (state.duplicates.has(verifyId)) matches.push({ ...matches[0], id: third.id });
    return matches;
  }
  const api = createWindowTitles({
    native, enabled: () => state.enabled, isIndependent: (h) => state.windows.get(h)?.independent,
    read, probe, now: () => state.time, ...options,
  });
  return { api, list, add, state, probe };
}

test('四个通用窗口按手机顺序补全真实标题，只标记独立窗口，不改输入或增加任何字段权限', async () => {
  const { api, add, list, state } = fixture();
  add(10, first, false);
  add(11, second);
  add(12, third);
  add(13, null);
  const wins = list().reverse();
  const original = structuredClone(wins);
  assert.deepEqual(api.decorate(wins).map((w) => w.title), [1, 2, 3, 4].map((i) => 'Codex · 窗口 ' + i));
  await Promise.all([api.refresh(wins), api.refresh(wins), api.refresh([wins[0]])]);
  assert.equal(state.reads, 1);
  assert.deepEqual(state.calls, [13, 12, 11, 10].map((h) => ['header', h, true]));
  const expected = ['Codex · 窗口 1', name(third), name(second), name(first)];
  assert.deepEqual(api.decorate(wins), wins.map((w, i) => ({ ...w, title: expected[i] })));
  assert.deepEqual(wins, original);
  assert.deepEqual(api.openIds(), new Set(['codex:' + third.id, 'codex:' + second.id]));
  assert.equal(api.titleFor(10, 42), name(first));
  assert.equal(api.titleFor(13, 42), '');
});

test('主窗口和多个副本同名时仅为不可关窗口加序号，已绑定的手机关窗标题保持原样', async () => {
  const { api, add, list, state } = fixture();
  add(10, first, false);
  add(11, first);
  add(12, first);
  add(13, null);
  const wins = list();
  Object.assign(wins[1], { title: name(first), closable: true });
  wins[3].title = 'Codex · 本机原名';
  await api.refresh(wins);
  assert.deepEqual(api.decorate(wins).map((w) => [w.title, w.closable]), [
    [name(first) + '（窗口 1）', false], [name(first), true], [name(first) + '（窗口 3）', false],
    ['Codex · 本机原名', false],
  ]);
  assert.equal(api.titleFor(12, 42), name(first));
  assert.deepEqual([...api.openIds()], ['codex:' + first.id]);
  state.duplicates.add(first.id);
  await api.refresh(wins);
  assert.equal(api.openIds().size, 0, '列表以外存在重名');
  state.duplicates.clear();
  state.rows = [first, { ...second, title: first.title }];
  await api.refresh(wins);
  assert.equal(api.openIds().size, 0, '索引内存在重名');
  assert.equal(api.titleFor(10, 42), name(first));
});

test('刷新时重新核对改名、切页和归档，页头不一致不沿用旧手机关窗标题', async () => {
  const { api, add, list, state } = fixture();
  const w = add(10, first);
  const wins = list();
  Object.assign(wins[0], { title: name(first), closable: true });
  await api.refresh(wins);
  assert.deepEqual(api.decorate(wins), wins);
  const renamed = { ...first, title: '已改名' };
  state.rows = [renamed, second];
  w.hash = titleHash(renamed);
  await api.refresh(wins);
  assert.deepEqual(api.decorate(wins), [{ ...wins[0], title: name(renamed), closable: false }]);
  w.hash = titleHash(second);
  await api.refresh(wins);
  assert.deepEqual(api.decorate(wins), [{ ...wins[0], title: name(second), closable: false }]);
  assert.deepEqual([...api.openIds()], ['codex:' + second.id]);
  state.rows = [renamed];
  await api.refresh(wins);
  assert.equal(api.titleFor(10, 42), '');
  assert.equal(api.openIds().size, 0);
  assert.deepEqual(api.decorate(wins), [{ ...wins[0], title: 'Codex · 窗口 1', closable: false }]);
  assert.equal(state.reads, 4);
  w.hash = titleHash(first);
  await api.refresh(wins);
  assert.deepEqual(api.decorate(wins), wins, '未能读取索引但页头仍匹配时保留手机绑定原名');
});

test('最小化只读提示，不还原，标记仍在才可沿用最近核验的缓存且不续期', async () => {
  const { api, add, list, state } = fixture({ cacheMs: 100 });
  const w = add(10, first);
  w.minimized = true;
  assert.equal(await api.locateMinimized(10, 42), titleHash(first));
  assert.deepEqual(state.calls, [['minimized', 10]]);
  assert.equal(api.titleFor(10, 42), name(first));
  w.minimized = false;
  assert.equal(api.titleFor(10, 42), '', '已还原，重新核验可见页头');
  await api.refresh(list());
  w.hash = '';
  w.minimized = true;
  state.time = 90;
  assert.equal(await api.locateMinimized(10, 42), titleHash(first));
  state.time = 110;
  assert.equal(await api.locateMinimized(10, 42), '');
  w.hash = titleHash(second);
  assert.equal(await api.locateMinimized(10, 42), titleHash(second));
  w.hash = '';
  w.independent = false;
  assert.equal(await api.locateMinimized(10, 42), '');
  assert.equal(api.openIds().size, 0);
  assert.equal(w.minimized, true);
});

test('关闭复用同一进程的句柄时，旧请求不能覆盖新显示名，进程换代或丢失标记后不沿用识别结果', async () => {
  const { api, add, list, probe } = fixture();
  const old = Promise.withResolvers();
  const normal = probe.minimized;
  add(10, first).minimized = true;
  probe.minimized = () => old.promise;
  const request = api.locateMinimized(10, 42);
  api.destroyed(10);
  const w = add(10, second);
  w.minimized = true;
  probe.minimized = normal;
  const fresh = api.refresh(list());
  old.resolve(titleHash(first));
  await fresh;
  assert.equal(await request, '');
  assert.equal(api.titleFor(10, 42), name(second));
  w.pid = 43;
  assert.equal(api.titleFor(10, 42), '');
  assert.equal(api.titleFor(10, 43), '');
  w.hash = '';
  assert.equal(await api.locateMinimized(10, 43), '');
  assert.deepEqual([...api.openIds()], []);
});

test('锁屏、断线和重置取消等待并清空显示，迟到结果不会恢复，禁用时不读会话', async () => {
  const { api, add, list, probe, state } = fixture();
  add(10, first);
  await api.refresh(list());
  const gate = Promise.withResolvers();
  probe.header = () => gate.promise;
  const pending = api.refresh(list());
  state.enabled = false;
  api.reset();
  await pending;
  assert.equal(state.closed, 1);
  assert.equal(api.titleFor(10, 42), '');
  assert.equal(api.openIds().size, 0);
  await api.refresh(list());
  state.enabled = true;
  gate.resolve(titleHash(first));
  await new Promise(setImmediate);
  assert.equal(api.titleFor(10, 42), '');
  assert.equal(state.reads, 1);
  assert.equal(api.decorate(list())[0].title, 'Codex · 窗口 1');
});

test('页头异常或整批超时只影响未核验窗口，索引出错、截断、无效来源不展示旧标题', async () => {
  const { api, add, list, probe, state } = fixture({ timeoutMs: 30 });
  add(10, first);
  add(11, second);
  add(12, third);
  const gate = Promise.withResolvers();
  const normal = probe.header;
  probe.header = async (h) => {
    if (h === 10) return gate.promise;
    if (h === 11) throw new Error('暂时不可读');
    return normal(h);
  };
  await api.refresh(list());
  assert.equal(state.closed, 1);
  assert.deepEqual(api.decorate(list()).map((w) => w.title), ['Codex · 窗口 1', 'Codex · 窗口 2', name(third)]);
  probe.header = normal;
  state.error = true;
  await api.refresh(list());
  gate.resolve(titleHash(first));
  await new Promise(setImmediate);
  assert.equal(api.openIds().size, 0);
  assert.equal(api.titleFor(10, 42), '');
  assert.equal(api.titleFor(12, 42), '');
  state.error = false;
  state.rows = [{ ...first, title: '长'.repeat(200) }, { ...second, title: '未命名聊天' }, { ...third, id: 'bad' }];
  for (const [i, row] of state.rows.entries()) state.windows.get(i + 10).hash = titleHash(row);
  await api.refresh(list());
  assert.deepEqual(api.decorate(list()).map((w) => w.title), [1, 2, 3].map((i) => 'Codex · 窗口 ' + i));
});

test('窗口多于探针队列容量时分批识别，刷新单个窗口保留其他仍有效的显示名', async () => {
  const { api, add, list, probe, state } = fixture();
  for (let i = 0; i < 15; i++) add(i + 1, first);
  const normal = probe.header;
  let outstanding = 0;
  probe.header = async (h) => {
    if (++outstanding > 8) throw new Error('队列已满');
    await new Promise(setImmediate);
    outstanding--;
    return normal(h);
  };
  await api.refresh(list());
  assert.equal(state.calls.length, 15);
  state.windows.get(1).hash = titleHash(second);
  await api.refresh([list()[0]]);
  assert.equal(api.titleFor(1, 42), name(second));
  assert.equal(api.titleFor(15, 42), name(first));
});
