<#
.SYNOPSIS
    Web Bridge 本地沙箱全能部署脚本 (wb.ps1)
.DESCRIPTION
    既可直接无参运行进入交互式数字菜单，也可带子命令在 Windows Terminal / WezTerm 中直接运行：
      wb                -> 打开交互式菜单
      wb status         -> 查看 WebBridge(:18999) / Scoop / 桶 / 逆向工具 / qutebrowser / SSHD / Tailscale 状态
      wb server         -> 一键同步并后台启动/重启 Web Bridge 自有服务端 (:18999)
      wb qutebrowser    -> 免 Scoop 直装 qutebrowser v3.7.0 (-Mode silent 静默安装 | portable 绿色免装)
      wb init           -> 安装 Scoop + Python + Git + 7zip + sudo 并挂载 main/extras/versions/java 四大南大镜像桶
      wb buckets        -> 一键补齐 main / extras / versions (兼容 version) / java 南大镜像桶
      wb re             -> 一键安装逆向分析套件 (temurin25-jdk + ghidra + x64dbg + imhex + dark)
      wb sshd           -> 启用并配置 sshd（优先系统内置 OpenSSH.Server 能力，失败退回 Scoop 版）+ 自启 + 放行 22 + PowerShell 默认终端
      wb ssh-keys       -> 同时写入 administrators_authorized_keys 与 ~/.ssh/authorized_keys 并修正 ACL
      wb ssh-status     -> 查看 sshd 服务、22 端口监听与当前用户名
      wb ssh-keygen     -> 生成 ~/.ssh/id_ed25519（无密码，修复 PS5.1 空参数挂起）
      wb tailscale      -> 一键：安装 Tailscale + 注册启动 tailscaled 服务 + 入网登录
      wb ts-install     -> 只装 Tailscale 并注册服务（不登录）
      wb ts-up          -> 只做登录入网，可加 -Hostname / -AcceptRoutes / -EnableSsh
      wb ts-status      -> 组网状态总览（后端状态 / 本机 IP / 在线节点数 / AuthURL / 版本）
      wb ts-ip          -> 只输出本机 Tailscale IP
      wb ts-peers       -> 节点列表（主机名 / IP / 系统 / 在线 / 最后出现）
      wb ts-ping        -> 连通性测试，需 -Target <主机名或 100.x>
      wb ts-serve       -> 把本地端口反代到 tailnet，-Port 指定（默认 18999，原 59997 也可）；tailnet 没开 HTTPS 时加 -Http 80
      wb ts-serve-off   -> 清除所有 serve 反代
      wb ts-exit-node   -> 出口节点，-Mode advertise|use|off，use 需 -Target
      wb ts-down        -> 断开组网（保留登录态）
      wb ts-logout      -> 注销退出当前节点（关沙箱前执行可立即释放主机名，不影响其他在线机器）
      wb ts-uninstall   -> 停服务并卸载
      wb ssh            -> 免记 IP 自动发现并 SSH 直连在线 Tailscale 沙箱（单台秒连 / 多台编号秒选，可加 -Target / -User）
      wb open           -> 免记 IP 自动发现在线 Tailscale 沙箱并用浏览器打开 WebOS :18999（可加 -Target / -Port）
      wb export         -> 导出当前满意环境快照 JSON (自动复制到剪贴板并保存至 Downloads)
      wb reproduce      -> 从在线仓库 config/scoopfile.json 一键复现完整环境
      wb all            -> 全量一条龙部署 (init + re + sshd + tailscale)
#>
param(
    [Parameter(Position = 0)][string]$Action = 'menu',
    [string]$Mirror = 'https://ghfast.top/',
    [string]$AuthKey = '',
    [string]$PubKey = '',
    [string]$PubKeyB64 = '',
    # Tailscale / Server / qutebrowser 参数
    [string]$Target = '',
    [string]$User = 'cloudgame0',
    [int]$Port = 18999,
    [int]$Http = 0,
    [string]$Mode = '',
    [string]$Hostname = '',
    [string]$Token = '',
    [switch]$AcceptRoutes,
    [switch]$EnableSsh
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not $PubKey -and $PubKeyB64) {
    try {
        $PubKey = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PubKeyB64))
    } catch {
        throw "PubKeyB64 解码失败: $($_.Exception.Message)"
    }
}

function Write-Step([string]$Title) {
    Write-Host "`n========================================" -ForegroundColor Cyan
    Write-Host ">>> $Title" -ForegroundColor Cyan
    Write-Host "========================================" -ForegroundColor Cyan
}

function Get-SandboxUserHome {
    if (Test-Path -LiteralPath 'C:\Users\cloudgame0') { return 'C:\Users\cloudgame0' }
    return $HOME
}

function Get-SandboxDownloadsDir {
    $d = Join-Path (Get-SandboxUserHome) 'Downloads'
    if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
    return $d
}

function Test-IsAdmin {
    return ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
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
    if ($Url -notmatch '^https://(github\.com|raw\.githubusercontent\.com)/') { return @($Url) }
    $list = New-Object System.Collections.Generic.List[string]
    foreach ($m in @($PreferredMirror, 'https://ghfast.top/', 'https://gh-proxy.com/', 'https://ghproxy.net/')) {
        if ($m) {
            $c = $m.TrimEnd('/') + '/' + $Url
            if (-not $list.Contains($c)) { $list.Add($c) }
        }
    }
    if (-not $list.Contains($Url)) { $list.Add($Url) }
    return $list.ToArray()
}

function Test-DownloadedFile([string]$FilePath, [string]$ExpectedType = 'ANY', [long]$MinBytes = 512) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $FilePath).Length -lt $MinBytes) { return $false }
    $s = [IO.File]::OpenRead($FilePath)
    try {
        $buf = New-Object byte[] 512
        $n = $s.Read($buf, 0, 512)
    } finally { $s.Close() }
    if ($n -lt 4) { return $false }
    switch ($ExpectedType.ToUpperInvariant()) {
        'EXE' { return ($buf[0] -eq 0x4D -and $buf[1] -eq 0x5A) }
        'MSI' { return ($buf[0] -eq 0xD0 -and $buf[1] -eq 0xCF -and $buf[2] -eq 0x11 -and $buf[3] -eq 0xE0) }
        'ZIP' { return ($buf[0] -eq 0x50 -and $buf[1] -eq 0x4B) }
        'TEXT' {
            $h = [Text.Encoding]::UTF8.GetString($buf, 0, $n).ToLowerInvariant()
            return (-not ($h.Contains('<html') -or $h.Contains('<!doctype html')))
        }
        default { return $true }
    }
}

function Invoke-RobustDownload([string[]]$Urls, [string]$DestPath, [string]$ExpectedType = 'ANY', [long]$MinBytes = 1024) {
    $parent = Split-Path -Parent $DestPath
    if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    if (Test-DownloadedFile -FilePath $DestPath -ExpectedType $ExpectedType -MinBytes $MinBytes) {
        Write-Host "[已存在有效缓存] $DestPath" -ForegroundColor DarkGray
        return $DestPath
    }
    $tmp = "$DestPath.part"
    $ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0'
    foreach ($u in $Urls) {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        Write-Host "下载: $u" -ForegroundColor Yellow
        $prev = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { & curl.exe -fsSL --ssl-no-revoke --connect-timeout 15 --max-time 300 --retry 1 -A $ua $u -o $tmp 2>$null } catch {}
        $ErrorActionPreference = $prev
        if (-not (Test-DownloadedFile -FilePath $tmp -ExpectedType $ExpectedType -MinBytes $MinBytes)) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            try {
                $wc = New-Object System.Net.WebClient
                $wc.Headers.Add('User-Agent', $ua)
                $wc.DownloadFile($u, $tmp)
            } catch {}
        }
        if (Test-DownloadedFile -FilePath $tmp -ExpectedType $ExpectedType -MinBytes $MinBytes) {
            Move-Item -LiteralPath $tmp -Destination $DestPath -Force
            return $DestPath
        }
    }
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    throw "全部下载镜像均失败: $($Urls[0])"
}

function Invoke-ElevatedBlock([string]$ScriptContent) {
    $tmpPs1 = Join-Path $env:TEMP ("wb-elevated-" + [Guid]::NewGuid().ToString('N').Substring(0, 8) + ".ps1")
    Set-Content -LiteralPath $tmpPs1 -Value $ScriptContent -Encoding UTF8
    try {
        if (Test-IsAdmin) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tmpPs1
        } else {
            $uHome = Get-SandboxUserHome
            $sudoPs1 = Join-Path $uHome 'scoop\apps\sudo\current\sudo.ps1'
            if (Test-Path -LiteralPath $sudoPs1) {
                Write-Host "[通过 Scoop sudo 提权执行系统服务操作...]" -ForegroundColor Cyan
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $sudoPs1 powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tmpPs1
            } else {
                Write-Host "[请求管理员权限执行系统服务操作...]" -ForegroundColor Cyan
                $p = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',$tmpPs1 -Verb RunAs -Wait -PassThru
                if ($p.ExitCode -ne 0) { throw "提权任务退出码异常: $($p.ExitCode)" }
            }
        }
    } finally {
        Remove-Item -LiteralPath $tmpPs1 -Force -ErrorAction SilentlyContinue
    }
}

