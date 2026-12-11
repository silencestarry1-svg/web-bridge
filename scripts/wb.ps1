<#
.SYNOPSIS
    Web Bridge 本地沙箱全能部署脚本 (wb.ps1)
.DESCRIPTION
    既可直接无参运行进入交互式数字菜单，也可带子命令在 Windows Terminal / WezTerm 中直接运行：
      wb                -> 打开交互式菜单
      wb status         -> 查看 Scoop / 桶 / 逆向工具 / SSHD / Tailscale 状态
      wb init           -> 安装 Scoop + Python + Git + 7zip + sudo 并挂载 main/extras/versions/java 四大南大镜像桶
      wb buckets        -> 一键补齐 main / extras / versions (兼容 version) / java 南大镜像桶
      wb re             -> 一键安装逆向分析套件 (temurin25-jdk + ghidra + x64dbg + imhex + dark)
      wb sshd           -> 启用并配置 sshd（优先系统内置 OpenSSH.Server 能力，失败退回 Scoop 版）+ 自启 + 放行 22 + PowerShell 默认终端
      wb tailscale      -> 一键：安装 Tailscale + 注册启动 tailscaled 服务 + 入网登录
      wb ts-install     -> 只装 Tailscale 并注册服务（不登录）
      wb ts-up          -> 只做登录入网，可加 -Hostname / -AcceptRoutes / -EnableSsh
      wb ts-status      -> 组网状态总览（后端状态 / 本机 IP / 在线节点数 / 版本）
      wb ts-ip          -> 只输出本机 Tailscale IP
      wb ts-peers       -> 节点列表（主机名 / IP / 系统 / 在线 / 最后出现）
      wb ts-ping        -> 连通性测试，需 -Target <主机名或 100.x>
      wb ts-serve       -> 把本地端口反代到 tailnet，-Port 指定（默认 59997）；tailnet 没开 HTTPS 时加 -Http 80
      wb ts-serve-off   -> 清除所有 serve 反代
      wb ts-exit-node   -> 出口节点，-Mode advertise|use|off，use 需 -Target
      wb ts-down        -> 断开组网（保留登录态）
      wb ts-uninstall   -> 停服务并卸载
      wb export         -> 导出当前满意环境快照 JSON (自动复制到剪贴板并保存至 Downloads)
      wb reproduce      -> 从在线仓库 config/scoopfile.json 一键复现完整环境
      wb all            -> 全量一条龙部署 (init + re + sshd + tailscale)
#>
param(
    [Parameter(Position = 0)][string]$Action = 'menu',
    [string]$Mirror = 'https://ghfast.top/',
    [string]$AuthKey = '',
    [string]$PubKey = '',
    # Tailscale 单项操作用
    [string]$Target = '',
    [int]$Port = 59997,
    [int]$Http = 0,
    [string]$Mode = 'advertise',
    [string]$Hostname = '',
    [switch]$AcceptRoutes,
    [switch]$EnableSsh
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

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
        try { & curl.exe -fL --ssl-no-revoke --connect-timeout 15 --retry 1 -A $ua $u -o $tmp } catch {}
        $ErrorActionPreference = $prev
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

function Setup-OpenSshService([string]$AuthorizedKeysText = '') {
    $escapedKeys = ($AuthorizedKeysText -join "`n").Replace("'", "''")

    # 1) 优先启用系统内置 OpenSSH.Server 能力：比 Scoop 版干净，且与
    #    ssh-setup/sshd-standalone 卡片走同一条路，两边行为一致。
    Write-Step "启用 OpenSSH Server（优先系统内置能力，不装 Scoop）"
    $ensureCode = @'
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
        & $scoopPs1 install --no-update-scoop sudo openssh
        $uHome = Get-SandboxUserHome
        $installer = Join-Path $uHome 'scoop\apps\openssh\current\install-sshd.ps1'
        if (-not (Test-Path -LiteralPath $installer)) { throw "未找到 install-sshd.ps1: $installer" }
        $escapedInstaller = $installer.Replace("'", "''")
        Invoke-ElevatedBlock "if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { & '$escapedInstaller' }"
    }
    if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { throw "sshd 未能注册为系统服务" }

    # 3) 自启 + 启动 + 放行 22 + 默认 shell + 公钥。每步独立兜底，
    #    否则装完服务却卡在防火墙那一步，整卡看起来是彻底失败。
    Write-Step "配置并启动 OpenSSH (sshd) 系统服务"
    $elevatedCode = @"
`$ErrorActionPreference = 'Stop'
try { Set-Service -Name sshd -StartupType Automatic -ErrorAction Stop } catch { Write-Output ('startup type failed: ' + `$_.Exception.Message) }
try { Start-Service sshd -ErrorAction Stop } catch { Write-Output ('start failed: ' + `$_.Exception.Message) }
try {
    if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
        Write-Output 'firewall rule added'
    }
} catch { Write-Output ('firewall step skipped: ' + `$_.Exception.Message) }
try {
    New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' -Force | Out-Null
    Set-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value (Join-Path `$env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe')
    Write-Output 'DefaultShell -> powershell'
} catch { Write-Output ('default shell step skipped: ' + `$_.Exception.Message) }

