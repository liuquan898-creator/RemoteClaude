'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createCodex, isCodexId, windowTitle } = require('../sessions/codex');
const { titleHash } = require('../sessions/codex-return');
const { createWindowTitles } = require('../sessions/codex-titles');
const { createWindowSessions } = require('../sessions/codex-windows');
const { sortByPosition } = require('../winorder');
const { reply } = require('../winlist');

// 执行主进程给手机提供的实际列表、选窗、打开和关窗入口。只替换系统、索引和桌面探针。
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function section(from, to) {
  const start = main.indexOf(from), end = main.indexOf(to, start);
  assert.ok(start >= 0 && end > start);
  return main.slice(start, end);
}
const source = new vm.Script([
  section('const codexOnline =', 'const allowedWindow ='),
  section('function listTargetWindows()', 'const codexLayout ='),
  section("ipcMain.handle('rc:prepare',", '// ---------------------------------------------------------------- 看整个桌面'),
  section("ipcMain.handle('rc:sessions',", "ipcMain.handle('rc:managed-set',"),
  section("ipcMain.handle('rc:open-session',", '// 新建环境（协议文档'),
  section("ipcMain.handle('rc:close-window',", '// ---------------------------------------------------------------- 手机审批'),
  '({ codex, codexTiling, codexTitles, codexWindows, resetCodexWindowList })',
].join('\n'));

function fixture(t) {
  const rows = ['聊天甲', '聊天乙'].map((title, i) => ({ id: '01234567-1234-1234-1234-00000000000' + i, title }));
  const id = 'codex:' + rows[0].id;
  const state = { fg: 10, clicks: 0, links: 0, creates: 0, closed: [], locked: false,
    minimized: new Set(), minimizedReads: [], restores: [], panels: new Set() };
  const windows = new Map([[10, rows[1]], [13, rows[0]], [11, rows[0]], [12, rows[0]]]);
  const native = {
    enumCodexWindows: () => [...windows.keys()].map((hwnd) => ({
      hwnd, pid: 42, title: 'ChatGPT', minimized: state.minimized.has(hwnd), rect: [hwnd, 0, hwnd + 1, 1],
    })),
    enumTargetWindows: () => [{ hwnd: 5, title: 'Claude 会话', rect: [5, 0, 6, 1] }],
    isCodexWindow: (h) => windows.has(h), isCodexTiled: (h) => h > 10 && windows.has(h),
    markCodexTiled: (h, pid) => h > 10 && windows.has(h) && pid === 42,
    foreground: () => state.fg, isIconic: (h) => state.minimized.has(h), windowPid: (h) => windows.has(h) ? 42 : 0,
    postClose(h) { state.closed.push(h); return windows.delete(h); },
    bringToFront(h) { state.fg = h; state.clicks++; },
    restoreIfMinimized(h) { state.restores.push(h); return state.minimized.delete(h); },
    frameBounds: () => null, windowTitle: () => 'ChatGPT',
  };
  const read = () => rows;
  const probe = {
    header: async (h, preview, { allowPanel } = {}) =>
      state.minimized.has(h) || (state.panels.has(h) && !allowPanel && !preview) ? '' : titleHash(windows.get(h)),
    minimized: async (h) => {
      state.minimizedReads.push(h);
      return state.minimized.has(h) ? titleHash(windows.get(h)) : '';
    },
    close() {},
  };
  const commands = new Map(), call = (name, ...args) => commands.get('rc:' + name)({}, ...args);
  const deps = {
    './sessions/codex-titles': { createWindowTitles: (opts) => createWindowTitles({ ...opts, read, probe }) },
    './sessions/codex-windows': { createWindowSessions: (opts) => createWindowSessions({
      ...opts, probe, wait: async () => {}, invoke: async (hwnd) => { state.creates++; return state.popout?.(hwnd) ?? false; },
    }) },
  };
  const api = source.runInNewContext({
    native, cfg: { codexDesktop: true }, trayState: { online: true }, lock: { lockedNow: () => state.locked },
    require: (name) => deps[name] || require('../' + name.slice(2)),
    platform: { name: 'win32', orderedMonitors: () => [] },
    ipcMain: { handle: (name, fn) => commands.set(name, fn) },
    createCodex: (opts) => createCodex({ ...opts, read,
      openUrl: async (url) => { state.links++; state.link?.(url); }, wait: async () => {} }),
    codexOpened: () => {}, codexTitle: windowTitle, isCodexId, sortByPosition,
    quietTiler() {}, composerFocus: { cancel() {} }, unlockForOpen: async () => true,
    sessions: { list: () => ({ groups: [] }) }, isOwnSender: () => true,
    sourceIdOf: String, allowedWindow: native.isCodexWindow, isClosable: () => false,
    captureThumbs: async () => new Map([[11, 'thumb']]),
  });
  api.codexTiling.start();
  t.after(() => { api.codexTiling.stop(); api.resetCodexWindowList(); api.codexWindows.forget(); });
  return { state, call, id, api, windows, rows };
}

