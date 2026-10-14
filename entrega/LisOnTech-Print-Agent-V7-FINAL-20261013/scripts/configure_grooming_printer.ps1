param(
    [string]$PrinterName = '',
    [string]$ViewerPath = '',
    [string]$ConfigPath = '',
    [string]$TestPdfPath = ''
)

$ErrorActionPreference = 'Stop'
$rootDir = Split-Path -Parent $PSScriptRoot
if (-not $ConfigPath) { $ConfigPath = Join-Path $rootDir 'secure\config.env' }

$printers = @(Get-CimInstance Win32_Printer)
if (-not $PrinterName) {
    $defaultPrinter = $printers | Where-Object { $_.Default } | Select-Object -First 1
    if (-not $defaultPrinter) {
        & (Join-Path $PSScriptRoot 'list_printers.ps1')
        throw 'Informe -PrinterName com um dos nomes listados acima.'
    }
    $PrinterName = $defaultPrinter.Name
}

$printer = $printers | Where-Object { $_.Name -eq $PrinterName } | Select-Object -First 1
if (-not $printer) {
    & (Join-Path $PSScriptRoot 'list_printers.ps1')
    throw "Impressora nao encontrada: $PrinterName"
}

if (-not $ViewerPath) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'SumatraPDF\SumatraPDF.exe'),
        (Join-Path $env:ProgramFiles 'SumatraPDF\SumatraPDF.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'SumatraPDF\SumatraPDF.exe')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
    $ViewerPath = $candidates | Select-Object -First 1
}
if (-not $ViewerPath -or -not (Test-Path -LiteralPath $ViewerPath)) {
    throw 'SumatraPDF nao encontrado. Instale-o ou informe -ViewerPath com o caminho de SumatraPDF.exe.'
}

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    $example = Join-Path $rootDir 'secure\config.env.example'
    if (-not (Test-Path -LiteralPath $example)) { throw "Arquivo de configuracao base nao encontrado: $example" }
    Copy-Item -LiteralPath $example -Destination $ConfigPath
}

function Set-ConfigValue([string]$Content, [string]$Name, [string]$Value) {
    $escaped = $Value.Replace('"', '\"')
    $line = "$Name=`"$escaped`""
    if ($Content -match "(?m)^$([Regex]::Escape($Name))=") {
        return [Regex]::Replace($Content, "(?m)^$([Regex]::Escape($Name))=.*$", $line)
    }
    return $Content.TrimEnd() + [Environment]::NewLine + $line + [Environment]::NewLine
}

$resolvedConfig = (Resolve-Path -LiteralPath $ConfigPath).Path
$content = [IO.File]::ReadAllText($resolvedConfig)
$content = Set-ConfigValue $content 'SIMPLESVET_GROOMING_PRINTER_NAME' $PrinterName
$content = Set-ConfigValue $content 'SIMPLESVET_GROOMING_PDF_VIEWER' (Resolve-Path -LiteralPath $ViewerPath).Path
$content = Set-ConfigValue $content 'SIMPLESVET_GROOMING_PRINT_ENABLED' '1'
$content = Set-ConfigValue $content 'SIMPLESVET_GROOMING_ENABLED' '1'
[IO.File]::WriteAllText($resolvedConfig, $content, [Text.UTF8Encoding]::new($false))

Write-Output "IMPRESSORA_CONFIGURADA nome=`"$PrinterName`""
Write-Output "VISUALIZADOR_CONFIGURADO caminho=`"$((Resolve-Path -LiteralPath $ViewerPath).Path)`""

if ($TestPdfPath) {
    & (Join-Path $PSScriptRoot 'print_pdf.ps1') -PdfPath $TestPdfPath -ViewerPath $ViewerPath -PrinterName $PrinterName
}
