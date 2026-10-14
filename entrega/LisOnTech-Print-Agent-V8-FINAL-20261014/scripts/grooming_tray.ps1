Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$rootDir = Split-Path -Parent $PSScriptRoot
$mutex = [Threading.Mutex]::new($false, 'Local\LisOnTechGroomingTray')
$acquired = $false

try {
    $acquired = $mutex.WaitOne(0)
    if (-not $acquired) { exit 0 }

    $icon = New-Object Windows.Forms.NotifyIcon
    $icon.Icon = [Drawing.SystemIcons]::Application
    $icon.Text = 'Lis-onTech - O.S. Banho e Tosa'
    $icon.Visible = $true

    function Start-PrintAgent {
        $worker = Join-Path $PSScriptRoot 'grooming_print_agent.ps1'
        if (-not (Test-Path -LiteralPath $worker)) { throw "Agente de impressao nao encontrado: $worker" }
        Start-Process powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $worker + '"')) -WindowStyle Hidden
    }
    Start-PrintAgent

    $menu = New-Object Windows.Forms.ContextMenuStrip
    $statusItem = $menu.Items.Add('Agente de impressao conectado a VPS')
    $statusItem.Enabled = $false
    [void]$menu.Items.Add('-')
    $panelItem = $menu.Items.Add('Abrir painel')
    $folderItem = $menu.Items.Add('Abrir pasta de PDFs')
    $runItem = $menu.Items.Add('Verificar fila agora')
    [void]$menu.Items.Add('-')
    $exitItem = $menu.Items.Add('Ocultar ate o proximo login')
    $icon.ContextMenuStrip = $menu

    $panelItem.Add_Click({ Start-Process 'https://andrejrs.com.br/painel/?pagina=config' })
    $folderItem.Add_Click({
        $folder = Join-Path $rootDir 'storage\grooming-os'
        if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Path $folder -Force | Out-Null }
        Start-Process explorer.exe -ArgumentList ('"' + $folder + '"')
    })
    $runItem.Add_Click({
        try {
            Start-PrintAgent
            $icon.ShowBalloonTip(4000, 'Lis-onTech', 'Fila de impressao conectada.', [Windows.Forms.ToolTipIcon]::Info)
        } catch {
            [Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Lis-onTech', 'OK', 'Error') | Out-Null
        }
    })

    $context = New-Object Windows.Forms.ApplicationContext
    $exitItem.Add_Click({
        $icon.Visible = $false
        $context.ExitThread()
    })
    $icon.Add_DoubleClick({ Start-Process 'https://andrejrs.com.br/painel/?pagina=config' })
    $icon.ShowBalloonTip(5000, 'Lis-onTech', 'Agente de impressao conectado a VPS.', [Windows.Forms.ToolTipIcon]::Info)
    [Windows.Forms.Application]::Run($context)
} finally {
    if ($icon) { $icon.Visible = $false; $icon.Dispose() }
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
