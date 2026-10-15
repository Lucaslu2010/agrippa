$ErrorActionPreference = "Stop"
$Root = if ($args.Count -gt 0) { (Resolve-Path $args[0]).Path } else { Join-Path (Resolve-Path (Join-Path $PSScriptRoot "..")) "build\guardian-server-windows" }

$required = @("gap-bus.exe", "gap-probe.exe", "run-gap-bus.cmd", "allow-firewall.cmd")
foreach ($name in $required) {
    $path = Join-Path $Root $name
    if (-not (Test-Path $path -PathType Leaf)) {
        throw "Windows relay package is missing $name"
    }
}

Get-FileHash (Join-Path $Root "gap-bus.exe") -Algorithm SHA256
Get-FileHash (Join-Path $Root "gap-probe.exe") -Algorithm SHA256
Write-Host "Windows relay package verified: $Root"
