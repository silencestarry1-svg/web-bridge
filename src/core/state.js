import { DEFAULT_IGNITION_CONFIG } from "./ignition-profile.js";

const STORAGE_KEY = "web_bridge_v3_0_state";
const MAX_HISTORY = 45;

const memoryFallback = new Map();

function readStorage(key) {
  try {
    return window.localStorage.getItem(key);
  } catch (_) {
    return memoryFallback.get(key) || null;
  }
}

function writeStorage(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch (_) {
    memoryFallback.set(key, value);
  }
}

export const DEFAULT_DEPLOY_PROFILE = {
  defaultShell: "powershell.exe",
  quteStartUrl: "http://127.0.0.1:18999/",
  gitName: "",
  gitEmail: "",
  tsAuthKey: "",
  tsHostname: "",
  tsAcceptRoutes: false,
  sshPubKeys:
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIND28CkMRvrlVHaYB8ZaHF42AfXSZ9s6B7sJsji7J/mC administrator@TOC-2022-TEST1\n" +
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFdxBu5vEIuiuMXD4f7IbFbT2ADGfayvqOc+K1iVDzfv win11-yx4cvs9he\\administrator@TOC-2022-TEST1\n" +
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd370g2q1qL9XIw7UWrNcpiqlloi1zlw5H1y5Yfsbyt sky@DESKTOP-0A0V7FI\n" +
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAzO/FIC666qVFvs8Fit7YGfQ9u0xLiRDpU2pBl/QFzF sky@DESKTOP-HM4H8AG",
  sshConfig:
    "Host flyjp\n" +
    "    HostName 20.89.120.152\n" +
    "    Port 22\n" +
    "    User azureuser\n" +
    "    IdentityFile ~/.ssh/id_ed25519\n" +
    "    IdentitiesOnly yes\n" +
    "    StrictHostKeyChecking accept-new\n" +
    "    ServerAliveInterval 30\n" +
    "    ServerAliveCountMax 3\n" +
    "    ExitOnForwardFailure yes\n",
  pipPackages: "requests httpx rich",
  envVars: "",
  postScript: "",
  githubToken: "",
  githubRepo: "silencestarry1-svg/web-bridge",
  githubBranch: "main",
  mcloudCookie: "",
  mcloudParentDirId: "/",
  frpServerAddr: "20.89.120.152",
  frpServerPort: 7000,
  frpToken: ""
};

const DEFAULT_PERSISTED = {
  backendMode: "agent",
  agentBaseUrl: "",
  agentToken: "",
  tmBaseUrl: "",
  activeNav: "webos",
  activeGroupId: "all",
  selectedTemplateId: "run-check-health",
  terminalShell: "ps",
  terminalCwd: "",
  terminalWidthPx: 480,
  fsPath: "",
  paramValues: {},
  favorites: [
    "run-check-health",
    "wb-install",
    "software-batch-deploy",
    "ts-install",
    "sshd-standalone",
    "env-reproduce-snapshot"
  ],
  customTemplates: [],
  history: [],
  timeoutMs: 180000,
  // Unified Software Table & Auto-Config Deployment state
  selectedSoftwareIds: ["wezterm", "neovim"],
  softwareInstallMode: "scoop", // "scoop" (default for ignition) | "direct" (manual card)
  softwareConcurrency: 4,
  softwareMirror: "https://gh-proxy.com/",
  softwareAutoLaunch: true,
  customSoftware: [],
  softwareOverrides: {}, // per-id overrides for built-in rows (url, silentArgs, scoop, postScript, autoLaunch, launchExe)
  hiddenSoftwareIds: [],
  deployProfile: { ...DEFAULT_DEPLOY_PROFILE },
  ignitionConfig: { ...DEFAULT_IGNITION_CONFIG },
  autoBootOn59997: true,
  // Tailscale linkage saved remote nodes
  tailscaleNodes: [] // [{ id, name, ip, port, token }]
};

