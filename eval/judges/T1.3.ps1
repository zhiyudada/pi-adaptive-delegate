param(
    [Parameter(Mandatory = $true)][string]$Workspace,
    [Parameter(Mandatory = $true)][string]$RunDirectory
)
$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'judge.mjs') 'T1.3' $Workspace $RunDirectory
exit $LASTEXITCODE
