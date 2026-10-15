$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot ".."))
$Out = if ($args.Count -gt 0) { $args[0] } else { Join-Path $Root "build\guardian-server-windows" }
$Target = $env:GUARDIAN_CARGO_TARGET

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw "cargo was not found on PATH; install Rust before building Guardian."
}

if (Test-Path $Out) { Remove-Item -Recurse -Force $Out }
New-Item -ItemType Directory -Force $Out | Out-Null

Push-Location $Root
try {
    if ($Target) {
        cargo build --locked --release --target $Target -p gap
        $Bin = "target\$Target\release"
    } else {
        # Native Windows builds use the installed MSVC toolchain and need no
        # MinGW cross-linker. Set GUARDIAN_CARGO_TARGET only for an explicit
        # cross-target build such as x86_64-pc-windows-gnu.
        cargo build --locked --release -p gap
        $Bin = "target\release"
    }
    Copy-Item "$Bin\gap-bus.exe" $Out
    Copy-Item "$Bin\gap-probe.exe" $Out
    if (-not (Test-Path (Join-Path $Out "gap-bus.exe"))) {
        throw "gap-bus.exe was not produced by Cargo. Check the installed Windows Rust toolchain."
    }
} finally {
    Pop-Location
}

@"
# Guardian Windows relay server

The relay only forwards encrypted frames; it does not need Claude or Codex.

`$env:GUARDIAN_BUS = "ws://0.0.0.0:9500"`
`$Out\gap-bus.exe 0.0.0.0:9500`

Allow inbound TCP port 9500 in Windows Firewall if clients connect remotely.
"@ | Set-Content (Join-Path $Out "README.md")

Copy-Item (Join-Path $Root "scripts\run-gap-bus.cmd") $Out
Copy-Item (Join-Path $Root "scripts\allow-firewall.cmd") $Out
& (Join-Path $Root "scripts\verify-windows-server.ps1") $Out

$Archive = "$Out.zip"
if (Test-Path $Archive) { Remove-Item -Force $Archive }
Compress-Archive -Path "$Out\*" -DestinationPath $Archive
$hash = (Get-FileHash $Archive -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  $(Split-Path $Archive -Leaf)" | Set-Content "$Archive.sha256"
Write-Host "built $Archive"
Write-Host "checksum $Archive.sha256"
