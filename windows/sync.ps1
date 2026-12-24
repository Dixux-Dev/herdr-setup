$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$cfg = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config\herdr-app' }
$logDir = Join-Path $env:LOCALAPPDATA 'herdr-sync'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'sync.log'

function Invoke-Robocopy {
    param([string]$Source, [string]$Destination, [string[]]$Options)
    robocopy $Source $Destination @Options /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE): $Source -> $Destination" }
}

try {
    git -C $repo pull --ff-only -q
    if ($LASTEXITCODE -ne 0) { throw "git pull failed ($LASTEXITCODE)" }

    Invoke-Robocopy (Join-Path $repo 'mods\projects') (Join-Path $cfg 'mods\projects') @('/MIR', '/XD', 'logos')
    Invoke-Robocopy (Join-Path $repo 'mods\git-graph') (Join-Path $cfg 'mods\git-graph') @('/MIR', '/XD', 'cache')
    Invoke-Robocopy (Join-Path $repo 'mods\new-menu') (Join-Path $cfg 'mods\new-menu') @('/MIR')
    Invoke-Robocopy (Join-Path $repo 'mods\worktree-close') (Join-Path $cfg 'mods\worktree-close') @('/MIR')
    Invoke-Robocopy (Join-Path $repo 'accounts\mod') (Join-Path $cfg 'mods\accounts') @('/MIR')
    Invoke-Robocopy (Join-Path $repo 'layouts') (Join-Path $cfg 'layouts') @('projects.json')
    Invoke-Robocopy (Join-Path $repo 'config') $cfg @('keys.json', 'settings.json')
    Invoke-Robocopy (Join-Path $repo 'config\themes') (Join-Path $cfg 'themes') @('/E')

    "$(Get-Date -Format s) ok $(git -C $repo rev-parse --short HEAD)" | Set-Content $log
}
catch {
    "$(Get-Date -Format s) error: $_" | Set-Content $log
    exit 1
}
