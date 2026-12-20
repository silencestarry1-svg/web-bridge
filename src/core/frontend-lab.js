/**
 * Pure-Frontend Lab (no backend required)
 *
 * Templates with `"api": "frontend"` run 100% inside the browser:
 *  - never call :18999 (wb_server) or :59997 (TaskManager)
 *  - useful when the workbench is opened in a sandbox / static preview where
 *    the backend is unreachable, but the user still wants to try things out
 *    (e.g. browser-side protocol handler attempts, env report, URI compose).
 *
 * Template shape:
 *   {
 *     "id": "fe-...",
 *     "api": "frontend",
 *     "frontend": { "action": "protocol-trigger" | "protocol-batch" | "env-report" | "uri-compose" | "clipboard" | "download-log" },
 *     "command": "browser.protocolTrigger(uri={{uri}}, method={{method}})",   // human-readable pseudo code
 *     "params": [...]
 *   }
 */

import { copyTextSafe } from "../ui/dom.js";

export function isFrontendTemplate(tpl) {
  return Boolean(tpl && (tpl.api === "frontend" || tpl.api === "browser"));
}

function rawValues(tpl, values) {
  const out = {};
  const params = Array.isArray(tpl && tpl.params) ? tpl.params : [];
  for (const p of params) {
    if (values && values[p.key] !== undefined) {
      out[p.key] = values[p.key];
    } else if (p.default !== undefined) {
      out[p.key] = p.default;
    } else if (p.type === "switch") {
      out[p.key] = false;
    } else if (p.type === "number") {
      out[p.key] = p.min !== undefined ? p.min : 0;
    } else {
      out[p.key] = "";
    }
  }
  if (values && typeof values === "object") {
    for (const [k, v] of Object.entries(values)) {
      if (out[k] === undefined) out[k] = v;
    }
  }
  return out;
}

/** Human-readable preview: substitute placeholders with raw parameter values (no PS escaping). */
export function previewFrontendTemplate(tpl, values = {}) {
  const vals = rawValues(tpl, values);
  const text = String((tpl && tpl.command) || "");
  return text.replace(/\{\{\s*(?:(?:ps|num|raw|b64)\s*:\s*)?([a-zA-Z0-9_-]+)\s*\}\}/g, (_, key) => {
    const v = vals[key];
    if (typeof v === "boolean") return v ? "true" : "false";
    if (Array.isArray(v)) return v.join(", ");
    return v === undefined || v === null ? "" : String(v);
  });
}

