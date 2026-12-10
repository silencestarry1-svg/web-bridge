/**
 * Declarative Template Engine
 *
 * Loads modular JSON template packs (`templates/manifest.json` -> `templates/*.json`),
 * merges user-created local templates, validates parameter forms, and safely compiles
 * PowerShell / CMD command strings (`{{ps:var}}`, `{{num:var}}`, `{{b64:var}}`, `{{url:path}}`).
 *
 * HARD RULES enforced at compile time (these exist because of real sandbox failures):
 * 1. No BOM / no non-ASCII inside a compiled command. The 59997 exec endpoint hands the
 *    body to `powershell -Command`, which does NOT strip a leading U+FEFF: the first
 *    statement becomes the unknown token `?$ErrorActionPreference` and the call reports
 *    failure. Chinese text inside the body is also mangled whenever the service decodes
 *    the body as ANSI/GBK instead of UTF-8.
 * 2. No giant inline payloads. The prelude (12.5 KB) and wb.ps1 base64 (34 KB) used to be
 *    concatenated into every command, blowing past the Windows command line budget
 *    (8191 chars through cmd.exe). They are downloaded once and dot-sourced instead.
 */

let cachedPreludeUrl = "";
let cachedBaseRoot = "";
let cachedAssets = {};

/** Windows command line is 8191 chars via cmd.exe; keep a safety margin. */
export const MAX_COMMAND_LENGTH = 7000;

/** Where the shared helper prelude is cached on the sandbox machine. */
const PRELUDE_CACHE_PATH = "$env:USERPROFILE\\Downloads\\wb-prelude.ps1";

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

/** True when the string is pure ASCII (no BOM, no CJK, no smart quotes). */
export function isAsciiOnly(text) {
  return !/[^\x00-\x7F]/.test(String(text ?? ""));
}

export function getDefaultParamsForTemplate(template, savedValues = {}) {
  const values = {};
  const params = Array.isArray(template.params) ? template.params : [];
  for (const param of params) {
    if (savedValues[param.key] !== undefined) {
      values[param.key] = savedValues[param.key];
    } else if (param.default !== undefined) {
      values[param.key] = param.default;
    } else if (param.type === "select" && Array.isArray(param.options) && param.options.length > 0) {
      const first = param.options[0];
      values[param.key] = typeof first === "object" ? first.value : first;
    } else if (param.type === "number") {
      values[param.key] = param.min !== undefined ? param.min : 0;
    } else if (param.type === "switch") {
      values[param.key] = false;
    } else {
      values[param.key] = "";
    }
  }
  return values;
}

/**
 * Short ASCII preamble that makes sure the shared helper prelude exists locally,
 * then dot-sources it. ~250 chars instead of the old 12.5 KB inline dump.
 */
export function buildPreludePreamble() {
  if (!cachedPreludeUrl) return "";
  const url = cachedPreludeUrl;
  return (
    "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" +
    '$P="' + PRELUDE_CACHE_PATH + '";' +
    "if(!(Test-Path -LiteralPath $P)){iwr '" + url + "' -OutFile $P -UseBasicParsing};" +
    "if(!(Test-Path -LiteralPath $P)){throw 'prelude unavailable: " + url + "'};" +
    ". $P;"
  );
}