test('右侧工作区遮住页头时能识别、复用和单独关闭，不能凭面板给聊天输入授权', async (t) => {
  const { call, api, state, windows, rows, id } = fixture(t);
  windows.delete(12);
  windows.delete(13);
  state.panels.add(11);
  const item = (await call('list')).find((w) => w.hwnd === 11);
  assert.equal(item.title, 'Codex · 聊天甲');
  assert.equal(item.closable, true);
  assert.equal((await call('open-session', id)).hwnd, 11);
  assert.equal(state.creates + state.links, 0);
  assert.equal(await api.codex.verify(11, { id, pid: 42 }), false);
  assert.equal(await api.codex.verify(11, { id, pid: 42 }, true, true), true);
  windows.set(11, rows[1]);
  assert.equal((await call('close-window', 11, item.title)).code, 'changed');
  assert.deepEqual(state.closed, []);
  windows.set(11, rows[0]);
  assert.equal((await call('close-window', 11, item.title)).ok, true);
  assert.deepEqual(state.closed, [11]);
  assert.ok(windows.has(10));
});

test('最近激活的是文档子窗时，手机打开另一会话只在主窗导航，来回切换保留两扇独立窗口', async (t) => {
  const { call, state, windows, rows, id } = fixture(t);
  windows.delete(12);
  windows.delete(13);
  state.fg = 11;
  state.panels.add(11);
  const next = { id: '01234567-1234-1234-1234-000000000002', title: '聊天丙' };
  rows.push(next);
  const sid = 'codex:' + next.id;
  const targets = [];
  state.link = (url) => {
    targets.push([state.fg, url]);
    // 模拟 Codex 把所有深链都交给最近激活的一扇窗口。
    windows.set(state.fg, next);
  };
  state.popout = (hwnd) => {
    windows.set(14, windows.get(hwnd));
    windows.set(hwnd, rows[1]);
    state.fg = 14;
    state.panels.add(14);
    return true;
  };
  assert.equal((await call('open-session', sid)).hwnd, 14);
  for (const [target, hwnd] of [[id, 11], [sid, 14], [id, 11]]) {
    assert.equal((await call('open-session', target)).hwnd, hwnd);
    const list = (await call('list')).filter((w) => w.codex);
    assert.deepEqual(Array.from(list, (w) => [w.hwnd, w.title, w.closable]), [
      [10, 'Codex · 聊天乙', false], [11, 'Codex · 聊天甲', true], [14, 'Codex · 聊天丙', true],
    ]);
  }
  assert.deepEqual(targets, [[10, 'codex://threads/' + next.id]]);
  assert.equal(state.creates, 1);
  assert.equal(state.links, 1);
});

