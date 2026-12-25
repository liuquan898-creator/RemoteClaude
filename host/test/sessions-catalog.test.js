'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildGroups, loadRecords, readProposal, findDataDir, folderKey, lineageOf } = require('../sessions/catalog');

const env = (id, name, folder, lastUsedAt = 0) => ({ id, name, folder, kind: 'local', lastUsedAt });
const sess = (id, title, folder, at, extra = {}) => ({ id, title, folder, env: '', archived: false, at, ...extra });

test('会话按所属环境分组，没记环境的按目录归到同目录的环境', () => {
  const groups = buildGroups({
    presets: [env('e1', 'RemoteClaude', 'F:\\SVNProjects\\RemoteClaude'), env('e2', 'G3', 'F:\\SVNProjects\\G3')],
    sessions: [
      sess('local_a', '远程控制', 'F:\\SVNProjects\\RemoteClaude', 300, { env: 'e1' }),
      sess('local_b', '推杆', 'f:\\svnprojects\\g3\\', 200), // 没记环境，目录大小写和结尾斜杠不同
      sess('local_c', '后端', 'E:\\SVNProjects\\GitProjects', 100),
    ],
    popouts: [{ sessionId: 'local_a', title: '远程控制' }],
  });
  assert.deepEqual(
    groups.map((g) => [g.key, g.name, g.env, g.sessions.map((s) => s.id)]),
    [
      ['env:e1', 'RemoteClaude', 'e1', ['local_a']],
      ['env:e2', 'G3', 'e2', ['local_b']],
      ['dir:e:\\svnprojects\\gitprojects', 'GitProjects', null, ['local_c']],
    ]
  );
  assert.equal(groups[0].sessions[0].open, true, '开成单独窗口的会话标出来');
  assert.equal(groups[1].sessions[0].open, false);
});

test('归档的不列；临时目录归到无文件夹；没有会话的环境排在最后', () => {
  const groups = buildGroups({
    presets: [env('e1', '空环境A', 'C:\\a', 5), env('e2', '空环境B', 'C:\\b', 9), env('e3', '有会话', 'C:\\c', 1)],
    sessions: [
      sess('local_x', '旧的', 'C:\\c', 50, { env: 'e3' }),
      sess('local_y', '归档了', 'C:\\c', 999, { env: 'e3', archived: true }),
      sess('local_z', '随便问问', 'C:\\Users\\u\\AppData\\Local\\Claude-Data\\x\\scratch-workspaces\\a\\b\\scratch-1', 80),
      sess('local_w', '没有目录', '', 10),
    ],
  });
  assert.deepEqual(
    groups.map((g) => [g.name, g.sessions.map((s) => s.id)]),
    [
      ['无文件夹', ['local_z', 'local_w']],
      ['有会话', ['local_x']],
      ['空环境B', []],
      ['空环境A', []],
    ]
  );
  assert.equal(groups[0].env, null, '无文件夹组不能新建');
});

test('记着的环境已删除时，按目录找；同一目录几个环境时归到最近用过的', () => {
  const groups = buildGroups({
    presets: [env('old', '旧名字', 'E:\\Golf', 1), env('new', '新名字', 'E:\\Golf', 2)],
    sessions: [sess('local_a', 't', 'E:\\Golf', 1, { env: 'deleted-env' })],
  });
  assert.equal(groups.find((g) => g.sessions.length).env, 'new');
});

test('folderKey 统一斜杠、大小写和结尾分隔符', () => {
  assert.equal(folderKey('E:/SVNProjects/Golf/'), 'e:\\svnprojects\\golf');
  assert.equal(folderKey('E:\\SVNProjects\\Golf'), 'e:\\svnprojects\\golf');
});

test('从数据目录读出环境、会话和已开的窗口；坏文件跳过', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-cat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'Claude-Data', 'claude_test');
  const acct = 'acct-1';
  const org = path.join(data, 'claude-code-sessions', acct, 'org-1');
  fs.mkdirSync(org, { recursive: true });
  fs.writeFileSync(
    path.join(data, 'ccd-session-presets.json'),
    JSON.stringify({ byAccount: { [acct]: { presets: [{ id: 'e1', name: 'Env', target: { kind: 'local', cwd: 'C:\\p' }, lastUsedAt: 3 }] } } })
  );
  fs.writeFileSync(path.join(data, 'session-popouts.json'), JSON.stringify({ version: 1, accountUuid: acct, popouts: [{ sessionId: 'local_1', title: 'One' }] }));
  fs.writeFileSync(
    path.join(org, 'local_1.json'),
    JSON.stringify({ sessionId: 'local_1', title: 'One', cwd: 'C:\\p\\wt', originCwd: 'C:\\p', startedFromEnvironmentId: 'e1', lastActivityAt: 10, isArchived: false })
  );
  fs.writeFileSync(path.join(org, 'local_2.json'), '{ 坏文件');
  fs.writeFileSync(path.join(org, 'local_3.json'), JSON.stringify({ sessionId: 'local_other', title: '文件名和内容对不上' }));
  fs.writeFileSync(path.join(org, 'deleted_x'), 'x');

  assert.equal(findDataDir({ LOCALAPPDATA: root }, 'win32'), data);
  assert.equal(findDataDir({ LOCALAPPDATA: path.join(root, 'nope') }, 'win32'), null);
  const r = loadRecords(data);
  assert.equal(r.account, acct);
  assert.deepEqual(r.presets, [{ id: 'e1', name: 'Env', folder: 'C:\\p', kind: 'local', lastUsedAt: 3 }]);
  assert.deepEqual(r.sessions, [{ id: 'local_1', cli: '', title: 'One', folder: 'C:\\p', env: 'e1', archived: false, parent: '', at: 10 }]);
  assert.deepEqual(r.popouts, [{ sessionId: 'local_1', title: 'One' }]);
  assert.deepEqual(loadRecords(null).sessions, []);
});

