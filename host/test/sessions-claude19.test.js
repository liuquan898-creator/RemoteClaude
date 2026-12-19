'use strict';
/**
 * Claude 19.39161.4.0（2026-12-19 自动升级）以后的两处失败：
 *   - 新建会话选环境报 ui-missing env-search：环境下拉分成了两层，第一层的搜索框改名"搜索文件夹和环境"，
 *     全部环境收进"环境"子菜单（没有搜索框，只列前 3 个，后面是"再显示 N 项"）；输入框下面还多了个"环境：本地"
 *     （其实是运行位置）。新建环境报 new-env：菜单项名字后面带了一句说明。
 *   - 打开会话两次卡在"更多选项"（ui-missing: more-options），事后没复现，加了诊断。
 * 这里测被控端怎么把 pickenv、newenv、popout 带回的新诊断写进日志，以及脚本里新加的判断函数（在真的 PowerShell 里跑）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSessions, describePick, describePopout, describeShellPage } = require('../sessions');

const SCRIPT = path.join(__dirname, '..', 'sessions', 'claude-ui.ps1');
const winOnly = { skip: process.platform !== 'win32' && '只在 Windows 上跑：要用 PowerShell' };
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const win = (hwnd, title) => ({ hwnd, title, className: 'Chrome_WidgetWin_1', minimized: false, rect: [0, 0, 800, 600] });
const TITLE = '会话 A';

function fakeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-claude19-'));
  const org = path.join(dir, 'claude-code-sessions', 'acct', 'org');
  fs.mkdirSync(org, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-popouts.json'), JSON.stringify({ version: 1, accountUuid: 'acct', popouts: [] }));
  fs.writeFileSync(
    path.join(dir, 'ccd-session-presets.json'),
    JSON.stringify({ byAccount: { acct: { presets: [{ id: 'e1', name: 'GolfDuel', target: { cwd: 'F:\\golf', kind: 'local' } }] } } })
  );
  fs.writeFileSync(path.join(org, 'local_a.json'), JSON.stringify({ sessionId: 'local_a', title: TITLE, cwd: 'F:\\golf' }));
  return dir;
}

/** 假的 Claude 日志 main.log（lines 一行一条），返回路径 */
function fakeClaudeLog(lines) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-claude19-log-')), 'main.log');
  fs.writeFileSync(file, lines.join('\r\n') + '\r\n');
  return file;
}

const SHELL_LOST = [
  '2026-12-19 03:14:23 [info] Starting app {',
  "  appVersion: '19.39161.4.0',",
  '2026-12-19 03:15:23 [info] [startup-perf] shell page (the main window\'s own page, under the claude.ai view) timeline, read at 60008 ms',
  "2026-12-19 03:15:27 [info] [shell-page] the main window's own page lost its process { reason: 'killed', exitCode: 1 }",
  '2026-12-19 04:43:41 [info] second-instance: the main window is made; it is shown now',
];

/** 屏幕上先只有主窗口（句柄 1）；newwin 以后冒出"新会话"窗口（句柄 9）。results 是 { 动作: 返回什么 } */
function setup(results, claudeLog = SHELL_LOST) {
  const windows = new Map([[1, win(1, 'Claude')]]);
  const logs = [];
  const calls = [];
  const dir = fakeDataDir();
  const logFile = fakeClaudeLog(claudeLog);
  const sessions = createSessions({
    claudeLogFile: () => logFile,
    log: (m) => logs.push(m),
    win32: { enumTargetWindows: () => [...windows.values()], isTargetWindow: (h) => windows.has(h), isLocked: () => false, postClose: () => true },
    targets: ['claude.exe'],
    openUrl: async () => {},
    findDataDir: () => dir,
    runUi: async (action, args) => {
      calls.push({ action, args });
      if (action === 'newwin') {
        windows.set(9, win(9, '新会话'));
        return { ok: true, via: 'new-window' };
      }
      if (results[action]) return results[action];
      return { ok: true };
    },
    uiRetryWaitMs: 5,
    newWindowWaitMs: 100,
  });
  return { sessions, logs, calls, dir };
}

// ---------------------------------------------------------------- 选环境、新建环境的日志