test('手机新建聊天时从最近激活的子窗切回主窗再打开草稿，保留既有的每个子窗', async (t) => {
  const { call, state, windows, rows } = fixture(t);
  state.fg = 11;
  state.panels.add(11);
  const targets = [];
  state.link = (url) => {
    targets.push([state.fg, url]);
    windows.set(state.fg, { title: '' });
  };
  const draft = await call('new-session', 'codex:new');
  assert.equal(draft.hwnd, 10);
  assert.deepEqual(targets, [[10, 'codex://threads/new']]);
  for (const h of [11, 12, 13]) assert.equal(windows.get(h), rows[0]);
});

test('主窗已关闭时仍可选原子窗，打开另一会话或新建都不能覆盖剩余聊天', async (t) => {
  const { call, state, windows, rows, id } = fixture(t);
  windows.delete(10);
  state.fg = 11;
  assert.equal((await call('open-session', id)).hwnd, 11);
  assert.equal((await call('open-session', 'codex:' + rows[1].id)).code, 'codex-changed');
  assert.equal((await call('new-session', 'codex:new')).code, 'codex-changed');
  assert.equal(state.links + state.creates, 0);
});

test('主窗仍停在刚弹出的聊天，两次列表均只显示子窗，重开复用，关闭后原窗可用', async (t) => {
  const { call, id, state, windows, rows } = fixture(t);
  windows.delete(12);
  windows.delete(13);
  windows.set(10, rows[0]);
  const sent = [];
  await reply({ from: 'phone', thumbs: 'later' }, (opts) => call('list', opts), (m) => sent.push(m));
  assert.deepEqual(sent.map((m) => m.thumbs), ['pending', 'done']);
  for (const { list, thumbs } of sent) {
    assert.deepEqual(Array.from(list, (w) => w.hwnd), [5, 11]);
    assert.equal(list[1].title, 'Codex · 聊天甲');
    assert.equal(list[1].closable, true);
    assert.equal(list[1].thumb, thumbs === 'pending' ? null : 'thumb');
  }
  assert.equal((await call('open-session', id)).hwnd, 11);
  assert.equal(state.links + state.creates, 0);
  const title = sent[1].list[1].title;
  assert.equal((await call('close-window', 10, title)).code, 'not-closable');
  assert.equal((await call('close-window', 11, title)).ok, true);
  assert.deepEqual(state.closed, [11]);
  const remaining = (await call('list')).filter((w) => w.codex);
  assert.deepEqual(Array.from(remaining, (w) => [w.hwnd, w.closable]), [[10, false]]);
  assert.equal(remaining[0].title, 'Codex · 主窗口');
  assert.equal((await call('prepare', 10)).title, title);
  assert.equal((await call('sessions')).groups.flatMap((g) => g.sessions).find((s) => s.id === id).open, false);
  assert.equal((await call('list', { thumbs: false })).find((w) => w.codex).title, 'Codex · 主窗口');
  windows.set(10, rows[1]);
  assert.equal((await call('list')).find((w) => w.codex).title, 'Codex · 聊天乙');
  // 关窗后从「全部会话」重新打开。主窗接收深链，弹出新窗后仍停在这条聊天。
  state.fg = 10;
  state.link = () => windows.set(state.fg, rows[0]);
  state.popout = (hwnd) => {
    windows.set(14, windows.get(hwnd));
    state.fg = 14;
    return true;
  };
  assert.equal((await call('open-session', id)).hwnd, 14);
  assert.deepEqual([state.links, state.creates], [1, 1]);
  for (const thumbs of [false, true]) {
    const reopened = (await call('list', { thumbs })).filter((w) => w.codex);
    assert.deepEqual(Array.from(reopened, (w) => [w.hwnd, w.title, w.closable]), [[14, title, true]]);
  }
});