function Ensure-ScoopCore {
    $uHome = Get-SandboxUserHome
    $scoopDir = Join-Path $uHome 'scoop'
    $scoopShims = Join-Path $scoopDir 'shims'
    $scoopPs1 = Join-Path $scoopDir 'apps\scoop\current\bin\scoop.ps1'
    $dlDir = Join-Path (Get-SandboxDownloadsDir) 'scoop-bootstrap'

    $env:SCOOP = $scoopDir
    [Environment]::SetEnvironmentVariable('SCOOP', $scoopDir, 'User')
    Add-SandboxUserPath @($scoopShims)

    if (-not (Test-Path -LiteralPath $scoopPs1)) {
        Write-Step "初始化安装 Scoop (防空目录离线包机制)"
        if (Test-Path -LiteralPath $scoopDir) {
            Write-Host "清理残留的不完整空目录: $scoopDir" -ForegroundColor Yellow
            Remove-Item -LiteralPath $scoopDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        $instScript = Join-Path $dlDir 'install-scoop.ps1'
        $coreZip = Join-Path $dlDir 'scoop-core.zip'
        $mainZip = Join-Path $dlDir 'scoop-main.zip'

        Invoke-RobustDownload -Urls (Expand-GitHubMirrorUrls 'https://raw.githubusercontent.com/ScoopInstaller/Install/master/install.ps1' $Mirror) -DestPath $instScript -ExpectedType 'TEXT' -MinBytes 2048 | Out-Null
        Invoke-RobustDownload -Urls (Expand-GitHubMirrorUrls 'https://github.com/ScoopInstaller/Scoop/archive/master.zip' $Mirror) -DestPath $coreZip -ExpectedType 'ZIP' -MinBytes 200000 | Out-Null
        Invoke-RobustDownload -Urls (Expand-GitHubMirrorUrls 'https://github.com/ScoopInstaller/Main/archive/master.zip' $Mirror) -DestPath $mainZip -ExpectedType 'ZIP' -MinBytes 1000000 | Out-Null

        $patched = Get-Content -LiteralPath $instScript -Raw -Encoding UTF8
        $patched = $patched.Replace('https://github.com/ScoopInstaller/Scoop/archive/master.zip', ([System.Uri]$coreZip).AbsoluteUri)
        $patched = $patched.Replace('https://github.com/ScoopInstaller/Main/archive/master.zip', ([System.Uri]$mainZip).AbsoluteUri)
        $patched = $patched.Replace('https://github.com/ScoopInstaller/Scoop.git', 'https://mirror.nju.edu.cn/git/scoop.git')
        $patched = $patched.Replace('https://github.com/ScoopInstaller/Main.git', 'https://mirror.nju.edu.cn/git/scoop-main.git')
        Set-Content -LiteralPath $instScript -Value $patched -Encoding UTF8

        if (Test-IsAdmin) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $instScript -ScoopDir $scoopDir -RunAsAdmin
        } else {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $instScript -ScoopDir $scoopDir
        }
    }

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
    if ($Mirror) { & $scoopPs1 config GH_PROXY $Mirror | Out-Null }
    Add-SandboxUserPath @($scoopShims)
    return $scoopPs1
}

function Ensure-ScoopBuckets([string[]]$BucketNames = @('main', 'extras', 'versions', 'java')) {
    $scoopPs1 = Ensure-ScoopCore
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        Write-Step "前置安装 main/7zip 与 main/git"
        & $scoopPs1 install --no-update-scoop 7zip git
    }
    $existing = (& $scoopPs1 bucket list | Out-String)
    foreach ($rawName in $BucketNames) {
        # 兼容 version -> versions 别名
        $name = if ($rawName.ToLowerInvariant() -eq 'version') { 'versions' } else { $rawName.ToLowerInvariant() }
        if ($existing -notmatch ("(?m)^\s*" + [regex]::Escape($name) + "\b")) {
            $njuUrl = "https://mirror.nju.edu.cn/git/scoop-$name.git"
            Write-Host ">>> 添加软件桶 [$name] -> $njuUrl" -ForegroundColor Green
            & $scoopPs1 bucket add $name $njuUrl
        } else {
            Write-Host "[已就绪] 软件桶: $name" -ForegroundColor DarkGray
        }
    }
}

function Install-BaseFoundation {
    $scoopPs1 = Ensure-ScoopCore
    Ensure-ScoopBuckets @('main', 'extras', 'versions', 'java')
    Write-Step "安装基础核心组件 (7zip / dark / sudo / git / python)"
    & $scoopPs1 install --no-update-scoop 7zip dark sudo git python
    $uHome = Get-SandboxUserHome
    $pyCurrent = Join-Path $uHome 'scoop\apps\python\current'
    $pyExe = Join-Path $pyCurrent 'python.exe'
    if (Test-Path -LiteralPath $pyExe) {
        Add-SandboxUserPath @($pyCurrent, (Join-Path $pyCurrent 'Scripts'))
        & $pyExe -m pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple | Out-Null
        Write-Host "Python 与清华源已就绪: $(& $pyExe --version 2>&1)" -ForegroundColor Green
    }
}

function Install-ReverseSuite([string[]]$Targets = @('temurin25-jdk', 'ghidra', 'x64dbg', 'imhex')) {
    $scoopPs1 = Ensure-ScoopCore
    Ensure-ScoopBuckets @('main', 'extras', 'versions', 'java')
    & $scoopPs1 install --no-update-scoop 7zip dark
    Write-Step "安装逆向分析与开发套件: $($Targets -join ', ')"
    & $scoopPs1 install --no-update-scoop @Targets
    $uHome = Get-SandboxUserHome
    $jdkBin = Join-Path $uHome 'scoop\apps\temurin25-jdk\current\bin'
    $jdkHome = Join-Path $uHome 'scoop\apps\temurin25-jdk\current'
    if (Test-Path -LiteralPath $jdkBin) {
        Add-SandboxUserPath @($jdkBin)
        [Environment]::SetEnvironmentVariable('JAVA_HOME', $jdkHome, 'User')
        $env:JAVA_HOME = $jdkHome
    }
    Write-Host "逆向与 JDK 工具安装完成！" -ForegroundColor Green
}

