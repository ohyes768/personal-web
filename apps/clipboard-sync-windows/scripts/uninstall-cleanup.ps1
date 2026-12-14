param(
    [switch]$ClearLocalData,
    [string]$ExePath = ""
)

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $ExePath) {
    $candidate = Join-Path $projectRoot "dist\clipboard-sync.exe"
    if (Test-Path $candidate) {
        $ExePath = $candidate
    }
}

# Stop running clipboard-sync process if active so config/logs are not locked.
$running = Get-Process -Name "clipboard-sync" -ErrorAction SilentlyContinue
if ($running) {
    Write-Host "Stopping running clipboard-sync process..."
    $running | Stop-Process -Force
    Start-Sleep -Milliseconds 300
}

if ($ExePath -and (Test-Path $ExePath)) {
    $argsList = @("--uninstall-cleanup")
    if ($ClearLocalData) {
        $argsList += "--clear-local-data"
    }
    Write-Host "Running built-in uninstall cleanup via $ExePath..."
    & $ExePath @argsList
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host "Executable not found; running fallback Startup/LocalAppData cleanup..."
    $startupShortcut = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup\ClipboardSync.lnk"
    if (Test-Path $startupShortcut) {
        Remove-Item $startupShortcut -Force
    }
    if ($ClearLocalData) {
        $localDir = Join-Path $env:LOCALAPPDATA "ClipboardSync"
        if (Test-Path $localDir) {
            Remove-Item $localDir -Recurse -Force
        }
    }
    Write-Warning "Built executable not available: if credentials remain in Windows Credential Manager (ClipboardSync:*), remove them via Windows Credential Manager or run clipboard-sync.exe --uninstall-cleanup."
}

Write-Host "ClipboardSync uninstall cleanup complete."
