$ErrorActionPreference = 'Stop'
$oldTaskName = 'Lis-onTech - OS Banho e Tosa'
$taskName = 'Lis-onTech - Agente de Impressao'
$trayTaskName = 'Lis-onTech - Agente na bandeja'
$worker = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'grooming_print_agent.ps1')).Path
$tray = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'grooming_tray.ps1')).Path
$powerShell = (Get-Command powershell.exe).Source
$arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$worker`""
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
Unregister-ScheduledTask -TaskName $oldTaskName -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
$trayArguments = "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$tray`""
$trayAction = New-ScheduledTaskAction -Execute $powerShell -Argument $trayArguments
$trayTrigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$traySettings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $trayTaskName -Action $trayAction -Trigger $trayTrigger -Settings $traySettings -Principal $principal -Force | Out-Null
Write-Output "Agente de impressao instalado para receber PDFs da VPS."
Write-Output "Icone do agente configurado para iniciar junto com o Windows."
