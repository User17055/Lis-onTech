$ErrorActionPreference = 'Stop'
$rootDir = Split-Path -Parent $PSScriptRoot
$mutex = [Threading.Mutex]::new($false, 'Global\LisOnTechGroomingPrintAgent')
$acquired = $false

try {
    $acquired = $mutex.WaitOne(0)
    if (-not $acquired) { exit 0 }
    Set-Location -LiteralPath (Join-Path $rootDir 'rpa')
    & node.exe 'grooming-print-agent.js'
    exit $LASTEXITCODE
} finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
