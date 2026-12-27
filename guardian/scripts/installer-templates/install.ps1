& {
    $ErrorActionPreference = 'Stop'
    $architecture = $env:PROCESSOR_ARCHITEW6432
    if (!$architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
    if ($env:OS -ne 'Windows_NT' -or $architecture -ne 'AMD64') {
        throw 'The PowerShell installer requires Windows x64.'
    }

    $downloads = 'https://agrippa.wh1spered.com/downloads'
    $bin = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\Agrippa CLI'
    $target = Join-Path $bin 'agrippa.exe'
    $work = Join-Path $bin ('.install-' + [Guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $work -Force
    try {
        $checksums = Join-Path $work 'SHA256SUMS'
        Invoke-WebRequest -UseBasicParsing -Uri "$downloads/SHA256SUMS" -OutFile $checksums
        $sums = Get-Content -LiteralPath $checksums -Raw
        $pattern = '(?m)^([0-9a-f]{64})  (Agrippa-([0-9]+\.[0-9]+\.[0-9]+)-windows-x64-cli\.zip)\r?$'
        $release = [regex]::Matches($sums, $pattern)
        if ($release.Count -ne 1) { throw 'Expected one Windows x64 CLI in the current release.' }
        $expected = $release[0].Groups[1].Value
        $file = $release[0].Groups[2].Value
        $version = $release[0].Groups[3].Value
        $archive = Join-Path $work $file
        Invoke-WebRequest -UseBasicParsing -Uri "$downloads/$file" -OutFile $archive
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
            throw "SHA-256 verification failed for $file."
        }

        Expand-Archive -LiteralPath $archive -DestinationPath $work
        $program = Join-Path $work 'Agrippa-CLI\Agrippa.exe'
        if ((& $program --version) -cne "Agrippa $version" -or $LASTEXITCODE -ne 0) {
            throw 'The downloaded CLI failed its version check.'
        }
        Copy-Item -LiteralPath (Join-Path $work 'Agrippa-CLI\ThirdPartyNotices.txt') -Destination $bin -Force
        if ([IO.File]::Exists($target)) {
            [IO.File]::Replace($program, $target, [NullString]::Value)
        } else {
            [IO.File]::Move($program, $target)
        }

        $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
        try {
            $userPath = $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
            if (($userPath -split ';' | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_.Trim('"').TrimEnd('\')) }) -notcontains $bin) {
                $newPath = if ($userPath) { "$bin;$userPath" } else { $bin }
                $kind = if ($null -ne $key.GetValue('Path')) { $key.GetValueKind('Path') } else { 'ExpandString' }
                $key.SetValue('Path', $newPath, $kind)

                if (!('Agrippa.EnvironmentChange' -as [type])) {
                    Add-Type -Namespace Agrippa -Name EnvironmentChange -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr window, uint message, System.IntPtr parameter,
    string setting, uint flags, uint timeout, out System.IntPtr result);
'@
                }
                $result = [IntPtr]::Zero
                $null = [Agrippa.EnvironmentChange]::SendMessageTimeout([IntPtr]0xffff, 0x001a, [IntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
            }
        } finally {
            $key.Dispose()
        }
        if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$bin;$env:Path" }
        Write-Host "Installed Agrippa $version. Run agrippa to get started."
    } finally {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