function stamp() {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function createFocusWatcher() {
  let blurCount = 0;
  let inputBlurCount = 0;
  let lostHasFocus = false;
  let hidden = false;
  let pagehide = false;
  const probeInput = document.createElement("input");
  probeInput.type = "text";
  probeInput.setAttribute("aria-hidden", "true");
  probeInput.tabIndex = -1;
  probeInput.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none";
  document.body.appendChild(probeInput);
  try {
    probeInput.focus({ preventScroll: true });
  } catch (_) {
    try { probeInput.focus(); } catch (__) {}
  }
  const onInputBlur = () => { inputBlurCount += 1; };
  const onBlur = () => { blurCount += 1; };
  const onVis = () => { if (document.visibilityState === "hidden") hidden = true; };
  const onPagehide = () => { pagehide = true; };
  probeInput.addEventListener("blur", onInputBlur);
  window.addEventListener("blur", onBlur);
  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("pagehide", onPagehide);
  const pollTimer = setInterval(() => {
    try {
      if (!document.hasFocus()) lostHasFocus = true;
    } catch (_) {}
  }, 80);
  return {
    snapshot() {
      let focused = true;
      try {
        focused = document.hasFocus();
      } catch (_) {}
      return { blurCount, inputBlurCount, lostHasFocus, hidden, pagehide, focused };
    },
    stop() {
      clearInterval(pollTimer);
      probeInput.removeEventListener("blur", onInputBlur);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pagehide", onPagehide);
      try { probeInput.remove(); } catch (_) {}
    }
  };
}

const PAGE_NAV_SCHEMES_RE = /^(?:https?|file|res|mhtml|javascript|data|blob|about):/i;

function triggerUri(uri, method) {
  const info = { method, popup: "", note: "", error: "" };
  try {
    if (method === "open-stage0" || uri === "?mode=mini") {
      const targetUrl = location.origin + location.pathname + "?mode=mini#protocol";
      window.open(targetUrl, "_blank");
      info.popup = "stage0-opened";
      info.note = "已在新标签打开 Stage 0 完整纯前端协议实验室: " + targetUrl;
      return info;
    }
    if (method === "a-smart" || method === "a-self") {
      if (PAGE_NAV_SCHEMES_RE.test(uri)) {
        const frame = document.createElement("iframe");
        frame.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;border:0;pointer-events:none";
        frame.src = uri;
        document.body.appendChild(frame);
        setTimeout(() => { try { frame.remove(); } catch (_) {} }, 3000);
        info.popup = "guarded-iframe";
        info.note = "该协议可能触发页面跳转或 URLBlocklist 拦截页，已自动改走隐藏 iframe 保护工具页";
      } else {
        const a = document.createElement("a");
        a.href = uri;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { try { a.remove(); } catch (_) {} }, 1000);
        info.popup = "top-anchor";
        info.note = "智能顶层直触（<a click>）：真实弹系统确认框、不弹新标签、不离开当前页";
      }
    } else if (method === "same-tab") {
      info.note = "已设置 location.href（页面可能跳转/离开工作台）";
      window.location.href = uri;
    } else if (method === "iframe") {
      const frame = document.createElement("iframe");
      frame.style.display = "none";
      frame.setAttribute("aria-hidden", "true");
      frame.src = uri;
      document.body.appendChild(frame);
      setTimeout(() => {
        try {
          frame.remove();
        } catch (_) {}
      }, 4000);
      info.note = "已写入隐藏 iframe（现代 Chrome/Edge 会静默拦截子框架外部协议）";
    } else {
      let win = null;
      try {
        win = window.open(uri, "_blank");
      } catch (e) {
        info.error = String((e && e.message) || e);
      }
      info.popup = win ? "opened" : "blocked-or-handled";
      if (win) {
        setTimeout(() => {
          try { if (win && !win.closed) win.close(); } catch (_) {}
          try { window.focus(); } catch (_) {}
        }, 650);
      }
      info.note = win
        ? "已 window.open 新标签页（650ms 后自动关闭空白页并切回）"
        : "window.open 返回 null：被弹窗拦截，或浏览器直接交给了外部协议处理器";
    }
  } catch (e) {
    info.error = String((e && e.message) || e);
  }
  return info;
}

function normalizeUri(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  // A bare scheme like "ms-msdt" or "mailto" -> add the colon
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(s)) s += ":";
  }
  return s;
}

