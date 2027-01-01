'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createCodexSidebar } = require('../sessions/codex-sidebar');

function fixture() {
  const first = { hwnd: 10, pid: 42 };
  const second = { hwnd: 11, pid: 42 };
  const rows = new Map([first, second].map((w) => [w.hwnd, {
    ...w, id: 'codex:' + w.hwnd, hash: 'f'.repeat(64), source: 1, width: 1280, dpi: 144,
  }]));
  const state = { enabled: true, rows, calls: [], checks: [], tasks: [] };
  const sidebar = createCodexSidebar({
    enabled: () => state.enabled,
    bindings: { forWindow: (h) => rows.get(h) },
    native: {
      isCodexWindow: (h) => rows.has(h) || h === 1,
      windowPid: (h) => rows.get(h)?.pid || 42,
      frameBounds: (h) => ({ width: rows.get(h)?.width }),
      windowDpi: (h) => rows.get(h)?.dpi,
      isIconic: (h) => !!rows.get(h)?.minimized,
    },
    verify: async (h, b, front) => {
      state.checks.push([h, b, front]);
      return state.verify ? state.verify(h) : true;
    },
    run: async ({ hwnd, pid, hash }, signal) => {
      state.calls.push({ hwnd, pid, hash, signal });
      return state.run ? state.run(hwnd) : 'collapsed';
    },
    later: (fn) => { state.tasks.push(fn); return {}; },
  });
  const flush = async () => {
    for (let i = 0; state.tasks.length; i++) {
      assert.ok(i < 10, '失败应有重试上限');
      await state.tasks.shift()();
    }
  };
  return { sidebar, state, first, second, rows, flush };
}

test('只处理实际平铺且核实为独立窗的目标，后台核验不要求前台，不重复收起已处理窗口', async () => {
  const { sidebar, state, first, second, rows, flush } = fixture();
  sidebar.afterArrange([{ hwnd: 1, pid: 42 }, first]);
  sidebar.afterArrange([first]);
  sidebar.afterArrange([second]); // 只纠正一个窗口不得取消另一个窗口的任务
  await flush();
  assert.deepEqual(state.checks, [[10, { id: 'codex:10', pid: 42 }, false], [11, { id: 'codex:11', pid: 42 }, false]]);
  assert.deepEqual(state.calls.map((c) => c.hwnd), [10, 11]);
  rows.get(10).width += 500;
  sidebar.suspend();
  sidebar.afterArrange([first, second]);
  await flush();
  assert.equal(state.calls.length, 2);
  sidebar.destroyed(10);
  sidebar.afterArrange([first, second]);
  await flush();
  assert.deepEqual(state.calls.map((c) => c.hwnd), [10, 11, 10]);
});

test('窄窗已收起便停止，按 DPI 折算后真正变宽才复查，再次展开不再处理', async () => {
  const { sidebar, state, first, rows, flush } = fixture();
  const w = rows.get(10);
  state.run = () => state.calls.length === 1 ? 'closed' : 'collapsed';
  w.width = 960;
  sidebar.afterArrange([first]);
  await flush();
  w.width = 1280;
  w.dpi = 192;
  sidebar.afterArrange([first]);
  await flush();
  assert.equal(state.calls.length, 1);
  w.dpi = 144;
  sidebar.afterArrange([first]);
  await flush();
  w.width = 1920;
  sidebar.afterArrange([first]);
  await flush();
  assert.equal(state.calls.length, 2);
});

test('拒绝主窗、无效登记、最小化和换进程，核验期间切会话、锁屏或缩放变化即取消，允许原尺寸重新调度', async () => {
  for (const change of [
    (s, w) => { s.enabled = false; },
    (s, w) => { w.dpi = 120; },
    (s, w) => { w.pid++; },
    (s, w) => { w.id = 'codex:other'; },
    (s, w) => { w.hash = 'a'.repeat(64); },
    (s, w) => { w.source = w.hwnd; },
    (s, w) => { w.separate = false; },
    (s, w) => { w.minimized = true; },
    (s, w) => { s.rows.delete(10); },
  ]) {
    const { sidebar, state, first, rows, flush } = fixture();
    const before = { ...rows.get(10) };
    state.verify = () => { change(state, rows.get(10)); return true; };
    sidebar.afterArrange([first]);
    await flush();
    assert.equal(state.calls.length, 0, change.toString());
    state.enabled = true;
    state.verify = null;
    rows.set(10, before);
    sidebar.afterArrange([first]);
    await flush();
    assert.equal(state.calls.length, 1, change.toString());
  }
});

test('暂停可只针对手机窗口，全局取消或销毁时中断在途脚本，重置后同句柄可使用', async () => {
  const { sidebar, state, first, second, flush } = fixture();
  sidebar.afterArrange([first, second]);
  sidebar.suspend((h, p) => h === 10 && p === 42);
  await flush();
  assert.deepEqual(state.calls.map((c) => c.hwnd), [11]);
  state.run = () => { sidebar.reset(); return 'collapsed'; };
  sidebar.afterArrange([first]);
  await flush();
  assert.equal(state.calls.at(-1).signal.aborted, true);
  state.run = null;
  sidebar.afterArrange([first, second]);
  await flush();
  assert.deepEqual(state.calls.map((c) => c.hwnd), [11, 10, 10, 11]);
});

test('仅在尚未操作按钮时有限重试，操作结果不确定时不重复按', async () => {
  for (const result of ['busy', 'missing', 'unknown']) {
    const { sidebar, state, first, flush } = fixture();
    state.run = () => result;
    sidebar.afterArrange([first]);
    await flush();
    assert.equal(state.calls.length, result === 'unknown' ? 1 : 3);
  }
});

