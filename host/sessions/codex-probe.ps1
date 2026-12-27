# Plain HWND is strict. Only the host can opt into the image viewer with a 'p' prefix.
. (Join-Path $PSScriptRoot 'codex-header.ps1') -WindowHandle 0
while ($null -ne ($line = [Console]::ReadLine())) {
    $result = ''
    try {
        if ($line -cmatch '\A(p?)([1-9][0-9]{0,15})\z') {
            $result = Get-CodexHeaderHash ([long]$Matches[2]) -AllowPreview:($Matches[1] -ceq 'p')
        }
    } catch { $result = '' }
    [Console]::Out.WriteLine([string]$result)
}
