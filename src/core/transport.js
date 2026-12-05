/**
 * Decoupled Transport & Environment Diagnostics Engine
 *
 * Key compatibility guarantees:
 * 1. Initiates `fetch()` synchronously inside user click handlers (no pre-await, no native `window.confirm`),
 *    preserving trusted user activation in Chrome Local Network Access (LNA) and avoiding WebView modal suppression.
 * 2. Sends clean CORS Simple Requests (`POST` + `Content-Type: text/plain`) without injecting `targetAddressSpace`
 *    on raw IP literals (`127.0.0.1` / `10.0.2.2`), ensuring 100% compatibility with both MuMu's Android Chromium/WebView
 *    and modern Desktop Chrome/Edge.
 */

export function detectEnvironmentId(endpointsConfig, ua = navigator.userAgent || "") {
  const envs = (endpointsConfig && endpointsConfig.environments) || [];
  if (!envs.length) return "custom";

  // Check Android / MuMu first since Android UAs sometimes also contain Linux/X11 tokens
  const mumuEnv = envs.find((e) => e.id === "mumu-emulator");
  if (mumuEnv && /Android|MuMu|Adr/i.test(ua)) {
    return mumuEnv.id;
  }

  for (const env of envs) {
    if (env.matchUserAgent) {
      try {
        if (new RegExp(env.matchUserAgent, "i").test(ua)) {
          return env.id;
        }
      } catch (_) {}
    }
  }
  return envs[0].id;
}

export function normalizeBaseUrl(rawInput) {
  let value = String(rawInput || "").trim();
  if (!value) {
    throw new Error("请填写本地服务接口地址（如 http://127.0.0.1:59997）");
  }
  if (!/^https?:\/\//i.test(value)) {
    value = "http://" + value;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    throw new Error("接口地址格式无效: " + rawInput);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("接口地址仅支持 HTTP 或 HTTPS 协议");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return parsed.origin + cleanPath;
}

export function resolveActiveEndpoint(endpointsConfig, storeState) {
  const envs = (endpointsConfig && endpointsConfig.environments) || [];
  const envId = storeState.selectedEnvId || detectEnvironmentId(endpointsConfig);
  if (envId === "custom") {
    return {
      id: "custom",
      name: "自定义地址",
      badge: "Custom",
      baseUrl: storeState.customBaseUrl || "http://127.0.0.1:59997"
    };
  }
  const matched = envs.find((e) => e.id === envId) || envs[0];
  if (!matched) {
    return {
      id: "custom",
      name: "默认地址",
      badge: "127.0.0.1",
      baseUrl: "http://127.0.0.1:59997"
    };
  }
  return matched;
}

export function inspectBrowserContext(baseUrl) {
  let isCrossOriginIframe = false;
  try {
    isCrossOriginIframe = window.self !== window.top;
  } catch (_) {
    isCrossOriginIframe = true;
  }

  let hostname = "";
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch (_) {}

  const isLoopback =
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname.startsWith("127.");
  const permissionName = isLoopback ? "loopback-network" : "local-network";

  let policyAllowed = null;
  try {
    const policy = document.permissionsPolicy || document.featurePolicy;
    if (policy && typeof policy.allowsFeature === "function") {
      policyAllowed = policy.allowsFeature(permissionName);
    }
  } catch (_) {}

  const ua = navigator.userAgent || "";
  const isAndroidLike = /Android|MuMu|Adr/i.test(ua);

  let envMismatchHint = null;
  if (isAndroidLike && isLoopback) {
    envMismatchHint = {
      targetEnvId: "mumu-emulator",
      message: "检测到当前为安卓 / MuMu 环境：127.0.0.1 指向模拟器自身而非云机宿主机，建议切换至 MuMu · 10.0.2.2。"
    };
  } else if (!isAndroidLike && hostname === "10.0.2.2") {
    envMismatchHint = {
      targetEnvId: "local-pc",
      message: "检测到当前为桌面浏览器环境：10.0.2.2 仅在模拟器内有效，云机本机浏览器建议切换至 127.0.0.1。"
    };
  }

  return {
    origin: window.location.origin,
    secureContext: Boolean(window.isSecureContext),
    isCrossOriginIframe,
    isLoopback,
    hostname,
    permissionName,
    policyAllowed,
    isAndroidLike,
    envMismatchHint
  };
}

function buildRequestTarget(baseUrl, apiDef, payloadText) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const path = apiDef.path.startsWith("/") ? apiDef.path : "/" + apiDef.path;
  const url = new URL(normalizedBase + path);

  if (apiDef.query && typeof apiDef.query === "object") {
    for (const [k, v] of Object.entries(apiDef.query)) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const method = (apiDef.method || "POST").toUpperCase();
  const headers = { ...(apiDef.headers || { "Content-Type": "text/plain" }) };

  let body;
  if (method !== "GET" && method !== "HEAD") {
    if (apiDef.bodyMode === "json") {
      body = typeof payloadText === "string" ? JSON.stringify({ command: payloadText }) : JSON.stringify(payloadText);
    } else if (apiDef.bodyMode !== "none") {
      body = String(payloadText ?? "");
    }
  }

  return {
    url: url.toString(),
    init: {
      method,
      mode: "cors",
      headers,
      body
    }
  };
}

function parseResponsePayload(rawText, apiDef) {
  const responseSpec = (apiDef && apiDef.response) || { type: "json" };
  if (responseSpec.type !== "json") {
    return {
      isJson: false,
      outputText: rawText,
      meta: null,
      rawJson: null
    };
  }

  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === "object") {
      const outFields = responseSpec.outputFields || ["body", "stdout", "output"];
      const metaFields = responseSpec.metaFields || ["ret", "exitCode", "code"];

      let outputText = null;
      for (const field of outFields) {
        if (parsed[field] !== undefined && parsed[field] !== null) {
          outputText = typeof parsed[field] === "string"
            ? parsed[field]
            : JSON.stringify(parsed[field], null, 2);
          break;
        }
      }
      if (outputText === null) {
        outputText = JSON.stringify(parsed, null, 2);
      }

      let meta = null;
      for (const mField of metaFields) {
        if (parsed[mField] !== undefined && parsed[mField] !== null) {
          meta = parsed[mField];
          break;
        }
      }

      return {
        isJson: true,
        outputText,
        meta,
        rawJson: parsed
      };
    }
  } catch (_) {
    // Fallback to raw text when endpoint returns plain error text
  }

  return {
    isJson: false,
    outputText: rawText,
    meta: null,
    rawJson: null
  };
}

