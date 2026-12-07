const STORAGE_KEY = "web_bridge_v2_4_state";
const MAX_HISTORY = 35;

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
  selectedEnvId: null, // null means auto-detect on first run
  customBaseUrl: "",
  selectedApiId: "ps-exec",
  activeGroupId: "all",
  paramValues: {},
  favorites: [
    "deploy-wb-cli",
    "env-reproduce-snapshot",
    "install-dev-analysis-suite",
    "tailscale-oneclick-setup",
    "sshd-enable-service",
    "store-windows-terminal"
  ],
  customTemplates: [],
  history: [],
  timeoutMs: 120000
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
    } catch (_) {
      // Ignore corrupted local state
    }
  }

  let state = {
    ...persisted,
    searchQuery: "",
    mobileTab: "templates", // "templates" | "console"
    runningTaskId: null,
    pingState: { status: "idle", latencyMs: null, message: "未检测" },
    lastResult: null,
    runtime: {
      mode: "local",
      sha: "local",
      sourceLabel: "Local",
      baseRoot: "./",
      ...initialRuntime
    }
  };

  const listeners = new Set();

  function savePersisted() {
    const snapshot = {
      selectedEnvId: state.selectedEnvId,
      customBaseUrl: state.customBaseUrl,
      selectedApiId: state.selectedApiId,
      activeGroupId: state.activeGroupId,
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
    setState({
      paramValues: {
        ...state.paramValues,
        [templateId]: { ...prev, [key]: value }
      }
    }, { persist: true, notify: false });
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
