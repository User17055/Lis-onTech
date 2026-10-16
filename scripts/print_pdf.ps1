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

function Get-PrinterJobs {
    param([string]$Name)
    return @(Get-CimInstance Win32_PrintJob -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -like "$Name,*"
    })
}

function Get-PrinterCompletedCount {
    param([string]$Name)
    $current = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $Name } | Select-Object -First 1
    if (-not $current -or $null -eq $current.JobCountSinceLastReset) { return -1L }
    return [int64]$current.JobCountSinceLastReset
}

$initialJobs = @{}
foreach ($job in @(Get-PrinterJobs -Name $PrinterName)) {
    $initialJobs[[string]$job.Name] = $true
}
$initialCompletedCount = Get-PrinterCompletedCount -Name $PrinterName
$startedAt = Get-Date

if ($ViewerPath) {
    $resolvedViewer = (Resolve-Path -LiteralPath $ViewerPath).Path
    $arguments = @('-print-to', ('"' + $PrinterName + '"'), '-silent', ('"' + $resolvedPdf + '"'))
    $process = Start-Process -FilePath $resolvedViewer -ArgumentList $arguments -PassThru -WindowStyle Hidden
} else {
    if ($printerWasSpecified -and -not $selectedPrinter.Default) {
        throw 'Para imprimir em uma impressora que nao e a padrao, configure o SumatraPDF.'
    }
    $process = Start-Process -FilePath $resolvedPdf -Verb Print -PassThru -WindowStyle Hidden
}

$deadline = (Get-Date).AddSeconds(120)
$processExitedAt = $null
$observedJobs = @{}
$spoolerConfirmed = $false
while ((Get-Date) -lt $deadline) {
    Assert-PrinterReady -Name $PrinterName
    $process.Refresh()
    if ($process.HasExited -and $null -eq $processExitedAt) {
        $process.WaitForExit()
        $processExitedAt = Get-Date
        if ($process.ExitCode -ne 0) { throw "O visualizador retornou o codigo $($process.ExitCode)" }
    }

    $currentJobs = @(Get-PrinterJobs -Name $PrinterName)
    $currentNames = @{}
    foreach ($job in $currentJobs) {
        $jobName = [string]$job.Name
        $currentNames[$jobName] = $true
        if (-not $initialJobs.ContainsKey($jobName)) {
            $observedJobs[$jobName] = $true
            $jobState = "$($job.Status) $($job.JobStatus)"
            if ($jobState -match 'erro|error|offline|paper.?out|sem papel|paused|pausad|blocked|intervention') {
                throw "[REVISAO_MANUAL] A fila do Windows informou falha no trabalho: $jobState"
            }
        }
    }

    $trackedStillQueued = $false
    foreach ($jobName in $observedJobs.Keys) {
        if ($currentNames.ContainsKey($jobName)) { $trackedStillQueued = $true; break }
    }
    $completedCount = Get-PrinterCompletedCount -Name $PrinterName
    $counterAdvanced = $initialCompletedCount -ge 0 -and $completedCount -gt $initialCompletedCount
    if (($observedJobs.Count -gt 0 -and -not $trackedStillQueued) -or $counterAdvanced) {
        $spoolerConfirmed = $true
        break
    }

    if ($null -ne $processExitedAt -and ((Get-Date) - $processExitedAt).TotalSeconds -ge 15 -and $observedJobs.Count -eq 0) {
        throw '[REVISAO_MANUAL] O programa terminou, mas o Windows nao registrou o trabalho na fila da impressora'
    }
    Start-Sleep -Milliseconds 250
}

if (-not $process.HasExited) { [void]$process.CloseMainWindow() }
if (-not $spoolerConfirmed) {
    throw '[REVISAO_MANUAL] O trabalho permaneceu na fila ou nao teve conclusao confirmada em 120 segundos'
}
Assert-PrinterReady -Name $PrinterName
Write-Output "IMPRESSAO_CONFIRMADA impressora=`"$PrinterName`" arquivo=`"$([IO.Path]::GetFileName($resolvedPdf))`" validacao=`"windows_spooler_completed`""
