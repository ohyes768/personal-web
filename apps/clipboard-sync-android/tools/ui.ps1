# Minimal adb UI driver for manual-loop verification (debug builds only).
param([Parameter(Mandatory)][ValidateSet('tap','type','texts','clipboard')][string]$Cmd, [string]$Text, [int]$Index = 0)
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
function Get-Ui {
  & $adb shell rm -f /sdcard/ui.xml
  for ($i = 0; $i -lt 5; $i++) {
    & $adb shell uiautomator dump /sdcard/ui.xml 2>&1 | Out-Null
    $raw = (& $adb shell cat /sdcard/ui.xml 2>$null) -join "`n"
    if ($raw) { return [xml]$raw }
    Start-Sleep -Milliseconds 500
  }
  throw "uiautomator dump failed"
}
$xml = Get-Ui
$nodes = $xml.SelectNodes("//node")
switch ($Cmd) {
  'texts' { $nodes | Where-Object { $_.text } | ForEach-Object { "{0} | {1} | {2}" -f $_.text, $_.class, $_.bounds } }
  'tap' {
    $n = @($nodes | Where-Object { $_.text -eq $Text })[$Index]
    if (-not $n) { throw "not found: $Text" }
    $b = [regex]::Matches($n.bounds, '\d+') | ForEach-Object { [int]$_.Value }
    & $adb shell input tap (($b[0]+$b[2])/2) (($b[1]+$b[3])/2)
  }
  'type' {
    & $adb shell input text ($Text -replace ' ', '%s')
    & $adb shell input keyevent 111   # ESC closes IME
  }
  'clipboard' { & $adb shell am broadcast 2>&1 | Out-Null; & $adb shell "cmd clipboard get 2>/dev/null || echo (no-root clipboard read)" }
}
