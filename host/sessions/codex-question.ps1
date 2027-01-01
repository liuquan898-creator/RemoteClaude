# Only the local host supplies a verified Codex HWND. Read one UTF-8 line, never print UI text.
param([Parameter(Mandatory=$true)][long]$WindowHandle)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'codex-document.ps1')
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)

function Get-Label([string]$text) {
    return ($text -replace '\s+', ' ').Trim()
}

function Assert-Foreground {
    if ([CodexForeground]::GetForegroundWindow().ToInt64() -ne $WindowHandle -or
        !$root.Current.IsEnabled -or $root.Current.IsOffscreen) { throw 'codex-unavailable' }
}

function Find-Controls($node, $kind) {
    $condition = [System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, $kind)
    $node.FindAll($scope, $condition)
}

function Get-QuestionCard($skip) {
    # Anchor on Skip, not on any single text fragment in the transcript.
    $node = $skip
    $group = $null
    $inComposer = $false
    for ($i = 0; $i -lt 16; $i++) {
        $node = $walker.GetParent($node)
        if (!$node -or $node.Equals($root)) { break }
        $class = $node.Current.ClassName
        if ($class -match 'transcriptContent|bg-user-message|ComposerLayoutBody' -or $node.Current.IsOffscreen) { break }
        if ($class -match '(^|\s)thread-scroll-container(\s|$)') {
            if ($inComposer) { return $group }
            break
        }
        if ($class -match '(^|\s)composer-question-open(\s|$)') {
            if (!$group -or $inComposer) { break }
            $inComposer = $true
        } elseif (!$inComposer) {
            if ($node.Current.ControlType -ne $ct::Group) { break }
            $group = $node
        }
    }
    return $null
}

function Find-OpenCard {
    $doc = Get-CodexDocument $root $walker
    # A missing application surface must never count as a submitted card.
    if (!$doc -or $doc.Current.IsOffscreen -or !$doc.Current.IsEnabled) { throw 'codex-unavailable' }
    $match = $null
    $count = 0
    foreach ($skip in $doc.FindAll($scope, $skipCondition)) {
        if ($skip.Current.IsOffscreen -or !(Test-CodexDocumentChild $skip $doc $walker)) { continue }
        if (++$count -gt 12) { throw 'codex-stale' }
        $group = Get-QuestionCard $skip
        if (!$group -or !$walker.GetParent($skip).Equals($group)) { continue }
        if ($match) { throw 'codex-stale' }
        $match = $group
    }
    return $match
}

function Get-RawChildren($parent) {
    # FindAll(Children) can flatten non-control Paragraph groups in Chromium.
    $node = $walker.GetFirstChild($parent)
    for ($i = 0; $node; $i++) {
        if ($i -ge 128) { throw 'codex-unsupported' }
        $node
        $node = $walker.GetNextSibling($node)
    }
}

function Add-TitleParts($parent, $text, $budget, [int]$depth) {
    $parts = @(Get-RawChildren $parent)
    if (!$parts.Count) { throw 'codex-stale' }
    $budget.left -= $parts.Count
    if ($budget.left -lt 0) { throw 'codex-unsupported' }
    foreach ($part in $parts) {
        if ($part.Current.IsOffscreen) { throw 'codex-stale' }
        # Some Chromium versions expose code as a nameless Text wrapper.
        # Named Text is authoritative; never append its inline boxes twice.
        $kind = $part.Current.ControlType
        $value = if ($kind -eq $ct::Text) { $part.Current.Name }
        if ($kind -eq $ct::Hyperlink -and $part.Current.Name -cmatch '^https?://\S+$') {
            # A literal URL can be auto-linked. Compare its full visible text, never invoke it.
            [void]$text.Append($part.Current.Name)
        } elseif ($kind -eq $ct::Text -and $value) {
            [void]$text.Append($value)
        } elseif ($kind -in @($ct::Text, $ct::Group) -and $depth -lt 3 -and
            $part.Current.ClassName -notmatch 'transcriptContent|bg-user-message|ComposerLayoutBody|composer-question-open|thread-scroll-container') {
            Add-TitleParts $part $text $budget ($depth + 1)
        } else { throw 'codex-unsupported' }
        if ($text.Length -gt 8192) { throw 'codex-unsupported' }
    }
}