export function createStore(initialRuntime = {}) {
  let persisted = { ...DEFAULT_PERSISTED };
  const raw = readStorage(STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        persisted = {
          ...DEFAULT_PERSISTED,
          ...parsed,
          paramValues: parsed.paramValues && typeof parsed.paramValues === "object" ? parsed.paramValues : {},
          favorites: Array.isArray(parsed.favorites) ? parsed.favorites : DEFAULT_PERSISTED.favorites,
          customTemplates: Array.isArray(parsed.customTemplates) ? parsed.customTemplates : [],
          history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : [],
          selectedSoftwareIds: Array.isArray(parsed.selectedSoftwareIds)
            ? parsed.selectedSoftwareIds
            : DEFAULT_PERSISTED.selectedSoftwareIds,
          customSoftware: Array.isArray(parsed.customSoftware) ? parsed.customSoftware : [],
          softwareOverrides:
            parsed.softwareOverrides && typeof parsed.softwareOverrides === "object" ? parsed.softwareOverrides : {},
          hiddenSoftwareIds: Array.isArray(parsed.hiddenSoftwareIds) ? parsed.hiddenSoftwareIds : [],
          deployProfile: {
            ...DEFAULT_DEPLOY_PROFILE,
            ...(parsed.deployProfile && typeof parsed.deployProfile === "object" ? parsed.deployProfile : {})
          },
          ignitionConfig: {
            ...DEFAULT_IGNITION_CONFIG,
            ...(parsed.ignitionConfig && typeof parsed.ignitionConfig === "object" ? parsed.ignitionConfig : {})
          },
          tailscaleNodes: Array.isArray(parsed.tailscaleNodes) ? parsed.tailscaleNodes : []
        };
      }
    } catch (_) {}
  }

  if (persisted && typeof persisted.softwareMirror === "string" && persisted.softwareMirror.includes("ghfast.top")) {
    persisted.softwareMirror = "https://gh-proxy.com/";
  }

  let state = {
    ...persisted,
    searchQuery: "",
    mobilePane: "workspace",
    runningTask: null,
    lastResult: null,
    agentHealth: { status: "idle", online: false, info: null, latencyMs: null, message: "未连接" },
    tmHealth: { status: "idle", online: false, latencyMs: null, message: "未检测" },
    tailscaleStatus: null, // live response from GET /api/tailscale/status
    openFile: null,
    appsSubTab: "deploy", // "deploy" | "apps" | "procs" | "clipboard"
    runtime: {
      mode: "local",
      isSelfHosted: false,
      sha: "local",
      sourceLabel: "Local",
      baseRoot: "./",
      ...initialRuntime
    }
  };

  const listeners = new Set();

  function savePersisted() {
    const snapshot = {
      backendMode: state.backendMode,
      agentBaseUrl: state.agentBaseUrl,
      agentToken: state.agentToken,
      tmBaseUrl: state.tmBaseUrl,
      activeNav: state.activeNav,
      activeGroupId: state.activeGroupId,
      selectedTemplateId: state.selectedTemplateId,
      terminalShell: state.terminalShell,
      terminalCwd: state.terminalCwd,
      terminalWidthPx: state.terminalWidthPx,
      fsPath: state.fsPath,
      paramValues: state.paramValues,
      favorites: state.favorites,
      customTemplates: state.customTemplates,
      history: state.history.slice(0, MAX_HISTORY),
      timeoutMs: state.timeoutMs,
      selectedSoftwareIds: state.selectedSoftwareIds,
      softwareInstallMode: state.softwareInstallMode,
      softwareConcurrency: state.softwareConcurrency,
      softwareMirror: state.softwareMirror,
      softwareAutoLaunch: state.softwareAutoLaunch,
      customSoftware: state.customSoftware,
      softwareOverrides: state.softwareOverrides,
      hiddenSoftwareIds: state.hiddenSoftwareIds,
      deployProfile: state.deployProfile,
      ignitionConfig: state.ignitionConfig,
      tailscaleNodes: state.tailscaleNodes
    };
    writeStorage(STORAGE_KEY, JSON.stringify(snapshot));
  }

  function setState(patch, options = { persist: true, notify: true }) {
    const nextPatch = typeof patch === "function" ? patch(state) : patch;
    state = { ...state, ...nextPatch };
    if (options.persist !== false) {
      savePersisted();
    }
    if (options.notify !== false) {
      for (const listener of listeners) {
        try {
          listener(state);
        } catch (err) {
          console.error("[Store listener error]", err);
        }
      }
    }
    return state;
  }

  function getState() {
    return state;
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function setTemplateParam(templateId, key, value) {
    const prev = state.paramValues[templateId] || {};
    setState(
      {
        paramValues: {
          ...state.paramValues,
          [templateId]: { ...prev, [key]: value }
        }
      },
      { persist: true, notify: false }
    );
  }

  function toggleFavorite(templateId) {
    const exists = state.favorites.includes(templateId);
    const favorites = exists
      ? state.favorites.filter((id) => id !== templateId)
      : [templateId, ...state.favorites];
    setState({ favorites });
  }

  function addHistoryEntry(entry) {
    const history = [entry, ...state.history].slice(0, MAX_HISTORY);
    setState({ history, lastResult: entry });
  }

  function clearHistory() {
    setState({ history: [] });
  }

  function upsertCustomTemplate(tpl) {
    const list = [...state.customTemplates];
    const idx = list.findIndex((item) => item.id === tpl.id);
    if (idx >= 0) list[idx] = tpl;
    else list.unshift(tpl);
    setState({ customTemplates: list });
  }

  function deleteCustomTemplate(templateId) {
    setState({
      customTemplates: state.customTemplates.filter((item) => item.id !== templateId)
    });
  }

  function updateDeployProfile(patch, notify = false) {
    setState(
      { deployProfile: { ...state.deployProfile, ...patch } },
      { persist: true, notify }
    );
  }

  function updateIgnitionConfig(patch, notify = true) {
    setState(
      { ignitionConfig: { ...state.ignitionConfig, ...patch } },
      { persist: true, notify }
    );
  }

  function toggleSoftwareSelected(id) {
    const set = new Set(state.selectedSoftwareIds || []);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    setState({ selectedSoftwareIds: Array.from(set) });
  }

  function upsertCustomSoftware(item) {
    const list = [...(state.customSoftware || [])];
    const idx = list.findIndex((x) => x.id === item.id);
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    const sel = new Set(state.selectedSoftwareIds || []);
    sel.add(item.id);
    setState({ customSoftware: list, selectedSoftwareIds: Array.from(sel) });
  }

  function deleteSoftwareItem(id, isCustom) {
    const sel = (state.selectedSoftwareIds || []).filter((x) => x !== id);
    if (isCustom) {
      setState({
        customSoftware: (state.customSoftware || []).filter((x) => x.id !== id),
        selectedSoftwareIds: sel
      });
    } else {
      const hidden = Array.from(new Set([...(state.hiddenSoftwareIds || []), id]));
      setState({ hiddenSoftwareIds: hidden, selectedSoftwareIds: sel });
    }
  }

  function saveSoftwareOverride(id, patch) {
    setState({
      softwareOverrides: {
        ...(state.softwareOverrides || {}),
        [id]: { ...(state.softwareOverrides && state.softwareOverrides[id] ? state.softwareOverrides[id] : {}), ...patch }
      }
    });
  }

  function restoreHiddenSoftware() {
    setState({ hiddenSoftwareIds: [], softwareOverrides: {} });
  }

  function upsertTailscaleNode(node) {
    const list = [...(state.tailscaleNodes || [])];
    const idx = list.findIndex((n) => n.id === node.id || (n.ip === node.ip && String(n.port) === String(node.port)));
    if (idx >= 0) list[idx] = { ...list[idx], ...node };
    else list.unshift({ id: node.id || "ts_" + Date.now().toString(36), ...node });
    setState({ tailscaleNodes: list });
  }

  function deleteTailscaleNode(id) {
    setState({
      tailscaleNodes: (state.tailscaleNodes || []).filter((n) => n.id !== id)
    });
  }

  return {
    getState,
    setState,
    subscribe,
    setTemplateParam,
    toggleFavorite,
    addHistoryEntry,
    clearHistory,
    upsertCustomTemplate,
    deleteCustomTemplate,
    updateDeployProfile,
    updateIgnitionConfig,
    toggleSoftwareSelected,
    upsertCustomSoftware,
    saveSoftwareOverride,
    deleteSoftwareItem,
    restoreHiddenSoftware,
    upsertTailscaleNode,
    deleteTailscaleNode
  };
}
