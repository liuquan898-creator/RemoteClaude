'use strict';
/**
 * "菜单""更多选项"按下去了、后面的菜单项没等到时，隔一会儿把整个动作再做一次（2026-12-09 Claude 冷启动时
 * 页面被整个换了一次，新建会话报 ui-missing: file）。用假的 win32 和假的界面自动化，只看做了几次、发了几次链接。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessions } = require('../sessions');

const TITLE = '每日代码审查脚本';
const RETRY_WAIT = 20;
const win = (hwnd, title) => ({ hwnd, title, className: 'Chrome_WidgetWin_1', minimized: false });

/** 一份最小的 Claude 本地记录：一个环境、一个会话（没开成单独窗口） */
function fakeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-retry-'));
  const org = path.join(dir, 'claude-code-sessions', 'acct', 'org');
  fs.mkdirSync(org, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-popouts.json'), JSON.stringify({ version: 1, accountUuid: 'acct', popouts: [] }));
  fs.writeFileSync(
    path.join(dir, 'ccd-session-presets.json'),
    JSON.stringify({ byAccount: { acct: { presets: [{ id: 'e1', name: 'RemoteClaude', target: { cwd: 'F:\\x', kind: 'local' } }] } } })
  );
  fs.writeFileSync(path.join(org, 'local_a.json'), JSON.stringify({ sessionId: 'local_a', title: TITLE, cwd: 'F:\\x' }));
  return dir;
}

/**
 * 假的电脑：屏幕上先只有 Claude 主窗口（句柄 1）。results 是 { 动作: [依次返回什么] }，用完了就成功（成功时冒出会话窗口 9）。
 * secondMain：发链接后冒出另一个标题是"Claude"的窗口（句柄 2），让"菜单"那段老逻辑不用等满 3 秒
 */
function setup({ results = {}, secondMain = false } = {}) {
  const windows = new Map([[1, win(1, 'Claude')]]);
  const calls = [];
  const links = [];
  const logs = [];
  const win32 = {
    enumTargetWindows: () => [...windows.values()],
    isTargetWindow: (hwnd) => windows.has(hwnd),
    isLocked: () => false,
    postClose: () => true,
  };
  const runUi = async (action, args) => {
    calls.push({ action, at: Date.now(), hwnd: args.Hwnd });
    const queue = results[action];
    if (queue && queue.length) {
      const r = queue.shift();
      return typeof r === 'function' ? r(windows) : r;
    }
    if (action === 'popout') windows.set(9, win(9, TITLE));
    if (action === 'newwin') windows.set(9, win(9, '新会话'));
    return { ok: true, ms: 0 };
  };
  const dir = fakeDataDir();
  const sessions = createSessions({
    log: (m) => logs.push(m),
    win32,
    targets: ['claude.exe'],
    openUrl: async (url) => {
      links.push(url);
      if (secondMain) windows.set(2, win(2, 'Claude'));
    },
    findDataDir: () => dir,
    runUi,
    uiRetryWaitMs: RETRY_WAIT,
    newWindowWaitMs: 100,
  });
  const count = (action) => calls.filter((c) => c.action === action).length;
  return { sessions, calls, links, logs, count };
}

const missing = (step) => ({ ok: false, code: 'ui-missing', step });

test('新建会话：第一次没等到"文件"，隔一会儿再做一次就成了，日志里记下重试', async () => {
  const t = setup({ results: { newwin: [missing('file')] } });
  const r = await t.sessions.create('e1');
  assert.equal(r.ok, true);
  assert.equal(r.hwnd, 9);
  assert.equal(t.count('newwin'), 2);
  const nw = t.calls.filter((c) => c.action === 'newwin');
  assert.ok(nw[1].at - nw[0].at >= RETRY_WAIT - 2, '重做以前等了一会儿');
  assert.ok(t.logs.some((m) => m.includes('"file"') && m.includes('第 1 次重试') && m.includes('刚启动')), t.logs.join('\n'));
});

test('新建会话：没等到"在新窗口中新建会话"也重试', async () => {
  const t = setup({ results: { newwin: [missing('new-in-window')] } });
  assert.equal((await t.sessions.create('e1')).ok, true);
  assert.equal(t.count('newwin'), 2);
});