function Get-PageNumber($card) {
    # The two arrow buttons are not the Next / Send action. Only accept the
    # exact pager of this batch, in the header of the open question card.
    $nodes = @(Get-RawChildren $card)
    if ($nodes.Count -lt 4 -or $nodes[0].Current.ControlType -ne $ct::Text -or
        $nodes[0].Current.Name -cnotin $headerNames -or $nodes[1].Current.ControlType -ne $ct::Button -or
        $nodes[1].Current.Name -cnotin $previousNames -or $nodes[2].Current.ControlType -ne $ct::Text -or
        $nodes[3].Current.ControlType -ne $ct::Button -or $nodes[3].Current.Name -cnotin $forwardNames -or
        $nodes[2].Current.IsOffscreen) { return 0 }
    $progress = Get-Label $nodes[2].Current.Name
    for ($n = 1; $n -le $pageCount; $n++) {
        $zh = "$([char]0x7b2c) $n $([char]0x9898)$([char]0xff0c)$([char]0x5171) $pageCount $([char]0x9898)"
        if ($progress -ceq "$n of $pageCount" -or $progress -ceq $zh) { return $n }
    }
    return 0
}

function Get-CardTitle($card) {
    # Chromium renders inline code as adjacent Text nodes (with no backticks).
    # Read the whole title in document order. Do not search for a matching
    # substring or borrow text from radio labels, the draft or the transcript.
    $nodes = @(Get-RawChildren $card)
    $text = [Text.StringBuilder]::new()
    $budget = @{left=128}
    $start = 0
    if ($pageCount -gt 1) {
        if ((Get-PageNumber $card) -ne $page) { return '' }
        $start = 4
    }
    for ($i = $start; $i -lt $nodes.Count; $i++) {
        $node = $nodes[$i]
        $kind = $node.Current.ControlType
        if ($kind -eq $ct::Text) {
            $value = $node.Current.Name
            if ($i -eq 0 -and $value -cin $headerNames -and $nodes.Count -gt 1 -and
                $nodes[1].Current.ControlType -ne $ct::Text) { continue }
            if ($node.Current.IsOffscreen) { throw 'codex-stale' }
            if ($value) { [void]$text.Append($value) }
            else { Add-TitleParts $node $text $budget 0 }
        } elseif ($kind -eq $ct::Group -and $node.Current.ClassName -match '(^|\s)Paragraph-\S+') {
            if ($node.Current.IsOffscreen) { throw 'codex-stale' }
            [void]$text.Append(' ')
            Add-TitleParts $node $text $budget 0
            [void]$text.Append(' ')
        } elseif ($kind -notin @($ct::Button, $ct::Edit, $ct::RadioButton)) {
            # An unknown wrapper might contain part of the question. Only the
            # radio group may be skipped without reading its children as title text.
            if (!(Find-Controls $node $ct::RadioButton)) { throw 'codex-unsupported' }
        }
        if ($text.Length -gt 8192) { throw 'codex-unsupported' }
    }
    return Get-Label $text.ToString()
}

function Find-Card([switch]$waitForCard) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    # The page header can appear before the composer. Only wait longer for
    # the initial read-only inspection, never repeat a selection or submission.
    $timeout = if ($action -eq 'inspect') { 2000 } else { 700 }
    do {
        Assert-Foreground
        $card = Find-OpenCard
        if ($card) {
            $title = Get-CardTitle $card
            if ([string]::Equals($title, $question, [StringComparison]::Ordinal) -or
                ($displayQuestion -and [string]::Equals($title, $displayQuestion, [StringComparison]::Ordinal))) {
                return $card
            }
        }
        if (!$waitForCard -or $timer.ElapsedMilliseconds -ge $timeout) { break }
        Start-Sleep -Milliseconds 85
    } while ($true)
    return $null
}

