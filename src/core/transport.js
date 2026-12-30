/**
 * Dual-Backend Transport Layer
 *
 * 1. Own Web Bridge Agent Server (`wb_server.py`, default :18999):
 *    - Full REST API (files, editor, apps, processes, clipboard) + SSE streaming exec with live kill
 *    - Works same-origin when opened directly at http://127.0.0.1:18999/ or http://10.0.2.2:18999/
 *      (100% eliminates MuMu Mixed-Content, CORS, LNA, and iframe issues!)
 * 2. Legacy TaskManager (`59997` `/v1/taskmanager/exec`):
 *    - Kept for one-click bootstrapping of `wb_server.py` and standalone fallback execution
 *    - Uses clean synchronous-start CORS Simple Request (no targetAddressSpace on raw IPs)
 */

export function isLikelyMuMu(ua = navigator.userAgent || "") {
  if (/Android|MuMu|Adr/i.test(ua)) return true;
  // MuMu / Android browsers in "Desktop mode" often report "X11; Linux x86_64" with touch support
  const hasTouch = typeof navigator !== "undefined" && navigator.maxTouchPoints > 0;
  if (hasTouch && /Linux/i.test(ua) && !/Windows NT/i.test(ua)) return true;
  return false;
}

export function detectDefaultUrls(endpointsConfig) {
  const agentPort = (endpointsConfig && endpointsConfig.defaultAgentPort) || 18999;
  const tmPort = (endpointsConfig && endpointsConfig.defaultTaskManagerPort) || 59997;

  const host = (location.hostname || "").toLowerCase();
  const isLocalHost =
    host === "localhost" ||
    host === "127.0.0.1" ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^100\./.test(host);

  const mumu = isLikelyMuMu();
  const preferredIp = isLocalHost ? location.hostname : mumu ? "10.0.2.2" : "127.0.0.1";

  return {
    // If opened directly from wb_server.py (same origin), reuse exact origin!
    agentBaseUrl: isLocalHost && location.port ? location.origin : `http://${preferredIp}:${agentPort}`,
    tmBaseUrl: `http://${preferredIp}:${tmPort}`,
    isMuMu: mumu
  };
}

