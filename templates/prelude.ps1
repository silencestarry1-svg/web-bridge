# Web Bridge shared prelude (ASCII only, no BOM)
# Loaded by every template that declares "usePrelude": true.
# Kept ASCII on purpose: the sandbox dot-sources this file through an ANSI/UTF-8 ambiguous
# path, so non-ASCII text here would corrupt the session. User facing strings stay English.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Get-SandboxUserHome {
    if (Test-Path -LiteralPath 'C:\Users\cloudgame0') {
        return 'C:\Users\cloudgame0'
    }
    return $HOME
}

function Get-SandboxDownloadsDir {
    $dir = Join-Path (Get-SandboxUserHome) 'Downloads'
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    return $dir
}

function Add-SandboxUserPath([string[]]$Dirs) {
    $uPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @($uPath -split ';' | Where-Object { $_ })
    $changed = $false
    foreach ($d in $Dirs) {
        if ($d -and (Test-Path -LiteralPath $d) -and ($parts -notcontains $d)) {
            $parts = @($d) + $parts
            $changed = $true
        }
        if ($d -and (($env:PATH -split ';') -notcontains $d)) {
            $env:PATH = "$d;$env:PATH"
        }
    }
    if ($changed) {
        [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')
    }
}

function Expand-GitHubMirrorUrls([string]$Url, [string]$PreferredMirror = 'https://ghfast.top/') {
    if ($Url -notmatch '^https://(github\.com|raw\.githubusercontent\.com)/') {
        return @($Url)
    }
    $mirrors = @()
    if ($PreferredMirror) { $mirrors += $PreferredMirror }
    $mirrors += @('https://ghfast.top/', 'https://gh-proxy.com/', 'https://ghproxy.net/')
    $result = New-Object System.Collections.Generic.List[string]
    foreach ($m in $mirrors) {
        $prefix = $m.TrimEnd('/') + '/'
        $candidate = $prefix + $Url
        if (-not $result.Contains($candidate)) {
            $result.Add($candidate)
        }
    }
    if (-not $result.Contains($Url)) {
        $result.Add($Url)
    }
    return $result.ToArray()
}

function Test-DownloadedFile([string]$FilePath, [string]$ExpectedType = 'ANY', [long]$MinBytes = 512) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $false }
    $len = (Get-Item -LiteralPath $FilePath).Length
    if ($len -lt $MinBytes) { return $false }

    $stream = [IO.File]::OpenRead($FilePath)
    try {
        $buf = New-Object byte[] 512
        $read = $stream.Read($buf, 0, 512)
    } finally {
        $stream.Close()
    }
    if ($read -lt 4) { return $false }

    switch ($ExpectedType.ToUpperInvariant()) {
        'EXE' { return ($buf[0] -eq 0x4D -and $buf[1] -eq 0x5A) }
        'MSI' { return ($buf[0] -eq 0xD0 -and $buf[1] -eq 0xCF -and $buf[2] -eq 0x11 -and $buf[3] -eq 0xE0) }
        'ZIP' { return ($buf[0] -eq 0x50 -and $buf[1] -eq 0x4B) }
        'TEXT' {
            $head = [Text.Encoding]::UTF8.GetString($buf, 0, $read).ToLowerInvariant()
            return (-not ($head.Contains('<html') -or $head.Contains('<!doctype html')))
        }
        default { return $true }
    }
}

