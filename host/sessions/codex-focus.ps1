# The local host supplies a verified Codex HWND. Never fetch names, text or draft values.
param(
    [Parameter(Mandatory=$true)][long]$WindowHandle,
    [Parameter(Mandatory=$true)][int]$ProcessId
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'codex-document.ps1')

function Assert-Window {
    if (!$root -or $root.Current.ClassName -cne 'Chrome_WidgetWin_1' -or
        $root.Current.NativeWindowHandle -ne $WindowHandle -or $root.Current.ProcessId -ne $ProcessId -or
        $root.Current.ControlType -ne $ct::Window -or
        !$root.Current.IsEnabled -or $root.Current.IsOffscreen -or
        ![CodexFocusGuard]::Ready([IntPtr]$WindowHandle, $ProcessId)) { throw 'blocked' }
}

function Get-FocusedControl {
    return $element::FocusedElement
}

function Test-Composer($edit) {
    # A question edit and the chat edit can both be ProseMirror. The live
    # editor is under ComposerLayoutBody inside the thread's scroll area.
    $body = $false
    $node = $edit
    for ($i = 0; $i -lt 16; $i++) {
        $node = $walker.GetParent($node)
        if (!$node -or $node.Equals($root)) { break }
        $class = $node.Current.ClassName
        if ($class -match '(^|\s)composer-question-open(\s|$)') { throw 'blocked' }
        if ($class -match 'transcriptContent|bg-user-message' -or $node.Current.IsOffscreen) { break }
        if ($class -match '(^|\s)ComposerLayoutBody(?:-[\w-]+)?(\s|$)') { $body = $true }
        if ($class -match '(^|\s)thread-scroll-container(\s|$)') { return $body }
    }
    return $false
}

function Find-Composer {
    $doc = Get-CodexDocument $root $walker
    if (!$doc -or $doc.Current.IsOffscreen -or !$doc.Current.IsEnabled) { throw 'blocked' }
    $target = $null
    # Keep the modal guard window-wide. The chat editor, however, must
    # belong to the outer document even if a browser shows a similar form.
    foreach ($node in $root.FindAll($scope, $condition)) {
        if ($node.Current.IsOffscreen) { continue }
        # The condition includes only edits, nested windows, menus and dialogs.
        if ($node.Current.ControlType -ne $ct::Edit -or
            $node.GetCurrentPropertyValue($element::IsDialogProperty)) { throw 'blocked' }
        if ($node.Current.ClassName -notmatch '(^|\s)ProseMirror(\s|$)' -or
            !(Test-CodexDocumentChild $node $doc $walker) -or !(Test-Composer $node)) { continue }
        if ($target) { throw 'not-found' }
        $target = $node
    }
    if (!$target) { throw 'not-found' }
    if (!$target.Current.IsKeyboardFocusable -or !$target.Current.IsEnabled -or $target.Current.IsPassword -or
        $target.Current.BoundingRectangle.IsEmpty -or
        $target.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::IsReadOnlyProperty, $true) -ne $false) {
        throw 'blocked'
    }
    return $target
}

function Test-CurrentFocus($target) {
    $node = Get-FocusedControl
    for ($i = 0; $node -and $i -lt 48; $i++) {
        if ($node.Equals($target)) { return $true }
        if ($node.Equals($root)) { return $false }
        if ($node.Current.ControlType -in @($ct::Edit, $ct::ComboBox, $ct::Spinner) -or
            $node.Current.IsPassword -or $node.GetCurrentPropertyValue($element::IsDialogProperty)) { throw 'blocked' }
        $node = $walker.GetParent($node)
    }
    # Focus is unavailable or belongs to a different window.
    throw 'blocked'
}

function Invoke-ComposerFocus {
    Assert-Window
    $target = Find-Composer
    if (Test-CurrentFocus $target) { return 'already-focused' }
    # Navigation can replace the composer or open a question during UIA enumeration.
    $current = Find-Composer
    if (!$current.Equals($target)) { throw 'blocked' }
    if (Test-CurrentFocus $target) { return 'already-focused' }
    Assert-Window
    # Local input may have arrived while PowerShell started or UIA scanned.
    if (![CodexFocusGuard]::IdleFor(500)) { throw 'blocked' }
    $target.SetFocus()
    for ($i = 0; $i -lt 5; $i++) {
        Assert-Window
        if ($target.Current.HasKeyboardFocus -and (Test-CurrentFocus $target)) { return 'focused' }
        Start-Sleep -Milliseconds 35
    }
    throw 'unavailable'
}

try {
    if ($WindowHandle -le 0 -or $ProcessId -le 0) { throw 'blocked' }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodexFocusGuard {
    [StructLayout(LayoutKind.Sequential)]
    struct LastInputInfo { public uint size, time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInputInfo info);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);

    public static bool IdleFor(uint milliseconds) {
        var info = new LastInputInfo { size = (uint)Marshal.SizeOf(typeof(LastInputInfo)) };
        if (!GetLastInputInfo(ref info)) return false;
        return unchecked((uint)Environment.TickCount - info.time) >= milliseconds;
    }

    public static bool Ready(IntPtr hwnd, int owner) {
        uint pid;
        if (hwnd != GetForegroundWindow() || GetAncestor(hwnd, 2) != hwnd || GetWindow(hwnd, 4) != IntPtr.Zero ||
            !IsWindowVisible(hwnd) || IsIconic(hwnd) || GetWindowThreadProcessId(hwnd, out pid) == 0 || pid != owner) return false;
        IntPtr desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return false;
        CloseDesktop(desktop);
        return hwnd == GetForegroundWindow();
    }
}
'@
    $element = [System.Windows.Automation.AutomationElement]
    $ct = [System.Windows.Automation.ControlType]
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $condition = [System.Windows.Automation.OrCondition]::new([System.Windows.Automation.Condition[]]@(
        [System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, $ct::Edit),
        [System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, $ct::Window),
        [System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, $ct::Menu),
        [System.Windows.Automation.PropertyCondition]::new($element::IsDialogProperty, $true)
    ))
    $root = $element::FromHandle([IntPtr]$WindowHandle)
    $code = Invoke-ComposerFocus
    [Console]::WriteLine('{"ok":true,"code":"' + $code + '"}')
} catch {
    $code = $_.Exception.Message
    if ($code -cnotin @('blocked','not-found')) { $code = 'unavailable' }
    [Console]::WriteLine('{"ok":false,"code":"' + $code + '"}')
}
