import { createStore } from "./core/state.js";
import { createLogBlackBox } from "./core/log-blackbox.js";
import { parseIgnitionHash, buildMiniIgnitionCommand, buildDetachedTmBootstrapCommand } from "./core/ignition-profile.js";
import {
  agentPost,
  detectDefaultUrls,
  checkAgentHealth,
  autoProbeAgentUrls,
  checkKeeperStatus,
  callKeeperAction,
  fetchTailscaleStatus,
  openAgentFirewall,
  logoutTailscale,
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
import { executeFrontendTemplate, previewFrontendTemplate } from "./core/frontend-lab.js";
import { showToast } from "./ui/dom.js";
import { setSessionSshClientKey } from "./core/vault.js";
import { createTopbar } from "./ui/topbar.js";
import { createWebOsView } from "./ui/webos-view.js";
import { createCommandView } from "./ui/command-view.js";
import { createFilesView } from "./ui/files-view.js";
import { createLogsView } from "./ui/logs-view.js";
import { createAppsView } from "./ui/apps-view.js";
import { createTmBootstrapView, buildBootstrapCommand } from "./ui/tm-bootstrap-view.js";
import { createTerminalDock } from "./ui/terminal-dock.js";

const NAV_ITEMS = [
  { id: "webos", icon: "🖥️", label: "系统" },
  { id: "commands", icon: "⚡", label: "命令" },
  { id: "files", icon: "📁", label: "文件" },
  { id: "logs", icon: "📜", label: "日志" },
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
  "ignitionConfig",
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
  let vaultData = null;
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
  try {
    vaultData = await fetchJsonResource(new URL("config/vault.enc.json", runtime.baseRoot).toString());
  } catch (_) {}

  const store = createStore(runtime);
  const hashPatch = parseIgnitionHash(window.location.hash || "");
  if (hashPatch) {
    const patch = {};
    if (hashPatch.ignitionConfig) patch.ignitionConfig = hashPatch.ignitionConfig;
    if (hashPatch.selectedSoftwareIds) patch.selectedSoftwareIds = hashPatch.selectedSoftwareIds;
    if (hashPatch.softwareInstallMode) patch.softwareInstallMode = hashPatch.softwareInstallMode;
    if (hashPatch.softwareMirror !== undefined) patch.softwareMirror = hashPatch.softwareMirror;
    if (hashPatch.softwareAutoLaunch !== undefined) patch.softwareAutoLaunch = hashPatch.softwareAutoLaunch;
    if (hashPatch.deployProfilePatch) {
      patch.deployProfile = { ...store.getState().deployProfile, ...hashPatch.deployProfilePatch };
    }
    patch.activeNav = "webos";
    store.setState(patch, { persist: true, notify: false });
  }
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
  window.__WEB_BRIDGE_FULL_MOUNTED__ = true;
  if (typeof runtime._unmountMini === "function") {
    try { runtime._unmountMini(); } catch (_) {}
  }
  const staleMiniStyle = document.getElementById("wb-mini-style");
  if (staleMiniStyle) staleMiniStyle.remove();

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
          <div id="pane-logs" style="height:100%;display:none"></div>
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
    logs: appEl.querySelector("#pane-logs"),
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
  let logsView;
  let appsView;
  let commandView;
  const logBlackBox = createLogBlackBox();
  logBlackBox.hydrate();
  let stateSyncTimer = null;
  let lastSyncedJson = "";
  let applyingRemoteState = false;
  let keeperState = { online: false, baseUrl: "", info: null };

  async function probeKeeper(overrideUrl) {
    const s = store.getState();
    const kp = (s.agentHealth && s.agentHealth.info && s.agentHealth.info.keeperPort) || 18998;
    const res = await checkKeeperStatus(overrideUrl || s.agentBaseUrl, s.agentToken, kp, 1800);
    keeperState = res;
    if (webosView && store.getState().activeNav === "webos") {
      webosView.render();
    }
    return res;
  }

  async function runKeeperAction(action) {
    const s = store.getState();
    const kp = (s.agentHealth && s.agentHealth.info && s.agentHealth.info.keeperPort) || 18998;
    const labelMap = { restart: "重启 WebOS", rollback: "原子回滚上一版", upgrade: "守护原子热更新" };
    const lbl = labelMap[action] || action;
    showToast(`🛡️ 正在经守护端口 :${kp} 执行「${lbl}」...`, 12000);
    try {
      const res = await callKeeperAction(
        s.agentBaseUrl,
        s.agentToken,
        action,
        action === "upgrade" ? { baseUrl: runtime.baseRoot } : {},
        kp
      );
      if (res && res.ok) {
        showToast(`✅ ${lbl}完成！正在重连并刷新页面...`, 2600);
        await probeAgent(s.agentBaseUrl, { silent: true });
        await probeKeeper(s.agentBaseUrl);
        if (action === "upgrade" || action === "rollback") {
          setTimeout(() => location.reload(), 650);
        }
      } else {
        showToast(`⚠️ ${lbl}未成功: ${(res && res.error) || "请查看救援台日志"}`, 4500);
      }
    } catch (err) {
      showToast(`守护操作失败: ${err.message}`, 4500);
    }
  }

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
            if (k === "deployProfile") {
              const mergedDp = { ...s.deployProfile, ...res.state[k] };
              // Never let an empty remote secret overwrite a freshly unlocked local tsAuthKey / githubToken!
              if (!mergedDp.tsAuthKey && s.deployProfile && s.deployProfile.tsAuthKey) {
                mergedDp.tsAuthKey = s.deployProfile.tsAuthKey;
              }
              if (!mergedDp.githubToken && s.deployProfile && s.deployProfile.githubToken) {
                mergedDp.githubToken = s.deployProfile.githubToken;
              }
              patch[k] = mergedDp;
            } else if (k === "ignitionConfig") {
              patch[k] = { ...s.ignitionConfig, ...res.state[k] };
            } else {
              patch[k] = res.state[k];
            }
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
      if (logsView) logsView.resetLoaded();
      if (webosView) webosView.resetLoaded();
      if (health.info && Array.isArray(health.info.capabilities) && health.info.capabilities.includes("logs-blackbox")) {
        logBlackBox.connect(targetUrl, s.agentToken);
      }
      refreshTailscaleStatus({ notify: true });
      pullOrSeedServerState({ toast: false });
    }
    probeKeeper(targetUrl);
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
      if (logsView) logsView.resetLoaded();
      if (found.health && found.health.info && Array.isArray(found.health.info.capabilities) && found.health.info.capabilities.includes("logs-blackbox")) {
        logBlackBox.connect(found.url, s.agentToken);
      }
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

  async function runFrontendTemplate({ template, values } = {}) {
    if (!template) return null;
    const timestamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    const startedAt = performance.now();
    const taskId = "fe_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    const commandPreview = previewFrontendTemplate(template, values || {});
    const headerPrefix = `$ [${timestamp}] ${template.title} (Frontend · 纯前端/无需后端)\n${"─".repeat(44)}\n`;

    store.setState(
      {
        runningTask: {
          taskId,
          title: template.title,
          backend: "frontend",
          startedAt: Date.now(),
          liveText: headerPrefix + "⏳ 正在浏览器内执行（不请求后端）...\n"
        },
        mobilePane: window.innerWidth <= 960 ? "terminal" : store.getState().mobilePane
      },
      { persist: false, notify: true }
    );
    if (terminalDock) terminalDock.showOutputTab();

    const res = await executeFrontendTemplate(template, values || {}, {
      onLog: (text) => {
        const cur = store.getState().runningTask;
        if (cur && cur.taskId === taskId) {
          cur.liveText = headerPrefix + text;
          if (terminalDock) terminalDock.updateLiveOutput(cur.liveText);
        }
      }
    });

    const result = {
      id: taskId,
      backend: "frontend",
      ok: Boolean(res.ok),
      httpStatus: 0,
      exitCode: res.ok ? 0 : 1,
      durationMs: Math.round(performance.now() - startedAt),
      timestamp,
      title: template.title,
      apiLabel: "Frontend · 纯前端",
      baseUrl: "",
      cwd: "",
      command: commandPreview,
      outputText: res.outputText || "",
      rawText: res.outputText || "",
      rawJson: null,
      isJson: false,
      diagnostics: null
    };
    store.setState({ runningTask: null }, { persist: false, notify: false });
    store.addHistoryEntry(result);
    if (terminalDock) terminalDock.showOutputTab();
    return result;
  }

  async function upgradeOwnServer({ port, token } = {}) {
    const s = store.getState();
    // Prefer out-of-band :18998 Keeper atomic staging upgrade + auto-rollback when available!
    if (keeperState && keeperState.online) {
      await runKeeperAction("upgrade");
      return;
    }
    if (!s.agentHealth || !s.agentHealth.online) {
      showToast("尚未连接自有服务端，请先通过 Mini 命令或 59997 启动");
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

  function runMultiThreadDeploy({ items, selectedIds, mode = "scoop", mirror = "https://gh-proxy.com/", concurrency = 4, autoLaunch = true }) {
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
      if (appsView) appsView.refreshApps({ force: true });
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

  let autoWatchTimer = null;
  let autoWatchAttempts = 0;
  let pendingAutoIgnite = false;

  const autoBootCfg = (endpointsConfig && endpointsConfig.autoBoot) || {};
  const defaultKeeperPort = Number(autoBootCfg.keeperPort || endpointsConfig.defaultKeeperPort) || 18998;
  const defaultWebosPort = Number(autoBootCfg.webosPort || endpointsConfig.defaultAgentPort) || 18999;

  function getAutoBootPolicy() {
    const repoEnabled = autoBootCfg.enabled !== false;
    const userEnabled = store.getState().autoBootOn59997 !== false;
    return {
      repoEnabled,
      userEnabled,
      effectiveEnabled: repoEnabled && userEnabled,
      keeperPort: defaultKeeperPort,
      webosPort: defaultWebosPort
    };
  }

  function stopAutoWatch() {
    if (autoWatchTimer) {
      clearInterval(autoWatchTimer);
      autoWatchTimer = null;
      autoWatchAttempts = 0;
      if (webosView) webosView.render();
    }
  }

  function startAutoWatch({ port = defaultWebosPort, keeperPort = defaultKeeperPort, autoIgniteOnConnect = false, preferredHost = "" } = {}) {
    stopAutoWatch();
    if (autoIgniteOnConnect) pendingAutoIgnite = true;
    autoWatchAttempts = 0;
    const hostList = Array.from(new Set([preferredHost, "127.0.0.1", "10.0.2.2"].filter(Boolean)));
    const agentCandidates = hostList.map((h) => `http://${h}:${port}`);
    let lastKeeperLog = "";
    let keeperKickTriggered = false;

    const tick = async () => {
      autoWatchAttempts += 1;
      if (autoWatchAttempts > 65) {
        stopAutoWatch();
        showToast("自动接管等待超时，可查看右侧终端日志或点击顶部「连接」", 4000);
        return;
      }
      if (webosView && store.getState().activeNav === "webos") {
        webosView.updateWatchCounter(autoWatchAttempts);
      }
      const curTok = store.getState().agentToken;

      // 1. Check Full WebOS (:18999) first — instant handover as soon as Stage 2 is up!
      for (const u of agentCandidates) {
        const h = await checkAgentHealth(u, curTok, 1400);
        if (h.online) {
          const shouldIgnite = Boolean(autoIgniteOnConnect || pendingAutoIgnite);
          pendingAutoIgnite = false;
          stopAutoWatch();
          const patch = {
            agentBaseUrl: u,
            backendMode: "agent",
            agentHealth: h,
            activeNav: "webos"
          };
          if (h.info && h.info.downloads) {
            if (!store.getState().terminalCwd) patch.terminalCwd = h.info.downloads;
            if (!store.getState().fsPath) patch.fsPath = h.info.downloads;
          }
          store.setState(patch);
          await pullOrSeedServerState({ toast: false });
          refreshTailscaleStatus({ silent: true });
          probeKeeper(u);
          if (webosView) {
            webosView.resetLoaded();
            await webosView.refreshAll({ silent: true });
          }
          if (shouldIgnite && webosView) {
            showToast(`🚀 Stage 2 WebOS (${u}) 上线，正在自动触发 Stage 3 全栈点火...`, 4500);
            await webosView.triggerBackendIgnition({ force: false });
          } else {
            showToast(`🎉 完整 WebOS (:18999) 已自动上线接管 (${u})！`, 4200);
          }
          return;
        }
      }

      // 2. Poll Stage 1 Mini Keeper (:18998) — ZERO 59997 traffic! Live-stream Stage 2 install progress.
      for (const h of hostList) {
        const kRes = await checkKeeperStatus(`http://${h}:${port}`, curTok, keeperPort, 1400);
        if (kRes.online && kRes.info) {
          const wasOffline = !keeperState.online;
          keeperState = kRes;
          if (wasOffline) {
            showToast(`🛡️ Stage 1 守护端口 (:${keeperPort}) 已上线！正由守护进程部署完整 WebOS (:${port})...`, 4000);
            if (webosView && store.getState().activeNav === "webos") webosView.render();
          }

          const kLog = String(kRes.info.upgradeLogTail || "").trim();
          if (kLog && kLog !== lastKeeperLog) {
            lastKeeperLog = kLog;
            store.setState(
              {
                lastResult: {
                  id: "keeper_boot_" + Date.now(),
                  backend: "agent",
                  ok: kRes.info.opPhase !== "failed",
                  httpStatus: 200,
                  exitCode: kRes.info.opPhase === "failed" ? 1 : 0,
                  durationMs: 0,
                  timestamp: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
                  title:
                    kRes.info.opPhase === "uninstalling_defender"
                      ? `🧹 Stage 1 守护 (:${keeperPort}) 正在执行 uninstall.ps1 并等待结束...`
                      : `🛡️ Stage 1 守护 (:${keeperPort}) 正在部署 WebOS (:${port}) [${kRes.info.opPhase || "running"}]`,
                  apiLabel: `Keeper :${keeperPort}`,
                  baseUrl: kRes.baseUrl,
                  cwd: "",
                  command: `POST ${kRes.baseUrl}/api/keeper/upgrade`,
                  outputText: kLog,
                  rawText: kLog,
                  rawJson: null,
                  isJson: false,
                  diagnostics: null
                }
              },
              { persist: false, notify: true }
            );
          }

          // If Keeper is online & idle while :18999 is down, instruct Keeper once to start/install :18999!
          if (!kRes.info.opInProgress && !keeperKickTriggered) {
            if (kRes.info.opPhase === "failed") {
              stopAutoWatch();
              showToast(`❌ 守护端口 :${keeperPort} 部署 :${port} 失败，可在卡片直接点「⚡ 原子重装最新」重试`, 5200);
              return;
            }
            keeperKickTriggered = true;
            try {
              if (kRes.info.hasInstalledWebos && kRes.info.opPhase === "idle") {
                await callKeeperAction(`http://${h}:${port}`, curTok, "restart", {}, keeperPort);
              } else if (kRes.info.opPhase === "idle") {
                await callKeeperAction(
                  `http://${h}:${port}`,
                  curTok,
                  "upgrade",
                  { async: true, baseUrl: runtime.baseRoot },
                  keeperPort
                );
              }
            } catch (_) {}
          }
          break;
        }
      }
    };
    autoWatchTimer = setInterval(tick, 1800);
    tick();
  }

  function bootstrapViaTm({
    tmBaseUrl,
    port = defaultWebosPort,
    keeperPort = defaultKeeperPort,
    token = "",
    autoIgnite = false,
    isAutoBoot = false
  }) {
    let host = "127.0.0.1";
    try {
      host = new URL(tmBaseUrl).hostname || "127.0.0.1";
    } catch (_) {}
    if (autoIgnite) pendingAutoIgnite = true;

    // Strict 2-Stage Rocket: 59997 ONLY downloads 1 tiny 22 KB wb_keeper.py & spawns :18998 (--auto-bootstrap),
    // returning in ~1.5s and permanently retiring 59997!
    const cmd = buildDetachedTmBootstrapCommand({
      baseRoot: runtime.baseRoot,
      port,
      keeperPort,
      token,
      autoBootstrap: true,
      autoUninstallDefender: autoBootCfg.autoUninstallDefender !== false
    });
    const runPromise = runCommand({
      title: isAutoBoot
        ? `🤖 自动检测 59997 · 启动 Stage 1 守护 (:${keeperPort} → :${port})`
        : autoIgnite
        ? `🚀 多级火箭 Stage 1 · 启动守护 (:${keeperPort} → :${port})`
        : `通过 59997 启动 Stage 1 守护 (:${keeperPort})`,
      command: cmd,
      shell: "ps",
      timeoutMs: 25000,
      forceBackend: "taskmanager",
      baseUrlOverride: tmBaseUrl
    });

    runPromise.then(async (res) => {
      if (res && res.ok) {
        showToast(`🛡️ Stage 1 守护 (:${keeperPort}) 已拉起，59997 退役，正在自动部署完整 WebOS (:${port})...`, 4500);
      } else {
        showToast(`59997 引导返回异常，继续探测 :${keeperPort} / :${port} 状态`, 4500);
      }
      startAutoWatch({
        port,
        keeperPort,
        autoIgniteOnConnect: Boolean(autoIgnite || pendingAutoIgnite),
        preferredHost: host
      });
    });
  }

  function oneClickIgnite({ tmBaseUrl, port = defaultWebosPort, token = "" } = {}) {
    const s = store.getState();
    if (s.agentHealth && s.agentHealth.online && webosView) {
      store.setState({ activeNav: "webos" });
      webosView.triggerBackendIgnition({ force: false });
      return;
    }
    pendingAutoIgnite = true;
    // If Stage 1->2 auto-boot watcher is ALREADY in flight, never fire a duplicate 59997 call!
    if (autoWatchTimer) {
      showToast(`✅ 口令已就绪，已排队等待 :${port} 上线后自动接续全栈点火（Tailscale + 直链 OpenSSH + 装机）`, 4200);
      if (webosView && store.getState().activeNav === "webos") webosView.render();
      return;
    }
    // If Stage 1 Keeper (:18998) is ALREADY online, skip 59997 completely and drive :18998 -> :18999!
    if (keeperState && keeperState.online) {
      let kHost = "127.0.0.1";
      try {
        kHost = new URL(keeperState.baseUrl).hostname || "127.0.0.1";
      } catch (_) {}
      showToast(`🛡️ :${defaultKeeperPort} 守护已在线，跳过 59997 直接由守护拉起 :${port} 并点火...`, 4000);
      startAutoWatch({ port, keeperPort: defaultKeeperPort, autoIgniteOnConnect: true, preferredHost: kHost });
      return;
    }
    bootstrapViaTm({
      tmBaseUrl: tmBaseUrl || s.tmBaseUrl,
      port,
      keeperPort: defaultKeeperPort,
      token: token !== undefined ? token : s.agentToken,
      autoIgnite: true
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
      try {
        vaultData = await fetchJsonResource(new URL("config/vault.enc.json", targetRoot).toString(), true);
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
    },
    onLogoutTailscale: async () => {
      const s = store.getState();
      const res = await logoutTailscale(s.agentBaseUrl, s.agentToken);
      await refreshTailscaleStatus({ notify: false });
      return res;
    }
  });

  webosView = createWebOsView({
    container: paneMap.webos,
    store,
    getSoftwareCatalog: () => softwareCatalog,
    getVaultObject: () => vaultData,
    getAutoWatchState: () => ({ watching: Boolean(autoWatchTimer), attempts: autoWatchAttempts, pendingIgnite: pendingAutoIgnite }),
    getKeeperState: () => keeperState,
    getAutoBootPolicy: () => getAutoBootPolicy(),
    onStartAutoWatch: (opts) => startAutoWatch(opts),
    onStopAutoWatch: () => stopAutoWatch(),
    onOneClickIgnite: (opts) => oneClickIgnite(opts),
    onKeeperAction: (act) => runKeeperAction(act),
    onVaultUnlocked: async (decrypted, { igniteNow = false } = {}) => {
      const cur = store.getState();
      const patch = {};
      let unlockedSshPrivKey = "";
      if (decrypted && decrypted.deployProfile && typeof decrypted.deployProfile === "object") {
        const dpCopy = { ...decrypted.deployProfile };
        if (dpCopy.sshClientPrivateKey) {
          unlockedSshPrivKey = String(dpCopy.sshClientPrivateKey || "");
          setSessionSshClientKey(unlockedSshPrivKey, dpCopy.sshClientPublicKey || "");
          delete dpCopy.sshClientPrivateKey;
        }
        patch.deployProfile = { ...cur.deployProfile, ...dpCopy };
      }
      if (decrypted && decrypted.ignitionConfig && typeof decrypted.ignitionConfig === "object") {
        patch.ignitionConfig = { ...cur.ignitionConfig, ...decrypted.ignitionConfig };
      }
      if (decrypted && Array.isArray(decrypted.selectedSoftwareIds)) {
        patch.selectedSoftwareIds = decrypted.selectedSoftwareIds;
      }
      if (decrypted && (decrypted.softwareInstallMode === "direct" || decrypted.softwareInstallMode === "scoop")) {
        patch.softwareInstallMode = decrypted.softwareInstallMode;
      }
      if (decrypted && typeof decrypted.softwareAutoLaunch === "boolean") {
        patch.softwareAutoLaunch = decrypted.softwareAutoLaunch;
      }
      if (decrypted && Number(decrypted.softwareConcurrency)) {
        patch.softwareConcurrency = Number(decrypted.softwareConcurrency);
      }
      if (decrypted && decrypted.softwareMirror !== undefined) {
        patch.softwareMirror = decrypted.softwareMirror;
      }
      if (decrypted && Array.isArray(decrypted.customSoftware)) {
        patch.customSoftware = decrypted.customSoftware;
      }
      if (decrypted && decrypted.softwareOverrides && typeof decrypted.softwareOverrides === "object") {
        patch.softwareOverrides = decrypted.softwareOverrides;
      }
      if (decrypted && Array.isArray(decrypted.hiddenSoftwareIds)) {
        patch.hiddenSoftwareIds = decrypted.hiddenSoftwareIds;
      }
      store.setState(patch);
      const after = store.getState();
      if (after.agentHealth && after.agentHealth.online) {
        try {
          const snap = extractSyncableState(after);
          await saveServerState(after.agentBaseUrl, after.agentToken, snap, false);
          lastSyncedJson = JSON.stringify(snap);
        } catch (_) {}
        // Auto-arm 30s remote flyjp log sync (RAM-only key, never saved to disk) right on vault unlock!
        if (unlockedSshPrivKey) {
          try {
            await agentPost(after.agentBaseUrl, after.agentToken, "/api/logs/archive/config", {
              enabled: true,
              intervalSec: 30,
              remoteType: "ssh",
              sshHost: "flyjp",
              sshPrivateKey: unlockedSshPrivKey,
              sshConfig: (after.deployProfile && after.deployProfile.sshConfig) || "",
              pushImmediately: true
            });
            showToast("📜 已自动注入 flyjp 内存私钥并开启每 30s 日志远端归档", 3800);
            if (logsView && store.getState().activeNav === "logs") {
              logsView.refresh();
            }
          } catch (_) {}
        }
      }
      if (igniteNow) {
        oneClickIgnite();
      }
    },
    onVaultUpdated: (newVaultObj) => {
      vaultData = newVaultObj;
    },
    onIgnitionComplete: () => {
      refreshTailscaleStatus({ silent: true });
      if (appsView) appsView.refreshApps({ force: true });
    },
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
    onUpgradeOwnServer: () => upgradeOwnServer(),
    onOpenLogsCenter: () => {
      store.setState({ activeNav: "logs", mobilePane: "workspace" });
    }
  });

  commandView = createCommandView({
    container: paneMap.commands,
    store,
    getCatalog: () => catalog,
    onRunCommand: (opts) => runCommand(opts),
    onRunFrontend: (opts) => runFrontendTemplate(opts),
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
    },
    onWatchInLogs: (filePath, fileName) => {
      store.setState({ activeNav: "logs", mobilePane: "workspace" });
      if (logsView) logsView.addAndWatchPath(filePath, fileName);
    }
  });

  logsView = createLogsView({
    container: paneMap.logs,
    store,
    logBlackBox,
    onJumpToSystem: () => {
      store.setState({ activeNav: "webos", mobilePane: "workspace" });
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
    },
    onOpenDirInFiles: (dirPath) => {
      store.setState({ activeNav: "files", fsPath: dirPath, mobilePane: "workspace" });
      if (filesView) filesView.loadDir(dirPath);
    },
    onOpenVaultSync: () => {
      if (webosView && typeof webosView.openVaultSyncModal === "function") {
        webosView.openVaultSyncModal();
      }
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
    else if (state.activeNav === "logs") logsView.render();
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
  let initialOnline = false;
  const firstHealth = await probeAgent(store.getState().agentBaseUrl, { silent: true });
  initialOnline = Boolean(firstHealth && firstHealth.online);
  if (!initialOnline && !runtime.isSelfHosted) {
    const altUrl = store.getState().agentBaseUrl.includes("10.0.2.2")
      ? "http://127.0.0.1:18999"
      : "http://10.0.2.2:18999";
    const altHealth = await checkAgentHealth(altUrl, store.getState().agentToken, 1600);
    if (altHealth.online) {
      initialOnline = true;
      const patch = { agentBaseUrl: altUrl, agentHealth: altHealth };
      if (altHealth.info && altHealth.info.downloads) {
        if (!store.getState().terminalCwd) patch.terminalCwd = altHealth.info.downloads;
        if (!store.getState().fsPath) patch.fsPath = altHealth.info.downloads;
      }
      store.setState(patch);
      await pullOrSeedServerState({ toast: false });
      refreshTailscaleStatus({ silent: true });
    }
  }

  // Zero-Click 2-Stage Auto-Boot on Page Load (Stage 0 -> :18998 Keeper -> :18999 Full WebOS)
  // 1. Always check :18998 Keeper first.
  // 2. If :18998 is online while :18999 is offline -> automatically ask :18998 to start/install :18999.
  // 3. If :18998 is offline -> probe :59997. ONLY when :59997 exists AND autoBoot is enabled
  //    (default ON; disableable in UI or remotely via GitHub config/endpoints.json -> autoBoot.enabled=false)
  //    -> automatically fire 1.5s Stage 1 Keeper bootstrap without requiring a click!
  if (!initialOnline) {
    const policy = getAutoBootPolicy();
    const curState = store.getState();
    const kHosts = !runtime.isSelfHosted
      ? Array.from(
          new Set([
            (() => { try { return new URL(curState.agentBaseUrl).hostname; } catch (_) { return "127.0.0.1"; } })(),
            "127.0.0.1",
            "10.0.2.2"
          ])
        )
      : [(() => { try { return new URL(curState.agentBaseUrl).hostname; } catch (_) { return "127.0.0.1"; } })()];

    let foundKeeper = null;
    for (const kh of kHosts) {
      const kr = await checkKeeperStatus(`http://${kh}:${policy.webosPort}`, curState.agentToken, policy.keeperPort, 1500);
      if (kr.online) {
        foundKeeper = { host: kh, res: kr };
        keeperState = kr;
        if (webosView && store.getState().activeNav === "webos") webosView.render();
        break;
      }
    }

    if (foundKeeper) {
      if (policy.effectiveEnabled && !runtime.isSelfHosted) {
        showToast(`🛡️ 检测到 Stage 1 守护 (:${policy.keeperPort}) 在线，正在自动拉起完整 WebOS (:${policy.webosPort})...`, 4000);
        startAutoWatch({
          port: policy.webosPort,
          keeperPort: policy.keeperPort,
          autoIgniteOnConnect: Boolean(hashPatch && hashPatch.autoStartOnHash),
          preferredHost: foundKeeper.host
        });
      }
    } else {
      // :18998 is offline -> probe 59997 (on configured host, plus 10.0.2.2 / 127.0.0.1 when on fixed remote URL)
      const tmCandidates = !runtime.isSelfHosted
        ? Array.from(new Set([curState.tmBaseUrl, "http://127.0.0.1:59997", "http://10.0.2.2:59997"].filter(Boolean)))
        : [curState.tmBaseUrl].filter(Boolean);

      let foundTm = null;
      for (const tu of tmCandidates) {
        const tmProbe = executeTaskManagerSyncStart({
          baseUrl: tu,
          shell: "ps",
          command: "$PSVersionTable.PSVersion.Major",
          title: "Stage 0 探测 59997",
          timeoutMs: 2500
        });
        const r = await tmProbe.promise;
        if (r && r.ok) {
          foundTm = { url: tu, latencyMs: r.durationMs || null };
          break;
        }
      }

      store.setState(
        {
          tmBaseUrl: foundTm ? foundTm.url : curState.tmBaseUrl,
          tmHealth: {
            status: foundTm ? "ok" : "fail",
            online: Boolean(foundTm),
            latencyMs: foundTm ? foundTm.latencyMs : null,
            message: foundTm ? "在线" : "未发现"
          }
        },
        { persist: false, notify: true }
      );

      // Auto-boot ONLY when 59997 exists, not already self-hosted, and enabled (both GitHub config & local switch)
      if (foundTm && !runtime.isSelfHosted && policy.effectiveEnabled) {
        let recentBoot = false;
        try {
          const lastTs = Number(sessionStorage.getItem("wb_autoboot_59997_ts") || "0");
          if (Date.now() - lastTs < 45000) recentBoot = true;
          else sessionStorage.setItem("wb_autoboot_59997_ts", String(Date.now()));
        } catch (_) {}

        if (recentBoot) {
          let fh = "127.0.0.1";
          try { fh = new URL(foundTm.url).hostname || "127.0.0.1"; } catch (_) {}
          startAutoWatch({
            port: policy.webosPort,
            keeperPort: policy.keeperPort,
            autoIgniteOnConnect: Boolean(hashPatch && hashPatch.autoStartOnHash),
            preferredHost: fh
          });
        } else {
          showToast(
            `🤖 检测到 59997 在线且 :${policy.keeperPort} 未启，免点击自动两段点火 (:${policy.keeperPort} → :${policy.webosPort})...`,
            4600
          );
          bootstrapViaTm({
            tmBaseUrl: foundTm.url,
            port: policy.webosPort,
            keeperPort: policy.keeperPort,
            token: curState.agentToken,
            autoIgnite: Boolean(hashPatch && hashPatch.autoStartOnHash),
            isAutoBoot: true
          });
        }
      }
    }
  }

  if (hashPatch) {
    showToast("🚀 已从专属链接加载多级火箭点火蓝图", 3600);
    if (hashPatch.autoStartOnHash && initialOnline && webosView) {
      const curH = store.getState().agentHealth;
      const ignSt = curH && curH.info && curH.info.ignition && curH.info.ignition.status;
      if (!ignSt || ignSt === "idle") {
        webosView.triggerBackendIgnition({ force: false });
      }
    }
  }
}

bootstrapApp().catch((err) => {
  const appEl = document.getElementById("app");
  if (appEl) {
    appEl.innerHTML = `<div style="font:14px/1.6 system-ui,'Microsoft YaHei',sans-serif;max-width:560px;margin:48px auto;padding:20px 24px;border-radius:12px;background:#fef2f2;border:1px solid #fecaca;color:#991b1b"><strong>⚠️ Web Bridge 初始化异常</strong><div style="margin-top:6px;font-size:13px;word-break:break-all">${String(err && err.stack ? err.stack : err)}</div><div style="margin-top:10px"><a href="http://127.0.0.1:18999/" style="color:#2563eb">↗ 打开本地同源 http://127.0.0.1:18999/</a></div></div>`;
  }
});
