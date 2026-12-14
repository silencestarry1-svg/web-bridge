import { createStore } from "./core/state.js";
import {
  detectDefaultUrls,
  checkAgentHealth,
  autoProbeAgentUrls,
  fetchTailscaleStatus,
  openAgentFirewall,
  upgradeAgentServer,
  fetchServerState,
  saveServerState,
  attachAgentJobStream,
  killAgentTask,
  executeAgentStreamSyncStart,
  executeAgentDeployStreamSyncStart,
  executeTaskManagerSyncStart
} from "./core/transport.js";
import {
  fetchJsonResource,
  loadTemplateCatalog,
  assembleCatalog,
  buildPreludePreamble
} from "./core/template-engine.js";
import { showToast } from "./ui/dom.js";
import { createTopbar } from "./ui/topbar.js";
import { createWebOsView } from "./ui/webos-view.js";
import { createCommandView } from "./ui/command-view.js";
import { createFilesView } from "./ui/files-view.js";
import { createAppsView } from "./ui/apps-view.js";
import { createTmBootstrapView, buildBootstrapCommand } from "./ui/tm-bootstrap-view.js";
import { createTerminalDock } from "./ui/terminal-dock.js";

const NAV_ITEMS = [
  { id: "webos", icon: "🖥️", label: "系统" },
  { id: "commands", icon: "⚡", label: "命令" },
  { id: "files", icon: "📁", label: "文件" },
  { id: "apps", icon: "🚀", label: "应用" },
  { id: "tm", icon: "🔧", label: "59997" }
];

const SYNCABLE_STATE_KEYS = [
  "favorites",
  "customTemplates",
  "selectedSoftwareIds",
  "softwareInstallMode",
  "softwareConcurrency",
  "softwareMirror",
  "softwareAutoLaunch",
  "customSoftware",
  "softwareOverrides",
  "hiddenSoftwareIds",
  "deployProfile",
  "tailscaleNodes"
];

