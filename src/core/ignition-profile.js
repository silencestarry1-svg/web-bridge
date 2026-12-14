/**
 * Portable Ignition Blueprint helpers:
 *  - Encodes/decodes client-side `#ignite=<base64url>` hash fragments (never sent over HTTP!)
 *  - Builds the server payload for POST /api/ignition/start
 *  - Builds the ultra-compact PowerShell Mini Ignition Command (-AutoIgnite)
 */

export const DEFAULT_IGNITION_CONFIG = {
  enableKernel: true,
  enableTailscale: true,
  enableSshd: true,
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
      enableSshd: Boolean(ic.enableSshd),
      enableSoftware: Boolean(ic.enableSoftware),
      enableWebos: Boolean(ic.enableWebos),
      exposeTailscaleServe: Boolean(ic.exposeTailscaleServe),
      runSandboxCheck: Boolean(ic.runSandboxCheck),
      softwareIds: Array.isArray(state.selectedSoftwareIds) ? state.selectedSoftwareIds : [],
      softwareMode: state.softwareInstallMode || "direct",
      softwareMirror: state.softwareMirror !== undefined ? state.softwareMirror : "https://ghfast.top/",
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
    sm: state.softwareInstallMode || "direct",
    mr: state.softwareMirror !== undefined ? state.softwareMirror : "https://ghfast.top/",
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
  const fallbackRoot = "https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/";
  const cleanRoot = String(baseRoot || "").replace(/\/+$/, "") + "/";
  // Only trust baseRoot as primary if it is already a fast China mirror or jsDelivr fast/cf node!
  // Never try github.io or raw.githubusercontent.com before China mirrors on cloud sandboxes.
  if (
    /^https:\/\/(?:ghfast\.top|gh-proxy\.com|ghproxy\.net|fastly\.jsdelivr\.net|testingcf\.jsdelivr\.net|gcore\.jsdelivr\.net)\//i.test(
      cleanRoot
    )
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
  const fallbackRoot = "https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/";
  const primaryRoot = resolveFastPrimaryRoot(baseRoot);

  const scriptUrls = Array.from(
    new Set([
      primaryRoot + "server/start-server.ps1",
      fallbackRoot + "server/start-server.ps1",
      "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
      "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1"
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
    "foreach($u in $us){try{& curl.exe -fsSL --connect-timeout 4 --max-time 10 $u -o $f 2>$null}catch{};if((Test-Path $f) -and ((gi $f).Length -gt 200)){break};try{iwr $u -OutFile $f -UseBasicParsing -TimeoutSec 10;if((Test-Path $f) -and ((gi $f).Length -gt 200)){break}}catch{}};" +
    `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -Port ${safePort} -BaseUrl '${primaryRoot}'${tokenArg}${igniteArg}${profArg}`
  );
}

/**
 * Build a DETACHED async Stage 1 bootstrap command specifically for 59997 TaskManager.
 *
 * Returns in < 1 second via WMI Win32_Process.Create (zero synchronous download wait,
 * completely eliminates 59997 AbortError / timeout hangs!) while writing live progress
 * to `%TEMP%\wb-bootstrap.log` so the browser can stream status and auto-takeover :18999.
 */
export function buildDetachedTmBootstrapCommand({ baseRoot, port = 18999, token = "" } = {}) {
  const safePort = Math.max(1024, Math.min(65535, Number(port) || 18999));
  const fallbackRoot = "https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/";
  const primaryRoot = resolveFastPrimaryRoot(baseRoot);
  const scriptUrls = Array.from(
    new Set([
      primaryRoot + "server/start-server.ps1",
      fallbackRoot + "server/start-server.ps1",
      "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
      "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
      "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1"
    ])
  );
  const tokenArg =
    token && String(token).trim() ? ` -Token '${String(token).trim().replace(/'/g, "''")}'` : "";

  const workerLines = [
    "$ErrorActionPreference='Continue'",
    "$ProgressPreference='SilentlyContinue'",
    "[Net.ServicePointManager]::SecurityProtocol=3072",
    "$log=Join-Path $env:TEMP 'wb-bootstrap.log'",
    "$f=Join-Path $env:TEMP 'wb-start-server.ps1'",
    "'[0/4] Downloading start-server.ps1 ...' | Set-Content -LiteralPath $log -Encoding UTF8",
    "Remove-Item -LiteralPath $f -Force -EA SilentlyContinue",
    `$us=@(${scriptUrls.map((u) => `'${u}'`).join(",")})`,
    "$got=$false",
    "foreach($u in $us){",
    "  try{& curl.exe -fsSL --connect-timeout 4 --max-time 10 $u -o $f 2>$null}catch{}",
    "  if((Test-Path -LiteralPath $f) -and ((Get-Item -LiteralPath $f).Length -gt 200)){$got=$true;('[0/4] Downloaded via curl: '+$u)|Add-Content -LiteralPath $log -Encoding UTF8;break}",
    "  try{Invoke-WebRequest -Uri $u -OutFile $f -UseBasicParsing -TimeoutSec 10;if((Test-Path -LiteralPath $f) -and ((Get-Item -LiteralPath $f).Length -gt 200)){$got=$true;('[0/4] Downloaded via iwr: '+$u)|Add-Content -LiteralPath $log -Encoding UTF8;break}}catch{}",
    "}",
    "if(-not $got){'[ERR] Failed to download start-server.ps1 from all mirrors'|Add-Content -LiteralPath $log -Encoding UTF8;exit 1}",
    `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -Port ${safePort} -BaseUrl '${primaryRoot}'${tokenArg} *>> $log`,
    "('[done] exit='+$LASTEXITCODE)|Add-Content -LiteralPath $log -Encoding UTF8"
  ];
  const workerB64 = btoa(workerLines.join("\r\n"));

  return (
    `$w=Join-Path $env:TEMP 'wb-tm-boot.ps1';$l=Join-Path $env:TEMP 'wb-bootstrap.log';` +
    `[IO.File]::WriteAllBytes($w,[Convert]::FromBase64String('${workerB64}'));` +
    `'[0/4] Stage 1 detached bootstrapper queued...'|Set-Content -LiteralPath $l -Encoding UTF8;` +
    `$cl='powershell.exe -NoProfile -ExecutionPolicy Bypass -File "'+$w+'"';` +
    `$m='';$p=0;` +
    `try{$sc=[wmiclass]'Win32_ProcessStartup';$st=$sc.CreateInstance();$st.ShowWindow=0;$r=([wmiclass]'Win32_Process').Create($cl,$env:TEMP,$st);if($r.ReturnValue -eq 0 -and $r.ProcessId){$m='WMI';$p=[int]$r.ProcessId}}catch{};` +
    `if($p -le 0){$pr=Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "'+$w+'"') -WorkingDirectory $env:TEMP -WindowStyle Hidden -PassThru;$m='StartProcess';$p=$pr.Id};` +
    `Write-Output ('STAGE1_SPAWNED method='+$m+' pid='+$p+' log='+$l)`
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
