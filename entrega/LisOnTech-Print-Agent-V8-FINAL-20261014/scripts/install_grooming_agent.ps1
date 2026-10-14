param(
    [string]$PrinterName = '',
    [string]$ViewerPath = '',
    [string]$TestPdfPath = ''
)

$ErrorActionPreference = 'Stop'
$rootDir = Split-Path -Parent $PSScriptRoot

if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
    throw 'Node.js nao encontrado. Instale a versao LTS do Node.js e execute novamente.'
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw 'npm nao encontrado. Reinstale o Node.js LTS com o npm.'
}

Push-Location (Join-Path $rootDir 'rpa')
try {
    & npm.cmd install --omit=dev
    if ($LASTEXITCODE -ne 0) { throw "npm install terminou com codigo $LASTEXITCODE" }
} finally {
    Pop-Location
}

$printerArgs = @{}
if ($PrinterName) { $printerArgs.PrinterName = $PrinterName }
if ($ViewerPath) { $printerArgs.ViewerPath = $ViewerPath }
if ($TestPdfPath) { $printerArgs.TestPdfPath = $TestPdfPath }
& (Join-Path $PSScriptRoot 'configure_grooming_printer.ps1') @printerArgs
& (Join-Path $PSScriptRoot 'install_grooming_task.ps1')

Write-Output 'AGENTE_INSTALADO O computador deve permanecer ligado e com o usuario conectado ao Windows.'
