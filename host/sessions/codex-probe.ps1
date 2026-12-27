# One window handle per request. Never return UI text or retain UIA elements.
. (Join-Path $PSScriptRoot 'codex-header.ps1') -WindowHandle 0
while ($null -ne ($line = [Console]::ReadLine())) {
    $result = ''
    try {
        if ($line -cmatch '\A[1-9][0-9]{0,15}\z') { $result = Get-CodexHeaderHash ([long]$line) }
    } catch { $result = '' }
    [Console]::Out.WriteLine([string]$result)
}
