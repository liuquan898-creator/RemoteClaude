param([long]$WindowHandle)

# Windows PowerShell 5.1. Never print UIA values, names or errors to the caller.
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

# Read only the title of a minimized window. Never return a UIA element or
# use this path for input or pop-out. Closing requires an independently
# verified child window and a fresh match against its listed title.
function Get-CodexMinimizedHash([long]$WindowHandle) {
    if ($WindowHandle -le 0) { return }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $ae = [System.Windows.Automation.AutomationElement]
    $ct = [System.Windows.Automation.ControlType]
    $scope = [System.Windows.Automation.TreeScope]
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $root = $ae::FromHandle([IntPtr]$WindowHandle)
    $rc = $root.Current
    if ($rc.NativeWindowHandle -ne $WindowHandle -or $rc.ClassName -cne 'Chrome_WidgetWin_1' -or
        $rc.ControlType -ne $ct::Window -or !$walker.GetParent($root).Equals($ae::RootElement)) { return }
    $owner = $rc.ProcessId
    $process = Get-Process -Id $owner
    if ($process.Path -notmatch '\\OpenAI\.Codex_[^\\]+_2p2nqsd0c76g0\\app\\(ChatGPT|Codex)\.exe$') { return }
    $window = $root.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)
    if ($window.Current.WindowVisualState -ne 'Minimized') { return }

    # Chromium may prune the toolbar when minimized. Only the sole outer
    # document, reached through native panes back to this HWND, can stand in.
    $docCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Document)
    $docs = $root.FindAll($scope::Descendants, $docCondition)
    if ($docs.Count -ne 1) { return }
    $doc = $docs[0]
    if ($doc.Current.ProcessId -ne $owner -or !$doc.Current.IsEnabled) { return }
    $node = $walker.GetParent($doc)
    if ($node.Current.ClassName -cne 'Chrome_RenderWidgetHostHWND') { return }
    for ($depth = 0; $depth -lt 12 -and $node -and !$node.Equals($root); $depth++) {
        if ($node.Current.ControlType -ne $ct::Pane -or $node.Current.ProcessId -ne $owner) { return }
        $node = $walker.GetParent($node)
    }
    if (!$node -or !$node.Equals($root)) { return }
    $hash = Get-CodexTitleHash $doc.Current.Name
    if (!$hash) { return }

    $barCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::ToolBar)
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Button)
    $candidate = $null
    foreach ($bar in $doc.FindAll($scope::Descendants, $barCondition)) {
        foreach ($button in $bar.FindAll($scope::Children, $buttonCondition)) {
            $tokens = $button.Current.ClassName -split '\s+'
            if ($tokens -cnotcontains 'px-conversation-title-inline') { continue }
            if ($candidate -or $tokens -cnotcontains 'text-conversation-title' -or
                $tokens -cnotcontains 'conversation-header-control' -or
                $button.Current.ProcessId -ne $owner -or $bar.Current.ProcessId -ne $owner) { return }
            $node = $bar
            for ($depth = 0; $depth -lt 8; $depth++) {
                $node = $walker.GetParent($node)
                if (!$node -or $node.Current.ControlType -ne $ct::Group -or $node.Current.ProcessId -ne $owner) { return }
                if (($node.Current.ClassName -split '\s+') -ccontains 'shell-header-controls') {
                    $candidate = $button
                    break
                }
            }
            if (!$candidate -or (Get-CodexTitleHash $candidate.Current.Name) -cne $hash) { return }
        }
    }
    if (!$candidate -and $doc.Current.Name -in @('Codex', 'ChatGPT')) { return }
    if ($root.Current.NativeWindowHandle -eq $WindowHandle -and $root.Current.ProcessId -eq $owner -and
        $window.Current.WindowVisualState -eq 'Minimized' -and (Get-CodexTitleHash $doc.Current.Name) -ceq $hash) {
        return $hash
    }
}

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

