/**
 * Declarative Template Engine
 *
 * Loads modular JSON template packs (`templates/manifest.json` -> `templates/*.json`),
 * merges user-created local templates, validates parameter forms, and safely compiles
 * PowerShell / CMD command strings (`{{ps:var}}`, `{{num:var}}`, `{{var}}`).
 */

export function escapePowerShellSingleQuoted(value) {
  const str = String(value ?? "");
  return "'" + str.replace(/'/g, "''") + "'";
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

let cachedPreludeText = "";
let cachedAssets = {};

function encodeUtf8Base64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ""));
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

export function compileTemplateCommand(template, rawValues = {}, { includePrelude = false } = {}) {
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

  const rawCommand = String(template.command || "");

  // Interpolate {{b64asset:name}} and {{mode:key}} / {{key}}
  const withAssets = rawCommand.replace(/\{\{\s*b64asset\s*:\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (_, assetKey) => {
    const assetContent = cachedAssets[assetKey];
    if (!assetContent) {
      return "''";
    }
    if (!includePrelude) {
      return `'<Base64 Asset: ${assetKey} (${assetContent.length} chars)>'`;
    }
    return "'" + encodeUtf8Base64(assetContent) + "'";
  });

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

  if (includePrelude && template.usePrelude && cachedPreludeText) {
    return cachedPreludeText + "\n\n# === Template Command ===\n" + compiled;
  }
  return compiled;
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

  if (manifest.prelude) {
    const preludeUrl = new URL(manifest.prelude, manifestUrl).toString();
    cachedPreludeText = await fetchTextResource(preludeUrl, bustCache);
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
