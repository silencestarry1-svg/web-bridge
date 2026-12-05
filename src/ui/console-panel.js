import { escapeHtml, copyTextSafe, showToast } from "./dom.js";

export function createConsolePanel({
  container,
  store,
  getEndpointsConfig,
  onRunCommand,
  onSaveAsTemplate
}) {
  let rightTab = "terminal"; // "terminal" | "history"
  let outputFormat = "pretty"; // "pretty" | "raw"

  container.innerHTML = `
    <div class="wb-panel wb-console-sticky">
      <div>
        <div class="wb-console-tabs">
          <div class="wb-console-tab-group">
            <button type="button" class="wb-group-tab active" data-console-tab="terminal">💻 自由终端 & 回显</button>
            <button type="button" class="wb-group-tab" data-console-tab="history" id="wb-tab-history-btn">🕒 历史记录 (0)</button>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="wb-btn-clear-hist" style="display:none">清空历史</button>
        </div>

        <div id="wb-console-main-view">
          <div class="wb-adhoc-box">
            <div class="wb-adhoc-header">
              <div style="display:flex;align-items:center;gap:8px">
                <strong style="font-size:13px">自由命令执行</strong>
                <select id="wb-adhoc-api" class="wb-badge wb-badge-api" style="height:28px;cursor:pointer"></select>
              </div>
              <span style="font-size:11.5px;color:var(--text-muted)">Ctrl + Enter 快捷执行</span>
            </div>
            <textarea
              id="wb-adhoc-input"
              class="wb-adhoc-textarea"
              spellcheck="false"
              placeholder="输入任意 PowerShell / CMD 命令，或从左侧模板点「↗ 终端」载入..."
            >whoami</textarea>
            <div class="wb-adhoc-actions">
              <div style="display:flex;gap:6px">
                <button type="button" class="btn btn-ghost btn-sm" id="wb-adhoc-save-tpl">✨ 存为模板</button>
                <button type="button" class="btn btn-ghost btn-sm" id="wb-adhoc-clear">清空输入</button>
              </div>
              <button type="button" class="btn btn-primary" id="wb-adhoc-run">▶ 执行命令</button>
            </div>
          </div>

          <div id="wb-terminal-slot"></div>
        </div>

        <div id="wb-console-history-view" style="display:none"></div>
      </div>
    </div>
  `;

  const adhocInput = container.querySelector("#wb-adhoc-input");
  const adhocApiSelect = container.querySelector("#wb-adhoc-api");
  const adhocRunBtn = container.querySelector("#wb-adhoc-run");
  const mainView = container.querySelector("#wb-console-main-view");
  const historyView = container.querySelector("#wb-console-history-view");
  const terminalSlot = container.querySelector("#wb-terminal-slot");
  const historyTabBtn = container.querySelector("#wb-tab-history-btn");
  const clearHistBtn = container.querySelector("#wb-btn-clear-hist");

  container.querySelectorAll("[data-console-tab]").forEach((btn) => {
    btn.onclick = () => {
      rightTab = btn.getAttribute("data-console-tab");
      render();
    };
  });

  clearHistBtn.onclick = () => {
    store.clearHistory();
    showToast("已清空历史执行记录");
  };

  adhocApiSelect.onchange = () => {
    store.setState({ selectedApiId: adhocApiSelect.value });
  };

  container.querySelector("#wb-adhoc-clear").onclick = () => {
    adhocInput.value = "";
    adhocInput.focus();
  };

  container.querySelector("#wb-adhoc-save-tpl").onclick = () => {
    const cmd = adhocInput.value.trim();
    if (!cmd) {
      showToast("请先输入命令再保存为模板");
      return;
    }
    onSaveAsTemplate({
      id: "custom_" + Date.now().toString(36),
      title: "",
      subtitle: "由自由终端保存",
      api: adhocApiSelect.value || "ps-exec",
      confirm: false,
      params: [],
      command: cmd
    });
  };

  function triggerAdhocRun() {
    const cmd = adhocInput.value;
    if (!cmd.trim()) {
      showToast("请输入要执行的命令");
      adhocInput.focus();
      return;
    }
    onRunCommand({
      taskId: "__adhoc__",
      title: "自由终端命令",
      apiId: adhocApiSelect.value || "ps-exec",
      command: cmd
    });
  }

  adhocRunBtn.onclick = () => {
    triggerAdhocRun();
  };

  adhocInput.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      triggerAdhocRun();
    }
  });

  function setCommandDraft({ command, apiId }) {
    adhocInput.value = command;
    if (apiId) {
      store.setState({ selectedApiId: apiId }, { persist: true, notify: false });
      adhocApiSelect.value = apiId;
    }
    rightTab = "terminal";
    store.setState({ mobileTab: "console" });
    adhocInput.focus();
    showToast("已载入自由终端");
  }

  function renderTerminal(state) {
    const isRunning = Boolean(state.runningTaskId);
    const res = state.lastResult;

    if (isRunning) {
      terminalSlot.innerHTML = `
        <div class="wb-terminal">
          <div class="wb-terminal-bar">
            <div class="wb-term-meta">
              <span class="wb-status-dot running"></span>
              <span>正在请求本地接口执行命令...</span>
            </div>
          </div>
          <pre class="wb-terminal-body">等待服务响应中，请稍候...</pre>
        </div>
      `;
      return;
    }

    if (!res) {
      terminalSlot.innerHTML = `
        <div class="wb-terminal">
          <div class="wb-terminal-bar">
            <div class="wb-term-meta">
              <span class="wb-status-dot"></span>
              <span>Ready · 等待指令执行</span>
            </div>
          </div>
          <pre class="wb-terminal-body">点击左侧任意模板卡片「▶ 立即执行」，或在上方输入命令按 Ctrl+Enter 运行。</pre>
        </div>
      `;
      return;
    }

    const dotClass = res.ok ? "ok" : "fail";
    const statusText = res.httpStatus ? `HTTP ${res.httpStatus}` : "网络错误";
    const exitBadge = res.exitCode !== null && res.exitCode !== undefined ? `· Exit ${res.exitCode}` : "";
    const displayedBody =
      outputFormat === "raw" && res.rawText
        ? res.rawJson
          ? JSON.stringify(res.rawJson, null, 2)
          : res.rawText
        : res.outputText || "<无标准输出>";

    let diagHtml = "";
    if (!res.ok && res.diagnostics && Array.isArray(res.diagnostics.tips)) {
      const mismatch = res.diagnostics.context && res.diagnostics.context.envMismatchHint;
      diagHtml = `
        <div class="wb-diag-box">
          <strong>🔍 故障自诊断与修复建议：</strong>
          <ul>
            ${res.diagnostics.tips.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}
          </ul>
          ${
            mismatch
              ? `<button type="button" class="btn btn-primary btn-sm" id="wb-diag-switch-retry" data-target-env="${escapeHtml(
                  mismatch.targetEnvId
                )}">⚡ 立即切换推荐环境并重试此命令</button>`
              : ""
          }
        </div>
      `;
    }

    terminalSlot.innerHTML = `
      <div class="wb-terminal">
        <div class="wb-terminal-bar">
          <div class="wb-term-meta">
            <span class="wb-status-dot ${dotClass}"></span>
            <span>${escapeHtml(statusText)} ${escapeHtml(exitBadge)}</span>
            <span>· ${escapeHtml(res.durationMs)}ms</span>
            <span>· ${escapeHtml(res.apiLabel || res.apiId)}</span>
          </div>
          <div style="display:flex;gap:6px">
            ${
              res.rawText
                ? `<button type="button" class="btn btn-secondary btn-sm" id="wb-term-toggle-raw" style="min-height:26px;padding:2px 8px;font-size:11.5px">
                    ${outputFormat === "raw" ? "切换纯文本" : "查看原始 JSON"}
                  </button>`
                : ""
            }
            <button type="button" class="btn btn-secondary btn-sm" id="wb-term-copy" style="min-height:26px;padding:2px 8px;font-size:11.5px">📋 复制</button>
          </div>
        </div>
        <div class="wb-terminal-cmd" title="${escapeHtml(res.command)}">
          [${escapeHtml(res.timestamp)}] ${escapeHtml(res.title)} · $ ${escapeHtml(res.command)}
        </div>
        <pre class="wb-terminal-body ${dotClass}">${escapeHtml(displayedBody)}</pre>
      </div>
      ${diagHtml}
    `;

    const toggleRawBtn = terminalSlot.querySelector("#wb-term-toggle-raw");
    if (toggleRawBtn) {
      toggleRawBtn.onclick = () => {
        outputFormat = outputFormat === "raw" ? "pretty" : "raw";
        renderTerminal(store.getState());
      };
    }

    const copyBtn = terminalSlot.querySelector("#wb-term-copy");
    if (copyBtn) {
      copyBtn.onclick = async () => {
        const ok = await copyTextSafe(displayedBody);
        showToast(ok ? "已复制终端回显内容" : "复制失败");
      };
    }

    const retrySwitchBtn = terminalSlot.querySelector("#wb-diag-switch-retry");
    if (retrySwitchBtn) {
      retrySwitchBtn.onclick = () => {
        const targetEnv = retrySwitchBtn.getAttribute("data-target-env");
        store.setState(
          {
            selectedEnvId: targetEnv,
            pingState: { status: "idle", latencyMs: null, message: "已切换" }
          },
          { persist: true, notify: false }
        );
        onRunCommand({
          taskId: "__retry__",
          title: res.title,
          apiId: res.apiId,
          command: res.command
        });
      };
    }
  }

  function renderHistory(state) {
    const list = state.history || [];
    if (!list.length) {
      historyView.innerHTML = `
        <div style="text-align:center;padding:32px 12px;color:var(--text-muted)">
          暂无历史执行记录。
        </div>
      `;
      return;
    }

    historyView.innerHTML = `
      <div class="wb-history-list">
        ${list
          .map(
            (item, idx) => `
          <div class="wb-history-item">
            <div class="wb-history-top">
              <div>
                <span class="wb-status-dot ${item.ok ? "ok" : "fail"}" style="margin-right:5px"></span>
                <span>${escapeHtml(item.title)}</span>
              </div>
              <span style="font-size:11.5px;color:var(--text-muted);font-family:var(--font-mono)">
                ${escapeHtml(item.timestamp)} · ${escapeHtml(item.durationMs)}ms
              </span>
            </div>
            <div class="wb-history-cmd">${escapeHtml(item.command)}</div>
            <div style="display:flex;gap:6px;justify-content:flex-end">
              <button type="button" class="btn btn-ghost btn-sm" data-hist-view="${idx}">查看输出</button>
              <button type="button" class="btn btn-ghost btn-sm" data-hist-draft="${idx}">填入终端</button>
              <button type="button" class="btn btn-secondary btn-sm" data-hist-rerun="${idx}">▶ 重跑</button>
            </div>
          </div>
        `
          )
          .join("")}
      </div>
    `;

    historyView.querySelectorAll("[data-hist-view]").forEach((btn) => {
      btn.onclick = () => {
        const item = list[Number(btn.getAttribute("data-hist-view"))];
        if (!item) return;
        rightTab = "terminal";
        store.setState({ lastResult: item }, { persist: false, notify: true });
      };
    });

    historyView.querySelectorAll("[data-hist-draft]").forEach((btn) => {
      btn.onclick = () => {
        const item = list[Number(btn.getAttribute("data-hist-draft"))];
        if (!item) return;
        setCommandDraft({ command: item.command, apiId: item.apiId });
      };
    });

    historyView.querySelectorAll("[data-hist-rerun]").forEach((btn) => {
      btn.onclick = () => {
        const item = list[Number(btn.getAttribute("data-hist-rerun"))];
        if (!item) return;
        rightTab = "terminal";
        onRunCommand({
          taskId: "__hist_rerun__",
          title: item.title,
          apiId: item.apiId,
          command: item.command
        });
      };
    });
  }

  function render() {
    const state = store.getState();
    const endpointsConfig = getEndpointsConfig();
    const apis = (endpointsConfig && endpointsConfig.apis) || {};

    // Sync API selector options
    const selectedApi = state.selectedApiId || endpointsConfig.defaultApi || "ps-exec";
    adhocApiSelect.innerHTML = Object.entries(apis)
      .map(
        ([id, def]) =>
          `<option value="${escapeHtml(id)}" ${id === selectedApi ? "selected" : ""}>${escapeHtml(
            def.shortLabel || def.name || id
          )}</option>`
      )
      .join("");

    adhocRunBtn.disabled = Boolean(state.runningTaskId);
    adhocRunBtn.textContent = state.runningTaskId ? "⏳ 执行中..." : "▶ 执行命令";

    historyTabBtn.textContent = `🕒 历史记录 (${(state.history || []).length})`;

    container.querySelectorAll("[data-console-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-console-tab") === rightTab);
    });

    const isHist = rightTab === "history";
    mainView.style.display = isHist ? "none" : "";
    historyView.style.display = isHist ? "" : "none";
    clearHistBtn.style.display = isHist && (state.history || []).length > 0 ? "" : "none";

    if (isHist) {
      renderHistory(state);
    } else {
      renderTerminal(state);
    }
  }

  return {
    render,
    setCommandDraft
  };
}
