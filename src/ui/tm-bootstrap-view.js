import { escapeHtml, copyTextSafe, showToast } from "./dom.js";
import { resolveAssetUrl } from "../core/template-engine.js";

/**
 * Build a compact pure-ASCII PowerShell one-liner (< 550 chars) that downloads
 * `server/start-server.ps1` with China mirror failover and launches wb_server.py.
 */
export function buildBootstrapCommand({ baseRoot, port = 18999, token = "" } = {}) {
  const safePort = Math.max(1024, Math.min(65535, Number(port) || 18999));
  const cleanRoot = String(baseRoot || "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/")
    .replace(/\/+$/, "") + "/";
  const isRemoteHttp = /^https?:\/\/(?!127\.0\.0\.1|localhost|10\.|192\.168\.|100\.)/i.test(cleanRoot);
  const primaryRoot = isRemoteHttp
    ? cleanRoot
    : "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/";

  const scriptUrls = [
    primaryRoot + "server/start-server.ps1",
    "https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1",
    "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@latest/server/start-server.ps1"
  ];

  const tokenArg = token && String(token).trim()
    ? ` -Token '${String(token).trim().replace(/'/g, "''")}'`
    : "";

  return (
    "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" +
    "$f=Join-Path $env:TEMP 'wb-start-server.ps1';Remove-Item -LiteralPath $f -Force -EA SilentlyContinue;" +
    `$us=@('${scriptUrls[0]}','${scriptUrls[1]}','${scriptUrls[2]}');` +
    "foreach($u in $us){try{& curl.exe -fsSL --ssl-no-revoke --connect-timeout 6 --max-time 12 $u -o $f 2>$null}catch{};if((Test-Path $f) -and ((gi $f).Length -gt 200)){break};try{iwr $u -OutFile $f -UseBasicParsing -TimeoutSec 12;if((Test-Path $f) -and ((gi $f).Length -gt 200)){break}}catch{}};" +
    `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -Port ${safePort} -BaseUrl '${primaryRoot}'${tokenArg}`
  );
}