test('新建会话：连着三次没等到"文件"，一共做 3 次，报最后一次的 ui-missing: file', async () => {
  const t = setup({ results: { newwin: [missing('file'), missing('file'), missing('file'), missing('file')] } });
  const r = await t.sessions.create('e1');
  assert.deepEqual(r, { ok: false, code: 'ui-missing', step: 'file' });
  assert.equal(t.count('newwin'), 3);
  assert.equal(t.logs.filter((m) => m.includes('重试')).length, 2);
});

test('新建会话：报的是最后一次的步骤', async () => {
  const t = setup({ results: { newwin: [missing('file'), missing('file'), missing('new-in-window')] } });
  assert.deepEqual(await t.sessions.create('e1'), { ok: false, code: 'ui-missing', step: 'new-in-window' });
  assert.equal(t.count('newwin'), 3);
});

test('新建会话：没找到"菜单"走原来那段逻辑（发链接换窗口再试一次），不加新的重试', async () => {
  const t = setup({ results: { newwin: [missing('menu'), missing('menu')] }, secondMain: true });
  const r = await t.sessions.create('e1');
  assert.deepEqual(r, { ok: false, code: 'ui-missing', step: 'menu' });
  assert.equal(t.count('newwin'), 2);
  // 最后菜单还是没走通，改用"新建窗口"的链接（假电脑上它不开窗口）
  assert.deepEqual(t.links, ['claude://code/new', 'claude://code/new?window=new']);
  assert.deepEqual(t.calls.map((c) => c.hwnd), [1, 2], '第二次用了另一个标题是"Claude"的窗口');
  assert.ok(!t.logs.some((m) => m.includes('重试')));
});

test('新建会话："菜单"那段老逻辑之后没等到"文件"：一共还是最多做 3 次', async () => {
  const t = setup({ results: { newwin: [missing('menu'), missing('file'), missing('file'), missing('file')] }, secondMain: true });
  assert.deepEqual(await t.sessions.create('e1'), { ok: false, code: 'ui-missing', step: 'file' });
  assert.equal(t.count('newwin'), 3);
});

test('新建会话：别的错（timeout、failed、别的码）不重试', async () => {
  for (const fail of [{ ok: false, code: 'timeout' }, { ok: false, code: 'failed' }, { ok: false, code: 'no-window', step: 'file' }]) {
    const t = setup({ results: { newwin: [fail] } });
    const r = await t.sessions.create('e1');
    assert.equal(r.ok, false);
    assert.equal(r.code, fail.code);
    assert.equal(t.count('newwin'), 1, fail.code);
  }
});

test('打开会话：第一次没等到"打开方式"，重发链接再做一次就成了', async () => {
  const t = setup({ results: { popout: [missing('open-in')] } });
  const r = await t.sessions.open('local_a');
  assert.deepEqual(r, { ok: true, hwnd: 9, title: TITLE, created: true });
  assert.equal(t.count('popout'), 2);
  assert.deepEqual(t.links, ['claude://code/continue?session=local_a', 'claude://code/continue?session=local_a']);
  assert.ok(t.logs.some((m) => m.includes('"open-in"') && m.includes('第 1 次重试')), t.logs.join('\n'));
});

test('打开会话：连着没等到"新建窗口"，一共做 3 次，报 ui-missing: new-window', async () => {
  const t = setup({ results: { popout: [missing('new-window'), missing('new-window'), missing('new-window')] } });
  assert.deepEqual(await t.sessions.open('local_a'), { ok: false, code: 'ui-missing', step: 'new-window' });
  assert.equal(t.count('popout'), 3);
  assert.equal(t.links.length, 3);
});

test('打开会话：第一次其实成功了但窗口晚到——重试时 before 用第一次以前的，窗口照样认得出', async () => {
  // 第一次回了失败，可窗口其实已经冒出来了；第二次成功，但 Claude 没再开新窗口
  const late = (windows) => {
    windows.set(9, win(9, TITLE));
    return missing('new-window');
  };
  const t = setup({ results: { popout: [late, { ok: true }] } });
  assert.deepEqual(await t.sessions.open('local_a'), { ok: true, hwnd: 9, title: TITLE, created: true });
  assert.equal(t.count('popout'), 2);
});

test('打开会话：没等到"更多选项"不重试', async () => {
  const t = setup({ results: { popout: [missing('more-options')] } });
  assert.deepEqual(await t.sessions.open('local_a'), { ok: false, code: 'ui-missing', step: 'more-options' });
  assert.equal(t.count('popout'), 1);
  assert.equal(t.links.length, 1);
});