test('数据目录：正在运行的 Claude 用着别处的（多账号启动器）就用那个，哪怕平常位置的更新；都在平常位置时照旧取最近用过的', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-cat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: path.join(root, 'local'), APPDATA: path.join(root, 'roaming') };
  const make = (dir, at) => {
    const s = path.join(dir, 'claude-code-sessions');
    fs.mkdirSync(s, { recursive: true });
    fs.utimesSync(s, at, at);
    return dir;
  };
  const store = make(path.join(env.LOCALAPPDATA, 'Claude-Data', 'claude_x'), 2000);
  const usual = make(path.join(env.APPDATA, 'Claude'), 3000);
  const moved = make(path.join(root, 'acct', 'app'), 1000);
  assert.equal(findDataDir(env, 'win32'), usual);
  assert.equal(findDataDir(env, 'win32', [store]), usual, '标准安装不变');
  assert.equal(findDataDir(env, 'win32', [moved]), moved);
  assert.equal(findDataDir(env, 'win32', [path.join(root, 'empty')]), usual, '里面没有会话记录的不算');
});

test('Claude 18.x 的第 2 版窗口记录：只要会话窗口，标题从 view 里读；分栏、项目窗口和坏的项跳过', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-cat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const acct = 'acct-1';
  fs.mkdirSync(path.join(root, 'claude-code-sessions', acct, 'org-1'), { recursive: true });
  const file = path.join(root, 'session-popouts.json');
  const write = (j) => fs.writeFileSync(file, JSON.stringify(j));
  // 2026-12-04 用户电脑上 Claude 18.35363 写的样子（标题换了）
  write({
    version: 2,
    accountUuid: acct,
    windows: [
      { kind: 'session', key: 'local_e3d1', view: JSON.stringify({ sessionType: 'local', title: '项目本地拉取' }), frame: { bounds: { x: 641, y: 0, width: 638, height: 1031 } } },
      { kind: 'session', key: 'local_f0d8', view: JSON.stringify({ sessionType: 'local', isSsh: false, title: '任务管理器开着时电脑桌面点不了' }) },
      { kind: 'pane', key: JSON.stringify(['local_e3d1', 'terminal']), view: JSON.stringify({ sessionType: 'local', title: '终端' }) },
      { kind: 'project', key: 'proj-1', view: JSON.stringify({ title: '项目' }) },
      { kind: 'session', key: 'local_noview' },
      { kind: 'session', key: 'local_badview', view: '{ 坏的' },
      { kind: 'session', view: JSON.stringify({ title: '没有编号' }) },
      null,
    ],
  });
  assert.deepEqual(loadRecords(root).popouts, [
    { sessionId: 'local_e3d1', title: '项目本地拉取' },
    { sessionId: 'local_f0d8', title: '任务管理器开着时电脑桌面点不了' },
    { sessionId: 'local_noview', title: '' },
    { sessionId: 'local_badview', title: '' },
  ]);
  // 账号是可选的；写的是别的账号就不算
  write({ version: 2, windows: [{ kind: 'session', key: 'local_1', view: JSON.stringify({ title: 'One' }) }] });
  assert.deepEqual(loadRecords(root).popouts, [{ sessionId: 'local_1', title: 'One' }]);
  write({ version: 2, accountUuid: 'someone-else', windows: [{ kind: 'session', key: 'local_1', view: JSON.stringify({ title: 'One' }) }] });
  assert.deepEqual(loadRecords(root).popouts, []);
  // 没有窗口时 Claude 删掉这个文件
  fs.rmSync(file);
  assert.deepEqual(loadRecords(root).popouts, []);
});