export function normalizeBaseUrl(rawInput) {
  let value = String(rawInput || "").trim();
  if (!value) {
    throw new Error("请填写服务端地址（如 http://127.0.0.1:18999）");
  }
  if (!/^https?:\/\//i.test(value)) {
    value = "http://" + value;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    throw new Error("地址格式无效: " + rawInput);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅支持 HTTP 或 HTTPS 协议");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function isTailscaleHost(hostname = "") {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(h) || h.endsWith(".ts.net");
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

  const isLoopback = hostname === "localhost" || hostname === "::1" || hostname.startsWith("127.");
  const permissionName = isLoopback ? "loopback-network" : "local-network";

  let policyAllowed = null;
  try {
    const policy = document.permissionsPolicy || document.featurePolicy;
    if (policy && typeof policy.allowsFeature === "function") {
      policyAllowed = policy.allowsFeature(permissionName);
    }
  } catch (_) {}

  const mumu = isLikelyMuMu();
  const isTailscale = isTailscaleHost(hostname);
  let envMismatchHint = null;
  if (!isTailscale) {
    if (mumu && isLoopback) {
      envMismatchHint = {
        targetHost: "10.0.2.2",
        message: "检测到当前为 MuMu / 安卓环境：127.0.0.1 指向模拟器自身，建议切换至 10.0.2.2。"
      };
    } else if (!mumu && hostname === "10.0.2.2") {
      envMismatchHint = {
        targetHost: "127.0.0.1",
        message: "检测到当前为桌面浏览器：10.0.2.2 仅在 MuMu 内有效，本机浏览器建议切换至 127.0.0.1。"
      };
    }
  }

  return {
    origin: window.location.origin,
    protocol: window.location.protocol,
    isCrossOriginIframe,
    isLoopback,
    isTailscale,
    hostname,
    permissionName,
    policyAllowed,
    isMuMu: mumu,
    envMismatchHint
  };
}

function buildAgentHeaders(token, extra = {}) {
  const h = { ...extra };
  if (token && String(token).trim()) {
    h["X-WB-Token"] = String(token).trim();
  }
  return h;
}

// ── Own Web Bridge Agent Server (:18999) API ──────────────────────────────

export async function checkAgentHealth(baseUrl, token = "", timeoutMs = 3000) {
  const base = normalizeBaseUrl(baseUrl);
  const started = performance.now();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(base + "/api/health", {
      method: "GET",
      mode: "cors",
      cache: "no-store",
      headers: buildAgentHeaders(token),
      signal: ctrl ? ctrl.signal : undefined
    });
    const data = await res.json();
    const latencyMs = Math.round(performance.now() - started);
    if (!res.ok || !data.ok) {
      return {
        status: "fail",
        online: false,
        info: null,
        latencyMs,
        message: data.error || `HTTP ${res.status}`
      };
    }
    return {
      status: "ok",
      online: true,
      info: data,
      latencyMs,
      message: `在线 ${latencyMs}ms · v${data.version}`
    };
  } catch (err) {
    return {
      status: "fail",
      online: false,
      info: null,
      latencyMs: Math.round(performance.now() - started),
      message: err && err.name === "AbortError" ? "连接超时" : "未启动 / 不可达"
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function autoProbeAgentUrls(candidates, token = "") {
  for (const url of candidates) {
    const res = await checkAgentHealth(url, token, 1800);
    if (res.online) {
      return { url, health: res };
    }
  }
  return null;
}

export async function agentGet(baseUrl, token, apiPath, params = {}) {
  const base = normalizeBaseUrl(baseUrl);
  const url = new URL(base + apiPath);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url.toString(), {
    method: "GET",
    mode: "cors",
    cache: "no-store",
    headers: buildAgentHeaders(token)
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export async function agentPost(baseUrl, token, apiPath, bodyObj = {}) {
  const base = normalizeBaseUrl(baseUrl);
  const res = await fetch(base + apiPath, {
    method: "POST",
    mode: "cors",
    headers: buildAgentHeaders(token, { "Content-Type": "application/json" }),
    body: JSON.stringify(bodyObj)
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export function getAgentDownloadUrl(baseUrl, token, filePath) {
  const base = normalizeBaseUrl(baseUrl);
  const url = new URL(base + "/api/fs/download");
  url.searchParams.set("path", filePath);
  if (token && token.trim()) url.searchParams.set("token", token.trim());
  return url.toString();
}

export async function fetchTailscaleStatus(baseUrl, token = "") {
  return agentGet(baseUrl, token, "/api/tailscale/status");
}

export async function openAgentFirewall(baseUrl, token = "", port = 18999) {
  return agentPost(baseUrl, token, "/api/tailscale/firewall", { port });
}

export async function logoutTailscale(baseUrl, token = "") {
  return agentPost(baseUrl, token, "/api/tailscale/logout", {});
}

export async function tailscaleUp(baseUrl, token = "", opts = {}) {
  return agentPost(baseUrl, token, "/api/tailscale/up", opts);
}

export async function tailscaleDown(baseUrl, token = "") {
  return agentPost(baseUrl, token, "/api/tailscale/down", {});
}

export async function tailscalePing(baseUrl, token = "", target = "", count = 3) {
  return agentPost(baseUrl, token, "/api/tailscale/ping", { target, count });
}

export async function tailscaleNetcheck(baseUrl, token = "") {
  return agentPost(baseUrl, token, "/api/tailscale/netcheck", {});
}

/**
 * Subscribe to real-time SSE file tailing (`GET /api/fs/tail/stream`) for arbitrarily large log files.
 */
export function subscribeFileTailStream({
  baseUrl,
  token = "",
  path,
  lines = 120,
  q = "",
  onInit,
  onChunk,
  onInfo,
  onError
}) {
  const base = normalizeBaseUrl(baseUrl);
  const url = new URL(base + "/api/fs/tail/stream");
  url.searchParams.set("path", String(path || ""));
  url.searchParams.set("lines", String(lines || 120));
  if (q && String(q).trim()) url.searchParams.set("q", String(q).trim());

  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  let closed = false;

  (async () => {
    try {
      const headers = {};
      if (token && token.trim()) headers["X-WB-Token"] = token.trim();
      const res = await fetch(url.toString(), {
        method: "GET",
        mode: "cors",
        cache: "no-store",
        headers,
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }
      if (!res.body) throw new Error("浏览器不支持流式响应体");
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const rawEvt = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evtName = "message";
          let dataStr = "";
          for (const ln of rawEvt.split(/\r?\n/)) {
            if (ln.startsWith("event:")) evtName = ln.slice(6).trim();
            else if (ln.startsWith("data:")) dataStr += ln.slice(5).trim();
          }
          if (!dataStr) continue;
          let payload;
          try { payload = JSON.parse(dataStr); } catch (_) { continue; }
          if (evtName === "init" && typeof onInit === "function") onInit(payload);
          else if (evtName === "chunk" && typeof onChunk === "function") onChunk(payload);
          else if (evtName === "info" && typeof onInfo === "function") onInfo(payload);
        }
      }
    } catch (err) {
      if (!closed && typeof onError === "function") onError(err);
    }
  })();

  return {
    close() {
      closed = true;
      try {
        if (ctrl) ctrl.abort();
      } catch (_) {}
    }
  };
}

/**
 * Subscribe to the multiplexed Flight-Recorder SSE stream (`GET /api/logs/stream-all`)
 * that simultaneously streams ALL monitored logs over a single connection and emits remote archival `ack` events.
 */
export function subscribeMultiLogStream({
  baseUrl,
  token = "",
  initLines = 80,
  pollMs = 400,
  onInit,
  onDelta,
  onAck,
  onInfo,
  onError
}) {
  const base = normalizeBaseUrl(baseUrl);
  const url = new URL(base + "/api/logs/stream-all");
  url.searchParams.set("initLines", String(initLines || 80));
  url.searchParams.set("pollMs", String(pollMs || 400));

  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  let closed = false;

  (async () => {
    try {
      const headers = {};
      if (token && token.trim()) headers["X-WB-Token"] = token.trim();
      const res = await fetch(url.toString(), {
        method: "GET",
        mode: "cors",
        cache: "no-store",
        headers,
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }
      if (!res.body) throw new Error("浏览器不支持流式响应体");
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const rawEvt = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evtName = "message";
          let dataStr = "";
          for (const ln of rawEvt.split(/\r?\n/)) {
            if (ln.startsWith("event:")) evtName = ln.slice(6).trim();
            else if (ln.startsWith("data:")) dataStr += ln.slice(5).trim();
          }
          if (!dataStr) continue;
          let payload;
          try {
            payload = JSON.parse(dataStr);
          } catch (_) {
            continue;
          }
          if (evtName === "init" && typeof onInit === "function") onInit(payload);
          else if (evtName === "delta" && typeof onDelta === "function") onDelta(payload);
          else if (evtName === "ack" && typeof onAck === "function") onAck(payload);
          else if (evtName === "info" && typeof onInfo === "function") onInfo(payload);
        }
      }
      if (!closed && typeof onError === "function") {
        onError(new Error("后端流已结束（沙箱可能已断开）"));
      }
    } catch (err) {
      if (!closed && typeof onError === "function") onError(err);
    }
  })();

  return {
    close() {
      closed = true;
      try {
        if (ctrl) ctrl.abort();
      } catch (_) {}
    }
  };
}

export async function upgradeAgentServer(baseUrl, token = "", { repoBaseUrl = "", port, nextToken } = {}) {
  return agentPost(baseUrl, token, "/api/server/upgrade", {
    baseUrl: repoBaseUrl,
    port,
    token: nextToken
  });
}

export async function fetchServerState(baseUrl, token = "") {
  return agentGet(baseUrl, token, "/api/state");
}

export async function saveServerState(baseUrl, token = "", statePatch = {}, replace = false) {
  return agentPost(baseUrl, token, "/api/state", { state: statePatch, replace });
}

export function attachAgentJobStream({ baseUrl, token = "", jobId, title = "后台任务", onChunk }) {
  const base = normalizeBaseUrl(baseUrl);
  const url = `${base}/api/jobs/stream?id=${encodeURIComponent(jobId)}`;
  const startedAt = performance.now();
  const timestamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });

  const fetchPromise = fetch(url, {
    method: "GET",
    mode: "cors",
    cache: "no-store",
    headers: buildAgentHeaders(token)
  });

  return {
    taskId: jobId,
    promise: (async () => {
      let fullOutput = "";
      let exitCode = null;
      let ok = false;
      try {
        const res = await fetchPromise;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let buffer = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf("\n\n")) !== -1) {
              const raw = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              let evt = "message";
              let dataStr = "";
              for (const line of raw.split(/\r?\n/)) {
                if (line.startsWith("event:")) evt = line.slice(6).trim();
                else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
              }
              if (!dataStr) continue;
              let payload;
              try { payload = JSON.parse(dataStr); } catch (_) { continue; }
              if (evt === "chunk" && payload.text) {
                fullOutput += payload.text;
                if (typeof onChunk === "function") onChunk(payload.text, fullOutput);
              } else if (evt === "done") {
                exitCode = payload.exitCode;
                ok = Boolean(payload.ok);
              }
            }
          }
        }
        return {
          id: jobId,
          backend: "agent",
          ok: ok || exitCode === 0,
          httpStatus: 200,
          exitCode,
          durationMs: Math.round(performance.now() - startedAt),
          timestamp,
          title: `后台任务 · ${title}`,
          apiLabel: "WebOS · Job",
          baseUrl: base,
          cwd: "",
          command: `[attach job ${jobId}]`,
          outputText: fullOutput,
          rawText: fullOutput,
          rawJson: null,
          isJson: false,
          diagnostics: null
        };
      } catch (err) {
        return {
          id: jobId,
          backend: "agent",
          ok: false,
          httpStatus: 0,
          exitCode: null,
          durationMs: Math.round(performance.now() - startedAt),
          timestamp,
          title: `后台任务 · ${title}`,
          apiLabel: "WebOS · Job",
          baseUrl: base,
          cwd: "",
          command: `[attach job ${jobId}]`,
          outputText: `${err.name || "Error"}: ${err.message}`,
          rawText: "",
          rawJson: null,
          isJson: false,
          diagnostics: null
        };
      }
    })()
  };
}