function Test-CardClosed($card) {
    # An unmatched title during a React render is not evidence of submission.
    try {
        $parent = $walker.GetParent($card)
        if ($parent -and $parent.Current.ClassName -match '(^|\s)composer-question-open(\s|$)') { return $false }
    } catch [System.Windows.Automation.ElementNotAvailableException] {
        # The original group was removed.
    }
    return !(Find-OpenCard)
}

function Test-EmptyDraft($value) {
    # ProseMirror can expose an empty line or a zero-width placeholder as Value.
    return $value -is [string] -and [string]::IsNullOrWhiteSpace(($value -replace '[\u200B\uFEFF]', ''))
}

function Get-AnswerText($request) {
    if ($request.index -ne -1) {
        if ($request.PSObject.Properties['text']) { throw 'codex-unsupported' }
        return $null
    }
    $text = $request.text
    if ($request.options.Count -lt 2 -or $text -isnot [string] -or $text.Length -gt 2000 -or
        $text -match '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]' -or (Test-EmptyDraft $text)) {
        throw 'codex-unsupported'
    }
    return ($text -replace '\r\n?', [string][char]10)
}

function Test-AnswerValue($edit, $value) {
    if ($value -isnot [string]) { return $false }
    $normalized = $value -replace '\r\n?', [string][char]10
    if ([string]::Equals($normalized, $answerText, [StringComparison]::Ordinal)) { return $true }
    # Only ProseMirror may append one terminal empty line. Preserve all user whitespace.
    return $edit.Current.ClassName -match '(^|\s)ProseMirror(\s|$)' -and
        [string]::Equals($normalized, ($answerText + [char]10), [StringComparison]::Ordinal)
}

function Read-Card([switch]$afterWrite, [switch]$waitForCard) {
    $card = Find-Card -waitForCard:$waitForCard
    if (!$card -or !$card.Current.IsEnabled -or $card.Current.IsOffscreen) { throw 'codex-stale' }
    $buttons = @(Find-Controls $card $ct::Button)
    $send = @($buttons | Where-Object { $_.Current.Name -cin $sendNames -or $_.Current.Name -cin $nextNames })
    $skip = @($buttons | Where-Object { $_.Current.Name -cin $skipNames })
    if ($send.Count -ne 1 -or $skip.Count -ne 1 -or $send[0].Current.IsOffscreen) { throw 'codex-unsupported' }
    if (($page -lt $pageCount) -ne ($send[0].Current.Name -cin $nextNames)) { throw 'codex-stale' }
    if (!$walker.GetParent($send[0]).Equals($card) -or !$walker.GetParent($skip[0]).Equals($card)) {
        throw 'codex-unsupported'
    }
    $buttons = @(Find-Controls $card $ct::RadioButton)
    if ($buttons.Count -ne $options.Count) { throw 'codex-stale' }
    $selected = -1
    $radioGroup = $walker.GetParent($buttons[0])
    for ($i = 0; $i -lt $buttons.Count; $i++) {
        $radio = $buttons[$i]
        if (!$walker.GetParent($radio).Equals($radioGroup) -or (Get-Label $radio.Current.Name) -cne $options[$i]) {
            throw 'codex-stale'
        }
        $pattern = $radio.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        if ($pattern.Current.IsSelected) {
            if ($selected -ne -1) { throw 'codex-unsupported' }
            $selected = $i
        }
    }
    # Never send a local draft or replace a different choice made on the PC.
    $edit = @(Find-Controls $card $ct::Edit)
    if ($edit.Count -ne 1) { throw 'codex-unsupported' }
    $edit = $edit[0]
    $draft = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $value = $draft.Current.Value
    if ($selected -ge 0 -and $selected -ne $index) { throw 'codex-stale' }
    if ($index -eq -1) {
        if (!$walker.GetParent($edit).Equals($card) -or $edit.Current.IsPassword -or
            !$edit.Current.IsEnabled -or $edit.Current.IsOffscreen -or $draft.Current.IsReadOnly -ne $false) {
            throw 'codex-unsupported'
        }
        $ready = $afterWrite -and (Test-AnswerValue $edit $value)
        if (!$ready -and !(Test-EmptyDraft $value)) { throw 'codex-stale' }
        if (!$afterWrite -and $send[0].Current.IsEnabled) { throw 'codex-stale' }
        return @{ group = $card; edit = $edit; send = $send[0]; selected = $selected; ready = $ready }
    }
    if (!(Test-EmptyDraft $value)) { throw 'codex-stale' }
    if (!$buttons[$index].Current.IsEnabled -or $buttons[$index].Current.IsOffscreen) { throw 'codex-unavailable' }
    return @{ group = $card; radio = $buttons[$index]; send = $send[0]; selected = $selected; ready = $selected -eq $index }
}

