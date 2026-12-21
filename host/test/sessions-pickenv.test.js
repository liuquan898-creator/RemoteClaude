'use strict';
/**
 * Claude 19.9903.1.0（2026-12-11 自动升级）以后，从手机新建会话时选环境老失败（env-confirm、env-option、env-button），
 * 2026-12-13 查清并改了 claude-ui.ps1 的 pickenv（只在环境下拉里找搜索框和选项、选项用 Select()，见脚本里的说明）。
 * 这里测：
 *   - 被控端给 pickenv 传等环境按钮的时间（20 秒）；
 *   - pickenv 带回的诊断（环境按钮在不在屏幕上、窗口里有哪些按钮、下拉里有哪些选项、下拉收没收起来……）写进日志，有长度上限；
 *   - 脚本里认环境选项名字的规则（Test-EnvOption）、坐标的写法（Format-Rect），在真的 PowerShell 里跑；
 *   - 脚本里没有和 $Scope 同名的变量（PowerShell 变量名不分大小写，2026-12-13 改的时候写成 $script:scope，
 *     把 $Scope（TreeScope）盖掉了，所有 FindAll 都报错，实机上才发现）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSessions, describePick } = require('../sessions');

const SCRIPT = path.join(__dirname, '..', 'sessions', 'claude-ui.ps1');
const winOnly = { skip: process.platform !== 'win32' && '只在 Windows 上跑：要用 PowerShell' };
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const win = (hwnd, title) => ({ hwnd, title, className: 'Chrome_WidgetWin_1', minimized: false });

function fakeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-pickenv-'));
  fs.mkdirSync(path.join(dir, 'claude-code-sessions', 'acct', 'org'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-popouts.json'), JSON.stringify({ version: 1, accountUuid: 'acct', popouts: [] }));
  fs.writeFileSync(
    path.join(dir, 'ccd-session-presets.json'),
    JSON.stringify({ byAccount: { acct: { presets: [{ id: 'e1', name: 'GolfDuel', target: { cwd: 'F:\\golf', kind: 'local' } }] } } })
  );
  return dir;
}

/** 屏幕上先只有主窗口（句柄 1），newwin 以后冒出"新会话"窗口（句柄 9）；pickenv 回 pick */
function setup(pick) {
  const windows = new Map([[1, win(1, 'Claude')]]);
  const logs = [];
  const calls = [];
  const dir = fakeDataDir();
  const sessions = createSessions({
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
      if (action === 'pickenv') return pick;
      return { ok: true };
    },
    uiRetryWaitMs: 5,
    newWindowWaitMs: 100,
  });
  return { sessions, logs, calls, envLine: () => logs.filter((m) => m.includes('环境「GolfDuel」') && !m.startsWith('在电脑上新建会话')) };
}

test('新建会话：给 pickenv 传环境名和等环境按钮的时间（20 秒）', async () => {
  const t = setup({ ok: true, how: 'select', scope: 'menu' });
  const r = await t.sessions.create('e1');
  assert.deepEqual(r, { ok: true, hwnd: 9, title: '新会话', envOk: true, env: 'GolfDuel' });
  const pick = t.calls.find((c) => c.action === 'pickenv');
  assert.deepEqual(pick.args, { Hwnd: 9, EnvName: b64('GolfDuel'), TimeoutMs: 20000 });
  // 顺顺当当选上了：不多记日志
  assert.deepEqual(t.envLine(), [], t.logs.join('\n'));
});

test('没等到环境按钮：按钮在不在屏幕上、位置、窗口、当时的按钮和页面标题都写进日志', async () => {
  const t = setup({
    ok: false,
    code: 'ui-missing',
    step: 'env-button',
    onscreen: 0,
    offscreen: 1,
    offRects: '1315,1078,198,39',
    winRect: '1273,0,654,1039',
    winState: 'Normal',
    scrolled: 4,
    buttons: b64('最小化 | 最大化 | 关闭'),
    docs: b64('新会话'),
    err: b64('Operation is not valid due to the current state of the object.'),
  });
  const r = await t.sessions.create('e1');
  assert.equal(r.envOk, false);
  assert.equal(r.envFail, 'ui-missing: env-button');
  const lines = t.envLine();
  assert.equal(lines.length, 1, t.logs.join('\n'));
  const line = lines[0];
  assert.ok(line.startsWith('没能自动选上环境「GolfDuel」: ui-missing env-button；'), line);
  for (const part of [
    '像环境入口的按钮（"环境：""文件夹：""仓库："开头）在屏幕上 0 个、不在屏幕上 1 个（位置 1315,1078,198,39）',
    '窗口位置 1273,0,654,1039（Normal）',
    '试着把不在屏幕上的环境按钮滚进来 4 次',
    '当时窗口里的按钮：最小化 | 最大化 | 关闭',
    '页面标题：新会话',
    '出错：Operation is not valid',
  ]) {
    assert.ok(line.includes(part), `少了「${part}」：${line}`);
  }
});