const ps = fs.readFileSync(path.join(__dirname, '../sessions/codex-sidebar.ps1'), 'utf8').replace(/\r\n/g, '\n');
test('侧栏脚本只允许 UIA Collapse，不切前台、不点击或盲目切换', () => {
  assert.equal(ps.charCodeAt(0), 0xfeff);
  assert.doesNotMatch(ps, /SendInput|SendKeys|mouse_event|keybd_event|SetCursorPos|SetForegroundWindow|\.Invoke\(|\.Expand\(|\.Toggle\(|\.SetFocus\(|Clipboard|TextPattern/);
  assert.match(ps, /\.Pattern\.Collapse\(\)/);
});

test('只收起已展开的真实侧栏按钮，预览、已收起、同名聊天、双按钮、标题变化和用户操作均不触发',
  { skip: process.platform !== 'win32' }, () => {
    // 仅运行脚本中的函数，窗口、聊天页头和按钮均在内存中模拟。
    const funcs = ps.slice(ps.indexOf('function Read-Sidebar'), ps.indexOf('\ntry {'));
    const conditions = ps.slice(ps.indexOf('    $ae ='), ps.indexOf('    $status = Collapse-Sidebar'));
    assert.doesNotMatch(funcs + conditions, /DllImport|FromHandle|Get-Process/);
    const testScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type -TypeDefinition 'public static class CodexSidebarGuard { public static bool Ready(System.IntPtr h, int p) { return h.ToInt64() == 10 && p == 42; } }'
${funcs}
${conditions}
function Get-CodexTitleHash($title) { return $title }
function Test-CodexDocumentChild($node,$doc,$walker) { return $node -eq $sim.button -and $sim.mode -ne 'browser-only' }
function Find-CodexHeader($h) {
    $sim.reads++
    if ($sim.reads -eq 2 -and $sim.mode -eq 'changed') { $sim.title.Current.Name = 'other' }
    if ($sim.mode -eq 'hidden-title') { return @{ Root = $sim.window; Hash = 'title' } }
    return @{ Root = $sim.window; Document = $sim.window; Walker = $sim; Title = $sim.title; Hash = $sim.title.Current.Name }
}
function Check-Case($mode, $expected) {
    $WindowHandle = 10
    $ProcessId = 42
    $ExpectedTitleHash = 'title'
    $CheckOnly = $mode -eq 'check'
    $bounds = [Windows.Rect]::new(0, 0, 100, 100)
    $button = [PSCustomObject]@{ Current = @{ ProcessId = 42; ClassName = 'Button group/sidebar-trigger'
        IsOffscreen = $false; IsEnabled = $true; Name = '隐藏侧边栏'; BoundingRectangle = $bounds } }
    $window = [PSCustomObject]@{ Current = @{ ProcessId = 42; IsEnabled = $true; BoundingRectangle = $bounds } }
    $toggle = [PSCustomObject]@{ Current = @{ ExpandCollapseState = 'Expanded' } }
    $script:sim = @{ reads = 0; count = 0; mode = $mode; button = $button; window = $window; toggle = $toggle;
        title = [PSCustomObject]@{ Current = @{Name = 'title'} } }
    foreach ($control in @($button, $sim.title)) {
        $control | Add-Member NoteProperty Id ([guid]::NewGuid())
        $control | Add-Member ScriptMethod Equals { param($other) $this.Id -eq $other.Id } -Force
    }
    $window | Add-Member ScriptMethod FindAll {
        param($depth, $condition)
        if ($condition -eq $overlayCondition) { if ($sim.mode -eq 'overlay') { return $sim.button }; return @() }
        if ($sim.mode -eq 'browser') { return @([PSCustomObject]@{ Current=$sim.button.Current },$sim.button) }
        if ($sim.mode -eq 'duplicate') { return @($sim.button,$sim.button) }
        return @($sim.button)
    }
    $button | Add-Member ScriptMethod GetCurrentPattern { return $sim.toggle }
    $toggle | Add-Member ScriptMethod Collapse {
        $sim.count++
        $sim.toggle.Current.ExpandCollapseState = 'Collapsed'
        $sim.button.Current.Name = '显示侧边栏'
    }
    switch ($mode) {
        'english' { $button.Current.Name = 'Hide sidebar' }
        'preview' { $button.Current.Name = '固定侧边栏' }
        'title' { $button.Current.ClassName = 'px-conversation-title-inline' }
        'wrong' { $button.Current.ProcessId = 99 }
        'mismatch' { $toggle.Current.ExpandCollapseState = 'Collapsed' }
        'closed' { $button.Current.Name = 'Show sidebar'; $toggle.Current.ExpandCollapseState = 'Collapsed' }
        'busy' { $WindowHandle = 12 }
    }
    $actual = Collapse-Sidebar
    $count = [int]($expected -eq 'collapsed')
    if ($actual -ne $expected -or $sim.count -ne $count) { throw "$mode expected $expected but saw $actual and $($sim.count) calls" }
}
Check-Case 'expanded' 'collapsed'
Check-Case 'browser' 'collapsed'
Check-Case 'browser-only' 'missing'
Check-Case 'hidden-title' 'missing'
Check-Case 'english' 'collapsed'
Check-Case 'closed' 'closed'
Check-Case 'check' 'expanded'
Check-Case 'busy' 'busy'
foreach ($mode in @('title', 'preview', 'changed', 'overlay', 'duplicate', 'wrong', 'mismatch')) { Check-Case $mode 'missing' }
`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(testScript, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  });