test('describePick：写明卡在下拉第一层还是"环境"子菜单、搜索框怎么认的、按没按"再显示 N 项"、子菜单里有什么', () => {
  const a = describePick({
    ok: false,
    code: 'ui-missing',
    step: 'env-option',
    scope: 'menu',
    level: 'submenu',
    more: true,
    seen: b64('[输入框] 搜索文件夹和环境 | 从头开始 | 环境'),
    subSeen: b64('RemoteClaude ，编辑环境 | 再显示 4 项'),
  });
  for (const part of [
    '在环境下拉里找的',
    '下拉第一层没有搜索框，走的"环境"子菜单',
    '按了"再显示 N 项"',
    '当时下拉里的选项：[输入框] 搜索文件夹和环境 | 从头开始 | 环境',
    '"环境"子菜单里的：RemoteClaude ，编辑环境 | 再显示 4 项',
  ]) {
    assert.ok(a.includes(part), `少了「${part}」：${a}`);
  }
  const b = describePick({ ok: false, code: 'ui-missing', step: 'env-option', scope: 'menu', level: 'menu', searchBy: 'only-edit', typed: b64('GolfDuel'), seen: '' });
  assert.ok(b.includes('在下拉第一层'), b);
  assert.ok(b.includes('搜索框的名字没对上，用的下拉里唯一的输入框'), b);
  assert.ok(b.includes('搜索框里是：GolfDuel'), b);
  assert.ok(!b.includes('子菜单里的'), b);
  // 子菜单开着但里面没东西
  assert.ok(describePick({ ok: false, code: 'ui-missing', step: 'env-option', subSeen: '' }).includes('"环境"子菜单里的：（没有）'));
});

test('describePick："环境"子菜单里的名字也有长度上限', () => {
  const s = describePick({ ok: false, code: 'ui-missing', step: 'env-option', subSeen: b64('y'.repeat(2000)) });
  assert.ok(s.includes('y'.repeat(300)));
  assert.ok(!s.includes('y'.repeat(301)));
});

test('新建会话：在下拉第一层顺顺当当选上了不记；走了子菜单、搜索框按唯一的输入框认的，选上了也记一笔', async () => {
  const envLines = (t) => t.logs.filter((m) => m.includes('环境「GolfDuel」') && !m.startsWith('在电脑上新建会话'));

  const t1 = setup({ pickenv: { ok: true, how: 'select', scope: 'menu', level: 'menu' } });
  assert.equal((await t1.sessions.create('e1')).envOk, true);
  assert.deepEqual(envLines(t1), [], t1.logs.join('\n'));

  const t2 = setup({ pickenv: { ok: true, how: 'select', scope: 'menu', level: 'submenu', more: true } });
  assert.equal((await t2.sessions.create('e1')).envOk, true);
  assert.deepEqual(envLines(t2), ['选上了环境「GolfDuel」；在环境下拉里找的；下拉第一层没有搜索框，走的"环境"子菜单；按了"再显示 N 项"；选项是用 Select 按的']);

  const t3 = setup({ pickenv: { ok: true, how: 'select', scope: 'menu', level: 'menu', searchBy: 'only-edit' } });
  await t3.sessions.create('e1');
  assert.ok(envLines(t3)[0].includes('用的下拉里唯一的输入框'), t3.logs.join('\n'));
});

test('新建环境没走通：卡在哪一层、下拉和子菜单里有什么都写进日志', async () => {
  const t = setup({
    newenv: {
      ok: false,
      code: 'ui-missing',
      step: 'new-env',
      scope: 'menu',
      level: 'submenu',
      seen: b64('[输入框] 搜索文件夹和环境 | 环境'),
      subSeen: b64('GolfDuel ，编辑环境 | 再显示 4 项'),
      err: b64('boom'),
    },
  });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-claude19-env-'));
  const r = await t.sessions.createEnv(folder, '新环境');
  assert.equal(r.ok, true);
  assert.equal(r.envOk, false);
  assert.equal(r.envFail, 'ui-missing: new-env');
  const line = t.logs.find((m) => m.startsWith('没能自动建好环境「新环境」'));
  assert.ok(line, t.logs.join('\n'));
  for (const part of ['ui-missing new-env', '走的"环境"子菜单', '当时下拉里的选项：[输入框] 搜索文件夹和环境 | 环境', '"环境"子菜单里的：GolfDuel ，编辑环境 | 再显示 4 项', '出错：boom']) {
    assert.ok(line.includes(part), `少了「${part}」：${line}`);
  }
  const nv = t.calls.find((c) => c.action === 'newenv');
  assert.equal(nv.args.Hwnd, 9);
  assert.equal(nv.args.EnvName, b64('新环境'));
});

// ---------------------------------------------------------------- 打开会话卡在"更多选项"