async function bootstrapApp() {
  const appEl = document.getElementById("app");
  const runtime = window.__WEB_BRIDGE_RUNTIME__ || {
    mode: "local",
    isSelfHosted: false,
    sha: "local",
    shortSha: "LOCAL",
    sourceLabel: "本地开发",
    baseRoot: new URL("../", import.meta.url).href,
    forceUpdateApp: () => location.reload()
  };

  let endpointsConfig;
  let softwareCatalog = { items: [], presets: [] };
  let repoGroups = [];
  let catalog = { groups: [], allTemplates: [] };

  try {
    endpointsConfig = await fetchJsonResource(new URL("config/endpoints.json", runtime.baseRoot).toString());
  } catch (err) {
    appEl.innerHTML = `<div style="padding:32px;color:#b91c1c;font-family:system-ui">加载 config/endpoints.json 失败：${err.message}</div>`;
    return;
  }

  try {
    softwareCatalog = await fetchJsonResource(new URL("config/software-catalog.json", runtime.baseRoot).toString());
  } catch (_) {}

  const store = createStore(runtime);
  const detected = detectDefaultUrls(endpointsConfig);
  const initPatch = {};

  // When opened directly from wb_server.py (http://127.0.0.1:18999/ or http://10.0.2.2:18999/),
  // always bind agentBaseUrl to current same-origin so MuMu never sticks on stale 127.0.0.1!
  if (runtime.isSelfHosted && location.port) {
    initPatch.agentBaseUrl = location.origin;
    initPatch.backendMode = "agent";
  } else if (!store.getState().agentBaseUrl) {
    initPatch.agentBaseUrl = detected.agentBaseUrl;
  }
  if (!store.getState().tmBaseUrl) {
    initPatch.tmBaseUrl = detected.tmBaseUrl;
  }
  if (Object.keys(initPatch).length) {
    store.setState(initPatch, { persist: true, notify: false });
  }

  try {
    const loaded = await loadTemplateCatalog(runtime.baseRoot, {
      customTemplates: store.getState().customTemplates
    });
    repoGroups = loaded.groups.filter((g) => !g.isCustomGroup);
    catalog = loaded;
  } catch (err) {
    showToast("模板目录加载异常: " + err.message, 4000);
  }

  // Mount Full-Viewport Web Desktop Shell
  appEl.innerHTML = `
    <div class="wbd-app">
      <header class="wbd-topbar" id="wbd-topbar"></header>
      <div id="wbd-alert-strip"></div>
      <div class="wbd-mobile-bar" id="wbd-mobile-bar">
        <button type="button" class="wbd-top-btn active" id="mob-btn-ws">🖥️ 工作区</button>
        <button type="button" class="wbd-top-btn" id="mob-btn-term">💻 终端</button>
      </div>
      <div class="wbd-body">
        <nav class="wbd-rail" id="wbd-rail"></nav>
        <main class="wbd-workspace" id="wbd-workspace">
          <div id="pane-webos" style="height:100%;display:none"></div>
          <div id="pane-commands" style="height:100%"></div>
          <div id="pane-files" style="height:100%;display:none"></div>
          <div id="pane-apps" style="height:100%;display:none"></div>
          <div id="pane-tm" style="height:100%;display:none"></div>
        </main>
        <div class="wbd-resizer" id="wbd-resizer" title="拖动调整终端面板宽度"></div>
        <aside class="wbd-terminal-dock" id="wbd-terminal"></aside>
      </div>
    </div>
  `;

  const topbarSlot = appEl.querySelector("#wbd-topbar");
  const alertSlot = appEl.querySelector("#wbd-alert-strip");
  const railSlot = appEl.querySelector("#wbd-rail");
  const workspaceEl = appEl.querySelector("#wbd-workspace");
  const resizerEl = appEl.querySelector("#wbd-resizer");
  const terminalEl = appEl.querySelector("#wbd-terminal");
  const mobWsBtn = appEl.querySelector("#mob-btn-ws");
  const mobTermBtn = appEl.querySelector("#mob-btn-term");

  const paneMap = {
    webos: appEl.querySelector("#pane-webos"),
    commands: appEl.querySelector("#pane-commands"),
    files: appEl.querySelector("#pane-files"),
    apps: appEl.querySelector("#pane-apps"),
    tm: appEl.querySelector("#pane-tm")
  };

  // Apply persisted terminal width on desktop
  const applyTerminalWidth = (px) => {
    const clamped = Math.max(300, Math.min(Math.round(window.innerWidth * 0.72), Number(px) || 480));
    terminalEl.style.width = `${clamped}px`;
  };
  applyTerminalWidth(store.getState().terminalWidthPx);

  // Drag resizer
  let dragging = false;
  resizerEl.addEventListener("mousedown", (e) => {
    e.preventDefault();
    dragging = true;
    resizerEl.classList.add("dragging");
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const width = Math.max(300, Math.min(Math.round(window.innerWidth * 0.72), window.innerWidth - e.clientX));
    terminalEl.style.width = `${width}px`;
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    resizerEl.classList.remove("dragging");
    const finalWidth = parseInt(terminalEl.style.width, 10) || 480;
    store.setState({ terminalWidthPx: finalWidth }, { persist: true, notify: false });
  });

  // Mobile switcher
  mobWsBtn.onclick = () => store.setState({ mobilePane: "workspace" }, { persist: false, notify: true });
  mobTermBtn.onclick = () => store.setState({ mobilePane: "terminal" }, { persist: false, notify: true });

  // ── Core Actions ────────────────────────────────────────────────────────

  let terminalDock;
  let webosView;
  let filesView;
  let appsView;
  let commandView;
  let stateSyncTimer = null;
  let lastSyncedJson = "";
  let applyingRemoteState = false;

  function extractSyncableState(s) {
    const out = {};
    for (const k of SYNCABLE_STATE_KEYS) {
      if (s[k] !== undefined) out[k] = s[k];
    }
    return out;
  }

  async function pullOrSeedServerState({ toast = false } = {}) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return;
    try {
      const res = await fetchServerState(s.agentBaseUrl, s.agentToken);
      if (res && res.ok && res.state && Object.keys(res.state).length > 0) {
        const patch = {};
        for (const k of SYNCABLE_STATE_KEYS) {
          if (res.state[k] !== undefined) {
            patch[k] =
              k === "deployProfile"
                ? { ...s.deployProfile, ...res.state[k] }
                : res.state[k];
          }
        }
        applyingRemoteState = true;
        store.setState(patch);
        lastSyncedJson = JSON.stringify(extractSyncableState(store.getState()));
        applyingRemoteState = false;
        if (toast) showToast("☁️ 已从本地 WebOS 内核拉取三端同步配置");
      } else {
        const snap = extractSyncableState(s);
        await saveServerState(s.agentBaseUrl, s.agentToken, snap, false);
        lastSyncedJson = JSON.stringify(snap);
        if (toast) showToast("☁️ 已将当前配置保存至服务端三端共享库");
      }
    } catch (_) {}
  }

  function schedulePushServerState() {
    if (applyingRemoteState) return;
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return;
    const snap = extractSyncableState(s);
    const json = JSON.stringify(snap);
    if (json === lastSyncedJson) return;
    clearTimeout(stateSyncTimer);
    stateSyncTimer = setTimeout(async () => {
      try {
        const cur = store.getState();
        if (!cur.agentHealth || !cur.agentHealth.online) return;
        const latestSnap = extractSyncableState(cur);
        await saveServerState(cur.agentBaseUrl, cur.agentToken, latestSnap, false);
        lastSyncedJson = JSON.stringify(latestSnap);
      } catch (_) {}
    }, 900);
  }

  function attachJobToTerminal(jobId, title) {
    const state = store.getState();
    if (state.runningTask) {
      showToast("当前终端正在流式输出另一任务，请先等待或中止");
      return;
    }
    const headerPrefix = `$ [WebOS 后台任务] ${title} (${jobId})\n${"─".repeat(44)}\n`;
    const started = attachAgentJobStream({
      baseUrl: state.agentBaseUrl,
      token: state.agentToken,
      jobId,
      title,
      onChunk: (_c, fullText) => {
        const cur = store.getState().runningTask;
        if (cur && cur.taskId === jobId) {
          cur.liveText = headerPrefix + fullText;
          if (terminalDock) terminalDock.updateLiveOutput(cur.liveText);
        }
      }
    });
    store.setState(
      {
        runningTask: {
          taskId: jobId,
          title: `后台任务 · ${title}`,
          backend: "agent",
          startedAt: Date.now(),
          liveText: headerPrefix + "⏳ 正在接入实时日志流...\n"
        },
        mobilePane: window.innerWidth <= 960 ? "terminal" : state.mobilePane
      },
      { persist: false, notify: true }
    );
    if (terminalDock) terminalDock.showOutputTab();
    started.promise.then((res) => {
      store.setState({ runningTask: null }, { persist: false, notify: false });
      store.addHistoryEntry(res);
      if (webosView) webosView.refreshAll({ silent: true });
    });
  }

  async function refreshTailscaleStatus({ notify = true } = {}) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return null;
    try {
      const ts = await fetchTailscaleStatus(s.agentBaseUrl, s.agentToken);
      store.setState({ tailscaleStatus: ts }, { persist: false, notify });
      return ts;
    } catch (_) {
      return null;
    }
  }

  async function probeAgent(overrideUrl, { silent = false } = {}) {
    const s = store.getState();
    const targetUrl = overrideUrl || s.agentBaseUrl;
    const health = await checkAgentHealth(targetUrl, s.agentToken, 3000);
    const patch = { agentHealth: health };
    if (health.online && health.info) {
      if (!s.terminalCwd && health.info.downloads) patch.terminalCwd = health.info.downloads;
      if (!s.fsPath && health.info.downloads) patch.fsPath = health.info.downloads;
    }
    store.setState(patch, { persist: Boolean(patch.terminalCwd || patch.fsPath), notify: true });
    if (!silent) {
      showToast(health.online ? `🟢 自有服务端已连接 (${health.latencyMs}ms)` : `🟠 连接失败: ${health.message}`);
    }
    if (health.online) {
      if (filesView) filesView.resetLoaded();
      if (webosView) webosView.resetLoaded();
      refreshTailscaleStatus({ notify: true });
      pullOrSeedServerState({ toast: false });
    }
    return health;
  }

  async function autoDetectAgent() {
    const s = store.getState();
    const candidates = Array.from(
      new Set([
        s.agentBaseUrl,
        detected.agentBaseUrl,
        "http://127.0.0.1:18999",
        "http://10.0.2.2:18999"
      ].filter(Boolean))
    );
    showToast("正在探测本机与 MuMu 自有服务端...");
    const found = await autoProbeAgentUrls(candidates, s.agentToken);
    if (found) {
      const patch = {
        agentBaseUrl: found.url,
        backendMode: "agent",
        agentHealth: found.health
      };
      if (found.health.info && found.health.info.downloads) {
        if (!s.terminalCwd) patch.terminalCwd = found.health.info.downloads;
        if (!s.fsPath) patch.fsPath = found.health.info.downloads;
      }
      store.setState(patch);
      if (filesView) filesView.resetLoaded();
      showToast(`🟢 自动发现自有服务端: ${found.url}`);
    } else {
      store.setState({
        agentHealth: { status: "fail", online: false, info: null, latencyMs: null, message: "未发现" }
      });
      showToast("未探测到运行中的 :18999 服务，可点击「59997」一键部署启动", 3500);
    }
  }

  function runCommand({
    title = "执行命令",
    command,
    shell = "ps",
    cwd,
    timeoutMs,
    forceBackend,
    baseUrlOverride
  }) {
    const state = store.getState();
    if (state.runningTask) {
      showToast("当前已有任务在运行，请等待完成或点击中止");
      return Promise.resolve(null);
    }

    const backend = forceBackend || state.backendMode || "agent";
    const effCwd = cwd !== undefined ? cwd : state.terminalCwd || "";
    const effTimeoutMs = Number(timeoutMs) || state.timeoutMs || 180000;

    let started;
    if (backend === "agent") {
      const targetUrl = baseUrlOverride || state.agentBaseUrl;
      const headerPrefix = `$ [${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${title} (Agent · ${
        shell === "cmd" ? "CMD" : "PS"
      }${effCwd ? " @ " + effCwd : ""})\n${"─".repeat(44)}\n`;

      // Start fetch synchronously on the user gesture stack!
      started = executeAgentStreamSyncStart({
        baseUrl: targetUrl,
        token: state.agentToken,
        command,
        shell,
        cwd: effCwd,
        title,
        timeoutSec: Math.round(effTimeoutMs / 1000),
        onChunk: (_chunk, fullText) => {
          const cur = store.getState().runningTask;
          if (cur && cur.taskId === started.taskId) {
            cur.liveText = headerPrefix + fullText;
            if (terminalDock) terminalDock.updateLiveOutput(cur.liveText);
          }
        }
      });

      store.setState(
        {
          runningTask: {
            taskId: started.taskId,
            title,
            backend: "agent",
            startedAt: Date.now(),
            liveText: headerPrefix + "⏳ 等待输出...\n"
          },
          mobilePane: window.innerWidth <= 960 ? "terminal" : state.mobilePane
        },
        { persist: false, notify: true }
      );
    } else {
      const targetUrl = baseUrlOverride || state.tmBaseUrl;
      started = executeTaskManagerSyncStart({
        baseUrl: targetUrl,
        shell,
        command,
        title,
        timeoutMs: effTimeoutMs
      });

      store.setState(
        {
          runningTask: {
            taskId: started.taskId,
            title,
            backend: "taskmanager",
            startedAt: Date.now(),
            liveText: `⏳ 正在通过 59997 (${targetUrl}) 同步执行 [${title}]...\n`
          },
          mobilePane: window.innerWidth <= 960 ? "terminal" : state.mobilePane
        },
        { persist: false, notify: true }
      );
    }

    if (terminalDock) terminalDock.showOutputTab();

    return started.promise.then((result) => {
      store.setState({ runningTask: null }, { persist: false, notify: false });
      store.addHistoryEntry(result);
      return result;
    });
  }

  async function upgradeOwnServer({ port, token } = {}) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) {
      showToast("尚未连接自有服务端，请先通过 59997 或手动启动");
      return;
    }
    const oldPid = s.agentHealth.info && s.agentHealth.info.pid;
    const targetPort = port || (Number(new URL(s.agentBaseUrl).port) || 18999);
    const nextToken = token !== undefined ? token : s.agentToken;
    showToast("⏳ 正在通过 :18999 拉取最新版并重启服务端（约 6~12 秒）...", 12000);
    try {
      await upgradeAgentServer(s.agentBaseUrl, s.agentToken, {
        repoBaseUrl: runtime.baseRoot,
        port: targetPort,
        nextToken
      });
    } catch (err) {
      showToast("自更新接口调用失败（若当前为旧版 v3.0.0 服务端，请先用 59997 更新一次，之后即可永久走 :18999 自更新）: " + err.message, 6000);
      return;
    }

    // Poll until new PID comes back up, then reload UI seamlessly!
    const started = Date.now();
    while (Date.now() - started < 35000) {
      await new Promise((r) => setTimeout(r, 900));
      const h = await checkAgentHealth(s.agentBaseUrl, nextToken, 1800);
      if (h.online && h.info && h.info.pid !== oldPid) {
        showToast(`🎉 服务端已升级至 v${h.info.version} (PID ${h.info.pid})，正在刷新页面...`, 2500);
        setTimeout(() => location.reload(), 600);
        return;
      }
    }
    showToast("服务端正在重启或已完成，请手动刷新页面检查版本", 4000);
  }

  function runMultiThreadDeploy({ items, selectedIds, mode = "direct", mirror = "https://ghfast.top/", concurrency = 4, autoLaunch = true }) {
    const state = store.getState();
    if (state.runningTask) {
      showToast("当前已有任务在运行，请等待完成或点击中止");
      return Promise.resolve(null);
    }
    let resolvedItems = items;
    if (!resolvedItems && Array.isArray(selectedIds) && appsView) {
      const allItems = appsView.getMergedSoftwareItems(state).items;
      const set = new Set(selectedIds);
      resolvedItems = allItems.filter((x) => set.has(x.id));
    }
    if (!resolvedItems || !resolvedItems.length) {
      showToast("⚠️ 未找到要安装的软件项");
      return Promise.resolve(null);
    }

    const title = `多线程装机 (${resolvedItems.length} 项 · ${mode === "scoop" ? "Scoop" : "直链"} · ${concurrency}线程)`;
    const headerPrefix = `$ [${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${title}\n${"─".repeat(44)}\n`;

    const started = executeAgentDeployStreamSyncStart({
      baseUrl: state.agentBaseUrl,
      token: state.agentToken,
      mode,
      mirror,
      concurrency,
      autoLaunch,
      items: resolvedItems,
      profile: state.deployProfile || {},
      title,
      onChunk: (_chunk, fullText) => {
        const cur = store.getState().runningTask;
        if (cur && cur.taskId === started.taskId) {
          cur.liveText = headerPrefix + fullText;
          if (terminalDock) terminalDock.updateLiveOutput(cur.liveText);
        }
      }
    });

    store.setState(
      {
        runningTask: {
          taskId: started.taskId,
          title,
          backend: "agent",
          startedAt: Date.now(),
          liveText: headerPrefix + "⚡ 正在启动多线程部署引擎...\n"
        },
        mobilePane: window.innerWidth <= 960 ? "terminal" : state.mobilePane
      },
      { persist: false, notify: true }
    );
    if (terminalDock) terminalDock.showOutputTab();

    return started.promise.then((result) => {
      store.setState({ runningTask: null }, { persist: false, notify: false });
      store.addHistoryEntry(result);
      if (appsView) appsView.refreshApps();
      return result;
    });
  }

  async function killCurrentTask() {
    const s = store.getState();
    if (!s.runningTask || s.runningTask.backend !== "agent") return;
    showToast("正在中止运行中的命令...");
    await killAgentTask(s.agentBaseUrl, s.agentToken, s.runningTask.taskId);
  }

  function probeTm(tmUrl) {
    const started = executeTaskManagerSyncStart({
      baseUrl: tmUrl,
      shell: "ps",
      command: "$PSVersionTable.PSVersion.ToString()",
      title: "探测 59997",
      timeoutMs: 8000
    });
    store.setState(
      { tmHealth: { status: "checking", online: false, latencyMs: null, message: "探测中..." } },
      { persist: false, notify: true }
    );
    started.promise.then((res) => {
      store.setState(
        {
          tmHealth: {
            status: res.ok ? "ok" : "fail",
            online: res.ok,
            latencyMs: res.durationMs,
            message: res.ok ? `PS ${String(res.outputText || "").trim()}` : res.outputText
          }
        },
        { persist: false, notify: true }
      );
      showToast(res.ok ? `🟢 59997 可用 (${res.durationMs}ms)` : "🔴 59997 不可达");
    });
  }

  function bootstrapViaTm({ tmBaseUrl, port, token }) {
    const cmd = buildBootstrapCommand({
      baseRoot: runtime.baseRoot,
      port,
      token
    });
    const runPromise = runCommand({
      title: `通过 59997 启动自有服务端 (:${port})`,
      command: cmd,
      shell: "ps",
      timeoutMs: 120000,
      forceBackend: "taskmanager",
      baseUrlOverride: tmBaseUrl
    });

    runPromise.then(async (res) => {
      let host = "127.0.0.1";
      try {
        host = new URL(tmBaseUrl).hostname || "127.0.0.1";
      } catch (_) {}
      const newAgentUrl = `http://${host}:${port}`;

      // Even if 59997 timed out or aborted, still probe :18999 in case the server actually started!
      const health = await probeAgent(newAgentUrl, { silent: true });
      if (health.online) {
        store.setState({ agentBaseUrl: newAgentUrl, backendMode: "agent", agentHealth: health });
        showToast(`🎉 自有服务端已上线并自动接入 (${newAgentUrl})！`, 4000);
        return;
      }

      if (!res || !res.ok) {
        showToast("59997 部署命令未成功返回，且暂未探测到服务端，请查看右侧终端日志", 4500);
      } else {
        store.setState({ agentBaseUrl: newAgentUrl, backendMode: "agent" });
        showToast(`部署脚本已执行，但浏览器暂无法直连 ${newAgentUrl}（若在 iframe 内，请直接打开该地址）`, 5000);
      }
    });
  }

  async function hotReloadTemplates() {
    try {
      showToast("正在拉取最新模板配置...");
      let targetRoot = runtime.baseRoot;
      let nextLabel = runtime.sourceLabel;
      if (typeof runtime.resolveHotTemplateRoot === "function") {
        const res = await runtime.resolveHotTemplateRoot();
        targetRoot = res.root;
        nextLabel = res.label;
      }
      const loaded = await loadTemplateCatalog(targetRoot, {
        bustCache: true,
        customTemplates: store.getState().customTemplates
      });
      try {
        softwareCatalog = await fetchJsonResource(new URL("config/software-catalog.json", targetRoot).toString(), true);
      } catch (_) {}
      repoGroups = loaded.groups.filter((g) => !g.isCustomGroup);
      catalog = loaded;
      store.setState(
        { runtime: { ...store.getState().runtime, sourceLabel: nextLabel, baseRoot: targetRoot } },
        { persist: false, notify: true }
      );
      showToast(`✅ 模板热更新完成 (${catalog.allTemplates.length} 条)`);
    } catch (err) {
      showToast("热更新失败: " + err.message, 3500);
    }
  }

  // ── Mount Views ─────────────────────────────────────────────────────────

  const topbar = createTopbar({
    container: topbarSlot,
    alertContainer: alertSlot,
    store,
    onProbeAgent: (url) => probeAgent(url),
    onAutoDetectAgent: () => autoDetectAgent(),
    onHotReloadTemplates: () => hotReloadTemplates(),
    onForceUpdateApp: () => runtime.forceUpdateApp && runtime.forceUpdateApp(),
    onUpgradeOwnServer: (opts) => upgradeOwnServer(opts),
    onRefreshTailscale: (opts) => refreshTailscaleStatus(opts),
    onConnectTailscalePeer: ({ ip, port = 18999 }) => {
      const nextAgent = `http://${ip}:${port}`;
      const nextTm = `http://${ip}:59997`;
      store.setState({
        agentBaseUrl: nextAgent,
        tmBaseUrl: nextTm,
        backendMode: "agent",
        terminalCwd: "",
        fsPath: ""
      });
      probeAgent(nextAgent);
    },
    onOpenFirewall: async () => {
      const s = store.getState();
      let port = 18999;
      try {
        port = Number(new URL(s.agentBaseUrl).port) || 18999;
      } catch (_) {}
      try {
        const res = await openAgentFirewall(s.agentBaseUrl, s.agentToken, port);
        showToast(`🛡️ 防火墙 TCP ${port} 已放行 (${res.output || "OK"})`);
      } catch (err) {
        showToast("放行防火墙失败（可能需要管理员权限）: " + err.message, 3800);
      }
    },
    onExposeTailscaleServe: () => {
      const s = store.getState();
      let port = 18999;
      try {
        port = Number(new URL(s.agentBaseUrl).port) || 18999;
      } catch (_) {}
      runCommand({
        title: `Tailscale Serve 暴露 :${port}`,
        shell: "ps",
        command: `${buildPreludePreamble()}$t=Get-TailscaleExe;& $t serve --http=80 --bg ("http://127.0.0.1:${port}") 2>&1|Out-String;'--- serve status ---';& $t serve status 2>&1|Out-String`
      });
    }
  });

  webosView = createWebOsView({
    container: paneMap.webos,
    store,
    onAttachJob: (jobId, title) => attachJobToTerminal(jobId, title),
    onShowOutputInTerminal: (title, text) => {
      store.setState(
        {
          lastResult: {
            id: "ext_" + Date.now(),
            backend: "agent",
            ok: true,
            httpStatus: 200,
            exitCode: 0,
            durationMs: 0,
            timestamp: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
            title,
            apiLabel: "WebOS · Stage3",
            baseUrl: store.getState().agentBaseUrl,
            cwd: "",
            command: title,
            outputText: text,
            rawText: text,
            rawJson: null,
            isJson: false,
            diagnostics: null
          },
          mobilePane: window.innerWidth <= 960 ? "terminal" : store.getState().mobilePane
        },
        { persist: false, notify: true }
      );
      if (terminalDock) terminalDock.showOutputTab();
    },
    onOpenFileInEditor: async (filePath) => {
      store.setState({ activeNav: "files", mobilePane: "workspace" });
      if (filesView) await filesView.openFileForEdit(filePath);
    },
    onSyncStateNow: async () => {
      const cur = store.getState();
      if (!cur.agentHealth || !cur.agentHealth.online) return;
      try {
        const snap = extractSyncableState(cur);
        await saveServerState(cur.agentBaseUrl, cur.agentToken, snap, false);
        lastSyncedJson = JSON.stringify(snap);
        showToast("☁️ 已同步配置至服务端 ~/.web-bridge/workspace-state.json（三端共享）");
      } catch (err) {
        showToast("同步失败: " + err.message);
      }
    },
    onUpgradeOwnServer: () => upgradeOwnServer()
  });

  commandView = createCommandView({
    container: paneMap.commands,
    store,
    getCatalog: () => catalog,
    onRunCommand: (opts) => runCommand(opts),
    onRunMultiThreadDeploy: (opts) => runMultiThreadDeploy(opts),
    onSendToTerminal: ({ command, shell }) => {
      terminalDock.setDraft(command, shell);
      if (window.innerWidth <= 960) {
        store.setState({ mobilePane: "terminal" }, { persist: false, notify: true });
      }
      showToast("已填入右侧终端输入框");
    },
    onOpenDeployCenter: () => {
      store.setState({ activeNav: "apps", appsSubTab: "deploy", mobilePane: "workspace" });
    }
  });

  filesView = createFilesView({
    container: paneMap.files,
    store,
    onRunInTerminal: (opts) => runCommand({ ...opts, forceBackend: "agent" }),
    onOpenTerminalHere: (dirPath) => {
      store.setState({ terminalCwd: dirPath, backendMode: "agent" });
      terminalDock.focusInput();
    }
  });

  appsView = createAppsView({
    container: paneMap.apps,
    store,
    getSoftwareCatalog: () => softwareCatalog,
    onRunCommand: (opts) => runCommand(opts),
    onRunMultiThreadDeploy: (opts) => runMultiThreadDeploy(opts),
    onSendToTerminal: ({ command, shell }) => {
      terminalDock.setDraft(command, shell);
      if (window.innerWidth <= 960) {
        store.setState({ mobilePane: "terminal" }, { persist: false, notify: true });
      }
      showToast("已填入右侧终端输入框");
    }
  });

  const tmView = createTmBootstrapView({
    container: paneMap.tm,
    store,
    onBootstrapViaTm: (opts) => bootstrapViaTm(opts),
    onUpgradeOwnServer: (opts) => upgradeOwnServer(opts),
    onProbeTm: (url) => probeTm(url),
    onProbeAgent: () => probeAgent(),
    onRunTmDirect: ({ baseUrl, shell, command }) =>
      runCommand({
        title: "59997 直发执行",
        command,
        shell,
        forceBackend: "taskmanager",
        baseUrlOverride: baseUrl
      })
  });

  terminalDock = createTerminalDock({
    container: terminalEl,
    store,
    onRunCommand: (opts) => runCommand(opts),
    onKillTask: () => killCurrentTask(),
    onSaveAsTemplate: ({ command, api }) => {
      store.setState({ activeNav: "commands" });
      commandView.openEditorModal({
        id: "custom_" + Date.now().toString(36),
        title: "",
        subtitle: "从终端保存的自定义命令",
        api,
        confirm: false,
        params: [],
        command,
        isCustom: true
      });
    },
    onSwitchHostAndRetry: (targetHost, failedItem) => {
      const nextAgent = `http://${targetHost}:18999`;
      const nextTm = `http://${targetHost}:59997`;
      store.setState({ agentBaseUrl: nextAgent, tmBaseUrl: nextTm });
      runCommand({
        title: failedItem.title,
        command: failedItem.command,
        shell: failedItem.apiLabel && failedItem.apiLabel.includes("CMD") ? "cmd" : "ps",
        forceBackend: failedItem.backend,
        baseUrlOverride: failedItem.backend === "agent" ? nextAgent : nextTm
      });
    },
    onGotoBootstrap: () => {
      store.setState({ activeNav: "tm", mobilePane: "workspace" });
    }
  });

  // ── Render Orchestrator ─────────────────────────────────────────────────

  let lastRenderedNav = null;

  function renderRail(state) {
    railSlot.innerHTML = NAV_ITEMS.map(
      (item) => `
      <button
        type="button"
        class="wbd-rail-item ${state.activeNav === item.id ? "active" : ""}"
        data-nav="${item.id}"
        title="${item.label}"
      >
        <span class="ico">${item.icon}</span>
        <span>${item.label}</span>
      </button>
    `
    ).join("");

    railSlot.querySelectorAll("[data-nav]").forEach((btn) => {
      btn.onclick = () => {
        store.setState({ activeNav: btn.getAttribute("data-nav"), mobilePane: "workspace" });
      };
    });
  }

  function syncMobileVisibility(state) {
    const isNarrow = window.innerWidth <= 960;
    if (isNarrow) {
      const showTerm = state.mobilePane === "terminal";
      workspaceEl.classList.toggle("wbd-hide-mob", showTerm);
      terminalEl.classList.toggle("wbd-hide-mob", !showTerm);
      mobWsBtn.classList.toggle("active", !showTerm);
      mobTermBtn.classList.toggle("active", showTerm);
    } else {
      workspaceEl.classList.remove("wbd-hide-mob");
      terminalEl.classList.remove("wbd-hide-mob");
    }
  }

  function renderAll() {
    const state = store.getState();
    catalog = assembleCatalog(repoGroups, state.customTemplates);

    topbar.render();
    renderRail(state);
    syncMobileVisibility(state);

    for (const [id, el] of Object.entries(paneMap)) {
      el.style.display = state.activeNav === id ? "block" : "none";
    }

    if (state.activeNav === "webos") webosView.render();
    else if (state.activeNav === "commands") commandView.render();
    else if (state.activeNav === "files") filesView.render();
    else if (state.activeNav === "apps") appsView.render();
    else if (state.activeNav === "tm") tmView.render();

    terminalDock.render();
    schedulePushServerState();
    lastRenderedNav = state.activeNav;
  }

  store.subscribe(renderAll);
  window.addEventListener("resize", () => syncMobileVisibility(store.getState()));

  renderAll();

  // Initial background probe for own backend server (:18999)
  const firstHealth = await probeAgent(store.getState().agentBaseUrl, { silent: true });
  if (!firstHealth.online && !runtime.isSelfHosted) {
    const altUrl = store.getState().agentBaseUrl.includes("10.0.2.2")
      ? "http://127.0.0.1:18999"
      : "http://10.0.2.2:18999";
    const altHealth = await checkAgentHealth(altUrl, store.getState().agentToken, 1600);
    if (altHealth.online) {
      const patch = { agentBaseUrl: altUrl, agentHealth: altHealth };
      if (altHealth.info && altHealth.info.downloads) {
        if (!store.getState().terminalCwd) patch.terminalCwd = altHealth.info.downloads;
        if (!store.getState().fsPath) patch.fsPath = altHealth.info.downloads;
      }
      store.setState(patch);
    }
  }
}

bootstrapApp();