export async function killAgentTask(baseUrl, token, taskId) {
  try {
    return await agentPost(baseUrl, token, "/api/exec/kill", { taskId });
  } catch (_) {
    return { ok: false };
  }
}

export async function fetchIgnitionStatus(baseUrl, token) {
  return agentGet(baseUrl, token, "/api/ignition/status");
}

export async function startIgnition(baseUrl, token, payload = {}) {
  return agentPost(baseUrl, token, "/api/ignition/start", payload);
}

export async function retryIgnition(baseUrl, token, stageId = "") {
  return agentPost(baseUrl, token, "/api/ignition/retry", { stageId });
}

export async function stopIgnition(baseUrl, token) {
  return agentPost(baseUrl, token, "/api/ignition/stop", {});
}

export function deriveKeeperUrl(agentBaseUrl, keeperPort = 18998) {
  try {
    const u = new URL(normalizeBaseUrl(agentBaseUrl || "http://127.0.0.1:18999"));
    return `${u.protocol}//${u.hostname}:${keeperPort}`;
  } catch (_) {
    return `http://127.0.0.1:${keeperPort}`;
  }
}

export async function checkKeeperStatus(agentBaseUrl, token = "", keeperPort = 18998, timeoutMs = 1800) {
  const kBase = deriveKeeperUrl(agentBaseUrl, keeperPort);
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(kBase + "/api/keeper/status", {
      method: "GET",
      mode: "cors",
      cache: "no-store",
      headers: buildAgentHeaders(token),
      signal: controller ? controller.signal : undefined
    });
    if (!res.ok) return { online: false, baseUrl: kBase, info: null };
    const info = await res.json();
    return { online: Boolean(info && info.ok), baseUrl: kBase, info };
  } catch (_) {
    return { online: false, baseUrl: kBase, info: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function callKeeperAction(agentBaseUrl, token = "", action = "restart", body = {}, keeperPort = 18998) {
  const kBase = deriveKeeperUrl(agentBaseUrl, keeperPort);
  const res = await fetch(`${kBase}/api/keeper/${action}`, {
    method: "POST",
    mode: "cors",
    headers: buildAgentHeaders(token, { "Content-Type": "application/json" }),
    body: JSON.stringify(body || {})
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok && data.ok !== true) {
    throw new Error(data.error || `Keeper HTTP ${res.status}`);
  }
  return data;
}

/**
 * Subscribe to the persistent backend Multi-Stage Ignition SSE stream (/api/ignition/stream).
 * Returns a handle with `close()` so the view can safely detach and re-attach across refreshes.
 */
export function subscribeIgnitionStream({
  baseUrl,
  token = "",
  onSnapshot,
  onStage,
  onLog,
  onDone,
  onError
}) {
  const base = normalizeBaseUrl(baseUrl);
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let closed = false;

  (async () => {
    try {
      const res = await fetch(base + "/api/ignition/stream", {
        method: "GET",
        mode: "cors",
        cache: "no-store",
        headers: buildAgentHeaders(token),
        signal: controller ? controller.signal : undefined
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!res.body || typeof res.body.getReader !== "function") {
        const snap = await fetchIgnitionStatus(base, token);
        if (typeof onSnapshot === "function") onSnapshot(snap);
        if (typeof onDone === "function") onDone(snap);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!raw.trim() || raw.trim().startsWith(":")) continue;
          let evt = "message";
          let dataStr = "";
          for (const line of raw.split(/\r?\n/)) {
            if (line.startsWith("event:")) evt = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          let payload;
          try {
            payload = JSON.parse(dataStr);
          } catch (_) {
            continue;
          }
          if (evt === "snapshot" && typeof onSnapshot === "function") onSnapshot(payload);
          else if (evt === "stage" && typeof onStage === "function") onStage(payload);
          else if (evt === "log" && typeof onLog === "function") onLog(payload);
          else if (evt === "done" && typeof onDone === "function") onDone(payload);
        }
      }
    } catch (err) {
      if (!closed && err && err.name !== "AbortError" && typeof onError === "function") {
        onError(err);
      }
    }
  })();

  return {
    close() {
      closed = true;
      if (controller) {
        try {
          controller.abort();
        } catch (_) {}
      }
    }
  };
}

/**
 * Streaming SSE execution via own wb_server.py (/api/exec/stream).
 * Starts fetch synchronously on the user click stack.
 */
export function executeAgentStreamSyncStart({
  baseUrl,
  token = "",
  command,
  shell = "ps",
  cwd = "",
  title = "命令执行",
  timeoutSec = 300,
  onStart,
  onChunk
}) {
  const base = normalizeBaseUrl(baseUrl);
  const taskId = "ag_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  const timestamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const startedAt = performance.now();

  const fetchPromise = fetch(base + "/api/exec/stream", {
    method: "POST",
    mode: "cors",
    headers: buildAgentHeaders(token, { "Content-Type": "application/json" }),
    body: JSON.stringify({ taskId, command, shell, cwd, timeoutSec })
  });

  return {
    taskId,
    promise: (async () => {
      let fullOutput = "";
      let exitCode = null;
      let ok = false;
      try {
        const res = await fetchPromise;
        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`HTTP ${res.status}: ${errText}`);
        }

        // Streaming SSE reader (falls back gracefully if body.getReader is missing on very old WebView)
        if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let buffer = "";

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let sepIdx;
            while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
              const rawEvent = buffer.slice(0, sepIdx);
              buffer = buffer.slice(sepIdx + 2);
              let evtName = "message";
              let dataLine = "";
              for (const line of rawEvent.split(/\r?\n/)) {
                if (line.startsWith("event:")) evtName = line.slice(6).trim();
                else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
              }
              if (!dataLine) continue;
              let payload;
              try {
                payload = JSON.parse(dataLine);
              } catch (_) {
                continue;
              }
              if (evtName === "start" && typeof onStart === "function") {
                onStart(payload);
              } else if (evtName === "chunk" && payload.text) {
                fullOutput += payload.text;
                if (typeof onChunk === "function") onChunk(payload.text, fullOutput);
              } else if (evtName === "done") {
                exitCode = payload.exitCode;
                ok = Boolean(payload.ok);
              }
            }
          }
        } else {
          // Fallback for very old browsers without ReadableStream
          const allText = await res.text();
          for (const block of allText.split("\n\n")) {
            const m = block.match(/event:\s*(\w+)[\r\n]+data:\s*(.+)/);
            if (!m) continue;
            const payload = JSON.parse(m[2]);
            if (m[1] === "chunk" && payload.text) fullOutput += payload.text;
            if (m[1] === "done") {
              exitCode = payload.exitCode;
              ok = Boolean(payload.ok);
            }
          }
        }

        return {
          id: taskId,
          backend: "agent",
          ok: ok || exitCode === 0,
          httpStatus: 200,
          exitCode,
          durationMs: Math.round(performance.now() - startedAt),
          timestamp,
          title,
          apiLabel: shell === "cmd" ? "Agent · CMD" : "Agent · PS",
          baseUrl: base,
          cwd,
          command,
          outputText: fullOutput,
          rawText: fullOutput,
          rawJson: null,
          isJson: false,
          diagnostics: null
        };
      } catch (error) {
        return {
          id: taskId,
          backend: "agent",
          ok: false,
          httpStatus: 0,
          exitCode: null,
          durationMs: Math.round(performance.now() - startedAt),
          timestamp,
          title,
          apiLabel: shell === "cmd" ? "Agent · CMD" : "Agent · PS",
          baseUrl: base,
          cwd,
          command,
          outputText: `${error.name || "Error"}: ${error.message || "无法连接到自有服务端"}`,
          rawText: "",
          rawJson: null,
          isJson: false,
          diagnostics: diagnoseNetworkError(error, base, "agent")
        };
      }
    })()
  };
}

