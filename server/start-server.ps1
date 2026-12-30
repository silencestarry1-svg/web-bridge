# Web Bridge v3 Server Launcher (ASCII only, no BOM)
# Fixes 59997 TaskManager hangs:
# 1. Fast HTTP/2 keep-alive batch download via single curl.exe call (strict timeouts + mirror failover).
# 2. Launches wb_server.py completely OUT of 59997's process tree & pipe handles via:
#    Tier 1: WMI Win32_Process.Create (spawned by WmiPrvSE.exe -> zero inherited handles, never blocks 59997!)
#    Tier 2: Win32 CreateProcessW (bInheritHandles=false, CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | BREAKAWAY)
#    Tier 3: Start-Process fallback (no redirected pipes; wb_server.py writes --log-file directly)
# 3. Verifies http://127.0.0.1:<Port>/api/health and prints server.log on failure.
param(
    [int]$Port = 18999,
    [int]$KeeperPort = 18998,
    [string]$BaseUrl = 'https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/',
    [string]$Token = '',
    [string]$AppRoot = '',
    [switch]$SkipSync,
    [switch]$NoKeeper,
    [switch]$AutoIgnite,
    [string]$IgnitionProfileB64 = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Get-UserHome {
    if (Test-Path -LiteralPath 'C:\Users\cloudgame0') { return 'C:\Users\cloudgame0' }
    return $HOME
}

function Test-PythonExe([string]$ExePath) {
    if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { return $false }
    if ($ExePath -match 'WindowsApps\\python') { return $false }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $ver = & $ExePath -c "import sys, http.server; print(sys.version.split()[0])" 2>$null
        if ($LASTEXITCODE -eq 0 -and $ver -and ($ver.Trim() -match '^3\.')) { return $true }
    } catch {}
    finally { $ErrorActionPreference = $prev }
    return $false
}

function Find-PythonExe {
    $h = Get-UserHome
    $candidates = New-Object System.Collections.Generic.List[string]
    $fixed = @(
        (Join-Path $h 'scoop\apps\python\current\python.exe'),
        (Join-Path $h 'scoop\shims\python.exe'),
        'D:\python37\python.exe',
        'C:\Python313\python.exe',
        'C:\Python312\python.exe',
        'C:\Python311\python.exe',
        'C:\Python310\python.exe'
    )
    foreach ($f in $fixed) { if ($f) { $candidates.Add($f) } }

    # Glob common per-user / system Python installs
    foreach ($glob in @(
        (Join-Path $h 'AppData\Local\Programs\Python\Python3*\python.exe'),
        'C:\Program Files\Python3*\python.exe',
        'D:\python*\python.exe'
    )) {
        Get-Item -Path $glob -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | ForEach-Object {
            if (-not $candidates.Contains($_.FullName)) { $candidates.Add($_.FullName) }
        }
    }

    $g = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($g -and $g.Source -and -not $candidates.Contains($g.Source)) { $candidates.Add($g.Source) }
    $g3 = Get-Command python3.exe -ErrorAction SilentlyContinue
    if ($g3 -and $g3.Source -and -not $candidates.Contains($g3.Source)) { $candidates.Add($g3.Source) }

    foreach ($c in $candidates) {
        if (Test-PythonExe $c) { return $c }
    }
    throw 'No working Python 3 interpreter found (checked Scoop, AppData, D:\python37, PATH).'
}