async function probeBackend(url) {
  const started = performance.now();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 1500) : null;
  try {
    const res = await fetch(url, {
      method: "GET",
      mode: "cors",
      cache: "no-store",
      signal: ctrl ? ctrl.signal : undefined
    });
    return { url, ok: res.ok, status: res.status, ms: Math.round(performance.now() - started), error: "" };
  } catch (e) {
    const msg = e && e.name === "AbortError" ? "timeout" : (e && e.message) || "unreachable";
    return { url, ok: false, status: 0, ms: Math.round(performance.now() - started), error: msg };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function actionEnvReport(vals, ctx) {
  const lines = [];
  lines.push(`[${stamp()}] 浏览器环境 / 离线能力自检（纯前端，不依赖后端）`);
  lines.push("");
  lines.push("--- 页面上下文 ---");
  lines.push(`href        : ${location.href}`);
  lines.push(`origin      : ${location.origin}`);
  lines.push(`protocol    : ${location.protocol}`);
  lines.push(`host        : ${location.host || "(空)"}`);
  let inIframe = false;
  try {
    inIframe = window.self !== window.top;
  } catch (_) {
    inIframe = true;
  }
  lines.push(`inIframe    : ${inIframe ? "是（跨源 iframe 可能拦截 local-network / 剪贴板）" : "否"}`);
  lines.push(`hasFocus    : ${typeof document.hasFocus === "function" ? document.hasFocus() : "unknown"}`);
  lines.push(`visibility  : ${document.visibilityState}`);
  lines.push(`online      : ${navigator.onLine}`);
  lines.push("");
  lines.push("--- 浏览器 ---");
  lines.push(`userAgent   : ${navigator.userAgent}`);
  lines.push(`platform    : ${navigator.platform || "(空)"}`);
  lines.push(`language    : ${navigator.language}`);
  lines.push(`screen      : ${screen.width}x${screen.height} @${window.devicePixelRatio || 1}x`);
  lines.push(`viewport    : ${window.innerWidth}x${window.innerHeight}`);
  if (navigator.userAgentData && navigator.userAgentData.platform) {
    lines.push(`uaData      : platform=${navigator.userAgentData.platform} mobile=${navigator.userAgentData.mobile}`);
  }
  lines.push("");
  lines.push("--- 前端能力 ---");
  lines.push(`clipboard.writeText : ${Boolean(navigator.clipboard && navigator.clipboard.writeText)}`);
  lines.push(`clipboard.readText  : ${Boolean(navigator.clipboard && navigator.clipboard.readText)}`);
  lines.push(`registerProtocolHandler : ${typeof navigator.registerProtocolHandler === "function"}`);
  lines.push(`localStorage        : ${(() => { try { localStorage.setItem("__wb_fe__", "1"); localStorage.removeItem("__wb_fe__"); return true; } catch (_) { return false; } })()}`);
  lines.push(`Blob/download       : ${typeof Blob === "function" && typeof URL.createObjectURL === "function"}`);
  lines.push(`AbortController     : ${typeof AbortController !== "undefined"}`);
  lines.push("");
  lines.push("--- 后端连通性探测（1.5s 超时；失败可能是未启动或跨域被拦截） ---");
  const targets = [`${location.origin}/api/health`, "http://127.0.0.1:18999/api/health", "http://127.0.0.1:18998/api/keeper/status"];
  for (const url of targets) {
    const r = await probeBackend(url);
    lines.push(`${r.ok ? "✅" : "❌"} ${url} -> ${r.ok ? `HTTP ${r.status}` : r.error || `HTTP ${r.status}`} (${r.ms}ms)`);
  }
  lines.push("");
  lines.push("结论：即使上面全部 ❌，本页所有「纯前端」卡片仍可在浏览器内直接执行。");
  return { ok: true, outputText: lines.join("\n") };
}

async function actionProtocolTrigger(vals, ctx) {
  const uri = normalizeUri(vals.uri);
  const method = String(vals.method || "new-tab");
  const waitMs = Math.max(300, Math.min(15000, Number(vals.waitMs) || 2500));
  const lines = [];
  lines.push(`[${stamp()}] 纯前端协议触发尝试（不经过后端 ShellExecuteW）`);
  lines.push(`URI     : ${uri || "(空)"}`);
  lines.push(`方式    : ${method}   观察窗口: ${waitMs}ms`);
  if (!uri) {
    lines.push("❌ 未填写 URI");
    return { ok: false, outputText: lines.join("\n") };
  }
  if (method === "same-tab") {
    lines.push("⚠️ same-tab 会直接跳转当前页面，若浏览器调起外部协议，工作台页面可能离开；结果已写入本地历史。");
  }
  const watcher = createFocusWatcher();
  const before = watcher.snapshot();
  const info = triggerUri(uri, method);
  ctx.onLog(lines.concat([`触发结果: popup=${info.popup || "-"} note=${info.note || "-"}${info.error ? " error=" + info.error : ""}`]).join("\n"));
  await sleep(waitMs);
  const after = watcher.snapshot();
  watcher.stop();
  lines.push("");
  lines.push(`触发返回: popup=${info.popup || "-"}${info.error ? " error=" + info.error : ""}`);
  if (info.note) lines.push(`说明    : ${info.note}`);
  lines.push(`焦点变化: winBlur ${before.blurCount}->${after.blurCount}；inputBlur ${before.inputBlurCount}->${after.inputBlurCount}；lostFocus=${after.lostHasFocus ? "是" : "否"}；hidden=${after.hidden ? "是" : "否"}；pagehide=${after.pagehide ? "是" : "否"}`);
  let verdict;
  if (info.popup === "stage0-opened") {
    verdict = "已打开 Stage 0 完整协议实验室";
  } else if (after.pagehide || after.hidden) {
    verdict = "✅ 页面被隐藏/卸载：浏览器已将该 URI 交给外部协议处理器";
  } else if (after.blurCount > before.blurCount || after.inputBlurCount > before.inputBlurCount || after.lostHasFocus) {
    verdict = "✅ 检测到失焦/焦点被抢占：已弹出「打开外部应用?」确认框或拉起外部应用";
  } else if (info.popup === "opened") {
    verdict = "仅创建了新标签页，页面未失焦：可能停在新标签内或未注册处理器";
  } else {
    verdict = "未观察到焦点变化：可能被浏览器/策略拦截，或该协议未注册处理器";
  }
  lines.push(`判断    : ${verdict}`);
  lines.push("");
  lines.push("提示：浏览器侧触发与后端 ShellExecuteW 的差异在于浏览器会先弹「打开 xx?」确认，且受弹窗/协议策略限制。");
  return { ok: true, outputText: lines.join("\n") };
}

function parseSchemeList(text) {
  return String(text || "")
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"));
}

function buildBatchLauncherHtml(list, method, intervalMs) {
  const data = JSON.stringify(list).replace(/</g, "\\u003c");
  const m = JSON.stringify(method);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Web Bridge 批量协议启动器</title>
<style>
  body{margin:0;background:#0f172a;color:#e2e8f0;font:13px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:14px}
  h1{font-size:15px;margin:0 0 6px}
  .note{font-size:12px;color:#94a3b8;margin-bottom:10px}
  .row{display:flex;align-items:center;gap:8px;padding:7px 9px;border:1px solid #1e293b;border-radius:8px;margin-bottom:6px;background:#111c33}
  .idx{color:#64748b;width:34px;flex:none}
  .uri{flex:1;font-family:Consolas,ui-monospace,monospace;font-size:12px;word-break:break-all}
  .st{font-size:11.5px;color:#94a3b8;min-width:110px;flex:none}
  button{height:27px;padding:0 10px;border-radius:6px;border:1px solid #334155;background:#2563eb;color:#fff;font-size:12px;font-weight:600;cursor:pointer}
  button:disabled{opacity:.5;cursor:not-allowed}
  .top{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px}
  .top button{background:#1e293b;border-color:#334155}
</style></head><body>
<h1>🧪 批量协议启动器</h1>
<div class="note">浏览器规定一次点击只能拉起一次外部协议（脚本里 await 之后的 window.open 会被弹窗拦截），所以这里每条协议一个按钮：每次点击都是独立用户手势，逐条触发、逐条记录。<br>方式：${method} · 每条观察 ${intervalMs}ms</div>
<div class="top"><button id="copy">📋 复制全部结果</button><span id="sum" class="note" style="margin:0;align-self:center"></span></div>
<div id="list"></div>
<pre id="out" style="white-space:pre-wrap;font-family:Consolas,ui-monospace,monospace;font-size:12px;color:#cbd5e1;margin-top:10px"></pre>
<script>
(function(){
  var LIST = ${data};
  var METHOD = ${m};
  var WAIT = ${intervalMs};
  var results = LIST.map(function(){ return null; });
  function trigger(uri, method){
    var info = { method: method, popup: "", note: "", error: "" };
    try {
      if (method === "same-tab") { info.note = "location.href"; window.location.href = uri; }
      else if (method === "iframe") {
        var f = document.createElement("iframe"); f.style.display = "none"; f.src = uri;
        document.body.appendChild(f); setTimeout(function(){ try{f.remove();}catch(_){} }, 4000);
        info.note = "hidden iframe";
      } else {
        var w = null;
        try { w = window.open(uri, "_blank"); } catch(e){ info.error = String((e && e.message) || e); }
        info.popup = w ? "opened" : "blocked-or-handled";
        if (w) { try { w.opener = null; } catch(_){} }
        info.note = w ? "new tab" : "null(blocked-or-handled)";
      }
    } catch(e){ info.error = String((e && e.message) || e); }
    return info;
  }
  var blurCount = 0, pagehide = false;
  window.addEventListener("blur", function(){ blurCount++; });
  window.addEventListener("pagehide", function(){ pagehide = true; });
  function snap(){ return { blur: blurCount, hidden: document.visibilityState === "hidden", pagehide: pagehide, focused: (function(){ try { return document.hasFocus(); } catch(_) { return true; } })() }; }
  function esc(s){ return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }
  var listEl = document.getElementById("list");
  var outEl = document.getElementById("out");
  var sumEl = document.getElementById("sum");
  function renderRows(){
    var html = "";
    for (var i = 0; i < LIST.length; i++) {
      var r = results[i];
      var st = r ? (r.tag + " " + r.detail) : "待触发";
      html += '<div class="row"><span class="idx">' + (i + 1) + "/" + LIST.length + '</span><span class="uri">' + esc(LIST[i]) + '</span><span class="st" id="st' + i + '">' + esc(st) + '</span><button data-i="' + i + '">▶ 触发</button></div>';
    }
    listEl.innerHTML = html;
    Array.prototype.forEach.call(listEl.querySelectorAll("button[data-i]"), function(btn){
      btn.onclick = function(){ run(parseInt(btn.getAttribute("data-i"), 10)); };
    });
  }
  function updateSummary(){
    var done = results.filter(function(r){ return !!r; }).length;
    var hit = results.filter(function(r){ return r && r.tag.indexOf("调起") >= 0; }).length;
    sumEl.textContent = "已触发 " + done + "/" + LIST.length + "，疑似调起 " + hit;
  }
  function rebuildOut(){
    var lines = [];
    for (var i = 0; i < LIST.length; i++) {
      var r = results[i];
      lines.push("[" + (i + 1) + "/" + LIST.length + "] " + (r ? r.tag + "  " + LIST[i] + "  " + r.detail : "待触发  " + LIST[i]));
    }
    outEl.textContent = lines.join("\\n");
  }
  async function run(i){
    if (results[i]) return;
    var btn = listEl.querySelector('button[data-i="' + i + '"]');
    if (btn) btn.disabled = true;
    var stEl = document.getElementById("st" + i);
    if (stEl) stEl.textContent = "观察中…";
    var before = snap();
    var info = trigger(LIST[i], METHOD);
    await new Promise(function(res){ setTimeout(res, WAIT); });
    var after = snap();
    var blurDelta = after.blur - before.blur;
    var tag = "无反应";
    if (after.pagehide || after.hidden) tag = "页面隐藏/卸载(疑似已调起)";
    else if (blurDelta > 0) tag = "失焦(疑似弹框/调起)";
    else if (info.popup === "opened") tag = "仅新标签页";
    else if (info.error) tag = "异常:" + info.error;
    var detail = "(popup=" + (info.popup || "-") + " blur+" + blurDelta + ")";
    results[i] = { tag: tag, detail: detail };
    if (stEl) stEl.textContent = tag + " " + detail;
    if (btn) btn.disabled = false;
    rebuildOut(); updateSummary();
  }
  document.getElementById("copy").onclick = function(){
    var text = outEl.textContent;
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(function(){});
  };
  renderRows(); rebuildOut(); updateSummary();
})();
<\/script></body></html>`;
}

async function actionProtocolBatch(vals, ctx) {
  const list = parseSchemeList(vals.schemes).map(normalizeUri).filter(Boolean);
  const method = String(vals.method || "new-tab");
  const intervalMs = Math.max(300, Math.min(10000, Number(vals.intervalMs) || 1500));
  const lines = [];
  lines.push(`[${stamp()}] 纯前端协议批量试探（共 ${list.length} 项，方式 ${method}，每条观察 ${intervalMs}ms）`);
  if (!list.length) {
    lines.push("❌ 列表为空");
    return { ok: false, outputText: lines.join("\n") };
  }
  // Browsers allow only ONE external-protocol launch per user gesture: window.open()
  // after an await loses transient activation and is silently blocked, which is why
  // the old scripted loop only ever triggered the first item. Open a launcher window
  // once (this call is still inside the click gesture), then each item has its own
  // button so every trigger gets a fresh gesture.
  let win = null;
  try {
    win = window.open("", "wb_proto_batch_launcher", "width=600,height=700");
  } catch (e) {
    lines.push(`❌ 打开批量启动器窗口异常: ${(e && e.message) || e}`);
  }
  if (!win) {
    lines.push("❌ 批量启动器窗口被弹窗拦截。请允许本站弹出窗口后重试，或改用「单条协议触发」逐条发送。");
    return { ok: false, outputText: lines.join("\n") };
  }
  try {
    win.document.open();
    win.document.write(buildBatchLauncherHtml(list, method, intervalMs));
    win.document.close();
    lines.push("✅ 已打开批量启动器窗口：每条协议一个「触发」按钮，点一次发一条（每次点击都是独立用户手势，不会被拦截）。");
    lines.push("注：结果基于页面失焦/可见性变化推断，最终以肉眼观察到的弹框或外部应用为准。");
  } catch (e) {
    lines.push(`❌ 写入启动器窗口失败: ${(e && e.message) || e}`);
    return { ok: false, outputText: lines.join("\n") };
  }
  return { ok: true, outputText: lines.join("\n") };
}

async function actionUriCompose(vals, ctx) {
  const scheme = String(vals.scheme || "").trim();
  const payload = String(vals.payload || "");
  const doEncode = Boolean(vals.encode);
  const doCopy = vals.copy === undefined ? true : Boolean(vals.copy);
  const doOpen = Boolean(vals.open);
  let base = scheme;
  if (base && !base.endsWith(":") && !base.includes("://")) base += ":";
  const body = doEncode ? encodeURIComponent(payload) : payload;
  const uri = base + body;
  const lines = [];
  lines.push(`[${stamp()}] URI 组装`);
  lines.push(`scheme  : ${scheme || "(空)"}`);
  lines.push(`payload : ${payload || "(空)"}${doEncode ? "（已 URL 编码）" : "（原样拼接）"}`);
  lines.push(`URI     : ${uri}`);
  if (doCopy) {
    const ok = await copyTextSafe(uri);
    lines.push(`复制到剪贴板: ${ok ? "✅ 成功" : "❌ 失败（需手动选中复制）"}`);
  }
  if (doOpen) {
    if (!uri) {
      lines.push("❌ URI 为空，未打开");
    } else {
      const watcher = createFocusWatcher();
      const before = watcher.snapshot();
      const info = triggerUri(uri, String(vals.method || "new-tab"));
      await sleep(Math.max(500, Math.min(10000, Number(vals.waitMs) || 2000)));
      const after = watcher.snapshot();
      watcher.stop();
      lines.push(`window.open 触发: popup=${info.popup || "-"}${info.error ? " error=" + info.error : ""}`);
      lines.push(`焦点变化: blur ${before.blurCount} -> ${after.blurCount}；hidden=${after.hidden ? "是" : "否"}`);
    }
  }
  return { ok: Boolean(uri), outputText: lines.join("\n") };
}

async function actionClipboard(vals) {
  const text = String(vals.text || "");
  const lines = [];
  lines.push(`[${stamp()}] 纯前端剪贴板测试`);
  lines.push(`待写入长度: ${text.length} 字符`);
  const ok = await copyTextSafe(text);
  lines.push(`写入剪贴板: ${ok ? "✅ 成功" : "❌ 失败（浏览器未授权或被 iframe 策略拦截）"}`);
  if (ok && navigator.clipboard && typeof navigator.clipboard.readText === "function") {
    try {
      const back = await navigator.clipboard.readText();
      lines.push(`回读校验  : ${back === text ? "✅ 一致" : "⚠️ 不一致（可能读取到旧内容或被拒绝）"}，回读长度 ${back.length}`);
    } catch (e) {
      lines.push(`回读校验  : ⚠️ 读取被拒绝（${(e && e.message) || e}），写入本身已成功`);
    }
  }
  lines.push("");
  lines.push("--- 写入内容 ---");
  lines.push(text);
  return { ok, outputText: lines.join("\n") };
}

async function actionDownloadLog(vals) {
  const filename = String(vals.filename || "wb-frontend-lab.txt").replace(/[\\/:*?"<>|]+/g, "_");
  const content = String(vals.content || "");
  const lines = [];
  lines.push(`[${stamp()}] 导出前端测试记录`);
  lines.push(`文件名: ${filename}  大小: ${new Blob([content]).size} 字节`);
  try {
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        a.remove();
        URL.revokeObjectURL(url);
      } catch (_) {}
    }, 2000);
    lines.push("✅ 已触发浏览器下载（纯前端 Blob，不经过后端）");
  } catch (e) {
    lines.push(`❌ 下载失败: ${(e && e.message) || e}`);
    return { ok: false, outputText: lines.join("\n") };
  }
  return { ok: true, outputText: lines.join("\n") };
}

const ACTIONS = {
  "env-report": actionEnvReport,
  "protocol-trigger": actionProtocolTrigger,
  "protocol-batch": actionProtocolBatch,
  "uri-compose": actionUriCompose,
  clipboard: actionClipboard,
  "download-log": actionDownloadLog
};

export async function executeFrontendTemplate(tpl, values = {}, ctx = {}) {
  const action = String((tpl && tpl.frontend && tpl.frontend.action) || "").trim();
  const fn = ACTIONS[action];
  if (!fn) {
    return { ok: false, outputText: `未知的纯前端动作: ${action || "(空)"}` };
  }
  const vals = rawValues(tpl, values);
  const safeCtx = { onLog: typeof ctx.onLog === "function" ? ctx.onLog : () => {} };
  try {
    const res = await fn(vals, safeCtx);
    return { ok: Boolean(res && res.ok), outputText: String((res && res.outputText) || "") };
  } catch (e) {
    return { ok: false, outputText: `纯前端执行异常: ${(e && e.stack) || e}` };
  }
}