function Set-SshAuthorizedKeys([string]$AuthorizedKeysText = '') {
    $lines = @($AuthorizedKeysText -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($lines.Count -eq 0) { throw "公钥内容为空，请传入 -PubKey 或 -PubKeyB64" }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $uHome = Get-SandboxUserHome
    $uDir = Join-Path $uHome '.ssh'
    if (-not (Test-Path -LiteralPath $uDir)) { New-Item -ItemType Directory -Force -Path $uDir | Out-Null }
    $uFile = Join-Path $uDir 'authorized_keys'
    [IO.File]::WriteAllLines($uFile, $lines, $utf8)
    $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    & icacls.exe $uFile /inheritance:r /grant "$($env:USERNAME):F" /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null
    $ErrorActionPreference = $prev
    Write-Output ("wrote " + $lines.Count + " key(s) -> " + $uFile)

    $tmpKeys = Join-Path $env:TEMP ("wb-keys-" + [Guid]::NewGuid().ToString('N').Substring(0, 6) + ".txt")
    [IO.File]::WriteAllLines($tmpKeys, $lines, $utf8)
    try {
        $escapedTmp = $tmpKeys.Replace("'", "''")
        $elevated = @"
`$ErrorActionPreference = 'Continue'
`$utf8 = New-Object System.Text.UTF8Encoding(`$false)
`$lines = @(Get-Content -LiteralPath '$escapedTmp' | ForEach-Object { `$_.Trim() } | Where-Object { `$_ })
`$sshDir = Join-Path `$env:ProgramData 'ssh'
if (-not (Test-Path -LiteralPath `$sshDir)) { New-Item -ItemType Directory -Force -Path `$sshDir | Out-Null }
`$cfg = Join-Path `$sshDir 'sshd_config'
if (Test-Path -LiteralPath `$cfg) {
    `$cfgText = Get-Content -LiteralPath `$cfg -Raw
    if (`$cfgText -notmatch '(?m)^\s*PubkeyAuthentication\s+yes') {
        [IO.File]::WriteAllText(`$cfg, ('PubkeyAuthentication yes' + [Environment]::NewLine + `$cfgText), `$utf8)
        Write-Output 'sshd_config: PubkeyAuthentication enabled'
    }
}
`$authFile = Join-Path `$sshDir 'administrators_authorized_keys'
[IO.File]::WriteAllLines(`$authFile, `$lines, `$utf8)
& icacls.exe `$authFile /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null
if (`$LASTEXITCODE -ne 0) { Write-Output ('WARNING: icacls exit ' + `$LASTEXITCODE) }
Write-Output ('wrote ' + `$lines.Count + ' key(s) -> ' + `$authFile)
"@
        Invoke-ElevatedBlock $elevated
    } finally {
        Remove-Item -LiteralPath $tmpKeys -Force -ErrorAction SilentlyContinue
    }
}

function Show-SshStatus {
    $h = Get-SandboxUserHome
    $env:PATH = "$(Join-Path $h 'scoop\shims');$env:SystemRoot\System32\OpenSSH;$env:PATH"
    Write-Output ("User: " + (& whoami))
    $s = Get-Service sshd -ErrorAction SilentlyContinue
    if ($s) { $s | Select-Object Name, Status, StartType | Format-Table -AutoSize | Out-String | Write-Output }
    else { Write-Output 'sshd not registered' }
    Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress, LocalPort, OwningProcess | Format-Table -AutoSize | Out-String | Write-Output
    Get-Command ssh, ssh-keygen, sshd -ErrorAction SilentlyContinue | Select-Object Name, Source | Format-Table -AutoSize | Out-String | Write-Output
}

function New-SshEd25519Key {
    $h = Get-SandboxUserHome
    $env:PATH = "$(Join-Path $h 'scoop\shims');$env:SystemRoot\System32\OpenSSH;$env:PATH"
    $d = Join-Path $h '.ssh'
    New-Item -ItemType Directory -Force -Path $d | Out-Null
    $k = Join-Path $d 'id_ed25519'
    if (-not (Test-Path -LiteralPath $k)) {
        $kg = (Get-Command ssh-keygen.exe -ErrorAction Stop).Source
        $p = Start-Process -FilePath $kg -ArgumentList "-t ed25519 -N `"`" -f `"$k`" -q" -NoNewWindow -Wait -PassThru
        if ($p.ExitCode -ne 0) { throw "ssh-keygen failed exit=$($p.ExitCode)" }
    }
    Get-Content -LiteralPath "$k.pub" -Raw | Write-Output
}

function Setup-OpenSshService([string]$AuthorizedKeysText = '') {
    # 1) 优先启用系统内置 OpenSSH.Server 能力：比 Scoop 版干净，且与
    #    ssh-setup/sshd-standalone 卡片走同一条路，两边行为一致。
    Write-Step "启用 OpenSSH Server（优先系统内置能力，不装 Scoop）"
    $ensureCode = @'
$ErrorActionPreference = 'Continue'
if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
    try { Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0' -ErrorAction Stop | Out-Null }
    catch { Write-Output ('capability failed: ' + $_.Exception.Message) }
}
if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
    & dism.exe /Online /Add-Capability /CapabilityName:OpenSSH.Server~~~~0.0.1.0 /NoRestart | Out-String | Write-Output
}
'@
    # 非管理员沙箱靠 Scoop sudo 才能静默提权；已有 Scoop 时补一个，但不为它去装 Scoop
    if (-not (Test-IsAdmin)) {
        $existingScoop = Join-Path (Get-SandboxUserHome) 'scoop\apps\scoop\current\bin\scoop.ps1'
        if (Test-Path -LiteralPath $existingScoop) {
            try { & $existingScoop install --no-update-scoop sudo } catch { Write-Host "补装 sudo 失败，将走 UAC 提权：$($_.Exception.Message)" -ForegroundColor Yellow }
        }
    }
    Invoke-ElevatedBlock $ensureCode

    # 2) 系统能力装不上才退回 Scoop 版 openssh
    if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
        Write-Host "系统内置 OpenSSH.Server 不可用，回退到 Scoop 版 openssh" -ForegroundColor Yellow
        $scoopPs1 = Ensure-ScoopCore
        $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        & $scoopPs1 install --no-update-scoop sudo openssh
        $ErrorActionPreference = $prev
        $uHome = Get-SandboxUserHome
        $installer = Join-Path $uHome 'scoop\apps\openssh\current\install-sshd.ps1'
        if (-not (Test-Path -LiteralPath $installer)) { throw "未找到 install-sshd.ps1: $installer" }
        $escapedInstaller = $installer.Replace("'", "''")
        Invoke-ElevatedBlock "if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { & '$escapedInstaller' }"
    }
    if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { throw "sshd 未能注册为系统服务" }

    # 3) 尝试修复并启动系统内置 sshd；若系统版仍无法启动，自动安装 Scoop 版现代 OpenSSH 并重新注册服务！
    Write-Step "配置并启动 OpenSSH (sshd) 系统服务"
    $startSshdBlock = @'
$ErrorActionPreference = 'Continue'
$sshData = Join-Path $env:ProgramData 'ssh'
New-Item -ItemType Directory -Force -Path $sshData | Out-Null
$defCfg = Join-Path $env:SystemRoot 'System32\OpenSSH\sshd_config_default'
$cfgFile = Join-Path $sshData 'sshd_config'
if ((-not (Test-Path -LiteralPath $cfgFile)) -and (Test-Path -LiteralPath $defCfg)) {
    Copy-Item -LiteralPath $defCfg -Destination $cfgFile -Force -ErrorAction SilentlyContinue
}
$kg = @(
    (Join-Path (if (Test-Path 'C:\Users\cloudgame0') { 'C:\Users\cloudgame0' } else { $HOME }) 'scoop\apps\openssh\current\ssh-keygen.exe'),
    (Join-Path $env:SystemRoot 'System32\OpenSSH\ssh-keygen.exe')
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ($kg) {
    foreach ($kt in @('ed25519', 'rsa')) {
        $kf = Join-Path $sshData ("ssh_host_${kt}_key")
        if (-not (Test-Path -LiteralPath $kf)) {
            Start-Process -FilePath $kg -ArgumentList "-t $kt -N `"`" -f `"$kf`" -q" -NoNewWindow -Wait | Out-Null
        }
    }
    Get-ChildItem -LiteralPath $sshData -Filter 'ssh_host_*_key' -ErrorAction SilentlyContinue | ForEach-Object {
        & icacls.exe $_.FullName /inheritance:r /grant 'SYSTEM:F' /grant 'Administrators:F' 2>$null | Out-Null
    }
}
try { Set-Service -Name sshd -StartupType Automatic -ErrorAction Stop } catch { Write-Output ('startup type failed: ' + $_.Exception.Message) }
try { Start-Service sshd -ErrorAction Stop } catch {
    Write-Output ('start failed: ' + $_.Exception.Message)
}
try {
    if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
        Write-Output 'firewall rule added'
    }
} catch { Write-Output ('firewall step skipped: ' + $_.Exception.Message) }
try {
    New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' -Force | Out-Null
    Set-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe')
    Write-Output 'DefaultShell -> powershell'
} catch { Write-Output ('default shell step skipped: ' + $_.Exception.Message) }
'@
    Invoke-ElevatedBlock $startSshdBlock

    # 3.5) 关键兜底：若系统自带 sshd 启动失败（云沙箱常见旧版内置残缺），自动改用 Scoop 版 OpenSSH 接管 sshd 服务！
    $svcNow = Get-Service sshd -ErrorAction SilentlyContinue
    $port22Now = Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction SilentlyContinue
    if ((-not $svcNow) -or ($svcNow.Status -ne 'Running') -or (-not $port22Now)) {
        Write-Step "系统内置 sshd 无法启动，自动通过 Scoop 安装现代版 OpenSSH 并接管服务"
        $scoopPs1 = Ensure-ScoopCore
        $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        & $scoopPs1 install --no-update-scoop sudo openssh 2>&1 | Out-String | Write-Output
        $ErrorActionPreference = $prev
        $uHome = Get-SandboxUserHome
        $scoopOpenSshDir = Join-Path $uHome 'scoop\apps\openssh\current'
        $installer = Join-Path $scoopOpenSshDir 'install-sshd.ps1'
        $uninstaller = Join-Path $scoopOpenSshDir 'uninstall-sshd.ps1'
        if (Test-Path -LiteralPath $installer) {
            $escInst = $installer.Replace("'", "''")
            $escUninst = $uninstaller.Replace("'", "''")
            $escDefCfg = (Join-Path $scoopOpenSshDir 'sshd_config_default').Replace("'", "''")
            $reRegCode = @"
`$ErrorActionPreference = 'Continue'
try { Stop-Service sshd -Force -ErrorAction SilentlyContinue } catch {}
try { Stop-Service ssh-agent -Force -ErrorAction SilentlyContinue } catch {}
if (Test-Path -LiteralPath '$escUninst') { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File '$escUninst' 2>&1 | Out-String | Write-Output }
& sc.exe delete sshd 2>`$null | Out-Null
Start-Sleep -Milliseconds 400
`$sshData = Join-Path `$env:ProgramData 'ssh'
New-Item -ItemType Directory -Force -Path `$sshData | Out-Null
if (Test-Path -LiteralPath '$escDefCfg') {
    Copy-Item -LiteralPath '$escDefCfg' -Destination (Join-Path `$sshData 'sshd_config') -Force -ErrorAction SilentlyContinue
}
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File '$escInst' 2>&1 | Out-String | Write-Output
try { Set-Service -Name sshd -StartupType Automatic -ErrorAction SilentlyContinue } catch {}
try { Start-Service sshd -ErrorAction Stop; Write-Output '[ok] Scoop sshd started!' } catch { Write-Output ('Scoop sshd start failed: ' + `$_.Exception.Message) }
"@
            Invoke-ElevatedBlock $reRegCode
        }
    }

    # 4) 如传入公钥则同时写入 administrators_authorized_keys 与 ~/.ssh/authorized_keys 并重启 sshd
    if ($AuthorizedKeysText -and $AuthorizedKeysText.Trim()) {
        Set-SshAuthorizedKeys -AuthorizedKeysText $AuthorizedKeysText
        Invoke-ElevatedBlock "try { Restart-Service sshd -ErrorAction Stop } catch { Write-Output ('restart failed: ' + `$_.Exception.Message) }"
    }

    Show-SshStatus
}

function Get-TailscaleExe {
    $uHome = Get-SandboxUserHome
    foreach ($p in @(
        (Join-Path $uHome 'Tools\tailscale\tailscale.exe'),
        (Join-Path $uHome 'scoop\apps\tailscale\current\tailscale.exe'),
        (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'),
        (Join-Path $uHome 'scoop\shims\tailscale.exe')
    )) {
        if (Test-Path -LiteralPath $p) { return $p }
    }
    $cmd = Get-Command tailscale.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw "未找到 tailscale.exe，请先执行: wb tailscale"
}

function Get-TailscaledExe {
    $uHome = Get-SandboxUserHome
    foreach ($p in @(
        (Join-Path $uHome 'Tools\tailscale\tailscaled.exe'),
        (Join-Path $uHome 'scoop\apps\tailscale\current\tailscaled.exe'),
        (Join-Path $env:ProgramFiles 'Tailscale\tailscaled.exe')
    )) {
        if (Test-Path -LiteralPath $p) { return $p }
    }
    throw "未找到 tailscaled.exe，请先执行: wb tailscale"
}

# Ignition userspace daemon (authoritative): same named pipe / state dir as server/ignition_engine.py
function Test-WbUserspaceTsPipe {
    try {
        foreach ($n in [System.IO.Directory]::GetFiles('\\.\pipe\')) {
            if ($n -like '*wb-tailscale-userspace') { return $true }
        }
    } catch {}
    return $false
}

# Every CLI call must target the userspace pipe while it is alive; otherwise tailscale.exe
# would talk to the Windows service socket (absent, or a conflicting second daemon).
function Get-TailscaleCliPrefix {
    if (Test-WbUserspaceTsPipe) { return @('--socket=\\.\pipe\wb-tailscale-userspace') }
    return @()
}

function Get-TailscaledCandidates {
    $uHome = Get-SandboxUserHome
    $out = @()
    foreach ($p in @(
        (Join-Path $uHome 'Tools\tailscale\tailscaled.exe'),
        (Join-Path $uHome 'scoop\apps\tailscale\current\tailscaled.exe'),
        (Join-Path $env:ProgramFiles 'Tailscale\tailscaled.exe')
    )) {
        if ($p -and (Test-Path -LiteralPath $p)) { $out += $p }
    }
    if ($out.Count -eq 0) {
        $cmd = Get-Command tailscaled.exe -ErrorAction SilentlyContinue
        if ($cmd) { $out += $cmd.Source }
    }
    return $out
}

# Service mode (Scoop/MSI install) keeps its login state in ProgramData; userspace uses
# ~/.web-bridge/tailscale. Copy the state over when switching so the node stays logged in
# instead of coming up "Logged out" and looking like Tailscale is off.
function Sync-TailscaleServiceStateToUserspace {
    $uHome = Get-SandboxUserHome
    $stateDir = Join-Path $uHome '.web-bridge\tailscale'
    New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
    $svcState = Join-Path $env:ProgramData 'Tailscale\tailscaled.state'
    $usState = Join-Path $stateDir 'tailscaled.state'
    try {
        if (-not (Test-Path -LiteralPath $svcState)) { return }
        $svcLen = (Get-Item -LiteralPath $svcState).Length
        $usLen = 0
        if (Test-Path -LiteralPath $usState) { $usLen = (Get-Item -LiteralPath $usState).Length }
        # A logged-out state file is tiny (<1 KB); a logged-in one carries keys/prefs (several KB).
        if ($svcLen -ge 1024 -and $usLen -lt 1024) {
            if ($usLen -gt 0) { Copy-Item -LiteralPath $usState -Destination ($usState + '.bak') -Force -ErrorAction SilentlyContinue }
            Copy-Item -LiteralPath $svcState -Destination $usState -Force -ErrorAction Stop
            Write-Host "已把系统服务 Tailscale 的登录态迁移到用户态（保留原节点身份，无需重新登录）" -ForegroundColor Green
        }
    } catch {
        Write-Host ("迁移系统服务登录态失败（可忽略）: " + $_.Exception.Message) -ForegroundColor Yellow
    }
}

function Start-WbUserspaceTailscaled {
    $uHome = Get-SandboxUserHome
    if (Test-WbUserspaceTsPipe) { return $true }
    $candidates = @(Get-TailscaledCandidates)
    if ($candidates.Count -eq 0) { return $false }

    $svc = Get-Service -Name 'Tailscale' -ErrorAction SilentlyContinue
    if ($svc) {
        if ($svc.Status -eq 'Running') {
            try {
                Stop-Service -Name 'Tailscale' -Force -ErrorAction Stop
                Write-Host "已停止 Windows 系统服务 Tailscale，避免与用户态 daemon 冲突" -ForegroundColor Yellow
            } catch {
                Write-Host ("停止系统服务 Tailscale 失败: " + $_.Exception.Message) -ForegroundColor Yellow
            }
        }
        # Userspace is authoritative: never let the old service auto-start at boot and grab the node key again.
        try { Set-Service -Name 'Tailscale' -StartupType Manual -ErrorAction SilentlyContinue } catch {}
        $svcNow = Get-Service -Name 'Tailscale' -ErrorAction SilentlyContinue
        if ($svcNow -and $svcNow.Status -eq 'Running') {
            Write-Host "系统服务 Tailscale 仍在运行，无法切换用户态（可能权限不足）" -ForegroundColor Red
            return $false
        }
    }

    $stateDir = Join-Path $uHome '.web-bridge\tailscale'
    New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
    Sync-TailscaleServiceStateToUserspace

    $binDir = Join-Path $uHome 'Tools\bin'
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $socketArg = '--socket=\\.\pipe\wb-tailscale-userspace'
    $argLine = "--windows-mode=dev --tun=userspace-networking --statedir=`"$stateDir`" $socketArg --socks5-server=127.0.0.1:1055 --outbound-http-proxy-listen=127.0.0.1:1056 --port=0"
    foreach ($tsd in $candidates) {
        $proc = $null
        try {
            $proc = Start-Process -FilePath $tsd -ArgumentList $argLine -WindowStyle Hidden -PassThru -ErrorAction Stop
        } catch {
            Write-Host ("启动失败 " + $tsd + ": " + $_.Exception.Message) -ForegroundColor Yellow
            continue
        }
        $started = $false
        for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Milliseconds 250
            if (Test-WbUserspaceTsPipe) { $started = $true; break }
            if ($proc -and $proc.HasExited) { break }
        }
        if ($started) {
            # Prefer the CLI that sits next to the daemon binary that actually started.
            $okTs = Join-Path (Split-Path -Parent $tsd) 'tailscale.exe'
            if (-not (Test-Path -LiteralPath $okTs)) { try { $okTs = Get-TailscaleExe } catch { $okTs = $tsd } }
            $wrapper = "@echo off`r`n`"$okTs`" $socketArg %*`r`n"
            try {
                [IO.File]::WriteAllText((Join-Path $binDir 'ts.cmd'), $wrapper, (New-Object System.Text.UTF8Encoding($false)))
                # Shadow the scoop shim so a plain `tailscale` in a workbench terminal also targets the userspace pipe.
                [IO.File]::WriteAllText((Join-Path $binDir 'tailscale.cmd'), $wrapper, (New-Object System.Text.UTF8Encoding($false)))
            } catch {}
            return $true
        }
        Write-Host ("该二进制未能拉起用户态 tailscaled，尝试下一个候选: " + $tsd) -ForegroundColor Yellow
        if ($proc -and -not $proc.HasExited) { try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {} }
    }
    return $false
}

# 统一出口：所有 tailscale 子命令都走这里，保证「无输出」被翻译成人话，
# 而不是甩一个看不懂的 JSON 解析异常。$AsJson 时不追加退出码尾巴，否则
# ConvertFrom-Json 会被污染。
function Invoke-TailscaleCli {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [switch]$AsJson,
        [switch]$AllowEmpty
    )
    $ts = Get-TailscaleExe
    $cliArgs = @(Get-TailscaleCliPrefix) + @($Arguments)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = (& $ts @cliArgs 2>&1)
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    $text = (($out | Out-String).TrimEnd())

    if (-not $text) {
        if ($AllowEmpty) { return '' }
        throw ("tailscale " + ($Arguments -join ' ') + " 无输出（退出码 $code），tailscaled 可能没在运行；先跑 wb tailscale")
    }
    if ($AsJson) { return $text }
    if ($code -ne 0) { return ($text + "`n[exit=$code]") }
    return $text
}