export function diagnoseNetworkError(error, baseUrl) {
  const ctx = inspectBrowserContext(baseUrl);
  const tips = [];

  if (error && error.name === "AbortError") {
    tips.push("请求超时已中止：命令可能仍在后台阻塞运行（例如等待交互输入），或目标端口未响应。");
  } else {
    if (ctx.envMismatchHint) {
      tips.push("【环境地址疑似选反】" + ctx.envMismatchHint.message);
    }
    if (ctx.isCrossOriginIframe && ctx.policyAllowed === false) {
      tips.push(
        `【外层 iframe 权限拦截】当前页面嵌套在跨源 iframe（Origin: ${ctx.origin}）中，外层网站未授权 Permissions-Policy(${ctx.permissionName})。请点击上方「独立窗口打开」或直接通过 GitHub Pages 链接访问！`
      );
    }
    if (window.location.protocol === "https:" && baseUrl.startsWith("http://") && !ctx.isLoopback) {
      tips.push(
        "若浏览器控制台提示 Mixed Content（混合内容拦截）或本地网络访问弹窗，请在地址栏左侧「网站设置」中允许「本地网络访问 / 不安全内容」。"
      );
    }
    tips.push(`请确认云机 59997 服务正在监听 0.0.0.0:59997，且返回了 Access-Control-Allow-Origin 响应头。`);
  }

  return {
    context: ctx,
    tips
  };
}

/**
 * Synchronously starts `fetch()` so user gesture activation stays intact,
 * then returns a promise resolving to a structured execution record.
 */
export function executeCommandSyncStart({
  baseUrl,
  apiId,
  apiDef,
  command,
  title = "自由命令",
  envLabel = "",
  timeoutMs = 30000
}) {
  if (!apiDef) {
    return Promise.reject(new Error(`未找到接口配置: ${apiId}`));
  }

  let built;
  try {
    built = buildRequestTarget(baseUrl, apiDef, command);
  } catch (err) {
    return Promise.reject(err);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(2000, Number(timeoutMs) || 30000));
  const startedAt = performance.now();
  const timestamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });

  // CRITICAL: Start fetch synchronously before any `await`
  const fetchPromise = fetch(built.url, {
    ...built.init,
    signal: controller.signal
  });

  return (async () => {
    try {
      const response = await fetchPromise;
      const rawText = await response.text();
      const durationMs = Math.round(performance.now() - startedAt);
      const parsed = parseResponsePayload(rawText, apiDef);

      let exitCode = null;
      if (parsed.meta !== null && typeof parsed.meta === "object") {
        if ("exit_code" in parsed.meta) exitCode = parsed.meta.exit_code;
        else if ("code" in parsed.meta) exitCode = parsed.meta.code;
        else if ("exitCode" in parsed.meta) exitCode = parsed.meta.exitCode;
      } else if (typeof parsed.meta === "number") {
        exitCode = parsed.meta;
      }

      const ok = response.ok && (exitCode === null || exitCode === 0);

      return {
        id: "run_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        ok,
        httpStatus: response.status,
        exitCode,
        durationMs,
        timestamp,
        title,
        apiId,
        apiLabel: apiDef.shortLabel || apiId,
        envLabel,
        baseUrl,
        requestUrl: built.url,
        command,
        outputText: parsed.outputText,
        meta: parsed.meta,
        rawText,
        rawJson: parsed.rawJson,
        isJson: parsed.isJson,
        diagnostics: null
      };
    } catch (error) {
      const durationMs = Math.round(performance.now() - startedAt);
      const diagnostics = diagnoseNetworkError(error, baseUrl);
      return {
        id: "run_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        ok: false,
        httpStatus: 0,
        exitCode: null,
        durationMs,
        timestamp,
        title,
        apiId,
        apiLabel: apiDef.shortLabel || apiId,
        envLabel,
        baseUrl,
        requestUrl: built.url,
        command,
        outputText: `${error.name || "Error"}: ${error.message || "网络请求失败"}`,
        meta: null,
        rawText: "",
        rawJson: null,
        isJson: false,
        diagnostics
      };
    } finally {
      clearTimeout(timer);
    }
  })();
}
