/**
 * Declarative Template Engine (v3)
 *
 * Fixes v2.5.12 issues:
 * - Version-stamped prelude cache path (`wb-prelude-v<ver>.ps1`) so updated helper functions
 *   (like Get-TailscaleExe / Get-KnownAppTable) never get shadowed by a stale cached file.
 * - Resolves Downloads directory safely even if 59997 runs under SYSTEM/service profile.
 * - Dual execution contract:
 *   * `strictTaskManager = true` (when executing over :59997) enforces ASCII-only & <= 7000 chars.
 *   * `strictTaskManager = false` (when executing over own wb_server.py :18999) allows full UTF-8 & any length.
 */

let cachedPreludeUrl = "";
let cachedBaseRoot = "";
let cachedManifestVersion = "3.0.0";

export const MAX_COMMAND_LENGTH = 7000;

export function escapePowerShellSingleQuoted(value) {
  const str = String(value ?? "");
  return "'" + str.replace(/'/g, "''") + "'";
}

function encodeUtf8Base64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ""));
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

export function isAsciiOnly(text) {
  return !/[^\x00-\x7F]/.test(String(text ?? ""));
}

export function getDefaultParamsForTemplate(template, savedValues = {}) {
  const values = {};
  const params = Array.isArray(template.params) ? template.params : [];
  for (const param of params) {
    let savedVal = savedValues[param.key];
    // If a persisted select option was removed in a newer template version, gracefully fall back to param.default!
    if (savedVal !== undefined && param.type === "select" && Array.isArray(param.options) && param.options.length > 0) {
      const allowed = param.options.map((o) => (typeof o === "object" ? String(o.value) : String(o)));
      if (!allowed.includes(String(savedVal))) {
        savedVal = undefined;
      }
    }
    if (savedVal !== undefined) {
      values[param.key] = savedVal;
    } else if (param.default !== undefined) {
      values[param.key] = param.default;
    } else if (param.type === "select" && Array.isArray(param.options) && param.options.length > 0) {
      const first = param.options[0];
      values[param.key] = typeof first === "object" ? first.value : first;
    } else if (param.type === "number") {
      values[param.key] = param.min !== undefined ? param.min : 0;
    } else if (param.type === "switch") {
      values[param.key] = false;
    } else if (param.type === "checklist" || param.type === "multiselect") {
      values[param.key] = Array.isArray(param.default) ? [...param.default] : [];
    } else {
      values[param.key] = "";
    }
  }
  return values;
}

export function buildPreludePreamble() {
  if (!cachedPreludeUrl) return "";
  const safeVer = String(cachedManifestVersion || "3.0.0").replace(/[^a-zA-Z0-9._-]/g, "");
  const url = cachedPreludeUrl;
  return (
    "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" +
    "$D=if(Test-Path 'C:\\Users\\cloudgame0\\Downloads'){'C:\\Users\\cloudgame0\\Downloads'}elseif(Test-Path \"$env:USERPROFILE\\Downloads\"){\"$env:USERPROFILE\\Downloads\"}else{$env:TEMP};" +
    `$P=Join-Path $D 'wb-prelude-v${safeVer}.ps1';` +
    "if(!(Test-Path -LiteralPath $P)){iwr '" + url + "' -OutFile $P -UseBasicParsing};" +
    "if(!(Test-Path -LiteralPath $P)){throw 'prelude unavailable: " + url + "'};" +
    ". $P;"
  );
}

function rewriteHostReachableUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    // Commands run ON the target Windows host:
    // - MuMu uses 10.0.2.2 to reach the Windows host (unreachable from Windows itself).
    // - Remote Tailscale clients visit http://100.x:18999/ where 127.0.0.1 is always faster & avoids hairpin NAT.
    if (u.hostname === "10.0.2.2" || (/^100\./.test(u.hostname) && u.port)) {
      u.hostname = "127.0.0.1";
      return u.toString();
    }
  } catch (_) {}
  return urlStr;
}