function Install-TailscaleDaemon {
    # Install method (Scoop or direct download) only OBTAINS the binaries.
    # The daemon is ALWAYS started in userspace-networking mode (no Wintun driver, no Windows service):
    # registering the system service (install-system-daemon / Start-Service Tailscale) requires a kernel
    # driver and drops the cloud sandbox network, so it must never run here.
    if (Test-WbUserspaceTsPipe) {
        Write-Host "检测到用户态 Tailscale（免驱动）正在运行，直接复用，跳过重复安装" -ForegroundColor Green
        return
    }
    $uHome = Get-SandboxUserHome
    $portableTsd = Join-Path $uHome 'Tools\tailscale\tailscaled.exe'
    if (-not (Test-Path -LiteralPath $portableTsd)) {
        # 已经装过就别再走一遍 Scoop 引导：这张卡会被反复点，重复装一次要几分钟
        $tsdExe = $null
        try { $tsdExe = Get-TailscaledExe } catch {}

        if (-not $tsdExe) {
            $scoopPs1 = Ensure-ScoopCore
            Ensure-ScoopBuckets @('main', 'extras')
            & $scoopPs1 install --no-update-scoop 7zip dark sudo

            Write-Step "安装 Tailscale"
            $scoopTsd = Join-Path $uHome 'scoop\apps\tailscale\current\tailscaled.exe'
            if (-not (Test-Path -LiteralPath $scoopTsd)) {
                $escapedScoop = $scoopPs1.Replace("'", "''")
                Invoke-ElevatedBlock "& '$escapedScoop' install --no-update-scoop extras/tailscale"
            }

            if (-not (Test-Path -LiteralPath $scoopTsd)) {
                # Scoop 版不可用：直连官方 MSI 仅做管理解包 (msiexec /a) 到便携目录，不执行 /i 安装，
                # 这样不会注册 Tailscale 系统服务 / Wintun 驱动（避免沙箱掉线）。
                Write-Host "Scoop 版不可用，回退官方 MSI 便携解包..." -ForegroundColor Yellow
                $msi = Join-Path (Get-SandboxDownloadsDir) 'tailscale-setup-latest-amd64.msi'
                Invoke-RobustDownload -Urls @('https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi') -DestPath $msi -ExpectedType 'MSI' -MinBytes 20000000 | Out-Null
                $escExtract = Join-Path $uHome 'Tools\tailscale-extract'
                $escTools = Join-Path $uHome 'Tools\tailscale'
                $escapedMsi = $msi.Replace("'", "''")
                $qExtract = $escExtract.Replace("'", "''")
                $qTools = $escTools.Replace("'", "''")
                $msiCmd = "Remove-Item -LiteralPath '$qExtract' -Recurse -Force -EA SilentlyContinue; New-Item -ItemType Directory -Force -Path '$qExtract','$qTools' | Out-Null; Start-Process 'msiexec.exe' -ArgumentList '/a','$escapedMsi','/qn','TARGETDIR=$qExtract' -Wait"
                Invoke-ElevatedBlock $msiCmd
                foreach ($bn in @('tailscale.exe', 'tailscaled.exe')) {
                    $found = Get-ChildItem -LiteralPath $escExtract -Recurse -Filter $bn -ErrorAction SilentlyContinue | Select-Object -First 1
                    if ($found) { Copy-Item -LiteralPath $found.FullName -Destination (Join-Path $escTools $bn) -Force }
                }
                Remove-Item -LiteralPath $escExtract -Recurse -Force -ErrorAction SilentlyContinue
            }
        } else {
            Write-Host "已检测到 tailscaled：$tsdExe，跳过安装" -ForegroundColor Green
        }
    }

    Write-Step "启动用户态 tailscaled（免驱动 · 不注册 Windows 系统服务）"
    if (-not (Start-WbUserspaceTailscaled)) {
        # Existing binaries (e.g. an incomplete portable extract) failed to start: fetch the
        # official binaries through Scoop as a fallback source, still running them in userspace.
        $uHome = Get-SandboxUserHome
        $scoopTsd = Join-Path $uHome 'scoop\apps\tailscale\current\tailscaled.exe'
        if (-not (Test-Path -LiteralPath $scoopTsd)) {
            Write-Host "现有二进制无法拉起用户态 daemon，尝试用 Scoop 补齐二进制（仍为免驱动用户态）..." -ForegroundColor Yellow
            try {
                $scoopPs1 = Ensure-ScoopCore
                Ensure-ScoopBuckets @('main', 'extras')
                $escapedScoop = $scoopPs1.Replace("'", "''")
                Invoke-ElevatedBlock "& '$escapedScoop' install --no-update-scoop extras/tailscale"
            } catch {
                Write-Host ("Scoop 兜底安装失败: " + $_.Exception.Message) -ForegroundColor Yellow
            }
        }
        if (-not (Start-WbUserspaceTailscaled)) {
            throw "用户态 tailscaled 启动失败（未安装任何驱动 / 系统服务）。可运行 wb ts-status 或查看 $uHome\.web-bridge\services\tailscale-userspace.log"
        }
    }
    Write-Host "用户态 tailscaled 已就绪（\\.\pipe\wb-tailscale-userspace · SOCKS5 127.0.0.1:1055 · HTTP 127.0.0.1:1056）" -ForegroundColor Green
}

