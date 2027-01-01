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
const hash = (name) => createHash('sha256').update(name).digest('hex');

for (const [mode, name] of [
  ['preview', 'Codex 图片预览仅在显式允许时核对文档标题，真实聊天页头优先'],
  ['panel', 'Codex 分屏及全宽工作区只识别应用页头和外层文档，w 和 p 可识别遮挡，普通输入仍要求真实页头'],
]) {
  test(name, { skip: process.platform !== 'win32' }, (t) => {
    assert.equal(source.charCodeAt(0), 0xFEFF, 'Windows PowerShell 5.1 需要 BOM 读取中文控件名');
    const helpers = source.slice(source.indexOf('function Get-CodexTitleHash'), source.indexOf('if ($MyInvocation'))
      .replace('$ae::FromHandle([IntPtr]$WindowHandle)', '$sim.Window')
      .replace('Get-Process -Id $owner', '$sim.Process')
      .replace('[System.Windows.Automation.TreeWalker]::RawViewWalker', '$sim.Walker');
    assert.doesNotMatch(helpers, /FromHandle|Get-Process|RawViewWalker|RootElement|FocusedElement|DllImport/);
    const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
${documentHelpers}
${helpers}
$ct = [System.Windows.Automation.ControlType]
$ae = [System.Windows.Automation.AutomationElement]
$sim = @{ Walker=[PSCustomObject]@{}; Process=@{Path='C:\WindowsApps\OpenAI.Codex_1_2p2nqsd0c76g0\app\ChatGPT.exe'} }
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
        $names = $condition -is [System.Windows.Automation.OrCondition]
        if ($names) {
            $labels = $condition.GetConditions().Value
            if ($sim.Case -eq 'panel-change' -and $this.Equals($sim.Doc)) { $this.Current.Name='另一会话' }
        }
        foreach ($child in $this.Children) {
            if ($names) {
                if ($child.Current.Name -cin $labels) { $found += $child }
            } else {
                $value = if ($condition.Property.Id -eq $ae::IsDialogProperty.Id) { $child.Current.IsDialog }
                     elseif ($condition.Property.Id -eq $ae::ControlTypeProperty.Id) { $child.Current.ControlType.Id }
                     else { throw 'unexpected UIA property' }
                if ($value -eq $condition.Value) { $found += $child }
            }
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
        'embedded-browser' {
            $browser = New-Control $doc $ct::Document '浏览器标题'
            $fake = New-Control $browser $ct::Group '图片预览'
            $fake.Current.IsDialog = $true
            $null = New-Control $fake $ct::Button '关闭图片预览'
        }
        'web-dialog-only' {
            $browser = New-Control $doc $ct::Document '浏览器标题'
            $dialog.Parent = $browser
        }
        'web-close-only' {
            $browser = New-Control $dialog $ct::Document '浏览器标题'
            $close.Parent = $browser
        }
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
            $bar = New-Control $group $ct::ToolBar '聊天工具栏'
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
if ('${mode}' -eq 'preview') {
foreach ($mode in @('zh','zh-alt','en','viewer-zh','viewer-en','embedded-browser')) { Check-Preview $mode '${hash('当前会话')}' }
Check-Preview 'header' '${hash('真实页头')}' '${hash('真实页头')}'
foreach ($mode in @('two-docs','two-dialogs','two-close','two-headers','embedded','web-dialog-only','web-close-only','wrong-pane','foreign-pane','blank',
    'other','nonmodal','generic-close','changed','viewer-small','viewer-class','viewer-title','viewer-duplicate')) { Check-Preview $mode }
foreach ($part in @('doc','dialog','close')) {
    foreach ($bad in @('hidden','foreign','disabled','outside')) { Check-Preview "$part-$bad" }
}
Write-Output 'passed'
return
}

function Add-Title($parent, $name) {
    $bar = New-Control $parent $ct::ToolBar '聊天工具栏'
    $wrapper = New-Control $bar $ct::Group
    return New-Control $wrapper $ct::Button $name 'px-conversation-title-inline text-conversation-title conversation-header-control'
}
function Check-Panel($case, $window='', $strict='') {
    $sim.Case = $case
    $sim.Window = $w = New-Control $null $ct::Window '无效系统标题' 'Chrome_WidgetWin_1'
    $w.Current.NativeWindowHandle = 42
    $pane = New-Control $w $ct::Pane '' 'Chrome_RenderWidgetHostHWND'
    $sim.Doc = $doc = New-Control $pane $ct::Document '当前会话'
    $header = New-Control $doc $ct::Group '' 'shell-header-controls'
    $bar = New-Control $header $ct::ToolBar
    $toggle = New-Control $bar $ct::Button '隐藏标签页' 'button-toolbar'
    $iframe = New-Control $doc $ct::Document '内嵌页面'
    $inner = New-Control $iframe $ct::Group '' 'shell-header-controls'
    $null = Add-Title $inner '内嵌页面伪造标题'
    $null = New-Control $inner $ct::Button '隐藏标签页' 'button-toolbar'
    $sibling = New-Control $w $ct::Pane '' 'Chrome_RenderWidgetHostHWND'
    $web = New-Control $sibling $ct::Document '内置浏览器'
    $web.Current.BoundingRectangle = [Windows.Rect]::new(40,10,60,90)
    $other = New-Control $web $ct::Group '' 'shell-header-controls'
    $null = Add-Title $other '右侧网页伪造标题'
    switch ($case) {
        'split' {
            $group = $header
            for ($i = 0; $i -lt 10; $i++) { $group = New-Control $group $ct::Group }
            $title = Add-Title $group '当前会话'
        }
        'duplicate' {
            $null = Add-Title $header '当前会话'
            $null = Add-Title $header '其他会话'
        }
        'full' { $toggle.Current.Name = '退出全屏视图' }
        'panel-title' {
            $right = Add-Title $header '浏览器标签名'
            $right.Parent.Parent.Current.Name = '浏览器工具栏'
        }
        'floating' { $toggle.Current.Name = '关闭面板' }
        'en' { $toggle.Current.Name = 'Enter split view' }
        'traditional' { $toggle.Current.Name = '隱藏分頁' }
        'ambiguous' { $web.Current.BoundingRectangle = $doc.Current.BoundingRectangle }
        'modal' { (New-Control $doc $ct::Window '自定义对话框').Current.IsDialog=$true }
        'fake' { $toggle.Current.ClassName = 'fake-button-toolbar' }
        'foreign' { $bar.Current.ProcessId = 456 }
        'inactive' { $toggle.Current.Name = '显示标签页' }
        'outside' { $toggle.Current.BoundingRectangle = [Windows.Rect]::new(200,0,20,20) }
        'hidden' { $toggle.Current.IsOffscreen = $true }
        'disabled' { $toggle.Current.IsEnabled = $false }
        'generic' { $doc.Current.Name = 'ChatGPT' }
        'wrong-group' { $header.Current.ClassName = 'fake-shell-header-controls' }
        'protocol' {
            ${probe.slice(probe.indexOf('while ('))}
            return
        }
    }
    if ([string](Get-CodexHeaderHash 42) -cne $strict) { throw "$case strict" }
    foreach ($preview in @($false,$true)) {
        $doc.Current.Name = if ($case -eq 'generic') { 'ChatGPT' } else { '当前会话' }
        $result = Find-CodexHeader 42 -AllowPanel -AllowPreview:$preview
        if ([string]$result.Hash -cne $window) { throw "$case window (preview=$preview)" }
        if ($strict -and (!$result.Title.Equals($title) -or !$result.Document.Equals($doc))) { throw "$case control" }
        if (!$strict -and ($result.Title -or $result.Bar -or $result.Root)) { throw "$case unsafe control" }
    }
}
Check-Panel 'split' '${hash('当前会话')}' '${hash('当前会话')}'
foreach ($case in @('full','floating','en','traditional','panel-title')) { Check-Panel $case '${hash('当前会话')}' }
foreach ($case in @('duplicate','ambiguous','panel-change','modal','fake','foreign','inactive','outside',
    'hidden','disabled','generic','wrong-group')) { Check-Panel $case }
Check-Panel 'protocol'
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-preview-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, 'fixture.ps1');
    fs.writeFileSync(file, '\uFEFF' + fixture);
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, encoding: 'utf8', timeout: 15000, input: '42\nw42\np42\nw0\nwp42\nW42\n42\n' });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    if (mode === 'preview') assert.equal(result.stdout.trim(), 'passed');
    else assert.deepEqual(result.stdout.replace(/\r/g, '').split('\n'),
      ['', hash('当前会话'), hash('当前会话'), '', '', '', '', '']);
  });
}