`$rawKeys = '$escapedKeys'.Trim()
if (`$rawKeys) {
    # 绝不能写 BOM：sshd_config 带 BOM 会让 sshd 启动即失败
    # (Bad configuration option)，authorized_keys 带 BOM 会让第一把钥匙被静默丢弃。
    `$utf8 = New-Object System.Text.UTF8Encoding(`$false)
    `$sshDir = Join-Path `$env:ProgramData 'ssh'
    if (-not (Test-Path -LiteralPath `$sshDir)) { New-Item -ItemType Directory -Force -Path `$sshDir | Out-Null }
    `$cfg = Join-Path `$sshDir 'sshd_config'
    if (Test-Path -LiteralPath `$cfg) {
        `$cfgText = Get-Content -LiteralPath `$cfg -Raw
        if (`$cfgText -notmatch '(?m)^\s*PubkeyAuthentication\s+yes') {
            [IO.File]::WriteAllText(`$cfg, ('PubkeyAuthentication yes' + [Environment]::NewLine + `$cfgText), `$utf8)
            Write-Output 'sshd_config: PubkeyAuthentication enabled'
        }
    } else {
        Write-Output ('sshd_config missing, skipped: ' + `$cfg)
    }
    `$authFile = Join-Path `$sshDir 'administrators_authorized_keys'
    `$lines = @(`$rawKeys -split '\r?\n' | ForEach-Object { `$_.Trim() } | Where-Object { `$_ })
    [IO.File]::WriteAllLines(`$authFile, `$lines, `$utf8)
    & icacls.exe `$authFile /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null
    if (`$LASTEXITCODE -ne 0) { Write-Output ('WARNING: icacls exit ' + `$LASTEXITCODE + ', sshd will reject keys with loose ACLs') }
    Write-Output ('wrote ' + `$lines.Count + ' key(s) -> ' + `$authFile)
    try { Restart-Service sshd -ErrorAction Stop } catch { Write-Output ('restart failed: ' + `$_.Exception.Message) }
}
"@
    Invoke-ElevatedBlock $elevatedCode
    Get-Service sshd | Select-Object Name, Status, StartType | Format-Table -AutoSize
    try { Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress, LocalPort | Format-Table -AutoSize } catch {}
}

function Get-TailscaleExe {
    $uHome = Get-SandboxUserHome
    foreach ($p in @(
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
        (Join-Path $uHome 'scoop\apps\tailscale\current\tailscaled.exe'),
        (Join-Path $env:ProgramFiles 'Tailscale\tailscaled.exe')
    )) {
        if (Test-Path -LiteralPath $p) { return $p }
    }
    throw "未找到 tailscaled.exe，请先执行: wb tailscale"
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
    $out = (& $ts @Arguments 2>&1)
    $code = $LASTEXITCODE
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
    # 已经装过就别再走一遍 Scoop 引导：这张卡会被反复点，重复装一次要几分钟
    $tsdExe = $null
    try { $tsdExe = Get-TailscaledExe } catch {}

    if (-not $tsdExe) {
        $scoopPs1 = Ensure-ScoopCore
        Ensure-ScoopBuckets @('main', 'extras')
        & $scoopPs1 install --no-update-scoop 7zip dark sudo

        Write-Step "安装 Tailscale"
        $uHome = Get-SandboxUserHome
        $scoopTsd = Join-Path $uHome 'scoop\apps\tailscale\current\tailscaled.exe'
        if (-not (Test-Path -LiteralPath $scoopTsd)) {
            $escapedScoop = $scoopPs1.Replace("'", "''")
            Invoke-ElevatedBlock "& '$escapedScoop' install --no-update-scoop extras/tailscale"
        }

        if (-not (Test-Path -LiteralPath $scoopTsd)) {
            # Scoop 没解出 MSI 时直接装官方 MSI。用 -latest- 而不是钉死版本号，
            # 否则这里迟早指向一个已下架的旧包。
            Write-Host "Scoop 版不可用，回退官方 MSI..." -ForegroundColor Yellow
            $msi = Join-Path (Get-SandboxDownloadsDir) 'tailscale-setup-latest-amd64.msi'
            Invoke-RobustDownload -Urls @('https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi') -DestPath $msi -ExpectedType 'MSI' -MinBytes 20000000 | Out-Null
            $escapedMsi = $msi.Replace("'", "''")
            Invoke-ElevatedBlock "Start-Process 'msiexec.exe' -ArgumentList '/i','$escapedMsi','/qn','/norestart' -Wait"
        }
        $tsdExe = Get-TailscaledExe
    } else {
        Write-Host "已检测到 tailscaled：$tsdExe，跳过安装" -ForegroundColor Green
    }

    Write-Step "注册并启动 tailscaled 系统服务"
    $escapedTsd = $tsdExe.Replace("'", "''")
    $svcCode = @"
if (-not (Get-Service Tailscale -ErrorAction SilentlyContinue)) {
    & '$escapedTsd' install-system-daemon
}
try { Set-Service -Name Tailscale -StartupType Automatic -ErrorAction Stop } catch { Write-Output ('startup type failed: ' + `$_.Exception.Message) }
if ((Get-Service Tailscale -ErrorAction SilentlyContinue).Status -ne 'Running') {
    try { Start-Service Tailscale -ErrorAction Stop } catch { Write-Output ('start failed: ' + `$_.Exception.Message) }
}
"@
    Invoke-ElevatedBlock $svcCode
    Get-Service Tailscale -ErrorAction SilentlyContinue | Select-Object Name, Status, StartType | Format-Table -AutoSize
}

function Connect-Tailscale([string]$Key = '', [string]$HostName = '', [switch]$AcceptRoutes, [switch]$EnableSsh) {
    $ts = Get-TailscaleExe
    $cliArgs = @('up')
    if ($Key.Trim()) { $cliArgs += @('--auth-key', $Key.Trim(), '--unattended') }
    if ($HostName.Trim()) { $cliArgs += @('--hostname', $HostName.Trim()) }
    if ($AcceptRoutes) { $cliArgs += '--accept-routes' }
    if ($EnableSsh) { $cliArgs += '--ssh' }

    if ($Key.Trim()) {
        Write-Host "正在使用 AuthKey 自动登录接入组网..." -ForegroundColor Cyan
        & $ts @cliArgs 2>&1 | Out-String | Write-Host
        Show-TailscaleStatus
        return
    }

    Write-Host "正在拉起 Tailscale 登录授权（请在输出链接或弹出的浏览器页面完成登录）..." -ForegroundColor Yellow
    $outLog = Join-Path $env:TEMP 'ts-up.out.txt'
    $errLog = Join-Path $env:TEMP 'ts-up.err.txt'
    Remove-Item $outLog, $errLog -Force -ErrorAction SilentlyContinue
    $proc = Start-Process -FilePath $ts -ArgumentList ($cliArgs + '--qr=false') -RedirectStandardOutput $outLog -RedirectStandardError $errLog -NoNewWindow -PassThru
    $loginUrl = $null
    for ($i = 0; $i -lt 16; $i++) {
        Start-Sleep -Milliseconds 500
        $combined = (@(Get-Content $outLog -ErrorAction SilentlyContinue) + @(Get-Content $errLog -ErrorAction SilentlyContinue)) -join "`n"
        if ($combined -match '(https://login\.tailscale\.com/\S+)') {
            $loginUrl = $Matches[1]
            break
        }
        if ($proc.HasExited) { break }
    }
    if ($loginUrl) {
        Write-Host "`n>>> Tailscale 授权链接: $loginUrl" -ForegroundColor Green
        try { Start-Process $loginUrl | Out-Null } catch {}
    } else {
        & $ts status 2>&1 | Out-String | Write-Host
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

function Set-TailscaleServe([int]$Port = 59997, [int]$Http = 0) {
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

function Uninstall-Tailscale {
    Write-Step "卸载 Tailscale"
    $svc = Get-Service Tailscale -ErrorAction SilentlyContinue
    if ($svc) {
        try { Stop-Service Tailscale -Force -ErrorAction Stop } catch { Write-Host "停服务失败：$($_.Exception.Message)" -ForegroundColor Yellow }
    }
    $msiUninstaller = Join-Path $env:ProgramFiles 'Tailscale\uninstall.exe'
    if (Test-Path -LiteralPath $msiUninstaller) {
        $escaped = $msiUninstaller.Replace("'", "''")
        Invoke-ElevatedBlock "Start-Process '$escaped' -ArgumentList '/S' -Wait"
    } else {
        $scoopApp = Join-Path (Get-SandboxUserHome) 'scoop\apps\tailscale'
        if (Test-Path -LiteralPath $scoopApp) {
            $escaped = $scoopApp.Replace("'", "''")
            Invoke-ElevatedBlock "Remove-Item -LiteralPath '$escaped' -Recurse -Force -ErrorAction SilentlyContinue"
        } else {
            Write-Host "未发现 Tailscale 安装痕迹" -ForegroundColor DarkGray
        }
    }
    Get-Service Tailscale -ErrorAction SilentlyContinue | Select-Object Name, Status | Format-Table -AutoSize
}

function Show-EnvironmentStatus {
    Write-Step "当前沙箱环境与服务就绪盘点"
    $uHome = Get-SandboxUserHome
    $scoopDir = Join-Path $uHome 'scoop'
    $scoopPs1 = Join-Path $scoopDir 'apps\scoop\current\bin\scoop.ps1'
    $env:PATH = "$(Join-Path $scoopDir 'shims');$env:PATH"

    if (Test-Path -LiteralPath $scoopPs1) {
        Write-Host "[Scoop 已装软件桶]" -ForegroundColor Green
        & $scoopPs1 bucket list
        Write-Host "`n[Scoop 已装应用]" -ForegroundColor Green
        & $scoopPs1 list
    } else {
        Write-Host "Scoop: 尚未安装" -ForegroundColor Yellow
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
        'https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/config/scoopfile.json'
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
                    $p = Read-Host "本地端口 (回车用默认 59997)"
                    $pv = 59997
                    if ($p.Trim()) { [void][int]::TryParse($p.Trim(), [ref]$pv) }
                    $h = Read-Host "走明文 HTTP 请填端口 (回车用 HTTPS；没开 HTTPS 时这里填 80)"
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
        Write-Host "`n================ Web Bridge 沙箱本地控制台 (wb) ================" -ForegroundColor Cyan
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
    'init'          { Install-BaseFoundation }
    'buckets'       { Ensure-ScoopBuckets @('main','extras','versions','java') }
    're'            { Install-ReverseSuite }
    'sshd'          { Setup-OpenSshService -AuthorizedKeysText $PubKey }
    'tailscale'     { Setup-TailscaleDaemon -Key $AuthKey -HostName $Hostname -AcceptRoutes:$AcceptRoutes -EnableSsh:$EnableSsh }
    'ts-install'    { Install-TailscaleDaemon }
    'ts-up'         { Connect-Tailscale -Key $AuthKey -HostName $Hostname -AcceptRoutes:$AcceptRoutes -EnableSsh:$EnableSsh }
    'ts-status'     { Show-TailscaleStatus }
    'ts-ip'         { Show-TailscaleIp }
    'ts-peers'      { Show-TailscalePeers }
    'ts-ping'       { Test-TailscalePeer -Target $Target }
    'ts-serve'      { Set-TailscaleServe -Port $Port -Http $Http }
    'ts-serve-off'  { Clear-TailscaleServe }
    'ts-exit-node'  { Set-TailscaleExitNode -Mode $Mode -Node $Target }
    'ts-down'       { Stop-TailscaleConnection }
    'ts-uninstall'  { Uninstall-Tailscale }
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
        Write-Host "  menu | status | init | buckets | re | sshd | tailscale | reproduce | export | all" -ForegroundColor Yellow
        Write-Host "  ts-install | ts-up | ts-status | ts-ip | ts-peers | ts-ping | ts-serve | ts-serve-off | ts-exit-node | ts-down | ts-uninstall" -ForegroundColor Yellow
        Write-Host "参数: -AuthKey <key>  -PubKey <keys>  -Target <host|100.x>  -Port <n>  -Http <port>  -Mode advertise|use|off" -ForegroundColor Yellow
        Write-Host "      -Hostname <name>  -AcceptRoutes  -EnableSsh" -ForegroundColor Yellow
    }
}