function Connect-Tailscale([string]$Key = '', [string]$HostName = '', [switch]$AcceptRoutes, [switch]$EnableSsh) {
    $ts = Get-TailscaleExe
    $cliArgs = @(Get-TailscaleCliPrefix) + @('up', '--accept-dns=false')
    if ($Key.Trim()) { $cliArgs += @('--auth-key', $Key.Trim(), '--unattended') }
    if ($HostName.Trim()) { $cliArgs += @('--hostname', $HostName.Trim()) }
    if ($AcceptRoutes) { $cliArgs += '--accept-routes' }
    if ($EnableSsh) { $cliArgs += '--ssh' }

    if ($Key.Trim()) {
        Write-Host "正在使用 AuthKey 自动登录接入组网..." -ForegroundColor Cyan
        $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        try {
            & $ts @cliArgs 2>&1 | Out-String | Write-Output
        } finally {
            $ErrorActionPreference = $prev
        }
        Show-TailscaleStatus
        return
    }

    Write-Host "正在拉起 Tailscale 登录授权（非阻塞获取登录链接）..." -ForegroundColor Yellow
    $outLog = Join-Path $env:TEMP 'ts-up.out.txt'
    $errLog = Join-Path $env:TEMP 'ts-up.err.txt'
    Remove-Item $outLog, $errLog -Force -ErrorAction SilentlyContinue
    # --timeout=12s 保证 tailscale up 打印完登录链接后自动退出，绝不卡死 59997 或流式终端
    $proc = Start-Process -FilePath $ts -ArgumentList ($cliArgs + @('--qr=false', '--timeout=12s')) -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
    $loginUrl = $null
    for ($i = 0; $i -lt 24; $i++) {
        Start-Sleep -Milliseconds 500
        $combined = (@(Get-Content $outLog -ErrorAction SilentlyContinue) + @(Get-Content $errLog -ErrorAction SilentlyContinue)) -join "`n"
        if ($combined -match '(https://login\.tailscale\.com/\S+)') {
            $loginUrl = $Matches[1]
            break
        }
        if ($proc.HasExited) { break }
    }
    if (-not $proc.HasExited) {
        try { $proc.WaitForExit(4000) | Out-Null } catch {}
    }
    if ($loginUrl) {
        Write-Output "`n>>> Tailscale 授权链接: $loginUrl"
        try { Start-Process $loginUrl | Out-Null } catch {}
    } else {
        $combined = (@(Get-Content $outLog -ErrorAction SilentlyContinue) + @(Get-Content $errLog -ErrorAction SilentlyContinue)) -join "`n"
        if ($combined.Trim()) { Write-Output $combined.Trim() }
        Show-TailscaleStatus
    }
}

# 一键：装 + 起服务 + 入网
function Setup-TailscaleDaemon([string]$Key = '', [string]$HostName = '', [switch]$AcceptRoutes, [switch]$EnableSsh) {
    Install-TailscaleDaemon
    Connect-Tailscale -Key $Key -HostName $HostName -AcceptRoutes:$AcceptRoutes -EnableSsh:$EnableSsh
}

function Show-TailscaleStatus {
    $raw = Invoke-TailscaleCli -Arguments @('status', '--json') -AsJson
    $j = $raw | ConvertFrom-Json
    $peers = @($j.Peer.PSObject.Properties.Value)
    [pscustomobject]@{
        Backend = $j.BackendState
        Self    = $j.Self.HostName
        IPs     = ($j.Self.TailscaleIPs -join ', ')
        Peers   = $peers.Count
        Online  = @($peers | Where-Object { $_.Online }).Count
        AuthURL = $j.AuthURL
        Version = $j.Version
    } | Format-List | Out-String -Width 200 | Write-Output
}

function Show-TailscaleIp {
    Invoke-TailscaleCli -Arguments @('ip', '-4') | Write-Output
}