/**
 * Multi-threaded software deployment stream via own wb_server.py (POST /api/deploy/run).
 * Runs Python ThreadPoolExecutor (parallel downloads, installs, post-configs, launches).
 */
export function executeAgentDeployStreamSyncStart({
  baseUrl,
  token = "",
  mode = "direct",
  mirror = "https://gh-proxy.com/",
  concurrency = 4,
  autoLaunch = true,
  items = [],
  profile = {},
  title = "多线程装机部署",
  onStart,
  onChunk
}) {
  const base = normalizeBaseUrl(baseUrl);
  const taskId = "dep_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  const timestamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const startedAt = performance.now();

  const fetchPromise = fetch(base + "/api/deploy/run", {
    method: "POST",
    mode: "cors",
    headers: buildAgentHeaders(token, { "Content-Type": "application/json" }),
    body: JSON.stringify({ taskId, mode, mirror, concurrency, autoLaunch, items, profile })
  });

  return {
    taskId,
    promise: (async () => {
      let fullOutput = "";
      let exitCode = null;
      let ok = false;
      try {
        const res = await fetchPromise;
        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`HTTP ${res.status}: ${errText}`);
        }
        if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let buffer = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let sepIdx;
            while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
              const rawEvent = buffer.slice(0, sepIdx);
              buffer = buffer.slice(sepIdx + 2);
              let evtName = "message";
              let dataLine = "";
              for (const line of rawEvent.split(/\r?\n/)) {
                if (line.startsWith("event:")) evtName = line.slice(6).trim();
                else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
              }
              if (!dataLine) continue;
              let payload;
              try { payload = JSON.parse(dataLine); } catch (_) { continue; }
              if (evtName === "start" && typeof onStart === "function") onStart(payload);
              else if (evtName === "chunk" && payload.text) {
                fullOutput += payload.text;
                if (typeof onChunk === "function") onChunk(payload.text, fullOutput);
              } else if (evtName === "done") {
                exitCode = payload.exitCode;
                ok = Boolean(payload.ok);
              }
            }
          }
        } else {
          fullOutput = await res.text();
          exitCode = 0;
          ok = true;
        }
        return {
          id: taskId,
          backend: "agent",
          ok: ok || exitCode === 0,
          httpStatus: 200,
          exitCode,
          durationMs: Math.round(performance.now() - startedAt),
          timestamp,
          title,
          apiLabel: `Agent · 多线程(${concurrency})`,
          baseUrl: base,
          cwd: "",
          command: `[deploy ${mode} x${concurrency}] ` + items.map((x) => x.name || x.id).join(", "),
          outputText: fullOutput,
          rawText: fullOutput,
          rawJson: null,
          isJson: false,
          diagnostics: null
        };
      } catch (error) {
        return {
          id: taskId,
          backend: "agent",
          ok: false,
          httpStatus: 0,
          exitCode: null,
          durationMs: Math.round(performance.now() - startedAt),
          timestamp,
          title,
          apiLabel: `Agent · 多线程(${concurrency})`,
          baseUrl: base,
          cwd: "",
          command: `[deploy ${mode}] ` + items.map((x) => x.name || x.id).join(", "),
          outputText: `${error.name || "Error"}: ${error.message || "部署请求失败"}`,
          rawText: "",
          rawJson: null,
          isJson: false,
          diagnostics: diagnoseNetworkError(error, base, "agent")
        };
      }
    })()
  };
}

