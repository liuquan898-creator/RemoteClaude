'use strict';
/**
 * Claude 18.57950.2.0（2026-12-10 自动升级）把"文件 > 在新窗口中新建会话"换成了"文件 > 新建窗口"，
 * 菜单项名字后面还带了快捷键（"新建窗口 Alt+Ctrl+Shift+N"），新建会话因此必定失败（docs/07 第 10 节）。
 * 这里测：claude-ui.ps1 认菜单项名字的规则（新旧文字都认、容忍快捷键、不误认别的项）；
 * 菜单走不通时被控端把脚本带回的菜单项名字写进日志、改用链接开新窗口。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSessions } = require('../sessions');

const SCRIPT = path.join(__dirname, '..', 'sessions', 'claude-ui.ps1');
const winOnly = { skip: process.platform !== 'win32' && '只在 Windows 上跑：要用 PowerShell' };
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

test('claude-ui.ps1 是 UTF-8 带 BOM（PowerShell 5.1 才不会把中文读乱）', () => {
  const head = fs.readFileSync(SCRIPT).subarray(0, 3);
  assert.deepEqual([...head], [0xef, 0xbb, 0xbf]);
});

test('claude-ui.ps1 的文字表里新旧两种"文件"菜单项都在，和 popout 的"新建窗口"分开放', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /newInWindow\s*=\s*@\('在新窗口中新建会话', 'New Session in New Window'\)/);
  assert.match(src, /fileNewWindow\s*=\s*@\('新建窗口', 'New Window'\)/);
  assert.match(src, /newWindow\s*=\s*@\('新建窗口', 'New window'\)/);
});

/** 把 claude-ui.ps1 里的 Test-MenuName 拿出来，在真的 PowerShell 里对每组（名字, 候选）跑一遍，返回真假 */
function runTestMenuName(cases) {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const m = src.match(/function Test-MenuName[\s\S]*?\r?\n}\r?\n/);
  assert.ok(m, '脚本里有 Test-MenuName');
  const lines = cases.map(([name, n]) => `if (Test-MenuName (Dec '${b64(name)}') (Dec '${b64(n)}')) { '1' } else { '0' }`);
  const body = [
    "function Dec([string]$s) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }",
    m[0],
    ...lines,
  ].join('\r\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-menu-'));
  const file = path.join(dir, 't.ps1');
  try {
    fs.writeFileSync(file, '\ufeff' + body, 'utf8');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
    return out.split(/\r?\n/).filter(Boolean).map((x) => x.trim() === '1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Test-MenuName：新旧文字都认，容忍后面的快捷键，不误认别的项', winOnly, () => {
  const cases = [
    // [名字, 候选, 应该认]
    ['新建窗口 Alt+Ctrl+Shift+N', '新建窗口', true],
    ['新建窗口', '新建窗口', true],
    ['New Window Ctrl+Alt+Shift+N', 'New Window', true],
    ['New Window', 'New Window', true],
    ['在新窗口中新建会话', '在新窗口中新建会话', true],
    ['在新窗口中新建会话 Ctrl+Shift+N', '在新窗口中新建会话', true],
    ['New Session in New Window', 'New Session in New Window', true],
    ['设置 Ctrl+逗号', '设置', true],
    ['全屏 F11', '全屏', true],
    // 不能认的
    ['新建会话 Ctrl+N', '新建窗口', false],
    ['新建窗口…', '新建窗口', false],
    ['新建窗口 新建会话', '新建窗口', false],
    ['新建窗口 Alt+Ctrl+Shift+N 另外', '新建窗口', false],
    ['新建窗口  Ctrl+N', '新建窗口', false],
    ['新建侧边对话', '新建窗口', false],
    ['关闭窗口 Ctrl+Shift+W', '新建窗口', false],
    ['New window', 'New Window', false],
    ['xx新建窗口 Ctrl+N', '新建窗口', false],
  ];
  const got = runTestMenuName(cases.map(([a, b]) => [a, b]));
  assert.equal(got.length, cases.length);
  cases.forEach(([name, n, want], i) => assert.equal(got[i], want, `「${name}」认作「${n}」应为 ${want}`));
});

// ---------------------------------------------------------------- 被控端的流程（假的 win32 和界面自动化）

const win = (hwnd, title) => ({ hwnd, title, className: 'Chrome_WidgetWin_1', minimized: false });

function fakeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-menu-'));
  fs.mkdirSync(path.join(dir, 'claude-code-sessions', 'acct', 'org'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-popouts.json'), JSON.stringify({ version: 1, accountUuid: 'acct', popouts: [] }));
  fs.writeFileSync(
    path.join(dir, 'ccd-session-presets.json'),
    JSON.stringify({ byAccount: { acct: { presets: [{ id: 'e1', name: 'RemoteClaude', target: { cwd: 'F:\\x', kind: 'local' } }] } } })
  );
  return dir;
}

/**
 * newwin 每次都按 newwin 给的结果回；linkOpens 为真时，发"新建窗口"链接会冒出会话窗口 9
 */
function setup({ newwin, linkOpens = false }) {
  const windows = new Map([[1, win(1, 'Claude')]]);
  const links = [];
  const logs = [];
  const calls = [];
  const dir = fakeDataDir();
  const sessions = createSessions({
    log: (m) => logs.push(m),
    win32: { enumTargetWindows: () => [...windows.values()], isTargetWindow: (h) => windows.has(h), isLocked: () => false, postClose: () => true },
    targets: ['claude.exe'],
    openUrl: async (url) => {
      links.push(url);
      if (linkOpens && url.includes('window=new')) windows.set(9, win(9, '新会话'));
    },
    findDataDir: () => dir,
    runUi: async (action) => {
      calls.push(action);
      if (action === 'newwin') {
        const r = typeof newwin === 'function' ? newwin(windows) : newwin;
        return r;
      }
      return { ok: true, already: true };
    },
    uiRetryWaitMs: 5,
    newWindowWaitMs: 100,
  });
  return { sessions, links, logs, calls };
}

const SEEN = '文件 | 编辑 | 新建会话 Ctrl+N | 新建窗口 Alt+Ctrl+Shift+N';

test('菜单走不通：每次失败把脚本带回的菜单项名字写进日志，菜单没收起来也记下', async () => {
  const t = setup({ newwin: { ok: false, code: 'ui-missing', step: 'new-in-window', seen: b64(SEEN), menuLeft: true } });
  const r = await t.sessions.create('e1');
  assert.deepEqual(r, { ok: false, code: 'ui-missing', step: 'new-in-window' });
  const withSeen = t.logs.filter((m) => m.includes(`当时屏幕上的菜单项：${SEEN}`));
  assert.equal(withSeen.length, 3, t.logs.join('\n')); // 两次重试 + 最后改用链接那一行
  assert.ok(t.logs.some((m) => m.includes('菜单没能收起来')));
  assert.ok(t.logs.some((m) => m.includes('链接也没开出新窗口')));
});

test('日志里的菜单项名字有长度上限', async () => {
  const long = 'x'.repeat(2000);
  const t = setup({ newwin: { ok: false, code: 'ui-missing', step: 'file', seen: b64(long) } });
  await t.sessions.create('e1');
  for (const m of t.logs) assert.ok(!m.includes('x'.repeat(301)), '一行里最多 300 个');
  assert.ok(t.logs.some((m) => m.includes('x'.repeat(300))));
});

test('菜单走不通时改用链接 claude://code/new?window=new，开出新窗口就照常选环境', async () => {
  const t = setup({ newwin: { ok: false, code: 'ui-missing', step: 'new-in-window' }, linkOpens: true });
  const r = await t.sessions.create('e1');
  assert.equal(r.ok, true);
  assert.equal(r.hwnd, 9);
  assert.equal(r.envOk, true);
  assert.deepEqual(t.links, ['claude://code/new?window=new']);
  // 选完环境以后收一次侧边栏（2026-12-20）
  assert.deepEqual(t.calls, ['newwin', 'newwin', 'newwin', 'pickenv', 'sidebar']);
});

test('别的错（timeout、failed）不改用链接', async () => {
  for (const code of ['timeout', 'failed']) {
    const t = setup({ newwin: { ok: false, code }, linkOpens: true });
    assert.deepEqual(await t.sessions.create('e1'), { ok: false, code });
    assert.deepEqual(t.links, []);
  }
});

test('菜单走通了：日志里记下按的是新版的"新建窗口"还是旧版的"在新窗口中新建会话"，不发链接', async () => {
  for (const [via, word] of [['new-window', '"新建窗口"'], ['new-in-window', '"在新窗口中新建会话"']]) {
    const t = setup({
      newwin: (windows) => {
        windows.set(9, win(9, '新会话'));
        return { ok: true, via };
      },
    });
    const r = await t.sessions.create('e1');
    assert.equal(r.ok, true);
    assert.deepEqual(t.links, []);
    assert.ok(t.logs.some((m) => m.includes(word)), t.logs.join('\n'));
  }
});