test('主窗换聊天时只隐藏与它重复的一行，独立副本沿用可见顺序编号并逐个关窗', async (t) => {
  const { call, state, windows, rows } = fixture(t);
  windows.set(13, rows[1]);
  const list = async () => Array.from((await call('list')).filter((w) => w.codex), (w) => [w.hwnd, w.title, w.closable]);
  const children = [
    [11, 'Codex · 聊天甲（窗口 1）', true], [12, 'Codex · 聊天甲（窗口 2）', true], [13, 'Codex · 聊天乙', true],
  ];
  assert.deepEqual(await list(), children);
  windows.set(10, rows[0]);
  assert.deepEqual(await list(), children);
  assert.equal((await call('close-window', 12, children[1][1])).ok, true);
  assert.deepEqual(await list(), [[11, 'Codex · 聊天甲', true], [13, 'Codex · 聊天乙', true]]);
  windows.set(10, { title: '' });
  assert.deepEqual((await list()).map(([h]) => h), [10, 11, 13]);
  assert.deepEqual(state.closed, [12]);
  assert.equal(state.clicks + state.links + state.creates, 0);
});

test('手机分两次收到窗口列表，按位置区分同一聊天的三扇子窗，主窗显示自己的标题', async (t) => {
  const { call, id } = fixture(t);
  const sent = [];
  await reply({ from: 'phone', thumbs: 'later' }, (opts) => call('list', opts), (m) => sent.push(m));
  assert.deepEqual(sent.map((m) => m.thumbs), ['pending', 'done']);
  const list = sent[1].list;
  assert.equal(list[0].title, 'Claude 会话');
  assert.equal(list[1].title, 'Codex · 聊天乙');
  assert.equal(list[1].closable, false);
  assert.deepEqual(Array.from(sent[0].list, (w) => [w.hwnd, w.title, w.closable]),
    Array.from(list, (w) => [w.hwnd, w.title, w.closable]));
  assert.ok(sent[0].list.every((w) => w.thumb === null));
  assert.deepEqual(Array.from(list, (w) => w.hwnd), [5, 10, 11, 12, 13]);
  assert.equal(new Set(list.map((w) => w.title)).size, 5);
  assert.equal(list[2].thumb, 'thumb');
  for (const w of list.slice(2)) {
    assert.match(w.title, /^Codex · 聊天甲/);
    assert.equal(w.closable, true);
    for (const key of ['pid', 'id', 'hash', 'codexSession']) assert.ok(!(key in w));
  }
  const text = await call('list', { thumbs: false });
  assert.deepEqual(Array.from(text, (w) => w.title), Array.from(list, (w) => w.title));
  assert.deepEqual(Array.from(text, (w) => w.closable), [false, false, true, true, true]);
  const group = (await call('sessions')).groups.flatMap((g) => g.sessions);
  assert.deepEqual(Array.from(group.filter((w) => w.open), (w) => w.id), [id]);
  const selected = await call('prepare', 11);
  assert.equal(selected.title, 'Codex · 聊天甲');
  assert.equal(selected.codexSession, undefined);
});

test('Host 重启后冷开全部会话，连点三次复用同一子窗，仅选窗不授权关闭，换页拒绝重连旧会话', async (t) => {
  const { call, id, api, state, windows, rows } = fixture(t);
  for (let i = 0; i < 3; i++) {
    const target = await call('open-session', id);
    assert.equal(target.hwnd, 13);
    assert.equal(target.created, false);
    assert.equal(target.codexSession, id);
    assert.equal((await call('prepare', target.hwnd, id)).title, 'Codex · 聊天甲');
    assert.equal((await api.codex.closeWindow(target.hwnd, target.title)).code, 'not-closable');
  }
  assert.equal(state.links, 0);
  assert.equal(state.creates, 0);
  assert.equal(state.clicks, 1);
  windows.set(13, rows[1]);
  assert.equal((await call('prepare', 13, id)).error, 'codex-changed');
  assert.equal((await call('prepare', 13)).title, 'Codex · 聊天乙');
  assert.equal((await call('open-session', id)).hwnd, 11);
  assert.equal(state.links, 0);
});

