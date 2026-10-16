Option Explicit
Dim shell, fso, base, scriptPath, command
Set shell = CreateObject("Shell.Application")
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = fso.BuildPath(base, "app\install-service.ps1")
command = "-NoProfile -STA -ExecutionPolicy Bypass -File """ & scriptPath & """"
shell.ShellExecute "powershell.exe", command, "", "runas", 1
