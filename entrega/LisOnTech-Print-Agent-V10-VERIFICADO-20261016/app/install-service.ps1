Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$sourceRoot = $PSScriptRoot
$serviceName = 'LisOnTechPrintAgentV9'
$installRoot = Join-Path $env:ProgramData 'LisOnTech\PrintAgentV9\app'
$agentExe = Join-Path $installRoot 'LisOnTechPrintAgent.exe'
$configPath = Join-Path $installRoot 'secure\config.env'

function Set-ConfigValue([string]$Content, [string]$Name, [string]$Value) {
    $escaped = $Value.Replace('"', '\"')
    $line = "$Name=`"$escaped`""
    if ($Content -match "(?m)^$([Regex]::Escape($Name))=") {
        return [Regex]::Replace($Content, "(?m)^$([Regex]::Escape($Name))=.*$", $line)
    }
    return $Content.TrimEnd() + [Environment]::NewLine + $line + [Environment]::NewLine
}

function Install-Agent([string]$PrinterName) {
    $printer = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $PrinterName } | Select-Object -First 1
    if (-not $printer) { throw "Impressora nao encontrada: $PrinterName" }

    # Encerra a versao instalada antes de substituir o executavel. O Windows
    # mantem o arquivo do servico e o monitor da bandeja bloqueados enquanto
    # eles estao em execucao.
    foreach ($taskName in @('Lis-onTech - Agente de Impressao', 'Lis-onTech - Agente na bandeja', 'Lis-onTech - Monitor de Impressao V9')) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($taskName -ne 'Lis-onTech - Monitor de Impressao V9') {
            Disable-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
        }
    }
    if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
        Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
        (Get-Service -Name $serviceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
    }
    Get-CimInstance Win32_Process | Where-Object {
        ($_.CommandLine -and $_.CommandLine -like '*LisOnTech*GroomingAgent*') -or
        ($_.ExecutablePath -and $_.ExecutablePath -eq $agentExe)
    } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

    New-Item -ItemType Directory -Path $installRoot -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $sourceRoot 'LisOnTechPrintAgent.exe') -Destination $agentExe -Force
    Copy-Item -LiteralPath (Join-Path $sourceRoot 'SumatraPDF.exe') -Destination (Join-Path $installRoot 'SumatraPDF.exe') -Force
    New-Item -ItemType Directory -Path (Split-Path -Parent $configPath) -Force | Out-Null
    $template = Join-Path $sourceRoot 'secure\config.env.example'
    if (-not (Test-Path -LiteralPath $template)) { throw 'Configuracao do agente nao encontrada no pacote.' }
    $content = [IO.File]::ReadAllText($template)
    $content = Set-ConfigValue $content 'SIMPLESVET_GROOMING_PRINTER_NAME' $PrinterName
    $content = Set-ConfigValue $content 'SIMPLESVET_GROOMING_PDF_VIEWER' (Join-Path $installRoot 'SumatraPDF.exe')
    [IO.File]::WriteAllText($configPath, $content, [Text.UTF8Encoding]::new($false))

    $selfTest = Start-Process -FilePath $agentExe -ArgumentList '--self-test' -PassThru -Wait -WindowStyle Hidden
    if ($selfTest.ExitCode -ne 0) {
        throw "O autoteste nao conseguiu acessar a impressora ou o servidor. Consulte $env:ProgramData\LisOnTech\PrintAgentV9\agent.log"
    }

    if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
        & sc.exe delete $serviceName | Out-Null
        Start-Sleep -Seconds 2
    }
    $binary = '"' + $agentExe + '" --service'
    & sc.exe create $serviceName binPath= $binary start= auto DisplayName= 'Lis-onTech - Impressao Permanente V10' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Nao foi possivel criar o servico (codigo $LASTEXITCODE)." }
    & sc.exe description $serviceName 'Recebe da VPS e imprime O.S. Banho e Tosa mesmo sem o painel aberto.' | Out-Null
    & sc.exe failure $serviceName reset= 86400 actions= restart/5000/restart/15000/restart/30000 | Out-Null
    & sc.exe failureflag $serviceName 1 | Out-Null
    Start-Service -Name $serviceName
    (Get-Service -Name $serviceName).WaitForStatus('Running', [TimeSpan]::FromSeconds(20))

    $trayTask = 'Lis-onTech - Monitor de Impressao V9'
    $trayCommand = '"' + $agentExe + '" --tray'
    & schtasks.exe /Create /TN $trayTask /SC ONLOGON /TR $trayCommand /RL LIMITED /F | Out-Null
    Start-Process -FilePath $agentExe -ArgumentList '--tray'
}

$form = New-Object Windows.Forms.Form
$form.Text = 'Lis-onTech - Agente Permanente V10'
$form.StartPosition = 'CenterScreen'
$form.ClientSize = New-Object Drawing.Size(610, 330)
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.Font = New-Object Drawing.Font('Segoe UI', 10)
$form.Icon = [Drawing.Icon]::ExtractAssociatedIcon((Join-Path $sourceRoot 'LisOnTechPrintAgent.exe'))

$title = New-Object Windows.Forms.Label
$title.Text = 'Impressao permanente de O.S.'
$title.Font = New-Object Drawing.Font('Segoe UI Semibold', 18)
$title.AutoSize = $true
$title.Location = New-Object Drawing.Point(24, 20)
$form.Controls.Add($title)

$brand = New-Object Windows.Forms.PictureBox
$brand.Image = $form.Icon.ToBitmap()
$brand.SizeMode = 'Zoom'
$brand.Location = New-Object Drawing.Point(530, 14)
$brand.Size = New-Object Drawing.Size(52, 52)
$form.Controls.Add($brand)

$description = New-Object Windows.Forms.Label
$description.Text = 'Esta versao confirma a conclusao na fila do Windows. Se houver duvida, envia para verificacao em vez de repetir a O.S.'
$description.Location = New-Object Drawing.Point(27, 65)
$description.Size = New-Object Drawing.Size(550, 45)
$form.Controls.Add($description)

$label = New-Object Windows.Forms.Label
$label.Text = 'Escolha a impressora deste computador:'
$label.AutoSize = $true
$label.Location = New-Object Drawing.Point(27, 120)
$form.Controls.Add($label)

$printers = New-Object Windows.Forms.ComboBox
$printers.DropDownStyle = 'DropDownList'
$printers.Location = New-Object Drawing.Point(30, 148)
$printers.Size = New-Object Drawing.Size(550, 30)
$form.Controls.Add($printers)

@(Get-CimInstance Win32_Printer | Sort-Object -Property @{Expression='Default';Descending=$true},Name) | ForEach-Object { [void]$printers.Items.Add($_.Name) }
if ($printers.Items.Count) { $printers.SelectedIndex = 0 }

$status = New-Object Windows.Forms.Label
$status.Text = 'Pronto para instalar.'
$status.Location = New-Object Drawing.Point(30, 195)
$status.Size = New-Object Drawing.Size(550, 45)
$form.Controls.Add($status)

$install = New-Object Windows.Forms.Button
$install.Text = 'Instalar agente permanente'
$install.Location = New-Object Drawing.Point(30, 250)
$install.Size = New-Object Drawing.Size(270, 48)
$install.BackColor = [Drawing.Color]::FromArgb(20,110,190)
$install.ForeColor = [Drawing.Color]::White
$install.FlatStyle = 'Flat'
$form.Controls.Add($install)

$close = New-Object Windows.Forms.Button
$close.Text = 'Fechar'
$close.Location = New-Object Drawing.Point(410, 250)
$close.Size = New-Object Drawing.Size(170, 48)
$form.Controls.Add($close)

$install.Add_Click({
    $install.Enabled = $false
    $form.UseWaitCursor = $true
    try {
        $selected = [string]$printers.SelectedItem
        if (-not $selected) { throw 'Escolha uma impressora.' }
        $status.Text = 'Instalando e iniciando o servico...'
        [Windows.Forms.Application]::DoEvents()
        Install-Agent -PrinterName $selected
        $status.Text = 'Concluido. Agente V10 ativo e conectado.'
        [Windows.Forms.MessageBox]::Show('Agente V10 instalado, testado e iniciado com sucesso.', 'Lis-onTech', 'OK', 'Information') | Out-Null
    } catch {
        $status.Text = 'Falha: ' + $_.Exception.Message
        [Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Falha na instalacao', 'OK', 'Error') | Out-Null
        $install.Enabled = $true
    } finally {
        $form.UseWaitCursor = $false
    }
})
$close.Add_Click({ $form.Close() })
[void]$form.ShowDialog()