test('重启后给已核验的子窗恢复关闭按钮，三个副本按原始标题和句柄只关闭点中的那扇', async (t) => {
  const { call, state, windows, id } = fixture(t);
  const list = await call('list');
  const [main, other, target] = list.filter((w) => w.codex);
  assert.equal(target.hwnd, 12);
  assert.match(target.title, /（窗口 3）$/);
  assert.equal((await call('close-window', main.hwnd, main.title)).code, 'not-closable');
  assert.equal((await call('close-window', target.hwnd, other.title)).code, 'changed');
  assert.equal((await call('close-window', target.hwnd, 'Codex · 聊天甲')).code, 'changed');
  assert.deepEqual(state.closed, []);
  assert.equal((await call('close-window', target.hwnd, target.title)).ok, true);
  assert.deepEqual(state.closed, [12]);
  assert.deepEqual([...windows.keys()], [10, 13, 11]);
  assert.equal(state.clicks, 0);
  const refreshed = await call('list');
  assert.deepEqual(Array.from(refreshed.filter((w) => w.closable), (w) => w.hwnd), [11, 13]);
  assert.equal((await call('open-session', id)).created, false);
});

test('自动短标题落库后旧列表不可关，刷新后按新标题关闭，历史聊天仍可列出', async (t) => {
  const { call, api, state, rows, windows, id } = fixture(t);
  windows.delete(12);
  windows.delete(13);
  // 手机弹出登记仍指向首条消息，桌面端随后把同一聊天改为短标题。
  const binding = { hwnd: 11, pid: 42, source: 10, title: 'Codex · 聊天甲', id, hash: titleHash(rows[0]) };
  api.codexWindows.forWindow = (h) => h === 11 && windows.has(h) ? binding : undefined;
  const previous = (await call('list')).find((w) => w.hwnd === 11);
  assert.equal(previous.closable, true);
  rows[0].title = 'Codex 多窗口管理优化';
  assert.equal((await call('close-window', 11, previous.title)).ok, false);
  const current = (await call('list')).find((w) => w.hwnd === 11);
  assert.equal(current.title, 'Codex · Codex 多窗口管理优化');
  assert.equal(current.closable, true);
  assert.equal((await call('close-window', 11, previous.title)).code, 'changed');
  assert.deepEqual(state.closed, []);
  assert.equal((await call('close-window', 11, current.title)).ok, true);
  assert.deepEqual(state.closed, [11]);
  const catalog = (await call('sessions')).groups.flatMap((g) => g.sessions);
  assert.equal(catalog.find((s) => s.id === id).open, false);
});

test('断线、窗口销毁后先前的关闭请求失效，重新拉取列表才能关窗', async (t) => {
  const { call, api, state } = fixture(t);
  const target = (await call('list')).find((w) => w.hwnd === 11);
  api.resetCodexWindowList();
  assert.equal((await call('close-window', 11, target.title)).ok, false);
  await call('list');
  api.codexTiling.hooks.onCodexDestroyed(11);
  assert.equal((await call('close-window', 11, target.title)).ok, false);
  assert.deepEqual(state.closed, []);
});

test('只剩已最小化的独立窗口，列表和关窗分别核对，关闭时不还原、不抢焦点', async (t) => {
  const { call, state, windows, rows } = fixture(t);
  for (const hwnd of [10, 12, 13]) windows.delete(hwnd);
  state.minimized.add(11);
  const item = (await call('list')).find((w) => w.hwnd === 11);
  assert.equal(item.minimized, true);
  assert.equal(item.closable, true);
  assert.deepEqual(state.minimizedReads, [11]);
  windows.set(11, rows[1]);
  assert.equal((await call('close-window', 11, item.title)).code, 'changed');
  assert.deepEqual(state.closed, []);
  const updated = (await call('list')).find((w) => w.hwnd === 11);
  assert.equal((await call('close-window', 11, updated.title)).ok, true);
  assert.deepEqual(state.minimizedReads, [11, 11, 11, 11]);
  assert.deepEqual(state.closed, [11]);
  assert.deepEqual(state.restores, []);
  assert.equal(state.clicks, 0);
});
