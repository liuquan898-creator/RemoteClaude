'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { readThreads, buildGroups, createCodex, localFolder } = require('../sessions/codex');

const id = '01999888-8888-7777-8888-111111111111';
const second = '01999888-8888-7777-8888-222222222222';
const cwd = path.resolve('目录 & #1');
const row = { id, title: '项目', cwd, at: 1000 };

test('Codex 索引：只取桌面用户会话，优先使用重命名的标题，按数值找最新版库', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-codex-db-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(readThreads(home), []);
  fs.writeFileSync(path.join(home, 'state_9.sqlite'), 'old');
  const db = new DatabaseSync(path.join(home, 'state_10.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, originator TEXT, thread_source TEXT, archived INTEGER, cwd TEXT, name TEXT, title TEXT, updated_at INTEGER)');
  const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run(id, 'Codex Desktop', 'user', 0, cwd, '项目', '旧标题', 1);
  insert.run(second, 'Codex Desktop', 'user', 0, cwd, null, '聊天', 2);
  insert.run('old', 'Codex Desktop', 'user', 1, cwd, '归档', '', 3);
  insert.run('sub', 'Codex Desktop', 'subagent', 0, cwd, '子代理', '', 3);
  insert.run('cli', 'codex_exec', 'user', 0, cwd, '脚本', '', 3);
  db.close();
  assert.deepEqual(readThreads(home).map((r) => ({ ...r })), [{ ...row, id: second, title: '聊天', at: 2000 }, row]);
  assert.deepEqual(readThreads(home, { verifyId: id }).map((r) => ({ ...r })), [{ id, title: '项目' }]);
  assert.deepEqual(readThreads(home, { verifyId: 'new' }), []);
  const update = new DatabaseSync(path.join(home, 'state_10.sqlite'));
  update.exec("UPDATE threads SET name='项目', updated_at=0 WHERE id='cli'");
  update.close();
  assert.equal(readThreads(home, { verifyId: id }).length, 2, '列表外的重名也应该拒绝');
});

test('Codex 分组：规范化 Windows 目录，不允许从手机指定协议、UNC 或设备路径', () => {
  const groups = buildGroups([{ ...row, cwd: '\\\\?\\C:\\Demo' }, { ...row, id: second, cwd: 'c:/demo' },
    { ...row, id: 'new?prompt=bad' }], 'win32');
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, 'Codex · Demo');
  assert.equal(groups[0].folder, 'C:\\Demo');
  assert.equal(groups[0].sessions.length, 2);
  assert.match(groups[0].env, /^codex:project:[0-9a-f]{32}$/);
  assert.equal(groups[1].env, 'codex:new');
  for (const p of ['foo', 'c:demo', '\\\\server\\share', '\\\\.\\c:\\x', '\\\\?\\UNC\\server\\share', 'http://localhost', 'C:\\x\0y']) {
    assert.equal(localFolder(p, 'win32'), '');
  }
  assert.equal(localFolder('/Users/u', 'darwin'), '/Users/u');
});

function fixture(options = {}) {
  const urls = [];
  const native = {
    enumCodexWindows: () => [{ hwnd: 12, title: '其他' }, { hwnd: 13, title: 'ChatGPT' }],
    isCodexWindow: (h) => h === 13,
    foreground: () => 13,
  };
  const api = createCodex({ enabled: () => true, openUrl: (u) => urls.push(u), read: () => [row],
    isDir: () => true, log: () => {}, wait: async () => {}, native, ...options });
  return { api, urls, native };
}

test('关着时不读索引、不列窗口、不接受旧句柄或旧会话，也不改变 Claude 的返回', async () => {
  const { api, urls } = fixture({ enabled: () => false, read: () => assert.fail() });
  const claude = { available: false, reason: 'no-claude', groups: [] };
  assert.equal(api.list(claude), claude);
  assert.deepEqual(api.windows(), []);
  assert.equal(api.accepts(13), false);
  assert.equal(api.titleFor(id), '');
  assert.equal((await api.navigate('codex:' + id, false)).ok, false);
  assert.equal((await api.navigate('codex:new', true)).ok, false);
  assert.deepEqual(urls, []);
});

test('复用最前面的 Codex 窗口，标签和受控路径与已有协议兼容', async () => {
  const { api, urls } = fixture();
  const claude = { key: 'env:local', sessions: [{ at: 200 }] };
  const r = api.list({ available: true, groups: [claude] });
  assert.equal(r.groups[1], claude);
  assert.equal(r.groups[0].sessions[0].id, 'codex:' + id);
  assert.equal(api.windows()[1].title, 'Codex');
  assert.equal(api.accepts(13), true);
  assert.equal(api.titleFor(id), 'Codex · 项目');
  assert.equal(api.titleFor(second), '');
  assert.equal(api.accepts(0), false);
  const opened = await api.navigate('codex:' + id, false);
  assert.equal(opened.hwnd, 13);
  assert.equal(opened.title, 'Codex');
  assert.equal((await api.navigate(r.groups[0].env, true)).envOk, true);
  await api.navigate('codex:new', true);
  assert.deepEqual(urls, ['codex://threads/' + id, 'codex://threads/new?path=' + encodeURIComponent(cwd), 'codex://threads/new']);
});

test('系统处理链接后未激活窗口：只激活唯一核验的窗口一次，并核实切换结果', async () => {
  const { api, native } = fixture();
  let active = 100;
  const calls = [];
  native.foreground = () => active;
  native.bringToFront = (hwnd) => { calls.push(hwnd); active = hwnd; };
  assert.equal((await api.navigate('codex:new', true)).code, 'no-codex');
  assert.deepEqual(calls, []);
  native.enumCodexWindows = () => [{ hwnd: 13, title: 'ChatGPT' }];
  assert.equal((await api.navigate('codex:new', true)).hwnd, 13);
  assert.deepEqual(calls, [13]);
  active = 100;
  native.bringToFront = (hwnd) => calls.push(hwnd);
  assert.equal((await api.navigate('codex:new', true)).code, 'no-codex');
  assert.deepEqual(calls, [13, 13]);
});

test('失效项目、伪造 ID 和混用新建/打开都不调用系统链接；并发和没等到窗口都有回执', async () => {
  const { api, urls, native } = fixture({ isDir: () => false });
  const env = api.list({ groups: [] }).groups[0].env;
  for (const [s, create] of [[env, true], ['codex:' + second, false], ['codex:new', false],
    ['codex:' + id, true], ['codex:new?path=file', true], ['codex:' + id + '/..', false]]) {
    assert.equal((await api.navigate(s, create)).code, 'not-found');
  }
  assert.deepEqual(urls, []);
  native.foreground = () => 400;
  const first = api.navigate('codex:new', true);
  assert.equal((await api.navigate('codex:new', true)).code, 'busy');
  assert.equal((await first).code, 'no-codex');
});
