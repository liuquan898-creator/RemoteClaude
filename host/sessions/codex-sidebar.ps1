param([long]$WindowHandle, [int]$ProcessId, [string]$ExpectedTitleHash, [switch]$CheckOnly)

# Only operate on a verified Codex sidebar. No focus changes, physical clicks, or shortcut keys.
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$script:attempted = $false

function Read-Sidebar {
    $header = Find-CodexHeader $WindowHandle
    if (!$header -or !$header.Title -or !$header.Document -or !$header.Walker -or
        $header.Hash -cne $ExpectedTitleHash) { return }
    $root = $header.Root
    $rc = $root.Current
    if ($rc.ProcessId -ne $ProcessId -or !$rc.IsEnabled -or $rc.IsOffscreen) { return }
    foreach ($overlay in $root.FindAll($scope::Descendants, $overlayCondition)) {
        if (!$overlay.Current.IsOffscreen) { return }
    }
    $candidate = $null
    foreach ($button in $header.Document.FindAll($scope::Descendants, $buttonCondition)) {
        $b = $button.Current
        if ($b.IsOffscreen -or ($b.ClassName -split '\s+') -cnotcontains 'group/sidebar-trigger') { continue }
        if (!(Test-CodexDocumentChild $button $header.Document $header.Walker)) { continue }
        if ($candidate -or $b.ProcessId -ne $ProcessId -or !$b.IsEnabled -or
            $b.BoundingRectangle.IsEmpty -or !$b.BoundingRectangle.IntersectsWith($rc.BoundingRectangle)) { return }
        $candidate = $button
    }
    if (!$candidate) { return }
    $pattern = $candidate.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
    $state = $pattern.Current.ExpandCollapseState
    $name = $candidate.Current.Name
    if ($state -eq 'Collapsed' -and $name -cin @('显示侧边栏','Show sidebar','Show Sidebar')) {
        return @{ Closed = $true }
    }
    # The hover preview also reports Expanded but is named Pin sidebar. Never pin a preview.
    if ($state -ne 'Expanded' -or $name -cnotin @('隐藏侧边栏','Hide sidebar','Hide Sidebar')) { return }
    return @{ Button = $candidate; Pattern = $pattern; Header = $header; Bounds = $rc.BoundingRectangle }
}

function Collapse-Sidebar {
    $first = Read-Sidebar
    if (!$first) { return 'missing' }
    if ($first.Closed) { return 'closed' }
    if (![CodexSidebarGuard]::Ready([IntPtr]$WindowHandle, $ProcessId)) { return 'busy' }
    $again = Read-Sidebar
    if (!$again -or $again.Closed -or !$again.Button.Equals($first.Button) -or
        !$again.Header.Title.Equals($first.Header.Title) -or !$again.Bounds.Equals($first.Bounds) -or
        $again.Pattern.Current.ExpandCollapseState -ne 'Expanded' -or
        (Get-CodexTitleHash $again.Header.Title.Current.Name) -cne $ExpectedTitleHash) { return 'missing' }
    if (![CodexSidebarGuard]::Ready([IntPtr]$WindowHandle, $ProcessId)) { return 'busy' }
    if ($CheckOnly) { return 'expanded' }
    $script:attempted = $true
    $again.Pattern.Collapse()
    for ($i = 0; $i -lt 6; $i++) {
        Start-Sleep -Milliseconds 120
        if ((Read-Sidebar).Closed) { return 'collapsed' }
    }
    return 'unknown'
}

try {
    if ($WindowHandle -le 0 -or $ProcessId -le 0 -or $ExpectedTitleHash -cnotmatch '\A[a-f0-9]{64}\z') { throw 'invalid' }
    . (Join-Path $PSScriptRoot 'codex-header.ps1') -WindowHandle $WindowHandle
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodexSidebarGuard {
    [StructLayout(LayoutKind.Sequential)]
    struct LastInputInfo { public uint size, time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInputInfo info);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    static IntPtr? foreground;
    static uint? last;
    public static bool Ready(IntPtr hwnd, int owner) {
        uint pid;
        if (GetWindowThreadProcessId(hwnd, out pid) == 0 || pid != owner || IsIconic(hwnd)) return false;
        var front = GetForegroundWindow();
        if (!foreground.HasValue) foreground = front;
        if (foreground.Value != front) return false;
        if (front != hwnd) return true;
        var info = new LastInputInfo { size = (uint)Marshal.SizeOf(typeof(LastInputInfo)) };
        if (!GetLastInputInfo(ref info) || unchecked((uint)Environment.TickCount - info.time) < 600) return false;
        if (!last.HasValue) last = info.time;
        return last.Value == info.time;
    }
}
'@
    $ae = [System.Windows.Automation.AutomationElement]
    $scope = [System.Windows.Automation.TreeScope]
    $ct = [System.Windows.Automation.ControlType]
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Button)
    $overlayCondition = [System.Windows.Automation.OrCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Window),
        [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Menu),
        [System.Windows.Automation.PropertyCondition]::new($ae::IsDialogProperty, $true))
    $status = Collapse-Sidebar
} catch {
    $status = if ($script:attempted) { 'unknown' } else { 'missing' }
}
[Console]::Out.WriteLine([string]$status)
