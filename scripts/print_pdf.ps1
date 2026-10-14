param(
    [Parameter(Mandatory = $true)][string]$PdfPath,
    [string]$ViewerPath = '',
    [string]$PrinterName = ''
)

$ErrorActionPreference = 'Stop'
$resolvedPdf = (Resolve-Path -LiteralPath $PdfPath).Path
$printerWasSpecified = [bool]$PrinterName
if ([IO.Path]::GetExtension($resolvedPdf) -ne '.pdf') {
    throw "O arquivo para impressao nao e PDF: $resolvedPdf"
}

$header = [IO.File]::ReadAllBytes($resolvedPdf)
if ($header.Length -lt 5 -or [Text.Encoding]::ASCII.GetString($header, 0, 5) -ne '%PDF-') {
    throw "O arquivo nao possui um cabecalho PDF valido: $resolvedPdf"
}

if ($PrinterName) {
    $selectedPrinter = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $PrinterName } | Select-Object -First 1
    if (-not $selectedPrinter) { throw "Impressora nao encontrada no Windows: $PrinterName" }
} else {
    $selectedPrinter = Get-CimInstance Win32_Printer | Where-Object { $_.Default } | Select-Object -First 1
    if (-not $selectedPrinter) { throw 'Nenhuma impressora padrao esta configurada no Windows.' }
    $PrinterName = $selectedPrinter.Name
}

if ($selectedPrinter.WorkOffline) {
    throw "A impressora esta offline: $PrinterName"
}

function Assert-PrinterReady {
    param([string]$Name)
    $current = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $Name } | Select-Object -First 1
    if (-not $current) { throw "A impressora desapareceu do Windows: $Name" }
    if ($current.WorkOffline -or $current.PrinterStatus -in @(6, 7)) {
        throw "A impressora nao confirmou disponibilidade: $Name"
    }
    if ($current.DetectedErrorState -in @(4, 6, 7, 8, 9, 10, 11)) {
        throw "A impressora informou erro fisico (codigo $($current.DetectedErrorState)): $Name"
    }
}

Assert-PrinterReady -Name $PrinterName

if ($ViewerPath) {
    $resolvedViewer = (Resolve-Path -LiteralPath $ViewerPath).Path
    $arguments = @('-print-to', ('"' + $PrinterName + '"'), '-silent', ('"' + $resolvedPdf + '"'))
    $process = Start-Process -FilePath $resolvedViewer -ArgumentList $arguments -PassThru -Wait -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "O visualizador retornou o codigo $($process.ExitCode)" }
    Start-Sleep -Seconds 2
    Assert-PrinterReady -Name $PrinterName
    Write-Output "IMPRESSAO_CONFIRMADA impressora=`"$PrinterName`" arquivo=`"$([IO.Path]::GetFileName($resolvedPdf))`" validacao=`"windows_spooler`""
    exit 0
}

if ($printerWasSpecified -and -not $selectedPrinter.Default) {
    throw 'Para imprimir em uma impressora que nao e a padrao, configure o SumatraPDF.'
}

$process = Start-Process -FilePath $resolvedPdf -Verb Print -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 15
if (-not $process.HasExited) {
    [void]$process.CloseMainWindow()
}
Assert-PrinterReady -Name $PrinterName
Write-Output "IMPRESSAO_CONFIRMADA impressora=`"$PrinterName`" arquivo=`"$([IO.Path]::GetFileName($resolvedPdf))`" validacao=`"windows_spooler`""
