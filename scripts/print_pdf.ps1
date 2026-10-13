param(
    [Parameter(Mandatory = $true)][string]$PdfPath,
    [string]$ViewerPath = '',
    [string]$PrinterName = ''
)

$ErrorActionPreference = 'Stop'
$resolvedPdf = (Resolve-Path -LiteralPath $PdfPath).Path

if ($ViewerPath) {
    $resolvedViewer = (Resolve-Path -LiteralPath $ViewerPath).Path
    $arguments = if ($PrinterName) {
        @('-print-to', $PrinterName, '-silent', $resolvedPdf)
    } else {
        @('-print-to-default', '-silent', $resolvedPdf)
    }
    $process = Start-Process -FilePath $resolvedViewer -ArgumentList $arguments -PassThru -Wait -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "O visualizador retornou o codigo $($process.ExitCode)" }
    exit 0
}

if ($PrinterName) {
    throw 'Para escolher uma impressora pelo nome, configure também SIMPLESVET_GROOMING_PDF_VIEWER (SumatraPDF).'
}

$process = Start-Process -FilePath $resolvedPdf -Verb Print -PassThru
Start-Sleep -Seconds 15
if (-not $process.HasExited) {
    [void]$process.CloseMainWindow()
}
