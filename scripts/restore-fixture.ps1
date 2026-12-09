param(
    [Parameter(Mandatory = $true)][string]$Task,
    [string]$OutputRoot
)
$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'eval-workspace.mjs') $Task $OutputRoot
exit $LASTEXITCODE