function Show-TailscalePeers {
    $raw = Invoke-TailscaleCli -Arguments @('status', '--json') -AsJson
    $j = $raw | ConvertFrom-Json
    $peers = @($j.Peer.PSObject.Properties.Value)
    if ($peers.Count -eq 0) { Write-Output '当前 tailnet 没有其他节点'; return }
    $peers |
        Select-Object HostName, @{N = 'IP'; E = { $_.TailscaleIPs[0] } }, OS, Online, LastSeen |
        Sort-Object Online -Descending |
        Format-Table -AutoSize | Out-String -Width 200 | Write-Output
}

function Test-TailscalePeer([string]$Target = '') {
    if (-not $Target.Trim()) { throw "缺少目标：wb ts-ping -Target <主机名或 100.x>" }
    Invoke-TailscaleCli -Arguments @('ping', '-c', '4', $Target.Trim()) | Write-Output
}

function Set-TailscaleServe([int]$Port = 18999, [int]$Http = 0) {
    if ($Http -gt 0) {
        Invoke-TailscaleCli -Arguments @('serve', "--http=$Http", '--bg', ("http://127.0.0.1:$Port")) -AllowEmpty | Write-Output
    } else {
        # tailnet 没开 HTTPS 时 serve --bg 会一直阻塞（不是报错），所以先探 CertDomains
        # 再决定要不要发这条命令，否则整次调用会挂到超时。
        # 注意 @($null).Count 是 1，必须先过滤掉空值再计数，否则这个守卫形同虚设。
        $j = Invoke-TailscaleCli -Arguments @('status', '--json') -AsJson | ConvertFrom-Json
        if (@($j.CertDomains | Where-Object { $_ }).Count -eq 0) {
            throw "tailnet 未开启 HTTPS（CertDomains 为空），serve --bg 会一直卡住不返回。请到 admin 控制台开启 HTTPS Certificates，或改用明文：wb ts-serve -Port $Port -Http 80"
        }
        Invoke-TailscaleCli -Arguments @('serve', '--bg', ("http://127.0.0.1:$Port")) -AllowEmpty | Write-Output
    }
    Write-Output '--- 当前 serve 配置 ---'
    Invoke-TailscaleCli -Arguments @('serve', 'status') -AllowEmpty | Write-Output
}

function Clear-TailscaleServe {
    Invoke-TailscaleCli -Arguments @('serve', 'reset') -AllowEmpty | Write-Output
    Write-Output '--- 当前 serve 配置 ---'
    Invoke-TailscaleCli -Arguments @('serve', 'status') -AllowEmpty | Write-Output
}

function Set-TailscaleExitNode([string]$Mode = 'advertise', [string]$Node = '') {
    switch ($Mode.Trim().ToLowerInvariant()) {
        'advertise' { Invoke-TailscaleCli -Arguments @('set', '--advertise-exit-node') -AllowEmpty | Write-Output }
        'use' {
            if (-not $Node.Trim()) { throw "use 模式需要出口节点：wb ts-exit-node -Mode use -Target <主机名或 100.x>" }
            Invoke-TailscaleCli -Arguments @('set', ('--exit-node=' + $Node.Trim())) -AllowEmpty | Write-Output
        }
        'off' { Invoke-TailscaleCli -Arguments @('set', '--exit-node=') -AllowEmpty | Write-Output }
        default { throw "未知模式: $Mode（可选 advertise / use / off）" }
    }
    Write-Output '--- 当前状态 ---'
    Invoke-TailscaleCli -Arguments @('status') -AllowEmpty | Write-Output
}

function Stop-TailscaleConnection {
    Invoke-TailscaleCli -Arguments @('down') -AllowEmpty | Write-Output
}

function Invoke-TailscaleLogout {
    Invoke-TailscaleCli -Arguments @('logout') -AllowEmpty | Write-Output
    Write-Host "已注销当前 Tailscale 节点并释放节点名。" -ForegroundColor Green
}

function Select-OnlineTailscalePeer([string]$Filter = '') {
    $raw = (Invoke-TailscaleCli -Arguments @('status', '--json') -AllowEmpty) -join "`n"
    if (-not $raw -or -not $raw.Trim()) { throw "无法读取 tailscale status --json（请确认 Tailscale 已运行）" }
    $data = $raw.TrimStart([char]0xFEFF) | ConvertFrom-Json
    $hasMagic = [bool]$data.MagicDNSSuffix
    $online = @()
    $offline = @()
    if ($data.Peer) {
        foreach ($prop in $data.Peer.PSObject.Properties) {
            $p = $prop.Value
            $ips = @($p.TailscaleIPs)
            $ipv4 = ($ips | Where-Object { $_ -like '*.*' } | Select-Object -First 1)
            if (-not $ipv4 -and $ips.Count -gt 0) { $ipv4 = [string]$ips[0] }
            $dns = ([string]$p.DNSName).TrimEnd('.')
            $short = if ($dns) { ($dns -split '\.')[0] } else { [string]$p.HostName }
            $item = [pscustomobject]@{
                ShortName = $short
                HostName  = [string]$p.HostName
                DnsName   = $dns
                Ip        = [string]$ipv4
                OS        = [string]$p.OS
                Online    = [bool]$p.Online
                SshHost   = if ($hasMagic -and $short) { $short } else { [string]$ipv4 }
            }
            if ($item.Online -and $item.Ip) { $online += $item } else { $offline += $item }
        }
    }
    $online = @($online | Sort-Object ShortName)
    if ($online.Count -eq 0) {
        Write-Host "当前 Tailnet 没有在线的对端节点。" -ForegroundColor Yellow
        if ($offline.Count -gt 0) {
            Write-Host "离线节点:" -ForegroundColor DarkGray
            $offline | Select-Object ShortName, Ip, OS | Format-Table -AutoSize | Out-String | Write-Host
        }
        return $null
    }
    if ($Filter -and $Filter.Trim()) {
        $f = $Filter.Trim()
        $idxNum = 0
        if ([int]::TryParse($f, [ref]$idxNum) -and $idxNum -ge 1 -and $idxNum -le $online.Count) {
            return $online[$idxNum - 1]
        }
        $matched = @($online | Where-Object {
            $_.ShortName -like "*$f*" -or $_.HostName -like "*$f*" -or $_.Ip -like "*$f*"
        })
        if ($matched.Count -eq 1) { return $matched[0] }
        if ($matched.Count -gt 1) { $online = $matched }
    }
    if ($online.Count -eq 1) {
        return $online[0]
    }
    Write-Host "`n发现 $($online.Count) 台在线 Tailscale 节点：" -ForegroundColor Cyan
    for ($i = 0; $i -lt $online.Count; $i++) {
        $o = $online[$i]
        Write-Host ("  [{0}] {1,-18} {2,-16} ({3})" -f ($i + 1), $o.ShortName, $o.Ip, $o.OS)
    }
    $pick = Read-Host "请输入编号并回车 (默认 1)"
    $n = 1
    if ($pick -and $pick.Trim()) { [void][int]::TryParse($pick.Trim(), [ref]$n) }
    if ($n -lt 1 -or $n -gt $online.Count) { $n = 1 }
    return $online[$n - 1]
}

function Connect-TailscalePeerSsh([string]$Filter = '', [string]$SshUser = 'cloudgame0') {
    $peer = Select-OnlineTailscalePeer -Filter $Filter
    if (-not $peer) { return }
    $u = if ($SshUser -and $SshUser.Trim()) { $SshUser.Trim() } else { 'cloudgame0' }
    Write-Host ">>> SSH 直连: ssh $u@$($peer.SshHost)  (IP: $($peer.Ip))" -ForegroundColor Green
    & ssh "$u@$($peer.SshHost)"
}

function Open-TailscalePeerWeb([string]$Filter = '', [int]$WebPort = 18999) {
    $peer = Select-OnlineTailscalePeer -Filter $Filter
    if (-not $peer) { return }
    $url = "http://$($peer.Ip):$WebPort/"
    Write-Host ">>> 打开 WebOS: $url  (节点: $($peer.ShortName))" -ForegroundColor Green
    Start-Process $url
}

function Uninstall-Tailscale {
    Write-Step "卸载 Tailscale"
    $uHome = Get-SandboxUserHome
    $scoopApp = (Join-Path $uHome 'scoop\apps\tailscale').Replace("'", "''")
    $elevated = @"
`$ErrorActionPreference = 'Continue'
if (Get-Service Tailscale -ErrorAction SilentlyContinue) {
    try { Stop-Service Tailscale -Force -ErrorAction Stop } catch { Write-Output ('stop failed: ' + `$_.Exception.Message) }
}
`$u = Join-Path `$env:ProgramFiles 'Tailscale\uninstall.exe'
if (Test-Path -LiteralPath `$u) {
    Start-Process -FilePath `$u -ArgumentList '/S' -Wait
} elseif (Test-Path -LiteralPath '$scoopApp') {
    Remove-Item -LiteralPath '$scoopApp' -Recurse -Force -ErrorAction SilentlyContinue
} else {
    Write-Output '未发现 Tailscale 安装痕迹'
}
Get-Service Tailscale -ErrorAction SilentlyContinue | Select-Object Name, Status | Format-Table -AutoSize
"@
    Invoke-ElevatedBlock $elevated
}

