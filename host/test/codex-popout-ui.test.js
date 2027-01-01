'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../sessions/codex-popout.ps1'), 'utf8').replace(/\r\n/g, '\n');
const header = fs.readFileSync(path.join(__dirname, '../sessions/codex-header.ps1'), 'utf8');
const documentHelpers = fs.readFileSync(path.join(__dirname, '../sessions/codex-document.ps1'), 'utf8');

test('Codex 独立窗口脚本只使用 UIA，不用鼠标、键盘、剪贴板或输出窗口内容', () => {
  assert.equal(source.charCodeAt(0), 0xFEFF, 'Windows PowerShell 5.1 需要 BOM 读取中文控件名');
  assert.doesNotMatch(source, /SendInput|SendKeys|keybd_event|mouse_event|SetCursorPos|Clipboard|\.SetFocus\(|\.Select\(|\.SetValue\(|TextPattern|Invoke-Expression/i);
  assert.deepEqual(source.match(/\[Console\].*/g), [
    "[Console]::Out.WriteLine('ok')", "[Console]::Out.WriteLine('unavailable')",
  ]);
});

test('Codex 仅在前台窗口、标题和动作均匹配时弹出，菜单或本机输入变化时停止',
  { skip: process.platform !== 'win32' }, (t) => {
    // 只运行内存中的模拟控件。替换窗口、进程和原生前台查询，保留原有标题识别和哈希计算。
    const helpers = header.slice(header.indexOf('function Get-CodexTitleHash'), header.indexOf('if ($MyInvocation'))
      .replace('$ae::FromHandle([IntPtr]$WindowHandle)', '$sim.Window')
      .replace('Get-Process -Id $owner', '$sim.Process')
      .replace('[System.Windows.Automation.TreeWalker]::RawViewWalker', '$sim.Walker');
    const start = source.indexOf('    $ae = [System.Windows.Automation.AutomationElement]');
    const end = source.indexOf('    Invoke-Popout\n');
    assert.ok(start > 0 && end > start);
    const functions = source.slice(source.indexOf('$ErrorActionPreference'), source.indexOf('\ntry {')) + source.slice(start, end);
    assert.ok(functions.includes('function Invoke-Popout'));
    assert.doesNotMatch(helpers + functions, /FromHandle|Get-Process|RawViewWalker|DllImport/);
    const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type -TypeDefinition @'
using System;
public static class CodexPopoutGuard {
    public static bool Active;
    public static bool Ready(IntPtr hwnd, int owner) {
        return Active && hwnd.ToInt64() == 42 && owner == 123;
    }
}
'@
${documentHelpers}
${helpers}
${functions}

function New-Control($kind, $name='', $class='') {
    $node = [PSCustomObject]@{
        Id=[guid]::NewGuid()
        Current=@{ Name=$name; ProcessId=123; ClassName=$class; ControlType=$kind
            IsEnabled=$true; IsOffscreen=$false; BoundingRectangle=[Windows.Rect]::new(0, 0, 100, 100) }
        Children=@(); Parent=$null
    }
    $node | Add-Member ScriptMethod Equals { param($other) $this.Id -eq $other.Id } -Force
    $node | Add-Member ScriptMethod FindAll {
        param($scope, $condition)
        if ($condition -eq $overlayCondition) { return $sim.Overlays }
        if ($this.Equals($sim.Doc)) {
            $sim.Reads++
            if ($sim.Reads -eq 2) {
                switch ($sim.Mode) {
                    'changed' { $sim.Title.Current.Name = 'different' }
                    'foreground' { [CodexPopoutGuard]::Active = $false }
                    'replaced' {
                        $new = New-Control $ct::Button 'Pop out chat'
                        $new.Parent = $sim.Bar
                        $sim.Bar.Children = @($sim.Title, $new)
                    }
                }
            }
            return ,@($sim.Bar)
        }
        return $this.Children
    }
    $node | Add-Member ScriptMethod GetCurrentPropertyValue { $false }
    $node | Add-Member ScriptMethod GetCurrentPattern {
        param($type)
        if ($type -eq [System.Windows.Automation.ExpandCollapsePattern]::Pattern) {
            if ($this.Equals($sim.Title)) {
                if ($sim.Mode.StartsWith('nested-')) { return $sim.Toggle }
                return [PSCustomObject]@{Current=@{ExpandCollapseState='LeafNode'}}
            }
            if ($this.Equals($sim.OpenAs)) { return $sim.SubToggle }
            if (!$this.Equals($sim.Button)) { throw 'wrong opener' }
            return $sim.Toggle
        }
        return $this
    }
    $node | Add-Member ScriptMethod Invoke {
        if ($this.Equals($sim.Button)) { $sim.Trace += 'B' }
        elseif ($this.Equals($sim.Item)) { $sim.Trace += 'I' }
        else { $sim.Trace += 'X' }
    }
    return $node
}
function Check-Action($mode,$expected='',$expectSuccess=$false) {
    $CheckOnly = $mode -eq 'nested-inspect'
    $WindowHandle = 42
    $ProcessId = 123
    $ExpectedTitleHash = '${createHash('sha256').update('当前会话').digest('hex')}'
    [CodexPopoutGuard]::Active = $true
    $w = New-Control $ct::Window '' 'Chrome_WidgetWin_1'
    $w.Current.NativeWindowHandle = 42
    $title = New-Control $ct::Button '当前会话' 'px-conversation-title-inline text-conversation-title conversation-header-control'
    $bar = New-Control $ct::ToolBar '聊天工具栏'
    $button = New-Control $ct::Button 'Pop out chat'
    $bar.Children = @($title, $button)
    $pane = New-Control $ct::Pane '' 'Chrome_RenderWidgetHostHWND'
    $doc = New-Control $ct::Document '当前会话'
    $w.Children = @($pane)
    $pane.Parent = $w
    $pane.Children = @($doc)
    $doc.Parent = $pane
    $menu = New-Control $ct::Menu
    $item = New-Control $ct::MenuItem 'Open in new window'
    $menu.Children = @($item, (New-Control $ct::MenuItem 'Rename'))
    $script:sim = @{
        Window=$w; Doc=$doc; Bar=$bar; Title=$title; Button=$button; Menu=$menu; Item=$item; Mode=$mode
        Reads=0; Trace=''; Overlays=@(); Walker=[PSCustomObject]@{}
        Process=@{Path='C:\WindowsApps\OpenAI.Codex_1_2p2nqsd0c76g0\app\ChatGPT.exe'}
        Header=(New-Control $ct::Group '' 'shell-header-controls')
        Toggle=[PSCustomObject]@{Current=@{ExpandCollapseState='Collapsed'}}
    }
    $bar.Parent = $sim.Header
    $sim.Header.Parent = $doc
    $menu.Parent = $doc
    $sim.Walker | Add-Member ScriptMethod GetParent { param($node) $node.Parent }
    $sim.Walker | Add-Member ScriptMethod GetFirstChild { param($node) $node.Children[0] }
    $sim.Walker | Add-Member ScriptMethod GetNextSibling { return $null }
    $sim.Toggle | Add-Member ScriptMethod Expand {
        $sim.Trace += 'E'
        $this.Current.ExpandCollapseState = 'Expanded'
        $sim.Overlays = @($sim.Menu)
        if ($sim.Mode -eq 'menu-input') { [CodexPopoutGuard]::Active = $false }
        if ($sim.Mode -eq 'menu-changed') { $sim.Title.Current.Name = 'changed' }
    }
    $sim.Toggle | Add-Member ScriptMethod Collapse { $sim.Trace += 'C' }
    if ($mode.StartsWith('menu-')) { $button.Current.Name = 'Chat options' }
    if ($mode.StartsWith('nested-')) {
        $bar.Children = @($title, (New-Control $ct::Button '分享'))
        $sim.OpenAs = New-Control $ct::MenuItem '打开方式'
        $menu.Children = @($sim.OpenAs)
        $sim.SubMenu = New-Control $ct::Menu
        $sim.SubMenu.Parent = $doc
        $item.Current.Name = '新窗口'
        $sim.SubMenu.Children = @($item)
        $sim.SubToggle = [PSCustomObject]@{Current=@{ExpandCollapseState='Collapsed'}}
        $sim.SubToggle | Add-Member ScriptMethod Expand {
            $this.Current.ExpandCollapseState='Expanded'
            $sim.Trace += 'S'
            $sim.Overlays += $sim.SubMenu
            if ($sim.Mode -eq 'nested-lost') { $sim.Overlays=@($sim.SubMenu) }
        }
        $sim.SubToggle | Add-Member ScriptMethod Collapse { $sim.Trace += 'R' }
    }
    switch ($mode) {
        'nested-en' { $sim.OpenAs.Current.Name = 'Open in'; $item.Current.Name = 'New window' }
        'nested-other' { $sim.OpenAs.Current.Name = '其他菜单' }
        'nested-missing' { $item.Current.Name = '新标签页' }
        'nested-duplicate' { $sim.SubMenu.Children += (New-Control $ct::MenuItem '新窗口') }
        'chinese' { $button.Current.Name = '弹出聊天' }
        'title-action' {
            $title.Current.Name = 'Pop out chat'
            $ExpectedTitleHash = Get-CodexTitleHash $title.Current.Name
            $bar.Children = @($title)
        }
        'title-duplicate' { $bar.Children += (New-Control $ct::Button '当前会话' $title.Current.ClassName) }
        'bad-hash' { $ExpectedTitleHash = 'a' * 64 }
        'bad-owner' { $sim.Process.Path = 'C:\other\ChatGPT.exe' }
        'bad-pid' { $w.Current.ProcessId = 124 }
        'bad-hwnd' { $w.Current.NativeWindowHandle = 47 }
        'foreign' { $button.Current.ProcessId = 124 }
        'hidden' { $button.Current.IsOffscreen = $true }
        'disabled' { $button.Current.IsEnabled = $false }
        'outside' { $button.Current.BoundingRectangle=[Windows.Rect]::new(200, 200, 20, 20) }
        'duplicate' { $bar.Children += (New-Control $ct::Button 'Pop out chat') }
        'substring' { $button.Current.Name = 'Do not Pop out chat' }
        'unknown' { $button.Current.Name = 'More' }
        'dialog' { $sim.Overlays = @((New-Control $ct::Window)) }
        'existing-menu' { $sim.Overlays = @($menu) }
        'menu-chinese' { $button.Current.Name = '聊天选项'; $item.Current.Name = '在新窗口中打开' }
        'menu-duplicate' { $menu.Children += (New-Control $ct::MenuItem 'Open in new window') }
        'menu-missing' { $item.Current.Name = 'Rename' }
        'menu-disabled' { $item.Current.IsEnabled = $false }
        'menu-in-frame' {
            $frame = New-Control $ct::Document '当前会话'
            $frame.Parent = $doc
            $menu.Parent = $frame
        }
    }
    foreach ($container in @($bar, $menu, $sim.SubMenu)) {
        foreach ($child in $container.Children) { $child.Parent = $container }
    }
    try { Invoke-Popout; $ok = $true } catch {
        if ($expectSuccess -or $_.Exception.Message -ne 'unavailable') { throw }
        $ok = $false
    }
    if ($ok -ne $expectSuccess -or $sim.Trace -cne $expected) {
        throw "$mode success=$ok actions=$($sim.Trace), expected success=$expectSuccess actions=$expected"
    }
}
Check-Action 'direct' 'B' $true
Check-Action 'chinese' 'B' $true
Check-Action 'menu-ok' 'EI' $true
Check-Action 'menu-chinese' 'EI' $true
Check-Action 'nested-zh' 'ESI' $true
Check-Action 'nested-en' 'ESI' $true
Check-Action 'nested-inspect' 'ESRC' $true
Check-Action 'nested-other' 'EC'
Check-Action 'nested-duplicate' 'ESRC'
Check-Action 'nested-missing' 'ESRC'
Check-Action 'nested-lost' 'ES'
Check-Action 'menu-in-frame' 'E'
foreach ($mode in @('menu-duplicate','menu-missing','menu-disabled')) { Check-Action $mode 'EC' }
foreach ($mode in @('menu-input','menu-changed')) { Check-Action $mode 'E' }
foreach ($mode in @('changed','foreground','replaced','title-action','title-duplicate','bad-hash','bad-owner',
    'bad-pid','bad-hwnd','foreign','hidden','disabled','outside','duplicate','substring','unknown','dialog','existing-menu')) {
    Check-Action $mode
}
Write-Output 'passed'
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-popout-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, 'fixture.ps1');
    fs.writeFileSync(file, '\uFEFF' + fixture);
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stdout.trim(), 'passed');
  });
