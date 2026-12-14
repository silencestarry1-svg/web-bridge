import { escapeHtml, showToast } from "./dom.js";
import { inspectBrowserContext } from "../core/transport.js";

export function createTopbar({
  container,
  alertContainer,
  store,
  onProbeAgent,
  onAutoDetectAgent,
  onHotReloadTemplates,
  onForceUpdateApp
}) {
  function render() {
    const state = store.getState();
    const health = state.agentHealth || {};
    const isAgentMode = state.backendMode === "agent";
    const activeUrl = isAgentMode ? state.agentBaseUrl : state.tmBaseUrl;
    const ctx = inspectBrowserContext(activeUrl);

    const statusClass = health.online ? "ok" : "warn";
    const statusText = health.online
      ? `🟢 自有服务在线 (${health.latencyMs}ms)`
      : isAgentMode
      ? "🟠 自有服务未连接"
      : "🔧 59997 通道模式";

    const isLocalHost = activeUrl.includes("127.0.0.1");
    const isMuMuHost = activeUrl.includes("10.0.2.2");

    container.innerHTML = `
      <div class="wbd-brand">
        <div class="wbd-logo">WB</div>
        <div class="wbd-brand-name">Web Bridge 桌面</div>
      </div>

      <div class="wbd-top-center">
        <button type="button" class="wbd-pill-status ${statusClass}" id="top-btn-status" title="点击探测自有服务端连接状态">
          ${escapeHtml(statusText)}
        </button>

        <button type="button" class="wbd-top-btn ${isLocalHost ? "active" : ""}" id="top-host-pc" title="切换本机地址 127.0.0.1">
          本机 127.0.0.1
        </button>
        <button type="button" class="wbd-top-btn ${isMuMuHost ? "active" : ""}" id="top-host-mumu" title="切换 MuMu 宿主机地址 10.0.2.2">
          MuMu 10.0.2.2
        </button>

        <input
          type="text"
          id="top-url-input"
          class="wbd-top-input"
          value="${escapeHtml(state.agentBaseUrl)}"
          spellcheck="false"
          placeholder="http://127.0.0.1:18999"
          title="自有服务端地址（支持任意 IP / Tailscale 100.x:18999）"
        />
        <button type="button" class="wbd-top-btn" id="top-btn-connect" title="连接并检测当前填写的自有服务端地址">连接</button>
        <button type="button" class="wbd-top-btn" id="top-btn-autoprobe" title="自动探测 127.0.0.1:18999 与 10.0.2.2:18999">自动探测</button>
      </div>

      <div class="wbd-top-right">
        ${
          health.online && !state.runtime.isSelfHosted
            ? `<a class="wbd-top-btn accent" href="${escapeHtml(state.agentBaseUrl)}/" target="_blank" rel="noopener" title="直接在自有服务端地址打开（零跨域、MuMu 最佳体验）">↗ 直连打开</a>`
            : ""
        }
        <button type="button" class="wbd-top-btn" id="top-btn-hot" title="热更新命令模板 JSON">🔄 模板</button>
        <button type="button" class="wbd-top-btn" id="top-btn-pull" title="拉取仓库最新版本">⚡ 更新</button>
      </div>
    `;

    // Render smart contextual guidance strip under topbar
    let alertHtml = "";
    if (!health.online && state.activeNav !== "tm") {
      if (ctx.isCrossOriginIframe && ctx.policyAllowed === false) {
        alertHtml = `
          <div class="wbd-alert-strip danger">
            <div>⚠️ 检测到 Web Maker 跨源 iframe 拦截本地网络访问。建议点击右侧「59997 部署引导」或手动在云机运行 <code>python server/wb_server.py</code> 后，直接访问 <strong>http://127.0.0.1:18999/</strong>（MuMu 访问 <strong>http://10.0.2.2:18999/</strong>）。</div>
            <button type="button" class="btn btn-primary btn-xs" id="strip-goto-tm">🔧 去部署自有服务端</button>
          </div>
        `;
      } else {
        alertHtml = `
          <div class="wbd-alert-strip info">
            <div>💡 尚未连接到自有服务端 (<code>${escapeHtml(state.agentBaseUrl)}</code>)。文件浏览/编辑、流式终端与程序启动需要自有服务端；你可以通过 59997 一键启动，或临时切到 59997 模式执行命令。</div>
            <div style="display:flex;gap:6px">
              <button type="button" class="btn btn-primary btn-xs" id="strip-goto-tm">🚀 一键部署自有服务端</button>
              <button type="button" class="btn btn-secondary btn-xs" id="strip-use-tm">暂用 59997 通道</button>
            </div>
          </div>
        `;
      }
    }
    alertContainer.innerHTML = alertHtml;

    // Bind topbar events
    container.querySelector("#top-btn-status").onclick = () => onProbeAgent();

    container.querySelector("#top-host-pc").onclick = () => {
      store.setState({
        agentBaseUrl: "http://127.0.0.1:18999",
        tmBaseUrl: "http://127.0.0.1:59997"
      });
      onProbeAgent("http://127.0.0.1:18999");
    };

    container.querySelector("#top-host-mumu").onclick = () => {
      store.setState({
        agentBaseUrl: "http://10.0.2.2:18999",
        tmBaseUrl: "http://10.0.2.2:59997"
      });
      onProbeAgent("http://10.0.2.2:18999");
    };

    const urlInput = container.querySelector("#top-url-input");
    const applyUrl = () => {
      const val = urlInput.value.trim();
      if (!val) return;
      store.setState({ agentBaseUrl: val, backendMode: "agent" });
      onProbeAgent(val);
    };
    container.querySelector("#top-btn-connect").onclick = applyUrl;
    urlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") applyUrl();
    });

    container.querySelector("#top-btn-autoprobe").onclick = () => onAutoDetectAgent();
    container.querySelector("#top-btn-hot").onclick = () => onHotReloadTemplates();
    container.querySelector("#top-btn-pull").onclick = () => onForceUpdateApp();

    const gotoTm = alertContainer.querySelector("#strip-goto-tm");
    if (gotoTm) {
      gotoTm.onclick = () => store.setState({ activeNav: "tm" });
    }
    const useTm = alertContainer.querySelector("#strip-use-tm");
    if (useTm) {
      useTm.onclick = () => {
        store.setState({ backendMode: "taskmanager" });
        showToast("已临时切换至 59997 通道");
      };
    }
  }

  return { render };
}
