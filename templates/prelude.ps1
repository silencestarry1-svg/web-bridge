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

function Expand-GitHubMirrorUrls([string]$Url, [string]$PreferredMirror = 'https://gh-proxy.com/') {
    if ($Url -notmatch '^https://(github\.com|raw\.githubusercontent\.com)/') {
        return @($Url)
    }
    $mirrors = @()
    if ($PreferredMirror -and ($PreferredMirror -notlike '*ghfast.top*')) { $mirrors += $PreferredMirror }
    $mirrors += @('https://gh-proxy.com/', 'https://ghproxy.net/')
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
        Write-Host "[reuse] $DestPath ($mb MB)"
        return $DestPath
    }

    $tmp = "$DestPath.part"
    $ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    $errors = @()

    $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
    $curlNoRevoke = $false
    if ($curlCmd) {
        try {
            $hAll = ((& curl.exe --help all 2>$null) -join ' ')
            if (-not $hAll) { $hAll = ((& curl.exe --help 2>$null) -join ' ') }
            $curlNoRevoke = $hAll -match '--ssl-no-revoke'
        } catch {}
    }

    foreach ($u in $Urls) {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        Write-Host ">>> downloading: $u"
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $dlOk = $false
        if ($curlCmd) {
            try {
                $cArgs = @('-fsSL')
                if ($curlNoRevoke) { $cArgs += '--ssl-no-revoke' }
                $cArgs += @('--connect-timeout', '12', '--max-time', '600', '--retry', '2', '--retry-delay', '2', '-A', $ua, $u, '-o', $tmp)
                & curl.exe @cArgs 2>$null
                if ($LASTEXITCODE -eq 0) { $dlOk = $true }
            } catch {}
        }
        $ErrorActionPreference = $prevEap

        if (-not $dlOk) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            try {
                $req = [System.Net.HttpWebRequest]::Create($u)
                $req.UserAgent = $ua
                $req.Timeout = 15000
                $req.ReadWriteTimeout = 30000
                $req.AllowAutoRedirect = $true
                $resp = $req.GetResponse()
                $expectedLen = -1
                try {
                    $expectedLen = $resp.ContentLength
                    $inS = $resp.GetResponseStream()
                    $outS = [IO.File]::Create($tmp)
                    try { $inS.CopyTo($outS) } finally { $outS.Close(); $inS.Close() }
                } finally { $resp.Close() }
                $actualLen = if (Test-Path -LiteralPath $tmp) { (Get-Item -LiteralPath $tmp).Length } else { 0 }
                if (($actualLen -ge $MinBytes) -and (($expectedLen -le 0) -or ($actualLen -ge $expectedLen))) {
                    $dlOk = $true
                } else {
                    $errors += "$u -> truncated ($actualLen/$expectedLen)"
                }
            } catch {
                $errors += "$u -> $($_.Exception.Message)"
            }
        }

        if ($dlOk -and (Test-DownloadedFile -FilePath $tmp -ExpectedType $ExpectedType -MinBytes $MinBytes)) {
            Move-Item -LiteralPath $tmp -Destination $DestPath -Force
            $mb = [math]::Round((Get-Item -LiteralPath $DestPath).Length / 1MB, 2)
            Write-Host "[ok] $DestPath ($mb MB)"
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
            Write-Host "[hint] auto launch blocked by session policy, run it manually: $FilePath"
            return $false
        }
    }
}

