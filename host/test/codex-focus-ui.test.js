'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const source = fs.readFileSync(path.join(__dirname, '../sessions/codex-focus.ps1'), 'utf8');
const documents = fs.readFileSync(path.join(__dirname, '../sessions/codex-document.ps1'), 'utf8');

test('Codex 自动聚焦仅调用一次 UIA SetFocus，不读取文本、不操作键盘鼠标或剪贴板', () => {
  assert.equal(source.match(/\.SetFocus\(/g)?.length, 1);
  assert.doesNotMatch(source + documents, /SendInput|SendKeys|keybd_event|mouse_event|SetCursorPos|Clipboard|\.Invoke\(|\.Select\(|\.SetValue\(|\.Current\.(?:Name|Value)|TextPattern|GetCurrentPattern|ValuePattern\]::ValueProperty/i);
});

test('Codex 聚焦只允许唯一可用的底部输入框，保留问题、弹窗和其他编辑器的焦点',
  { skip: process.platform !== 'win32' }, (t) => {
    // 只加载定位和聚焦逻辑。原生校验、焦点和控件均在内存模拟，不会访问真实窗口。
    const functions = documents + '\n' + source.slice(source.indexOf('function Assert-Window'), source.indexOf('function Get-FocusedControl')) +
      source.slice(source.indexOf('function Test-Composer'), source.indexOf('\ntry {'));
    assert.ok(functions.includes('function Invoke-ComposerFocus'));
    assert.doesNotMatch(functions, /FromHandle|::FocusedElement|DllImport/);
    const fixture = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type -TypeDefinition @'
using System;
public static class CodexFocusGuard {
    public static int IdleMs;
    public static int Checks;
    public static bool IdleFor(uint milliseconds) {
        Checks++;
        return IdleMs >= 0 && (uint)IdleMs >= milliseconds;
    }
    public static bool Ready(IntPtr hwnd, int owner) {
        return hwnd.ToInt64() == 42 && owner == 187;
    }
}
'@
$element=[System.Windows.Automation.AutomationElement]
$ct=[System.Windows.Automation.ControlType]
$walker=[PSCustomObject]@{}
$walker | Add-Member ScriptMethod GetParent {param($node) $node.parent}
$walker | Add-Member ScriptMethod GetFirstChild {param($node) $node.first}
$walker | Add-Member ScriptMethod GetNextSibling {param($node) $node.next}
function Get-FocusedControl { $state.focus }
function New-Control($parent,$kind,$class='') {
    $node=[PSCustomObject]@{
        id=[guid]::NewGuid(); parent=$parent
        Current=@{ ControlType=$kind; ProcessId=187; ClassName=$class; IsEnabled=$true; IsOffscreen=$false;
            IsKeyboardFocusable=$true; IsPassword=$false; HasKeyboardFocus=$false; IsDialog=$false;
            IsReadOnly=$false; BoundingRectangle=@{IsEmpty=$false} }
    }
    $node | Add-Member ScriptMethod Equals { param($other) $this.id -eq $other.id } -Force
    $node | Add-Member ScriptMethod GetCurrentPropertyValue {
        param($prop)
        if ($prop.Id -eq $element::IsDialogProperty.Id) { return $this.Current.IsDialog }
        if ($prop.Id -eq [System.Windows.Automation.ValuePattern]::IsReadOnlyProperty.Id) { return $this.Current.IsReadOnly }
        throw 'unexpected property'
    }
    $node | Add-Member ScriptMethod SetFocus {
        $state.calls++
        if (!$this.Equals($main)) { throw 'wrong target' }
        if ($state.mode -ne 'unconfirmed') {
            $state.focus=$this
            $this.Current.HasKeyboardFocus=$true
        }
    }
    return $node
}
function Check-Focus($mode,$expected,$calls=0) {
    $WindowHandle=42
    $ProcessId=187
    [CodexFocusGuard]::IdleMs=500
    [CodexFocusGuard]::Checks=0
    $root=New-Control $null $ct::Window 'Chrome_WidgetWin_1'
    $root.Current.NativeWindowHandle=42
    $root.Current.ProcessId=187
    $pane=New-Control $root $ct::Pane 'Chrome_RenderWidgetHostHWND'
    $appDoc=New-Control $pane $ct::Document
    $root | Add-Member NoteProperty first $pane
    $pane | Add-Member NoteProperty first $appDoc
    $root.Current.BoundingRectangle=$appDoc.Current.BoundingRectangle=[Windows.Rect]::new(0,0,920,800)
    $scroll=New-Control $appDoc $ct::Group 'scrollContainer-fG6qEo thread-scroll-container'
    $footer=New-Control $scroll $ct::Group 'footer-A8ZvKV'
    $body=New-Control $footer $ct::Group 'flex ComposerLayoutBody-uBBf1A relative'
    $main=New-Control $body $ct::Edit 'ProseMirror'
    $button=New-Control $root $ct::Button
    $other=New-Control $root $ct::Edit 'search'
    $embedded=New-Control $appDoc $ct::Document
    $webScroll=New-Control $embedded $ct::Group 'thread-scroll-container'
    $webEditor=New-Control (New-Control $webScroll $ct::Group 'ComposerLayoutBody') $ct::Edit 'ProseMirror'
    $state=@{ mode=$mode; calls=0; finds=0; focus=$button; nodes=@($other,$main) }
    $root | Add-Member ScriptMethod FindAll {
        $state.finds++
        if ($state.finds -eq 2) {
            switch ($state.mode) {
                'changed' { return @(New-Control $body $ct::Edit 'ProseMirror') }
                'editing-late' { $state.focus=$other }
                'pid-late' { $this.Current.ProcessId=188 }
                'dialog-late' { $state.nodes+=New-Control $root $ct::Window }
            }
        }
        return $state.nodes
    }
    switch ($mode) {
        'already' { $main.Current.HasKeyboardFocus=$true; $state.focus=$main; [CodexFocusGuard]::IdleMs=0 }
        'recent-input' { [CodexFocusGuard]::IdleMs=499 }
        'unknown-input' { [CodexFocusGuard]::IdleMs=-1 }
        'untagged-body' { $body.Current.ClassName='ComposerLayoutBody' }
        'pseudo-class' { $footer.Current.ClassName='has-[.composer-question-open]:foo' }
        'hidden-dialog' {
            $dialog=New-Control $root $ct::Window
            $dialog.Current.IsOffscreen=$true
            $state.nodes+=$dialog
        }
        'editing' { $state.focus=$other }
        'browser' { $state.nodes=@($webEditor) + @($other)*70 + @($main) }
        'browser-only' { $state.nodes=@($webEditor) }
        'browser-focused' { $state.focus=$webEditor }
        'browser-password' { $webEditor.Current.IsPassword=$true; $state.focus=$webEditor }
        'ambiguous-doc' {
            $sibling=New-Control $root $ct::Pane 'Chrome_RenderWidgetHostHWND'
            $siblingDoc=New-Control $sibling $ct::Document
            $siblingDoc.Current.BoundingRectangle=$appDoc.Current.BoundingRectangle
            $pane | Add-Member NoteProperty next $sibling
            $sibling | Add-Member NoteProperty first $siblingDoc
        }
        'editing-child' { $state.focus=New-Control $other $ct::Text }
        'foreign' { $state.focus=New-Control $null $ct::Button }
        'no-focus' { $state.focus=$null }
        'combo' { $state.focus=New-Control $root $ct::ComboBox }
        'dialog' { $state.nodes+=New-Control $root $ct::Window }
        'aria-dialog' {
            $modal=New-Control $root $ct::Group
            $modal.Current.IsDialog=$true
            $state.nodes+=$modal
        }
        'menu' { $state.nodes+=New-Control $root $ct::Menu }
        'question' { $footer.Current.ClassName='relative composer-question-open flex' }
        'question-separate' {
            $question=New-Control $scroll $ct::Group 'composer-question-open'
            $state.nodes+=New-Control $question $ct::Edit 'ProseMirror'
        }
        'moved-pid' { $root.Current.ProcessId=190 }
        'different-hwnd' { $root.Current.NativeWindowHandle=43 }
        'native-block' { $root.Current.ProcessId=193; $ProcessId=193 }
        'hidden-root' { $root.Current.IsOffscreen=$true }
        'disabled-root' { $root.Current.IsEnabled=$false }
        'wrong-class' { $root.Current.ClassName='Other' }
        'disabled' { $main.Current.IsEnabled=$false }
        'nonfocusable' { $main.Current.IsKeyboardFocusable=$false }
        'readonly' { $main.Current.IsReadOnly=$true }
        'password' { $main.Current.IsPassword=$true }
        'empty' { $main.Current.BoundingRectangle.IsEmpty=$true }
        'hidden' { $main.Current.IsOffscreen=$true }
        'ambiguous' { $state.nodes+=New-Control $body $ct::Edit 'ProseMirror' }
        'no-scroll' { $scroll.Current.ClassName='home' }
        'no-body' { $body.Current.ClassName='ComposerLayoutBodyFake' }
        'wrong-editor' { $main.Current.ClassName='ProseMirror-test' }
        'history' { $footer.Current.ClassName='transcriptContent' }
        'no-editor' { $state.nodes=@($other) }
    }
    try { $actual=Invoke-ComposerFocus } catch { $actual=$_.Exception.Message }
    if ($actual -cne $expected -or $state.calls -ne $calls) {
        throw "$mode expected $expected, got $actual ($($state.calls) calls)"
    }
    $expectedChecks=if ($calls -or $mode -in @('recent-input','unknown-input')) { 1 } else { 0 }
    if ([CodexFocusGuard]::Checks -ne $expectedChecks) { throw "$mode checked idle time at wrong stage" }
}
foreach ($mode in @('ok','untagged-body','pseudo-class','hidden-dialog','browser')) { Check-Focus $mode 'focused' 1 }
Check-Focus 'already' 'already-focused'
Check-Focus 'unconfirmed' 'unavailable' 1
foreach ($mode in @('recent-input','unknown-input','editing','editing-child','foreign','no-focus','combo','dialog','aria-dialog','menu','question',
    'question-separate','moved-pid','different-hwnd','native-block','hidden-root','disabled-root','wrong-class',
    'disabled','nonfocusable','readonly','password','empty','changed','editing-late','pid-late','dialog-late',
    'browser-focused','browser-password','ambiguous-doc')) {
    Check-Focus $mode 'blocked'
}
foreach ($mode in @('hidden','ambiguous','no-scroll','no-body','wrong-editor','history','no-editor','browser-only')) {
    Check-Focus $mode 'not-found'
}
Write-Output 'passed'
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-uia-focus-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, 'fixture.ps1');
    fs.writeFileSync(file, '\uFEFF' + functions + fixture);
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stdout.trim(), 'passed');
  });
