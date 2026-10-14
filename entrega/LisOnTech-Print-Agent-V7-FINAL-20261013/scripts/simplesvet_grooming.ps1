$ErrorActionPreference = 'Stop'
$rootDir = Split-Path -Parent $PSScriptRoot
$mutex = [Threading.Mutex]::new($false, 'Global\LisOnTechSimplesVetGrooming')
$acquired = $false

try {
    $acquired = $mutex.WaitOne(0)
    if (-not $acquired) {
        Write-Output 'OS_BANHO_TOSA outra execucao ainda esta ativa'
        exit 0
    }
    Set-Location -LiteralPath (Join-Path $rootDir 'rpa')
    & node.exe 'simplesvet-grooming-os.js'
    exit $LASTEXITCODE
} finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