export function resolveAssetUrl(relPath) {
  const raw = !cachedBaseRoot
    ? new URL(relPath, window.location.href).toString()
    : new URL(String(relPath).trim(), cachedBaseRoot).toString();
  return rewriteHostReachableUrl(raw);
}

export function compileTemplateCommand(
  template,
  rawValues = {},
  { includePrelude = true, strictTaskManager = true } = {}
) {
  const params = Array.isArray(template.params) ? template.params : [];
  const paramMap = new Map(params.map((p) => [p.key, p]));
  const values = getDefaultParamsForTemplate(template, rawValues);

  for (const param of params) {
    const val = values[param.key];
    if (param.required && String(val ?? "").trim() === "") {
      throw new Error(`参数「${param.label || param.key}」不能为空`);
    }
    if (param.type === "number") {
      const num = Number(val);
      if (!Number.isFinite(num)) {
        throw new Error(`参数「${param.label || param.key}」必须是有效数字`);
      }
      if (param.min !== undefined && num < param.min) {
        throw new Error(`参数「${param.label || param.key}」不能小于 ${param.min}`);
      }
      if (param.max !== undefined && num > param.max) {
        throw new Error(`参数「${param.label || param.key}」不能大于 ${param.max}`);
      }
    }
    if (param.type === "select" && Array.isArray(param.options) && param.options.length > 0) {
      const allowed = param.options.map((o) => (typeof o === "object" ? String(o.value) : String(o)));
      if (!allowed.includes(String(val))) {
        throw new Error(`参数「${param.label || param.key}」选项不在允许范围内`);
      }
    }
  }

  const rawCommand = String(template.command || "").replace(/^\uFEFF/, "");

  const withUrls = rawCommand.replace(/\{\{\s*url\s*:\s*([^}]+?)\s*\}\}/g, (_, relPath) => {
    return resolveAssetUrl(relPath);
  });

  const withB64 = withUrls.replace(/\{\{\s*b64\s*:\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (_, key) => {
    const val = values[key] !== undefined ? values[key] : "";
    return "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encodeUtf8Base64(val) + "'))";
  });

  const compiled = withB64.replace(/\{\{\s*(?:(ps|num|raw)\s*:\s*)?([a-zA-Z0-9_-]+)\s*\}\}/g, (_, mode, key) => {
    const paramDef = paramMap.get(key);
    const val = values[key] !== undefined ? values[key] : "";
    const effectiveMode =
      mode || (paramDef && paramDef.quote === "ps" ? "ps" : paramDef && paramDef.type === "number" ? "num" : "raw");

    if (effectiveMode === "ps") {
      return escapePowerShellSingleQuoted(val);
    }
    if (effectiveMode === "num") {
      const num = Number(val);
      if (!Number.isFinite(num)) {
        throw new Error(`变量 {{num:${key}}} 不是合法数值`);
      }
      return String(num);
    }
    if (paramDef && paramDef.type === "switch") {
      return val ? String(paramDef.trueValue ?? "$true") : String(paramDef.falseValue ?? "$false");
    }
    if (paramDef && (paramDef.type === "checklist" || paramDef.type === "multiselect")) {
      const arr = Array.isArray(val) ? val : String(val || "").split(/[,\s]+/).filter(Boolean);
      return escapePowerShellSingleQuoted(arr.join(","));
    }
    return String(val ?? "");
  });

  const finalCommand = template.usePrelude && includePrelude ? buildPreludePreamble() + compiled : compiled;

  if (strictTaskManager) {
    assertCommandExecutable(template, finalCommand);
  }
  return finalCommand;
}

export function assertCommandExecutable(template, command) {
  const label = (template && (template.title || template.id)) || "command";
  const text = String(command ?? "");
  const bad = text.match(/[^\x00-\x7F]/);
  if (bad) {
    const idx = bad.index;
    const ctx = text.slice(Math.max(0, idx - 24), idx + 24);
    throw new Error(
      `模板「${label}」通过 59997 执行时不能含非 ASCII 字符（可切换至自有服务端 :18999 或使用 {{b64:参数}}）。片段: ...${ctx}...`
    );
  }
  if (text.length > MAX_COMMAND_LENGTH) {
    throw new Error(
      `模板「${label}」编译后 ${text.length} 字符，超过 59997 安全上限 ${MAX_COMMAND_LENGTH}（建议切换至自有服务端 :18999 执行）。`
    );
  }
}

export function shouldRequireConfirm(template, rawValues = {}) {
  if (!template) return false;
  const values = getDefaultParamsForTemplate(template, rawValues);
  if (template.confirmWhen && typeof template.confirmWhen === "object") {
    for (const [k, triggerValues] of Object.entries(template.confirmWhen)) {
      const list = Array.isArray(triggerValues) ? triggerValues.map(String) : [String(triggerValues)];
      if (list.includes(String(values[k]))) return true;
    }
    return false;
  }
  return Boolean(template.confirm);
}

export function buildSoftwareDeployCommand({
  items = [],
  mode = "direct",
  mirror = "https://gh-proxy.com/",
  autoLaunch = true,
  profile = {},
  includePrelude = true
}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("请至少勾选一个要安装的软件或服务");
  }
  const cleanItems = items.map((it) => ({
    id: it.id,
    name: it.name,
    direct: it.direct || null,
    scoop: it.scoop || null,
    postScript: it.postScript || ""
  }));
  const payload = {
    mode: mode === "scoop" ? "scoop" : "direct",
    mirror: mirror ?? "https://gh-proxy.com/",
    autoLaunch: Boolean(autoLaunch),
    items: cleanItems,
    profile: {
      ...profile,
      wbUrl: resolveAssetUrl("scripts/wb.ps1")
    }
  };
  const b64 = encodeUtf8Base64(JSON.stringify(payload));
  const body = `$j=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'));Invoke-SoftwareDeploy -SpecJson $j`;
  return includePrelude ? buildPreludePreamble() + body : body;
}

