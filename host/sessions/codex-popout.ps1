param([long]$WindowHandle, [int]$ProcessId, [string]$ExpectedTitleHash, [switch]$CheckOnly)

# Only the foreground Codex window already selected by the host may be used.
# Never search the transcript, use coordinates or report UI text.
$ErrorActionPreference = 'Stop'
$popoutNames = @(
    'Pop out chat', 'Pop out thread', 'Pop out conversation', 'Open in new window',
    'Open chat in new window', 'Open thread in new window', 'Open conversation in new window',
    '弹出聊天', '弹出会话', '弹出对话', '在新窗口中打开', '在新窗口打开',
    '在新窗口中打开聊天', '在新窗口中打开会话', '在新窗口中打开对话'
)
$menuNames = @(
    'Chat options', 'Thread options', 'Conversation options', 'Chat actions', 'Thread actions', 'Conversation actions',
    '聊天选项', '会话选项', '对话选项', '聊天操作', '会话操作', '对话操作'
)
$openAsNames = @('打开方式', 'Open in', 'Open as', 'Open with')
$newWindowNames = @('新窗口', 'New window', 'New Window')

function Assert-Active {
    if (![CodexPopoutGuard]::Ready([IntPtr]$WindowHandle, $ProcessId)) { throw 'unavailable' }
}

function Assert-Control($control, $parent) {
    $c = $control.Current
    if ($c.ProcessId -ne $ProcessId -or $c.IsOffscreen -or !$c.IsEnabled -or
        $c.BoundingRectangle.Width -le 0 -or $c.BoundingRectangle.Height -le 0 -or
        !$c.BoundingRectangle.IntersectsWith($parent.Current.BoundingRectangle)) { throw 'unavailable' }
}

function Read-Popout($previous, [bool]$allowMenu, $parentMenu = $null) {
    Assert-Active
    $h = Find-CodexHeader $WindowHandle
    if (!$h -or !$h.Title -or !$h.Bar -or !$h.Document -or !$h.Walker -or
        $h.Hash -cne $ExpectedTitleHash -or !$h.Root.Current.IsEnabled -or
        $h.Root.Current.ProcessId -ne $ProcessId) { throw 'unavailable' }
    $menu = $null
    $parentSeen = $false
    foreach ($overlay in $h.Root.FindAll($scope::Descendants, $overlayCondition)) {
        if ($overlay.Current.IsOffscreen) { continue }
        if (!(Test-CodexDocumentChild $overlay $h.Document $h.Walker)) { throw 'unavailable' }
        if ($parentMenu -and $parentMenu.Equals($overlay)) { $parentSeen = $true; continue }
        if (!$allowMenu -or $menu -or $overlay.Current.ControlType -ne $ct::Menu -or
            $overlay.GetCurrentPropertyValue($ae::IsDialogProperty)) { throw 'unavailable' }
        Assert-Control $overlay $h.Root
        $menu = $overlay
    }
    if ($parentMenu -and !$parentSeen) { throw 'unavailable' }
    # Accept only siblings of the verified title. A chat can itself be named "Pop out chat".
    $direct = $opener = $null
    foreach ($button in $h.Bar.FindAll($scope::Children, $buttonCondition)) {
        if ($button.Current.IsOffscreen -or $button.Equals($h.Title)) { continue }
        $name = $button.Current.Name
        if ($name -cin $popoutNames) {
            if ($direct) { throw 'unavailable' }
            $direct = $button
        } elseif ($name -cin $menuNames) {
            if ($opener) { throw 'unavailable' }
            $opener = $button
        }
    }
    # In newer builds the title itself owns the chat menu. Never invoke the title as an action.
    $button = if ($direct) { $direct } elseif ($opener) { $opener } else { $h.Title }
    if (!$button -or ($previous -and (!$previous.Header.Title.Equals($h.Title) -or
        !$previous.Button.Equals($button) -or $previous.Direct -ne [bool]$direct))) { throw 'unavailable' }
    Assert-Control $button $h.Bar
    return @{ Header = $h; Button = $button; Direct = [bool]$direct; Menu = $menu }
}

function Assert-Current($state) {
    $h = $state.Header
    Assert-Control $state.Button $h.Bar
    if (!$h.Root.Current.IsEnabled -or $h.Root.Current.IsOffscreen -or $h.Title.Current.IsOffscreen -or
        (Get-CodexTitleHash $h.Title.Current.Name) -cne $ExpectedTitleHash) { throw 'unavailable' }
    Assert-Active
}

function Get-PopoutItem($menu, $names, $header, [bool]$optional = $false) {
    $item = $null
    foreach ($child in $menu.FindAll($scope::Descendants, $itemCondition)) {
        if ($child.Current.IsOffscreen -or $child.Current.Name -cnotin $names) { continue }
        if (!(Test-CodexDocumentChild $child $header.Document $header.Walker)) { throw 'unavailable' }
        if ($item) { throw 'unavailable' }
        $item = $child
    }
    if (!$item -and $optional) { return }
    if (!$item) { throw 'unavailable' }
    Assert-Control $item $menu
    return $item
}