const moreOptionsFail = {
  ok: false,
  code: 'ui-missing',
  step: 'more-options',
  seen: '',
  rounds: 66,
  pressFails: 2,
  onscreen: 0,
  offscreen: 1,
  rects: '3200,-200,40,40 off',
  winRect: '3192,-301,3215,1755',
  winState: 'Maximized',
  fg: false,
  winTitle: b64('会话 B — Claude'),
  top: b64('菜单 | 返回 | 会话 B 的更多选项'),
  docs: b64('会话 B'),
  docCount: 1,
  err: b64('Element not available'),
};

test('describePopout：几轮、按钮在不在屏幕上、窗口标题位置状态、在不在最前面、标题栏的按钮、页面标题、出错', () => {
  const s = describePopout(moreOptionsFail);
  for (const part of [
    '；找了 66 轮，其中 2 轮找到了按钮、按的时候出错；',
    '名字对得上的按钮在屏幕上 0 个、不在屏幕上 1 个（位置 3200,-200,40,40 off）',
    '窗口标题：会话 B — Claude',
    '窗口位置 3192,-301,3215,1755（Maximized）',
    '窗口不在最前面',
    '标题栏一带的按钮：菜单 | 返回 | 会话 B 的更多选项',
    '页面标题（1 个）：会话 B',
    '出错：Element not available',
  ]) {
    assert.ok(s.includes(part), `少了「${part}」：${s}`);
  }
  // 顺利的几项不写；旧脚本没带页面个数时不写个数
  const quiet = describePopout({ rounds: 5, onscreen: 1, offscreen: 0, fg: true, top: '', docs: '' });
  assert.ok(quiet.startsWith('；找了 5 轮；'), quiet);
  assert.ok(!quiet.includes('出错') && !quiet.includes('（位置'), quiet);
  assert.ok(quiet.includes('窗口在最前面'), quiet);
  assert.ok(quiet.includes('标题栏一带的按钮：（没有）'), quiet);
  assert.ok(quiet.includes('页面标题：（空）'), quiet);
});

test('describePopout：没有诊断（旧脚本、超时、别的步骤）时是空串；长度有上限', () => {
  assert.equal(describePopout(undefined), '');
  assert.equal(describePopout({ ok: false, code: 'timeout' }), '');
  assert.equal(describePopout({ ok: false, code: 'ui-missing', step: 'open-in', seen: '' }), '');
  const long = 'z'.repeat(2000);
  const s = describePopout({ rounds: 1, rects: long, winTitle: b64(long), top: b64(long), docs: b64(long), err: b64(long) });
  for (const chunk of s.split('；')) assert.ok(!chunk.includes('z'.repeat(301)), `一段里最多 300 个：${chunk.slice(0, 40)}…`);
});

test('打开会话卡在"更多选项"：诊断、用的主窗口、当时所有 Claude 窗口写进一行日志，不重试', async () => {
  const t = setup({ popout: moreOptionsFail });
  assert.deepEqual(await t.sessions.open('local_a'), { ok: false, code: 'ui-missing', step: 'more-options' });
  assert.equal(t.calls.filter((c) => c.action === 'popout').length, 1);
  const lines = t.logs.filter((m) => m.startsWith(`打开会话「${TITLE}」没走通`));
  assert.equal(lines.length, 1, t.logs.join('\n'));
  const line = lines[0];
  for (const part of [
    '（ui-missing: more-options）',
    '找了 66 轮',
    '窗口不在最前面',
    '；用的主窗口 1；',
    '当时的 Claude 窗口：1「Claude」 0,0,800,600',
    '；Claude 日志里：最近一次启动 2026-12-19 03:14:23，主窗口自己的页面最后一条是 2026-12-19 03:15:27 进程没了',
  ]) {
    assert.ok(line.includes(part), `少了「${part}」：${line}`);
  }
});

test('打开会话的别的失败（不是 ui-missing）不列窗口，也不读 Claude 的日志', async () => {
  const t = setup({ popout: { ok: false, code: 'timeout' } });
  assert.equal((await t.sessions.open('local_a')).ok, false);
  assert.ok(!t.logs.some((m) => m.includes('当时的 Claude 窗口') || m.includes('Claude 日志里')), t.logs.join('\n'));
});

