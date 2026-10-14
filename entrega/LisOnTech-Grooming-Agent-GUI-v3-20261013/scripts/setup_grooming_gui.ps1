Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$rootDir = Split-Path -Parent $PSScriptRoot

function Find-Sumatra {
    @(
        (Join-Path $env:LOCALAPPDATA 'SumatraPDF\SumatraPDF.exe'),
        (Join-Path $env:ProgramFiles 'SumatraPDF\SumatraPDF.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'SumatraPDF\SumatraPDF.exe')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
}

function Find-Node {
    $command = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    $candidate = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (Test-Path -LiteralPath $candidate) { return $candidate }
    return $null
}

function Install-Package([string]$Id) {
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (-not $winget) { throw 'O instalador automatico do Windows (winget) nao esta disponivel.' }
    $process = Start-Process -FilePath $winget.Source -ArgumentList @(
        'install', '--id', $Id, '-e', '--silent',
        '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'
    ) -PassThru -Wait -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "A instalacao de $Id terminou com codigo $($process.ExitCode)." }
}

$form = New-Object Windows.Forms.Form
$form.Text = 'Lis-onTech - Instalacao do Agente de O.S.'
$form.StartPosition = 'CenterScreen'
$form.ClientSize = New-Object Drawing.Size(640, 500)
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.Font = New-Object Drawing.Font('Segoe UI', 10)

$title = New-Object Windows.Forms.Label
$title.Text = 'Agente de O.S. Banho e Tosa'
$title.Font = New-Object Drawing.Font('Segoe UI Semibold', 18)
$title.AutoSize = $true
$title.Location = New-Object Drawing.Point(24, 20)
$form.Controls.Add($title)

$description = New-Object Windows.Forms.Label
$description.Text = 'Escolha a impressora deste computador. O instalador cuidara das dependencias, da configuracao e da tarefa diaria das 05:00.'
$description.Location = New-Object Drawing.Point(27, 62)
$description.Size = New-Object Drawing.Size(580, 48)
$form.Controls.Add($description)

$printerLabel = New-Object Windows.Forms.Label
$printerLabel.Text = 'Impressora:'
$printerLabel.AutoSize = $true
$printerLabel.Location = New-Object Drawing.Point(27, 120)
$form.Controls.Add($printerLabel)

$printerBox = New-Object Windows.Forms.ComboBox
$printerBox.DropDownStyle = 'DropDownList'
$printerBox.Location = New-Object Drawing.Point(30, 145)
$printerBox.Size = New-Object Drawing.Size(575, 30)
$form.Controls.Add($printerBox)

$status = New-Object Windows.Forms.Label
$status.Text = 'Pronto para verificar o computador.'
$status.Location = New-Object Drawing.Point(30, 190)
$status.Size = New-Object Drawing.Size(575, 45)
$form.Controls.Add($status)

$log = New-Object Windows.Forms.RichTextBox
$log.Location = New-Object Drawing.Point(30, 235)
$log.Size = New-Object Drawing.Size(575, 155)
$log.ReadOnly = $true
$log.BackColor = [Drawing.Color]::White
$form.Controls.Add($log)

$installButton = New-Object Windows.Forms.Button
$installButton.Text = 'Instalar agente'
$installButton.Location = New-Object Drawing.Point(30, 415)
$installButton.Size = New-Object Drawing.Size(180, 48)
$installButton.BackColor = [Drawing.Color]::FromArgb(20, 110, 190)
$installButton.ForeColor = [Drawing.Color]::White
$installButton.FlatStyle = 'Flat'
$form.Controls.Add($installButton)

$testButton = New-Object Windows.Forms.Button
$testButton.Text = 'Imprimir pagina de teste'
$testButton.Location = New-Object Drawing.Point(220, 415)
$testButton.Size = New-Object Drawing.Size(210, 48)
$testButton.Enabled = $false
$form.Controls.Add($testButton)

$closeButton = New-Object Windows.Forms.Button
$closeButton.Text = 'Fechar'
$closeButton.Location = New-Object Drawing.Point(440, 415)
$closeButton.Size = New-Object Drawing.Size(165, 48)
$form.Controls.Add($closeButton)

function Add-Log([string]$Message) {
    $log.AppendText("$(Get-Date -Format 'HH:mm:ss')  $Message`r`n")
    $log.ScrollToCaret()
    [Windows.Forms.Application]::DoEvents()
}

try {
    $printers = @(Get-CimInstance Win32_Printer | Sort-Object -Property @{ Expression = 'Default'; Descending = $true }, Name)
    $physical = @($printers | Where-Object { $_.Name -notmatch 'PDF|XPS|Fax|OneNote' })
    $ordered = if ($physical.Count) { $physical + @($printers | Where-Object { $physical.Name -notcontains $_.Name }) } else { $printers }
    foreach ($printer in $ordered) { [void]$printerBox.Items.Add($printer.Name) }
    if ($printerBox.Items.Count) { $printerBox.SelectedIndex = 0 }
    else { throw 'Nenhuma impressora foi encontrada neste computador.' }
    $status.Text = 'Selecione a impressora e clique em Instalar agente.'
} catch {
    $status.Text = $_.Exception.Message
    $installButton.Enabled = $false
}

$installButton.Add_Click({
    $installButton.Enabled = $false
    $testButton.Enabled = $false
    $form.UseWaitCursor = $true
    try {
        $selectedPrinter = [string]$printerBox.SelectedItem
        if (-not $selectedPrinter) { throw 'Escolha uma impressora.' }

        Add-Log 'Verificando Node.js...'
        if (-not (Find-Node)) {
            Add-Log 'Instalando Node.js LTS automaticamente...'
            Install-Package 'OpenJS.NodeJS.LTS'
        }
        if (-not (Find-Node)) { throw 'Node.js nao foi localizado apos a instalacao.' }

        Add-Log 'Verificando SumatraPDF...'
        $viewer = Find-Sumatra
        if (-not $viewer) {
            Add-Log 'Instalando SumatraPDF automaticamente...'
            Install-Package 'SumatraPDF.SumatraPDF'
            $viewer = Find-Sumatra
        }
        if (-not $viewer) { throw 'SumatraPDF nao foi localizado apos a instalacao.' }

        Add-Log 'Instalando os componentes do agente...'
        $npm = Join-Path (Split-Path -Parent (Find-Node)) 'npm.cmd'
        $npmProcess = Start-Process -FilePath $npm -ArgumentList @('install', '--omit=dev') -WorkingDirectory (Join-Path $rootDir 'rpa') -PassThru -Wait -WindowStyle Hidden
        if ($npmProcess.ExitCode -ne 0) { throw "A instalacao dos componentes terminou com codigo $($npmProcess.ExitCode)." }

        Add-Log "Configurando a impressora $selectedPrinter..."
        & (Join-Path $PSScriptRoot 'configure_grooming_printer.ps1') -PrinterName $selectedPrinter -ViewerPath $viewer | ForEach-Object { Add-Log $_ }

        Add-Log 'Criando a execucao automatica das 05:00...'
        & (Join-Path $PSScriptRoot 'install_grooming_task.ps1') | ForEach-Object { Add-Log $_ }

        $status.Text = 'Instalacao concluida. O agente esta pronto.'
        Add-Log 'CONCLUIDO. Mantenha este usuario conectado ao Windows.'
        $testButton.Enabled = $true
        [Windows.Forms.MessageBox]::Show('Agente instalado com sucesso.', 'Lis-onTech', 'OK', 'Information') | Out-Null
    } catch {
        $status.Text = 'Nao foi possivel concluir a instalacao.'
        Add-Log "ERRO: $($_.Exception.Message)"
        [Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Falha na instalacao', 'OK', 'Error') | Out-Null
        $installButton.Enabled = $true
    } finally {
        $form.UseWaitCursor = $false
    }
})

$testButton.Add_Click({
    try {
        $selectedPrinter = [string]$printerBox.SelectedItem
        Start-Process -FilePath 'rundll32.exe' -ArgumentList @('printui.dll,PrintUIEntry', '/k', '/n', ('"' + $selectedPrinter + '"')) -Wait -WindowStyle Hidden
        Add-Log "Pagina de teste enviada para $selectedPrinter."
    } catch {
        [Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Falha no teste', 'OK', 'Error') | Out-Null
    }
})

$closeButton.Add_Click({ $form.Close() })
[void]$form.ShowDialog()
