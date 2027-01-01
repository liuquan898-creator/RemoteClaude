'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../sessions/codex-header.ps1'), 'utf8');
const documentHelpers = fs.readFileSync(path.join(__dirname, '../sessions/codex-document.ps1'), 'utf8');
const probe = fs.readFileSync(path.join(__dirname, '../sessions/codex-probe.ps1'), 'utf8');

test('最小化窗口标题提示只读，不切换、恢复窗口或返回 UIA 控件', () => {
  assert.equal(source.charCodeAt(0), 0xFEFF);
  assert.doesNotMatch(source + probe,
    /DllImport|SetWindowVisualState|ShowWindow|SetForegroundWindow|SendInput|SendKeys|Clipboard|\.SetFocus\(|\.Invoke\(|\.Select\(|\.SetValue\(|TextPattern/i);
  assert.deepEqual(probe.match(/\[Console\]::Out.*/g), ['[Console]::Out.WriteLine([string]$result)']);
});

test('m 前缀隔离最小化提示，只接受同进程唯一顶层文档及一致的专用标题',
  { skip: process.platform !== 'win32' }, (t) => {
    // 替换 UIA 根和进程查询，其余执行生产脚本，包括 stdin 分发与 stdout。
    const helpers = source.slice(source.indexOf('function Get-CodexMinimizedHash'), source.indexOf('if ($MyInvocation'))
      .replaceAll('$ae::FromHandle([IntPtr]$WindowHandle)', '$sim.Root')
      .replaceAll('Get-Process -Id $owner', '$sim.Process')
      .replaceAll('[System.Windows.Automation.TreeWalker]::RawViewWalker', '$sim.Walker')
      .replaceAll('$ae::RootElement', '$sim.Desktop');
    const loop = probe.slice(probe.indexOf('while ('));
    assert.doesNotMatch(helpers + loop, /FromHandle|Get-Process|RawViewWalker|RootElement|FocusedElement/);
    const hash = createHash('sha256').update('测试会话').digest('hex');
    const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
${documentHelpers}
${helpers}
$ct = [System.Windows.Automation.ControlType]
$ae = [System.Windows.Automation.AutomationElement]
function Control($parent, $kind, $class='', $name='') {
    $obj = [PSCustomObject]@{
        Id=[guid]::NewGuid(); Parent=$parent; Children=@()
        Current=@{ Name=$name; ClassName=$class; ControlType=$kind; ProcessId=123; IsEnabled=$true; IsOffscreen=$true }
    }
    if ($parent) { $parent.Children += $obj }
    $obj | Add-Member ScriptMethod Equals { param($other) $this.Id -eq $other.Id } -Force
    $obj | Add-Member ScriptMethod GetCurrentPattern {
        param($pattern)
        if ($pattern -ne [System.Windows.Automation.WindowPattern]::Pattern) { throw 'wrong pattern' }
        return $sim.Window
    }
    $obj | Add-Member ScriptMethod FindAll {
        param($scope, $condition)
        if ($this.Equals($sim.Doc) -and $condition.Value -eq $ct::ToolBar.Id) {
            if ($sim.Case -eq 'changed') { $sim.Doc.Current.Name='新会话' }
            if ($sim.Case -eq 'restored') { $sim.Window.Current.WindowVisualState='Normal' }
            if ($sim.Case -eq 'reused') { $sim.Root.Current.ProcessId=124 }
        }
        $found = @()
        foreach ($child in $this.Children) {
            if ($child.Current.ControlType.Id -eq $condition.Value) { $found += $child }
            if ($scope -eq [System.Windows.Automation.TreeScope]::Descendants) { $found += $child.FindAll($scope,$condition) }
        }
        return ,$found
    }
    return $obj
}
function Check($case, $expected='') {
    $sim=@{ Case=$case; Walker=[PSCustomObject]@{}; Process=@{ Path='C:\WindowsApps\OpenAI.Codex_1_2p2nqsd0c76g0\app\Codex.exe' }
        Window=@{Current=@{WindowVisualState='Minimized'}} }
    $sim.Walker | Add-Member ScriptMethod GetParent { param($node) $node.Parent }
    $sim.Walker | Add-Member ScriptMethod GetFirstChild { param($node) $node.Children[0] }
    $sim.Walker | Add-Member ScriptMethod GetNextSibling {
        param($node)
        $next = $false
        foreach ($child in $node.Parent.Children) {
            if ($next) { return $child }
            if ($child.Equals($node)) { $next = $true }
        }
    }
    $sim.Desktop=Control $null $ct::Pane
    $sim.Root=$root=Control $sim.Desktop $ct::Window 'Chrome_WidgetWin_1' '错误的系统标题'
    $root.Current.NativeWindowHandle=42
    $ancestor=Control $root $ct::Pane
    $pane=Control $ancestor $ct::Pane 'Chrome_RenderWidgetHostHWND'
    $sim.Doc=$doc=Control $pane $ct::Document '' '测试会话'
    if ($case -notin @('doc-only','generic','restored','changed','reused')) {
        $group=Control $doc $ct::Group 'shell-header-controls'
        $bar=Control $group $ct::ToolBar
        $title=Control $bar $ct::Button 'px-conversation-title-inline text-conversation-title conversation-header-control' '测试会话'
    }
    switch ($case) {
        'not-top' { $root.Parent=Control $null $ct::Group }
        'wrong-root' { $root.Current.ClassName='other' }
        'wrong-hwnd' { $root.Current.NativeWindowHandle=43 }
        'wrong-process' { $sim.Process.Path='C:\foo\Codex.exe' }
        'normal' { $sim.Window.Current.WindowVisualState='Normal' }
        'generic' { $doc.Current.Name='ChatGPT' }
        'blank' { $doc.Current.Name=' ' }
        'wrong-pane' { $pane.Current.ClassName='webview' }
        'embedded' { $ancestor.Current.ControlType=$ct::Group }
        'second-doc' { $null=Control $pane $ct::Document '' '测试会话' }
        'second-pane' {
            $browser=Control $root $ct::Pane 'Chrome_RenderWidgetHostHWND'
            $peer=Control $browser $ct::Document '' '另一个文档'
            $root.Current.IsOffscreen=$false
            $root.Current.BoundingRectangle=$doc.Current.BoundingRectangle=[Windows.Rect]::new(0,0,200,100)
            $peer.Current.BoundingRectangle=[Windows.Rect]::new(100,10,100,90)
        }
        'embedded-browser' {
            $browser=Control $doc $ct::Document '' '浏览器标题'
            $webHeader=Control $browser $ct::Group 'shell-header-controls'
            $webBar=Control $webHeader $ct::ToolBar
            $null=Control $webBar $ct::Button $title.Current.ClassName '另一个会话'
        }
        'nested-conflict' {
            $wrapper=Control $bar $ct::Group
            $null=Control $wrapper $ct::Button $title.Current.ClassName '另一个会话'
        }
        'second-title' { $null=Control $bar $ct::Button $title.Current.ClassName '测试会话' }
        'mismatch' { $title.Current.Name='另一个会话' }
        'fake-header' { $group.Current.ClassName='fake-shell-header-controls' }
        'fake-title' { $title.Current.ClassName='px-conversation-title-inline text-conversation-title' }
        'foreign-pane' { $pane.Current.ProcessId=124 }
        'foreign-doc' { $doc.Current.ProcessId=124 }
        'foreign-title' { $title.Current.ProcessId=124 }
        'foreign-bar' { $bar.Current.ProcessId=124 }
    }
    if ($case -eq 'protocol') {
        ${loop}
        return
    }
    if ("$(Get-CodexMinimizedHash 42)" -cne $expected) { throw "$case unexpected hash" }
}
Check 'header' '${hash}'
Check 'doc-only' '${hash}'
Check 'embedded-browser' '${hash}'
foreach ($bad in @('not-top','wrong-root','wrong-hwnd','wrong-process','normal','generic','blank','wrong-pane',
    'embedded','second-doc','second-pane','second-title','nested-conflict','mismatch','fake-header','fake-title','foreign-pane','foreign-doc',
    'foreign-title','foreign-bar','changed','restored','reused')) { Check $bad }
Check 'protocol'
`;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-min-title-'));
    const file = path.join(temp, 'fixture.ps1');
    fs.writeFileSync(file, '\uFEFF' + fixture);
    t.after(() => { fs.unlinkSync(file); fs.rmdirSync(temp); });
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, encoding: 'utf8', timeout: 15000, input: 'm42\n42\np42\nm0\npm42\nmp42\nM42\nm42\n' });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.deepEqual(result.stdout.replace(/\r/g, '').split('\n'), [hash, '', '', '', '', '', '', hash, '']);
  });
