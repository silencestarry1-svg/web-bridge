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

/**
 * Build a pure-ASCII PowerShell Mini Ignition Command that:
 *   1. Downloads server/start-server.ps1 with China mirror failover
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
  const cleanRoot =
    String(baseRoot || "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/").replace(/\/+$/, "") + "/";
  const isRemoteHttp = /^https?:\/\/(?!127\.0\.0\.1|localhost|10\.|192\.168\.|100\.)/i.test(cleanRoot);
  const primaryRoot = isRemoteHttp
    ? cleanRoot
    : "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/";

  const scriptUrls = [
    primaryRoot + "server/start-server.ps1",
    "https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1",
    "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/server/start-server.ps1"
  ];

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

  return (
    "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" +
    "$f=Join-Path $env:TEMP 'wb-start-server.ps1';Remove-Item -LiteralPath $f -Force -EA SilentlyContinue;" +
    `$us=@('${scriptUrls[0]}','${scriptUrls[1]}','${scriptUrls[2]}');` +
    "foreach($u in $us){try{& curl.exe -fsSL --ssl-no-revoke --connect-timeout 6 --max-time 12 $u -o $f 2>$null}catch{};if((Test-Path $f) -and ((gi $f).Length -gt 200)){break};try{iwr $u -OutFile $f -UseBasicParsing -TimeoutSec 12;if((Test-Path $f) -and ((gi $f).Length -gt 200)){break}}catch{}};" +
    `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -Port ${safePort} -BaseUrl '${primaryRoot}'${tokenArg}${igniteArg}${profArg}`
  );
}

/**
 * Build universal Stage 1 Mini Commands for ANY Windows/sandbox environment (zero 59997 dependency!):
 *   - psShort  : Ultra-short ~200-char PowerShell command (fastest copy-paste)
 *   - cmdShort : Ultra-short ~210-char CMD / Win+R command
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
  const cleanRoot =
    String(baseRoot || "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/").replace(/\/+$/, "") + "/";
  const isRemoteHttp = /^https?:\/\/(?!127\.0\.0\.1|localhost|10\.|192\.168\.|100\.)/i.test(cleanRoot);
  const primaryRoot = isRemoteHttp
    ? cleanRoot
    : "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/";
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