function Wait-PageChange($original, [int]$target, [int]$timeout) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $closed = 0
    do {
        Start-Sleep -Milliseconds 70
        Assert-Foreground
        if ($target -gt $pageCount) {
            if (Test-CardClosed $original) {
                if (++$closed -ge 2) { return $true }
            } else { $closed = 0 }
        } else {
            $nextCard = Find-OpenCard
            if ($nextCard -and (Get-PageNumber $nextCard) -eq $target) { return $true }
        }
    } while ($timer.ElapsedMilliseconds -lt $timeout)
    return $false
}

function Submit-Card($first) {
    if ($index -eq -1) {
        # A local selection or a replacement card may appear during UIA enumeration.
        $before = Read-Card
        if (!$before.group.Equals($first.group) -or !$before.edit.Equals($first.edit) -or
            !$before.send.Equals($first.send)) { throw 'codex-stale' }
        $write = $before.edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        Assert-Foreground
        if ($before.send.Current.IsEnabled -or $write.Current.IsReadOnly -ne $false -or
            !(Test-EmptyDraft $write.Current.Value)) { throw 'codex-stale' }
        $write.SetValue($answerText)
    } elseif ($first.selected -lt 0) {
        if ($pageCount -gt 1) {
            # Selecting a radio may immediately send. Verify its identity before acting.
            $before = Read-Card
            if (!$before.group.Equals($first.group) -or !$before.radio.Equals($first.radio) -or
                !$before.send.Equals($first.send) -or $before.selected -ge 0) { throw 'codex-stale' }
        }
        if ($first.send.Current.IsEnabled) { throw 'codex-stale' }
        $choose = $first.radio.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        Assert-Foreground
        $choose.Select()
        # Some Codex versions advance (or send on the last page) immediately
        # after selection. Never invoke the next page's button as a second click.
        if ($pageCount -gt 1 -and (Wait-PageChange $first.group ($page + 1) 650)) { return }
    }
    # Recheck the complete card after React updates. Never retry an action.
    for ($i = 0; $i -lt 12; $i++) {
        Start-Sleep -Milliseconds 50
        Assert-Foreground
        $current = Read-Card -afterWrite
        if (!$current.group.Equals($first.group) -or !$current.send.Equals($first.send)) { throw 'codex-stale' }
        if ($index -eq -1) {
            if (!$current.edit.Equals($first.edit)) { throw 'codex-stale' }
        } elseif (!$current.radio.Equals($first.radio)) { throw 'codex-stale' }
        if ($current.ready -and $current.send.Current.IsEnabled) { break }
    }
    if (!$current.ready -or !$current.send.Current.IsEnabled) { throw 'codex-unavailable' }
    $submit = $current.send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    Assert-Foreground
    if (($page -lt $pageCount -and $current.send.Current.Name -cnotin $nextNames) -or
        ($page -eq $pageCount -and $current.send.Current.Name -cnotin $sendNames)) { throw 'codex-stale' }
    if ($index -eq -1 -and !(Test-AnswerValue $current.edit $write.Current.Value)) { throw 'codex-stale' }
    $submit.Invoke()
    if (!(Wait-PageChange $first.group ($page + 1) 1600)) { throw 'codex-unavailable' }
}

