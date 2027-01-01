'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

test('Codex 问题卡片：逐字核对含行内代码的完整题干、单选与多行自填输入',
  { skip: process.platform !== 'win32' }, (t) => {
    const src = fs.readFileSync(path.join(__dirname, '../sessions/codex-question.ps1'), 'utf8');
    // 仅导入匹配与提交函数，不接入真实窗口、句柄和控件。
    const read = fs.readFileSync(path.join(__dirname, '../sessions/codex-document.ps1'), 'utf8') + '\n' +
      src.slice(src.indexOf('function Get-Label'), src.indexOf('function Submit-Card'));
    const submit = src.slice(src.indexOf('function Submit-Card'), src.indexOf('function Invoke-Question'));
    assert.ok(read.includes('function Read-Card'));
    assert.doesNotMatch(read, /\.SetValue\(|\.Invoke\(|\.Select\(/);
    assert.doesNotMatch(read + submit, /FromHandle|SendInput|Clipboard|SendKeys/i);
    const fixture = String.raw`
$ErrorActionPreference = 'Stop'
function Assert-Foreground { if ($proof.lost) { throw 'codex-unavailable' } }
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$element = [System.Windows.Automation.AutomationElement]
$ct = [System.Windows.Automation.ControlType]
$scope = [System.Windows.Automation.TreeScope]::Descendants
$headerNames = @('Question','问题')
$page = 1
$pageCount = 1
$nextNames = @('Next')
$walker = [PSCustomObject]@{}
function Get-Siblings($parent) {
    if ($parent.Equals($card)) { return @($header,$close) + $titleBlocks + @($group,$edit,$send,$skip) }
    return $parent.parts
}
$walker | Add-Member ScriptMethod GetFirstChild { param($parent) @(Get-Siblings $parent)[0] }
$walker | Add-Member ScriptMethod GetNextSibling {
    param($node)
    $siblings=@(Get-Siblings $node.parent)
    for ($i=0; $i -lt $siblings.Count; $i++) {
        if ($node.Equals($siblings[$i])) { return $siblings[$i+1] }
    }
}
$walker | Add-Member ScriptMethod GetParent {
    param($node)
    if ($proof.sends -and $node.Equals($card)) {
        $proof.polls++
        if ($proof.mode -ne 'changed-after-send' -or $proof.polls -eq 1) { return }
    }
    $node.parent
}
function New-Node($parent, $kind, $name = '', $class = '') {
    $n = [PSCustomObject]@{ parent=$parent; id=[guid]::NewGuid()
        Current=@{ControlType=$kind; ProcessId=17; Name=$name; ClassName=$class; IsOffscreen=$false; IsEnabled=$true} }
    $n | Add-Member ScriptMethod Equals { param($other) $this.id -eq $other.id } -Force
    $n | Add-Member ScriptMethod GetCurrentPattern { param($pattern) $this }
    $n | Add-Member ScriptMethod FindAll {
        param($scope,$condition)
        if ($this.Equals($appDoc)) {
            if ($proof.sends) { return }
            if ($pending) {
                $pending.reads++
                if ($pending.reads -eq 1) { return }
            }
            return $sampleAnchors
        }
        if ($this.Equals($card)) {
            $nodes=if ($proof.replacement) { $proof.replacement } else { $controls }
            return @($nodes | Where-Object { $_.Current.ControlType.Id -eq $condition.Value })
        }
        if ($this.Equals($group) -and $condition.Value -eq $ct::RadioButton.Id) { return $radios }
    }
    return $n
}
$question='Which build?'
$options=@('Stable','Preview','Manual')
$index=1
$sendNames=@('Send')
$skipNames=@('Skip')
$root=New-Node $null $ct::Window
$pane=New-Node $root $ct::Pane '' 'Chrome_RenderWidgetHostHWND'
$appDoc=New-Node $pane $ct::Document
$root.Current.BoundingRectangle=$appDoc.Current.BoundingRectangle=[Windows.Rect]::new(0,0,860,1100)
$root | Add-Member NoteProperty parts @($pane)
$pane | Add-Member NoteProperty parts @($appDoc)
$scroll=New-Node $appDoc $ct::Group '' 'thread-scroll-container'
$history=New-Node $scroll $ct::Group '' 'transcriptContent'
$oldSkip=New-Node $history $ct::Button 'Skip'
$composer=New-Node $scroll $ct::Group '' 'relative composer-question-open flex'
$card=New-Node $composer $ct::Group
$header=New-Node $card $ct::Text '问题'
$close=New-Node $card $ct::Button 'Close'
$paragraph=New-Node $card $ct::Group '' 'Paragraph-kKnbIo'
$title=New-Node $paragraph $ct::Text $question
$paragraph | Add-Member NoteProperty parts @($title)
$titleBlocks=@($paragraph)
$send=New-Node $card $ct::Button 'Send'
$skip=New-Node $card $ct::Button 'Skip'
$send.Current.IsEnabled=$false
$edit=New-Node $card $ct::Edit '' 'ProseMirror'
$edit.Current.Value=[string][char]10
$group=New-Node $card $ct::Group
$radios=@($options | ForEach-Object {New-Node $group $ct::RadioButton $_})
$controls=@($send,$skip,$edit)+$radios
function Check-Result([string]$expected, [switch]$inspect) {
    try {
        $result=Read-Card -waitForCard:$inspect
        if (!$result.group.Equals($card) -or !$result.send.Equals($send) -or !$result.radio.Equals($radios[1])) {
            throw 'wrong control'
        }
        $code='ok'
    } catch { $code=$_.Exception.Message; $trace=$_.ScriptStackTrace }
    if ($expected -cne $code) { throw "expected $expected, got $code at $($MyInvocation.ScriptLineNumber), $trace" }
}
$sampleAnchors=@($oldSkip,$skip)
Check-Result 'ok'
# A same-process browser frame can render lookalike buttons and composer classes.
$web=New-Node $appDoc $ct::Document
$webScroll=New-Node $web $ct::Group '' 'thread-scroll-container'
$webComposer=New-Node $webScroll $ct::Group '' 'composer-question-open'
$webSkip=New-Node (New-Node $webComposer $ct::Group) $ct::Button 'Skip'
$sampleAnchors=@($webSkip)*14+@($skip)
Check-Result 'ok'
$sampleAnchors=@($webSkip)
Check-Result 'codex-stale'
$sampleAnchors=@($skip)
$appDoc.Current.IsOffscreen=$true
Check-Result 'codex-unavailable'
$appDoc.Current.IsOffscreen=$false
$sampleAnchors=@($oldSkip,$skip)
$title.parent=$card
$titleBlocks=@($title)
$edit.Current.Value=[string][char]0x200B
Check-Result 'ok'
$title.parent=$paragraph
$titleBlocks=@($paragraph)
$edit.Current.Value='local draft'
Check-Result 'codex-stale'
$edit.Current.Value=''
$send.parent=New-Node $composer $ct::Group
Check-Result 'codex-unsupported'
$send.parent=$card
$radios[2].Current.Name='Different'
Check-Result 'codex-stale'
$radios[2].Current.Name=$options[2]
$sampleAnchors=@($oldSkip)
Check-Result 'codex-stale'
$sampleAnchors=@($skip,$skip)
Check-Result 'codex-stale'
$sampleAnchors=@($skip,(New-Node (New-Node $composer $ct::Group) $ct::Button 'Skip'))
Check-Result 'codex-stale'
$sampleAnchors=@($skip)
$composer.Current.ClassName='has-[.composer-question-open]:foo'
Check-Result 'codex-stale'
$composer.Current.ClassName='relative composer-question-open flex'

# The live question can render backtick-delimited code in separate UIA Text nodes.
$tick=[char]96
$question='对 724 条记录和 ' + $tick + 'demo-connector' + $tick + ' 继续吗？'
$displayQuestion='对 724 条记录和 demo-connector 继续吗？'
$prefix=New-Node $paragraph $ct::Text '对  724 条记录和 '
$inline=New-Node $paragraph $ct::Text 'demo-connector'
$suffix=New-Node $paragraph $ct::Text ' 继续吗？'
$paragraph.parts=@($prefix,$inline,$suffix)
Check-Result 'ok'
$codeGroup=New-Node $paragraph $ct::Group '' 'code'
$codeGroup | Add-Member NoteProperty parts @((New-Node $codeGroup $ct::Text 'demo-connector'))
$paragraph.parts=@($prefix,$codeGroup,$suffix)
Check-Result 'ok'
$codeGroup.Current.ClassName='transcriptContent'
Check-Result 'codex-unsupported'
$codeGroup.Current.ClassName='code'
$codeGroup.parts=@((New-Node $codeGroup $ct::Edit 'demo-connector'))
Check-Result 'codex-unsupported'
$wrapper=New-Node $paragraph $ct::Text
$wrapper | Add-Member NoteProperty parts @((New-Node $wrapper $ct::Text 'demo-connector'))
$paragraph.parts=@($prefix,$wrapper,$suffix)
Check-Result 'ok'
$wrapper.Current.Name='demo-connector'
Check-Result 'ok'
$wrapper.Current.Name=''
$wrapper.parts=@()
Check-Result 'codex-stale'
$nested=$wrapper
for ($d=0; $d -lt 4; $d++) {
    $child=New-Node $nested $ct::Group
    $child | Add-Member NoteProperty parts @()
    $nested.parts=@($child)
    $nested=$child
}
Check-Result 'codex-unsupported'
$paragraph.parts=@($prefix,$inline,$suffix)
$inline.Current.Name='demo-Connector'
Check-Result 'codex-stale'
$inline.Current.Name='demo-connector'
$paragraph.parts=@($prefix,$inline)
Check-Result 'codex-stale'
$paragraph.parts=@($prefix,$inline,$suffix,(New-Node $paragraph $ct::Text '追加的后缀'))
Check-Result 'codex-stale'
$paragraph.parts=@((New-Node $paragraph $ct::Text $question))
Check-Result 'ok'
$paragraph.parts=@((New-Node $paragraph $ct::Text $displayQuestion))
Check-Result 'ok'
$more=New-Node $card $ct::Group '' 'Paragraph-other'
$more | Add-Member NoteProperty parts @((New-Node $more $ct::Text '继续吗？'))
$titleBlocks=@($paragraph,$more)
Check-Result 'codex-stale'
$more.Current.ClassName='Unknown'
Check-Result 'codex-unsupported'
$more.Current.ClassName='Paragraph-other'
$paragraph.parts=@($prefix,$inline)
Check-Result 'ok'
$more.Current.IsOffscreen=$true
Check-Result 'codex-stale'
$more.Current.IsOffscreen=$false
$titleBlocks=@($paragraph)
$paragraph.parts=@($prefix,$inline,$suffix)
$displayQuestion=$null
Check-Result 'codex-stale'
$question=$title.Current.Name
$paragraph.parts=@($title)
$pending=@{reads=0}
Check-Result 'codex-stale'
if ($pending.reads -ne 1) { throw 'answer lookup retried' }
$pending.reads=0
Check-Result 'ok' -inspect
if ($pending.reads -ne 2) { throw 'inspect lookup did not wait' }
$pending=$null

# Validate the raw request before any UI access, counting UTF-16 code units.
function Check-Text($text, $valid, $choice=-1) {
    $request=[PSCustomObject]@{index=$choice; options=$options; text=$text}
    try {
        $reply=Get-AnswerText $request
        if (!$valid) { throw 'invalid text accepted' }
    } catch {
        if ($valid -or $_.Exception.Message -ne 'codex-unsupported') { throw }
    }
}
Check-Text ('甲' * 2000) $true
Check-Text (('甲' * 1999) + '📝') $false
Check-Text ('a' + [char]0 + 'b') $false
Check-Text ('a' + [char]11) $false
Check-Text ([string][char]0x85) $false
Check-Text (' ' + [char]0x200B) $false
Check-Text 'unexpected' $false 1
Check-Text 9 $false
if ($null -ne (Get-AnswerText ([PSCustomObject]@{index=1; options=$options}))) { throw 'bad choice' }

$sampleAnchors=@($oldSkip,$skip)
$edit | Add-Member ScriptMethod SetValue {
    param($text)
    $proof.writes++
    if (![string]::Equals($text,$proof.expected,[StringComparison]::Ordinal)) { throw 'text changed' }
    $this.Current.Value=$text
    $send.Current.IsEnabled=$true
    switch($proof.mode) {
        'terminal' { $this.Current.Value=$text.Replace([string][char]10,([string][char]13+[char]10)) + [char]10 }
        'truncated' { $this.Current.Value=$text.Substring(1) }
        'extra' { $this.Current.Value=$text + ' ' }
        'changed' { $radios[0].Current.Name='Other' }
        'replaced-edit' {
            $other=New-Node $card $ct::Edit '' 'ProseMirror'
            $other.Current.Value=$text
            $other.Current.IsReadOnly=$false
            $proof.replacement=@($send,$skip,$other)+$radios
        }
        'replaced-send' { $proof.replacement=@((New-Node $card $ct::Button 'Send'),$skip,$this)+$radios }
        'selected-late' { $radios[0].Current.IsSelected=$true }
        'lost' { $proof.lost=$true }
        'disabled' { $send.Current.IsEnabled=$false }
    }
}
$radios[1] | Add-Member ScriptMethod Select {
    $proof.choices++
    $this.Current.IsSelected=$true
    $send.Current.IsEnabled=$true
}
$send | Add-Member ScriptMethod Invoke {
    $proof.sends++
    if ($proof.mode -eq 'changed-after-send') { $title.Current.Name='Other' }
}
function Check-Submit($mode,$expected,$writes=0,$sends=0,$choices=0) {
    $index=if ($mode -eq 'choice') { 1 } else { -1 }
    $edit.Current.IsReadOnly=($mode -eq 'readonly')
    $edit.Current.IsOffscreen=($mode -eq 'offscreen')
    $edit.Current.IsPassword=($mode -eq 'password')
    $edit.Current.Value=if ($mode -eq 'draft') { 'local' } else { [string][char]10 }
    $radios[0].Current.Name=$options[0]
    $radios[0].Current.IsSelected=($mode -eq 'selected')
    $radios[1].Current.IsSelected=$false
    $send.Current.IsEnabled=$false
    $text='  中文📝' + [char]13 + [char]10 + [char]9 + '第二行  '
    $answerText=Get-AnswerText ([PSCustomObject]@{index=-1; options=$options; text=$text})
    $proof=@{mode=$mode;expected=$text.Replace([string][char]13,'');writes=0;choices=0;sends=0;polls=0;lost=$false}
    $edit.parent=if ($mode -eq 'chat-editor') { New-Node $composer $ct::Group '' 'ComposerLayoutBody' } else { $card }
    if ($mode -eq 'duplicate-edit') { $proof.replacement=$controls + (New-Node $card $ct::Edit '' 'ProseMirror') }
    try {
        $first=Read-Card
        if ($mode -eq 'draft-late') { $edit.Current.Value='local' }
        if ($mode -eq 'selected-before-write') { $radios[0].Current.IsSelected=$true }
        if ($mode -eq 'replaced-before-write') {
            $other=New-Node $card $ct::Edit '' 'ProseMirror'
            $other.Current.Value=''
            $other.Current.IsReadOnly=$false
            $proof.replacement=@($send,$skip,$other)+$radios
        }
        Submit-Card $first
        $code='ok'
    } catch { $code=$_.Exception.Message }
    if ($code -cne $expected -or $proof.writes -ne $writes -or $proof.sends -ne $sends -or $proof.choices -ne $choices) {
        throw "$mode returned $code; writes=$($proof.writes) sends=$($proof.sends) choices=$($proof.choices)"
    }
}
Check-Submit 'choice' 'ok' 0 1 1
Check-Submit 'exact' 'ok' 1 1
Check-Submit 'terminal' 'ok' 1 1
foreach ($mode in @('draft','draft-late','selected','selected-before-write','replaced-before-write')) { Check-Submit $mode 'codex-stale' }
foreach ($mode in @('readonly','offscreen','password','chat-editor','duplicate-edit')) { Check-Submit $mode 'codex-unsupported' }
foreach ($mode in @('truncated','extra','changed','selected-late','replaced-edit','replaced-send')) { Check-Submit $mode 'codex-stale' 1 }
foreach ($mode in @('lost','disabled')) { Check-Submit $mode 'codex-unavailable' 1 }
Check-Submit 'changed-after-send' 'codex-unavailable' 1 1
Write-Output 'passed'
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-uia-read-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, 'fixture.ps1');
    fs.writeFileSync(file, '\uFEFF' + read + submit + fixture);
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stdout.trim(), 'passed');
  });
