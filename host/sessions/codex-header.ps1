param([long]$WindowHandle)

# Windows PowerShell 5.1. Never print UIA values, names or errors to the caller.
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'codex-document.ps1')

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
    $doc = Get-CodexDocument $root $walker -Minimized
    if (!$doc -or $doc.Current.ProcessId -ne $owner -or !$doc.Current.IsEnabled) { return }
    $hash = Get-CodexTitleHash $doc.Current.Name
    if (!$hash) { return }

    $barCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::ToolBar)
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Button)
    $candidate = $null
    foreach ($bar in $doc.FindAll($scope::Descendants, $barCondition)) {
        # Ignore a real embedded document, but never treat an inconsistent
        # process or missing parent chain as a pruned chat toolbar.
        $nearest = Get-CodexControlDocument $bar $walker
        if (!$nearest) { return }
        if (!$nearest.Equals($doc)) { continue }
        foreach ($button in $bar.FindAll($scope::Descendants, $buttonCondition)) {
            $tokens = $button.Current.ClassName -split '\s+'
            if ($tokens -cnotcontains 'px-conversation-title-inline') { continue }
            if (!(Test-CodexTitleChild $button $bar $walker -Minimized)) { continue }
            if ($candidate -or $tokens -cnotcontains 'text-conversation-title' -or
                $tokens -cnotcontains 'conversation-header-control' -or
                $button.Current.ProcessId -ne $owner -or $bar.Current.ProcessId -ne $owner -or
                !(Get-CodexHeaderContainer $bar $doc $walker -Minimized) -or
                (Get-CodexTitleHash $button.Current.Name) -cne $hash) { return }
            $candidate = $button
        }
    }
    if (!$candidate -and $doc.Current.Name -in @('Codex', 'ChatGPT')) { return }
    if ($root.Current.NativeWindowHandle -eq $WindowHandle -and $root.Current.ProcessId -eq $owner -and
        $window.Current.WindowVisualState -eq 'Minimized' -and $doc.Equals((Get-CodexDocument $root $walker -Minimized)) -and
        (Get-CodexTitleHash $doc.Current.Name) -ceq $hash) {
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
    $doc = Get-CodexDocument $root $walker
    if (!$doc) { return }
    $view = $doc.Current
    if ($view.ProcessId -ne $owner -or $view.IsOffscreen -or !$view.IsEnabled -or
        $view.BoundingRectangle.IsEmpty -or !$view.BoundingRectangle.IntersectsWith($root.Current.BoundingRectangle)) { return }
    $hash = Get-CodexTitleHash $view.Name
    if (!$hash) { return }
    $dialogCondition = [System.Windows.Automation.PropertyCondition]::new($ae::IsDialogProperty, $true)
    $dialog = $null
    foreach ($item in $doc.FindAll($scope::Descendants, $dialogCondition)) {
        if (!(Test-CodexDocumentChild $item $doc $walker)) { continue }
        if ($dialog) { return }
        $dialog = $item
    }
    if (!$dialog) { return }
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
        if (!(Test-CodexDocumentChild $button $doc $walker)) { continue }
        if ($close -or $c.ProcessId -ne $owner -or $c.IsOffscreen -or !$c.IsEnabled -or
            $c.BoundingRectangle.Width -le 0 -or $c.BoundingRectangle.Height -le 0 -or
            !$c.BoundingRectangle.IntersectsWith($d.BoundingRectangle)) { return }
        $close = $button
    }
    if ($close -and !$dialog.Current.IsOffscreen -and $doc.Equals((Get-CodexDocument $root $walker)) -and
        (Get-CodexTitleHash $doc.Current.Name) -ceq $hash) { return $hash }
}

function Test-CodexTitleChild($button, $bar, $walker, [switch]$Minimized) {
    # Only layout groups may sit between the title and its own toolbar.
    $ct = [System.Windows.Automation.ControlType]
    $node = $walker.GetParent($button)
    for ($depth = 0; $node -and $node.Current.ControlType -eq $ct::Group -and $depth -lt 12; $depth++) {
        if ($node.Current.ProcessId -ne $bar.Current.ProcessId -or (!$Minimized -and $node.Current.IsOffscreen)) { return $false }
        $node = $walker.GetParent($node)
    }
    return $node -and $node.Equals($bar)
}

# In split view the chat title and the layout buttons can move into nested
# layout groups. Never cross a document, dialog or unrelated control.
function Get-CodexHeaderContainer($control, $doc, $walker, [switch]$Minimized) {
    $ct = [System.Windows.Automation.ControlType]
    $node = $control
    for ($depth = 0; $depth -lt 20; $depth++) {
        $node = $walker.GetParent($node)
        if (!$node) { return }
        $c = $node.Current
        if ($c.ControlType -notin @($ct::Group, $ct::ToolBar) -or $c.ProcessId -ne $doc.Current.ProcessId -or
            (!$Minimized -and ($c.IsOffscreen -or !$c.IsEnabled))) { return }
        if ($c.ControlType -eq $ct::Group -and ($c.ClassName -split '\s+') -ccontains 'shell-header-controls') {
            if (Test-CodexDocumentChild $node $doc $walker) { return $node }
            return
        }
    }
}