export function createTmBootstrapView({
  container,
  store,
  onBootstrapViaTm,
  onUpgradeOwnServer,
  onProbeTm,
  onProbeAgent,
  onRunTmDirect
}) {
  let deployPort = 18999;
  let tmDraftShell = "ps";
  let tmDraftCmd = "$PSVersionTable.PSVersion; whoami; hostname";

  function deriveHostFromUrl(urlStr, fallback = "127.0.0.1") {
    try {
      return new URL(urlStr).hostname || fallback;
    } catch (_) {
      return fallback;
    }
  }

  function render() {
    const state = store.getState();
    const health = state.agentHealth || {};
    const tmHealth = state.tmHealth || {};
    const isRunning = Boolean(state.runningTask);
    const bootCmd = buildBootstrapCommand({
      baseRoot: state.runtime && state.runtime.baseRoot,
      port: deployPort,
      token: state.agentToken
    });
    const manualPyCmd = `python server/wb_server.py --host 0.0.0.0 --port ${deployPort}${
      state.agentToken ? ` --token ${state.agentToken}` : ""
    }`;

    const pcUrl = `http://127.0.0.1:${deployPort}/`;
    const mumuUrl = `http://10.0.2.2:${deployPort}/`;
    const curTmHost = deriveHostFromUrl(state.tmBaseUrl, "127.0.0.1");

    const tmStatusBadge = tmHealth.online
      ? `<span class="badge badge-green">🟢 59997 在线 (${tmHealth.latencyMs}ms)</span>`
      : tmHealth.status === "fail"
      ? `<span class="badge badge-red">🔴 59997 不可达 (${escapeHtml(tmHealth.message || "")})</span>`
      : `<span class="badge">⚪ 59997 未探测</span>`;

    container.innerHTML = `
      <div class="tm-layout">
        <!-- Card 1: One-click Deploy Own Backend via 59997 -->
        <div class="surface-card" style="border-color:${health.online ? "#86efac" : "#93c5fd"}">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <h3 style="margin:0">🚀 自有服务端管理 (:18999) · 告别 59997 限制</h3>
            ${
              health.online
                ? `<span class="badge badge-green">🟢 已连接 v${escapeHtml((health.info && health.info.version) || "3.0")} · PID ${escapeHtml(
                    (health.info && health.info.pid) || "-"
                  )}</span>`
                : `<span class="badge badge-red">🟠 未连接自有服务端</span>`
            }
          </div>

          <p style="margin:0 0 10px;font-size:12.5px;color:var(--text-secondary)">
            自有服务端 (<code>wb_server.py</code>) 零第三方依赖，启动后同时托管静态前端和完整桌面 API（流式终端、免 Explorer 文件浏览/在线编辑、应用启动器、进程管理、剪贴板同步）。
          </p>

          ${
            health.online && health.info
              ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;padding:10px 12px;margin-bottom:12px;font-size:12.5px;color:#065f46">
                   <div style="font-weight:700;margin-bottom:6px">✅ 当前已接入：${escapeHtml(health.info.hostname || health.info.host || "localhost")} (${escapeHtml(health.info.username || health.info.user || "-")}) · Python ${escapeHtml(health.info.pythonVersion)}${health.info.isAdmin ? " · 管理员" : ""}</div>
                   <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                     <span>同源直连入口（MuMu 推荐直接打开）：</span>
                     <a class="btn btn-success btn-xs" href="${escapeHtml(pcUrl)}" target="_blank" rel="noopener">💻 本机 ${escapeHtml(pcUrl)}</a>
                     <a class="btn btn-primary btn-xs" href="${escapeHtml(mumuUrl)}" target="_blank" rel="noopener">📱 MuMu ${escapeHtml(mumuUrl)}</a>
                     <button type="button" class="btn btn-secondary btn-xs" id="tm-copy-mumu-url">📋 复制 MuMu 地址</button>
                   </div>
                 </div>`
              : `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:10px 12px;margin-bottom:12px;font-size:12.5px;color:#1e40af">
                   <strong>💡 MuMu 模拟器最稳方案：</strong>点击下方按钮通过云机 <code>59997</code> 启动自有服务端后，直接在 MuMu 浏览器输入 <code>${escapeHtml(mumuUrl)}</code> 访问，100% 同源 HTTP，彻底绕开 HTTPS 混合内容、CORS 与 WebView 限制！
                 </div>`
          }

          <div style="display:grid;grid-template-columns:110px 1fr auto;gap:8px;align-items:end;margin-bottom:10px">
            <div class="param-field">
              <label for="tm-deploy-port">监听端口</label>
              <input type="number" id="tm-deploy-port" value="${escapeHtml(deployPort)}" min="1024" max="65535" />
            </div>
            <div class="param-field">
              <label for="tm-agent-token">访问令牌 X-WB-Token（可选，外网/Tailscale 建议设置）</label>
              <input type="text" id="tm-agent-token" value="${escapeHtml(state.agentToken || "")}" placeholder="留空表示局域网/本机免密访问" spellcheck="false" />
            </div>
            <button type="button" class="btn btn-secondary" id="tm-save-token" style="height:34px">保存令牌并重连</button>
          </div>

          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            ${
              health.online
                ? `<button type="button" class="btn btn-success" id="tm-btn-self-upgrade" ${isRunning ? "disabled" : ""}>
                     🔄 通过自有服务端 (:18999) 自更新并重启（免 59997）
                   </button>`
                : ""
            }
            <button type="button" class="btn ${health.online ? "btn-secondary" : "btn-primary"}" id="tm-btn-bootstrap" ${isRunning ? "disabled" : ""}>
              ${isRunning ? "⏳ 执行中..." : health.online ? "🔧 通过 59997 强制重装 / 救援" : "🚀 通过 59997 一键部署并启动自有服务端"}
            </button>
            <button type="button" class="btn btn-secondary btn-sm" id="tm-copy-boot">📋 复制一键部署命令</button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              id="tm-switch-global-mode"
            >
              ${state.backendMode === "agent" ? "当前主通道：自有服务（点此暂切 59997）" : "当前主通道：59997（点此切回自有服务）"}
            </button>
          </div>
        </div>

        <!-- Card 2: Manual Startup for Any Machine (No 59997 Needed) -->
        <div class="surface-card">
          <h3>💻 通用手动启动（任意 Windows / 个人电脑，无需 59997）</h3>
          <p style="margin:0 0 8px;font-size:12.5px;color:var(--text-secondary)">
            如果当前机器没有 59997 接口，只需在目标机器的 PowerShell 中粘贴下面任意一条命令启动服务端，再在顶部输入 <code>http://目标IP:${escapeHtml(deployPort)}</code> 点击「连接」即可：
          </p>

          <div style="margin-bottom:10px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
              <span style="font-size:12px;font-weight:600;color:var(--text-secondary)">方式 A：零下载一键拉取并后台启动（PowerShell）</span>
              <button type="button" class="btn btn-ghost btn-xs" id="tm-copy-ps-manual">📋 复制</button>
            </div>
            <pre class="cmd-preview-code" style="max-height:92px">${escapeHtml(bootCmd)}</pre>
          </div>

          <div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
              <span style="font-size:12px;font-weight:600;color:var(--text-secondary)">方式 B：已在本地克隆仓库，直接运行 Python 服务端</span>
              <button type="button" class="btn btn-ghost btn-xs" id="tm-copy-py-manual">📋 复制</button>
            </div>
            <pre class="cmd-preview-code" style="max-height:56px">${escapeHtml(manualPyCmd)}</pre>
          </div>
        </div>

        <!-- Card 3: Dedicated 59997 TaskManager Interactive Console -->
        <div class="surface-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <h3 style="margin:0">🔧 59997 TaskManager 独立交互窗口</h3>
            ${tmStatusBadge}
          </div>
          <p style="margin:0 0 10px;font-size:12px;color:var(--text-secondary)">
            保留原有 <code>/v1/taskmanager/exec</code> 直连通道（独立于主终端通道），即使自有服务端意外退出也可随时救援；注意 59997 仅支持纯 ASCII 命令。
          </p>

          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
            <button type="button" class="btn btn-secondary btn-xs ${curTmHost === "127.0.0.1" ? "active" : ""}" id="tm-preset-pc">本机 127.0.0.1:59997</button>
            <button type="button" class="btn btn-secondary btn-xs ${curTmHost === "10.0.2.2" ? "active" : ""}" id="tm-preset-mumu">MuMu 10.0.2.2:59997</button>
            <input type="text" id="tm-base-input" class="fs-path-input" value="${escapeHtml(state.tmBaseUrl)}" spellcheck="false" placeholder="http://127.0.0.1:59997" />
            <button type="button" class="btn btn-secondary btn-sm" id="tm-btn-ping" ${isRunning ? "disabled" : ""}>📡 探测 59997</button>
          </div>

          <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
            <select id="tm-shell-select" style="height:30px;padding:0 8px;border:1px solid var(--border-strong);border-radius:6px">
              <option value="ps" ${tmDraftShell === "ps" ? "selected" : ""}>PowerShell (shell=ps)</option>
              <option value="cmd" ${tmDraftShell === "cmd" ? "selected" : ""}>CMD (shell=cmd)</option>
            </select>
            <span style="font-size:11.5px;color:var(--text-muted)">Ctrl+Enter 直接发送到 59997，结果同步展示在右侧终端</span>
          </div>

          <textarea
            id="tm-direct-cmd"
            rows="3"
            spellcheck="false"
            style="width:100%;font-family:var(--font-mono);font-size:12.5px;padding:8px 10px;border:1px solid var(--border-strong);border-radius:6px;resize:vertical"
            placeholder="输入纯 ASCII 命令直发 59997..."
          >${escapeHtml(tmDraftCmd)}</textarea>

          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px">
            <button type="button" class="btn btn-primary btn-sm" id="tm-btn-exec-direct" ${isRunning ? "disabled" : ""}>
              ▶ 直发 59997 执行
            </button>
          </div>
        </div>
      </div>
    `;

    // Bind events
    const portInput = container.querySelector("#tm-deploy-port");
    portInput.addEventListener("change", () => {
      const p = Number(portInput.value);
      if (Number.isFinite(p) && p >= 1024 && p <= 65535) {
        deployPort = p;
        render();
      }
    });

    const tokenInput = container.querySelector("#tm-agent-token");
    container.querySelector("#tm-save-token").onclick = () => {
      const nextToken = tokenInput.value.trim();
      store.setState({ agentToken: nextToken });
      showToast("访问令牌已保存，正在重新连接...");
      onProbeAgent();
    };

    const copyMumuBtn = container.querySelector("#tm-copy-mumu-url");
    if (copyMumuBtn) {
      copyMumuBtn.onclick = async () => {
        const ok = await copyTextSafe(mumuUrl);
        showToast(ok ? `已复制 ${mumuUrl}` : "复制失败");
      };
    }

    const selfUpgBtn = container.querySelector("#tm-btn-self-upgrade");
    if (selfUpgBtn && typeof onUpgradeOwnServer === "function") {
      selfUpgBtn.onclick = () => {
        const tok = tokenInput.value.trim();
        store.setState({ agentToken: tok });
        onUpgradeOwnServer({ port: deployPort, token: tok });
      };
    }

    container.querySelector("#tm-btn-bootstrap").onclick = () => {
      const tmUrl = container.querySelector("#tm-base-input").value.trim() || state.tmBaseUrl;
      const tok = tokenInput.value.trim();
      store.setState({ tmBaseUrl: tmUrl, agentToken: tok });
      onBootstrapViaTm({ tmBaseUrl: tmUrl, port: deployPort, token: tok });
    };

    container.querySelector("#tm-copy-boot").onclick = async () => {
      const ok = await copyTextSafe(bootCmd);
      showToast(ok ? "已复制一键部署命令" : "复制失败");
    };
    container.querySelector("#tm-copy-ps-manual").onclick = async () => {
      const ok = await copyTextSafe(bootCmd);
      showToast(ok ? "已复制 PowerShell 启动命令" : "复制失败");
    };
    container.querySelector("#tm-copy-py-manual").onclick = async () => {
      const ok = await copyTextSafe(manualPyCmd);
      showToast(ok ? "已复制 Python 启动命令" : "复制失败");
    };

    container.querySelector("#tm-switch-global-mode").onclick = () => {
      const next = state.backendMode === "agent" ? "taskmanager" : "agent";
      store.setState({ backendMode: next });
      showToast(next === "agent" ? "已切换主通道为：自有服务端 (:18999)" : "已切换主通道为：59997 TaskManager");
    };

    const tmBaseInput = container.querySelector("#tm-base-input");
    container.querySelector("#tm-preset-pc").onclick = () => {
      store.setState({ tmBaseUrl: "http://127.0.0.1:59997" });
    };
    container.querySelector("#tm-preset-mumu").onclick = () => {
      store.setState({ tmBaseUrl: "http://10.0.2.2:59997" });
    };
    tmBaseInput.addEventListener("change", () => {
      const v = tmBaseInput.value.trim();
      if (v) store.setState({ tmBaseUrl: v });
    });

    container.querySelector("#tm-btn-ping").onclick = () => {
      const tmUrl = tmBaseInput.value.trim() || state.tmBaseUrl;
      store.setState({ tmBaseUrl: tmUrl });
      onProbeTm(tmUrl);
    };

    const shellSel = container.querySelector("#tm-shell-select");
    shellSel.addEventListener("change", () => {
      tmDraftShell = shellSel.value;
    });

    const cmdTa = container.querySelector("#tm-direct-cmd");
    cmdTa.addEventListener("input", () => {
      tmDraftCmd = cmdTa.value;
    });

    const fireDirect = () => {
      const tmUrl = tmBaseInput.value.trim() || state.tmBaseUrl;
      const cmd = cmdTa.value.trim();
      if (!cmd) return showToast("请输入要发送到 59997 的命令");
      store.setState({ tmBaseUrl: tmUrl });
      onRunTmDirect({
        baseUrl: tmUrl,
        shell: shellSel.value,
        command: cmd
      });
    };

    container.querySelector("#tm-btn-exec-direct").onclick = fireDirect;
    cmdTa.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        fireDirect();
      }
    });
  }

  return { render, resolveAssetUrl };
}
