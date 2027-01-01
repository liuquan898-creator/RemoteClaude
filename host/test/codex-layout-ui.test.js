'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const documents = fs.readFileSync(path.join(__dirname, '../sessions/codex-document.ps1'), 'utf8');
const layout = fs.readFileSync(path.join(__dirname, '../sessions/codex-layout.ps1'), 'utf8');

test('Codex 文档归属和画面定位只读取结构和边界', () => {
  assert.doesNotMatch(documents + layout,
    /\.(?:Name|Value)\b|GetCurrentPattern|GetCurrentPropertyValue|\.SetFocus\(|\.Invoke\(|SendInput|Clipboard|DllImport/i);
});

test('主聊天画面排除右侧浏览器、文档和输出窗，同级宿主或聊天区域有歧义时不裁剪',
  { skip: process.platform !== 'win32' }, (t) => {
    const functions = documents + '\n' + layout.slice(layout.indexOf('function Get-ChatBounds'), layout.indexOf('while ($true)'));
    assert.doesNotMatch(functions, /FromHandle|RootElement|FocusedElement/);
    const fixture = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$ct=[System.Windows.Automation.ControlType]
$walker=[PSCustomObject]@{}
$walker | Add-Member ScriptMethod GetParent { param($node) $node.parent }
$walker | Add-Member ScriptMethod GetFirstChild {
    param($node)
    if ($node.Current.ControlType -eq $ct::Document) { throw 'renderer content must not be walked' }
    $node.first
}
$walker | Add-Member ScriptMethod GetNextSibling { param($node) $node.next }
function Control($parent,$kind,$class='',$rect=$null) {
    $node=[PSCustomObject]@{ id=[guid]::NewGuid(); parent=$parent; first=$null; next=$null
        Current=@{ ControlType=$kind; ClassName=$class; ProcessId=177; IsOffscreen=$false
            IsEnabled=$true; BoundingRectangle=$rect } }
    $node | Add-Member ScriptMethod Equals { param($other) $this.id -eq $other.id } -Force
    if ($parent) { $node.next=$parent.first; $parent.first=$node }
    $node
}
function Editor($parent,[int]$x) {
    $scroll=Control $parent $ct::Group 'flex thread-scroll-container' ([Windows.Rect]::new($x,70,400,800))
    $body=Control $scroll $ct::Group 'ComposerLayoutBody-x' ([Windows.Rect]::new($x+30,730,340,110))
    Control $body $ct::Edit 'ProseMirror'
}
$WindowHandle=71
$root=Control $null $ct::Window 'Chrome_WidgetWin_1' ([Windows.Rect]::new(-980,40,900,864))
$root.Current.NativeWindowHandle=$WindowHandle
$pane=$root
for ($i=0;$i -lt 6;$i++) { $pane=Control $pane $ct::Pane }
$hostPane=Control $pane $ct::Pane 'Chrome_RenderWidgetHostHWND'
$app=Control $hostPane $ct::Document '' ([Windows.Rect]::new(-980,40,901,864))
$editor=Editor $app -960
$inner=Control $app $ct::Document
$fake=Editor $inner -520
$panelPane=Control $root $ct::Pane 'Chrome_RenderWidgetHostHWND'
$panel=Control $panelPane $ct::Document '' ([Windows.Rect]::new(-546,70,460,812))
$web=Editor $panel -520
$app | Add-Member ScriptMethod FindAll { $edits }
function Check($case, $expected='') {
    $actual=(Get-ChatBounds $root) -join ','
    if ($actual -ne $expected) { throw "$case, got $actual" }
}
$chat='-930,-590,-960,70,-560,870,-980,40,900,864'
$edits=@($fake,$editor)
Check 'nested and native sibling' $chat
if (Test-CodexDocumentChild $web $app $walker) { throw 'wrong native host' }
$edits=@($fake)
Check 'nested only'
$edits=@($editor,(Editor $app -520))
Check 'two possible chats'
$edits=@($editor)
$editor.parent.Current.ProcessId=178
Check 'reparented'
$editor.parent.Current.ProcessId=177
$panel.Current.BoundingRectangle=$app.Current.BoundingRectangle
Check 'two full documents'
$hostPane.Current.ProcessId=178
$panel.Current.BoundingRectangle=[Windows.Rect]::new(-546,70,460,812)
Check 'main renderer not owned'
$hostPane.Current.ProcessId=177
$panelPane.first=$null
Check 'no panel' $chat
$hostPane.Current.ClassName='not a renderer'
Check 'unknown pane'
Write-Output 'passed'
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-uia-layout-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, 'fixture.ps1');
    fs.writeFileSync(file, '\uFEFF' + functions + fixture);
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stdout.trim(), 'passed');
  });