function Invoke-Popout {
    $initial = Read-Popout $null $false
    $state = Read-Popout $initial $false
    if ($state.Direct) {
        $pattern = $state.Button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        if ($state.Button.Current.Name -cnotin $popoutNames) { throw 'unavailable' }
        Assert-Current $state
        if (!$CheckOnly) { $pattern.Invoke() }
        return
    }
    # Only open a known, collapsed chat menu that UIA can close again.
    $toggle = $state.Button.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
    if ($toggle.Current.ExpandCollapseState -ne 'Collapsed' -or
        (!$state.Button.Equals($state.Header.Title) -and $state.Button.Current.Name -cnotin $menuNames)) { throw 'unavailable' }
    Assert-Current $state
    $toggle.Expand()
    $sent = $false
    $parentMenu = $sub = $null
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 60
            $state = Read-Popout $initial $true
            if ($state.Menu) { break }
        } while ($timer.ElapsedMilliseconds -lt 600)
        if (!$state.Menu) { throw 'unavailable' }
        $names = $popoutNames
        $item = Get-PopoutItem $state.Menu $names $state.Header $true
        if (!$item) {
            # Only the verified conversation menu's Open in submenu may contain the generic New window action.
            $parentMenu = $state.Menu
            $opener = Get-PopoutItem $parentMenu $openAsNames $state.Header
            $sub = $opener.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
            if ($sub.Current.ExpandCollapseState -ne 'Collapsed') { throw 'unavailable' }
            Assert-Current $state
            $sub.Expand()
            $timer.Restart()
            do {
                Start-Sleep -Milliseconds 60
                $state = Read-Popout $initial $true $parentMenu
                if ($state.Menu) { break }
            } while ($timer.ElapsedMilliseconds -lt 600)
            if (!$state.Menu) { throw 'unavailable' }
            $names = $newWindowNames
            $item = Get-PopoutItem $state.Menu $names $state.Header
        }
        $current = Read-Popout $initial $true $parentMenu
        if ($sub -and ($sub.Current.ExpandCollapseState -ne 'Expanded' -or
            !$opener.Equals((Get-PopoutItem $parentMenu $openAsNames $current.Header)))) { throw 'unavailable' }
        if (!$state.Menu.Equals($current.Menu) -or !$item.Equals((Get-PopoutItem $current.Menu $names $current.Header)) -or
            $toggle.Current.ExpandCollapseState -ne 'Expanded') { throw 'unavailable' }
        $pattern = $item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        Assert-Current $current
        if ($CheckOnly) { return }
        $pattern.Invoke()
        $sent = $true
    } finally {
        if (!$sent -and $toggle.Current.ExpandCollapseState -eq 'Expanded') {
            # Do not touch the menu if the conversation, focus or local input changed.
            $current = Read-Popout $initial $true $parentMenu
            Assert-Current $current
            if ($sub -and $sub.Current.ExpandCollapseState -eq 'Expanded') { $sub.Collapse() }
            Assert-Current $current
            $toggle.Collapse()
        }
    }
}

try {
    if ($WindowHandle -le 0 -or $ProcessId -le 0 -or $ExpectedTitleHash -cnotmatch '\A[a-f0-9]{64}\z') { throw 'unavailable' }
    . (Join-Path $PSScriptRoot 'codex-header.ps1') -WindowHandle $WindowHandle
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodexPopoutGuard {
    [StructLayout(LayoutKind.Sequential)]
    struct LastInputInfo { public uint size, time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInputInfo info);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    static uint? initialInput;
    public static bool Ready(IntPtr hwnd, int owner) {
        uint pid;
        var info = new LastInputInfo { size = (uint)Marshal.SizeOf(typeof(LastInputInfo)) };
        if (!GetLastInputInfo(ref info) || unchecked((uint)Environment.TickCount - info.time) < 500) return false;
        if (!initialInput.HasValue) initialInput = info.time;
        return initialInput.Value == info.time && GetWindowThreadProcessId(hwnd, out pid) != 0 &&
            pid == owner && hwnd == GetForegroundWindow();
    }
}
'@
    $ae = [System.Windows.Automation.AutomationElement]
    $ct = [System.Windows.Automation.ControlType]
    $scope = [System.Windows.Automation.TreeScope]
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Button)
    $itemCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::MenuItem)
    $overlayCondition = [System.Windows.Automation.OrCondition]::new([System.Windows.Automation.Condition[]]@(
        [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Window),
        [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Menu),
        [System.Windows.Automation.PropertyCondition]::new($ae::IsDialogProperty, $true)
    ))
    Invoke-Popout
    [Console]::Out.WriteLine('ok')
} catch {
    [Console]::Out.WriteLine('unavailable')
}
