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

const DEFAULT_PERSISTED = {
  backendMode: "agent", // "agent" (:18999 own server) | "taskmanager" (:59997 fallback)
  agentBaseUrl: "",     // auto-filled on boot (same-origin or 127.0.0.1:18999 / 10.0.2.2:18999)
  agentToken: "",
  tmBaseUrl: "",        // auto-filled on boot (127.0.0.1:59997 / 10.0.2.2:59997)
  activeNav: "commands", // "commands" | "files" | "apps" | "tm"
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
    "ts-install",
    "sshd-standalone",
    "app-list",
    "env-reproduce-snapshot"
  ],
  customTemplates: [],
  history: [],
  timeoutMs: 180000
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
          history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : []
        };
      }
    } catch (_) {}
  }

  let state = {
    ...persisted,
    searchQuery: "",
    mobilePane: "workspace", // "workspace" | "terminal"
    runningTask: null,       // { taskId, title, backend, startedAt, liveText }
    lastResult: null,
    agentHealth: { status: "idle", online: false, info: null, latencyMs: null, message: "未连接" },
    tmHealth: { status: "idle", online: false, latencyMs: null, message: "未检测" },
    openFile: null,          // { path, name, content, savedContent, encoding, dirty }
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
      timeoutMs: state.timeoutMs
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
    if (idx >= 0) {
      list[idx] = tpl;
    } else {
      list.unshift(tpl);
    }
    setState({ customTemplates: list });
  }

  function deleteCustomTemplate(templateId) {
    setState({
      customTemplates: state.customTemplates.filter((item) => item.id !== templateId)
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
    deleteCustomTemplate
  };
}