# Full-width and floating panels can remove the real chat button from UIA.
# Only explicit window identification may use this, never typing or pop-out.
# Look for the workspace layout switch in the app header, not the tab name.
function Get-CodexPanelHash($root, $doc, $walker) {
    $ae = [System.Windows.Automation.AutomationElement]
    $ct = [System.Windows.Automation.ControlType]
    $scope = [System.Windows.Automation.TreeScope]
    $view = $doc.Current
    if ($view.Name -in @('Codex','ChatGPT')) { return }
    $hash = Get-CodexTitleHash $view.Name
    if (!$hash) { return }
    $labels = @(
        'Hide tabs', 'Enter split view', 'Exit full view', 'Close panel',
        '隐藏标签页', '进入分屏视图', '退出全屏视图', '关闭面板',
        '隱藏分頁', '進入分割檢視', '結束全畫面檢視', '退出全畫面檢視', '關閉面板'
    )
    $conditions = foreach ($label in $labels) {
        [System.Windows.Automation.PropertyCondition]::new($ae::NameProperty, $label)
    }
    $layout = [System.Windows.Automation.OrCondition]::new([System.Windows.Automation.Condition[]]$conditions)
    $switch = $null
    foreach ($button in $doc.FindAll($scope::Descendants, $layout)) {
        $b = $button.Current
        if ($b.ControlType -ne $ct::Button -or $b.Name -cnotin $labels -or $b.ProcessId -ne $view.ProcessId -or
            $b.IsOffscreen -or !$b.IsEnabled -or $b.BoundingRectangle.Width -le 0 -or $b.BoundingRectangle.Height -le 0 -or
            !$b.BoundingRectangle.IntersectsWith($view.BoundingRectangle)) { continue }
        $tokens = $b.ClassName -split '\s+'
        if ($tokens -cnotcontains 'conversation-header-control' -and $tokens -cnotcontains 'button-toolbar') { continue }
        $group = Get-CodexHeaderContainer $button $doc $walker
        if (!$group -or !$b.BoundingRectangle.IntersectsWith($group.Current.BoundingRectangle)) { continue }
        $switch = $button
        break
    }
    if (!$switch) { return }
    $dialog = [System.Windows.Automation.PropertyCondition]::new($ae::IsDialogProperty, $true)
    foreach ($item in $doc.FindAll($scope::Descendants, $dialog)) {
        if (!$item.Current.IsOffscreen -and (Test-CodexDocumentChild $item $doc $walker)) { return }
    }
    if ($switch.Current.Name -cnotin $labels -or $switch.Current.IsOffscreen -or !$switch.Current.IsEnabled -or
        !(Get-CodexHeaderContainer $switch $doc $walker) -or !$doc.Equals((Get-CodexDocument $root $walker)) -or
        $doc.Current.IsOffscreen -or !$doc.Current.IsEnabled -or (Get-CodexTitleHash $doc.Current.Name) -cne $hash) { return }
    return $hash
}

function Find-CodexHeader([long]$WindowHandle, [switch]$AllowPreview, [switch]$AllowPanel) {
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

    $doc = Get-CodexDocument $root $walker
    if (!$doc -or $doc.Current.IsOffscreen -or !$doc.Current.IsEnabled) { return }
    $barCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::ToolBar)
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Button)
    $candidate = $null
    foreach ($bar in $doc.FindAll($scope::Descendants, $barCondition)) {
        if ($bar.Current.IsOffscreen -or !$bar.Current.IsEnabled -or $bar.Current.ProcessId -ne $owner) { continue }
        $group = Get-CodexHeaderContainer $bar $doc $walker
        if (!$group) { continue }
        foreach ($button in $bar.FindAll($scope::Descendants, $buttonCondition)) {
            if ($button.Current.IsOffscreen -or $button.Current.ProcessId -ne $owner) { continue }
            $tokens = $button.Current.ClassName -split '\s+'
            if ($tokens -cnotcontains 'px-conversation-title-inline' -or
                $tokens -cnotcontains 'text-conversation-title' -or
                $tokens -cnotcontains 'conversation-header-control') { continue }
            if (!(Test-CodexTitleChild $button $bar $walker)) { continue }
            # Other workspace toolbars can use the same title styling. In
            # unrecognised locales require agreement with the outer title.
            if ($bar.Current.Name -cnotin @('聊天工具栏', '對話工具列', 'Chat toolbar') -and
                $button.Current.Name -cne $doc.Current.Name) { continue }
            $bounds = $button.Current.BoundingRectangle
            if ($bounds.Width -le 0 -or $bounds.Height -le 0 -or
                -not $bounds.IntersectsWith($root.Current.BoundingRectangle) -or
                -not $bounds.IntersectsWith($group.Current.BoundingRectangle)) { continue }
            if (!$button.Current.IsEnabled -or $null -ne $candidate) { return }
            $candidate = $button
            $toolbar = $bar
        }
    }
    if ($null -eq $candidate) {
        if ($AllowPanel) {
            $panel = Get-CodexPanelHash $root $doc $walker
            if ($panel) { return @{ Hash = $panel } }
        }
        if ($AllowPreview) {
            $preview = Get-CodexPreviewHash $root $walker
            if ($preview) { return @{ Hash = $preview } }
        }
        return
    }
    if ($candidate.Current.IsOffscreen -or !(Test-CodexDocumentChild $candidate $doc $walker)) { return }
    $hash = Get-CodexTitleHash $candidate.Current.Name
    if ($hash) { return @{ Hash = $hash; Root = $root; Bar = $toolbar; Title = $candidate; Document = $doc; Walker = $walker } }
}

function Get-CodexHeaderHash([long]$WindowHandle, [switch]$AllowPreview, [switch]$AllowPanel) {
    return (Find-CodexHeader $WindowHandle -AllowPreview:$AllowPreview -AllowPanel:$AllowPanel).Hash
}

# The pop-out helper dot-sources the same checks. UIA elements stay in-process.
if ($MyInvocation.InvocationName -ne '.') {
    try { $result = Get-CodexHeaderHash $WindowHandle } catch { $result = '' }
    [Console]::Out.WriteLine([string]$result)
}