test('页面还没出来（窗口里一个按钮都没有、页面标题空）时也写明', () => {
  const s = describePick({ ok: false, code: 'ui-missing', step: 'env-button', onscreen: 0, offscreen: 0, winRect: '1273,0,654,1039', scrolled: 0, buttons: '', docs: '' });
  assert.ok(s.includes('在屏幕上 0 个、不在屏幕上 0 个'), s);
  assert.ok(!s.includes('（位置'), s);
  assert.ok(!s.includes('滚进来'), s);
  assert.ok(s.includes('当时窗口里的按钮：（没有）'), s);
  assert.ok(s.includes('页面标题：（空）'), s);
});

test('展开下拉以后没选上：在哪里找的、怎么按的、搜索框里是什么、下拉里有什么、下拉收没收起来都写进日志', async () => {
  const t = setup({
    ok: false,
    code: 'ui-missing',
    step: 'env-option',
    scope: 'menu',
    typed: b64('GolfDuel'),
    seen: b64('添加 SSH 连接… | 新建环境'),
    menuLeft: true,
  });
  const r = await t.sessions.create('e1');
  assert.equal(r.envFail, 'ui-missing: env-option');
  const line = t.envLine()[0];
  for (const part of ['在环境下拉里找的', '搜索框里是：GolfDuel', '当时下拉里的选项：添加 SSH 连接… | 新建环境', '下拉没能收起来']) {
    assert.ok(line.includes(part), `少了「${part}」：${line}`);
  }
  assert.ok(!line.includes('窗口位置'), line);
});

test('按了选项、环境没变（env-confirm）：写明是用 Select 还是 Invoke 按的；没找到下拉时写明是在整个窗口里找的', () => {
  const a = describePick({ ok: false, code: 'ui-missing', step: 'env-confirm', scope: 'menu', how: 'select', typed: b64('GolfDuel'), seen: '' });
  assert.ok(a.includes('选项是用 Select 按的'), a);
  assert.ok(a.includes('当时下拉里的选项：（没有）'), a);
  const b = describePick({ ok: false, code: 'ui-missing', step: 'env-confirm', scope: 'window', how: 'invoke', seen: b64('x') });
  assert.ok(b.includes('没找到环境下拉，在整个窗口里找的'), b);
  assert.ok(b.includes('选项是用 Invoke 按的'), b);
});

test('选上了但不顺（环境按钮起初不在屏幕上、没找到环境下拉、下拉没收起来）也记一笔', async () => {
  const t1 = setup({ ok: true, how: 'select', scope: 'menu', scrolled: 2 });
  assert.equal((await t1.sessions.create('e1')).envOk, true);
  assert.deepEqual(t1.envLine(), ['选上了环境「GolfDuel」；试着把不在屏幕上的环境按钮滚进来 2 次；在环境下拉里找的；选项是用 Select 按的']);

  const t2 = setup({ ok: true, how: 'invoke', scope: 'window' });
  await t2.sessions.create('e1');
  assert.ok(t2.envLine()[0].includes('没找到环境下拉，在整个窗口里找的'), t2.logs.join('\n'));

  const t3 = setup({ ok: true, how: 'select', scope: 'menu', menuLeft: true });
  await t3.sessions.create('e1');
  assert.ok(t3.envLine()[0].includes('下拉没能收起来'), t3.logs.join('\n'));

  // 本来就是这个环境（already）：不记
  const t4 = setup({ ok: true, already: true });
  await t4.sessions.create('e1');
  assert.deepEqual(t4.envLine(), []);
});

test('日志里的按钮名字、下拉选项、页面标题有长度上限', () => {
  const long = 'x'.repeat(2000);
  const s = describePick({ ok: false, code: 'ui-missing', step: 'env-button', onscreen: 0, offscreen: 0, buttons: b64(long), docs: b64(long), seen: b64(long), typed: b64(long), err: b64(long), offRects: long });
  for (const chunk of s.split('；')) assert.ok(!chunk.includes('x'.repeat(301)), `一段里最多 300 个：${chunk.slice(0, 50)}…`);
  assert.ok(s.includes('x'.repeat(300)));
});

