param(
    [Parameter(Mandatory = $true)][ValidateSet('A','B','C')][string]$Group,
    [Parameter(Mandatory = $true)][string]$Task,
    [string]$Config,
    [string]$OutputRoot,
    [switch]$Mock,
    [switch]$NoDelegate
)
$ErrorActionPreference = 'Stop'
$driverArgs = @((Join-Path $PSScriptRoot 'run-eval-task.ts'), '--group', $Group, '--task', $Task)
if ($Config) { $driverArgs += @('--config', $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Config)) }
if ($OutputRoot) { $driverArgs += @('--output', $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputRoot)) }
if ($Mock) { $driverArgs += '--mock' }
if ($NoDelegate) { $driverArgs += '--no-delegate' }
Push-Location (Join-Path $PSScriptRoot '..')
try {
    & node --import tsx @driverArgs
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $code
