$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot ".."))
$Out = if ($args.Count -gt 0) { $args[0] } else { Join-Path $Root "build\guardian-server-windows" }
$Out = [System.IO.Path]::GetFullPath($Out)
if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
    throw "Go was not found on PATH; install Go 1.26 or newer."
}
if ((Test-Path $Out) -or (Test-Path "$Out.zip") -or (Test-Path "$Out.zip.sha256")) {
    throw "Build output already exists. Choose a fresh output directory."
}
New-Item -ItemType Directory $Out | Out-Null
$env:GOOS = 'windows'
$env:GOARCH = 'amd64'
$env:CGO_ENABLED = '0'
foreach ($Program in @('gap-bus', 'gap-probe')) {
    go -C (Join-Path $Root 'go') build -mod=readonly -trimpath -buildvcs=false -ldflags '-s -w' -o (Join-Path $Out "$Program.exe") "./cmd/$Program"
    if ($LASTEXITCODE -ne 0) { throw "Go failed to build $Program.exe." }
}

@"
# Guardian Windows relay server

The relay only forwards encrypted frames; it does not need Claude or Codex.

GAP v2 requires GUARDIAN_BUS_AUTH_KEY from a private secret configuration.
Never put the payload passphrase GUARDIAN_KEY on a public relay.

Run run-gap-bus.cmd: it binds 127.0.0.1:9500 and defaults SQLite state to
LOCALAPPDATA\Guardian\relay\bus-v2.sqlite3. Put an operator-configured TLS
reverse proxy in front, preserve WebSocket Upgrade, and configure clients with
wss://your-relay.example. Do not expose plaintext TCP9500.

Old clients and JSON state are incompatible. Stop old writers and back up both
legacy stores before the explicit --quarantine-legacy-state operation; v2 never
imports or executes old encrypted frames. allow-firewall.cmd intentionally does
not change firewall policy. Windows execution and ACL validation must be done
on the target Windows host; a successful cross-build does not establish either.
"@ | Set-Content (Join-Path $Out "README.md")

Copy-Item (Join-Path $Root "scripts\run-gap-bus.cmd") $Out
Copy-Item (Join-Path $Root "scripts\allow-firewall.cmd") $Out
& (Join-Path $Root "scripts\verify-windows-server.ps1") $Out

$Archive = "$Out.zip"
Compress-Archive -Path "$Out\*" -DestinationPath $Archive
$hash = (Get-FileHash $Archive -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  $(Split-Path $Archive -Leaf)" | Set-Content "$Archive.sha256"
Write-Host "built $Archive"
Write-Host "checksum $Archive.sha256"