test('没有诊断（超时、旧脚本）时不多写', () => {
  assert.equal(describePick(undefined), '');
  assert.equal(describePick({ ok: false, code: 'timeout' }), '');
  assert.equal(describePick({ ok: false, code: 'ui-missing', step: 'env-search' }), '');
});

// ---------------------------------------------------------------- 脚本本身

test('claude-ui.ps1 里没有和 $Scope（TreeScope）同名的变量（PowerShell 变量名不分大小写）', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const hits = src.split(/\r?\n/).filter((l) => /\$(script:|global:|local:)?scope\s*=/i.test(l));
  assert.deepEqual(hits, ['$Scope = [System.Windows.Automation.TreeScope]']);
  assert.ok(!/\$script:scope\b/i.test(src), '不能用 $script:scope');
});

test('claude-ui.ps1 能被 PowerShell 正常解析', winOnly, () => {
  const ps = `$e = $null; $null = [System.Management.Automation.Language.Parser]::ParseFile('${SCRIPT.replace(/'/g, "''")}', [ref]$null, [ref]$e); $e.Count`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' });
  assert.equal(out.trim(), '0');
});

/** 把 claude-ui.ps1 里的几个函数拿出来，在真的 PowerShell 里跑 lines（每行输出一个结果），返回每行输出 */
function runPs(funcNames, lines) {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const funcs = funcNames.map((n) => {
    const m = src.match(new RegExp(`function ${n}\\b[\\s\\S]*?\\r?\\n}\\r?\\n`));
    assert.ok(m, `脚本里有 ${n}`);
    return m[0];
  });
  const body = ["function Dec([string]$s) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }", ...funcs, ...lines].join('\r\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-pickenv-'));
  const file = path.join(dir, 't.ps1');
  try {
    fs.writeFileSync(file, '\ufeff' + body, 'utf8');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
    return out.split(/\r?\n/).filter(Boolean).map((x) => x.trim());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Test-EnvOption：按开头认环境选项，不把短名字认成以它开头的长名字', winOnly, () => {
  const cases = [
    // [选项名字, 环境名, 应该认]（名字是 Claude 19.9903 下拉里实测的）
    ['RemoteClaude ，编辑环境，右方向键 ，加星标，Shift 加向右箭头', 'RemoteClaude', true],
    ['GolfDuel ，编辑环境，右方向键 ，加星标，Shift 加向右箭头', 'GolfDuel', true],
    ['智能硬件研究 ，编辑环境，右方向键 ，加星标，Shift 加向右箭头', '智能硬件研究', true],
    ['本电脑 ，加星标，Shift 加向右箭头', '本电脑', true],
    ['Default ，环境设置，右箭头 ，加星标，Shift 加向右箭头', 'Default', true],
    ['RemoteClaude，编辑环境', 'RemoteClaude', true],
    ['RemoteClaude', 'RemoteClaude', true],
    ['a.b (c) ，编辑环境', 'a.b (c)', true],
    // 不能认的
    ['GolfDuel ，编辑环境，右方向键', 'Golf', false],
    ['RemoteClaude2 ，编辑环境', 'RemoteClaude', false],
    ['自动 根据仓库自动选择', '自动', false],
    ['axb ，编辑环境', 'a.b', false],
    ['xRemoteClaude ，编辑环境', 'RemoteClaude', false],
  ];
  const got = runPs(
    ['Test-EnvOption'],
    cases.map(([opt, env]) => `if (Test-EnvOption (Dec '${b64(opt)}') (Dec '${b64(env)}')) { '1' } else { '0' }`)
  );
  assert.equal(got.length, cases.length);
  cases.forEach(([opt, env, want], i) => assert.equal(got[i] === '1', want, `「${opt}」认作「${env}」应为 ${want}`));
});

test('Format-Rect：坐标写成 x,y,宽,高，空的写 empty', winOnly, () => {
  const got = runPs(
    ['Format-Rect'],
    [
      "Add-Type -AssemblyName WindowsBase",
      "Format-Rect (New-Object System.Windows.Rect(1315, 978, 198, 39))",
      "Format-Rect (New-Object System.Windows.Rect(-8.4, -8, 1936.2, 1048))",
      "Format-Rect ([System.Windows.Rect]::Empty)",
    ]
  );
  assert.deepEqual(got, ['1315,978,198,39', '-8,-8,1936,1048', 'empty']);
});