test('会话记录里的"建议的任务"卡片：还挂着的带标题说明，了结的分启动、忽略、过期；会话归档了、记录没了', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-cat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const org = path.join(root, 'claude-code-sessions', 'acct-1', 'org-1');
  fs.mkdirSync(org, { recursive: true });
  const write = (id, over) => fs.writeFileSync(path.join(org, id + '.json'), JSON.stringify({ sessionId: id, title: 'AI 游戏', cliSessionId: 'cli-1', ...over }));
  write('local_1', {
    backgroundTaskSuggestions: [{ id: 'task_a', title: '修登录超时', tldr: '说明', prompt: '很长的内容' }],
    resolvedBackgroundTaskSuggestions: { task_b: 'started_notified', task_c: 'dismissed', task_d: 'expired', task_e: 'started' },
  });
  write('local_2', { isArchived: true, backgroundTaskSuggestions: [{ id: 'task_a', title: 'x' }] });
  write('local_4', { backgroundTaskSuggestions: [{ id: 'task_a', title: '修登录超时' }, { id: 'task_b', title: '修登录超时 ' }, { id: 'task_c', title: '别的' }] });
  const state = (s, id) => readProposal(root, s, id)?.state;
  assert.deepEqual(readProposal(root, 'local_1', 'task_a'), { state: 'open', title: '修登录超时', tldr: '说明', cli: 'cli-1', sessionTitle: 'AI 游戏', same: 1 });
  assert.equal(state('local_1', 'task_b'), 'started');
  assert.equal(state('local_1', 'task_e'), 'started');
  assert.equal(state('local_1', 'task_c'), 'dismissed');
  assert.equal(state('local_1', 'task_d'), 'expired');
  assert.equal(state('local_1', 'task_x'), 'missing');
  assert.equal(state('local_2', 'task_a'), 'archived');
  assert.deepEqual(['task_a', 'task_c'].map((id) => readProposal(root, 'local_4', id).same), [2, 1], '同名的还挂着几张');
  assert.equal(readProposal(root, 'local_3', 'task_a'), null);
  assert.equal(readProposal(null, 'local_1', 'task_a'), null);
});

test('父子会话：从会话记录的 spawnedFrom 认，用户自己分叉的不算；隔几级也找得到，互相指着的不死循环', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-lineage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const org = path.join(dir, 'claude-code-sessions', 'acct', 'org');
  fs.mkdirSync(org, { recursive: true });
  const write = (id, more = {}) => fs.writeFileSync(path.join(org, id + '.json'), JSON.stringify({ sessionId: id, title: id, cwd: 'C:\\p', lastActivityAt: 1, ...more }));
  write('local_a', { isArchived: true });
  write('local_b', { spawnedFrom: { sessionId: 'local_a', sideSession: true } });
  write('local_c', { spawnedFrom: { sessionId: 'local_b', btw: true } });
  write('local_fork', { spawnedFrom: { sessionId: 'local_a', userFork: true } });
  write('local_x', { spawnedFrom: { sessionId: 'local_y' } });
  write('local_y', { spawnedFrom: { sessionId: 'local_x' } });
  write('local_orphan', { spawnedFrom: { sessionId: 'local_gone' } });
  const lineage = lineageOf(loadRecords(dir).sessions);
  assert.deepEqual(lineage('local_a'), ['local_a']);
  assert.deepEqual(lineage('local_c'), ['local_c', 'local_b', 'local_a']);
  assert.deepEqual(lineage('local_fork'), ['local_fork']);
  assert.deepEqual(lineage('local_x'), ['local_x', 'local_y']);
  assert.deepEqual(lineage('local_orphan'), ['local_orphan', 'local_gone']);
});

test('会话目录标出托管的：自己开的、跟着父会话的（带父会话的标题），没托管的不带字段', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-managedlist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const org = path.join(dir, 'claude-code-sessions', 'acct', 'org');
  fs.mkdirSync(org, { recursive: true });
  const write = (id, title, at, from) => fs.writeFileSync(path.join(org, id + '.json'), JSON.stringify({ sessionId: id, cliSessionId: 'cli-' + id, title, cwd: 'C:\\p', lastActivityAt: at, ...(from ? { spawnedFrom: { sessionId: from } } : {}) }));
  write('local_a', '主会话', 3);
  write('local_b', '子会话', 2, 'local_a');
  write('local_c', '别的', 1);
  const { createSessions } = require('../sessions');
  const s = createSessions({ log: () => {}, win32: {}, targets: [], openUrl: () => {}, idleSeconds: () => 0, runUi: async () => ({ ok: false }), findDataDir: () => dir });
  const rows = s.list((lineage) => (lineage.includes('local_a') ? 'local_a' : '')).groups[0].sessions;
  assert.deepEqual(rows.map((x) => [x.id, x.managed, x.managedBy]), [['local_a', 'self', undefined], ['local_b', 'parent', '主会话'], ['local_c', undefined, undefined]]);
  assert.equal('managed' in s.list().groups[0].sessions[0], false);
  assert.deepEqual(s.lineageForCli('cli-local_b'), ['local_b', 'local_a']);
  assert.deepEqual(s.lineageForCli('没有'), []);
  assert.deepEqual(s.lineageOf('local_b'), ['local_b', 'local_a']);
});