function Install-Qutebrowser([string]$InstallMode = 'silent', [bool]$Launch = $true) {
    Write-Step "直装 qutebrowser v3.7.0 (模式: $InstallMode)"
    $d = Get-SandboxDownloadsDir
    $h = Get-SandboxUserHome
    $findExe = {
        foreach ($p in @(
            (Join-Path $env:ProgramFiles 'qutebrowser\qutebrowser.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs\qutebrowser\qutebrowser.exe'),
            (Join-Path $h 'Tools\qutebrowser\qutebrowser.exe'),
            (Join-Path $h 'scoop\apps\qutebrowser\current\qutebrowser.exe'),
            (Join-Path $h 'scoop\shims\qutebrowser.exe')
        )) {
            if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { return $p }
        }
        $g = Get-ChildItem -Path (Join-Path $h 'Tools\qutebrowser\*\qutebrowser.exe') -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($g) { return $g.FullName }
        return $null
    }
    $exe = & $findExe
    if (-not $exe) {
        if ($InstallMode.ToLowerInvariant() -eq 'portable') {
            $zip = Join-Path $d 'qutebrowser-3.7.0-standalone.zip'
            $dst = Join-Path $h 'Tools\qutebrowser'
            Invoke-RobustDownload -Urls (Expand-GitHubMirrorUrls 'https://github.com/qutebrowser/qutebrowser/releases/download/v3.7.0/qutebrowser-3.7.0-windows-standalone.zip' $Mirror) -DestPath $zip -ExpectedType 'ZIP' -MinBytes 50000000 | Out-Null
            Expand-Archive -LiteralPath $zip -DestinationPath $dst -Force
        } else {
            $setup = Join-Path $d 'qutebrowser-3.7.0-amd64.exe'
            Invoke-RobustDownload -Urls (Expand-GitHubMirrorUrls 'https://github.com/qutebrowser/qutebrowser/releases/download/v3.7.0/qutebrowser-3.7.0-amd64.exe' $Mirror) -DestPath $setup -ExpectedType 'EXE' -MinBytes 50000000 | Out-Null
            Start-Process -FilePath $setup -ArgumentList '/S' -Wait
        }
        $exe = & $findExe
    }
    if (-not $exe) { throw 'qutebrowser 安装后未在常规路径找到 qutebrowser.exe' }
    Add-SandboxUserPath @((Split-Path -Parent $exe))
    Write-Output ("qutebrowser ready: " + $exe)
    if ($Launch) {
        try { Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) | Out-Null } catch {}
    }
}

function Start-WebBridgeServer([int]$ListenPort = 18999, [string]$AuthToken = '') {
    Write-Step "同步并启动 Web Bridge v3 自有服务端 (:$ListenPort)"
    $starter = Join-Path $env:TEMP 'wb-start-server.ps1'
    Remove-Item -LiteralPath $starter -Force -ErrorAction SilentlyContinue
    $urls = @(
        'https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1',
        'https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1',
        'https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1'
    ) + (Expand-GitHubMirrorUrls 'https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1' $Mirror)
    Invoke-RobustDownload -Urls $urls -DestPath $starter -ExpectedType 'TEXT' -MinBytes 500 | Out-Null
    $pArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $starter, '-Port', [string]$ListenPort)
    if ($AuthToken) { $pArgs += @('-Token', $AuthToken) }
    & powershell.exe @pArgs
}

function Show-EnvironmentStatus {
    Write-Step "当前沙箱环境与服务就绪盘点"
    $uHome = Get-SandboxUserHome
    $scoopDir = Join-Path $uHome 'scoop'
    $scoopPs1 = Join-Path $scoopDir 'apps\scoop\current\bin\scoop.ps1'
    $env:PATH = "$(Join-Path $scoopDir 'shims');$env:PATH"

    Write-Host "[Web Bridge 自有服务端 (:18999)]" -ForegroundColor Green
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
        if ($h.ok) {
            Write-Host ("  Running      : v{0} (PID={1}, Python={2}) -> http://127.0.0.1:{3}/ | MuMu: http://10.0.2.2:{3}/" -f $h.version, $h.pid, $h.pythonVersion, $Port) -ForegroundColor Cyan
        }
    } catch {
        Write-Host "  Stopped      : 未运行（可执行 wb server 一键启动）" -ForegroundColor DarkGray
    }

    if (Test-Path -LiteralPath $scoopPs1) {
        Write-Host "`n[Scoop 已装软件桶]" -ForegroundColor Green
        & $scoopPs1 bucket list
        Write-Host "`n[Scoop 已装应用]" -ForegroundColor Green
        & $scoopPs1 list
    } else {
        Write-Host "`nScoop: 尚未安装" -ForegroundColor Yellow
    }

    Write-Host "`n[关键后台服务状态]" -ForegroundColor Green
    foreach ($svcName in @('sshd', 'Tailscale')) {
        $s = Get-Service -Name $svcName -ErrorAction SilentlyContinue
        if ($s) {
            Write-Host ("  {0,-12} : {1} ({2})" -f $s.Name, $s.Status, $s.StartType)
        } else {
            Write-Host ("  {0,-12} : 未注册" -f $svcName) -ForegroundColor DarkGray
        }
    }
}

function Export-EnvSnapshot {
    $uHome = Get-SandboxUserHome
    $scoopPs1 = Join-Path $uHome 'scoop\apps\scoop\current\bin\scoop.ps1'
    if (-not (Test-Path -LiteralPath $scoopPs1)) { throw "尚未安装 Scoop" }
    $data = (& $scoopPs1 export | Out-String) | ConvertFrom-Json
    $njuNames = @('main','extras','versions','java','nonportable')
    $cleanBuckets = @($data.buckets | ForEach-Object {
        $n = [string]$_.Name
        $src = if ($njuNames -contains $n.ToLower()) { "https://mirror.nju.edu.cn/git/scoop-$($n.ToLower()).git" } else { [string]$_.Source }
        [ordered]@{ Name = $n; Source = $src }
    })
    $cleanApps = @($data.apps | ForEach-Object { [ordered]@{ Name = [string]$_.Name; Source = [string]$_.Source } })
    $pipList = @()
    $pyExe = Join-Path $uHome 'scoop\apps\python\current\python.exe'
    if (Test-Path -LiteralPath $pyExe) {
        try {
            $pkgs = (& $pyExe -m pip list --not-required --format=json 2>$null | ConvertFrom-Json)
            $pipList = @($pkgs | Where-Object { @('pip','setuptools','wheel') -notcontains $_.name.ToLower() } | ForEach-Object { [string]$_.name })
        } catch {}
    }
    $out = ([ordered]@{ buckets = $cleanBuckets; apps = $cleanApps; pipPackages = $pipList }) | ConvertTo-Json -Depth 5
    $saveFile = Join-Path (Get-SandboxDownloadsDir) 'scoopfile-export.json'
    # 无 BOM：这份 JSON 常被直接当 config/scoopfile.json 提交，而 JSON.parse 遇 BOM 会直接报错
    [IO.File]::WriteAllText($saveFile, $out, (New-Object System.Text.UTF8Encoding($false)))
    try { Set-Clipboard -Value $out } catch {}
    Write-Host "已导出至 $saveFile 并复制到剪贴板！" -ForegroundColor Green
    Write-Output $out
}

function Invoke-ReproduceFromCloud {
    Write-Step "从在线仓库 config/scoopfile.json 复现完整环境"
    $snapPath = Join-Path (Get-SandboxDownloadsDir) 'scoopfile-latest.json'
    Remove-Item -LiteralPath $snapPath -Force -ErrorAction SilentlyContinue
    $urls = (Expand-GitHubMirrorUrls 'https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/config/scoopfile.json' $Mirror) + @(
        'https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/config/scoopfile.json'
    )
    Invoke-RobustDownload -Urls $urls -DestPath $snapPath -ExpectedType 'TEXT' -MinBytes 50 | Out-Null
    $snap = (Get-Content -LiteralPath $snapPath -Raw -Encoding UTF8) | ConvertFrom-Json
    $scoopPs1 = Ensure-ScoopCore
    $bucketNames = @($snap.buckets | ForEach-Object { [string]$_.Name } | Where-Object { $_ })
    if ($bucketNames.Count -gt 0) { Ensure-ScoopBuckets $bucketNames }
    $appTargets = @($snap.apps | ForEach-Object {
        if ($_.Source -and ($_.Source -notmatch '^https?:')) { "$($_.Source)/$($_.Name)" } else { [string]$_.Name }
    } | Where-Object { $_ })
    if ($appTargets.Count -gt 0) {
        & $scoopPs1 install --no-update-scoop @appTargets
    }
    $uHome = Get-SandboxUserHome
    $pyCurrent = Join-Path $uHome 'scoop\apps\python\current'
    $pyExe = Join-Path $pyCurrent 'python.exe'
    if (Test-Path -LiteralPath $pyExe) {
        Add-SandboxUserPath @($pyCurrent, (Join-Path $pyCurrent 'Scripts'))
        & $pyExe -m pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple | Out-Null
        if ($snap.pipPackages -and $snap.pipPackages.Count -gt 0) {
            $pips = @($snap.pipPackages | ForEach-Object { [string]$_ } | Where-Object { $_ })
            & $pyExe -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple @pips
        }
    }
    Write-Host "在线快照环境复现全部完成！" -ForegroundColor Green
}