function Move-Page($card, [int]$direction) {
    if ((Get-PageNumber $card) -ne $page) { throw 'codex-stale' }
    $nodes = @(Get-RawChildren $card)
    $arrow = $nodes[2 + $direction]
    $names = if ($direction -eq 1) { $forwardNames } else { $previousNames }
    if ($arrow.Current.Name -cnotin $names -or !$arrow.Current.IsEnabled -or $arrow.Current.IsOffscreen) {
        throw 'codex-stale'
    }
    $pattern = $arrow.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    Assert-Foreground
    $pattern.Invoke()
    if (!(Wait-PageChange $card ($page + $direction) 1400)) { throw 'codex-stale' }
}

function Invoke-Page([int]$page, [string]$phase) {
    $request = $pages[$page - 1]
    if ($request.question -isnot [string] -or $request.options -isnot [array] -or
        $request.options.Count -lt 2 -or $request.options.Count -gt 20 -or
        ($request.index -isnot [int] -and $request.index -isnot [long]) -or
        $request.index -lt -1 -or $request.index -ge $request.options.Count) { throw 'codex-unsupported' }
    $index = [int]$request.index
    if ($pageCount -gt 1 -and $index -lt 0) { throw 'codex-unsupported' }
    $answerText = Get-AnswerText $request
    $question = Get-Label $request.question
    if (!$question -or $question.Length -gt 2000) { throw 'codex-unsupported' }
    $displayQuestion = $null
    if ($request.PSObject.Properties['displayQuestion']) {
        if ($request.displayQuestion -isnot [string]) { throw 'codex-unsupported' }
        $displayQuestion = Get-Label $request.displayQuestion
        if (!$displayQuestion -or $displayQuestion.Length -gt 2000) { throw 'codex-unsupported' }
    }
    $options = @()
    foreach ($item in $request.options) {
        if ($item -isnot [string]) { throw 'codex-unsupported' }
        $label = Get-Label $item
        if (!$label -or $label.Length -gt 500 -or $options -ccontains $label) { throw 'codex-unsupported' }
        $options += $label
    }
    if ($phase -eq 'validate') { return }
    $verify = $phase -in @('back', 'forward') -and $page -lt $pageCount
    $first = Read-Card -waitForCard:($phase -ne 'answer') -afterWrite:$verify
    if ($verify -and !$first.ready) { throw 'codex-stale' }
    switch ($phase) {
        'inspect' { return }
        'prepared' { return ($first.group.GetRuntimeId() -join ',') }
        'preview' { Move-Page $first.group 1 }
        'rewind' { Move-Page $first.group -1 }
        'back' { Move-Page $first.group -1 }
        'forward' { Move-Page $first.group 1 }
        'advance' {
            if ($page -ge $pageCount) { throw 'codex-stale' }
            Submit-Card $first
        }
        'answer' {
            if ($page -ne $pageCount) { throw 'codex-stale' }
            # A new card with the same final question must not inherit the verified answers.
            if ($pageCount -gt 1 -and (!$inputData.cardId -or
                ($first.group.GetRuntimeId() -join ',') -cne $inputData.cardId)) { throw 'codex-stale' }
            Submit-Card $first
        }
        default { throw 'codex-unsupported' }
    }
}

