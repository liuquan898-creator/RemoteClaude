param([long]$WindowHandle)

# Windows PowerShell 5.1. Never print UIA values, names or errors to the caller.
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

function Get-CodexTitleHash([string]$title) {
    if ([string]::IsNullOrWhiteSpace($title)) { return }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($title))
        return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Find-CodexHeader([long]$WindowHandle) {
    if ($WindowHandle -le 0) { return }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $ae = [System.Windows.Automation.AutomationElement]
    $ct = [System.Windows.Automation.ControlType]
    $scope = [System.Windows.Automation.TreeScope]
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $root = $ae::FromHandle([IntPtr]$WindowHandle)
    if ($root.Current.NativeWindowHandle -ne $WindowHandle -or $root.Current.IsOffscreen -or
        $root.Current.ClassName -cne 'Chrome_WidgetWin_1' -or $root.Current.ControlType -ne $ct::Window) { return }
    $owner = $root.Current.ProcessId
    $process = Get-Process -Id $owner
    if ($process.Path -notmatch '\\OpenAI\.Codex_[^\\]+_2p2nqsd0c76g0\\app\\(ChatGPT|Codex)\.exe$') { return }

    $barCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::ToolBar)
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Button)
    $candidate = $null
    foreach ($bar in $root.FindAll($scope::Descendants, $barCondition)) {
        if ($bar.Current.IsOffscreen -or $bar.Current.ProcessId -ne $owner) { continue }
        # The conversation toolbar is nested in several header layout groups.
        $node = $bar
        $inHeader = $false
        for ($depth = 0; $depth -lt 8; $depth++) {
            $node = $walker.GetParent($node)
            if (-not $node -or $node.Current.ControlType -ne $ct::Group) { break }
            if (($node.Current.ClassName -split '\s+') -ccontains 'shell-header-controls') {
                $inHeader = -not $node.Current.IsOffscreen -and $node.Current.ProcessId -eq $owner
                break
            }
        }
        if (-not $inHeader) { continue }
        foreach ($button in $bar.FindAll($scope::Children, $buttonCondition)) {
            if ($button.Current.IsOffscreen -or $button.Current.ProcessId -ne $owner) { continue }
            $tokens = $button.Current.ClassName -split '\s+'
            if ($tokens -cnotcontains 'px-conversation-title-inline' -or
                $tokens -cnotcontains 'text-conversation-title' -or
                $tokens -cnotcontains 'conversation-header-control') { continue }
            $bounds = $button.Current.BoundingRectangle
            if ($bounds.Width -le 0 -or $bounds.Height -le 0 -or
                -not $bounds.IntersectsWith($root.Current.BoundingRectangle) -or
                -not $bounds.IntersectsWith($node.Current.BoundingRectangle)) { continue }
            if ($null -ne $candidate) { return }
            $candidate = $button
            $toolbar = $bar
        }
    }
    if ($null -eq $candidate -or $candidate.Current.IsOffscreen) { return }
    $hash = Get-CodexTitleHash $candidate.Current.Name
    if ($hash) { return @{ Hash = $hash; Root = $root; Bar = $toolbar; Title = $candidate } }
}

function Get-CodexHeaderHash([long]$WindowHandle) {
    return (Find-CodexHeader $WindowHandle).Hash
}

# The pop-out helper dot-sources the same checks. UIA elements stay in-process.
if ($MyInvocation.InvocationName -ne '.') {
    try { $result = Get-CodexHeaderHash $WindowHandle } catch { $result = '' }
    [Console]::Out.WriteLine([string]$result)
}
