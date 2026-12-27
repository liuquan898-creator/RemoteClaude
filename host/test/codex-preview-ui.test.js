'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../sessions/codex-header.ps1'), 'utf8');
const hash = (name) => createHash('sha256').update(name).digest('hex');

test('Codex 图片预览仅在显式允许时核对文档标题，真实聊天页头优先',
  { skip: process.platform !== 'win32' }, (t) => {
    assert.equal(source.charCodeAt(0), 0xFEFF, 'Windows PowerShell 5.1 需要 BOM 读取中文控件名');
    const helpers = source.slice(source.indexOf('function Get-CodexTitleHash'), source.indexOf('if ($MyInvocation'))
      .replace('$ae::FromHandle([IntPtr]$WindowHandle)', '$sim.Window')
      .replace('Get-Process -Id $owner', '$sim.Process')
      .replace('[System.Windows.Automation.TreeWalker]::RawViewWalker', '$sim.Walker');
    assert.doesNotMatch(helpers, /FromHandle|Get-Process|RawViewWalker|RootElement|FocusedElement|DllImport/);
    const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
${helpers}
$ct = [System.Windows.Automation.ControlType]
$ae = [System.Windows.Automation.AutomationElement]
$sim = @{ Walker=[PSCustomObject]@{}; Process=@{Path='C:\WindowsApps\OpenAI.Codex_1_2p2nqsd0c76g0\app\ChatGPT.exe'} }
$sim.Walker | Add-Member ScriptMethod GetParent { param($node) $node.Parent }

# 按真实 PropertyCondition 和 TreeScope 查找内存控件，保留单元素集合。
function New-Control($parent, $kind, $name='', $class='') {
    $node = [PSCustomObject]@{
        Id=[guid]::NewGuid(); Parent=$parent; Children=@()
        Current=@{ Name=$name; ClassName=$class; ControlType=$kind; ProcessId=123
            IsEnabled=$true; IsDialog=$false; IsOffscreen=$false; BoundingRectangle=[Windows.Rect]::new(0,0,100,100) }
    }
    if ($parent) { $parent.Children += $node }
    $node | Add-Member ScriptMethod Equals { param($other) $this.Id -eq $other.Id } -Force
    $node | Add-Member ScriptMethod FindAll {
        param($scope, $condition)
        if ($this.Current.IsDialog -and $sim.Case -eq 'changed' -and
            $condition.Property.Id -eq $ae::ControlTypeProperty.Id -and $condition.Value -eq $ct::Button.Id) {
            $sim.Doc.Current.Name='另一会话'
        }
        $found = @()
        foreach ($child in $this.Children) {
            $value = if ($condition.Property.Id -eq $ae::IsDialogProperty.Id) { $child.Current.IsDialog }
                     elseif ($condition.Property.Id -eq $ae::ControlTypeProperty.Id) { $child.Current.ControlType.Id }
                     else { throw 'unexpected UIA property' }
            if ($value -eq $condition.Value) { $found += $child }
            if ($scope -eq [System.Windows.Automation.TreeScope]::Descendants) { $found += $child.FindAll($scope,$condition) }
        }
        return ,$found
    }
    return $node
}
function Check-Preview($case, $expected='', $normal='') {
    $sim.Case = $case
    $sim.Window = $w = New-Control $null $ct::Window '窗口标题' 'Chrome_WidgetWin_1'
    $w.Current.NativeWindowHandle = 42
    $parent = if ($case -eq 'embedded') { New-Control $w $ct::Group } else { $w }
    $pane = New-Control $parent $ct::Pane '' 'Chrome_RenderWidgetHostHWND'
    $sim.Doc = $doc = New-Control $pane $ct::Document '当前会话'
    $dialog = New-Control $doc $ct::Group '图片预览'
    $dialog.Current.IsDialog = $true
    $close = New-Control $dialog $ct::Button '关闭图片预览'
    $null = New-Control $dialog $ct::Button '缩放'
    if ($case.StartsWith('viewer-')) {
        $dialog.Current.ControlType = $ct::Window
        $dialog.Current.ClassName = 'codex-dialog z-50 fixed inset-0 flex h-full w-full'
        $close.Current.Name = '关闭查看器'
    }
    switch ($case) {
        'viewer-en' { $dialog.Current.Name='Image preview'; $close.Current.Name='Close viewer' }
        'viewer-small' { $dialog.Current.BoundingRectangle=[Windows.Rect]::new(0,0,60,60) }
        'viewer-class' { $dialog.Current.ClassName='other-codex-dialog' }
        'viewer-title' { $dialog.Current.Name='文件预览' }
        'viewer-duplicate' { $null = New-Control $dialog $ct::Button '关闭图片预览' }
        'en' { $dialog.Current.Name='Image preview'; $close.Current.Name='Close image preview' }
        'zh-alt' { $dialog.Current.Name='图像预览'; $close.Current.Name='关闭图像预览' }
        'two-docs' { $null = New-Control $pane $ct::Document '当前会话' }
        'two-dialogs' { (New-Control $doc $ct::Group '图片预览').Current.IsDialog=$true }
        'two-close' { $null = New-Control $dialog $ct::Button '关闭图片预览' }
        'wrong-pane' { $pane.Current.ClassName='webview' }
        'foreign-pane' { $pane.Current.ProcessId=124 }
        'blank' { $doc.Current.Name=' ' }
        'other' { $dialog.Current.Name='授权确认' }
        'nonmodal' { $dialog.Current.IsDialog=$false }
        'generic-close' { $close.Current.Name='Close' }
        { $_ -in @('header','two-headers') } {
            $group = New-Control $doc $ct::Group '' 'shell-header-controls'
            $bar = New-Control $group $ct::ToolBar
            $title = New-Control $bar $ct::Button '真实页头' 'px-conversation-title-inline text-conversation-title conversation-header-control'
            if ($case -eq 'two-headers') { $null = New-Control $bar $ct::Button '另一页头' $title.Current.ClassName }
        }
    }
    foreach ($key in @('doc','dialog','close')) {
        $c = (Get-Variable $key -ValueOnly).Current
        if ($case -eq "$key-hidden") { $c.IsOffscreen=$true }
        if ($case -eq "$key-foreign") { $c.ProcessId=124 }
        if ($case -eq "$key-disabled") { $c.IsEnabled=$false }
        if ($case -eq "$key-outside") { $c.BoundingRectangle=[Windows.Rect]::new(200,200,20,20) }
    }
    if ([string](Get-CodexHeaderHash 42) -cne $normal) { throw "$case default" }
    if ([string](Get-CodexHeaderHash 42 -AllowPreview) -cne $expected) { throw "$case AllowPreview" }
    if ($expected -and (Get-CodexPreviewHash $w $sim.Walker) -cne '${hash('当前会话')}') { throw "$case preview" }
}
foreach ($mode in @('zh','zh-alt','en','viewer-zh','viewer-en')) { Check-Preview $mode '${hash('当前会话')}' }
Check-Preview 'header' '${hash('真实页头')}' '${hash('真实页头')}'
foreach ($mode in @('two-docs','two-dialogs','two-close','two-headers','embedded','wrong-pane','foreign-pane','blank',
    'other','nonmodal','generic-close','changed','viewer-small','viewer-class','viewer-title','viewer-duplicate')) { Check-Preview $mode }
foreach ($part in @('doc','dialog','close')) {
    foreach ($bad in @('hidden','foreign','disabled','outside')) { Check-Preview "$part-$bad" }
}
Write-Output 'passed'
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-preview-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, 'fixture.ps1');
    fs.writeFileSync(file, '\uFEFF' + fixture);
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stdout.trim(), 'passed');
  });