// ── Legacy TaskManager (:59997) Client ────────────────────────────────────

export function diagnoseNetworkError(error, baseUrl, backendType = "agent") {
  const ctx = inspectBrowserContext(baseUrl);
  const tips = [];

  if (error && error.name === "AbortError") {
    tips.push("请求超时已中止：命令耗时过长或目标服务未响应。");
  } else {
    if (backendType === "agent") {
      tips.push(
        `自有服务端 (${baseUrl}) 未启动或网络不可达。你可以切到左侧「🔧 59997 通道」一键部署并启动自有服务端，或在目标机器手动运行 python server/wb_server.py。`
      );
    }
    if (ctx.envMismatchHint) {
      tips.push("【环境地址疑似选反】" + ctx.envMismatchHint.message);
    }
    if (ctx.isCrossOriginIframe && ctx.policyAllowed === false) {
      tips.push(
        `【Web Maker iframe 拦截】当前页面在跨源 iframe (${ctx.origin}) 中运行，浏览器拦截了 ${ctx.permissionName}。启动自有服务端后，请直接用浏览器打开 http://127.0.0.1:18999/（云机）或 http://10.0.2.2:18999/（MuMu）彻底绕开 iframe 与跨域限制！`
      );
    }
    if (ctx.protocol === "https:" && baseUrl.startsWith("http://") && !ctx.isLoopback) {
      tips.push(
        "【HTTPS → HTTP 混合内容拦截（MuMu 常见原因）】HTTPS 网页请求 http://10.0.2.2 会被新版浏览器拦截。最稳妥的解法：先在云机启动自有服务端，然后在 MuMu 浏览器直接访问 http://10.0.2.2:18999/（同源 HTTP，零拦截）。"
      );
    }
  }

  return { context: ctx, tips };
}