export function compileTemplateCommand(template, rawValues = {}, { includePrelude = true } = {}) {
  const params = Array.isArray(template.params) ? template.params : [];
  const paramMap = new Map(params.map((p) => [p.key, p]));
  const values = getDefaultParamsForTemplate(template, rawValues);

  // Validate declared parameters up front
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

  // 1) {{url:relative/path}} -> absolute CDN URL resolved against the loaded asset root
  const withUrls = rawCommand.replace(/\{\{\s*url\s*:\s*([^}]+?)\s*\}\}/g, (_, relPath) => {
    if (!cachedBaseRoot) {
      throw new Error("资源根地址尚未初始化，无法解析 {{url:" + relPath + "}}");
    }
    return new URL(String(relPath).trim(), cachedBaseRoot).toString();
  });

  // 2) {{b64:key}} -> UTF-8 base64 decoded inside PowerShell, so CJK input stays ASCII on the wire
  const withB64 = withUrls.replace(/\{\{\s*b64\s*:\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (_, key) => {
    const val = values[key] !== undefined ? values[key] : "";
    return "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encodeUtf8Base64(val) + "'))";
  });

  // 3) {{b64asset:name}} -> small embedded assets only (kept for backward compatibility)
  const withAssets = withB64.replace(/\{\{\s*b64asset\s*:\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (_, assetKey) => {
    const assetContent = cachedAssets[assetKey];
    if (!assetContent) {
      throw new Error("未找到内嵌资源: " + assetKey);
    }
    if (assetContent.length > 1500) {
      throw new Error(
        "内嵌资源过大 (" + assetContent.length + " 字符): " + assetKey +
        "，请改用 {{url:scripts/xxx}} 让沙箱侧下载，避免命令超长"
      );
    }
    return "'" + encodeUtf8Base64(assetContent) + "'";
  });

  // 4) {{ps:key}} / {{num:key}} / {{raw:key}} / {{key}}
  const compiled = withAssets.replace(/\{\{\s*(?:(ps|num|raw)\s*:\s*)?([a-zA-Z0-9_-]+)\s*\}\}/g, (_, mode, key) => {
    const paramDef = paramMap.get(key);
    const val = values[key] !== undefined ? values[key] : "";
    const effectiveMode = mode || (paramDef && paramDef.quote === "ps" ? "ps" : paramDef && paramDef.type === "number" ? "num" : "raw");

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
    return String(val ?? "");
  });

  const finalCommand = template.usePrelude && includePrelude
    ? buildPreludePreamble() + compiled
    : compiled;

  assertCommandExecutable(template, finalCommand);
  return finalCommand;
}

/**
 * Rejects payloads that cannot survive the sandbox exec path, with an actionable message
 * instead of a silent `CommandNotFoundException` on the machine.
 */
export function assertCommandExecutable(template, command) {
  const label = (template && (template.title || template.id)) || "command";
  const text = String(command ?? "");

  const bad = text.match(/[^\x00-\x7F]/);
  if (bad) {
    const idx = bad.index;
    const ctx = text.slice(Math.max(0, idx - 24), idx + 24);
    throw new Error(
      `模板「${label}」编译后含非 ASCII 字符，沙箱侧会乱码或报 CommandNotFoundException。` +
      `请把命令文案改为英文；中文输入请用 {{b64:参数名}} 传参。片段: ...${ctx}...`
    );
  }

  if (text.length > MAX_COMMAND_LENGTH) {
    throw new Error(
      `模板「${label}」编译后 ${text.length} 字符，超过安全上限 ${MAX_COMMAND_LENGTH}。` +
      `请改为下载脚本后执行（{{url:scripts/xxx}}），不要把大段内容内联进命令。`
    );
  }
}

export function shouldRequireConfirm(template, rawValues = {}) {
  if (!template) return false;
  const values = getDefaultParamsForTemplate(template, rawValues);
  if (template.confirmWhen && typeof template.confirmWhen === "object") {
    for (const [k, triggerValues] of Object.entries(template.confirmWhen)) {
      const list = Array.isArray(triggerValues) ? triggerValues.map(String) : [String(triggerValues)];
      if (list.includes(String(values[k]))) {
        return true;
      }
    }
    return false;
  }
  return Boolean(template.confirm);
}

export async function fetchJsonResource(url, bustCache = false) {
  const target = new URL(url, window.location.href);
  if (bustCache) {
    target.searchParams.set("_t", String(Date.now()));
  }
  const res = await fetch(target.toString(), {
    cache: bustCache ? "no-store" : "default"
  });
  if (!res.ok) {
    throw new Error(`加载配置文件失败 (${res.status}): ${target.pathname}`);
  }
  return res.json();
}

export async function fetchTextResource(url, bustCache = false) {
  const target = new URL(url, window.location.href);
  if (bustCache) {
    target.searchParams.set("_t", String(Date.now()));
  }
  const res = await fetch(target.toString(), {
    cache: bustCache ? "no-store" : "default"
  });
  if (!res.ok) {
    throw new Error(`加载脚本资源失败 (${res.status}): ${target.pathname}`);
  }
  return res.text();
}

export async function loadTemplateCatalog(baseRootUrl, { bustCache = false, customTemplates = [] } = {}) {
  const manifestUrl = new URL("templates/manifest.json", baseRootUrl).toString();
  const manifest = await fetchJsonResource(manifestUrl, bustCache);
  const groups = Array.isArray(manifest.groups) ? manifest.groups : [];

  // Remember the asset root so {{url:...}} resolves against the same CDN/version
  cachedBaseRoot = baseRootUrl;

  if (manifest.prelude) {
    cachedPreludeUrl = new URL(manifest.prelude, manifestUrl).toString();
  }

  if (manifest.assets && typeof manifest.assets === "object") {
    const entries = await Promise.all(
      Object.entries(manifest.assets).map(async ([k, relPath]) => {
        const assetUrl = new URL(relPath, manifestUrl).toString();
        const text = await fetchTextResource(assetUrl, bustCache);
        return [k, text];
      })
    );
    cachedAssets = Object.fromEntries(entries);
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
      return {
        ...group,
        templates
      };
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
      description: "浏览器本地保存的自定义模板，可一键导出为 JSON 提交至仓库",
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

  const allTemplates = groups.flatMap((g) => g.templates);
  return {
    groups,
    allTemplates
  };
}