function Install-WbScript([string]$PrimaryUrl = '', [string]$PreferredMirror = 'https://gh-proxy.com/') {
    $dl = Get-SandboxDownloadsDir
    $dest = Join-Path $dl 'wb.ps1'
    $tmp = Join-Path $dl 'wb.ps1.latest'
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    $urls = New-Object System.Collections.Generic.List[string]
    if ($PrimaryUrl) { $urls.Add($PrimaryUrl) }
    foreach ($u in @(
        'https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/scripts/wb.ps1',
        'https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/scripts/wb.ps1'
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

function Resolve-WorkingGhProxy([string]$PreferredMirror = 'https://gh-proxy.com/') {
    $cands = @()
    foreach ($m in @($PreferredMirror, 'https://gh-proxy.com/', 'https://ghproxy.net/')) {
        if ($m -and ($m -like '*ghfast.top*')) { continue }
        $cm = if ($m) { $m.TrimEnd('/') + '/' } else { '' }
        if ($cm -and ($cands -notcontains $cm)) { $cands += $cm }
    }
    foreach ($c in $cands) {
        try {
            $hostName = ([System.Uri]$c).Host
            if (-not $hostName) { continue }
            $ips = [System.Net.Dns]::GetHostAddresses($hostName)
            if (-not $ips -or $ips.Count -eq 0) { continue }
            $probeUrl = $c + 'https://raw.githubusercontent.com/ScoopInstaller/Install/master/install.ps1'
            $out = & curl.exe -fsSL --ssl-no-revoke --connect-timeout 3 --max-time 6 -I $probeUrl 2>$null
            if ($LASTEXITCODE -eq 0) {
                Write-Host "[mirror] verified live GH_PROXY: $c"
                return $c
            }
        } catch {}
    }
    Write-Host "[mirror] no live GH_PROXY reachable; falling back to direct GitHub"
    return ''
}

function Ensure-ScoopChinaReady([string]$PreferredMirror = 'https://gh-proxy.com/', [bool]$EnableGhProxy = $true) {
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
            Write-Host "[clean] leftover scoop dir: $scoopDir"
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
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $instScript -ScoopDir $scoopDir -RunAsAdmin 2>&1 | Out-String | Write-Host
        } else {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $instScript -ScoopDir $scoopDir 2>&1 | Out-String | Write-Host
        }
    }

    if (-not (Test-Path -LiteralPath $scoopPs1)) {
        throw "scoop core script missing: $scoopPs1"
    }

    # Inject GH_PROXY + China Python mirror support into Scoop's download.ps1 so `scoop install`
    # accelerates github.com, raw.githubusercontent.com, and python.org while preserving SHA256 checks.
    # Uses PowerShell AST validation + auto-repair + plain IndexOf/Substring (never Regex.Replace with `$'`).
    $dlLib = Join-Path $scoopDir 'apps\scoop\current\lib\download.ps1'
    if (Test-Path -LiteralPath $dlLib) {
        $parseErrs = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($dlLib, [ref]$null, [ref]$parseErrs)
        if ($parseErrs -and $parseErrs.Count -gt 0) {
            Write-Host "[repair] detected syntax error in Scoop lib\download.ps1 ($($parseErrs.Count) errors), restoring clean copy..."
            $dlFixed = $false
            $scoopAppDir = Join-Path $scoopDir 'apps\scoop\current'
            if ((Test-Path (Join-Path $scoopAppDir '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)) {
                try { & git -C $scoopAppDir checkout -- lib/download.ps1 2>$null | Out-Null; $dlFixed = $true } catch {}
            }
            if (-not $dlFixed) {
                Remove-Item -LiteralPath $dlLib -Force -ErrorAction SilentlyContinue
                $cleanUrls = Expand-GitHubMirrorUrls 'https://raw.githubusercontent.com/ScoopInstaller/Scoop/master/lib/download.ps1' $PreferredMirror
                $cleanUrls += 'https://fastly.jsdelivr.net/gh/ScoopInstaller/Scoop@master/lib/download.ps1'
                Invoke-RobustDownload -Urls $cleanUrls -DestPath $dlLib -ExpectedType 'TEXT' -MinBytes 10000 | Out-Null
            }
        }
        $libText = Get-Content -LiteralPath $dlLib -Raw -Encoding UTF8
        if ($libText -notmatch 'WEB_BRIDGE_GH_PROXY_V4') {
            $origText = $libText
            # Strip any legacy V1/V2/V3 hook lines first
            $lines = @($libText -split "`r?`n")
            $outLines = New-Object System.Collections.Generic.List[string]
            $inserted = $false
            foreach ($ln in $lines) {
                if ($ln -match 'WEB_BRIDGE_GH_PROXY' -or $ln -match 'mirrors\.huaweicloud\.com/python/' -or ($ln -match 'get_config GH_PROXY' -and $ln -match 'raw\\\.githubusercontent\\\.com')) {
                    continue
                }
                $outLines.Add($ln)
                if ((-not $inserted) -and ($ln.Trim() -eq '$url = handle_special_urls $url')) {
                    $outLines.Add('        # WEB_BRIDGE_GH_PROXY_V4')
                    $outLines.Add("        if (`$url -match '^https?://(?:www\.)?python\.org/ftp/python/(.+)$') { `$url = 'https://mirrors.huaweicloud.com/python/' + `$Matches[1] }")
                    $outLines.Add("        if ((`$ghp = get_config GH_PROXY) -and (`$url -match '^https://(github\.com|raw\.githubusercontent\.com)/')) { `$url = `$ghp.TrimEnd('/') + '/' + `$url }")
                    $inserted = $true
                }
            }
            if ($inserted) {
                $patchedLib = ($outLines -join "`r`n")
                Set-Content -LiteralPath $dlLib -Value $patchedLib -Encoding UTF8
                $postErrs = $null
                [void][System.Management.Automation.Language.Parser]::ParseFile($dlLib, [ref]$null, [ref]$postErrs)
                if ($postErrs -and $postErrs.Count -gt 0) {
                    Write-Host "[warn] patched download.ps1 failed AST check, reverting to original"
                    Set-Content -LiteralPath $dlLib -Value $origText -Encoding UTF8
                }
            }
        }
    }

    & $scoopPs1 config SCOOP_REPO 'https://mirror.nju.edu.cn/git/scoop.git' | Out-Null
    $liveProxy = if ($EnableGhProxy) { Resolve-WorkingGhProxy -PreferredMirror $PreferredMirror } else { '' }
    if ($EnableGhProxy -and $liveProxy) {
        & $scoopPs1 config GH_PROXY $liveProxy | Out-Null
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

function Test-ScoopAppInstalled([string]$PkgSpec) {
    $uHome = Get-SandboxUserHome
    $short = ($PkgSpec -split '/')[-1].Trim()
    if (-not $short) { return $null }
    $curDir = Join-Path $uHome "scoop\apps\$short\current"
    $m1 = Join-Path $curDir 'scoop-manifest.json'
    $m2 = Join-Path $curDir 'manifest.json'
    $man = if (Test-Path -LiteralPath $m1) { $m1 } elseif (Test-Path -LiteralPath $m2) { $m2 } else { '' }
    if (-not $man) { return $null }
    $ver = ''
    try { $ver = [string]((Get-Content -LiteralPath $man -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch {}
    return [PSCustomObject]@{ Name = $short; Dir = $curDir; Manifest = $man; Version = $ver }
}

function Ensure-ScoopBucketsReady([string[]]$BucketNames = @('main','extras','versions','java'), [string]$PreferredMirror = 'https://gh-proxy.com/') {
    $scoopPs1 = Ensure-ScoopChinaReady -PreferredMirror $PreferredMirror -EnableGhProxy ([bool]$PreferredMirror)
    $uHome = Get-SandboxUserHome
    $gitCmd = Join-Path $uHome 'scoop\apps\git\current\cmd'
    if (Test-Path -LiteralPath $gitCmd) {
        if ($env:PATH -notlike "*$gitCmd*") { $env:PATH = "$gitCmd;$env:PATH" }
    }
    $needBoot = @()
    if (-not (Test-ScoopAppInstalled '7zip')) { $needBoot += '7zip' }
    if (-not (Get-Command git -ErrorAction SilentlyContinue) -and -not (Test-ScoopAppInstalled 'git')) { $needBoot += 'git' }
    if ($needBoot.Count -gt 0) {
        # CRITICAL: Always use Write-Host (never bare "$_") so stdout pipeline never pollutes return value $scoopPs1!
        & $scoopPs1 install --no-update-scoop @needBoot 2>&1 | ForEach-Object { Write-Host "$_" }
        if (Test-Path -LiteralPath $gitCmd) { $env:PATH = "$gitCmd;$env:PATH" }
    }
    $existing = (& $scoopPs1 bucket list 2>&1 | Out-String)
    foreach ($rawName in $BucketNames) {
        if (-not $rawName) { continue }
        $name = if ($rawName.ToLowerInvariant() -eq 'version') { 'versions' } else { $rawName.ToLowerInvariant() }
        if ($existing -notmatch ("(?m)^\s*" + [regex]::Escape($name) + "\b")) {
            $njuUrl = "https://mirror.nju.edu.cn/git/scoop-$name.git"
            Write-Host ">>> bucket add [$name] -> $njuUrl"
            & $scoopPs1 bucket add $name $njuUrl 2>&1 | ForEach-Object { Write-Host "$_" }
        } else {
            Write-Host "[exists] bucket: $name"
        }
    }
    return $scoopPs1
}

function Install-ScoopPackagesRobust {
    param(
        [Parameter(Mandatory = $true)][string[]]$Packages,
        [string[]]$Buckets = @('main', 'extras'),
        [string]$PreferredMirror = 'https://gh-proxy.com/'
    )
    $uHome = Get-SandboxUserHome
    $bList = New-Object System.Collections.Generic.List[string]
    foreach ($b in @('main') + @($Buckets)) {
        if ($b -and -not $bList.Contains($b)) { $bList.Add($b) }
    }
    foreach ($pkg in $Packages) {
        if ($pkg -match '^([^/]+)/') {
            $pb = $Matches[1].ToLowerInvariant()
            if (-not $bList.Contains($pb)) { $bList.Add($pb) }
        }
    }
    $scoopPs1 = Ensure-ScoopBucketsReady -BucketNames $bList.ToArray() -PreferredMirror $PreferredMirror
    Remove-Item (Join-Path $uHome 'scoop\cache\*.download') -Force -ErrorAction SilentlyContinue

    $installed = New-Object System.Collections.Generic.List[string]
    $skipped = New-Object System.Collections.Generic.List[string]
    $failed = New-Object System.Collections.Generic.List[string]

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        foreach ($pkg in $Packages) {
            $pkgTrim = ([string]$pkg).Trim()
            if (-not $pkgTrim) { continue }
            $short = ($pkgTrim -split '/')[-1]
            $cur = Test-ScoopAppInstalled $short
            if ($cur) {
                Write-Host "[skip] $pkgTrim ($($cur.Version)) already installed"
                $skipped.Add($pkgTrim)
                continue
            }
            Write-Host ">>> [scoop install] $pkgTrim"
            & $scoopPs1 install --no-update-scoop $pkgTrim 2>&1 | ForEach-Object { Write-Host "$_" }
            $cur = Test-ScoopAppInstalled $short
            if (-not $cur) {
                Write-Host "[retry] cleaning partial & switching mirror for $pkgTrim ..."
                Remove-Item (Join-Path $uHome 'scoop\cache\*.download') -Force -ErrorAction SilentlyContinue
                & $scoopPs1 uninstall $short 2>$null | Out-Null
                $altPref = if ($PreferredMirror -like '*gh-proxy.com*') { 'https://ghproxy.net/' } else { 'https://gh-proxy.com/' }
                $alt = Resolve-WorkingGhProxy -PreferredMirror $altPref
                if ($alt) { & $scoopPs1 config GH_PROXY $alt 2>$null | Out-Null }
                & $scoopPs1 install --no-update-scoop $pkgTrim 2>&1 | ForEach-Object { Write-Host "$_" }
                $cur = Test-ScoopAppInstalled $short
            }
            if ($cur) {
                Write-Host "[ok] $pkgTrim ($($cur.Version)) installed"
                $installed.Add($pkgTrim)
            } else {
                Write-Host "[fail] $pkgTrim install failed"
                $failed.Add($pkgTrim)
            }
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
    return [PSCustomObject]@{
        ScoopPs1  = $scoopPs1
        Installed = $installed.ToArray()
        Skipped   = $skipped.ToArray()
        Failed    = $failed.ToArray()
    }
}

# Resolve the tailscale.exe that is actually present, so templates stay one-liners.
function Get-TailscaleExe {
    $candidates = @(
        (Join-Path (Get-SandboxUserHome) 'Tools\tailscale\tailscale.exe'),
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

# Ignition runs Tailscale in userspace-networking mode (no Wintun driver, no Windows
# service) and listens on a dedicated named pipe. When that pipe is alive every CLI
# call must target it explicitly, otherwise tailscale.exe talks to the (absent or
# conflicting) system service socket. Returns @('--socket=...') or an empty array.
function Get-TailscaleCliPrefix {
    $us = '\\.\pipe\wb-tailscale-userspace'
    try {
        foreach ($n in [System.IO.Directory]::GetFiles('\\.\pipe\')) {
            if ($n -like '*wb-tailscale-userspace') { return @("--socket=$us") }
        }
    } catch {}
    $sockFile = Join-Path (Get-SandboxUserHome) '.web-bridge\tailscale\tailscaled.sock'
    if (Test-Path -LiteralPath $sockFile) { return @("--socket=$sockFile") }
    return @()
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
        [pscustomobject]@{ Id = 'wezterm';     Name = 'WezTerm';          Paths = @((Join-Path $apps 'wezterm\current\wezterm-gui.exe'), (Join-Path $shim 'wezterm-gui.exe'), (Join-Path $pf 'WezTerm\wezterm-gui.exe'), (Join-Path $pf 'WezTerm\wezterm.exe'), (Join-Path $shim 'wezterm.exe')) }
        [pscustomobject]@{ Id = 'nvim';        Name = 'Neovim';           Paths = @((Join-Path $apps 'neovim\current\bin\nvim.exe'), (Join-Path $shim 'nvim.exe'), (Join-Path $pf 'Neovim\bin\nvim.exe')) }
        [pscustomobject]@{ Id = 'neovim';      Name = 'Neovim';           Paths = @((Join-Path $apps 'neovim\current\bin\nvim.exe'), (Join-Path $shim 'nvim.exe'), (Join-Path $pf 'Neovim\bin\nvim.exe')) }
        [pscustomobject]@{ Id = 'sublime-text';Name = 'Sublime Text';     Paths = @((Join-Path $apps 'sublime-text\current\sublime_text.exe'), (Join-Path $shim 'subl.exe'), (Join-Path $pf 'Sublime Text\sublime_text.exe'), (Join-Path $h 'Tools\sublime-text\sublime_text.exe')) }
        [pscustomobject]@{ Id = 'yazi';        Name = 'Yazi';             Paths = @((Join-Path $apps 'yazi\current\yazi.exe'), (Join-Path $shim 'yazi.exe'), (Join-Path $h 'Tools\yazi\*\yazi.exe')) }
        [pscustomobject]@{ Id = 'neohtop';     Name = 'NeoHtop';          Paths = @((Join-Path $apps 'neohtop\current\NeoHtop.exe'), (Join-Path $local 'Programs\neohtop\NeoHtop.exe'), (Join-Path $pf 'NeoHtop\NeoHtop.exe'), (Join-Path $shim 'neohtop.exe')) }
        [pscustomobject]@{ Id = 'qutebrowser'; Name = 'qutebrowser';      Paths = @((Join-Path $apps 'qutebrowser\current\qutebrowser.exe'), (Join-Path $pf 'qutebrowser\qutebrowser.exe'), (Join-Path $local 'Programs\qutebrowser\qutebrowser.exe'), (Join-Path $h 'Tools\qutebrowser\qutebrowser.exe'), (Join-Path $h 'Tools\qutebrowser\*\qutebrowser.exe'), (Join-Path $shim 'qutebrowser.exe')) }
        [pscustomobject]@{ Id = '7zip';        Name = '7-Zip';            Paths = @((Join-Path $apps '7zip\current\7zFM.exe'), (Join-Path $pf '7-Zip\7zFM.exe')) }
        [pscustomobject]@{ Id = 'git';         Name = 'Git Bash';         Paths = @((Join-Path $apps 'git\current\git-bash.exe'), (Join-Path $pf 'Git\git-bash.exe')) }
        [pscustomobject]@{ Id = 'lightwan';    Name = 'LightWAN';         Paths = @((Join-Path $pf 'LightWAN\LightWAN.exe'), (Join-Path $pf86 'LightWAN\LightWAN.exe')) }
        [pscustomobject]@{ Id = 'wt';          Name = 'Windows Terminal'; Paths = @((Join-Path $apps 'windows-terminal\current\WindowsTerminal.exe'), (Join-Path $shim 'wt.exe'), (Join-Path $local 'Microsoft\WindowsApps\wt.exe')) }
        [pscustomobject]@{ Id = 'windows-terminal'; Name = 'Windows Terminal'; Paths = @((Join-Path $apps 'windows-terminal\current\WindowsTerminal.exe'), (Join-Path $shim 'wt.exe'), (Join-Path $local 'Microsoft\WindowsApps\wt.exe')) }
        [pscustomobject]@{ Id = 'ghidra';      Name = 'Ghidra';           Paths = @((Join-Path $apps 'ghidra\current\ghidraRun.bat')) }
        [pscustomobject]@{ Id = 'x64dbg';      Name = 'x64dbg';           Paths = @((Join-Path $apps 'x64dbg\current\release\x64\x64dbg.exe'), (Join-Path $shim 'x64dbg.exe')) }
        [pscustomobject]@{ Id = 'imhex';       Name = 'ImHex';            Paths = @((Join-Path $apps 'imhex\current\ImHex.exe'), (Join-Path $shim 'imhex.exe'), (Join-Path $pf 'ImHex\imhex-gui.exe'), (Join-Path $pf 'ImHex\imhex.exe')) }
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

# Unified Software + Auto-Configuration Deployment Engine (Direct / Scoop switchable)
function Apply-SoftwarePostConfig([string]$Id, [object]$Profile, [string]$InstalledPath = '', [string]$CustomScript = '', [bool]$AutoLaunch = $false) {
    $h = Get-SandboxUserHome
    $shellExe = if ($Profile -and $Profile.defaultShell) { [string]$Profile.defaultShell } else { 'powershell.exe' }

    switch ($Id.ToLowerInvariant()) {
        'wezterm' {
            $shArgs = if ($shellExe -match 'cmd') { "'cmd.exe'" } elseif ($shellExe -match 'pwsh') { "'pwsh.exe', '-NoLogo'" } else { "'powershell.exe', '-NoLogo'" }
            $lua = "return {`n  default_prog = { $shArgs },`n}`n"
            [IO.File]::WriteAllText((Join-Path $h '.wezterm.lua'), $lua, (New-Object System.Text.UTF8Encoding($false)))
            $wzDir = Join-Path $h 'scoop\apps\wezterm\current'
            if (Test-Path -LiteralPath $wzDir) { Add-SandboxUserPath @($wzDir) }
            if (Test-Path -LiteralPath "$env:ProgramFiles\WezTerm") { Add-SandboxUserPath @("$env:ProgramFiles\WezTerm") }
            Write-Output "[config] wezterm -> wrote ~/.wezterm.lua (default_prog=$shellExe)"
            $wzExe = if ($InstalledPath) { $InstalledPath } else { Resolve-KnownApp 'wezterm' }
            if ($AutoLaunch -and $wzExe) { Start-GuiOrLauncher -FilePath $wzExe | Out-Null }
        }
        'neovim' {
            Add-SandboxUserPath @("$env:ProgramFiles\Neovim\bin")
            [Environment]::SetEnvironmentVariable('EDITOR', 'nvim', 'User')
            $env:EDITOR = 'nvim'
            Write-Output '[config] neovim -> PATH + EDITOR=nvim'
        }
        'sublime-text' {
            $stDir = Join-Path $h 'scoop\apps\sublime-text\current'
            if (-not (Test-Path -LiteralPath $stDir)) { $stDir = Join-Path $h 'Tools\sublime-text' }
            if (Test-Path -LiteralPath $stDir) { Add-SandboxUserPath @($stDir) }
            Write-Output "[config] sublime-text -> PATH ($stDir)"
        }
        'qutebrowser' {
            $qb = if ($InstalledPath) { $InstalledPath } else { Resolve-KnownApp 'qutebrowser' }
            if ($qb) { Add-SandboxUserPath @((Split-Path -Parent $qb)) }
            $startUrl = if ($Profile -and $Profile.quteStartUrl) { [string]$Profile.quteStartUrl } else { 'http://127.0.0.1:18999/' }
            $cfgDirs = @((Join-Path $h 'AppData\Roaming\qutebrowser\config'))
            if ($env:APPDATA) {
                $envDir = Join-Path $env:APPDATA 'qutebrowser\config'
                if ($cfgDirs -notcontains $envDir) { $cfgDirs += $envDir }
            }
            foreach ($qbCfgDir in $cfgDirs) {
                $qbCfg = Join-Path $qbCfgDir 'config.py'
                if (-not (Test-Path -LiteralPath $qbCfg)) {
                    New-Item -ItemType Directory -Force -Path $qbCfgDir | Out-Null
                    $cfgBody = "config.load_autoconfig(False)`nc.url.start_pages = ['$startUrl']`nc.url.default_page = '$startUrl'`nc.auto_save.session = True`n"
                    [IO.File]::WriteAllText($qbCfg, $cfgBody, (New-Object System.Text.UTF8Encoding($false)))
                    Write-Output "[config] qutebrowser -> wrote $qbCfg (start=$startUrl)"
                }
            }
            if ($AutoLaunch -and $qb) { Start-GuiOrLauncher -FilePath $qb -ArgumentList @($startUrl) | Out-Null }
        }
        'lightwan' {
            $lw = if ($InstalledPath) { $InstalledPath } else { Resolve-KnownApp 'lightwan' }
            if ($AutoLaunch -and $lw) { Start-GuiOrLauncher -FilePath $lw | Out-Null }
        }
        'python' {
            $pyDir = Join-Path $h 'scoop\apps\python\current'
            $pyExe = Join-Path $pyDir 'python.exe'
            if (Test-Path -LiteralPath $pyExe) {
                Add-SandboxUserPath @($pyDir, (Join-Path $pyDir 'Scripts'))
                & $pyExe -m pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple 2>$null | Out-Null
                Write-Output ('[config] python -> ' + (& $pyExe --version 2>&1) + ' + Tsinghua pip mirror')
                $pips = if ($Profile -and $Profile.pipPackages) { [string]$Profile.pipPackages } else { '' }
                $pkgArr = @($pips.Trim() -split '[\s,]+' | Where-Object { $_ })
                if ($pkgArr.Count -gt 0) {
                    Write-Output ('[config] pip install -> ' + ($pkgArr -join ' '))
                    & $pyExe -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple @pkgArr 2>&1 | Out-String | Write-Output
                }
            }
        }
        'git' {
            $env:PATH = "$(Join-Path $h 'scoop\shims');$env:PATH"
            if (Get-Command git.exe -ErrorAction SilentlyContinue) {
                & git.exe config --global core.autocrlf false 2>$null
                if ($Profile -and $Profile.gitName -and ([string]$Profile.gitName).Trim()) {
                    & git.exe config --global user.name ([string]$Profile.gitName).Trim() 2>$null
                    Write-Output ('[config] git user.name = ' + ([string]$Profile.gitName).Trim())
                }
                if ($Profile -and $Profile.gitEmail -and ([string]$Profile.gitEmail).Trim()) {
                    & git.exe config --global user.email ([string]$Profile.gitEmail).Trim() 2>$null
                    Write-Output ('[config] git user.email = ' + ([string]$Profile.gitEmail).Trim())
                }
            }
        }
        'temurin25-jdk' {
            $jdk = Join-Path $h 'scoop\apps\temurin25-jdk\current'
            if (Test-Path -LiteralPath $jdk) {
                Add-SandboxUserPath @((Join-Path $jdk 'bin'))
                [Environment]::SetEnvironmentVariable('JAVA_HOME', $jdk, 'User')
                $env:JAVA_HOME = $jdk
                Write-Output ('[config] JAVA_HOME = ' + $jdk)
            }
        }
        'ghidra' {
            $jdk = Join-Path $h 'scoop\apps\temurin25-jdk\current'
            if (Test-Path -LiteralPath $jdk) {
                Add-SandboxUserPath @((Join-Path $jdk 'bin'))
                [Environment]::SetEnvironmentVariable('JAVA_HOME', $jdk, 'User')
                $env:JAVA_HOME = $jdk
            }
        }
        'openssh' {
            $wb = Install-WbScript -PrimaryUrl $(if ($Profile -and $Profile.wbUrl) { [string]$Profile.wbUrl } else { '' })
            $pubKeys = if ($Profile -and $Profile.sshPubKeys) { [string]$Profile.sshPubKeys } else { '' }
            $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $wb, '-Action', 'sshd')
            if ($pubKeys.Trim()) {
                $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pubKeys))
                $a += @('-PubKeyB64', $b64)
            }
            & powershell.exe @a 2>&1 | Out-String | Write-Output
            $sshCfg = if ($Profile -and $Profile.sshConfig) { [string]$Profile.sshConfig } else { '' }
            if ($sshCfg.Trim()) {
                $d = Join-Path $h '.ssh'
                New-Item -ItemType Directory -Force -Path $d | Out-Null
                $cf = Join-Path $d 'config'
                [IO.File]::WriteAllText($cf, ($sshCfg.TrimEnd() + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
                Write-Output ('[config] wrote ~/.ssh/config -> ' + $cf)
            }
            if ($shellExe -match 'pwsh') {
                $pwsh = Get-Command pwsh.exe -ErrorAction SilentlyContinue
                if ($pwsh) {
                    Invoke-ElevatedBlock ("Set-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value '" + $pwsh.Source.Replace("'", "''") + "'")
                }
            }
        }
        'tailscale' {
            $wb = Install-WbScript -PrimaryUrl $(if ($Profile -and $Profile.wbUrl) { [string]$Profile.wbUrl } else { '' })
            $tsKey = if ($Profile -and $Profile.tsAuthKey) { ([string]$Profile.tsAuthKey).Trim() } else { '' }
            $tsHost = if ($Profile -and $Profile.tsHostname) { ([string]$Profile.tsHostname).Trim() } else { '' }
            $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $wb, '-Action', 'tailscale')
            if ($tsKey) { $a += @('-AuthKey', $tsKey) }
            if ($tsHost) { $a += @('-Hostname', $tsHost) }
            if ($Profile -and $Profile.tsAcceptRoutes) { $a += '-AcceptRoutes' }
            & powershell.exe @a 2>&1 | Out-String | Write-Output
        }
        default {
            if ($InstalledPath -and (Test-Path -LiteralPath $InstalledPath -PathType Leaf)) {
                Add-SandboxUserPath @((Split-Path -Parent $InstalledPath))
            }
        }
    }

    if ($CustomScript -and $CustomScript.Trim()) {
        Write-Output "[config] running custom postScript for $Id ..."
        Invoke-Expression $CustomScript
    }
}

function Invoke-ParallelDownloadBatch([object[]]$Tasks, [int]$MaxThreads = 4) {
    if (-not $Tasks -or $Tasks.Count -le 1) { return }
    $threads = [math]::Max(1, [math]::Min(6, $MaxThreads))
    $pool = [RunspaceFactory]::CreateRunspacePool(1, $threads)
    $pool.Open()
    $handles = @()
    $workerCode = {
        param($Urls, $DestPath, $ExpectedType, $MinBytes)
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $parent = Split-Path -Parent $DestPath
        if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
        if ((Test-Path -LiteralPath $DestPath -PathType Leaf) -and ((Get-Item -LiteralPath $DestPath).Length -ge $MinBytes)) {
            return "[reuse] $(Split-Path -Leaf $DestPath)"
        }
        $tmp = "$DestPath.part"
        $ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0'
        foreach ($u in $Urls) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            try { & curl.exe -fsSL --ssl-no-revoke --connect-timeout 12 --max-time 300 --retry 1 -A $ua $u -o $tmp 2>$null } catch {}
            if ((Test-Path -LiteralPath $tmp -PathType Leaf) -and ((Get-Item -LiteralPath $tmp).Length -ge $MinBytes)) {
                Move-Item -LiteralPath $tmp -Destination $DestPath -Force
                $mb = [math]::Round((Get-Item -LiteralPath $DestPath).Length / 1MB, 2)
                return "[parallel-ok] $(Split-Path -Leaf $DestPath) ($mb MB)"
            }
        }
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        return "[parallel-fallback] $(Split-Path -Leaf $DestPath)"
    }
    try {
        foreach ($t in $Tasks) {
            $ps = [PowerShell]::Create()
            $ps.RunspacePool = $pool
            [void]$ps.AddScript($workerCode).AddArgument($t.Urls).AddArgument($t.DestPath).AddArgument($t.ExpectedType).AddArgument($t.MinBytes)
            $handles += [PSCustomObject]@{ Ps = $ps; Async = $ps.BeginInvoke() }
        }
        foreach ($hnd in $handles) {
            try {
                $res = $hnd.Ps.EndInvoke($hnd.Async)
                if ($res) { Write-Output ($res -join "`n") }
            } catch {} finally { $hnd.Ps.Dispose() }
        }
    } finally {
        $pool.Close()
        $pool.Dispose()
    }
}

function Invoke-SoftwareDeploy([string]$SpecJson) {
    $spec = $SpecJson | ConvertFrom-Json
    $mode = if ($spec.mode) { ([string]$spec.mode).ToLowerInvariant() } else { 'direct' }
    $mirror = if ($null -ne $spec.mirror) { [string]$spec.mirror } else { 'https://gh-proxy.com/' }
    $concurrency = if ($spec.concurrency) { [int]$spec.concurrency } else { 4 }
    $autoLaunch = [bool]$spec.autoLaunch
    $profile = $spec.profile
    $items = @($spec.items)
    if ($items.Count -eq 0) { throw 'no software selected' }

    $h = Get-SandboxUserHome
    $d = Get-SandboxDownloadsDir

    # 1. Apply global custom environment variables first
    if ($profile -and $profile.envVars -and ([string]$profile.envVars).Trim()) {
        foreach ($line in (([string]$profile.envVars) -split '\r?\n')) {
            $trim = $line.Trim()
            if (-not $trim -or $trim.StartsWith('#')) { continue }
            $eq = $trim.IndexOf('=')
            if ($eq -gt 0) {
                $k = $trim.Substring(0, $eq).Trim()
                $v = $trim.Substring($eq + 1).Trim()
                if ($k) {
                    [Environment]::SetEnvironmentVariable($k, $v, 'User')
                    Set-Item -Path ("Env:" + $k) -Value $v
                    Write-Output "[env] $k=$v"
                }
            }
        }
    }

    # 2. Partition selected items into Scoop vs Direct (openssh handled via service)
    $scoopItems = @()
    $directItems = @()
    $specialItems = @()
    $neededBuckets = New-Object System.Collections.Generic.List[string]
    $neededBuckets.Add('main')

    foreach ($it in $items) {
        $id = [string]$it.id
        if ($id -eq 'openssh') {
            $specialItems += $it
            continue
        }
        $hasDirect = ($null -ne $it.direct -and $it.direct.url)
        $hasScoop = ($null -ne $it.scoop -and $it.scoop.pkg)

        if ($mode -eq 'scoop') {
            if ($hasScoop) {
                $scoopItems += $it
                if ($it.scoop.bucket -and -not $neededBuckets.Contains([string]$it.scoop.bucket)) {
                    $neededBuckets.Add([string]$it.scoop.bucket)
                }
            } elseif ($hasDirect) {
                $directItems += $it
            }
        } else {
            if ($hasDirect) {
                $directItems += $it
            } elseif ($hasScoop) {
                $scoopItems += $it
                if ($it.scoop.bucket -and -not $neededBuckets.Contains([string]$it.scoop.bucket)) {
                    $neededBuckets.Add([string]$it.scoop.bucket)
                }
            }
        }
    }

    if (($scoopItems | Where-Object { $_.id -eq 'ghidra' }) -and -not ($scoopItems | Where-Object { $_.id -eq 'temurin25-jdk' })) {
        if (-not $neededBuckets.Contains('java')) { $neededBuckets.Add('java') }
    }

    # 3. Parallel prefetch ALL Direct installers simultaneously via RunspacePool!
    if ($directItems.Count -gt 1 -and $concurrency -gt 1) {
        $dlTasks = @()
        foreach ($it in $directItems) {
            if (Resolve-KnownApp ([string]$it.id)) { continue }
            $dirSpec = $it.direct
            $destFile = if ($dirSpec.destFile) { [string]$dirSpec.destFile } else { "$($it.id)-setup.bin" }
            $dlTasks += [PSCustomObject]@{
                Urls         = (Expand-GitHubMirrorUrls ([string]$dirSpec.url) $mirror)
                DestPath     = (Join-Path $d $destFile)
                ExpectedType = if ($dirSpec.type) { ([string]$dirSpec.type).ToUpperInvariant() } else { 'ANY' }
                MinBytes     = if ($dirSpec.minBytes) { [long]$dirSpec.minBytes } else { 102400 }
            }
        }
        if ($dlTasks.Count -gt 1) {
            Write-Output ("=== [Parallel Download] prefetching " + $dlTasks.Count + " package(s) with " + $concurrency + " threads ===")
            Invoke-ParallelDownloadBatch -Tasks $dlTasks -MaxThreads $concurrency
        }
    }

    # 4. Batch Scoop installation (per-package verification + mirror retry, never false-positives!)
    if ($scoopItems.Count -gt 0) {
        Write-Output ("=== [Scoop] installing " + $scoopItems.Count + " package(s) ===")
        $pkgs = New-Object System.Collections.Generic.List[string]
        foreach ($it in $scoopItems) {
            if ($it.id -eq 'ghidra' -and -not $pkgs.Contains('java/temurin25-jdk')) { $pkgs.Add('java/temurin25-jdk') }
            $specPkg = if ($it.scoop.bucket) { "$($it.scoop.bucket)/$($it.scoop.pkg)" } else { [string]$it.scoop.pkg }
            if ($specPkg -and -not $pkgs.Contains($specPkg)) { $pkgs.Add($specPkg) }
        }
        $scRes = Install-ScoopPackagesRobust -Packages $pkgs.ToArray() -Buckets $neededBuckets.ToArray() -PreferredMirror $mirror
        foreach ($it in $scoopItems) {
            $short = [string]$it.scoop.pkg
            $instInfo = Test-ScoopAppInstalled $short
            if (-not $instInfo) {
                Write-Output "[warn] skipping post-config/launch for failed package: $($it.id)"
                continue
            }
            $wantLaunch = if ($null -ne $it.autoLaunch) { [bool]$it.autoLaunch } else { $autoLaunch }
            $resolvedExe = if ($it.launchExe -and (Test-Path -LiteralPath ([string]$it.launchExe))) { [string]$it.launchExe } else { [string](Resolve-KnownApp ([string]$it.id)) }
            Apply-SoftwarePostConfig -Id ([string]$it.id) -Profile $profile -InstalledPath $resolvedExe -CustomScript ([string]$it.postScript) -AutoLaunch $wantLaunch
            if ($wantLaunch -and $resolvedExe -and ([string]$it.id -notin @('wezterm', 'qutebrowser', 'lightwan'))) {
                Start-GuiOrLauncher -FilePath $resolvedExe | Out-Null
            }
        }
    }

    # 5. Direct install, configure & launch
    foreach ($it in $directItems) {
        $id = [string]$it.id
        $dirSpec = $it.direct
        $wantLaunch = if ($null -ne $it.autoLaunch) { [bool]$it.autoLaunch } else { $autoLaunch }
        $existing = Resolve-KnownApp $id
        if ($existing) {
            Write-Output "[skip-install] $id already present: $existing"
            Apply-SoftwarePostConfig -Id $id -Profile $profile -InstalledPath $existing -CustomScript ([string]$it.postScript) -AutoLaunch $wantLaunch
            continue
        }
        Write-Output "=== [Direct] installing $id ==="
        $destFile = if ($dirSpec.destFile) { [string]$dirSpec.destFile } else { "$id-setup.bin" }
        $dlPath = Join-Path $d $destFile
        $expType = if ($dirSpec.type) { ([string]$dirSpec.type).ToUpperInvariant() } else { 'ANY' }
        $minBytes = if ($dirSpec.minBytes) { [long]$dirSpec.minBytes } else { 102400 }
        $urls = Expand-GitHubMirrorUrls ([string]$dirSpec.url) $mirror
        Invoke-RobustDownload -Urls $urls -DestPath $dlPath -ExpectedType $expType -MinBytes $minBytes | Out-Null

        if ($expType -eq 'ZIP') {
            $exRel = if ($dirSpec.extractDir) { [string]$dirSpec.extractDir } else { "Tools\$id" }
            $exDir = Join-Path $h $exRel
            Expand-Archive -LiteralPath $dlPath -DestinationPath $exDir -Force
            $foundExe = Get-ChildItem -Path $exDir -Filter '*.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
            $instPath = if ($foundExe) { $foundExe.FullName } else { $exDir }
            if ($foundExe) { Add-SandboxUserPath @($foundExe.DirectoryName) }
            Write-Output "[ok] extracted $id -> $exDir"
            Apply-SoftwarePostConfig -Id $id -Profile $profile -InstalledPath $instPath -CustomScript ([string]$it.postScript) -AutoLaunch $wantLaunch
        } elseif ($expType -eq 'MSI') {
            $sArgs = if ($dirSpec.silentArgs) { ([string]$dirSpec.silentArgs -split '\s+') } else { @('/qn', '/norestart') }
            $msiArgs = @('/i', $dlPath) + $sArgs
            $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
            if ($isAdmin) {
                Start-Process -FilePath 'msiexec.exe' -ArgumentList $msiArgs -Wait
            } else {
                $q = ($msiArgs | ForEach-Object { "'" + $_.Replace("'", "''") + "'" }) -join ','
                Invoke-ElevatedBlock "Start-Process -FilePath 'msiexec.exe' -ArgumentList @($q) -Wait"
            }
            $instPath = Resolve-KnownApp $id
            Write-Output "[ok] msi installed $id ($instPath)"
            Apply-SoftwarePostConfig -Id $id -Profile $profile -InstalledPath ([string]$instPath) -CustomScript ([string]$it.postScript) -AutoLaunch $wantLaunch
        } else {
            $sArgsStr = if ($dirSpec.silentArgs) { ([string]$dirSpec.silentArgs).Trim() } else { '' }
            if ($sArgsStr) {
                Start-Process -FilePath $dlPath -ArgumentList ($sArgsStr -split '\s+') -Wait
            } else {
                Start-GuiOrLauncher -FilePath $dlPath | Out-Null
            }
            $instPath = Resolve-KnownApp $id
            Write-Output "[ok] exe installed $id ($instPath)"
            Apply-SoftwarePostConfig -Id $id -Profile $profile -InstalledPath ([string]$instPath) -CustomScript ([string]$it.postScript) -AutoLaunch $wantLaunch
        }
        if ($wantLaunch -and $it.launchExe -and (Test-Path -LiteralPath ([string]$it.launchExe))) {
            Start-GuiOrLauncher -FilePath ([string]$it.launchExe) | Out-Null
        }
    }

    # 6. System service items (OpenSSH)
    foreach ($it in $specialItems) {
        Write-Output ("=== [Service] configuring " + $it.id + " ===")
        Apply-SoftwarePostConfig -Id ([string]$it.id) -Profile $profile -CustomScript ([string]$it.postScript) -AutoLaunch $false
    }

    # 7. Global custom post-deploy script
    if ($profile -and $profile.postScript -and ([string]$profile.postScript).Trim()) {
        Write-Output '=== [Post-Deploy] running custom script ==='
        Invoke-Expression ([string]$profile.postScript)
    }

    Write-Output ('=== Deploy complete (' + $items.Count + ' item(s), mode=' + $mode + ', threads=' + $concurrency + ') ===')
}
