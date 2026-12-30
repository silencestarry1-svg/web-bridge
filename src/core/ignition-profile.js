/**
 * Portable Ignition Blueprint helpers:
 *  - Encodes/decodes client-side `#ignite=<base64url>` hash fragments (never sent over HTTP!)
 *  - Builds the server payload for POST /api/ignition/start
 *  - Builds the ultra-compact PowerShell Mini Ignition Command (-AutoIgnite)
 */

export const DEFAULT_IGNITION_CONFIG = {
  enableKernel: true,
  enableTailscale: false,
  tailscaleMode: "userspace", // userspace (default: zero Wintun/service) | auto | service
  enableSshd: true,
  enableReverseTunnel: false,
  enableSoftware: true,
  enableWebos: true,
  exposeTailscaleServe: false,
  runSandboxCheck: false,
  autoStartOnHash: false
};

function toBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(b64url) {
  let b64 = String(b64url || "").replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Build the backend JSON payload for POST /api/ignition/start from live store state.
 */
export function buildIgnitionPayload(state, overrides = {}) {
  const ic = { ...DEFAULT_IGNITION_CONFIG, ...(state.ignitionConfig || {}), ...(overrides.config || {}) };
  return {
    config: {
      enableKernel: Boolean(ic.enableKernel),
      enableTailscale: Boolean(ic.enableTailscale),
      tailscaleMode: ic.tailscaleMode || "userspace",
      enableSshd: Boolean(ic.enableSshd),
      enableReverseTunnel: Boolean(ic.enableReverseTunnel),
      enableSoftware: Boolean(ic.enableSoftware),
      enableWebos: Boolean(ic.enableWebos),
      exposeTailscaleServe: Boolean(ic.exposeTailscaleServe),
      runSandboxCheck: Boolean(ic.runSandboxCheck),
      softwareIds: Array.isArray(state.selectedSoftwareIds) ? state.selectedSoftwareIds : [],
      softwareMode: "scoop",
      softwareMirror: state.softwareMirror !== undefined ? state.softwareMirror : "https://gh-proxy.com/",
      softwareConcurrency: Number(state.softwareConcurrency) || 4,
      softwareAutoLaunch: state.softwareAutoLaunch !== false,
      force: Boolean(overrides.force)
    },
    deployProfile: { ...(state.deployProfile || {}), ...(overrides.deployProfile || {}) },
    customSoftware: Array.isArray(state.customSoftware) ? state.customSoftware : [],
    softwareOverrides: state.softwareOverrides && typeof state.softwareOverrides === "object" ? state.softwareOverrides : {}
  };
}

/**
 * Encode the user's current Ignition Blueprint into a compact client-side `#ignite=...` URL fragment.
 * Note: URL hash fragments are never transmitted in HTTP requests, keeping AuthKeys/pubkeys local.
 */
export function buildPortableIgnitionUrl(state, baseHref = "") {
  const ic = { ...DEFAULT_IGNITION_CONFIG, ...(state.ignitionConfig || {}) };
  const dp = state.deployProfile || {};
  const compact = {
    v: 1,
    ic,
    sw: Array.isArray(state.selectedSoftwareIds) ? state.selectedSoftwareIds : [],
    sm: "scoop",
    mr: state.softwareMirror !== undefined ? state.softwareMirror : "https://gh-proxy.com/",
    al: state.softwareAutoLaunch !== false,
    dp: {}
  };
  // Include only non-empty deployProfile fields to keep link concise
  for (const k of [
    "tsAuthKey",
    "tsHostname",
    "tsAcceptRoutes",
    "sshPubKeys",
    "sshConfig",
    "defaultShell",
    "quteStartUrl",
    "gitName",
    "gitEmail",
    "pipPackages",
    "envVars",
    "postScript"
  ]) {
    if (dp[k] !== undefined && dp[k] !== "" && dp[k] !== false) {
      compact.dp[k] = dp[k];
    }
  }
  const encoded = toBase64Url(JSON.stringify(compact));
  const rawBase = baseHref || (typeof window !== "undefined" ? window.location.href.split("#")[0] : "");
  return `${rawBase}#ignite=${encoded}`;
}

/**
 * Decode `#ignite=<base64url>` from window.location.hash. Returns null if not present or invalid.
 */
export function parseIgnitionHash(hashStr = "") {
  const raw = String(hashStr || "");
  const m = raw.match(/(?:^#|&)ignite=([A-Za-z0-9_-]+)/);
  if (!m) return null;
  try {
    const obj = JSON.parse(fromBase64Url(m[1]));
    if (!obj || typeof obj !== "object") return null;
    const patch = {};
    if (obj.ic && typeof obj.ic === "object") {
      patch.ignitionConfig = { ...DEFAULT_IGNITION_CONFIG, ...obj.ic };
    }
    if (Array.isArray(obj.sw)) patch.selectedSoftwareIds = obj.sw;
    if (obj.sm === "direct" || obj.sm === "scoop") patch.softwareInstallMode = obj.sm;
    if (typeof obj.mr === "string") patch.softwareMirror = obj.mr;
    if (typeof obj.al === "boolean") patch.softwareAutoLaunch = obj.al;
    if (obj.dp && typeof obj.dp === "object") patch.deployProfilePatch = obj.dp;
    patch.autoStartOnHash = Boolean(obj.ic && obj.ic.autoStartOnHash);
    return patch;
  } catch (_) {
    return null;
  }
}

function resolveFastPrimaryRoot(baseRoot) {
  const fallbackRoot = "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/";
  const cleanRoot = String(baseRoot || "").replace(/\/+$/, "") + "/";
  // Only trust baseRoot as primary if it is already a fast China mirror or jsDelivr fast/cf node!
  // Never try github.io, dead ghfast.top, or raw.githubusercontent.com before China mirrors on cloud sandboxes.
  if (
    /^https:\/\/(?:gh-proxy\.com|ghproxy\.net|fastly\.jsdelivr\.net|testingcf\.jsdelivr\.net|gcore\.jsdelivr\.net)\//i.test(
      cleanRoot
    ) &&
    !/testingcf\.jsdelivr\.net\/.*@(?:main|latest)\//i.test(cleanRoot)
  ) {
    return cleanRoot.replace(/@latest\//g, "@main/");
  }
  return fallbackRoot;
}

/**
 * Build a pure-ASCII PowerShell Mini Ignition Command that:
 *   1. Downloads server/start-server.ps1 with China mirror failover (strict short timeouts)
 *   2. Launches local :18999 WebOS kernel detached via WMI
 *   3. Optionally embeds custom Ignition Profile (-IgnitionProfileB64) and triggers -AutoIgnite!
 */
export function buildMiniIgnitionCommand({
  baseRoot,
  port = 18999,
  token = "",
  autoIgnite = true,
  embedProfile = false,
  state = null
} = {}) {
  const safePort = Math.max(1024, Math.min(65535, Number(port) || 18999));
  const fallbackRoot = "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/";
  const primaryRoot = resolveFastPrimaryRoot(baseRoot);

  const scriptUrls = Array.from(
    new Set([
      primaryRoot + "server/start-server.ps1",
      fallbackRoot + "server/start-server.ps1",
      "https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
      "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
      "https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1"
    ])
  );

  const tokenArg =
    token && String(token).trim() ? ` -Token '${String(token).trim().replace(/'/g, "''")}'` : "";
  const igniteArg = autoIgnite ? " -AutoIgnite" : "";

  let profArg = "";
  if (embedProfile && state) {
    const payload = buildIgnitionPayload(state);
    // Keep mini command strictly lean: config + non-empty deployProfile
    const leanDp = {};
    for (const [k, v] of Object.entries(payload.deployProfile || {})) {
      if (v !== "" && v !== false && v !== null && v !== undefined) leanDp[k] = v;
    }
    const b64 = toBase64Url(JSON.stringify({ config: payload.config, deployProfile: leanDp }));
    profArg = ` -IgnitionProfileB64 '${b64}'`;
  }

  const urlListLiteral = scriptUrls.map((u) => `'${u}'`).join(",");
  return (
    "[Net.ServicePointManager]::SecurityProtocol=3072;" +
    "$f=Join-Path $env:TEMP 'wb-start-server.ps1';Remove-Item -LiteralPath $f -Force -EA SilentlyContinue;" +
    `$us=@(${urlListLiteral});` +
    "foreach($u in $us){Remove-Item -LiteralPath $f -Force -EA 0;$rc=-1;try{& curl.exe -fsSL --connect-timeout 4 --max-time 12 $u -o $f 2>$null;$rc=$LASTEXITCODE}catch{};if($rc -ne 0){Remove-Item -LiteralPath $f -Force -EA 0;try{iwr $u -OutFile $f -UseBasicParsing -TimeoutSec 12}catch{}};if((Test-Path $f) -and ((gi $f).Length -gt 8000)){$tx=gc $f -Raw -EA 0;if($tx -match 'Sync-AssetsFast' -and $tx -match '\\[4/4\\]'){break}}};" +
    `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -Port ${safePort} -BaseUrl '${primaryRoot}'${tokenArg}${igniteArg}${profArg}`
  );
}

/**
 * Build a STRICT STAGE 1 DETACHED bootstrap command specifically for 59997 TaskManager.
 *
 * Strict 2-Stage Rocket (v4.5):
 *   1. Downloads ONLY 1 tiny 22 KB file (`server/wb_keeper.py`) across fast China mirrors (~0.5-1.5s)
 *   2. Launches `python wb_keeper.py --port 18998 --webos-port 18999 --auto-bootstrap` DETACHED via WMI
 *   3. Returns to 59997 in ~1.5s and IMMEDIATELY retires 59997 forever!
 *   4. `:18998` Keeper handles downloading & starting Full WebOS (`:18999`) with live HTTP progress logs.
 */
export function buildDetachedTmBootstrapCommand({
  baseRoot,
  port = 18999,
  keeperPort = 18998,
  token = "",
  autoBootstrap = true,
  autoUninstallDefender = true
} = {}) {
  const safePort = Math.max(1024, Math.min(65535, Number(port) || 18999));
  const safeKeeper = Math.max(1024, Math.min(65535, Number(keeperPort) || 18998));
  const fallbackRoot = "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/";
  const primaryRoot = resolveFastPrimaryRoot(baseRoot);
  const keeperUrls = Array.from(
    new Set([
      primaryRoot + "server/wb_keeper.py",
      fallbackRoot + "server/wb_keeper.py",
      "https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/wb_keeper.py",
      "https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/wb_keeper.py",
      "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/wb_keeper.py"
    ])
  );
  const tokenArg =
    token && String(token).trim() ? ` --token "${String(token).trim().replace(/"/g, '\\"')}"` : "";
  const autoArg = autoBootstrap ? " --auto-bootstrap" : "";
  const uninstArg = autoUninstallDefender === false ? " --no-auto-uninstall" : "";

  const scriptLines = [
    "$ErrorActionPreference='Continue'",
    "$ProgressPreference='SilentlyContinue'",
    "[Net.ServicePointManager]::SecurityProtocol=3072",
    `$kPort=${safeKeeper};$wPort=${safePort}`,
    "$up=Get-NetTCPConnection -LocalPort $kPort -State Listen -EA SilentlyContinue",
    "if($up){Write-Output ('STAGE1_KEEPER_ALREADY_UP port='+$kPort);exit 0}",
    "$h=if(Test-Path 'C:\\Users\\cloudgame0'){'C:\\Users\\cloudgame0'}else{$HOME}",
    "$kDir=Join-Path $h '.web-bridge\\keeper';New-Item -ItemType Directory -Force -Path $kDir|Out-Null",
    "$kPy=Join-Path $kDir 'wb_keeper.py';$kLog=Join-Path $kDir 'keeper.log'",
    "$appRoot=Join-Path $h 'Tools\\web-bridge'",
    "$cands=@((Join-Path $h 'scoop\\apps\\python\\current\\python.exe'),(Join-Path $h 'scoop\\shims\\python.exe'),'D:\\python37\\python.exe','C:\\Python313\\python.exe','C:\\Python312\\python.exe','C:\\Python311\\python.exe','C:\\Python310\\python.exe')",
    "$g=Get-Command python.exe -EA SilentlyContinue;if($g -and $g.Source -and ($g.Source -notmatch 'WindowsApps')){$cands+=$g.Source}",
    "$py='';foreach($c in $cands){if($c -and (Test-Path -LiteralPath $c -PathType Leaf)){$v=& $c -c 'import sys;print(sys.version_info[0])' 2>$null;if($LASTEXITCODE -eq 0 -and ($v -match '^3')){$py=$c;break}}}",
    "if(-not $py){throw 'No Python 3 found for Stage 1 Keeper'}",
    `$us=@(${keeperUrls.map((u) => `'${u}'`).join(",")})`,
    "$got=$false;Remove-Item -LiteralPath $kPy -Force -EA SilentlyContinue",
    "foreach($u in $us){",
    "  Remove-Item -LiteralPath $kPy -Force -EA SilentlyContinue;$rc=-1",
    "  try{& curl.exe -fsSL --connect-timeout 4 --max-time 12 $u -o $kPy 2>$null;$rc=$LASTEXITCODE}catch{}",
    "  if($rc -ne 0){Remove-Item -LiteralPath $kPy -Force -EA SilentlyContinue;try{Invoke-WebRequest -Uri $u -OutFile $kPy -UseBasicParsing -TimeoutSec 12}catch{}}",
    "  if((Test-Path -LiteralPath $kPy) -and ((Get-Item -LiteralPath $kPy).Length -gt 20000)){$tx=Get-Content -LiteralPath $kPy -Raw -EA SilentlyContinue;if($tx -match 'KEEPER_VERSION' -and $tx -match 'if __name__'){$got=$true;break}}",
    "}",
    "if(-not $got){throw 'Failed to download server/wb_keeper.py from all mirrors'}",
    "foreach($fp in @($kPort,$wPort)){try{if(-not (Get-NetFirewallRule -Name ('WebBridge-Agent-'+$fp) -EA SilentlyContinue)){New-NetFirewallRule -Name ('WebBridge-Agent-'+$fp) -DisplayName ('Web Bridge ('+$fp+')') -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort $fp -EA SilentlyContinue|Out-Null}}catch{}}",
    `$a='\"'+$kPy+'\" --host 0.0.0.0 --port '+$kPort+' --webos-port '+$wPort+' --app-root \"'+$appRoot+'\" --base-url \"${primaryRoot}\" --log-file \"'+$kLog+'\"${tokenArg}${autoArg}${uninstArg}'`,
    "$cl='\"'+$py+'\" '+$a;$m='';$pidOut=0",
    "try{$sc=[wmiclass]'Win32_ProcessStartup';$st=$sc.CreateInstance();$st.ShowWindow=0;$r=([wmiclass]'Win32_Process').Create($cl,$kDir,$st);if($r.ReturnValue -eq 0 -and $r.ProcessId){$m='WMI';$pidOut=[int]$r.ProcessId}}catch{}",
    "if($pidOut -le 0){$pr=Start-Process -FilePath $py -ArgumentList $a -WorkingDirectory $kDir -WindowStyle Hidden -PassThru;$m='StartProcess';$pidOut=$pr.Id}",
    "for($i=0;$i -lt 12;$i++){Start-Sleep -Milliseconds 250;if(Get-NetTCPConnection -LocalPort $kPort -State Listen -EA SilentlyContinue){break}}",
    "Write-Output ('STAGE1_KEEPER_SPAWNED method='+$m+' pid='+$pidOut+' keeperPort='+$kPort+' webosPort='+$wPort)"
  ];
  const b64 = btoa(scriptLines.join("\r\n"));

  return (
    `$w=Join-Path $env:TEMP 'wb-stage1-keeper.ps1';` +
    `[IO.File]::WriteAllBytes($w,[Convert]::FromBase64String('${b64}'));` +
    `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $w`
  );
}

/**
 * Build universal Stage 1 Mini Commands for ANY Windows/sandbox environment (zero 59997 dependency!):
 *   - psShort  : Ultra-short ~215-char PowerShell command (fastest copy-paste)
 *   - cmdShort : Ultra-short ~205-char CMD / Win+R command
 *   - pyShort  : Universal Python 3.7+ one-liner (works even without curl or PS prompt)
 *   - psHa     : High-availability 3-mirror failover PowerShell command (supports embedded profile)
 */
export function buildUniversalMiniCommands({
  baseRoot,
  port = 18999,
  token = "",
  autoIgnite = true,
  embedProfile = false,
  state = null
} = {}) {
  const safePort = Math.max(1024, Math.min(65535, Number(port) || 18999));
  const primaryRoot = resolveFastPrimaryRoot(baseRoot);
  const scriptUrl = primaryRoot + "server/start-server.ps1";

  const portArg = safePort === 18999 ? "" : ` -Port ${safePort}`;
  const tokArg = token && String(token).trim() ? ` -Token '${String(token).trim().replace(/'/g, "''")}'` : "";
  const ignArg = autoIgnite ? " -AutoIgnite" : "";

  const psShort = `[Net.ServicePointManager]::SecurityProtocol=3072;$f="$env:TEMP\\wb.ps1";iwr ${scriptUrl} -OutFile $f -UseB;& powershell -NoP -EP Bypass -File $f${portArg}${tokArg}${ignArg}`;
  const cmdShort = `curl -fsSL ${scriptUrl} -o %TEMP%\\wb.ps1 && powershell -NoP -EP Bypass -File %TEMP%\\wb.ps1${portArg}${tokArg}${ignArg}`;

  const pyArgs = ["'powershell'", "'-NoP'", "'-EP'", "'Bypass'", "'-File'", "p"];
  if (safePort !== 18999) pyArgs.push("'-Port'", `'${safePort}'`);
  if (token && String(token).trim()) pyArgs.push("'-Token'", `'${String(token).trim().replace(/'/g, "\\'")}'`);
  if (autoIgnite) pyArgs.push("'-AutoIgnite'");
  const pyShort = `python -c "import urllib.request,subprocess,tempfile,os;p=os.path.join(tempfile.gettempdir(),'wb.ps1');urllib.request.urlretrieve('${scriptUrl}',p);subprocess.run([${pyArgs.join(",")}])"`;

  const psHa = buildMiniIgnitionCommand({ baseRoot, port: safePort, token, autoIgnite, embedProfile, state });

  return { psShort, cmdShort, pyShort, psHa };
}
