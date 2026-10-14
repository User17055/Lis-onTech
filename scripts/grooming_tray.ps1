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

    $menu = New-Object Windows.Forms.ContextMenuStrip
    $statusItem = $menu.Items.Add('Agente ativo - rotina diaria as 05:00')
    $statusItem.Enabled = $false
    [void]$menu.Items.Add('-')
    $panelItem = $menu.Items.Add('Abrir painel')
    $folderItem = $menu.Items.Add('Abrir pasta de PDFs')
    $runItem = $menu.Items.Add('Executar agora')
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
            $worker = Join-Path $PSScriptRoot 'simplesvet_grooming.ps1'
            Start-Process powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $worker + '"')) -WindowStyle Hidden
            $icon.ShowBalloonTip(4000, 'Lis-onTech', 'A rotina de O.S. foi iniciada.', [Windows.Forms.ToolTipIcon]::Info)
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
    $icon.ShowBalloonTip(5000, 'Lis-onTech', 'Agente de O.S. ativo em segundo plano.', [Windows.Forms.ToolTipIcon]::Info)
    [Windows.Forms.Application]::Run($context)
} finally {
    if ($icon) { $icon.Visible = $false; $icon.Dispose() }
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
