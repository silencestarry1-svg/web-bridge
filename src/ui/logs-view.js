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

function downloadTextBlob(text, filename) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1200);
}

export function createLogsView({ container, store, logBlackBox, onJumpToSystem }) {
  let watchlistData = null;
  let loading = false;
  let pushing = false;
  let categoryFilter = "all";
  let selectedId = "";
  let showConfigDrawer = false;

  // Fallback single-file SSE viewer state (used only if Black Box is paused or backend lacks logs-blackbox)
  let stream = null;
  let streamStatus = "idle"; // idle | connecting | streaming | error
  let streamSize = 0;
  let fallbackBuffer = "";
  let deepSearchResult = null;
  let deepSearching = false;
  let filterQ = "";
  let tailLines = 180;
  let paused = false;
  let refreshTimer = null;
  let bbUiThrottleTimer = null;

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

  function isBlackBoxLive() {
    if (!logBlackBox) return false;
    const st = logBlackBox.getStats();
    return st.status === "recording" || st.status === "connecting";
  }

  function buildMergedItems(online) {
    const bbList = logBlackBox ? logBlackBox.listEntries() : [];
    const bbMap = new Map(bbList.map((e) => [e.id, e]));
    const serverItems = online && watchlistData && Array.isArray(watchlistData.items) ? watchlistData.items : [];

    if (serverItems.length) {
      return serverItems.map((it) => {
        const bb = bbMap.get(it.id);
        return {
          ...it,
          bbCachedBytes: bb ? bb.cachedBytes : 0,
          bbUnsyncedBytes: bb ? bb.unsyncedBytes : 0,
          bbUpdatedAt: bb ? bb.updatedAt : 0,
          fromOfflineCache: false
        };
      });
    }
    // Offline Black Box mode: render directly from browser RAM / IndexedDB entries!
    const nowSec = Math.floor(Date.now() / 1000);
    return bbList.map((bb) => {
      const mSec = bb.updatedAt ? Math.floor(bb.updatedAt / 1000) : 0;
      return {
        id: bb.id,
        name: bb.name || bb.id,
        category: bb.category || "custom",
        kind: bb.kind || "file",
        eventChannel: bb.eventChannel || "",
        path: bb.path || "",
        enabled: true,
        exists: true,
        size: bb.size || bb.cachedBytes || 0,
        mtime: mSec,
        ageSec: mSec ? Math.max(0, nowSec - mSec) : null,
        active: false,
        bbCachedBytes: bb.cachedBytes || 0,
        bbUnsyncedBytes: bb.unsyncedBytes || 0,
        bbUpdatedAt: bb.updatedAt || 0,
        fromOfflineCache: true
      };
    });
  }

  function getSelectedItem(items) {
    if (!items || !items.length) return null;
    const found = items.find((x) => x.id === selectedId);
    if (found) return found;
    selectedId = items[0].id;
    return items[0];
  }

  function getActiveRawText(activeItem, online) {
    if (!activeItem) return "";
    if (logBlackBox) {
      const bbText = logBlackBox.getCombinedText(activeItem.id);
      if (bbText || !online || isBlackBoxLive()) {
        return bbText || "";
      }
    }
    return fallbackBuffer || "";
  }

  function computeDisplayedText(activeItem, online) {
    if (deepSearchResult !== null) {
      return {
        text: deepSearchResult.text,
        matchLabel: `深搜命中 ${deepSearchResult.matchedCount} 行 (${deepSearchResult.scannedMb} MB)`,
        matchOk: deepSearchResult.matchedCount > 0,
        isFiltered: true
      };
    }
    const raw = getActiveRawText(activeItem, online);
    const qRaw = String(filterQ || "").trim();
    if (!qRaw) {
      return {
        text: raw || "(暂无日志内容，持续等待新输出...)",
        matchLabel: "",
        matchOk: true,
        isFiltered: false
      };
    }
    // Support `|` OR filtering (e.g. `kill|persist|error`)
    const terms = qRaw
      .split("|")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const lines = raw ? raw.split(/\r?\n/) : [];
    const matched = lines.filter((ln) => {
      const low = ln.toLowerCase();
      return terms.some((t) => low.includes(t));
    });
    return {
      text: matched.length
        ? matched.join("\n")
        : `(当前缓存的 ${lines.length} 行中未命中 "${qRaw}" — 点「🔎 跨日志搜全部」排查全部日志，或点「✕ 清除」恢复全部内容)`,
      matchLabel: `命中 ${matched.length}/${lines.length} 行`,
      matchOk: matched.length > 0,
      isFiltered: true
    };
  }

  function updateViewerDomOnly() {
    const s = store.getState();
    const online = Boolean(s.agentHealth && s.agentHealth.online);
    const items = buildMergedItems(online);
    const activeItem = getSelectedItem(items);

    const pre = container.querySelector("#logs-viewer-pre");
    const badge = container.querySelector("#logs-stream-badge");
    const matchBadge = container.querySelector("#logs-match-badge");
    const clearQBtn = container.querySelector("#lv-clear-q");
    const backLiveBtn = container.querySelector("#lv-back-live");
    const bbStatsPill = container.querySelector("#logs-bb-stats-pill");

    const disp = computeDisplayedText(activeItem, online);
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
      clearQBtn.style.display = filterQ.trim() || deepSearchResult !== null ? "inline-flex" : "none";
    }
    if (backLiveBtn) {
      backLiveBtn.style.display = deepSearchResult !== null ? "inline-flex" : "none";
    }
    if (bbStatsPill && logBlackBox) {
      const st = logBlackBox.getStats();
      if (st.status === "recording") {
        bbStatsPill.className = "badge badge-green";
        bbStatsPill.textContent = `✈️ 黑匣子录播中 · ${st.entryCount}份 · 待远端确认 ${formatBytes(st.unsyncedBytes)} · 缓存 ${formatBytes(st.totalBytes)}`;
      } else if (st.status === "disconnected") {
        bbStatsPill.className = "badge badge-red";
        bbStatsPill.textContent = `📦 已断联保底 · ${st.entryCount}份 · 未同步尾段 ${formatBytes(st.unsyncedBytes)} · 缓存 ${formatBytes(st.totalBytes)}`;
      }
    }
    if (badge && activeItem) {
      const bbSt = logBlackBox ? logBlackBox.getStats() : null;
      if (!online) {
        badge.className = "badge badge-red";
        badge.textContent = `📦 离线黑匣子 · 缓存 ${formatBytes(activeItem.bbCachedBytes || 0)}`;
      } else if (bbSt && bbSt.status === "recording") {
        badge.className = "badge badge-green";
        badge.textContent =
          activeItem.bbUnsyncedBytes > 0
            ? `✈️ 黑匣子实时中 · ${formatBytes(activeItem.size || 0)} (待确认 +${formatBytes(activeItem.bbUnsyncedBytes)})`
            : `✈️ 黑匣子实时中 · ${formatBytes(activeItem.size || 0)} (已同步远端)`;
      } else if (streamStatus === "streaming") {
        badge.className = "badge badge-green";
        badge.textContent = `🟢 实时跟踪中 · ${formatBytes(streamSize || 0)}`;
      } else if (streamStatus === "connecting") {
        badge.className = "badge badge-blue";
        badge.textContent = "⏳ 接入中...";
      } else if (streamStatus === "error") {
        badge.className = "badge badge-red";
        badge.textContent = "🔴 流已断开（已保留缓存）";
      }
    }
  }

  // Subscribe to Black Box real-time updates (deltas, acks, disconnects, IDB hydration)
  if (logBlackBox) {
    logBlackBox.subscribe((evt) => {
      if (store.getState().activeNav !== "logs") return;
      if (evt.type === "delta") {
        if (evt.id === selectedId) {
          updateViewerDomOnly();
        }
        // Throttle sidebar unsynced-bytes badge refresh (don't rebuild DOM while user is typing or drawer is open!)
        if (!bbUiThrottleTimer) {
          bbUiThrottleTimer = setTimeout(() => {
            bbUiThrottleTimer = null;
            const activeEl = document.activeElement;
            const editing = Boolean(
              activeEl && container.contains(activeEl) && /^(INPUT|TEXTAREA|SELECT)$/.test(activeEl.tagName)
            );
            if (store.getState().activeNav === "logs" && !showConfigDrawer && !editing) {
              updateViewerDomOnly();
              // Update lightweight sidebar unacked pill directly in DOM without losing focus/scroll
              for (const ent of logBlackBox.listEntries()) {
                const pill = container.querySelector(`[data-bb-pill="${CSS.escape(ent.id)}"]`);
                if (pill) {
                  if (ent.unsyncedBytes > 0) {
                    pill.className = "logs-bb-unacked";
                    pill.textContent = `+${formatBytes(ent.unsyncedBytes)}`;
                  } else if (ent.cachedBytes > 0) {
                    pill.className = "logs-bb-synced";
                    pill.textContent = "已同步";
                  }
                }
              }
            }
          }, 900);
        }
      } else if (evt.type === "ack") {
        showToast(
          `✅ 远端已确认保存 (${(evt.ack && evt.ack.archiveName) || ""})，前端黑匣子已安全清理 ${evt.prunedCount || 0} 份已同步缓存`,
          2600
        );
        updateViewerDomOnly();
        const activeEl = document.activeElement;
        const editing = Boolean(activeEl && container.contains(activeEl) && /^(INPUT|TEXTAREA|SELECT)$/.test(activeEl.tagName));
        if (!showConfigDrawer && !editing) render();
      } else if (evt.type === "disconnected") {
        showToast("⚠️ 沙箱日志连接已断开，前端黑匣子已完整保留全部未同步日志，可随时搜索与打包下载！", 5000);
        render();
      } else if (evt.type === "init" || evt.type === "hydrated" || evt.type === "cleared_all" || evt.type === "cleared_synced") {
        render();
      }
    });
  }

  async function attachFallbackSingleStream(item, { refreshWinEvent = true } = {}) {
    const s = store.getState();
    if (!item || !s.agentHealth || !s.agentHealth.online) return;
    stopStream();
    deepSearchResult = null;

    if (item.kind === "win_event" && refreshWinEvent) {
      try {
        await agentGet(
          s.agentBaseUrl,
          s.agentToken,
          `/api/logs/win-event?channel=${encodeURIComponent(item.eventChannel || "System")}&count=${tailLines}`
        );
      } catch (err) {
        showToast("刷新 Windows 事件失败: " + err.message, 3000);
      }
    }

    // If multiplexed Black Box is actively recording ALL logs, no need for a duplicate SSE connection!
    if (isBlackBoxLive() && logBlackBox && logBlackBox.getEntry(item.id)) {
      updateViewerDomOnly();
      return;
    }

    streamStatus = "connecting";
    fallbackBuffer = "(正在接入实时日志流...)";
    streamSize = item.size || 0;
    updateViewerDomOnly();

    stream = subscribeFileTailStream({
      baseUrl: s.agentBaseUrl,
      token: s.agentToken,
      path: item.path,
      lines: tailLines,
      q: "",
      onInit: (d) => {
        streamStatus = "streaming";
        fallbackBuffer = d.text || "";
        streamSize = d.size || 0;
        updateViewerDomOnly();
      },
      onChunk: (d) => {
        if (!d || !d.text) return;
        streamStatus = "streaming";
        streamSize = d.size || streamSize;
        fallbackBuffer += (fallbackBuffer && !fallbackBuffer.endsWith("\n") ? "\n" : "") + d.text;
        if (fallbackBuffer.length > 320000) fallbackBuffer = fallbackBuffer.slice(-260000);
        updateViewerDomOnly();
      },
      onInfo: (d) => {
        if (d && d.message) {
          fallbackBuffer += `\n--- ${d.message} ---\n`;
          updateViewerDomOnly();
        }
      },
      onError: (err) => {
        streamStatus = "error";
        stream = null;
        fallbackBuffer += `\n--- ⚠️ 实时连接已断开 (${err.message})，以上已收到的全部日志均已保留 ---\n`;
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
    if (!s.agentHealth || !s.agentHealth.online) {
      showToast("当前处于离线黑匣子模式，已在浏览器缓存中即时过滤；点「🔎 跨日志搜全部」可搜遍全部 17 份日志", 3400);
      return;
    }
    if (deepSearching) return;
    deepSearching = true;
    showToast(`🔎 正在扫描 ${item.name} 末尾 4 MB 搜索 "${q}"...`, 2200);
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
            text: `=== 🔎 磁盘深搜 "${q}"（扫描末尾 ${scannedMb} MB，命中 ${res.matchedCount || cnt} 行，展示末尾 ${cnt} 行；点「↩ 回到实时流」恢复）===\n\n${res.text}`
          };
          updateViewerDomOnly();
          showToast(`✅ 在末尾 ${scannedMb} MB 中命中 ${res.matchedCount || cnt} 行`, 2600);
        } else {
          showToast(`末尾 ${scannedMb} MB 未命中 "${q}"，已保留当前缓存日志`, 3200);
        }
      }
    } catch (err) {
      showToast(`服务端深搜失败 (${err.message})，当前黑匣子缓存已完整保留`, 3400);
    } finally {
      deepSearching = false;
    }
  }

  function openGlobalSearchModal(initialQ = "") {
    if (!logBlackBox) return;
    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:860px;width:94vw">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">
          <h3 style="margin:0">🔎 黑匣子跨日志全局搜索（离线可用 · 支持 <code>|</code> 多词或搜索）</h3>
          <button type="button" class="btn btn-ghost btn-xs" id="gs-close">✕</button>
        </div>
        <div style="display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap">
          <input type="text" id="gs-q" class="fs-path-input" value="${escapeHtml(initialQ || filterQ || "kill|persist")}" placeholder="例如：kill|persist|unmount|error|disconnect" spellcheck="false" />
          <button type="button" class="btn btn-primary btn-sm" id="gs-run">🔍 搜遍全部日志</button>
          <button type="button" class="btn btn-secondary btn-sm" id="gs-copy">📋 复制全部命中</button>
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:8px">
          <button type="button" class="btn btn-ghost btn-xs" data-gs-preset="kill|persist|mount">kill|persist|mount</button>
          <button type="button" class="btn btn-ghost btn-xs" data-gs-preset="error|warn|fail">error|warn|fail</button>
          <button type="button" class="btn btn-ghost btn-xs" data-gs-preset="disconnect|shutdown|terminate|exit">disconnect|shutdown|exit</button>
          <button type="button" class="btn btn-ghost btn-xs" data-gs-preset="tailscale|wintun|59997">tailscale|wintun|59997</button>
        </div>
        <div id="gs-results" style="max-height:60vh;overflow-y:auto;border:1px solid var(--border);border-radius:8px;padding:10px;background:var(--bg-subtle)"></div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    const qInput = backdrop.querySelector("#gs-q");
    const resEl = backdrop.querySelector("#gs-results");
    let lastReportText = "";

    const runSearch = () => {
      const q = qInput.value.trim();
      const groups = logBlackBox.searchAll(q);
      if (!groups.length) {
        lastReportText = "";
        resEl.innerHTML = `<div style="padding:18px;text-align:center;color:var(--text-muted)">在全部 ${logBlackBox.getStats().entryCount} 份黑匣子缓存日志中未命中 "${escapeHtml(q)}"</div>`;
        return;
      }
      const totalHits = groups.reduce((acc, g) => acc + g.totalHits, 0);
      lastReportText = groups
        .map((g) => `=== [${g.category}] ${g.name} (${g.totalHits} 命中, 未同步尾段 ${g.unsyncedHits}) ===\n` + g.lines.map((l) => (l.unsynced ? "[UNSYNCED] " : "") + l.text).join("\n"))
        .join("\n\n");

      resEl.innerHTML = `
        <div style="margin-bottom:8px;font-size:12px;color:var(--text-secondary)">
          在 <strong>${groups.length}</strong> 份日志中共命中 <strong>${totalHits}</strong> 行（优先置顶含「断线前未同步尾段」的日志）：
        </div>
        ${groups
          .map(
            (g) => `
          <div style="margin-bottom:10px;background:#fff;border:1px solid var(--border);border-radius:8px;overflow:hidden">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;background:#f8fafc;border-bottom:1px solid var(--border)">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <strong>${escapeHtml(g.name)}</strong>
                <span class="badge badge-blue">命中 ${g.totalHits} 行</span>
                ${g.unsyncedHits > 0 ? `<span class="badge badge-red">⚡ 含未同步尾段 ${g.unsyncedHits} 行</span>` : ""}
              </div>
              <div style="display:flex;gap:4px">
                <button type="button" class="btn btn-primary btn-xs" data-gs-jump="${escapeHtml(g.id)}">↗ 切到此日志</button>
                <button type="button" class="btn btn-secondary btn-xs" data-gs-dl="${escapeHtml(g.id)}">⬇ 下载</button>
              </div>
            </div>
            <pre class="ign-log-pre" style="border-radius:0;max-height:180px">${escapeHtml(g.lines.map((l) => (l.unsynced ? "[未同步] " : "") + l.text).join("\n"))}</pre>
          </div>
        `
          )
          .join("")}
      `;
      resEl.querySelectorAll("[data-gs-jump]").forEach((btn) => {
        btn.onclick = () => {
          selectedId = btn.getAttribute("data-gs-jump");
          filterQ = q;
          deepSearchResult = null;
          close();
          render();
        };
      });
      resEl.querySelectorAll("[data-gs-dl]").forEach((btn) => {
        btn.onclick = () => {
          const ok = logBlackBox.downloadSingleLog(btn.getAttribute("data-gs-dl"));
          showToast(ok ? "✅ 已开始下载本日志" : "暂无可下载内容");
        };
      });
    };

    backdrop.querySelector("#gs-close").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };
    backdrop.querySelector("#gs-run").onclick = runSearch;
    qInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") runSearch();
    });
    backdrop.querySelectorAll("[data-gs-preset]").forEach((btn) => {
      btn.onclick = () => {
        qInput.value = btn.getAttribute("data-gs-preset");
        runSearch();
      };
    });
    backdrop.querySelector("#gs-copy").onclick = async () => {
      if (!lastReportText) return showToast("暂无命中结果可复制");
      const ok = await copyTextSafe(lastReportText);
      showToast(ok ? "✅ 已复制跨日志命中结果" : "复制失败");
    };

    runSearch();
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
        // Ensure background Flight Recorder is connected if supported
        const caps = (s.agentHealth.info && s.agentHealth.info.capabilities) || [];
        if (logBlackBox && caps.includes("logs-blackbox") && logBlackBox.getStats().autoRecord) {
          logBlackBox.connect(s.agentBaseUrl, s.agentToken);
        }
        const items = buildMergedItems(true);
        const sel = getSelectedItem(items);
        if (autoAttach && sel && !stream && !isBlackBoxLive()) {
          attachFallbackSingleStream(sel);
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
            <option value="file">📄 本机日志文件（自动加入黑匣子实时录播 + 增量归档）</option>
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
      const payload = {
        kind: kindSel.value,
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
          const items = buildMergedItems(true);
          const added = getSelectedItem(items);
          if (added) attachFallbackSingleStream(added);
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
    const caps = (s.agentHealth && s.agentHealth.info && s.agentHealth.info.capabilities) || [];
    const hasLogsCap = Boolean(online && caps.includes("logs"));
    const bbStats = logBlackBox ? logBlackBox.getStats() : null;
    const hasOfflineBlackBox = Boolean(bbStats && bbStats.entryCount > 0);

    // If offline AND no cached Black Box logs yet -> show connect hint
    if (!online && !hasOfflineBlackBox) {
      stopStream();
      stopAutoRefresh();
      container.innerHTML = `
        <div class="wbd-pane-scroll">
          <div class="surface-card">
            <h3>📜 日志监控与黑匣子中心</h3>
            <p class="hint">当前尚未连接到 WebOS 后端 (:18999)，且浏览器黑匣子暂无已录制的日志。连接后后台会自动实时缓存全部监控日志，断线后也可直接在此查看和打包下载。</p>
            <button type="button" class="btn btn-primary btn-sm" id="logs-goto-sys">前往「🖥️ 系统」</button>
          </div>
        </div>
      `;
      const goBtn = container.querySelector("#logs-goto-sys");
      if (goBtn) goBtn.onclick = () => onJumpToSystem && onJumpToSystem();
      return;
    }

    if (online && !hasLogsCap && !hasOfflineBlackBox) {
      container.innerHTML = `
        <div class="wbd-pane-scroll">
          <div class="surface-card">
            <h3>📜 需要升级后端至 v5.4.0+</h3>
            <p class="hint">当前连接的后端版本（v${escapeHtml((s.agentHealth.info && s.agentHealth.info.version) || "旧版")}）尚未包含日志黑匣子引擎。请点右上角「⚡ 更新服务端」热升级后刷新。</p>
          </div>
        </div>
      `;
      return;
    }

    const offlineMode = !online || !hasLogsCap;
    if (!offlineMode) {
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
    } else {
      stopAutoRefresh();
    }

    const items = buildMergedItems(!offlineMode);
    const cfg = (watchlistData && watchlistData.archive) || {};
    const sched = (watchlistData && watchlistData.scheduler) || {};
    const history = (watchlistData && watchlistData.history) || [];
    const localArcs = (watchlistData && watchlistData.localArchives) || [];
    const sessKey = getSessionSshClientKey();
    const vaultKeyInBrowser = Boolean(sessKey && sessKey.privateKey);
    const sshReady = Boolean(sched.sshKeyReady || vaultKeyInBrowser);

    const enabledCount = items.filter((x) => x.enabled).length;
    const filteredItems = items.filter((it) => categoryFilter === "all" || it.category === categoryFilter);
    const activeItem = getSelectedItem(items);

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
        ${
          offlineMode
            ? `
              <!-- Offline Flight-Recorder Survival Banner -->
              <div class="logs-offline-banner">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <strong>📦 离线黑匣子模式（沙箱已断开）</strong>
                  <span>已保住 <strong>${bbStats.entryCount}</strong> 份日志（共 <strong>${formatBytes(bbStats.totalBytes)}</strong>，其中未推送远端的最后实时增量 <strong>${formatBytes(bbStats.unsyncedBytes)}</strong>）</span>
                  ${bbStats.hostName ? `<span class="badge">${escapeHtml(bbStats.hostName)}</span>` : ""}
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <button type="button" class="btn btn-primary btn-xs" id="logs-bb-zip">📦 打包下载全部黑匣子 (.zip)</button>
                  <button type="button" class="btn btn-secondary btn-xs" id="logs-bb-gsearch">🔎 跨日志全局搜 (kill|persist)</button>
                  <button type="button" class="btn btn-ghost btn-xs" id="logs-bb-clear">🧹 清空黑匣子</button>
                  <button type="button" class="btn btn-ghost btn-xs" id="logs-goto-sys">🖥️ 去系统页重连</button>
                </div>
              </div>
            `
            : `
              <!-- Online Archival + Flight Recorder Control Bar -->
              <div class="logs-topbar">
                <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0">
                  <span style="font-weight:700;font-size:14px">📜 日志黑匣子</span>
                  ${
                    bbStats
                      ? `<span class="badge ${bbStats.status === "recording" ? "badge-green" : bbStats.status === "disconnected" ? "badge-red" : ""}" id="logs-bb-stats-pill" title="单连接 400ms 全量实时录播所有监控日志至浏览器内存与 IndexedDB；远端确认保存后自动清理已同步段">
                           ${
                             bbStats.status === "recording"
                               ? `✈️ 黑匣子录播中 · ${bbStats.entryCount}份 · 待远端确认 ${formatBytes(bbStats.unsyncedBytes)} · 缓存 ${formatBytes(bbStats.totalBytes)}`
                               : bbStats.status === "disconnected"
                               ? `📦 已断联保底 · ${bbStats.entryCount}份 · 未同步 ${formatBytes(bbStats.unsyncedBytes)}`
                               : `✈️ 黑匣子待机 (${bbStats.entryCount}份)`
                           }
                         </span>`
                      : ""
                  }
                  <span class="badge ${sched.enabled ? "badge-green" : ""}">
                    ${
                      pushing || sched.pushing
                        ? "⏳ 推送中..."
                        : sched.enabled
                        ? `🟢 远端定时 ${cfg.intervalSec || 30}s (${nextInSec}s后)`
                        : "⚪ 远端定时未开"
                    }
                  </span>
                  <span class="badge badge-blue" title="远端归档目标">${escapeHtml(targetSummary)}</span>
                  ${
                    cfg.remoteType === "ssh" && !sshReady
                      ? `<button type="button" class="btn btn-secondary btn-xs" id="logs-unlock-hint">🔒 解锁保险箱载入 SSH 密钥</button>`
                      : ""
                  }
                </div>
                <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                  <button type="button" class="btn btn-secondary btn-xs" id="logs-bb-gsearch" title="一次搜索黑匣子缓存的全部 17 份日志">🔎 跨日志搜全部</button>
                  <button type="button" class="btn btn-secondary btn-xs" id="logs-bb-zip" title="纯前端将全部已录日志（含未同步尾段）打包成 .zip 下载，断线后同样可用">📦 打包下载 (.zip)</button>
                  <button type="button" class="btn btn-primary btn-xs" id="logs-push-now" ${pushing ? "disabled" : ""}>
                    ${pushing ? "⏳ 推送中..." : "📤 立即推远端"}
                  </button>
                  <button type="button" class="btn ${sched.enabled ? "btn-danger" : "btn-success"} btn-xs" id="logs-toggle-sched">
                    ${sched.enabled ? "⏸ 停定时" : "⏰ 开定时"}
                  </button>
                  <button type="button" class="btn btn-ghost btn-xs" id="logs-toggle-cfg">
                    ⚙️ ${showConfigDrawer ? "收起" : "设置"}
                  </button>
                </div>
              </div>
            `
        }

        ${
          !offlineMode && lastPush && !showConfigDrawer
            ? `<div class="logs-lastpush-strip ${lastPush.ok ? "ok" : "err"}">
                 <span>${lastPush.ok ? "✅" : "⚠️"} 最近远端归档 (${escapeHtml(lastPush.timeStr || "")} · ${lastPush.trigger === "scheduled" ? "定时" : "手动"}): ${escapeHtml(lastPush.message || "")}</span>
                 <div style="display:flex;gap:6px;align-items:center">
                   ${
                     bbStats
                       ? `<label class="ign-chk" style="font-size:11.5px"><input type="checkbox" id="logs-bb-toggle-auto" ${bbStats.autoRecord ? "checked" : ""} />后台全量实时黑匣子</label>
                          <button type="button" class="btn btn-ghost btn-xs" id="logs-bb-clear">🧹 清空前端缓存</button>`
                       : ""
                   }
                 </div>
               </div>`
            : ""
        }

        ${
          !offlineMode && showConfigDrawer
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
                    <label>定时间隔（秒，默认 30s，最低 15s）</label>
                    <div style="display:flex;gap:4px;align-items:center">
                      <input type="number" id="lcfg-interval" class="fs-path-input" min="15" max="86400" value="${Number(cfg.intervalSec || 30)}" />
                      <button type="button" class="btn btn-ghost btn-xs" data-iv-preset="15">15s</button>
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
                        ? `<label class="ign-chk"><input type="checkbox" id="lcfg-append" ${cfg.appendRemoteLogs !== false ? "checked" : ""} />远端自动拼接持续日志（live/&lt;分类&gt;/*.log）</label>`
                        : ""
                    }
                    <label class="ign-chk"><input type="checkbox" id="lcfg-redact" ${cfg.redactSecrets !== false ? "checked" : ""} />自动脱敏私钥/AuthKey/Token</label>
                    ${bbStats ? `<label class="ign-chk"><input type="checkbox" id="logs-bb-toggle-auto" ${bbStats.autoRecord ? "checked" : ""} />后台全量实时黑匣子（断线自动保底，远端确认后清旧）</label>` : ""}
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button type="button" class="btn btn-ghost btn-xs" id="logs-bb-clear">🧹 清空前端黑匣子</button>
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
                          <div style="font-weight:600;font-size:12px;margin-bottom:4px">💾 服务端快照包（在线可下载）</div>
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
                                : `<span style="font-size:11.5px;color:var(--text-muted)">暂无服务端归档包</span>`
                            }
                          </div>
                        </div>
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }

        <!-- Master-Detail Split: Watchlist + Live/Offline Black Box Viewer -->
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
            ${
              !offlineMode
                ? `<div style="display:flex;gap:5px;padding:6px 8px;border-bottom:1px solid var(--border);background:var(--bg-subtle)">
                     <button type="button" class="btn btn-primary btn-xs" id="logs-add-btn" style="flex:1">➕ 添加日志</button>
                     <button type="button" class="btn btn-secondary btn-xs" id="logs-disc-btn" style="flex:1">🔍 扫描发现</button>
                     <button type="button" class="btn btn-ghost btn-xs" id="logs-reload-btn" title="刷新状态 (${enabledCount}/${items.length}参与归档)">🔄</button>
                   </div>`
                : `<div style="padding:6px 10px;font-size:11.5px;color:#92400e;background:#fffbeb;border-bottom:1px solid #fde68a">
                     📦 离线缓存共 ${items.length} 份日志，点击任意项查看或下载
                   </div>`
            }
            <div class="logs-list-scroll">
              ${
                filteredItems.length
                  ? filteredItems
                      .map((it) => {
                        const isSel = activeItem && activeItem.id === it.id;
                        const dot = offlineMode ? "📦" : it.kind === "win_event" ? "🪟" : !it.exists ? "🔴" : it.active ? "🟢" : "⚪";
                        const bbBadge =
                          it.bbUnsyncedBytes > 0
                            ? `<span class="logs-bb-unacked" data-bb-pill="${escapeHtml(it.id)}" title="前端已捕获但尚未确认落盘至远端服务器的新增字节">+${formatBytes(it.bbUnsyncedBytes)}</span>`
                            : it.bbCachedBytes > 0
                            ? `<span class="logs-bb-synced" data-bb-pill="${escapeHtml(it.id)}" title="已同步至远端并保留最近上下文">已同步</span>`
                            : `<span data-bb-pill="${escapeHtml(it.id)}"></span>`;
                        return `
                          <div class="logs-item ${isSel ? "active" : ""}" data-select-log="${escapeHtml(it.id)}">
                            ${!offlineMode ? `<input type="checkbox" data-toggle-log="${escapeHtml(it.id)}" ${it.enabled ? "checked" : ""} title="勾选参与远端定时推送" />` : ""}
                            <div class="logs-item-body">
                              <div class="logs-item-title">
                                <span>${dot}</span>
                                <span class="logs-item-name" title="${escapeHtml(it.path)}">${escapeHtml(it.name)}</span>
                                ${bbBadge}
                              </div>
                              <div class="logs-item-meta">
                                <span class="logs-cat-tag">${escapeHtml(CAT_LABELS[it.category] || it.category)}</span>
                                <span>${offlineMode ? `缓存 ${formatBytes(it.bbCachedBytes || 0)}` : it.exists ? formatBytes(it.size) : it.kind === "win_event" ? "事件通道" : "未找到"}</span>
                                <span>· ${formatAge(it.ageSec)}</span>
                              </div>
                            </div>
                            ${!offlineMode ? `<button type="button" class="btn btn-ghost btn-xs logs-del-btn" data-del-log="${escapeHtml(it.id)}" title="移除此监控项">✕</button>` : ""}
                          </div>
                        `;
                      })
                      .join("")
                  : `<div style="padding:20px;text-align:center;color:var(--text-muted);font-size:12.5px">该分类下暂无监控日志</div>`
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
                        <span class="badge ${offlineMode ? "badge-red" : "badge-green"}" id="logs-stream-badge">
                          ${offlineMode ? `📦 离线黑匣子 · ${formatBytes(activeItem.bbCachedBytes || 0)}` : "✈️ 黑匣子实时中"}
                        </span>
                        <span class="badge" id="logs-match-badge" style="display:none"></span>
                      </div>
                      <div style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);word-break:break-all;margin-top:2px">${escapeHtml(activeItem.path)}</div>
                    </div>
                    <div style="display:flex;gap:5px;flex-wrap:wrap">
                      <button type="button" class="btn btn-secondary btn-xs" id="lv-pause">${paused ? "▶ 恢复滚动" : "⏸ 暂停滚动"}</button>
                      ${!offlineMode ? `<button type="button" class="btn btn-secondary btn-xs" id="lv-refresh" title="刷新当前日志 / 重新采集 Windows 事件">🔄 刷新</button>` : ""}
                      <button type="button" class="btn btn-secondary btn-xs" id="lv-copy">📋 复制</button>
                      <button type="button" class="btn btn-success btn-xs" id="lv-download" title="纯前端下载当前日志 .log（断线同样可用）">⬇ 下载 .log</button>
                      ${!offlineMode ? `<button type="button" class="btn btn-primary btn-xs" id="lv-push-one" ${pushing ? "disabled" : ""} title="单独快照并推送当前这份日志到远端">📤 仅推此项</button>` : ""}
                    </div>
                  </div>
                  <div class="logs-filter-bar">
                    <input type="text" id="lv-q" class="fs-path-input" value="${escapeHtml(filterQ)}" placeholder="即时过滤（不断流不清空，支持 | 或搜索如 kill|persist）；回车${offlineMode ? "全局搜索" : "深搜磁盘 4MB"}..." spellcheck="false" />
                    <button type="button" class="btn btn-ghost btn-xs" id="lv-clear-q" style="display:${filterQ.trim() || deepSearchResult !== null ? "inline-flex" : "none"}">✕ 清除</button>
                    <button type="button" class="btn btn-secondary btn-xs" id="lv-back-live" style="display:${deepSearchResult !== null ? "inline-flex" : "none"}">↩ 回到实时流</button>
                    ${
                      !offlineMode
                        ? `<button type="button" class="btn btn-primary btn-xs" id="lv-deep-search" title="向服务端扫描文件末尾 4 MB 历史内容">🔎 深搜 4MB</button>`
                        : `<button type="button" class="btn btn-primary btn-xs" id="lv-gsearch-inline">🔎 搜遍全部 ${items.length} 份</button>`
                    }
                  </div>
                  <pre id="logs-viewer-pre" class="logs-viewer-pre">${escapeHtml(computeDisplayedText(activeItem, !offlineMode).text)}</pre>
                `
                : `<div style="padding:36px;text-align:center;color:var(--text-muted)">请从左侧选择或添加一个日志文件</div>`
            }
          </div>
        </div>
      </div>
    `;

    // Bind Black Box & Top Bar events
    const goSysBtn = container.querySelector("#logs-goto-sys");
    if (goSysBtn) goSysBtn.onclick = () => onJumpToSystem && onJumpToSystem();
    const unlockBtn = container.querySelector("#logs-unlock-hint");
    if (unlockBtn) unlockBtn.onclick = () => onJumpToSystem && onJumpToSystem();

    const bbZipBtn = container.querySelector("#logs-bb-zip");
    if (bbZipBtn && logBlackBox) {
      bbZipBtn.onclick = () => {
        const ok = logBlackBox.downloadAllAsZip();
        showToast(ok ? "📦 已打包下载全部黑匣子日志 (.zip，含未同步尾段)" : "黑匣子暂无可下载日志");
      };
    }
    const bbGsearchBtn = container.querySelector("#logs-bb-gsearch");
    if (bbGsearchBtn) bbGsearchBtn.onclick = () => openGlobalSearchModal();

    const bbClearBtn = container.querySelector("#logs-bb-clear");
    if (bbClearBtn && logBlackBox) {
      bbClearBtn.onclick = async () => {
        if (!confirm("确认清空浏览器前端黑匣子缓存（含 IndexedDB）？\n建议先点「📦 打包下载 (.zip)」备份。")) return;
        await logBlackBox.clearAll();
        fallbackBuffer = "";
        deepSearchResult = null;
        showToast("🧹 已清空前端黑匣子缓存");
        render();
      };
    }

    const bbAutoChk = container.querySelector("#logs-bb-toggle-auto");
    if (bbAutoChk && logBlackBox) {
      bbAutoChk.onchange = () => {
        logBlackBox.setAutoRecord(bbAutoChk.checked);
        if (bbAutoChk.checked && !offlineMode) {
          logBlackBox.connect(s.agentBaseUrl, s.agentToken, { force: true });
        }
        showToast(bbAutoChk.checked ? "✈️ 已开启后台全量实时黑匣子" : "⏸ 已暂停后台黑匣子录播");
        render();
      };
    }

    const pushNowBtn = container.querySelector("#logs-push-now");
    if (pushNowBtn) pushNowBtn.onclick = () => triggerPush({ forceFullTail: false });

    const toggleSchedBtn = container.querySelector("#logs-toggle-sched");
    if (toggleSchedBtn) {
      toggleSchedBtn.onclick = () =>
        saveArchiveConfig(
          { enabled: !sched.enabled, pushImmediately: !sched.enabled },
          !sched.enabled ? `⏰ 已开启远端定时归档（每 ${cfg.intervalSec || 30}s，立即首推）` : "⏸ 已暂停远端定时归档"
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
    if (!offlineMode && showConfigDrawer) {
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
            intervalSec: Number(container.querySelector("#lcfg-interval").value || 30),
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
          saveArchiveConfig(patch, "✅ 远端归档策略已保存");
        };
      }
      const forceFullBtn = container.querySelector("#lcfg-force-full");
      if (forceFullBtn) forceFullBtn.onclick = () => triggerPush({ forceFullTail: true });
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
            fallbackBuffer = "";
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
        if (id === selectedId) return;
        selectedId = id;
        deepSearchResult = null;
        const nextItem = items.find((x) => x.id === id);
        render();
        if (!offlineMode && nextItem) {
          attachFallbackSingleStream(nextItem, { refreshWinEvent: nextItem.kind === "win_event" });
        }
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
      if (refBtn) refBtn.onclick = () => attachFallbackSingleStream(activeItem, { refreshWinEvent: true });

      const copyBtn = container.querySelector("#lv-copy");
      if (copyBtn) {
        copyBtn.onclick = async () => {
          const txt = computeDisplayedText(activeItem, !offlineMode).text;
          if (!txt || !txt.trim()) return showToast("暂无日志可复制");
          const ok = await copyTextSafe(txt);
          showToast(ok ? `✅ 已复制日志（${txt.trim().split(/\r?\n/).length} 行）` : "复制失败");
        };
      }
      const dlBtn = container.querySelector("#lv-download");
      if (dlBtn) {
        dlBtn.onclick = () => {
          if (logBlackBox && logBlackBox.getEntry(activeItem.id)) {
            const ok = logBlackBox.downloadSingleLog(activeItem.id);
            showToast(ok ? `⬇ 已下载 ${activeItem.name}` : "当前日志缓存为空");
          } else {
            const txt = computeDisplayedText(activeItem, !offlineMode).text;
            if (!txt.trim()) return showToast("暂无日志可下载");
            downloadTextBlob(txt, `${activeItem.id || "log"}.log`);
            showToast(`⬇ 已下载 ${activeItem.name}`);
          }
        };
      }
      const pushOneBtn = container.querySelector("#lv-push-one");
      if (pushOneBtn) {
        pushOneBtn.onclick = () => triggerPush({ itemIds: [activeItem.id], forceFullTail: true });
      }

      const qInput = container.querySelector("#lv-q");
      const clearQBtn = container.querySelector("#lv-clear-q");
      const backLiveBtn = container.querySelector("#lv-back-live");
      const deepBtn = container.querySelector("#lv-deep-search");
      const gsearchInline = container.querySelector("#lv-gsearch-inline");

      if (qInput) {
        qInput.addEventListener("input", () => {
          filterQ = qInput.value;
          deepSearchResult = null;
          updateViewerDomOnly();
        });
        qInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            filterQ = qInput.value;
            if (offlineMode) openGlobalSearchModal(filterQ);
            else runDeepFileSearch(activeItem);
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
      if (gsearchInline) gsearchInline.onclick = () => openGlobalSearchModal(filterQ);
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
      const items = buildMergedItems(true);
      const found = items.find((x) => String(x.path || "").toLowerCase() === String(filePath || "").toLowerCase());
      if (found) {
        selectedId = found.id;
        render();
        attachFallbackSingleStream(found);
      }
    },
    resetLoaded() {
      watchlistData = null;
      stopStream();
      stopAutoRefresh();
    }
  };
}
