# Compatibility entry. A running bridge must be closed by its owner.
$ErrorActionPreference = 'Stop'
$bridgeDir = Split-Path -Parent $PSScriptRoot
$panelPort = 17890
$config = Join-Path $bridgeDir '.env'
if (Test-Path -LiteralPath $config) {
    $entry = Get-Content -LiteralPath $config -Encoding UTF8 |
        Where-Object { $_ -match '^\s*PANEL_PORT\s*=\s*(\d+)\s*$' } | Select-Object -Last 1
    if ($entry -and $entry -match '=\s*(\d+)') { $panelPort = [int]$Matches[1] }
}
if (Get-NetTCPConnection -LocalPort $panelPort -State Listen -ErrorAction SilentlyContinue) {
    throw 'Close your own bridge after its tasks finish and retry.'
}
& (Join-Path $bridgeDir 'qq-bot-tray.ps1')
