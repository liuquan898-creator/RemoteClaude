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

// 执行主进程给手机提供的实际列表、选窗和打开入口。只替换系统、索引和桌面探针。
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
  section("ipcMain.handle('rc:open-session',", "ipcMain.handle('rc:new-session',"),
  '({ codex, codexTiling, codexTitles, codexWindows })',
].join('\n'));

function fixture(t) {
  const rows = ['聊天甲', '聊天乙'].map((title, i) => ({ id: '01234567-1234-1234-1234-00000000000' + i, title }));
  const id = 'codex:' + rows[0].id;
  const state = { fg: 10, clicks: 0, links: 0, creates: 0, locked: false };
  const windows = new Map([[10, rows[1]], [13, rows[0]], [11, rows[0]], [12, rows[0]]]);
  const native = {
    enumCodexWindows: () => [...windows.keys()].map((hwnd) => ({
      hwnd, pid: 42, title: 'ChatGPT', minimized: false, rect: [hwnd, 0, hwnd + 1, 1],
    })),
    enumTargetWindows: () => [{ hwnd: 5, title: 'Claude 会话', rect: [5, 0, 6, 1] }],
    isCodexWindow: (h) => windows.has(h), isCodexTiled: (h) => h > 10 && windows.has(h),
    foreground: () => state.fg, isIconic: () => false, windowPid: (h) => windows.has(h) ? 42 : 0,
    bringToFront(h) { state.fg = h; state.clicks++; },
    restoreIfMinimized: () => false, frameBounds: () => null, windowTitle: () => 'ChatGPT',
  };
  const read = () => rows;
  const probe = { header: async (h) => titleHash(windows.get(h)), close() {} };
  const commands = new Map(), call = (name, ...args) => commands.get('rc:' + name)({}, ...args);
  const deps = {
    './sessions/codex-titles': { createWindowTitles: (opts) => createWindowTitles({ ...opts, read, probe }) },
    './sessions/codex-windows': { createWindowSessions: (opts) => createWindowSessions({
      ...opts, probe, wait: async () => {}, invoke: async () => { state.creates++; return false; },
    }) },
  };
  const api = source.runInNewContext({
    native, cfg: { codexDesktop: true }, trayState: { online: true }, lock: { lockedNow: () => state.locked },
    require: (name) => deps[name] || require('../' + name.slice(2)),
    platform: { name: 'win32', orderedMonitors: () => [] },
    ipcMain: { handle: (name, fn) => commands.set(name, fn) },
    createCodex: (opts) => createCodex({ ...opts, read, openUrl: async () => { state.links++; }, wait: async () => {} }),
    codexOpened: () => {}, codexTitle: windowTitle, isCodexId, sortByPosition,
    quietTiler() {}, composerFocus: { cancel() {} }, unlockForOpen: async () => true,
    sessions: { list: () => ({ groups: [] }) }, isOwnSender: () => true,
    sourceIdOf: String, allowedWindow: native.isCodexWindow, isClosable: () => false,
    captureThumbs: async () => new Map([[11, 'thumb']]),
  });
  api.codexTiling.start();
  t.after(() => { api.codexTiling.stop(); api.codexTitles.reset(); api.codexWindows.forget(); });
  return { state, call, id, api, windows, rows };
}

test('手机分两次收到窗口列表，按位置区分同一聊天的三扇子窗，主窗显示自己的标题', async (t) => {
  const { call, id } = fixture(t);
  const sent = [];
  await reply({ from: 'phone', thumbs: 'later' }, (opts) => call('list', opts), (m) => sent.push(m));
  assert.deepEqual(sent.map((m) => m.thumbs), ['pending', 'done']);
  const list = sent[1].list;
  assert.equal(list[0].title, 'Claude 会话');
  assert.equal(list[1].title, 'Codex · 聊天乙');
  assert.deepEqual(Array.from(list, (w) => w.hwnd), [5, 10, 11, 12, 13]);
  assert.equal(new Set(list.map((w) => w.title)).size, 5);
  assert.equal(list[2].thumb, 'thumb');
  for (const w of list.slice(2)) {
    assert.match(w.title, /^Codex · 聊天甲/);
    assert.equal(w.closable, false);
    for (const key of ['pid', 'id', 'hash', 'codexSession']) assert.ok(!(key in w));
  }
  const text = await call('list', { thumbs: false });
  assert.deepEqual(Array.from(text, (w) => w.title), Array.from(list, (w) => w.title));
  const group = (await call('sessions')).groups.flatMap((g) => g.sessions);
  assert.deepEqual(Array.from(group.filter((w) => w.open), (w) => w.id), [id]);
  const selected = await call('prepare', 11);
  assert.equal(selected.title, 'Codex · 聊天甲');
  assert.equal(selected.codexSession, undefined);
});

test('Host 重启后冷开全部会话，连点三次复用同一子窗，不授权关窗，换页拒绝重连旧会话', async (t) => {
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
