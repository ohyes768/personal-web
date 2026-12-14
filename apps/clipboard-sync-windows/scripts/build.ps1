param(
    [string]$Output = "dist\clipboard-sync.exe",
    [string]$Arch = "amd64"
)

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location $projectRoot
try {
    $outPath = if ([System.IO.Path]::IsPathRooted($Output)) { $Output } else { Join-Path $projectRoot $Output }
    $outDir = Split-Path -Parent $outPath
    if ($outDir -and -not (Test-Path $outDir)) {
        New-Item -ItemType Directory -Path $outDir -Force | Out-Null
    }

    $env:CGO_ENABLED = "0"
    $env:GOOS = "windows"
    $env:GOARCH = $Arch

    Write-Host "Running go vet..."
    go vet ./...
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "Building $outPath (windows/$Arch, CGO_ENABLED=0, -H=windowsgui)..."
    go build -trimpath -ldflags="-s -w -H=windowsgui" -o $outPath ./cmd/clipboard-sync
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $item = Get-Item $outPath
    Write-Host ("Built successfully: {0} ({1:N0} bytes)" -f $item.FullName, $item.Length)
}
finally {
    Pop-Location
}
