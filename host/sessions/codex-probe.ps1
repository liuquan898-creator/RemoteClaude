# Plain HWND is strict. 'p' allows preview. 'm' requests a minimized display hint only.
. (Join-Path $PSScriptRoot 'codex-header.ps1') -WindowHandle 0
while ($null -ne ($line = [Console]::ReadLine())) {
    $result = ''
    try {
        if ($line -cmatch '\Am([1-9][0-9]{0,15})\z') {
            $result = Get-CodexMinimizedHash ([long]$Matches[1])
        } elseif ($line -cmatch '\A(p?)([1-9][0-9]{0,15})\z') {
            $result = Get-CodexHeaderHash ([long]$Matches[2]) -AllowPreview:($Matches[1] -ceq 'p')
        }
    } catch { $result = '' }
    [Console]::Out.WriteLine([string]$result)
}
