$ErrorActionPreference = 'Stop'

$printers = Get-CimInstance Win32_Printer | Sort-Object -Property @{ Expression = 'Default'; Descending = $true }, Name
if (-not $printers) {
    throw 'Nenhuma impressora instalada neste computador.'
}

$printers | Select-Object Name, Default, PrinterStatus, WorkOffline, PortName | Format-Table -AutoSize