# The image viewer hides the rest of the page from UIA. Never accept a window
# caption, the name of the image or the title of an embedded document.
function Get-CodexPreviewHash($root, $walker) {
    $ae = [System.Windows.Automation.AutomationElement]
    $ct = [System.Windows.Automation.ControlType]
    $scope = [System.Windows.Automation.TreeScope]
    $owner = $root.Current.ProcessId
    $docCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Document)
    $docs = $root.FindAll($scope::Descendants, $docCondition)
    if ($docs.Count -ne 1) { return }
    $doc = $docs[0]
    $view = $doc.Current
    if ($view.ProcessId -ne $owner -or $view.IsOffscreen -or !$view.IsEnabled -or
        $view.BoundingRectangle.IsEmpty -or !$view.BoundingRectangle.IntersectsWith($root.Current.BoundingRectangle)) { return }
    $hostPane = $walker.GetParent($doc)
    if ($hostPane.Current.ClassName -cne 'Chrome_RenderWidgetHostHWND') { return }
    $node = $hostPane
    for ($depth = 0; $depth -lt 12 -and $node -and !$node.Equals($root); $depth++) {
        if ($node.Current.ControlType -ne $ct::Pane -or $node.Current.ProcessId -ne $owner) { return }
        $node = $walker.GetParent($node)
    }
    if (!$node -or !$node.Equals($root)) { return }
    $hash = Get-CodexTitleHash $view.Name
    if (!$hash) { return }
    $dialogCondition = [System.Windows.Automation.PropertyCondition]::new($ae::IsDialogProperty, $true)
    $dialogs = $doc.FindAll($scope::Descendants, $dialogCondition)
    if ($dialogs.Count -ne 1) { return }
    $dialog = $dialogs[0]
    $d = $dialog.Current
    if ($d.IsOffscreen -or !$d.IsEnabled -or $d.ProcessId -ne $owner -or
        $d.Name -cnotin @('图片预览', '图像预览', 'Image preview') -or
        !$d.BoundingRectangle.IntersectsWith($view.BoundingRectangle)) { return }
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Button)
    $closeNames = @('关闭图片预览', '关闭图像预览', 'Close image preview')
    # The full-window viewer in Codex 26.1218 uses a shared viewer toolbar.
    if ($d.ControlType -eq $ct::Window -and ($d.ClassName -split '\s+') -ccontains 'codex-dialog' -and
        $d.BoundingRectangle.Equals($view.BoundingRectangle)) {
        $closeNames += @('关闭查看器', 'Close viewer')
    }
    $close = $null
    foreach ($button in $dialog.FindAll($scope::Descendants, $buttonCondition)) {
        $c = $button.Current
        if ($c.Name -cnotin $closeNames) { continue }
        if ($close -or $c.ProcessId -ne $owner -or $c.IsOffscreen -or !$c.IsEnabled -or
            $c.BoundingRectangle.Width -le 0 -or $c.BoundingRectangle.Height -le 0 -or
            !$c.BoundingRectangle.IntersectsWith($d.BoundingRectangle)) { return }
        $close = $button
    }
    if ($close -and !$dialog.Current.IsOffscreen -and (Get-CodexTitleHash $doc.Current.Name) -ceq $hash) { return $hash }
}

function Find-CodexHeader([long]$WindowHandle, [switch]$AllowPreview) {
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
    if ($null -eq $candidate) {
        if ($AllowPreview) {
            $preview = Get-CodexPreviewHash $root $walker
            if ($preview) { return @{ Hash = $preview } }
        }
        return
    }
    if ($candidate.Current.IsOffscreen) { return }
    $hash = Get-CodexTitleHash $candidate.Current.Name
    if ($hash) { return @{ Hash = $hash; Root = $root; Bar = $toolbar; Title = $candidate } }
}

function Get-CodexHeaderHash([long]$WindowHandle, [switch]$AllowPreview) {
    return (Find-CodexHeader $WindowHandle -AllowPreview:$AllowPreview).Hash
}

# The pop-out helper dot-sources the same checks. UIA elements stay in-process.
if ($MyInvocation.InvocationName -ne '.') {
    try { $result = Get-CodexHeaderHash $WindowHandle } catch { $result = '' }
    [Console]::Out.WriteLine([string]$result)
}