function Invoke-TailscaleMenu {
    while ($true) {
        Write-Host "`n------------- Tailscale 单项操作 -------------" -ForegroundColor Cyan
        Write-Host "  [1] 组网状态总览"
        Write-Host "  [2] 本机 Tailscale IP"
        Write-Host "  [3] 节点列表"
        Write-Host "  [4] 节点连通性测试 (ping)"
        Write-Host "  [5] 把本地端口暴露到 tailnet (serve)"
        Write-Host "  [c] 清除 serve 反代"
        Write-Host "  [6] 出口节点设置 (advertise / use / off)"
        Write-Host "  [7] 重新登录入网 (up)"
        Write-Host "  [8] 断开组网 (down)"
        Write-Host "  [9] 卸载 Tailscale"
        Write-Host "  [b] 返回上级"
        $c = Read-Host "请输入编号并回车"
        try {
            switch ($c.Trim().ToLowerInvariant()) {
                '1' { Show-TailscaleStatus }
                '2' { Show-TailscaleIp }
                '3' { Show-TailscalePeers }
                '4' {
                    $t = Read-Host "目标主机名或 100.x"
                    Test-TailscalePeer -Target $t
                }
                '5' {
                    $p = Read-Host "本地端口 (回车用默认 18999，原 59997 也可)"
                    $pv = 18999
                    if ($p.Trim()) { [void][int]::TryParse($p.Trim(), [ref]$pv) }
                    $h = Read-Host "走明文 HTTP 请填端口 (推荐填 80；回车用 HTTPS)"
                    $hv = 0
                    if ($h.Trim()) { [void][int]::TryParse($h.Trim(), [ref]$hv) }
                    Set-TailscaleServe -Port $pv -Http $hv
                }
                '6' {
                    $m = Read-Host "模式 advertise / use / off"
                    $n = ''
                    if ($m.Trim().ToLowerInvariant() -eq 'use') { $n = Read-Host "出口节点主机名或 100.x" }
                    Set-TailscaleExitNode -Mode $m.Trim() -Node $n
                }
                'c' { Clear-TailscaleServe }
                '7' { Connect-Tailscale -Key $AuthKey }
                '8' { Stop-TailscaleConnection }
                '9' { Uninstall-Tailscale }
                'b' { return }
                default { Write-Host "无效选项，请重输" -ForegroundColor Yellow }
            }
        } catch {
            Write-Host $_.Exception.Message -ForegroundColor Red
        }
    }
}

function Invoke-MenuLoop {
    while ($true) {
        Write-Host "`n================ Web Bridge v3 沙箱本地控制台 (wb) ================" -ForegroundColor Cyan
        Write-Host "  [s] 启动/重启 Web Bridge 自有服务端 (:18999 · Web 桌面与终端)"
        Write-Host "  [b] 直装 qutebrowser v3.7.0 (免 Scoop 静默直装)"
        Write-Host "  [1] 初始化 Scoop + 四大南大镜像桶 (main/extras/versions/java) + Python"
        Write-Host "  [2] 单独补齐软件桶 (extras / versions / java)"
        Write-Host "  [3] 一键安装逆向套件 (Temurin JDK 25 + Ghidra + x64dbg + ImHex)"
        Write-Host "  [4] 启用并配置 sshd (优先系统内置 OpenSSH，失败退回 Scoop)"
        Write-Host "  [5] 一键安装配置 Tailscale + 启动 tailscaled 服务并登录"
        Write-Host "  [6] 从仓库 config/scoopfile.json 一键复现环境"
        Write-Host "  [7] 导出当前满意环境配置 (scoopfile-export.json)"
        Write-Host "  [8] 全量一条龙部署 (1 + 3 + 4 + 5)"
        Write-Host "  [9] Tailscale 单项操作 (状态/IP/节点/ping/serve/出口节点/断开)"
        Write-Host "  [0] 查看当前环境与服务状态"
        Write-Host "  [q] 退出"
        $choice = Read-Host "请输入编号并回车"
        switch ($choice.Trim().ToLowerInvariant()) {
            's' { Start-WebBridgeServer -ListenPort $Port -AuthToken $Token }
            'b' { Install-Qutebrowser -InstallMode $(if ($Mode) { $Mode } else { 'silent' }) }
            '1' { Install-BaseFoundation }
            '2' { Ensure-ScoopBuckets @('main','extras','versions','java') }
            '3' { Install-ReverseSuite }
            '4' { Setup-OpenSshService -AuthorizedKeysText $PubKey }
            '5' { Setup-TailscaleDaemon -Key $AuthKey -HostName $Hostname -AcceptRoutes:$AcceptRoutes -EnableSsh:$EnableSsh }
            '6' { Invoke-ReproduceFromCloud }
            '7' { Export-EnvSnapshot }
            '8' {
                Install-BaseFoundation
                Install-ReverseSuite
                Setup-OpenSshService -AuthorizedKeysText $PubKey
                Setup-TailscaleDaemon -Key $AuthKey -HostName $Hostname -AcceptRoutes:$AcceptRoutes -EnableSsh:$EnableSsh
            }
            '9' { Invoke-TailscaleMenu }
            '0' { Show-EnvironmentStatus }
            'q' { break }
            default { Write-Host "无效选项，请重输" -ForegroundColor Yellow }
        }
    }
}

switch ($Action.ToLowerInvariant()) {
    'status'        { Show-EnvironmentStatus }
    'server'        { Start-WebBridgeServer -ListenPort $Port -AuthToken $Token }
    'qutebrowser'   { Install-Qutebrowser -InstallMode $(if ($Mode) { $Mode } else { 'silent' }) }
    'init'          { Install-BaseFoundation }
    'buckets'       { Ensure-ScoopBuckets @('main','extras','versions','java') }
    're'            { Install-ReverseSuite }
    'sshd'          { Setup-OpenSshService -AuthorizedKeysText $PubKey }
    'ssh-keys'      { Set-SshAuthorizedKeys -AuthorizedKeysText $PubKey }
    'ssh-status'    { Show-SshStatus }
    'ssh-keygen'    { New-SshEd25519Key }
    'tailscale'     { Setup-TailscaleDaemon -Key $AuthKey -HostName $Hostname -AcceptRoutes:$AcceptRoutes -EnableSsh:$EnableSsh }
    'ts-install'    { Install-TailscaleDaemon }
    'ts-up'         { Connect-Tailscale -Key $AuthKey -HostName $Hostname -AcceptRoutes:$AcceptRoutes -EnableSsh:$EnableSsh }
    'ts-status'     { Show-TailscaleStatus }
    'ts-ip'         { Show-TailscaleIp }
    'ts-peers'      { Show-TailscalePeers }
    'ts-ping'       { Test-TailscalePeer -Target $Target }
    'ts-serve'      { Set-TailscaleServe -Port $Port -Http $Http }
    'ts-serve-off'  { Clear-TailscaleServe }
    'ts-exit-node'  { Set-TailscaleExitNode -Mode $(if ($Mode) { $Mode } else { 'advertise' }) -Node $Target }
    'ts-down'       { Stop-TailscaleConnection }
    'ts-logout'     { Invoke-TailscaleLogout }
    'ts-uninstall'  { Uninstall-Tailscale }
    'ssh'           { Connect-TailscalePeerSsh -Filter $Target -SshUser $User }
    'open'          { Open-TailscalePeerWeb -Filter $Target -WebPort $Port }
    'reproduce'     { Invoke-ReproduceFromCloud }
    'export'        { Export-EnvSnapshot }
    'all'           {
        Install-BaseFoundation
        Install-ReverseSuite
        Setup-OpenSshService -AuthorizedKeysText $PubKey
        Setup-TailscaleDaemon -Key $AuthKey -HostName $Hostname -AcceptRoutes:$AcceptRoutes -EnableSsh:$EnableSsh
    }
    'menu'          { Invoke-MenuLoop }
    default         {
        Write-Host "用法: wb <action> [参数]" -ForegroundColor Yellow
        Write-Host "  menu | status | server | qutebrowser | init | buckets | re | reproduce | export | all" -ForegroundColor Yellow
        Write-Host "  sshd | ssh-keys | ssh-status | ssh-keygen" -ForegroundColor Yellow
        Write-Host "  tailscale | ts-install | ts-up | ts-status | ts-ip | ts-peers | ts-ping | ts-serve | ts-serve-off | ts-exit-node | ts-down | ts-logout | ts-uninstall" -ForegroundColor Yellow
        Write-Host "  ssh | open  (免记 IP 自动发现并直连在线 Tailscale 沙箱，支持多机编号选择)" -ForegroundColor Yellow
        Write-Host "参数: -AuthKey <key>  -PubKey <keys>  -PubKeyB64 <b64>  -Target <host|100.x|序号>  -User <ssh用户>  -Port <n>  -Http <port>  -Mode <mode>" -ForegroundColor Yellow
        Write-Host "      -Hostname <name>  -Token <secret>  -AcceptRoutes  -EnableSsh" -ForegroundColor Yellow
    }
}