function Invoke-RobustDownload {
    param(
        [Parameter(Mandatory = $true)][string[]]$Urls,
        [Parameter(Mandatory = $true)][string]$DestPath,
        [string]$ExpectedType = 'ANY',
        [long]$MinBytes = 1024
    )
    $parent = Split-Path -Parent $DestPath
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    if (Test-DownloadedFile -FilePath $DestPath -ExpectedType $ExpectedType -MinBytes $MinBytes) {
        $mb = [math]::Round((Get-Item -LiteralPath $DestPath).Length / 1MB, 2)
        Write-Output "[reuse] $DestPath ($mb MB)"
        return $DestPath
    }

    $tmp = "$DestPath.part"
    $ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    $errors = @()

    foreach ($u in $Urls) {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        Write-Output ">>> downloading: $u"
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            & curl.exe -fsSL --ssl-no-revoke --connect-timeout 15 --max-time 300 --retry 1 -A $ua $u -o $tmp 2>$null
        } catch {}
        $ErrorActionPreference = $prevEap

        if (-not (Test-DownloadedFile -FilePath $tmp -ExpectedType $ExpectedType -MinBytes $MinBytes)) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            try {
                $wc = New-Object System.Net.WebClient
                $wc.Headers.Add('User-Agent', $ua)
                $wc.DownloadFile($u, $tmp)
            } catch {
                $errors += "$u -> $($_.Exception.Message)"
            }
        }

        if (Test-DownloadedFile -FilePath $tmp -ExpectedType $ExpectedType -MinBytes $MinBytes) {
            Move-Item -LiteralPath $tmp -Destination $DestPath -Force
            $mb = [math]::Round((Get-Item -LiteralPath $DestPath).Length / 1MB, 2)
            Write-Output "[ok] $DestPath ($mb MB)"
            return $DestPath
        }
        $errors += "$u -> empty or invalid payload"
    }

    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    throw ("all mirrors failed:`n" + ($errors -join "`n"))
}