function Sync-AssetsFast([string]$AppRoot, [string[]]$RelFiles, [string]$PrimaryBase, [string]$PythonExe = '') {
    $ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0'
    # Never trust jsDelivr @latest or testingcf @main (can stay frozen at old versions for hours/days!)
    $cleanPrimary = $PrimaryBase.TrimEnd('/') + '/'
    if ($cleanPrimary -match '@latest/') {
        $cleanPrimary = $cleanPrimary -replace '@latest/', '@main/'
    }
    if ($cleanPrimary -match 'testingcf\.jsdelivr\.net/.*@main/') {
        $cleanPrimary = 'https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/'
    }

    $refTag = 'main'
    if ($cleanPrimary -match 'web-bridge@([^/]+)/') { $refTag = $Matches[1] }

    # Upgrade mutable @main ref to exact immutable tag via China-reachable data.jsdelivr.com
    if ($refTag -eq 'main') {
        try {
            $jsdMeta = Invoke-RestMethod -Uri 'https://data.jsdelivr.com/v1/package/gh/silencestarry1-svg/web-bridge' -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
            if ($jsdMeta -and $jsdMeta.versions -and $jsdMeta.versions.Count -gt 0) {
                $latestVer = [string]$jsdMeta.versions[0]
                if ($latestVer -match '^[0-9]+\.[0-9]+\.[0-9]+$') {
                    $refTag = 'v' + $latestVer
                }
            }
        } catch {}
    }

    # Prefer immutable pinned tag / live China mirrors; NEVER use testingcf with @main or dead ghfast.top!
    $isPinnedFast = ($cleanPrimary -match '(?:gh-proxy\.com|ghproxy\.net|fastly\.jsdelivr\.net|testingcf\.jsdelivr\.net|gcore\.jsdelivr\.net)') -and (-not ($cleanPrimary -match 'testingcf\.jsdelivr\.net/.*@main/'))
    $candidates = @()
    if ($refTag -ne 'main') {
        $candidates += ("https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@$refTag/")
        $candidates += ("https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@$refTag/")
        $candidates += ("https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@$refTag/")
    }
    if ($isPinnedFast) { $candidates += $cleanPrimary }
    $candidates += @(
        'https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/',
        'https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/',
        ("https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@$refTag/"),
        ("https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@$refTag/"),
        ("https://cdn.jsdelivr.net/gh/silencestarry1-svg/web-bridge@$refTag/"),
        'https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/'
    )
    if (-not $isPinnedFast -and $cleanPrimary) { $candidates += $cleanPrimary }

    $bases = New-Object System.Collections.Generic.List[string]
    foreach ($b in $candidates) {
        if ($b -and -not $bases.Contains($b)) { $bases.Add($b) }
    }

    foreach ($rel in $RelFiles) {
        $dest = Join-Path $AppRoot ($rel -replace '/', '\')
        $parent = Split-Path -Parent $dest
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Force -Path $parent | Out-Null
        }
    }

    # Probe curl.exe capabilities safely (older Win10 curl 7.55 lacks --ssl-no-revoke and --parallel!)
    $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
    $curlNoRevoke = $false
    $curlParallel = $false
    if ($curlCmd) {
        try {
            $helpAll = ((& curl.exe --help all 2>$null) -join ' ')
            if (-not $helpAll) { $helpAll = ((& curl.exe --help 2>$null) -join ' ') }
            $curlNoRevoke = $helpAll -match '--ssl-no-revoke'
            $curlParallel = $helpAll -match '--parallel'
        } catch {}
    }

    function Invoke-SingleDownload([string]$Url, [string]$OutPath, [int]$MinLen = 64, [switch]$FastProbe) {
        $errs = New-Object System.Collections.Generic.List[string]
        Remove-Item -LiteralPath $OutPath -Force -ErrorAction SilentlyContinue
        $connSec = if ($FastProbe) { '3' } else { '4' }
        $maxSec = if ($FastProbe) { '8' } else { '12' }
        $iwrSec = if ($FastProbe) { 8 } else { 12 }

        # Tier A: curl.exe (only pass --ssl-no-revoke if supported; MUST verify $rc -eq 0 to reject truncated transfers!)
        if ($curlCmd) {
            $cArgs = New-Object System.Collections.Generic.List[string]
            $cArgs.Add('-fsSL')
            if ($curlNoRevoke) { $cArgs.Add('--ssl-no-revoke') }
            $cArgs.Add('--connect-timeout'); $cArgs.Add($connSec)
            $cArgs.Add('--max-time'); $cArgs.Add($maxSec)
            $cArgs.Add('-A'); $cArgs.Add($ua)
            $cArgs.Add($Url)
            $cArgs.Add('-o'); $cArgs.Add($OutPath)
            $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
            try {
                & curl.exe @cArgs 2>$null
                $rc = $LASTEXITCODE
            } catch { $rc = -1 }
            $ErrorActionPreference = $prev
            if (($rc -eq 0) -and (Test-Path -LiteralPath $OutPath) -and ((Get-Item -LiteralPath $OutPath).Length -ge $MinLen)) {
                return [PSCustomObject]@{ Ok = $true; Method = 'curl'; Err = '' }
            }
            $errs.Add("curl=$rc")
            Remove-Item -LiteralPath $OutPath -Force -ErrorAction SilentlyContinue
            # During fast mirror probing, if curl hit DNS/connect/timeout/partial (6,7,18,28), skip straight to next mirror!
            if ($FastProbe -and ($rc -in @(6, 7, 18, 28))) {
                return [PSCustomObject]@{ Ok = $false; Method = ''; Err = ($errs -join '; ') }
            }
        }

        # Tier B: Invoke-WebRequest with -UserAgent (NEVER -Headers @{ 'User-Agent' = ... }, which throws on older PS 5.1!)
        try {
            Invoke-WebRequest -Uri $Url -OutFile $OutPath -UseBasicParsing -TimeoutSec $iwrSec -UserAgent $ua
            if ((Test-Path -LiteralPath $OutPath) -and ((Get-Item -LiteralPath $OutPath).Length -ge $MinLen)) {
                return [PSCustomObject]@{ Ok = $true; Method = 'iwr'; Err = '' }
            }
        } catch {
            $errs.Add("iwr=$($_.Exception.Message)")
        }
        Remove-Item -LiteralPath $OutPath -Force -ErrorAction SilentlyContinue

        if ($FastProbe) {
            return [PSCustomObject]@{ Ok = $false; Method = ''; Err = ($errs -join '; ') }
        }

        # Tier C: HttpWebRequest with STRICT timeouts + Content-Length integrity check
        try {
            $req = [System.Net.HttpWebRequest]::Create($Url)
            $req.UserAgent = $ua
            $req.Timeout = 7000
            $req.ReadWriteTimeout = 10000
            $req.AllowAutoRedirect = $true
            $resp = $req.GetResponse()
            $expectedLen = -1
            try {
                $expectedLen = $resp.ContentLength
                $inStream = $resp.GetResponseStream()
                $outStream = [IO.File]::Create($OutPath)
                try { $inStream.CopyTo($outStream) } finally { $outStream.Close(); $inStream.Close() }
            } finally { $resp.Close() }
            $actualLen = if (Test-Path -LiteralPath $OutPath) { (Get-Item -LiteralPath $OutPath).Length } else { 0 }
            if (($actualLen -ge $MinLen) -and (($expectedLen -le 0) -or ($actualLen -ge $expectedLen))) {
                return [PSCustomObject]@{ Ok = $true; Method = 'httpweb'; Err = '' }
            }
            $errs.Add("http=truncated($actualLen/$expectedLen)")
        } catch {
            $errs.Add("http=$($_.Exception.Message)")
        }
        Remove-Item -LiteralPath $OutPath -Force -ErrorAction SilentlyContinue

        # Tier D: Python urllib fallback with Content-Length verification + atomic write
        if ($PythonExe -and (Test-Path -LiteralPath $PythonExe)) {
            $tmpPy = Join-Path $env:TEMP 'wb-dl-one.py'
            $pySrc = "import os,ssl,sys,urllib.request`nreq=urllib.request.Request(sys.argv[1],headers={'User-Agent':sys.argv[3]})`nctx=ssl._create_unverified_context()`nwith urllib.request.urlopen(req,timeout=12,context=ctx) as r:`n    data=r.read()`n    cl=r.headers.get('Content-Length')`n    if cl and len(data)<int(cl): raise IOError('truncated')`ntmp=sys.argv[2]+'.tmp'`nwith open(tmp,'wb') as f: f.write(data)`nos.replace(tmp,sys.argv[2])`n"
            [IO.File]::WriteAllText($tmpPy, $pySrc, (New-Object System.Text.UTF8Encoding($false)))
            $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
            try {
                & $PythonExe $tmpPy $Url $OutPath $ua 2>$null
                $prc = $LASTEXITCODE
            } catch { $prc = -1 }
            $ErrorActionPreference = $prev
            Remove-Item -LiteralPath $tmpPy -Force -ErrorAction SilentlyContinue
            if (($prc -eq 0) -and (Test-Path -LiteralPath $OutPath) -and ((Get-Item -LiteralPath $OutPath).Length -ge $MinLen)) {
                return [PSCustomObject]@{ Ok = $true; Method = 'python'; Err = '' }
            }
            $errs.Add("py=$prc")
        }

        return [PSCustomObject]@{ Ok = $false; Method = ''; Err = ($errs -join '; ') }
    }

    # Step 1: Probe fastest working mirror using server/wb_server.py (with anti-downgrade guard against stale CDN!)
    $curVer = $null
    $liveSrv = Join-Path ($AppRoot -replace '\.staging$', '') 'server\wb_server.py'
    if (Test-Path -LiteralPath $liveSrv) {
        $liveTxt = Get-Content -LiteralPath $liveSrv -Raw -ErrorAction SilentlyContinue
        if ($liveTxt -match 'SERVER_VERSION\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"') {
            try { $curVer = [version]$Matches[1] } catch {}
        }
    }

    $winningBase = $null
    $winningMethod = ''
    $probeErrs = New-Object System.Collections.Generic.List[string]
    $probeDest = Join-Path $AppRoot 'server\wb_server.py'
    $probeTmp = $probeDest + '.probe'
    Write-Host "[2/4] Probing fastest mirror ($($bases.Count) candidates)..."
    foreach ($base in $bases) {
        $r = Invoke-SingleDownload -Url ($base + 'server/wb_server.py') -OutPath $probeTmp -MinLen 100000 -FastProbe
        if ($r.Ok) {
            $candTxt = Get-Content -LiteralPath $probeTmp -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
            # EOF integrity guard: reject truncated wb_server.py before proceeding
            if ((-not $candTxt) -or ($candTxt -notmatch 'SERVER_VERSION\s*=') -or ($candTxt -notmatch 'if __name__\s*==\s*[''"]__main__[''"]')) {
                $probeErrs.Add("$base => wb_server.py incomplete/truncated (skipped)")
                Remove-Item -LiteralPath $probeTmp -Force -ErrorAction SilentlyContinue
                continue
            }
            # Reject stale CDN nodes serving an older version than what is already installed!
            if ($curVer) {
                if ($candTxt -match 'SERVER_VERSION\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"') {
                    $candVer = $null
                    try { $candVer = [version]$Matches[1] } catch {}
                    if ($candVer -and ($candVer -lt $curVer)) {
                        $probeErrs.Add("$base => stale v$candVer < installed v$curVer (skipped)")
                        Remove-Item -LiteralPath $probeTmp -Force -ErrorAction SilentlyContinue
                        continue
                    }
                }
            }
            Move-Item -LiteralPath $probeTmp -Destination $probeDest -Force
            $winningBase = $base
            $winningMethod = $r.Method
            Write-Host "[2/4] Mirror ready: $winningBase (via $winningMethod)"
            break
        }
        $probeErrs.Add("$base => $($r.Err)")
    }
    Remove-Item -LiteralPath $probeTmp -Force -ErrorAction SilentlyContinue

    if (-not $winningBase) {
        $detail = ($probeErrs | Select-Object -First 4) -join ' | '
        throw ('Failed to download server/wb_server.py from all mirrors. Diagnostics: ' + $detail)
    }

    $orderedBases = @($winningBase)
    foreach ($b in $bases) { if ($orderedBases -notcontains $b) { $orderedBases += $b } }

    # Step 2: Fast parallel batch download remaining files with automatic per-file mirror failover
    if ($PythonExe -and (Test-Path -LiteralPath $PythonExe)) {
        # Prefer Python 8-thread pool: works on all Windows versions, never hangs like non-parallel curl,
        # and automatically fails over per-file across top 4 mirrors with strict 10s socket timeout!
        Write-Host "[2/4] Syncing $($RelFiles.Count - 1) files in parallel (Python 8-thread pool)..."
        $pyManifest = Join-Path $env:TEMP 'wb-sync-batch.json'
        $pyBatchFile = Join-Path $env:TEMP 'wb-sync-batch.py'
        $topBases = @($orderedBases | Select-Object -First 4)
        $pairs = @()
        foreach ($rel in $RelFiles) {
            if ($rel -eq 'server/wb_server.py') { continue }
            $pairs += @{ r = $rel; d = (Join-Path $AppRoot ($rel -replace '/', '\')) }
        }
        $payload = @{ bases = $topBases; items = $pairs }
        [IO.File]::WriteAllText($pyManifest, ($payload | ConvertTo-Json -Depth 4 -Compress), (New-Object System.Text.UTF8Encoding($false)))
        $pyBatchSrc = "import concurrent.futures,json,os,ssl,sys,urllib.request`n" +
            "cfg=json.load(open(sys.argv[1],'r',encoding='utf-8'))`n" +
            "bases=cfg['bases']; items=cfg['items']`n" +
            "ctx=ssl._create_unverified_context()`n" +
            "ua=sys.argv[2]`n" +
            "def dl(x):`n" +
            "    rel=x['r']`n" +
            "    for b in bases:`n" +
            "        try:`n" +
            "            req=urllib.request.Request(b+rel,headers={'User-Agent':ua})`n" +
            "            with urllib.request.urlopen(req,timeout=12,context=ctx) as r:`n" +
            "                data=r.read()`n" +
            "                cl=r.headers.get('Content-Length')`n" +
            "                if cl and len(data)<int(cl): raise IOError('truncated')`n" +
            "            if len(data)<=64: continue`n" +
            "            if rel.endswith('.py'): compile(data, rel, 'exec')`n" +
            "            elif rel.endswith('.json'): json.loads(data.decode('utf-8'))`n" +
            "            tmp=x['d']+'.tmp'`n" +
            "            with open(tmp,'wb') as f: f.write(data)`n" +
            "            os.replace(tmp,x['d'])`n" +
            "            return True`n" +
            "        except Exception:`n" +
            "            pass`n" +
            "    return False`n" +
            "with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:`n" +
            "    res=list(pool.map(dl,items))`n" +
            "print(f'[2/4] Parallel batch finished: {sum(1 for r in res if r)}/{len(res)} files ok', flush=True)`n"
        [IO.File]::WriteAllText($pyBatchFile, $pyBatchSrc, (New-Object System.Text.UTF8Encoding($false)))
        $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        try { & $PythonExe $pyBatchFile $pyManifest $ua 2>&1 | ForEach-Object { Write-Host "$_" } } catch {}
        $ErrorActionPreference = $prev
        Remove-Item -LiteralPath $pyManifest,$pyBatchFile -Force -ErrorAction SilentlyContinue
    } elseif ($winningMethod -eq 'curl' -and $curlCmd -and $curlParallel) {
        Write-Host "[2/4] Syncing $($RelFiles.Count - 1) files in parallel (curl --parallel)..."
        $curlArgs = New-Object System.Collections.Generic.List[string]
        $curlArgs.Add('-fsSL')
        if ($curlNoRevoke) { $curlArgs.Add('--ssl-no-revoke') }
        $curlArgs.Add('--parallel')
        $curlArgs.Add('--parallel-max'); $curlArgs.Add('6')
        $curlArgs.Add('--connect-timeout'); $curlArgs.Add('6')
        $curlArgs.Add('--max-time'); $curlArgs.Add('18')
        $curlArgs.Add('-A'); $curlArgs.Add($ua)
        foreach ($rel in $RelFiles) {
            if ($rel -eq 'server/wb_server.py') { continue }
            $dest = Join-Path $AppRoot ($rel -replace '/', '\')
            $curlArgs.Add(($winningBase + $rel))
            $curlArgs.Add('-o'); $curlArgs.Add($dest)
        }
        $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        try { & curl.exe @curlArgs 2>$null } catch {}
        $ErrorActionPreference = $prev
    }

    # Step 3: Verify every file exists and > 64 bytes; repair any missing file across all mirrors
    $missing = @()
    foreach ($rel in $RelFiles) {
        $dest = Join-Path $AppRoot ($rel -replace '/', '\')
        if (-not ((Test-Path -LiteralPath $dest) -and ((Get-Item -LiteralPath $dest).Length -gt 64))) {
            $missing += $rel
        }
    }
    if ($missing.Count -gt 0) {
        Write-Host "[2/4] Repairing $($missing.Count) missing file(s)..."
        foreach ($rel in $missing) {
            $dest = Join-Path $AppRoot ($rel -replace '/', '\')
            $ok = $false
            $fileErrs = New-Object System.Collections.Generic.List[string]
            foreach ($b in $orderedBases) {
                $r = Invoke-SingleDownload -Url ($b + $rel) -OutPath $dest -MinLen 64 -FastProbe
                if ($r.Ok) { $ok = $true; break }
                $fileErrs.Add("$b => $($r.Err)")
            }
            if (-not $ok) {
                $detail = ($fileErrs | Select-Object -First 3) -join ' | '
                throw ('Failed to download ' + $rel + ' from all mirrors. Diagnostics: ' + $detail)
            }
        }
    }
    return $winningBase
}

function Start-DetachedDaemon([string]$ExePath, [string]$ArgString, [string]$WorkDir) {
    $fullCmdLine = '"' + $ExePath + '" ' + $ArgString

    # Tier 1: WMI Win32_Process.Create (spawned by WmiPrvSE.exe, zero inherited pipes, outside 59997 Job!)
    try {
        $startupClass = [wmiclass]'Win32_ProcessStartup'
        $startup = $startupClass.CreateInstance()
        $startup.ShowWindow = 0
        $procClass = [wmiclass]'Win32_Process'
        $res = $procClass.Create($fullCmdLine, $WorkDir, $startup)
        if ($res -and $res.ReturnValue -eq 0 -and $res.ProcessId) {
            return [PSCustomObject]@{ Method = 'WMI'; Pid = [int]$res.ProcessId }
        }
    } catch {}

    # Tier 2: Win32 CreateProcessW with bInheritHandles = false + CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    try {
        if (-not ('WbWin32Launcher' -as [type])) {
            Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WbWin32Launcher {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX; public int dwY; public int dwXSize; public int dwYSize;
        public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
        public int dwFlags; public short wShowWindow; public short cbReserved2;
        public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(
        string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
        bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    public static int Spawn(string cmdLine, string workDir) {
        uint[] flagSets = new uint[] {
            0x08000000u | 0x00000200u | 0x01000000u,
            0x08000000u | 0x00000200u
        };
        foreach (uint flags in flagSets) {
            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            PROCESS_INFORMATION pi;
            if (CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, workDir, ref si, out pi)) {
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                return pi.dwProcessId;
            }
        }
        return 0;
    }
}
"@
        }
        $cpPid = [WbWin32Launcher]::Spawn($fullCmdLine, $WorkDir)
        if ($cpPid -gt 0) {
            return [PSCustomObject]@{ Method = 'CreateProcessW'; Pid = $cpPid }
        }
    } catch {}

    # Tier 3: Last-resort Start-Process without pipe redirection (wb_server.py handles --log-file itself)
    $p = Start-Process -FilePath $ExePath -ArgumentList $ArgString -WorkingDirectory $WorkDir -WindowStyle Hidden -PassThru
    return [PSCustomObject]@{ Method = 'StartProcess'; Pid = $p.Id }
}

$tStart = Get-Date
$uHome = Get-UserHome
$appRoot = if ($AppRoot -and $AppRoot.Trim()) { $AppRoot.Trim() } else { Join-Path $uHome 'Tools\web-bridge' }
$serverPy = Join-Path $appRoot 'server\wb_server.py'
$logFile = Join-Path $appRoot 'server.log'

$filesToSync = @(
    'server/wb_server.py',
    'server/wb_keeper.py',
    'server/start-server.ps1',
    'server/webos_runtime.py',
    'server/ignition_engine.py',
    'server/log_manager.py',
    'server/plugins/sys_tools.py',
    'server/plugins/sandbox_doctor.py',
    'index.html',
    'styles/workbench.css',
    'config/endpoints.json',
    'config/scoopfile.json',
    'config/software-catalog.json',
    'config/vault.enc.json',
    'src/boot.js',
    'src/mini-app.js',
    'src/main.js',
    'src/core/state.js',
    'src/core/transport.js',
    'src/core/template-engine.js',
    'src/core/frontend-lab.js',
    'src/core/ignition-profile.js',
    'src/core/log-blackbox.js',
    'src/core/vault.js',
    'src/ui/dom.js',
    'src/ui/topbar.js',
    'src/ui/webos-view.js',
    'src/ui/command-view.js',
    'src/ui/files-view.js',
    'src/ui/logs-view.js',
    'src/ui/apps-view.js',
    'src/ui/tm-bootstrap-view.js',
    'src/ui/terminal-dock.js',
    'templates/manifest.json',
    'templates/prelude.ps1',
    'templates/sandbox-quick.json',
    'templates/tailscale.json',
    'templates/ssh-setup.json',
    'templates/python-scoop.json',
    'templates/china-apps.json',
    'templates/frontend-lab.json',
    'templates/protocol-probe.json',
    'scripts/wb.ps1'
)

function Stop-PortListener([int]$TargetPort) {
    try {
        $existing = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue
        foreach ($conn in $existing) {
            if ($conn.OwningProcess -gt 4) {
                Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
            }
        }
        Start-Sleep -Milliseconds 300
    } catch {}
}

function Wait-WebOsHealth([int]$TargetPort, [int]$PidToWatch, [string]$AuthTok) {
    $hdrs = if ($AuthTok) { @{ 'X-WB-Token' = $AuthTok } } else { @{} }
    for ($i = 0; $i -lt 36; $i++) {
        Start-Sleep -Milliseconds 250
        if ($PidToWatch -gt 0 -and -not (Get-Process -Id $PidToWatch -ErrorAction SilentlyContinue)) {
            return $null
        }
        $listening = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue
        if (-not $listening) { continue }
        try {
            $resp = Invoke-RestMethod -Uri ("http://127.0.0.1:$TargetPort/api/health") -Headers $hdrs -TimeoutSec 2
            if ($resp -and $resp.ok) { return $resp }
        } catch {}
    }
    return $null
}

function Build-ServerArgs([string]$RootDir, [string]$LogPath, [bool]$WantIgnite, [string]$AuthTok) {
    $srvPy = Join-Path $RootDir 'server\wb_server.py'
    $src = Get-Content -LiteralPath $srvPy -Raw -ErrorAction SilentlyContinue
    $a = ('"' + $srvPy + '" --host 0.0.0.0 --port ' + $Port + ' --root "' + $RootDir + '"')
    if ($src -match '--log-file') { $a += (' --log-file "' + $LogPath + '"') }
    if ($WantIgnite -and ($src -match '--auto-ignite')) { $a += ' --auto-ignite' }
    if ($AuthTok) {
        $safeTok = $AuthTok.Replace('"', '\"')
        $a += (' --token "' + $safeTok + '"')
    }
    return $a
}

$py = Find-PythonExe
Write-Output ('[1/4] Python : ' + $py)

$isGitRepo = Test-Path -LiteralPath (Join-Path $appRoot '.git')
$stageDir = $appRoot + '.staging'
$prevDir = $appRoot + '.prev'
$swappedFromPrev = $false

if (-not $SkipSync) {
    if ($isGitRepo) {
        Write-Output '[2/4] Git repo detected, skipping remote sync to preserve workspace'
    } else {
        if (Test-Path -LiteralPath $stageDir) {
            Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        $usedBase = Sync-AssetsFast -AppRoot $stageDir -RelFiles $filesToSync -PrimaryBase $BaseUrl -PythonExe $py
        $syncSec = [math]::Round(((Get-Date) - $tStart).TotalSeconds, 1)

        # Pre-flight Python bytecode check BEFORE stopping the running server!
        $pyFiles = @(
            'server\wb_server.py',
            'server\wb_keeper.py',
            'server\webos_runtime.py',
            'server\ignition_engine.py',
            'server\log_manager.py',
            'server\plugins\sys_tools.py',
            'server\plugins\sandbox_doctor.py'
        ) | ForEach-Object { Join-Path $stageDir $_ } | Where-Object { Test-Path -LiteralPath $_ }
        if ($pyFiles.Count -gt 0) {
            $prevEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
            $chkOut = & $py -m py_compile @pyFiles 2>&1
            $chkCode = $LASTEXITCODE
            $ErrorActionPreference = $prevEap
            if ($chkCode -ne 0) {
                Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
                throw ('Pre-flight py_compile failed on staged files (live server kept running): ' + ($chkOut -join ' '))
            }
            # Clean __pycache__ inside staging so directory stays tidy
            Get-ChildItem -Path $stageDir -Directory -Filter '__pycache__' -Recurse -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        }
        Write-Output ('[2/4] Staged & verified ' + $filesToSync.Count + ' files in ' + $syncSec + 's (' + $usedBase + ')')

        # Release our own CWD handle in case we were launched from inside $appRoot
        try { Set-Location -LiteralPath $env:TEMP } catch {}

        # Stop previous listener cleanly before atomic directory swap
        Stop-PortListener -TargetPort $Port

        if (Test-Path -LiteralPath $appRoot) {
            if (Test-Path -LiteralPath $prevDir) {
                Remove-Item -LiteralPath $prevDir -Recurse -Force -ErrorAction SilentlyContinue
            }
            try {
                Move-Item -LiteralPath $appRoot -Destination $prevDir -Force
                $swappedFromPrev = $true
            } catch {
                # Fallback if an external terminal/explorer locked $appRoot: still snapshot backup into $prevDir first!
                try {
                    New-Item -ItemType Directory -Force -Path $prevDir | Out-Null
                    Copy-Item -Path (Join-Path $appRoot '*') -Destination $prevDir -Recurse -Force -ErrorAction SilentlyContinue
                } catch {}
                Copy-Item -Path (Join-Path $stageDir '*') -Destination $appRoot -Recurse -Force
                Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
                $swappedFromPrev = Test-Path -LiteralPath (Join-Path $prevDir 'server\wb_server.py')
            }
        }
        if (Test-Path -LiteralPath $stageDir) {
            Move-Item -LiteralPath $stageDir -Destination $appRoot -Force
        }
    }
} else {
    Write-Output '[2/4] SkipSync set, using existing files'
    Stop-PortListener -TargetPort $Port
}

if (Test-Path -LiteralPath $logFile) {
    Remove-Item -LiteralPath $logFile -Force -ErrorAction SilentlyContinue
}

if ($IgnitionProfileB64 -and $IgnitionProfileB64.Trim()) {
    try {
        $wbDataDir = Join-Path $uHome '.web-bridge'
        New-Item -ItemType Directory -Force -Path $wbDataDir | Out-Null
        $b64 = $IgnitionProfileB64.Trim().Replace('-', '+').Replace('_', '/')
        while ($b64.Length % 4 -ne 0) { $b64 += '=' }
        $jsonText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
        [IO.File]::WriteAllText((Join-Path $wbDataDir 'ignition-profile.json'), $jsonText, (New-Object System.Text.UTF8Encoding($false)))
        Write-Output '[2.5/4] Saved custom ignition-profile.json'
    } catch {
        Write-Output ('[warn] Failed to decode IgnitionProfileB64: ' + $_.Exception.Message)
    }
}

$argStr = Build-ServerArgs -RootDir $appRoot -LogPath $logFile -WantIgnite ([bool]$AutoIgnite) -AuthTok $Token

# Best-effort allow inbound TCP on $Port and $KeeperPort in Windows Firewall
foreach ($fwPort in @($Port, $KeeperPort)) {
    if ($fwPort -le 0) { continue }
    try {
        $ruleName = "WebBridge-Agent-$fwPort"
        if (-not (Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue)) {
            New-NetFirewallRule -Name $ruleName -DisplayName "Web Bridge Agent ($fwPort)" -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort $fwPort -ErrorAction SilentlyContinue | Out-Null
        }
    } catch {}
}

$launched = Start-DetachedDaemon -ExePath $py -ArgString $argStr -WorkDir $appRoot
Write-Output ('[3/4] Spawned PID=' + $launched.Pid + ' via ' + $launched.Method)

$resp = Wait-WebOsHealth -TargetPort $Port -PidToWatch $launched.Pid -AuthTok $Token

if (-not $resp) {
    $logTail = if (Test-Path -LiteralPath $logFile) { Get-Content -LiteralPath $logFile -Raw -ErrorAction SilentlyContinue } else { '(no server.log created)' }
    if ($swappedFromPrev -and (Test-Path -LiteralPath (Join-Path $prevDir 'server\wb_server.py'))) {
        Write-Output '[rollback] New version failed health check; restoring previous working backup...'
        Stop-PortListener -TargetPort $Port
        $brokenDir = $appRoot + '.broken'
        if (Test-Path -LiteralPath $brokenDir) { Remove-Item -LiteralPath $brokenDir -Recurse -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $appRoot) { Move-Item -LiteralPath $appRoot -Destination $brokenDir -Force -ErrorAction SilentlyContinue }
        Move-Item -LiteralPath $prevDir -Destination $appRoot -Force
        $rbArgs = Build-ServerArgs -RootDir $appRoot -LogPath $logFile -WantIgnite $false -AuthTok $Token
        $rbLaunched = Start-DetachedDaemon -ExePath $py -ArgString $rbArgs -WorkDir $appRoot
        $rbResp = Wait-WebOsHealth -TargetPort $Port -PidToWatch $rbLaunched.Pid -AuthTok $Token
        if ($rbResp) {
            throw ('New version failed health check and was AUTOMATICALLY ROLLED BACK to v' + $rbResp.version + ' (PID=' + $rbResp.pid + '). Failure log: ' + $logTail)
        }
    }
    throw ('wb_server failed to pass health check on port ' + $Port + ' (PID=' + $launched.Pid + '). Log: ' + $logTail)
}

$totalSec = [math]::Round(((Get-Date) - $tStart).TotalSeconds, 1)
Write-Output ('[4/4] OK: wb_server v' + $resp.version + ' running (PID=' + $resp.pid + ', Python=' + $resp.pythonVersion + ', total=' + $totalSec + 's)')
Write-Output ('PC URL  : http://127.0.0.1:' + $Port + '/')
Write-Output ('MuMu URL: http://10.0.2.2:' + $Port + '/')

# Ensure independent Out-of-Band Keeper (:18998) is running from ~/.web-bridge/keeper/
if (-not $NoKeeper -and $KeeperPort -gt 0 -and $KeeperPort -ne $Port) {
    $srcKeeper = Join-Path $appRoot 'server\wb_keeper.py'
    if (Test-Path -LiteralPath $srcKeeper) {
        $keeperDir = Join-Path $uHome '.web-bridge\keeper'
        New-Item -ItemType Directory -Force -Path $keeperDir | Out-Null
        $dstKeeper = Join-Path $keeperDir 'wb_keeper.py'
        Copy-Item -LiteralPath $srcKeeper -Destination $dstKeeper -Force -ErrorAction SilentlyContinue
        $kListen = Get-NetTCPConnection -LocalPort $KeeperPort -State Listen -ErrorAction SilentlyContinue
        if (-not $kListen) {
            $kLog = Join-Path $keeperDir 'keeper.log'
            $kArgs = ('"' + $dstKeeper + '" --host 0.0.0.0 --port ' + $KeeperPort + ' --webos-port ' + $Port + ' --app-root "' + $appRoot + '" --base-url "' + $BaseUrl + '" --log-file "' + $kLog + '"')
            if ($Token) {
                $safeTok = $Token.Replace('"', '\"')
                $kArgs += (' --token "' + $safeTok + '"')
            }
            $kLaunched = Start-DetachedDaemon -ExePath $py -ArgString $kArgs -WorkDir $keeperDir
            Write-Output ('Keeper  : http://127.0.0.1:' + $KeeperPort + '/ (PID=' + $kLaunched.Pid + ')')
        } else {
            Write-Output ('Keeper  : http://127.0.0.1:' + $KeeperPort + '/ (already running)')
        }
    }
}

try {
    $tsBin = @((Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'), (Join-Path $uHome 'scoop\apps\tailscale\current\tailscale.exe'), (Join-Path $uHome 'scoop\shims\tailscale.exe')) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
    if ($tsBin) {
        $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        $tsIp = (& $tsBin ip -4 2>$null | Out-String).Trim()
        $ErrorActionPreference = $prev
        if ($tsIp -match '^100\.') {
            Write-Output ('TS URL  : http://' + $tsIp + ':' + $Port + '/')
            if (-not $NoKeeper -and $KeeperPort -gt 0) {
                Write-Output ('TS Keep : http://' + $tsIp + ':' + $KeeperPort + '/')
            }
        }
    }
} catch {}
