# Only return geometry. Do not read ValuePattern, TextPattern, window or message titles.
param([Parameter(Mandatory=$true)][long]$WindowHandle)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]::Descendants
$condition = [System.Windows.Automation.PropertyCondition]::new(
    $element::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

function Get-ChatBounds {
    $root = $element::FromHandle([IntPtr]$WindowHandle)
    $window = $root.Current.BoundingRectangle
    if ($window.IsEmpty) { return }
    foreach ($edit in $root.FindAll($scope, $condition)) {
        if ($edit.Current.ClassName -notmatch '(^|\s)ProseMirror(\s|$)' -or $edit.Current.IsOffscreen) { continue }
        $node = $edit
        $body = $null
        for ($i = 0; $i -lt 16; $i++) {
            $node = $walker.GetParent($node)
            if (!$node -or $node.Equals($root)) { break }
            $class = $node.Current.ClassName
            if ($class -match 'ComposerLayoutBody') { $body = $node.Current.BoundingRectangle }
            if ($body -and $class -match 'thread-scroll-container') {
                $area = $node.Current.BoundingRectangle
                if ($body.IsEmpty -or $area.IsEmpty -or !$window.Equals($root.Current.BoundingRectangle)) { break }
                return @([int]$body.Left, [int]$body.Right, [int]$area.Left, [int]$area.Top,
                         [int]$area.Right, [int]$area.Bottom, [int]$window.Left, [int]$window.Top,
                         [int]$window.Width, [int]$window.Height)
            }
        }
    }
}
while ($true) {
    try { $bounds = Get-ChatBounds } catch { $bounds = $null }
    [Console]::WriteLine('[' + ($bounds -join ',') + ']')
    Start-Sleep -Milliseconds 1200
}