function Start-GuiOrLauncher([string]$FilePath, [string[]]$ArgumentList = @()) {
    $wd = $null
    if ($FilePath -and (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
        $wd = Split-Path -Parent $FilePath
    }
    try {
        $spArgs = @{ FilePath = $FilePath }
        if ($ArgumentList -and $ArgumentList.Count -gt 0) { $spArgs.ArgumentList = $ArgumentList }
        if ($wd) { $spArgs.WorkingDirectory = $wd }
        Start-Process @spArgs
        return $true
    } catch {
        try {
            $spArgs = @{ FilePath = $FilePath; Verb = 'RunAs' }
            if ($ArgumentList -and $ArgumentList.Count -gt 0) { $spArgs.ArgumentList = $ArgumentList }
            if ($wd) { $spArgs.WorkingDirectory = $wd }
            Start-Process @spArgs
            return $true
        } catch {
            Write-Output "[hint] auto launch blocked by session policy, run it manually: $FilePath"
            return $false
        }
    }
}

function Install-WbScript([string]$PrimaryUrl = '', [string]$PreferredMirror = 'https://ghfast.top/') {
    $dl = Get-SandboxDownloadsDir
    $dest = Join-Path $dl 'wb.ps1'
    $tmp = Join-Path $dl 'wb.ps1.latest'
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    $urls = New-Object System.Collections.Generic.List[string]
    if ($PrimaryUrl) { $urls.Add($PrimaryUrl) }
    foreach ($u in @(
        'https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/scripts/wb.ps1',
        'https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/scripts/wb.ps1'
    )) {
        if (-not $urls.Contains($u)) { $urls.Add($u) }
    }
    foreach ($u in (Expand-GitHubMirrorUrls 'https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/scripts/wb.ps1' $PreferredMirror)) {
        if (-not $urls.Contains($u)) { $urls.Add($u) }
    }
    Invoke-RobustDownload -Urls $urls.ToArray() -DestPath $tmp -ExpectedType 'TEXT' -MinBytes 4096 | Out-Null
    $txt = Get-Content -LiteralPath $tmp -Raw -Encoding UTF8
    # Write UTF-8 with BOM so Windows PowerShell 5.1 parses Chinese text in wb.ps1 cleanly
    [IO.File]::WriteAllText($dest, $txt, (New-Object System.Text.UTF8Encoding($true)))
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue

    $binDir = Join-Path (Get-SandboxUserHome) 'Tools\bin'
    if (-not (Test-Path -LiteralPath $binDir)) {
        New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    }
    $cmdPath = Join-Path $binDir 'wb.cmd'
    Set-Content -LiteralPath $cmdPath -Value "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"$dest`" %*`r`n" -Encoding ASCII
    Add-SandboxUserPath @($binDir)
    return $dest
}

function Ensure-ScoopChinaReady([string]$PreferredMirror = 'https://ghfast.top/', [bool]$EnableGhProxy = $true) {
    $uHome = Get-SandboxUserHome
    $scoopDir = Join-Path $uHome 'scoop'
    $scoopShims = Join-Path $scoopDir 'shims'
    $scoopPs1 = Join-Path $scoopDir 'apps\scoop\current\bin\scoop.ps1'
    $dlDir = Join-Path (Get-SandboxDownloadsDir) 'scoop-bootstrap'

    $env:SCOOP = $scoopDir
    [Environment]::SetEnvironmentVariable('SCOOP', $scoopDir, 'User')
    Add-SandboxUserPath @($scoopShims)

    if (-not (Test-Path -LiteralPath $scoopPs1)) {
        if (Test-Path -LiteralPath $scoopDir) {
            Write-Output "[clean] leftover scoop dir: $scoopDir"
            Remove-Item -LiteralPath $scoopDir -Recurse -Force -ErrorAction SilentlyContinue
        }

        $instScript = Join-Path $dlDir 'install-scoop.ps1'
        $coreZip = Join-Path $dlDir 'scoop-core.zip'
        $mainZip = Join-Path $dlDir 'scoop-main.zip'

        Invoke-RobustDownload -Urls (Expand-GitHubMirrorUrls 'https://raw.githubusercontent.com/ScoopInstaller/Install/master/install.ps1' $PreferredMirror) -DestPath $instScript -ExpectedType 'TEXT' -MinBytes 2048 | Out-Null
        Invoke-RobustDownload -Urls (Expand-GitHubMirrorUrls 'https://github.com/ScoopInstaller/Scoop/archive/master.zip' $PreferredMirror) -DestPath $coreZip -ExpectedType 'ZIP' -MinBytes 200000 | Out-Null
        Invoke-RobustDownload -Urls (Expand-GitHubMirrorUrls 'https://github.com/ScoopInstaller/Main/archive/master.zip' $PreferredMirror) -DestPath $mainZip -ExpectedType 'ZIP' -MinBytes 1000000 | Out-Null

        $coreUri = ([System.Uri]$coreZip).AbsoluteUri
        $mainUri = ([System.Uri]$mainZip).AbsoluteUri
        $patched = Get-Content -LiteralPath $instScript -Raw -Encoding UTF8
        $patched = $patched.Replace('https://github.com/ScoopInstaller/Scoop/archive/master.zip', $coreUri)
        $patched = $patched.Replace('https://github.com/ScoopInstaller/Main/archive/master.zip', $mainUri)
        $patched = $patched.Replace('https://github.com/ScoopInstaller/Scoop.git', 'https://mirror.nju.edu.cn/git/scoop.git')
        $patched = $patched.Replace('https://github.com/ScoopInstaller/Main.git', 'https://mirror.nju.edu.cn/git/scoop-main.git')
        Set-Content -LiteralPath $instScript -Value $patched -Encoding UTF8

        $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        if ($isAdmin) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $instScript -ScoopDir $scoopDir -RunAsAdmin 2>&1 | Out-String | Write-Output
        } else {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $instScript -ScoopDir $scoopDir 2>&1 | Out-String | Write-Output
        }
    }

    if (-not (Test-Path -LiteralPath $scoopPs1)) {
        throw "scoop core script missing: $scoopPs1"
    }

    # Inject GH_PROXY support into Scoop's download.ps1 so `scoop install` accelerates github.com
    # and raw.githubusercontent.com while preserving SHA256 checks
    $dlLib = Join-Path $scoopDir 'apps\scoop\current\lib\download.ps1'
    if (Test-Path -LiteralPath $dlLib) {
        $libText = Get-Content -LiteralPath $dlLib -Raw -Encoding UTF8
        if ($libText -notmatch 'WEB_BRIDGE_GH_PROXY') {
            $hook = "    # WEB_BRIDGE_GH_PROXY`r`n    if ((`$ghp = get_config GH_PROXY) -and (`$url -match '^https://(github\.com|raw\.githubusercontent\.com)/')) { `$url = `$ghp.TrimEnd('/') + '/' + `$url }`r`n    return `$url"
            $libText = [regex]::Replace($libText, '(?m)^    return \$url\r?$', $hook, 1)
            Set-Content -LiteralPath $dlLib -Value $libText -Encoding UTF8
        }
    }

    & $scoopPs1 config SCOOP_REPO 'https://mirror.nju.edu.cn/git/scoop.git' | Out-Null
    if ($EnableGhProxy -and $PreferredMirror) {
        & $scoopPs1 config GH_PROXY $PreferredMirror | Out-Null
    } else {
        & $scoopPs1 config rm GH_PROXY 2>$null | Out-Null
    }
    Add-SandboxUserPath @($scoopShims)
    return $scoopPs1
}

function Invoke-ElevatedBlock([string]$ScriptContent) {
    $tmpPs1 = Join-Path $env:TEMP ("wb-elevated-" + [Guid]::NewGuid().ToString('N').Substring(0, 8) + ".ps1")
    Set-Content -LiteralPath $tmpPs1 -Value $ScriptContent -Encoding UTF8
    try {
        $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        if ($isAdmin) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tmpPs1 2>&1 | Out-String | Write-Output
        } else {
            $uHome = Get-SandboxUserHome
            $sudoPs1 = Join-Path $uHome 'scoop\apps\sudo\current\sudo.ps1'
            if (Test-Path -LiteralPath $sudoPs1) {
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $sudoPs1 powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tmpPs1 2>&1 | Out-String | Write-Output
            } else {
                $p = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',$tmpPs1 -Verb RunAs -Wait -PassThru
                if ($p.ExitCode -ne 0) { throw "elevated task failed, exit=$($p.ExitCode)" }
            }
        }
    } finally {
        Remove-Item -LiteralPath $tmpPs1 -Force -ErrorAction SilentlyContinue
    }
}

function Ensure-ScoopBucketsReady([string[]]$BucketNames = @('main','extras','versions','java'), [string]$PreferredMirror = 'https://ghfast.top/') {
    $scoopPs1 = Ensure-ScoopChinaReady -PreferredMirror $PreferredMirror -EnableGhProxy ([bool]$PreferredMirror)
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        & $scoopPs1 install --no-update-scoop 7zip git 2>&1 | Out-String | Write-Output
    }
    $existing = (& $scoopPs1 bucket list | Out-String)
    foreach ($rawName in $BucketNames) {
        $name = if ($rawName.ToLowerInvariant() -eq 'version') { 'versions' } else { $rawName.ToLowerInvariant() }
        if ($existing -notmatch ("(?m)^\s*" + [regex]::Escape($name) + "\b")) {
            $njuUrl = "https://mirror.nju.edu.cn/git/scoop-$name.git"
            Write-Output ">>> bucket add [$name] -> $njuUrl"
            & $scoopPs1 bucket add $name $njuUrl 2>&1 | Out-String | Write-Output
        } else {
            Write-Output "[exists] bucket: $name"
        }
    }
    return $scoopPs1
}

# Resolve the tailscale.exe that is actually present, so templates stay one-liners.
function Get-TailscaleExe {
    $candidates = @(
        (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Tailscale\tailscale.exe'),
        (Join-Path (Get-SandboxUserHome) 'scoop\shims\tailscale.exe'),
        (Join-Path (Get-SandboxUserHome) 'scoop\apps\tailscale\current\tailscale.exe')
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path -LiteralPath $p)) {
            $env:PATH = "$(Split-Path -Parent $p);$env:PATH"
            return $p
        }
    }
    $g = Get-Command tailscale.exe -ErrorAction SilentlyContinue
    if ($g) { return $g.Source }
    throw 'tailscale not installed, run the install template first'
}

# Known application registry. One place to add an entry; used by both the list and
# the launcher so "what is installed" and "open it" never disagree.
function Get-KnownAppTable {
    $h = Get-SandboxUserHome
    $pf = $env:ProgramFiles
    $pf86 = ${env:ProgramFiles(x86)}
    $shim = Join-Path $h 'scoop\shims'
    $apps = Join-Path $h 'scoop\apps'
    $local = $env:LOCALAPPDATA
    return @(
        [pscustomobject]@{ Id = 'wezterm';     Name = 'WezTerm';          Paths = @((Join-Path $pf 'WezTerm\wezterm.exe'), (Join-Path $shim 'wezterm.exe')) }
        [pscustomobject]@{ Id = 'nvim';        Name = 'Neovim';           Paths = @((Join-Path $pf 'Neovim\bin\nvim.exe'), (Join-Path $shim 'nvim.exe')) }
        [pscustomobject]@{ Id = 'yazi';        Name = 'Yazi';             Paths = @((Join-Path $shim 'yazi.exe'), (Join-Path $h 'Tools\yazi\*\yazi.exe')) }
        [pscustomobject]@{ Id = 'neohtop';     Name = 'NeoHtop';          Paths = @((Join-Path $local 'Programs\neohtop\NeoHtop.exe'), (Join-Path $pf 'NeoHtop\NeoHtop.exe'), (Join-Path $shim 'neohtop.exe')) }
        [pscustomobject]@{ Id = 'qutebrowser'; Name = 'qutebrowser';      Paths = @((Join-Path $pf 'qutebrowser\qutebrowser.exe'), (Join-Path $local 'Programs\qutebrowser\qutebrowser.exe'), (Join-Path $h 'Tools\qutebrowser\qutebrowser.exe'), (Join-Path $h 'Tools\qutebrowser\*\qutebrowser.exe'), (Join-Path $apps 'qutebrowser\current\qutebrowser.exe'), (Join-Path $shim 'qutebrowser.exe')) }
        [pscustomobject]@{ Id = '7zip';        Name = '7-Zip';            Paths = @((Join-Path $pf '7-Zip\7zFM.exe')) }
        [pscustomobject]@{ Id = 'lightwan';    Name = 'LightWAN';         Paths = @((Join-Path $pf 'LightWAN\LightWAN.exe'), (Join-Path $pf86 'LightWAN\LightWAN.exe')) }
        [pscustomobject]@{ Id = 'wt';          Name = 'Windows Terminal'; Paths = @((Join-Path $local 'Microsoft\WindowsApps\wt.exe')) }
        [pscustomobject]@{ Id = 'ghidra';      Name = 'Ghidra';           Paths = @((Join-Path $apps 'ghidra\current\ghidraRun.bat')) }
        [pscustomobject]@{ Id = 'x64dbg';      Name = 'x64dbg';           Paths = @((Join-Path $shim 'x64dbg.exe'), (Join-Path $apps 'x64dbg\current\release\x64\x64dbg.exe')) }
        [pscustomobject]@{ Id = 'imhex';       Name = 'ImHex';            Paths = @((Join-Path $shim 'imhex.exe'), (Join-Path $apps 'imhex\current\ImHex.exe'), (Join-Path $pf 'ImHex\imhex.exe')) }
        [pscustomobject]@{ Id = 'tailscale';   Name = 'Tailscale';        Paths = @((Join-Path $pf 'Tailscale\tailscale-ipn.exe'), (Join-Path $apps 'tailscale\current\tailscale-ipn.exe'), (Join-Path $shim 'tailscale-ipn.exe')) }
    )
}

# Returns the first existing path for a known app id, or $null. Supports wildcards
# so versioned extract dirs (Tools\yazi\*) resolve without extra bookkeeping.
function Resolve-KnownApp([string]$Id) {
    $entry = Get-KnownAppTable | Where-Object { $_.Id -eq $Id } | Select-Object -First 1
    if (-not $entry) { return $null }
    foreach ($p in $entry.Paths) {
        if (-not $p) { continue }
        if ($p -match '\*') {
            $g = Get-ChildItem -Path $p -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($g) { return $g.FullName }
            continue
        }
        if (Test-Path -LiteralPath $p) { return $p }
    }
    return $null
}
