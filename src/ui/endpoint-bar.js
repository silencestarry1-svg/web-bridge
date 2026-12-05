import { escapeHtml, showToast } from "./dom.js";
import {
  resolveActiveEndpoint,
  inspectBrowserContext,
  executeCommandSyncStart
} from "../core/transport.js";

export function createEndpointBar({ container, store, getEndpointsConfig }) {
  function getEffectiveBaseUrl(state, endpointsConfig) {
    const activeEnv = resolveActiveEndpoint(endpointsConfig, state);
    if (state.selectedEnvId === "custom") {
      return state.customBaseUrl || activeEnv.baseUrl;
    }
    return activeEnv.baseUrl;
  }

  function render() {
    const state = store.getState();
    const endpointsConfig = getEndpointsConfig();
    const envs = (endpointsConfig && endpointsConfig.environments) || [];
    const activeEnv = resolveActiveEndpoint(endpointsConfig, state);
    const activeEnvId = state.selectedEnvId || activeEnv.id;
    const currentUrl = getEffectiveBaseUrl(state, endpointsConfig);
    const ctx = inspectBrowserContext(currentUrl);
    const ping = state.pingState || { status: "idle", message: "未检测" };

    const coords = (state.runtime && state.runtime.coords) || {
      owner: "silencestarry1-svg",
      repo: "web-bridge"
    };
    const ghPagesUrl = `https://${coords.owner}.github.io/${coords.repo}/`;

    let bannersHtml = "";
    if (ctx.isCrossOriginIframe && ctx.policyAllowed === false) {
      bannersHtml += `
        <div class="wb-banner wb-banner-danger">
          <div>
            <strong>检测到外层 iframe 本地网络权限限制：</strong>
            当前运行在 <code>${escapeHtml(ctx.origin)}</code> 跨源预览框中，桌面 Chrome 会拦截 <code>${escapeHtml(ctx.permissionName)}</code>。建议直接使用独立页面打开。
          </div>
          <a class="btn btn-primary btn-sm" href="${escapeHtml(ghPagesUrl)}" target="_blank" rel="noopener">↗ 独立窗口打开 GitHub Pages</a>
        </div>
      `;
    }

    if (ctx.envMismatchHint) {
      bannersHtml += `
        <div class="wb-banner wb-banner-warn">
          <div>⚠️ ${escapeHtml(ctx.envMismatchHint.message)}</div>
          <button type="button" class="btn btn-secondary btn-sm" data-switch-env="${escapeHtml(ctx.envMismatchHint.targetEnvId)}">
            一键切换推荐环境
          </button>
        </div>
      `;
    }

    const pingClass = ping.status === "ok" ? "ok" : ping.status === "fail" ? "fail" : "";
    const pingDot = ping.status === "ok" ? "🟢" : ping.status === "fail" ? "🔴" : ping.status === "testing" ? "⏳" : "⚪";

    container.innerHTML = `
      ${bannersHtml}
      <div class="wb-endpoint-card">
        <div class="wb-endpoint-row">
          <div class="wb-env-tabs">
            ${envs
              .map(
                (env) => `
              <button
                type="button"
                class="wb-env-pill ${activeEnvId === env.id ? "active" : ""}"
                data-env-id="${escapeHtml(env.id)}"
                title="${escapeHtml(env.description || "")}"
              >
                <span>${escapeHtml(env.name)}</span>
                <code>${escapeHtml(env.badge || env.baseUrl)}</code>
              </button>
            `
              )
              .join("")}
            <button
              type="button"
              class="wb-env-pill ${activeEnvId === "custom" ? "active" : ""}"
              data-env-id="custom"
            >
              <span>自定义地址</span>
            </button>
          </div>

          <div class="wb-url-controls">
            <input
              type="text"
              id="wb-endpoint-url-input"
              class="wb-url-input"
              value="${escapeHtml(currentUrl)}"
              spellcheck="false"
              placeholder="http://127.0.0.1:59997"
            />
            <button type="button" class="btn btn-secondary" id="wb-btn-ping">
              📡 连通检测
            </button>
            <span class="wb-ping-badge ${pingClass}" title="最近一次探活状态">
              ${pingDot} ${escapeHtml(ping.message)}
            </span>
          </div>
        </div>
      </div>
    `;

    bindEvents(endpointsConfig, activeEnv);
  }

  function bindEvents(endpointsConfig, activeEnv) {
    container.querySelectorAll("[data-env-id]").forEach((btn) => {
      btn.onclick = () => {
        const envId = btn.getAttribute("data-env-id");
        const state = store.getState();
        if (envId === "custom" && !state.customBaseUrl) {
          store.setState({
            selectedEnvId: "custom",
            customBaseUrl: activeEnv.baseUrl,
            pingState: { status: "idle", latencyMs: null, message: "待检测" }
          });
        } else {
          store.setState({
            selectedEnvId: envId,
            pingState: { status: "idle", latencyMs: null, message: "待检测" }
          });
        }
      };
    });

    container.querySelectorAll("[data-switch-env]").forEach((btn) => {
      btn.onclick = () => {
        const targetId = btn.getAttribute("data-switch-env");
        store.setState({
          selectedEnvId: targetId,
          pingState: { status: "idle", latencyMs: null, message: "已切换" }
        });
        showToast("已切换目标服务环境");
      };
    });

    const urlInput = container.querySelector("#wb-endpoint-url-input");
    if (urlInput) {
      urlInput.onchange = () => {
        store.setState({
          selectedEnvId: "custom",
          customBaseUrl: urlInput.value.trim(),
          pingState: { status: "idle", latencyMs: null, message: "地址已改" }
        });
      };
    }

    const pingBtn = container.querySelector("#wb-btn-ping");
    if (pingBtn) {
      pingBtn.onclick = () => {
        const currentInputUrl = urlInput ? urlInput.value.trim() : activeEnv.baseUrl;
        if (urlInput && currentInputUrl !== activeEnv.baseUrl) {
          store.setState(
            { selectedEnvId: "custom", customBaseUrl: currentInputUrl },
            { persist: true, notify: false }
          );
        }

        const apis = (endpointsConfig && endpointsConfig.apis) || {};
        const defaultApiId = (endpointsConfig && endpointsConfig.defaultApi) || "ps-exec";
        const apiDef = apis[defaultApiId] || Object.values(apis)[0];
        const probeCmd = (apiDef && apiDef.probeCommand) || "whoami";

        // Start fetch synchronously inside click handler before state re-render
        const reqPromise = executeCommandSyncStart({
          baseUrl: currentInputUrl,
          apiId: defaultApiId,
          apiDef,
          command: probeCmd,
          title: "连通性探活",
          envLabel: activeEnv.name,
          timeoutMs: 8000
        });

        store.setState({
          pingState: { status: "testing", latencyMs: null, message: "探测中..." }
        });

        reqPromise.then((res) => {
          if (res.ok) {
            const ver = (res.outputText || "").trim().split(/\r?\n/)[0].slice(0, 20);
            store.setState({
              pingState: {
                status: "ok",
                latencyMs: res.durationMs,
                message: `在线 ${res.durationMs}ms${ver ? " · PS " + ver : ""}`
              }
            });
            showToast(`服务已连通 (${res.durationMs}ms)`);
          } else {
            store.addHistoryEntry(res);
            store.setState({
              pingState: {
                status: "fail",
                latencyMs: res.durationMs,
                message: res.httpStatus ? `HTTP ${res.httpStatus}` : "连接失败"
              },
              mobileTab: "console"
            });
            showToast("连通检测失败，请查看右侧诊断详情");
          }
        });
      };
    }
  }

  return { render };
}
