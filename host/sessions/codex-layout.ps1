# Only return geometry. Do not read ValuePattern, TextPattern, window or message titles.
param([Parameter(Mandatory=$true)][long]$WindowHandle)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'codex-document.ps1')
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]::Descendants
$condition = [System.Windows.Automation.PropertyCondition]::new(
    $element::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

function Get-ChatBounds($root) {
    $window = $root.Current.BoundingRectangle
    if ($window.IsEmpty -or $root.Current.IsOffscreen -or $root.Current.NativeWindowHandle -ne $WindowHandle) { return }
    $doc = Get-CodexDocument $root $walker
    if (!$doc -or $doc.Current.IsOffscreen -or !$doc.Current.IsEnabled) { return }
    $bounds = $null
    foreach ($edit in $doc.FindAll($scope, $condition)) {
        if ($edit.Current.ClassName -notmatch '(^|\s)ProseMirror(\s|$)' -or $edit.Current.IsOffscreen -or
            !(Test-CodexDocumentChild $edit $doc $walker)) { continue }
        $node = $edit
        $body = $null
        for ($i = 0; $i -lt 16; $i++) {
            $node = $walker.GetParent($node)
            if (!$node -or $node.Equals($doc) -or $node.Current.IsOffscreen) { break }
            $class = $node.Current.ClassName
            if ($class -match 'transcriptContent|bg-user-message') { break }
            if ($class -match '(^|\s)ComposerLayoutBody(?:-[\w-]+)?(\s|$)') { $body = $node.Current.BoundingRectangle }
            if ($class -match '(^|\s)thread-scroll-container(\s|$)') {
                $area = $node.Current.BoundingRectangle
                if (!$body -or $body.IsEmpty -or $area.IsEmpty) { break }
                if ($bounds) { return }
                $bounds = @([int]$body.Left, [int]$body.Right, [int]$area.Left, [int]$area.Top,
                         [int]$area.Right, [int]$area.Bottom, [int]$window.Left, [int]$window.Top,
                         [int]$window.Width, [int]$window.Height)
                break
            }
        }
    }
    if ($window.Equals($root.Current.BoundingRectangle)) { return $bounds }
}
while ($true) {
    try { $bounds = Get-ChatBounds ($element::FromHandle([IntPtr]$WindowHandle)) } catch { $bounds = $null }
    [Console]::WriteLine('[' + ($bounds -join ',') + ']')
    Start-Sleep -Milliseconds 1200
}