function Invoke-Question {
    $inputData = [Console]::ReadLine() | ConvertFrom-Json
    $action = $inputData.action
    if ($WindowHandle -le 0 -or $action -cnotin @('inspect', 'prepare', 'answer')) { throw 'codex-unsupported' }
    $pages = @($inputData)
    if ($inputData.PSObject.Properties['pages']) {
        if ($inputData.pages -isnot [array] -or $inputData.pages.Count -lt 2 -or $inputData.pages.Count -gt 5) {
            throw 'codex-unsupported'
        }
        $pages = $inputData.pages
    }
    $pageCount = $pages.Count
    for ($p = 1; $p -le $pageCount; $p++) { Invoke-Page $p 'validate' }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    Add-Type -TypeDefinition 'public static class CodexForeground {
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern System.IntPtr GetForegroundWindow();
    }'
    $element = [System.Windows.Automation.AutomationElement]
    $ct = [System.Windows.Automation.ControlType]
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $sendNames = @('Send', ([string][char]0x53D1 + [char]0x9001))
    $nextNames = @('Next', ([string][char]0x4e0b + [char]0x4e00 + [char]0x6b65))
    $previousNames = @('Previous question', ([string][char]0x4e0a + [char]0x4e00 + [char]0x9898))
    $forwardNames = @('Next question', ([string][char]0x4e0b + [char]0x4e00 + [char]0x9898))
    $skipNames = @('Skip', ([string][char]0x8DF3 + [char]0x8FC7))
    $headerNames = @('Question', ([string][char]0x95EE + [char]0x9898))
    $skipCondition = [System.Windows.Automation.AndCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, $ct::Button),
        [System.Windows.Automation.OrCondition]::new(
            [System.Windows.Automation.PropertyCondition]::new($element::NameProperty, $skipNames[0]),
            [System.Windows.Automation.PropertyCondition]::new($element::NameProperty, $skipNames[1])))
    $root = $element::FromHandle([IntPtr]$WindowHandle)
    Assert-Foreground
    if ($action -eq 'answer') { Invoke-Page $pageCount 'answer'; return }
    if ($pageCount -eq 1) {
        if ($action -ne 'inspect') { throw 'codex-unsupported' }
        Invoke-Page 1 'inspect'
        return
    }
    $start = 0
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $timeout = if ($action -eq 'inspect') { 2000 } else { 700 }
    do {
        Assert-Foreground
        $card = Find-OpenCard
        if ($card) { $start = Get-PageNumber $card }
        if ($start) { break }
        Start-Sleep -Milliseconds 80
    } while ($timer.ElapsedMilliseconds -lt $timeout)
    if (!$start) { throw 'codex-stale' }
    if ($action -eq 'inspect') { Invoke-Page $start 'inspect'; return }
    # Check all titles, options and local drafts with the pager before writing.
    # Never press Skip or Send while preparing.
    for ($p = $start; $p -lt $pageCount; $p++) { Invoke-Page $p 'preview' }
    for ($p = $pageCount; $p -gt 1; $p--) { Invoke-Page $p 'rewind' }
    for ($p = 1; $p -lt $pageCount; $p++) { Invoke-Page $p 'advance' }
    # Confirm that every draft actually persisted, including pages that advanced
    # automatically. Only the host may authorize the final action after this.
    for ($p = $pageCount; $p -gt 1; $p--) { Invoke-Page $p 'back' }
    for ($p = 1; $p -lt $pageCount; $p++) { Invoke-Page $p 'forward' }
    Invoke-Page $pageCount 'prepared'
}

try {
    $preparedId = Invoke-Question
    if ($preparedId) {
        [Console]::WriteLine((@{ok=$true;cardId=$preparedId} | ConvertTo-Json -Compress))
    } else {
        [Console]::WriteLine('{"ok":true,"code":""}')
    }
} catch {
    $code = $_.Exception.Message
    if ($code -cnotin @('codex-stale', 'codex-unsupported', 'codex-unavailable')) { $code = 'codex-unavailable' }
    [Console]::WriteLine('{"ok":false,"code":"' + $code + '"}')
}
