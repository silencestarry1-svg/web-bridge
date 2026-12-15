import { escapeHtml, formatBytes, copyTextSafe, showToast } from "./dom.js";
import { agentGet, agentPost, subscribeFileTailStream } from "../core/transport.js";
import { getSessionSshClientKey } from "../core/vault.js";

const CAT_LABELS = {
  all: "全部",
  webos: "WebOS",
  system: "系统事件",
  sandbox: "D盘/沙箱",
  custom: "自定义"
};

function formatAge(ageSec) {
  if (ageSec === null || ageSec === undefined) return "未生成";
  if (ageSec < 5) return "刚刚";
  if (ageSec < 60) return `${ageSec}秒前`;
  if (ageSec < 3600) return `${Math.floor(ageSec / 60)}分钟前`;
  if (ageSec < 86400) return `${Math.floor(ageSec / 3600)}小时前`;
  return `${Math.floor(ageSec / 86400)}天前`;
}

export function createLogsView({ container, store, onJumpToSystem }) {
  let watchlistData = null;
  let loading = false;
  let pushing = false;
  let categoryFilter = "all";
  let selectedId = "";
  let showConfigDrawer = false;

  // Live SSE viewer state
  let stream = null;
  let streamStatus = "idle"; // idle | connecting | streaming | error
  let streamSize = 0;
  let rawBuffer = ""; // Full unfiltered SSE log buffer (NEVER wiped by filter or disconnect!)
  let deepSearchResult = null; // Non-null when viewing a 4 MB server-side deep search snapshot
  let deepSearching = false;
  let filterQ = "";
  let tailLines = 180;
  let paused = false;
  let refreshTimer = null;

  function stopStream() {
    if (stream) {
      try {
        stream.close();
      } catch (_) {}
      stream = null;
    }
    if (streamStatus === "streaming" || streamStatus === "connecting") {
      streamStatus = "idle";
    }
  }

  function stopAutoRefresh() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  function getSelectedItem() {
    const items = (watchlistData && watchlistData.items) || [];
    if (!items.length) return null;
    const found = items.find((x) => x.id === selectedId);
    if (found) return found;
    selectedId = items[0].id;
    return items[0];
  }

  function computeDisplayedText() {
    if (deepSearchResult !== null) {
      return {
        text: deepSearchResult.text,
        matchLabel: `深搜命中 ${deepSearchResult.matchedCount} 行 (${deepSearchResult.scannedMb} MB)`,
        matchOk: deepSearchResult.matchedCount > 0,
        isFiltered: true
      };
    }
    const q = String(filterQ || "").trim().toLowerCase();
    if (!q) {
      return {
        text: rawBuffer || "(暂无日志内容，持续等待新输出...)",
        matchLabel: "",
        matchOk: true,
        isFiltered: false
      };
    }
    const lines = rawBuffer ? rawBuffer.split(/\r?\n/) : [];
    const matched = lines.filter((ln) => ln.toLowerCase().includes(q));
    return {
      text: matched.length
        ? matched.join("\n")
        : `(当前屏幕缓存的 ${lines.length} 行中未命中 "${filterQ}" — 点「🔎 深搜 4MB」扫描磁盘更早日志，或点「✕ 清除」恢复全部日志)`,
      matchLabel: `当前缓存命中 ${matched.length}/${lines.length} 行`,
      matchOk: matched.length > 0,
      isFiltered: true
    };
  }

  function updateViewerDomOnly() {
    const pre = container.querySelector("#logs-viewer-pre");
    const badge = container.querySelector("#logs-stream-badge");
    const matchBadge = container.querySelector("#logs-match-badge");
    const clearQBtn = container.querySelector("#lv-clear-q");
    const backLiveBtn = container.querySelector("#lv-back-live");
    const disp = computeDisplayedText();
    if (pre) {
      pre.textContent = disp.text;
      if (!paused) pre.scrollTop = pre.scrollHeight;
    }
    if (matchBadge) {
      if (disp.isFiltered) {
        matchBadge.style.display = "inline-flex";
        matchBadge.className = disp.matchOk ? "badge badge-green" : "badge badge-red";
        matchBadge.textContent = disp.matchLabel;
      } else {
        matchBadge.style.display = "none";
      }
    }
    if (clearQBtn) {
      clearQBtn.style.display = (filterQ.trim() || deepSearchResult !== null) ? "inline-flex" : "none";
    }
    if (backLiveBtn) {
      backLiveBtn.style.display = deepSearchResult !== null ? "inline-flex" : "none";
    }
    if (badge) {
      if (streamStatus === "streaming") {
        badge.className = "badge badge-green";
        badge.textContent = `🟢 实时跟踪中 · ${formatBytes(streamSize || 0)}`;
      } else if (streamStatus === "connecting") {
        badge.className = "badge badge-blue";
        badge.textContent = "⏳ 接入中...";
      } else if (streamStatus === "error") {
        badge.className = "badge badge-red";
        badge.textContent = "🔴 流已断开（已保留缓存）";
      } else {
        badge.className = "badge";
        badge.textContent = "⚪ 未连接";
      }
    }
  }

  async function attachStreamToItem(item, { refreshWinEvent = true } = {}) {
    const s = store.getState();
    if (!item || !s.agentHealth || !s.agentHealth.online) return;
    stopStream();
    deepSearchResult = null;
    streamStatus = "connecting";
    rawBuffer = item.kind === "win_event" ? "(正在采集 Windows 事件日志快照...)" : "(正在接入实时日志流...)";
    streamSize = item.size || 0;
    updateViewerDomOnly();

    let targetPath = item.path;
    if (item.kind === "win_event" && refreshWinEvent) {
      try {
        const res = await agentGet(
          s.agentBaseUrl,
          s.agentToken,
          `/api/logs/win-event?channel=${encodeURIComponent(item.eventChannel || "System")}&count=${tailLines}`
        );
        if (res && res.path) {
          targetPath = res.path;
          item.path = res.path;
          item.exists = true;
          item.size = res.size || item.size;
        }
      } catch (err) {
        streamStatus = "error";
        rawBuffer = `采集 Windows 事件日志失败: ${err.message}`;
        updateViewerDomOnly();
        return;
      }
    }

    // Always stream FULL unfiltered log lines into rawBuffer; filtering happens instantaneously in browser RAM
    // so searching NEVER drops the SSE connection or wipes already-received logs!
    stream = subscribeFileTailStream({
      baseUrl: s.agentBaseUrl,
      token: s.agentToken,
      path: targetPath,
      lines: tailLines,
      q: "",
      onInit: (d) => {
        streamStatus = "streaming";
        rawBuffer = d.text || "";
        streamSize = d.size || 0;
        updateViewerDomOnly();
      },
      onChunk: (d) => {
        if (!d || !d.text) return;
        streamStatus = "streaming";
        streamSize = d.size || streamSize;
        rawBuffer += (rawBuffer && !rawBuffer.endsWith("\n") ? "\n" : "") + d.text;
        if (rawBuffer.length > 320000) rawBuffer = rawBuffer.slice(-260000);
        updateViewerDomOnly();
      },
      onInfo: (d) => {
        if (d && d.message) {
          rawBuffer += `\n--- ${d.message} ---\n`;
          updateViewerDomOnly();
        }
      },
      onError: (err) => {
        streamStatus = "error";
        stream = null;
        if (!rawBuffer || rawBuffer.startsWith("(正在")) {
          rawBuffer = `无法跟踪该日志: ${err.message}\n路径: ${targetPath}`;
        } else {
          rawBuffer += `\n--- ⚠️ 实时连接已断开 (${err.message})，以上已收到的全部日志均已保留，仍可即时过滤或复制 ---\n`;
        }
        updateViewerDomOnly();
      }
    });
  }

  async function runDeepFileSearch(item) {
    const s = store.getState();
    const q = String(filterQ || "").trim();
    if (!item || !q) {
      deepSearchResult = null;
      updateViewerDomOnly();
      return;
    }
    if (deepSearching) return;
    deepSearching = true;
    showToast(`🔎 正在扫描 ${item.name} 末尾 4 MB 搜索 "${q}"...`, 2400);
    try {
      const res = await agentGet(
        s.agentBaseUrl,
        s.agentToken,
        `/api/fs/tail?path=${encodeURIComponent(item.path)}&lines=400&scanKb=4096&q=${encodeURIComponent(q)}`
      );
      if (res && res.ok) {
        const cnt = res.lineCount || 0;
        const scannedMb = ((res.scannedBytes || 0) / 1048576).toFixed(2);
        if (cnt > 0) {
          deepSearchResult = {
            q,
            matchedCount: res.matchedCount || cnt,
            scannedMb,
            text: `=== 🔎 磁盘深搜 "${q}"（已扫描末尾 ${scannedMb} MB，命中 ${res.matchedCount || cnt} 行，展示末尾 ${cnt} 行；点「↩ 回到实时流」恢复）===\n\n${res.text}`
          };
          updateViewerDomOnly();
          showToast(`✅ 在末尾 ${scannedMb} MB 中命中 ${res.matchedCount || cnt} 行`, 2600);
        } else {
          showToast(`末尾 ${scannedMb} MB 未命中 "${q}"，已保留当前屏幕缓存日志`, 3400);
        }
      }
    } catch (err) {
      showToast(`服务端深搜失败 (${err.message})，已保留当前屏幕日志供本地过滤`, 3600);
    } finally {
      deepSearching = false;
    }
  }

  async function loadWatchlist({ silent = false, autoAttach = false } = {}) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return;
    if (!silent) {
      loading = true;
      render();
    }
    try {
      const res = await agentGet(s.agentBaseUrl, s.agentToken, "/api/logs/watchlist");
      if (res && res.ok) {
        watchlistData = res;
        const sel = getSelectedItem();
        if (autoAttach && sel && !stream) {
          attachStreamToItem(sel);
        }
      }
    } catch (err) {
      if (!silent) showToast("加载日志监控列表失败: " + err.message, 3200);
    } finally {
      loading = false;
      render();
    }
  }

  async function saveArchiveConfig(patch, toastMsg) {
    const s = store.getState();
    const sessKey = getSessionSshClientKey();
    const body = {
      ...patch,
      sshPrivateKey: (sessKey && sessKey.privateKey) || "",
      sshConfig: (s.deployProfile && s.deployProfile.sshConfig) || ""
    };
    try {
      const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/logs/archive/config", body);
      if (res && res.ok) {
        watchlistData = res;
        if (toastMsg) showToast(toastMsg, 2600);
        render();
      }
    } catch (err) {
      showToast("保存归档策略失败: " + err.message, 3400);
    }
  }

  async function triggerPush({ itemIds = null, forceFullTail = false } = {}) {
    const s = store.getState();
    if (pushing) return;
    pushing = true;
    render();
    try {
      const sessKey = getSessionSshClientKey();
      const body = {
        itemIds,
        forceFullTail,
        sshPrivateKey: (sessKey && sessKey.privateKey) || "",
        sshConfig: (s.deployProfile && s.deployProfile.sshConfig) || ""
      };
      const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/logs/archive/push", body);
      if (res && res.ok) {
        showToast("✅ " + (res.message || "日志已归档推送"), 3800);
      } else {
        showToast("⚠️ " + ((res && (res.message || res.error)) || "归档推送失败"), 4500);
      }
      await loadWatchlist({ silent: true });
    } catch (err) {
      showToast("❌ 推送失败: " + err.message, 4500);
    } finally {
      pushing = false;
      render();
    }
  }

  function openAddLogModal() {
    const s = store.getState();
    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:520px;width:92vw">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
          <h3 style="margin:0">➕ 添加日志监控项</h3>
          <button type="button" class="btn btn-ghost btn-xs" id="addlog-close">✕</button>
        </div>
        <div class="param-field" style="margin-bottom:8px">
          <label>日志类型</label>
          <select id="addlog-kind" class="fs-path-input">
            <option value="file">📄 本机日志文件（支持超大日志 SSE 跟踪 + 增量归档）</option>
            <option value="win_event">🪟 Windows 系统事件日志通道（wevtutil 快照）</option>
          </select>
        </div>
        <div class="param-field" style="margin-bottom:8px">
          <label>显示名称</label>
          <input type="text" id="addlog-name" class="fs-path-input" placeholder="例如：LightStreamer HTTP 日志 / OpenSSH 事件" />
        </div>
        <div class="param-field" id="addlog-file-wrap" style="margin-bottom:8px">
          <label>文件完整路径</label>
          <input type="text" id="addlog-path" class="fs-path-input" placeholder="例如：D:\\CloudGameBundle\\logs\\lightStreamer\\gsm.log" spellcheck="false" />
        </div>
        <div class="param-field" id="addlog-evt-wrap" style="display:none;margin-bottom:8px">
          <label>Windows 事件通道名</label>
          <input type="text" id="addlog-ch" class="fs-path-input" value="System" placeholder="System / Application / OpenSSH/Operational" spellcheck="false" />
          <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:5px">
            <button type="button" class="btn btn-ghost btn-xs" data-evt-preset="System">System</button>
            <button type="button" class="btn btn-ghost btn-xs" data-evt-preset="Application">Application</button>
            <button type="button" class="btn btn-ghost btn-xs" data-evt-preset="OpenSSH/Operational">OpenSSH/Operational</button>
            <button type="button" class="btn btn-ghost btn-xs" data-evt-preset="Microsoft-Windows-Windows Defender/Operational">Defender</button>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px">
          <div class="param-field">
            <label>所属分组</label>
            <select id="addlog-cat" class="fs-path-input">
              <option value="sandbox">D盘/沙箱</option>
              <option value="webos">WebOS</option>
              <option value="system">系统事件</option>
              <option value="custom" selected>自定义</option>
            </select>
          </div>
          <label class="ign-chk" style="align-self:end;padding-bottom:6px">
            <input type="checkbox" id="addlog-enabled" checked />
            加入定时远端推送
          </label>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" class="btn btn-ghost btn-sm" id="addlog-cancel">取消</button>
          <button type="button" class="btn btn-primary btn-sm" id="addlog-save">💾 添加并跟踪</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    const kindSel = backdrop.querySelector("#addlog-kind");
    const fileWrap = backdrop.querySelector("#addlog-file-wrap");
    const evtWrap = backdrop.querySelector("#addlog-evt-wrap");
    const catSel = backdrop.querySelector("#addlog-cat");
    const chInput = backdrop.querySelector("#addlog-ch");

    kindSel.onchange = () => {
      const isEvt = kindSel.value === "win_event";
      fileWrap.style.display = isEvt ? "none" : "block";
      evtWrap.style.display = isEvt ? "block" : "none";
      if (isEvt) catSel.value = "system";
    };
    backdrop.querySelectorAll("[data-evt-preset]").forEach((btn) => {
      btn.onclick = () => {
        chInput.value = btn.getAttribute("data-evt-preset");
        const nameEl = backdrop.querySelector("#addlog-name");
        if (!nameEl.value.trim()) nameEl.value = `Windows 事件 (${chInput.value})`;
      };
    });

    backdrop.querySelector("#addlog-close").onclick = close;
    backdrop.querySelector("#addlog-cancel").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };
    backdrop.querySelector("#addlog-save").onclick = async () => {
      const kind = kindSel.value;
      const payload = {
        kind,
        name: backdrop.querySelector("#addlog-name").value.trim(),
        path: backdrop.querySelector("#addlog-path").value.trim(),
        eventChannel: chInput.value.trim(),
        category: catSel.value,
        enabled: backdrop.querySelector("#addlog-enabled").checked
      };
      try {
        const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/logs/watchlist/add", payload);
        if (res && res.ok) {
          close();
          selectedId = res.item.id;
          showToast(`✅ 已添加日志监控：${res.item.name}`);
          await loadWatchlist({ silent: true });
          const added = getSelectedItem();
          if (added) attachStreamToItem(added);
        }
      } catch (err) {
        showToast("添加失败: " + err.message, 3200);
      }
    };
  }

  function openDiscoverModal() {
    const s = store.getState();
    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:740px;width:94vw">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
          <h3 style="margin:0">🔍 扫描发现 D 盘与本机活跃日志</h3>
          <button type="button" class="btn btn-ghost btn-xs" id="disc-close">✕</button>
        </div>
        <div style="display:flex;gap:6px;margin-bottom:10px">
          <input type="text" id="disc-root" class="fs-path-input" placeholder="留空自动扫描 D:\\CloudGameBundle 与 WebOS 目录，或输入任意目录路径..." spellcheck="false" />
          <button type="button" class="btn btn-primary btn-sm" id="disc-scan">🔍 扫描</button>
          <button type="button" class="btn btn-success btn-sm" id="disc-add-all">➕ 一键添加全部未监控项</button>
        </div>
        <div id="disc-list" style="max-height:52vh;overflow-y:auto;border:1px solid var(--border);border-radius:8px;padding:8px;background:var(--bg-subtle)">
          正在扫描本机活跃日志文件...
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    const listEl = backdrop.querySelector("#disc-list");
    const rootInput = backdrop.querySelector("#disc-root");

    const runScan = async (autoAdd = false) => {
      listEl.innerHTML = `<div style="color:var(--text-muted);padding:12px">⏳ 正在扫描日志文件...</div>`;
      try {
        const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/logs/discover", {
          rootDir: rootInput.value.trim(),
          autoAdd
        });
        if (autoAdd) {
          showToast(`✅ 已自动新增 ${res.addedCount || 0} 个日志监控项`, 2800);
          await loadWatchlist({ silent: true });
        }
        const items = (res && res.discovered) || [];
        if (!items.length) {
          listEl.innerHTML = `<div style="color:var(--text-muted);padding:12px">未发现符合条件的非空 .log 文件。</div>`;
          return;
        }
        listEl.innerHTML = items
          .map(
            (d, idx) => `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-bottom:1px solid var(--border);background:#fff;border-radius:6px;margin-bottom:4px">
            <div style="min-width:0;flex:1">
              <div style="font-weight:600;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(d.name)}</div>
              <div style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);word-break:break-all">${escapeHtml(d.path)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
              <span class="badge">${formatBytes(d.size)}</span>
              ${
                d.alreadyWatched
                  ? `<span class="badge badge-green">已监控</span>`
                  : `<button type="button" class="btn btn-primary btn-xs" data-disc-add="${idx}">➕ 加入</button>`
              }
            </div>
          </div>
        `
          )
          .join("");
        listEl.querySelectorAll("[data-disc-add]").forEach((btn) => {
          btn.onclick = async () => {
            const d = items[Number(btn.getAttribute("data-disc-add"))];
            if (!d) return;
            try {
              const ar = await agentPost(s.agentBaseUrl, s.agentToken, "/api/logs/watchlist/add", {
                kind: "file",
                name: d.name,
                path: d.path,
                category: d.category || "custom",
                enabled: true
              });
              if (ar && ar.ok) {
                btn.outerHTML = `<span class="badge badge-green">已加入</span>`;
                await loadWatchlist({ silent: true });
              }
            } catch (err) {
              showToast("加入失败: " + err.message);
            }
          };
        });
      } catch (err) {
        listEl.innerHTML = `<div style="color:#b91c1c;padding:12px">扫描失败: ${escapeHtml(err.message)}</div>`;
      }
    };

    backdrop.querySelector("#disc-close").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };
    backdrop.querySelector("#disc-scan").onclick = () => runScan(false);
    backdrop.querySelector("#disc-add-all").onclick = () => runScan(true);
    rootInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") runScan(false);
    });
    runScan(false);
  }

  function render() {
    const s = store.getState();
    const online = Boolean(s.agentHealth && s.agentHealth.online);
    const hasLogsCap = Boolean(
      s.agentHealth && s.agentHealth.info && Array.isArray(s.agentHealth.info.capabilities) && s.agentHealth.info.capabilities.includes("logs")
    );

    if (!online) {
      stopStream();
      stopAutoRefresh();
      container.innerHTML = `
        <div class="wbd-pane-scroll">
          <div class="surface-card">
            <h3>📜 日志监控与远端归档中心</h3>
            <p class="hint">当前尚未连接到 WebOS 后端 (:18999)。请先在「🖥️ 系统」页面启动或接入服务端。</p>
            <button type="button" class="btn btn-primary btn-sm" id="logs-goto-sys">前往「🖥️ 系统」</button>
          </div>
        </div>
      `;
      const goBtn = container.querySelector("#logs-goto-sys");
      if (goBtn) goBtn.onclick = () => onJumpToSystem && onJumpToSystem();
      return;
    }

    if (!hasLogsCap) {
      container.innerHTML = `
        <div class="wbd-pane-scroll">
          <div class="surface-card">
            <h3>📜 需要升级后端至 v5.2.0+</h3>
            <p class="hint">当前连接的后端版本（v${escapeHtml((s.agentHealth.info && s.agentHealth.info.version) || "旧版")}）尚未包含日志监控与定时归档引擎。请点右上角「⚡ 更新服务端」或经守护端口热升级后刷新即可。</p>
          </div>
        </div>
      `;
      return;
    }

    if (!watchlistData && !loading) {
      loadWatchlist({ silent: false, autoAttach: true });
    }
    if (!refreshTimer) {
      refreshTimer = setInterval(() => {
        const activeEl = document.activeElement;
        const editingInLogs = Boolean(
          activeEl && container.contains(activeEl) && /^(INPUT|TEXTAREA|SELECT)$/.test(activeEl.tagName)
        );
        if (store.getState().activeNav === "logs" && !pushing && !showConfigDrawer && !editingInLogs) {
          loadWatchlist({ silent: true, autoAttach: false });
        }
      }, 12000);
    }

    const items = (watchlistData && watchlistData.items) || [];
    const cfg = (watchlistData && watchlistData.archive) || {};
    const sched = (watchlistData && watchlistData.scheduler) || {};
    const history = (watchlistData && watchlistData.history) || [];
    const localArcs = (watchlistData && watchlistData.localArchives) || [];
    const sessKey = getSessionSshClientKey();
    const vaultKeyInBrowser = Boolean(sessKey && sessKey.privateKey);
    const sshReady = Boolean(sched.sshKeyReady || vaultKeyInBrowser);

    const enabledCount = items.filter((x) => x.enabled).length;
    const filteredItems = items.filter((it) => categoryFilter === "all" || it.category === categoryFilter);
    const activeItem = getSelectedItem();

    const lastPush = sched.lastPush;
    const targetSummary =
      cfg.remoteType === "ssh"
        ? `${cfg.sshHost || "flyjp"}:${cfg.sshRemoteDir || "~/wb-logs"}/${(watchlistData && watchlistData.hostname) || "host"}`
        : cfg.remoteType === "http"
        ? cfg.httpUrl || "未配置 HTTP"
        : "仅本机归档";

    const nextInSec = sched.enabled && sched.nextRunAt > 0 ? Math.max(0, Math.round(sched.nextRunAt - Date.now() / 1000)) : 0;

    container.innerHTML = `
      <div class="logs-shell">
        <!-- Top Archival Control Bar -->
        <div class="logs-topbar">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0">
            <span style="font-weight:700;font-size:14px">📜 日志中心</span>
            <span class="badge ${sched.enabled ? "badge-green" : ""}">
              ${
                pushing || sched.pushing
                  ? "⏳ 正在归档推送..."
                  : sched.enabled
                  ? `🟢 定时推送中 · 每 ${cfg.intervalSec || 180}s（约 ${nextInSec}s 后）`
                  : "⚪ 定时推送未开启"
              }
            </span>
            <span class="badge badge-blue" title="归档目标">${escapeHtml(targetSummary)}</span>
            <span class="badge">${enabledCount}/${items.length} 项参与归档</span>
            ${
              cfg.remoteType === "ssh"
                ? sshReady
                  ? `<span class="badge badge-green">🔐 SSH 密钥就绪</span>`
                  : `<button type="button" class="btn btn-secondary btn-xs" id="logs-unlock-hint" title="点击前往系统页解锁保险箱以载入 flyjp 私钥">🔒 解锁保险箱载入 SSH 密钥</button>`
                : ""
            }
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-primary btn-xs" id="logs-push-now" ${pushing ? "disabled" : ""}>
              ${pushing ? "⏳ 推送中..." : "📤 立即保存并推送"}
            </button>
            <button type="button" class="btn ${sched.enabled ? "btn-danger" : "btn-success"} btn-xs" id="logs-toggle-sched">
              ${sched.enabled ? "⏸ 暂停定时" : "⏰ 开启定时推送"}
            </button>
            <button type="button" class="btn btn-secondary btn-xs" id="logs-toggle-cfg">
              ⚙️ ${showConfigDrawer ? "收起设置" : "推送设置 & 历史"}
            </button>
          </div>
        </div>

        ${
          lastPush && !showConfigDrawer
            ? `<div class="logs-lastpush-strip ${lastPush.ok ? "ok" : "err"}">
                 <span>${lastPush.ok ? "✅" : "⚠️"} 最近归档 (${escapeHtml(lastPush.timeStr || "")} · ${lastPush.trigger === "scheduled" ? "定时" : "手动"}): ${escapeHtml(lastPush.message || "")}</span>
                 ${lastPush.remoteLiveDir ? `<span style="font-family:var(--font-mono);font-size:11px;opacity:0.85">持续拼接目录: ${escapeHtml(lastPush.remoteLiveDir)}</span>` : ""}
               </div>`
            : ""
        }

        ${
          showConfigDrawer
            ? `<div class="logs-cfg-drawer">
                <div class="logs-cfg-grid">
                  <div class="param-field">
                    <label>远端推送方式</label>
                    <select id="lcfg-type" class="fs-path-input">
                      <option value="ssh" ${cfg.remoteType === "ssh" ? "selected" : ""}>SSH 远端服务器（推荐 · 如 flyjp）</option>
                      <option value="http" ${cfg.remoteType === "http" ? "selected" : ""}>HTTP POST 接口 / Webhook</option>
                      <option value="local_only" ${cfg.remoteType === "local_only" ? "selected" : ""}>仅本机压缩归档（~/.web-bridge/log-archives）</option>
                    </select>
                  </div>
                  <div class="param-field">
                    <label>定时间隔（秒，最低 30s）</label>
                    <div style="display:flex;gap:4px;align-items:center">
                      <input type="number" id="lcfg-interval" class="fs-path-input" min="30" max="86400" value="${Number(cfg.intervalSec || 180)}" />
                      <button type="button" class="btn btn-ghost btn-xs" data-iv-preset="30">30s</button>
                      <button type="button" class="btn btn-ghost btn-xs" data-iv-preset="60">60s</button>
                      <button type="button" class="btn btn-ghost btn-xs" data-iv-preset="180">3m</button>
                    </div>
                  </div>
                  <div class="param-field">
                    <label>采集策略</label>
                    <select id="lcfg-mode" class="fs-path-input">
                      <option value="incremental" ${cfg.mode !== "tail" ? "selected" : ""}>增量追加（首次截尾，后续仅传新增字节）</option>
                      <option value="tail" ${cfg.mode === "tail" ? "selected" : ""}>尾部快照（每次截取末尾 N KB）</option>
                    </select>
                  </div>
                  <div class="param-field">
                    <label>首次 / 单次截尾上限 (KB)</label>
                    <input type="number" id="lcfg-tailkb" class="fs-path-input" min="16" max="16384" value="${Number(cfg.initialTailKb || 512)}" />
                  </div>
                  ${
                    cfg.remoteType === "ssh"
                      ? `
                        <div class="param-field">
                          <label>SSH 目标主机别名（对应 ~/.ssh/config）</label>
                          <input type="text" id="lcfg-sshhost" class="fs-path-input" value="${escapeHtml(cfg.sshHost || "flyjp")}" spellcheck="false" />
                        </div>
                        <div class="param-field">
                          <label>远端保存根目录</label>
                          <input type="text" id="lcfg-sshdir" class="fs-path-input" value="${escapeHtml(cfg.sshRemoteDir || "~/wb-logs")}" spellcheck="false" />
                        </div>
                      `
                      : cfg.remoteType === "http"
                      ? `
                        <div class="param-field">
                          <label>HTTP POST 接收地址</label>
                          <input type="text" id="lcfg-httpurl" class="fs-path-input" value="${escapeHtml(cfg.httpUrl || "")}" placeholder="https://example.com/upload-logs" spellcheck="false" />
                        </div>
                        <div class="param-field">
                          <label>自定义请求头（可选）</label>
                          <input type="text" id="lcfg-httphdr" class="fs-path-input" value="${escapeHtml(cfg.httpHeader || "")}" placeholder="Authorization: Bearer xxx" spellcheck="false" />
                        </div>
                      `
                      : ""
                  }
                </div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:8px">
                  <div style="display:flex;gap:14px;flex-wrap:wrap">
                    ${
                      cfg.remoteType === "ssh"
                        ? `<label class="ign-chk"><input type="checkbox" id="lcfg-append" ${cfg.appendRemoteLogs !== false ? "checked" : ""} />远端自动拼接持续日志（live/&lt;分类&gt;/*.log，方便直接 tail/grep）</label>`
                        : ""
                    }
                    <label class="ign-chk"><input type="checkbox" id="lcfg-redact" ${cfg.redactSecrets !== false ? "checked" : ""} />自动脱敏私钥/AuthKey/Token</label>
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button type="button" class="btn btn-secondary btn-xs" id="lcfg-force-full" ${pushing ? "disabled" : ""}>📦 立即全量尾部快照推送</button>
                    <button type="button" class="btn btn-primary btn-xs" id="lcfg-save">💾 保存推送配置</button>
                  </div>
                </div>
                ${
                  history.length || localArcs.length
                    ? `<div class="logs-history-grid">
                        <div>
                          <div style="font-weight:600;font-size:12px;margin-bottom:4px">🕘 最近推送记录</div>
                          ${
                            history.length
                              ? history
                                  .slice(0, 6)
                                  .map(
                                    (h) => `
                                <div class="logs-hist-row">
                                  <span>${h.ok ? "✅" : "❌"} ${escapeHtml(h.timeStr || "")} · ${h.trigger === "scheduled" ? "定时" : "手动"}</span>
                                  <span style="color:var(--text-muted);font-size:11.5px">${escapeHtml(h.message || "")}</span>
                                </div>
                              `
                                  )
                                  .join("")
                              : `<div style="font-size:11.5px;color:var(--text-muted)">暂无记录</div>`
                          }
                        </div>
                        <div>
                          <div style="font-weight:600;font-size:12px;margin-bottom:4px">💾 本机快照包（可下载）</div>
                          <div style="display:flex;flex-wrap:wrap;gap:5px">
                            ${
                              localArcs.length
                                ? localArcs
                                    .slice(0, 8)
                                    .map((a) => {
                                      const dlUrl = `${s.agentBaseUrl.replace(/\/+$/, "")}/api/logs/archive/download?name=${encodeURIComponent(a.name)}${s.agentToken ? `&token=${encodeURIComponent(s.agentToken)}` : ""}`;
                                      return `<a class="btn btn-ghost btn-xs" href="${escapeHtml(dlUrl)}" target="_blank" title="${escapeHtml(a.path)}">⬇ ${escapeHtml(a.name)} (${formatBytes(a.size)})</a>`;
                                    })
                                    .join("")
                                : `<span style="font-size:11.5px;color:var(--text-muted)">暂无本机归档包</span>`
                            }
                          </div>
                        </div>
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }

        <!-- Master-Detail Split: Watchlist + Live SSE Stream Viewer -->
        <div class="logs-split">
          <div class="logs-sidebar">
            <div class="logs-cat-bar">
              ${Object.entries(CAT_LABELS)
                .map(([k, lbl]) => {
                  const cnt = k === "all" ? items.length : items.filter((x) => x.category === k).length;
                  return `<button type="button" class="ign-sw-chip ${categoryFilter === k ? "selected" : ""}" data-lcat="${k}">${lbl} (${cnt})</button>`;
                })
                .join("")}
            </div>
            <div style="display:flex;gap:5px;padding:6px 8px;border-bottom:1px solid var(--border);background:var(--bg-subtle)">
              <button type="button" class="btn btn-primary btn-xs" id="logs-add-btn" style="flex:1">➕ 添加日志</button>
              <button type="button" class="btn btn-secondary btn-xs" id="logs-disc-btn" style="flex:1">🔍 扫描发现</button>
              <button type="button" class="btn btn-ghost btn-xs" id="logs-reload-btn" title="刷新状态">🔄</button>
            </div>
            <div class="logs-list-scroll">
              ${
                filteredItems.length
                  ? filteredItems
                      .map((it) => {
                        const isSel = activeItem && activeItem.id === it.id;
                        const dot = it.kind === "win_event" ? "🪟" : !it.exists ? "🔴" : it.active ? "🟢" : "⚪";
                        return `
                          <div class="logs-item ${isSel ? "active" : ""}" data-select-log="${escapeHtml(it.id)}">
                            <input type="checkbox" data-toggle-log="${escapeHtml(it.id)}" ${it.enabled ? "checked" : ""} title="勾选参与定时归档推送" />
                            <div class="logs-item-body">
                              <div class="logs-item-title">
                                <span>${dot}</span>
                                <span class="logs-item-name" title="${escapeHtml(it.path)}">${escapeHtml(it.name)}</span>
                              </div>
                              <div class="logs-item-meta">
                                <span class="logs-cat-tag">${escapeHtml(CAT_LABELS[it.category] || it.category)}</span>
                                <span>${it.exists ? formatBytes(it.size) : it.kind === "win_event" ? "事件通道" : "未找到"}</span>
                                <span>· ${formatAge(it.ageSec)}</span>
                              </div>
                            </div>
                            <button type="button" class="btn btn-ghost btn-xs logs-del-btn" data-del-log="${escapeHtml(it.id)}" title="移除此监控项">✕</button>
                          </div>
                        `;
                      })
                      .join("")
                  : `<div style="padding:20px;text-align:center;color:var(--text-muted);font-size:12.5px">该分类下暂无监控日志，点上方「➕ 添加日志」或「🔍 扫描发现」</div>`
              }
            </div>
          </div>

          <div class="logs-viewer-pane">
            ${
              activeItem
                ? `
                  <div class="logs-viewer-head">
                    <div style="min-width:0;flex:1">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <strong style="font-size:13.5px">${escapeHtml(activeItem.name)}</strong>
                        <span class="badge ${streamStatus === "streaming" ? "badge-green" : streamStatus === "error" ? "badge-red" : "badge-blue"}" id="logs-stream-badge">
                          ${
                            streamStatus === "streaming"
                              ? `🟢 实时跟踪中 · ${formatBytes(streamSize || activeItem.size || 0)}`
                              : streamStatus === "connecting"
                              ? "⏳ 接入中..."
                              : streamStatus === "error"
                              ? "🔴 流已断开（已保留缓存）"
                              : "⚪ 就绪"
                          }
                        </span>
                        <span class="badge" id="logs-match-badge" style="display:none"></span>
                      </div>
                      <div style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);word-break:break-all;margin-top:2px">${escapeHtml(activeItem.path)}</div>
                    </div>
                    <div style="display:flex;gap:5px;flex-wrap:wrap">
                      <button type="button" class="btn btn-secondary btn-xs" id="lv-pause">${paused ? "▶ 恢复滚动" : "⏸ 暂停滚动"}</button>
                      <button type="button" class="btn btn-secondary btn-xs" id="lv-refresh" title="${activeItem.kind === "win_event" ? "重新采集最新 Windows 事件" : "重新连接日志流"}">🔄 刷新</button>
                      <button type="button" class="btn btn-secondary btn-xs" id="lv-copy">📋 复制</button>
                      <button type="button" class="btn btn-ghost btn-xs" id="lv-clear">🧹 清屏</button>
                      <button type="button" class="btn btn-primary btn-xs" id="lv-push-one" ${pushing ? "disabled" : ""} title="单独快照并推送当前这份日志">📤 仅推此项</button>
                    </div>
                  </div>
                  <div class="logs-filter-bar">
                    <input type="text" id="lv-q" class="fs-path-input" value="${escapeHtml(filterQ)}" placeholder="输入关键词即时过滤当前日志（不断流、不清空）；按回车或点「深搜」扫描磁盘末尾 4 MB..." spellcheck="false" />
                    <button type="button" class="btn btn-ghost btn-xs" id="lv-clear-q" style="display:${filterQ.trim() || deepSearchResult !== null ? "inline-flex" : "none"}" title="清除关键词恢复完整实时缓存">✕ 清除</button>
                    <button type="button" class="btn btn-secondary btn-xs" id="lv-back-live" style="display:${deepSearchResult !== null ? "inline-flex" : "none"}">↩ 回到实时流</button>
                    <select id="lv-lines" class="fs-path-input" style="width:96px;flex:none">
                      <option value="120" ${tailLines === 120 ? "selected" : ""}>末尾 120 行</option>
                      <option value="180" ${tailLines === 180 ? "selected" : ""}>末尾 180 行</option>
                      <option value="400" ${tailLines === 400 ? "selected" : ""}>末尾 400 行</option>
                      <option value="800" ${tailLines === 800 ? "selected" : ""}>末尾 800 行</option>
                    </select>
                    <button type="button" class="btn btn-primary btn-xs" id="lv-deep-search" title="向服务端扫描文件末尾 4 MB 历史内容">🔎 深搜 4MB</button>
                  </div>
                  <pre id="logs-viewer-pre" class="logs-viewer-pre">${escapeHtml(computeDisplayedText().text)}</pre>
                `
                : `<div style="padding:36px;text-align:center;color:var(--text-muted)">请从左侧选择或添加一个日志文件</div>`
            }
          </div>
        </div>
      </div>
    `;

    // Bind Top Bar events
    const unlockBtn = container.querySelector("#logs-unlock-hint");
    if (unlockBtn) unlockBtn.onclick = () => onJumpToSystem && onJumpToSystem();

    const pushNowBtn = container.querySelector("#logs-push-now");
    if (pushNowBtn) pushNowBtn.onclick = () => triggerPush({ forceFullTail: false });

    const toggleSchedBtn = container.querySelector("#logs-toggle-sched");
    if (toggleSchedBtn) {
      toggleSchedBtn.onclick = () =>
        saveArchiveConfig(
          { enabled: !sched.enabled },
          !sched.enabled ? `⏰ 已开启定时归档推送（每 ${cfg.intervalSec || 180}s）` : "⏸ 已暂停定时归档推送"
        );
    }

    const toggleCfgBtn = container.querySelector("#logs-toggle-cfg");
    if (toggleCfgBtn) {
      toggleCfgBtn.onclick = () => {
        showConfigDrawer = !showConfigDrawer;
        render();
      };
    }

    // Bind Config Drawer events
    if (showConfigDrawer) {
      container.querySelectorAll("[data-iv-preset]").forEach((btn) => {
        btn.onclick = () => {
          const ivEl = container.querySelector("#lcfg-interval");
          if (ivEl) ivEl.value = btn.getAttribute("data-iv-preset");
        };
      });
      const typeSel = container.querySelector("#lcfg-type");
      if (typeSel) {
        typeSel.onchange = () => {
          if (watchlistData && watchlistData.archive) {
            watchlistData.archive.remoteType = typeSel.value;
            render();
          }
        };
      }
      const saveCfgBtn = container.querySelector("#lcfg-save");
      if (saveCfgBtn) {
        saveCfgBtn.onclick = () => {
          const patch = {
            remoteType: container.querySelector("#lcfg-type").value,
            intervalSec: Number(container.querySelector("#lcfg-interval").value || 180),
            mode: container.querySelector("#lcfg-mode").value,
            initialTailKb: Number(container.querySelector("#lcfg-tailkb").value || 512),
            redactSecrets: container.querySelector("#lcfg-redact").checked
          };
          const sshHostEl = container.querySelector("#lcfg-sshhost");
          const sshDirEl = container.querySelector("#lcfg-sshdir");
          const appendEl = container.querySelector("#lcfg-append");
          const httpUrlEl = container.querySelector("#lcfg-httpurl");
          const httpHdrEl = container.querySelector("#lcfg-httphdr");
          if (sshHostEl) patch.sshHost = sshHostEl.value.trim();
          if (sshDirEl) patch.sshRemoteDir = sshDirEl.value.trim();
          if (appendEl) patch.appendRemoteLogs = appendEl.checked;
          if (httpUrlEl) patch.httpUrl = httpUrlEl.value.trim();
          if (httpHdrEl) patch.httpHeader = httpHdrEl.value.trim();
          saveArchiveConfig(patch, "✅ 日志归档推送配置已保存");
        };
      }
      const forceFullBtn = container.querySelector("#lcfg-force-full");
      if (forceFullBtn) {
        forceFullBtn.onclick = () => triggerPush({ forceFullTail: true });
      }
    }

    // Bind Sidebar events
    container.querySelectorAll("[data-lcat]").forEach((btn) => {
      btn.onclick = () => {
        categoryFilter = btn.getAttribute("data-lcat");
        render();
      };
    });
    const addBtn = container.querySelector("#logs-add-btn");
    if (addBtn) addBtn.onclick = openAddLogModal;
    const discBtn = container.querySelector("#logs-disc-btn");
    if (discBtn) discBtn.onclick = openDiscoverModal;
    const reloadBtn = container.querySelector("#logs-reload-btn");
    if (reloadBtn) reloadBtn.onclick = () => loadWatchlist({ silent: false, autoAttach: false });

    container.querySelectorAll("[data-toggle-log]").forEach((chk) => {
      chk.onclick = (e) => e.stopPropagation();
      chk.onchange = async () => {
        const id = chk.getAttribute("data-toggle-log");
        try {
          await agentPost(s.agentBaseUrl, s.agentToken, "/api/logs/watchlist/update", { id, enabled: chk.checked });
          const target = items.find((x) => x.id === id);
          if (target) target.enabled = chk.checked;
          render();
        } catch (err) {
          showToast("更新失败: " + err.message);
        }
      };
    });

    container.querySelectorAll("[data-del-log]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const id = btn.getAttribute("data-del-log");
        try {
          await agentPost(s.agentBaseUrl, s.agentToken, "/api/logs/watchlist/delete", { id });
          if (selectedId === id) {
            stopStream();
            selectedId = "";
            rawBuffer = "";
            deepSearchResult = null;
          }
          await loadWatchlist({ silent: true, autoAttach: true });
        } catch (err) {
          showToast("移除失败: " + err.message);
        }
      };
    });

    container.querySelectorAll("[data-select-log]").forEach((row) => {
      row.onclick = () => {
        const id = row.getAttribute("data-select-log");
        if (id === selectedId && stream) return;
        selectedId = id;
        const nextItem = items.find((x) => x.id === id);
        render();
        if (nextItem) attachStreamToItem(nextItem);
      };
    });

    // Bind Viewer events
    if (activeItem) {
      updateViewerDomOnly();
      const pre = container.querySelector("#logs-viewer-pre");

      const pauseBtn = container.querySelector("#lv-pause");
      if (pauseBtn) {
        pauseBtn.onclick = () => {
          paused = !paused;
          pauseBtn.textContent = paused ? "▶ 恢复滚动" : "⏸ 暂停滚动";
          if (!paused && pre) pre.scrollTop = pre.scrollHeight;
        };
      }
      const refBtn = container.querySelector("#lv-refresh");
      if (refBtn) refBtn.onclick = () => attachStreamToItem(activeItem, { refreshWinEvent: true });

      const copyBtn = container.querySelector("#lv-copy");
      if (copyBtn) {
        copyBtn.onclick = async () => {
          const txt = computeDisplayedText().text;
          if (!txt || !txt.trim()) return showToast("暂无日志可复制");
          const ok = await copyTextSafe(txt);
          showToast(ok ? `✅ 已复制日志（${txt.trim().split(/\r?\n/).length} 行）` : "复制失败");
        };
      }
      const clearBtn = container.querySelector("#lv-clear");
      if (clearBtn) {
        clearBtn.onclick = () => {
          rawBuffer = "";
          deepSearchResult = null;
          updateViewerDomOnly();
        };
      }
      const pushOneBtn = container.querySelector("#lv-push-one");
      if (pushOneBtn) {
        pushOneBtn.onclick = () => triggerPush({ itemIds: [activeItem.id], forceFullTail: true });
      }

      const qInput = container.querySelector("#lv-q");
      const clearQBtn = container.querySelector("#lv-clear-q");
      const backLiveBtn = container.querySelector("#lv-back-live");
      const linesSel = container.querySelector("#lv-lines");
      const deepBtn = container.querySelector("#lv-deep-search");

      if (qInput) {
        // Instant zero-wipe local filtering as you type!
        qInput.addEventListener("input", () => {
          filterQ = qInput.value;
          deepSearchResult = null;
          updateViewerDomOnly();
        });
        qInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            filterQ = qInput.value;
            runDeepFileSearch(activeItem);
          }
        });
      }
      if (clearQBtn) {
        clearQBtn.onclick = () => {
          filterQ = "";
          deepSearchResult = null;
          if (qInput) qInput.value = "";
          updateViewerDomOnly();
        };
      }
      if (backLiveBtn) {
        backLiveBtn.onclick = () => {
          deepSearchResult = null;
          updateViewerDomOnly();
        };
      }
      if (deepBtn) deepBtn.onclick = () => runDeepFileSearch(activeItem);
      if (linesSel) {
        linesSel.onchange = () => {
          tailLines = Number(linesSel.value || 180);
          attachStreamToItem(activeItem, { refreshWinEvent: activeItem.kind === "win_event" });
        };
      }
    }
  }

  return {
    render,
    async addAndWatchPath(filePath, name) {
      const s = store.getState();
      if (!s.agentHealth || !s.agentHealth.online) return;
      try {
        const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/logs/watchlist/add", {
          kind: "file",
          name: name || filePath.split(/[\\/]/).pop(),
          path: filePath,
          category: filePath.toLowerCase().startsWith("d:\\cloudgamebundle") ? "sandbox" : "custom",
          enabled: true
        });
        if (res && res.ok) selectedId = res.item.id;
      } catch (_) {}
      await loadWatchlist({ silent: true, autoAttach: false });
      const items = (watchlistData && watchlistData.items) || [];
      const found = items.find((x) => String(x.path || "").toLowerCase() === String(filePath || "").toLowerCase());
      if (found) {
        selectedId = found.id;
        render();
        attachStreamToItem(found);
      }
    },
    resetLoaded() {
      watchlistData = null;
      selectedId = "";
      stopStream();
      stopAutoRefresh();
    }
  };
}
