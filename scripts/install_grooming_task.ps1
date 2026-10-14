$ErrorActionPreference = 'Stop'
$taskName = 'Lis-onTech - OS Banho e Tosa'
$trayTaskName = 'Lis-onTech - Agente na bandeja'
$worker = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'simplesvet_grooming.ps1')).Path
$tray = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'grooming_tray.ps1')).Path
$powerShell = (Get-Command powershell.exe).Source
$arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$worker`""
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments
$trigger = New-ScheduledTaskTrigger -Daily -At '05:00'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 4)
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
$trayArguments = "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$tray`""
$trayAction = New-ScheduledTaskAction -Execute $powerShell -Argument $trayArguments
$trayTrigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$traySettings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $trayTaskName -Action $trayAction -Trigger $trayTrigger -Settings $traySettings -Principal $principal -Force | Out-Null
Write-Output "Tarefa '$taskName' instalada para 05:00. O usuario deve permanecer conectado ao Windows para imprimir."
Write-Output "Icone do agente configurado para iniciar junto com o Windows."
