import { createStore } from "./core/state.js";
import {
  detectEnvironmentId,
  resolveActiveEndpoint,
  executeCommandSyncStart
} from "./core/transport.js";
import {
  fetchJsonResource,
  loadTemplateCatalog,
  assembleCatalog
} from "./core/template-engine.js";
import { createEndpointBar } from "./ui/endpoint-bar.js";
import { createTemplatePanel } from "./ui/template-panel.js";
import { createConsolePanel } from "./ui/console-panel.js";
import { escapeHtml, showToast } from "./ui/dom.js";

async function bootstrapWorkbench() {
  const appRoot = document.getElementById("app") || document.body;
  const runtime = window.__WEB_BRIDGE_RUNTIME__ || {
    mode: "module",
    sha: "direct",
    shortSha: "DIRECT",
    sourceLabel: "Direct Module",
    baseRoot: new URL("../", import.meta.url).href
  };

  const baseRoot = runtime.baseRoot || new URL("../", import.meta.url).href;
  const isLocal = runtime.mode === "local";

  let endpointsConfig;
  let repoGroups = [];

  try {
    const endpointsUrl = new URL("config/endpoints.json", baseRoot).toString();
    endpointsConfig = await fetchJsonResource(endpointsUrl, isLocal);
    const initialCatalog = await loadTemplateCatalog(baseRoot, {
      bustCache: isLocal,
      customTemplates: []
    });
    repoGroups = initialCatalog.groups;
  } catch (err) {
    appRoot.innerHTML = `
      <div style="max-width:560px;margin:40px auto;padding:20px;border-radius:12px;background:#fef2f2;border:1px solid #fecaca;color:#991b1b">
        <h3 style="margin-top:0">⚠️ 初始化配置与模板失败</h3>
        <p>${escapeHtml(err.message)}</p>
        <button onclick="location.reload()" style="padding:8px 16px;border:0;border-radius:6px;background:#dc2626;color:#fff;cursor:pointer">重新加载</button>
      </div>
    `;
    return;
  }

  const store = createStore(runtime);

  // Auto-select environment on first visit based on User-Agent (MuMu Android vs Cloud PC Desktop)
  if (!store.getState().selectedEnvId) {
    store.setState(
      { selectedEnvId: detectEnvironmentId(endpointsConfig) },
      { persist: true, notify: false }
    );
  }

  function getCatalog() {
    return assembleCatalog(repoGroups, store.getState().customTemplates);
  }

  function getEndpointsConfig() {
    return endpointsConfig;
  }

  // Build application skeleton layout
  appRoot.innerHTML = `
    <div class="wb-shell">
      <header class="wb-topbar">
        <div class="wb-brand">
          <div class="wb-logo">WB</div>
          <div>
            <div class="wb-brand-title">Web Bridge 云机工作台</div>
            <div class="wb-brand-sub">免粘贴模块化命令面板 · 云机 (127.0.0.1) & MuMu (10.0.2.2) 双端自适应</div>
          </div>
        </div>
        <div class="wb-topbar-actions">
          <span class="wb-runtime-pill" id="wb-runtime-badge" title="当前加载的代码源与版本提交">
            📦 ${escapeHtml(runtime.sourceLabel || runtime.shortSha)}
          </span>
          <button type="button" class="btn btn-secondary btn-sm" id="wb-btn-hot-tpl" title="无需刷新页面，直接拉取最新接口配置与命令模板">
            🔄 热更新模板
          </button>
          <button type="button" class="btn btn-ghost btn-sm" id="wb-btn-pull-code" title="绕过所有缓存拉取 GitHub 最新提交并重载整个工作台">
            ⚡ 拉取最新代码
          </button>
        </div>
      </header>

      <div id="wb-endpoint-slot"></div>

      <div class="wb-mobile-switch" id="wb-mobile-switch">
        <button type="button" class="btn btn-primary" data-mob-tab="templates">🧩 命令模板库</button>
        <button type="button" class="btn btn-secondary" data-mob-tab="console" id="wb-mob-console-btn">💻 终端与回显</button>
      </div>

      <main class="wb-main-grid">
        <section id="wb-left-col"></section>
        <aside id="wb-right-col"></aside>
      </main>
    </div>
  `;

  const endpointSlot = appRoot.querySelector("#wb-endpoint-slot");
  const leftCol = appRoot.querySelector("#wb-left-col");
  const rightCol = appRoot.querySelector("#wb-right-col");
  const runtimeBadge = appRoot.querySelector("#wb-runtime-badge");
  const mobConsoleBtn = appRoot.querySelector("#wb-mob-console-btn");

  function handleRunCommand({ taskId, title, apiId, command, timeoutMs }) {
    const state = store.getState();
    const activeEnv = resolveActiveEndpoint(endpointsConfig, state);
    const urlInput = document.getElementById("wb-endpoint-url-input");
    const effectiveBaseUrl =
      state.selectedEnvId === "custom"
        ? (urlInput ? urlInput.value.trim() : state.customBaseUrl) || activeEnv.baseUrl
        : activeEnv.baseUrl;

    const apis = (endpointsConfig && endpointsConfig.apis) || {};
    const apiDef = apis[apiId] || apis[endpointsConfig.defaultApi || "ps-exec"];

    // CRITICAL: Start fetch synchronously on the user click stack BEFORE updating UI state
    const execPromise = executeCommandSyncStart({
      baseUrl: effectiveBaseUrl,
      apiId,
      apiDef,
      command,
      title,
      envLabel: activeEnv.name,
      timeoutMs: timeoutMs || state.timeoutMs || endpointsConfig.defaultTimeoutMs || 120000
    });

    store.setState(
      {
        runningTaskId: taskId || "__running__",
        mobileTab: "console"
      },
      { persist: false, notify: true }
    );

    execPromise.then((record) => {
      store.setState(
        {
          runningTaskId: null,
          pingState: record.ok
            ? { status: "ok", latencyMs: record.durationMs, message: `在线 ${record.durationMs}ms` }
            : state.pingState
        },
        { persist: false, notify: false }
      );
      store.addHistoryEntry(record);
    });
  }

  const endpointBar = createEndpointBar({
    container: endpointSlot,
    store,
    getEndpointsConfig
  });

  let consolePanel;
  const templatePanel = createTemplatePanel({
    container: leftCol,
    store,
    getCatalog,
    getEndpointsConfig,
    onRunCommand: handleRunCommand,
    onSendToConsole: (draft) => {
      if (consolePanel) consolePanel.setCommandDraft(draft);
    }
  });

  consolePanel = createConsolePanel({
    container: rightCol,
    store,
    getEndpointsConfig,
    onRunCommand: handleRunCommand,
    onSaveAsTemplate: (draftTpl) => {
      templatePanel.openTemplateEditorModal({ initialTemplate: draftTpl });
    }
  });

  // Mobile tab switching
  appRoot.querySelectorAll("[data-mob-tab]").forEach((btn) => {
    btn.onclick = () => {
      store.setState({ mobileTab: btn.getAttribute("data-mob-tab") }, { persist: false, notify: true });
    };
  });

  // Hot-reload templates & endpoint configs without full page reload
  appRoot.querySelector("#wb-btn-hot-tpl").onclick = async () => {
    const btn = appRoot.querySelector("#wb-btn-hot-tpl");
    btn.disabled = true;
    btn.textContent = "⏳ 同步中...";
    try {
      let targetRoot = baseRoot;
      let labelSuffix = "";

      if (typeof runtime.resolveHotTemplateRoot === "function") {
        try {
          const hot = await runtime.resolveHotTemplateRoot();
          if (hot && hot.root) {
            targetRoot = hot.root;
            labelSuffix = ` · ${hot.label}`;
          }
        } catch (_) {}
      }

      const nextEndpoints = await fetchJsonResource(
        new URL("config/endpoints.json", targetRoot).toString(),
        true
      );
      const nextCatalog = await loadTemplateCatalog(targetRoot, {
        bustCache: true,
        customTemplates: []
      });

      endpointsConfig = nextEndpoints;
      repoGroups = nextCatalog.groups;

      if (labelSuffix) {
        runtimeBadge.textContent = `📦 热更完成${labelSuffix}`;
      }
      renderAll();
      showToast("✅ 接口配置与命令模板已热更新！");
    } catch (err) {
      showToast("热更新失败: " + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "🔄 热更新模板";
    }
  };

  // Force pull latest full app code
  appRoot.querySelector("#wb-btn-pull-code").onclick = () => {
    if (typeof runtime.forceUpdateApp === "function") {
      runtime.forceUpdateApp();
    } else {
      location.reload();
    }
  };

  function syncMobileVisibility(state) {
    const mobTab = state.mobileTab || "templates";
    leftCol.classList.toggle("wb-hide-mobile", mobTab !== "templates");
    rightCol.classList.toggle("wb-hide-mobile", mobTab !== "console");

    appRoot.querySelectorAll("[data-mob-tab]").forEach((btn) => {
      const active = btn.getAttribute("data-mob-tab") === mobTab;
      btn.className = active ? "btn btn-primary" : "btn btn-secondary";
    });

    if (state.runningTaskId) {
      mobConsoleBtn.textContent = "⏳ 执行中...";
    } else if (state.lastResult) {
      mobConsoleBtn.textContent = state.lastResult.ok ? "💻 终端 (🟢成功)" : "💻 终端 (🔴异常)";
    } else {
      mobConsoleBtn.textContent = "💻 终端与回显";
    }
  }

  function renderAll() {
    const state = store.getState();
    endpointBar.render();
    templatePanel.render();
    consolePanel.render();
    syncMobileVisibility(state);
  }

  store.subscribe(() => {
    renderAll();
  });

  renderAll();
}

bootstrapWorkbench();