test('describeShellPage：最近一次启动以后主窗口自己的页面的最后一条记录', () => {
  // 启动、没了进程（2026-12-19 03:15:27 那种）
  assert.equal(describeShellPage(fakeClaudeLog(SHELL_LOST)), 'Claude 日志里：最近一次启动 2026-12-19 03:14:23，主窗口自己的页面最后一条是 2026-12-19 03:15:27 进程没了');
  // 之后重新加载过
  const reloaded = [...SHELL_LOST, "2026-12-19 04:48:13 [info] [shell-page] loading the main window's own page again"];
  assert.equal(describeShellPage(fakeClaudeLog(reloaded)), 'Claude 日志里：最近一次启动 2026-12-19 03:14:23，主窗口自己的页面最后一条是 2026-12-19 04:48:13 重新加载');
  // 又重启了：上一次启动的记录不算
  const restarted = [...reloaded, '2026-12-19 06:00:00 [info] Starting app {', '2026-12-19 06:00:30 [info] second-instance: the main window is made; it is shown now'];
  assert.equal(describeShellPage(fakeClaudeLog(restarted)), 'Claude 日志里：最近一次启动 2026-12-19 06:00:00，主窗口自己的页面启动以后没有记录');
  // 日志末尾里没有启动那一行（日志换过文件）：只写页面那条
  assert.equal(describeShellPage(fakeClaudeLog(SHELL_LOST.slice(2))), 'Claude 日志里：主窗口自己的页面最后一条是 2026-12-19 03:15:27 进程没了');
  // 认不出的 shell-page 记录：原样写一段
  assert.ok(describeShellPage(fakeClaudeLog(['2026-12-19 07:00:00 [info] [shell-page] something new happened'])).endsWith('2026-12-19 07:00:00 something new happened'));
  // 两样都没有、文件不在、没给路径：空串
  assert.equal(describeShellPage(fakeClaudeLog(['2026-12-19 07:00:00 [info] nothing'])), '');
  assert.equal(describeShellPage(path.join(os.tmpdir(), 'rc-no-such-dir', 'main.log')), '');
  assert.equal(describeShellPage(''), '');
});

// ---------------------------------------------------------------- 脚本里的判断函数（真的 PowerShell）

/** 把 claude-ui.ps1 里的几个函数（和 $L 里的几行）拿出来，在真的 PowerShell 里跑 lines，返回每行输出 */
function runPs(funcNames, lines, { lKeys = [], uia = false } = {}) {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const funcs = funcNames.map((n) => {
    const m = src.match(new RegExp(`function ${n}\\b[\\s\\S]*?\\r?\\n}\\r?\\n`));
    assert.ok(m, `脚本里有 ${n}`);
    return m[0];
  });
  const lLines = lKeys.map((k) => {
    const m = src.match(new RegExp(`^\\s*${k}\\s*=\\s*(@\\(.*\\))\\s*$`, 'm'));
    assert.ok(m, `$L 里有 ${k}`);
    return `$L.${k} = ${m[1]}`;
  });
  // 输出只用英文和数字（PowerShell 往管道里写中文用的是系统代码页）
  const head = ["function Dec([string]$s) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }", '$L = @{}'];
  if (uia) {
    head.push(
      'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
      '$AE = [System.Windows.Automation.AutomationElement]',
      '$Scope = [System.Windows.Automation.TreeScope]',
      '$CT = [System.Windows.Automation.ControlType]'
    );
  }
  const body = [...head, ...lLines, ...funcs, ...lines].join('\r\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-claude19-'));
  const file = path.join(dir, 't.ps1');
  try {
    fs.writeFileSync(file, '\ufeff' + body, 'utf8');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
    return out.split(/\r?\n/).filter(Boolean).map((x) => x.trim());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Test-LeadName：名字一样，或者后面空一格跟着说明；连着写的、大小写不同的不算', winOnly, () => {
  const cases = [
    ['新建环境 保存文件夹和分支，方便重复使用', '新建环境', true],
    ['新建环境', '新建环境', true],
    ['New environment Save folders and a branch to reuse', 'New environment', true],
    ['New environment', 'New environment', true],
    ['新建环境变量', '新建环境', false],
    ['新建环境…', '新建环境', false],
    ['new environment', 'New environment', false],
    ['旧的新建环境 x', '新建环境', false],
  ];
  const got = runPs(
    ['Test-LeadName'],
    cases.map(([name, n]) => `if (Test-LeadName (Dec '${b64(name)}') (Dec '${b64(n)}')) { '1' } else { '0' }`)
  );
  assert.equal(got.length, cases.length);
  cases.forEach(([name, n, want], i) => assert.equal(got[i] === '1', want, `「${name}」认作「${n}」应为 ${want}`));
});

test('Test-ShowMore：认"再显示 N 项"和英文的"Show N more"', winOnly, () => {
  const cases = [
    ['再显示 4 项', true],
    ['再显示 12 项', true],
    ['Show 4 more', true],
    ['再显示项', false],
    ['再显示 4 项 x', false],
    ['显示更多', false],
    ['show 4 more', false],
  ];
  const got = runPs(['Test-ShowMore'], cases.map(([name]) => `if (Test-ShowMore (Dec '${b64(name)}')) { '1' } else { '0' }`), { lKeys: ['envShowMore'] });
  assert.equal(got.length, cases.length);
  cases.forEach(([name, want], i) => assert.equal(got[i] === '1', want, `「${name}」应为 ${want}`));
});