export async function fetchJsonResource(url, bustCache = false) {
  const target = new URL(url, window.location.href);
  if (bustCache) target.searchParams.set("_t", String(Date.now()));
  const res = await fetch(target.toString(), { cache: bustCache ? "no-store" : "default" });
  if (!res.ok) throw new Error(`加载配置失败 (${res.status}): ${target.pathname}`);
  return res.json();
}

export async function loadTemplateCatalog(baseRootUrl, { bustCache = false, customTemplates = [] } = {}) {
  const manifestUrl = new URL("templates/manifest.json", baseRootUrl).toString();
  const manifest = await fetchJsonResource(manifestUrl, bustCache);
  const groups = Array.isArray(manifest.groups) ? manifest.groups : [];

  cachedBaseRoot = baseRootUrl;
  cachedManifestVersion = manifest.version || "3.0.0";
  if (manifest.prelude) {
    cachedPreludeUrl = rewriteHostReachableUrl(new URL(manifest.prelude, manifestUrl).toString());
  }

  const loadedGroups = await Promise.all(
    groups.map(async (group) => {
      const groupFileUrl = new URL(group.file, manifestUrl).toString();
      const pack = await fetchJsonResource(groupFileUrl, bustCache);
      const templates = (Array.isArray(pack.templates) ? pack.templates : []).map((t) => ({
        ...t,
        groupId: group.id,
        groupName: group.name,
        groupIcon: group.icon || "📦",
        isCustom: false
      }));
      return { ...group, templates };
    })
  );

  return assembleCatalog(loadedGroups, customTemplates);
}

export function assembleCatalog(repoGroups, customTemplates = []) {
  const groups = repoGroups.map((g) => ({ ...g, templates: [...g.templates] }));
  if (Array.isArray(customTemplates) && customTemplates.length > 0) {
    groups.unshift({
      id: "local-custom",
      name: "我的自定义",
      icon: "✨",
      description: "浏览器本地保存的自定义模板",
      isCustomGroup: true,
      templates: customTemplates.map((t) => ({
        ...t,
        groupId: "local-custom",
        groupName: "我的自定义",
        groupIcon: "✨",
        isCustom: true
      }))
    });
  }
  return {
    groups,
    allTemplates: groups.flatMap((g) => g.templates)
  };
}