export function executeTaskManagerSyncStart({
  baseUrl,
  shell = "ps",
  command,
  title = "59997 执行",
  timeoutMs = 120000
}) {
  const base = normalizeBaseUrl(baseUrl);
  const url = `${base}/v1/taskmanager/exec?shell=${encodeURIComponent(shell)}&output=json`;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), Math.max(3000, Number(timeoutMs) || 120000)) : null;
  const startedAt = performance.now();
  const timestamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const taskId = "tm_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);

  // Clean CORS Simple Request, started synchronously inside click handler
  const fetchPromise = fetch(url, {
    method: "POST",
    mode: "cors",
    headers: { "Content-Type": "text/plain" },
    body: String(command ?? ""),
    signal: ctrl ? ctrl.signal : undefined
  });

  return {
    taskId,
    promise: (async () => {
      try {
        const res = await fetchPromise;
        const rawText = await res.text();
        const durationMs = Math.round(performance.now() - startedAt);
        let outputText = rawText;
        let rawJson = null;
        let exitCode = null;
        let isJson = false;

        try {
          const parsed = JSON.parse(rawText);
          if (parsed && typeof parsed === "object") {
            isJson = true;
            rawJson = parsed;
            if (parsed.body !== undefined && parsed.body !== null) {
              outputText = typeof parsed.body === "string" ? parsed.body : JSON.stringify(parsed.body, null, 2);
            } else {
              outputText = JSON.stringify(parsed, null, 2);
            }
            if (parsed.ret && typeof parsed.ret === "object") {
              if ("exit_code" in parsed.ret) exitCode = parsed.ret.exit_code;
              else if ("code" in parsed.ret) exitCode = parsed.ret.code;
            } else if (typeof parsed.ret === "number") {
              exitCode = parsed.ret;
            }
          }
        } catch (_) {}

        const ok = res.ok && (exitCode === null || exitCode === 0);
        return {
          id: taskId,
          backend: "taskmanager",
          ok,
          httpStatus: res.status,
          exitCode,
          durationMs,
          timestamp,
          title,
          apiLabel: shell === "cmd" ? "59997 · CMD" : "59997 · PS",
          baseUrl: base,
          cwd: "",
          command,
          outputText,
          rawText,
          rawJson,
          isJson,
          diagnostics: null
        };
      } catch (error) {
        return {
          id: taskId,
          backend: "taskmanager",
          ok: false,
          httpStatus: 0,
          exitCode: null,
          durationMs: Math.round(performance.now() - startedAt),
          timestamp,
          title,
          apiLabel: shell === "cmd" ? "59997 · CMD" : "59997 · PS",
          baseUrl: base,
          cwd: "",
          command,
          outputText: `${error.name || "Error"}: ${error.message || "59997 请求失败"}`,
          rawText: "",
          rawJson: null,
          isJson: false,
          diagnostics: diagnoseNetworkError(error, base, "taskmanager")
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    })()
  };
}