test('Select-EnvChip：两个"环境："按钮并排时取左边的（右边的"环境：本地"是运行位置），环境就叫"本地"也认得对', winOnly, () => {
  // 名字只是给人看的，挑选只看位置（19.39161 实测：左边"环境：<环境名>"宽 285，右边"环境：本地"宽 109，同一行）
  // 输出挑中的是第几个（从 0 数）
  const pick = (items) =>
    `$p = Select-EnvChip @(${items.map(([, x, y, h], i) => `[pscustomobject]@{ El = ${i}; X = ${x}; Y = ${y}; H = ${h} }`).join(', ')}); if ($p) { $p.El } else { 'none' }`;
  const cases = [
    // [按钮（名字只是给人看的）, 应该挑第几个]
    [[['环境：本地', 9926, 854, 51], ['环境：GolfDuel', 9635, 854, 51]], 1],
    // 环境就叫"本地"：左边那个才是
    [[['环境：本地（运行位置）', 9926, 854, 51], ['环境：本地', 9635, 856, 51]], 1],
    [[['环境：GolfDuel', 9635, 854, 51]], 0],
    // 不在同一行：取靠上那一行的（哪怕它更靠右）
    [[['环境：下面的', 100, 900, 51], ['环境：上面的', 400, 800, 51]], 1],
  ];
  const got = runPs(['Select-EnvChip'], [...cases.map(([items]) => pick(items)), "if ($null -eq (Select-EnvChip @())) { 'none' }"]);
  assert.deepEqual(got, [...cases.map(([, want]) => String(want)), 'none']);
});

test('Find-Named：取在屏幕上、名字对得上的里最靠上的；已经不在了的元素（名字是 $null）跳过，-Prefix 时也不抛异常', winOnly, () => {
  const el = (name, y, off = false) => `[pscustomobject]@{ Current = [pscustomobject]@{ IsOffscreen = $${off}; Name = (Dec '${b64(name)}'); BoundingRectangle = [pscustomobject]@{ Y = ${y} } } }`;
  // PowerShell 5.1 里读已经不在了的界面元素：名字 $null、IsOffscreen False、位置空（2026-12-19 用关掉的窗口实测）
  const gone = '[pscustomobject]@{ Current = [pscustomobject]@{ IsOffscreen = $false; Name = $null; BoundingRectangle = $null } }';
  const root = (items) => `(New-Object psobject | Add-Member -MemberType ScriptMethod -Name FindAll -Value { param($s, $c) @(${items.join(', ')}) } -PassThru)`;
  const want = '会话 A 的更多选项';
  const got = runPs(
    ['Test-MenuName', 'Test-LeadName', 'Find-Named'],
    [
      `$e = Find-Named $CT::Button @((Dec '${b64(want)}')) -Root ${root([gone, el('别的', 10), gone, el(want, 300), el(want, 40), el(want, 5, true)])}`,
      '$e.Current.BoundingRectangle.Y',
      // -Prefix（找"环境："按钮用的）：前面有个已经不在了的元素，照样找得到
      `$e = Find-Named $CT::Button @((Dec '${b64('环境：')}')) -Prefix -Root ${root([gone, el('环境：GolfDuel', 854)])}`,
      '$e.Current.BoundingRectangle.Y',
      `$e = Find-Named $CT::Button @('x') -Prefix -Root ${root([gone, gone])}`,
      "if ($null -eq $e) { 'none' }",
      // -Lead
      `$e = Find-Named $CT::MenuItem @((Dec '${b64('新建环境')}')) -Lead -Root ${root([el('新建环境变量', 1), el('新建环境 保存文件夹和分支，方便重复使用', 50)])}`,
      '$e.Current.BoundingRectangle.Y',
    ],
    { uia: true }
  );
  assert.deepEqual(got, ['40', '854', 'none', '50']);
});

test('$L 里新旧两个搜索框名字都在，新建环境的菜单项按 Test-LeadName 认', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const line = src.split(/\r?\n/).find((l) => /^\s*envSearch\s*=/.test(l));
  assert.ok(line && line.includes("'搜索环境'") && line.includes("'搜索文件夹和环境'"), line);
  assert.ok(/Find-Named \$CT::MenuItem \$L\.newEnv -Lead/.test(src), 'new-env 那一步用 -Lead');
});
