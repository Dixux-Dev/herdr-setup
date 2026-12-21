$ErrorActionPreference = 'Stop'

$sync = Join-Path $PSScriptRoot 'sync.ps1'
$cfg = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config\herdr-app' }

$backup = Join-Path $cfg (".backups\" + (Get-Date -Format 'yyyyMMddHHmmss'))
foreach ($name in @('keys.json', 'settings.json')) {
    $file = Join-Path $cfg $name
    if (Test-Path $file) {
        New-Item -ItemType Directory -Force -Path $backup | Out-Null
        Copy-Item $file $backup
    }
}

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $sync
if ($LASTEXITCODE -ne 0) { Get-Content (Join-Path $env:LOCALAPPDATA 'herdr-sync\sync.log'); exit 1 }

$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$sync`""
$triggers = @(
    (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
    (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5))
)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName 'HerdrSync' -Action $action -Trigger $triggers -Settings $settings -Description 'Pull herdr-setup and apply it to the Herdr config' -Force | Out-Null

Write-Host "HerdrSync installed. Config: $cfg"
Write-Host "Last run: $(Get-Content (Join-Path $env:LOCALAPPDATA 'herdr-sync\sync.log'))"
