# Read native containment, process IDs and geometry only. The caller verifies
# the top-level Codex HWND and provides UIAutomation's RawViewWalker.
function Get-CodexDocument($root, $walker, [switch]$Minimized) {
    $ct = [System.Windows.Automation.ControlType]
    $owner = $root.Current.ProcessId
    $frame = $root.Current.BoundingRectangle
    if (!$owner -or $root.Current.ControlType -ne $ct::Window) { return }
    # Minimized renderers may retain their old bounds and briefly report
    # IsOffscreen=false. Their geometry must not distinguish sibling views.
    $visible = !$Minimized -and !$root.Current.IsOffscreen
    if ($visible -and (!$frame -or $frame.IsEmpty -or $frame.Width -le 0 -or $frame.Height -le 0)) { return }

    # Stop at each renderer's document. Embedded frames under it cannot be
    # the application surface. A browser WebContentsView may be a native
    # sibling, so neither enumeration order nor the PID alone is sufficient.
    $candidate = $null
    $level = @($root)
    $budget = 128
    for ($depth = 0; $level.Count -and $depth -le 12; $depth++) {
        $next = @()
        foreach ($parent in $level) {
            $node = $walker.GetFirstChild($parent)
            while ($node) {
                if (--$budget -lt 0) { return }
                $c = $node.Current
                if ($c.ProcessId -eq $owner -and $c.ControlType -eq $ct::Pane) {
                    $next += $node
                } elseif ($c.ControlType -eq $ct::Document -and $c.ProcessId -eq $owner -and
                    $parent.Current.ClassName -ceq 'Chrome_RenderWidgetHostHWND') {
                    # The outer Codex document fills the client area. Allow
                    # for Chromium rounding and the native resize borders.
                    $r = $c.BoundingRectangle
                    if (!$visible -or ($r -and !$r.IsEmpty -and
                        [Math]::Abs($r.Left - $frame.Left) -le 24 -and [Math]::Abs($r.Top - $frame.Top) -le 24 -and
                        [Math]::Abs($r.Right - $frame.Right) -le 24 -and [Math]::Abs($r.Bottom - $frame.Bottom) -le 24)) {
                        if ($candidate) { return }
                        $candidate = $node
                    }
                }
                $node = $walker.GetNextSibling($node)
            }
        }
        $level = $next
    }
    if ($level.Count -or !$candidate -or $root.Current.ProcessId -ne $owner) { return }
    return $candidate
}

# Chromium can expose nested documents with the same process ID as the app.
# Only the nearest Document is allowed to own the requested control.
function Get-CodexControlDocument($node, $walker) {
    if (!$node) { return }
    $ct = [System.Windows.Automation.ControlType]
    $owner = $node.Current.ProcessId
    for ($i = 0; $node -and $i -lt 48; $i++) {
        if ($node.Current.ProcessId -ne $owner) { return }
        if ($node.Current.ControlType -eq $ct::Document) { return $node }
        $node = $walker.GetParent($node)
    }
}

function Test-CodexDocumentChild($node, $doc, $walker) {
    if (!$doc -or !$node -or $node.Current.ProcessId -ne $doc.Current.ProcessId) { return $false }
    $nearest = Get-CodexControlDocument $node $walker
    return $nearest -and $nearest.Equals($doc)
}
