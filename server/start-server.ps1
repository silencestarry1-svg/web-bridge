# Web Bridge v3 Server Launcher (ASCII only, no BOM)
# Auto-discovers Python, downloads wb_server.py (and optional static UI archive) if missing,
# stops any stale wb_server.py on the same port, starts it detached on 0.0.0.0:18999,
# and verifies http://127.0.0.1:18999/api/health.
param(
    [int]$Port = 18999,
    [string]$BaseUrl = 'https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/',
    [string]$Token = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Get-UserHome {
    if (Test-Path -LiteralPath 'C:\Users\cloudgame0') { return 'C:\Users\cloudgame0' }
    return $HOME
}

function Find-PythonExe {
    $h = Get-UserHome
    $candidates = @(
        (Join-Path $h 'scoop\apps\python\current\python.exe'),
        (Join-Path $h 'scoop\shims\python.exe'),
        (Join-Path $h 'AppData\Local\Programs\Python\Python313\python.exe'),
        (Join-Path $h 'AppData\Local\Programs\Python\Python312\python.exe'),
        (Join-Path $h 'AppData\Local\Programs\Python\Python311\python.exe'),
        (Join-Path $h 'AppData\Local\Programs\Python\Python310\python.exe'),
        'D:\python37\python.exe',
        'C:\Python312\python.exe',
        'C:\Python311\python.exe'
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
    }
    $g = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($g -and $g.Source -and ($g.Source -notmatch 'WindowsApps\\python\.exe$')) { return $g.Source }
    throw 'No Python 3 interpreter found. Install Python (e.g. Scoop Python) or specify python.exe.'
}

function Download-Asset([string]$RelPath, [string]$DestPath) {
    $parent = Split-Path -Parent $DestPath
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    $cleanBase = $BaseUrl.TrimEnd('/') + '/'
    $urls = @(
        ($cleanBase + $RelPath),
        ('https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/' + $RelPath),
        ('https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/' + $RelPath),
        ('https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/' + $RelPath)
    )
    $ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0'
    foreach ($u in $urls) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            & curl.exe -fsSL --ssl-no-revoke --connect-timeout 12 -A $ua $u -o $DestPath 2>$null
        } catch {}
        $ErrorActionPreference = $prevEap
        if ((Test-Path -LiteralPath $DestPath) -and ((Get-Item -LiteralPath $DestPath).Length -gt 64)) {
            return $true
        }
        try {
            Invoke-WebRequest -Uri $u -OutFile $DestPath -UseBasicParsing -TimeoutSec 15 -Headers @{ 'User-Agent' = $ua }
            if ((Test-Path -LiteralPath $DestPath) -and ((Get-Item -LiteralPath $DestPath).Length -gt 64)) {
                return $true
            }
        } catch {}
    }
    throw ('Failed to download ' + $RelPath + ' from all mirrors')
}

$uHome = Get-UserHome
$appRoot = Join-Path $uHome 'Tools\web-bridge'
$serverPy = Join-Path $appRoot 'server\wb_server.py'

# Always refresh server + lightweight static web assets so http://10.0.2.2:18999/ serves same-origin UI on MuMu!
$filesToSync = @(
    'server/wb_server.py',
    'index.html',
    'styles/workbench.css',
    'config/endpoints.json',
    'config/scoopfile.json',
    'src/boot.js',
    'src/main.js',
    'src/core/state.js',
    'src/core/transport.js',
    'src/core/template-engine.js',
    'src/ui/dom.js',
    'src/ui/topbar.js',
    'src/ui/command-view.js',
    'src/ui/files-view.js',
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
    'scripts/wb.ps1'
)

Write-Output ('Syncing Web Bridge server + static UI into ' + $appRoot + ' ...')
foreach ($rel in $filesToSync) {
    $dest = Join-Path $appRoot ($rel -replace '/', '\')
    Download-Asset -RelPath $rel -DestPath $dest | Out-Null
}

# Stop previous listener on $Port if present
try {
    $existing = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    foreach ($conn in $existing) {
        if ($conn.OwningProcess -gt 4) {
            Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
        }
    }
} catch {}

$py = Find-PythonExe
$logOut = Join-Path $appRoot 'server.out.log'
$logErr = Join-Path $appRoot 'server.err.log'
$argList = @($serverPy, '--host', '0.0.0.0', '--port', [string]$Port, '--root', $appRoot)
if ($Token) { $argList += @('--token', $Token) }

$proc = Start-Process -FilePath $py -ArgumentList $argList -WorkingDirectory $appRoot -WindowStyle Hidden -RedirectStandardOutput $logOut -RedirectStandardError $logErr -PassThru

$healthy = $false
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 300
    try {
        $resp = Invoke-RestMethod -Uri ("http://127.0.0.1:$Port/api/health") -TimeoutSec 2
        if ($resp.ok) {
            $healthy = $true
            Write-Output ('OK: wb_server v' + $resp.version + ' running (PID=' + $resp.pid + ', Python=' + $resp.pythonVersion + ')')
            Write-Output ('PC URL  : http://127.0.0.1:' + $Port + '/')
            Write-Output ('MuMu URL: http://10.0.2.2:' + $Port + '/')
            break
        }
    } catch {}
}

if (-not $healthy) {
    $errText = if (Test-Path $logErr) { Get-Content -LiteralPath $logErr -Raw } else { '' }
    throw ('wb_server failed to start on port ' + $Port + '. ' + $errText)
}
