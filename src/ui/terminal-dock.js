import { escapeHtml, copyTextSafe, showToast } from "./dom.js";

export function createTerminalDock({
  container,
  store,
  onRunCommand,
  onKillTask,
  onSaveAsTemplate,
  onSwitchHostAndRetry,
  onGotoBootstrap
}) {
  let activeTab = "output"; // "output" | "history"
  let historyCursor = -1;
  let lastRenderedTaskId = null;

  // Render static outer shell once so textarea keeps focus & selection cleanly
  container.innerHTML = `
    <div class="term-top" id="term-top-slot"></div>
    <div class="term-subbar" id="term-sub-slot"></div>
    <pre class="term-screen" id="term-screen-slot"></pre>
    <div id="term-diag-slot"></div>
    <div class="term-history-list" id="term-hist-slot" style="display:none"></div>
    <div class="term-input-area">
      <textarea
        id="term-input"
        class="term-textarea"
        spellcheck="false"
        placeholder="输入任意命令 (Ctrl+Enter 执行，↑/↓ 翻阅历史)..."
      ></textarea>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
        <div style="display:flex;gap:5px">
          <button type="button" class="wbd-top-btn" id="term-btn-clear-in" title="清空输入框">清空</button>
          <button type="button" class="wbd-top-btn" id="term-btn-save-tpl" title="将当前输入存为自定义命令模板">✨ 存为模板</button>
        </div>
        <div style="display:flex;gap:6px">
          <button type="button" class="btn btn-danger btn-sm" id="term-btn-kill" style="display:none">⏹ 中止</button>
          <button type="button" class="btn btn-primary btn-sm" id="term-btn-run">▶ 执行 (Ctrl+Enter)</button>
        </div>
      </div>
    </div>
  `;

  const topSlot = container.querySelector("#term-top-slot");
  const subSlot = container.querySelector("#term-sub-slot");
  const screenSlot = container.querySelector("#term-screen-slot");
  const diagSlot = container.querySelector("#term-diag-slot");
  const histSlot = container.querySelector("#term-hist-slot");
  const inputEl = container.querySelector("#term-input");
  const killBtn = container.querySelector("#term-btn-kill");
  const runBtn = container.querySelector("#term-btn-run");

  function triggerRunFromInput() {
    const cmd = inputEl.value.trim();
    if (!cmd) return showToast("请输入命令");
    const state = store.getState();
    historyCursor = -1;
    activeTab = "output";
    onRunCommand({
      title: "终端命令",
      command: cmd,
      shell: state.terminalShell || "ps",
      cwd: state.terminalCwd || ""
    });
  }

  runBtn.onclick = triggerRunFromInput;
  killBtn.onclick = () => onKillTask();

  container.querySelector("#term-btn-clear-in").onclick = () => {
    inputEl.value = "";
    inputEl.focus();
  };

  container.querySelector("#term-btn-save-tpl").onclick = () => {
    const cmd = inputEl.value.trim();
    if (!cmd) return showToast("请先在输入框输入命令");
    const state = store.getState();
    onSaveAsTemplate({
      command: cmd,
      api: state.terminalShell === "cmd" ? "cmd-exec" : "ps-exec"
    });
  };

  inputEl.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      triggerRunFromInput();
      return;
    }
    const hist = store.getState().history || [];
    if (!hist.length) return;
    // Recall previous command with ArrowUp when caret is on first line
    if (e.key === "ArrowUp" && inputEl.selectionStart === 0 && inputEl.selectionEnd === 0) {
      e.preventDefault();
      historyCursor = Math.min(hist.length - 1, historyCursor + 1);
      inputEl.value = hist[historyCursor].command || "";
    } else if (e.key === "ArrowDown" && historyCursor >= 0) {
      if (inputEl.selectionStart === inputEl.value.length) {
        e.preventDefault();
        historyCursor -= 1;
        inputEl.value = historyCursor >= 0 ? hist[historyCursor].command || "" : "";
      }
    }
  });

  function setDraft(command, shell) {
    inputEl.value = command || "";
    if (shell === "ps" || shell === "cmd") {
      store.setState({ terminalShell: shell });
    }
    inputEl.focus();
  }

  function showOutputTab() {
    activeTab = "output";
    render();
  }

  // Fast streaming update path (avoids touching header/input DOM on every chunk)
  function updateLiveOutput(text) {
    if (activeTab !== "output") return;
    const nearBottom = screenSlot.scrollHeight - screenSlot.scrollTop - screenSlot.clientHeight < 64;
    screenSlot.className = "term-screen";
    screenSlot.textContent = text;
    if (nearBottom) {
      screenSlot.scrollTop = screenSlot.scrollHeight;
    }
  }

  function render() {
    const state = store.getState();
    const running = state.runningTask;
    const last = state.lastResult;
    const history = state.history || [];
    const isAgentMode = state.backendMode === "agent";
    const agentOnline = Boolean(state.agentHealth && state.agentHealth.online);

    const dotClass = running ? "running" : last ? (last.ok ? "ok" : "fail") : "";

    topSlot.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px">
        <span class="status-dot ${dotClass}"></span>
        <strong style="font-size:12.5px">终端</strong>
        <button type="button" class="wbd-top-btn ${isAgentMode ? "accent" : ""}" id="term-mode-agent" style="height:24px;padding:0 7px;font-size:11px" title="通过自有服务端 :18999 流式执行（无长度/编码限制）">
          ${agentOnline ? "🟢 自有服务" : "⚪ 自有服务"}
        </button>
        <button type="button" class="wbd-top-btn ${!isAgentMode ? "active" : ""}" id="term-mode-tm" style="height:24px;padding:0 7px;font-size:11px" title="通过云机内置 59997 接口执行">
          🔧 59997
        </button>
      </div>
      <div style="display:flex;align-items:center;gap:5px">
        <button type="button" class="wbd-top-btn ${activeTab === "output" ? "active" : ""}" id="term-tab-out" style="height:24px;padding:0 7px;font-size:11px">输出</button>
        <button type="button" class="wbd-top-btn ${activeTab === "history" ? "active" : ""}" id="term-tab-hist" style="height:24px;padding:0 7px;font-size:11px">历史 (${history.length})</button>
        <button type="button" class="wbd-top-btn" id="term-btn-copy" style="height:24px;padding:0 7px;font-size:11px" title="一键复制终端全部输出">📋 复制</button>
        <button type="button" class="wbd-top-btn" id="term-btn-clear" style="height:24px;padding:0 7px;font-size:11px" title="清空屏幕">🗑</button>
      </div>
    `;

    topSlot.querySelector("#term-mode-agent").onclick = () => store.setState({ backendMode: "agent" });
    topSlot.querySelector("#term-mode-tm").onclick = () => store.setState({ backendMode: "taskmanager" });
    topSlot.querySelector("#term-tab-out").onclick = () => {
      activeTab = "output";
      render();
    };
    topSlot.querySelector("#term-tab-hist").onclick = () => {
      activeTab = "history";
      render();
    };
    topSlot.querySelector("#term-btn-copy").onclick = async () => {
      const txt = running
        ? running.liveText || screenSlot.textContent || ""
        : (last && last.outputText) || screenSlot.textContent || "";
      if (!txt || !txt.trim()) return showToast("暂无输出可复制");
      const ok = await copyTextSafe(txt);
      const lineCount = txt.trim().split(/\r?\n/).length;
      showToast(ok ? `✅ 已复制终端输出（${lineCount} 行）` : "复制失败，请手动选中按 Ctrl+C");
    };
    topSlot.querySelector("#term-btn-clear").onclick = () => {
      store.setState({ lastResult: null }, { persist: false, notify: true });
    };

    const shell = state.terminalShell || "ps";
    const cwdLabel = state.terminalCwd || "(默认目录)";
    let metaText = "就绪";
    if (running) {
      metaText = `⏳ 运行中 · ${running.title}`;
    } else if (last) {
      const codeStr = last.exitCode !== null && last.exitCode !== undefined ? `exit=${last.exitCode}` : `HTTP ${last.httpStatus}`;
      metaText = `${last.ok ? "✅" : "❌"} ${last.apiLabel} · ${codeStr} · ${last.durationMs}ms`;
    }

    subSlot.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1">
        <button type="button" class="wbd-top-btn ${shell === "ps" ? "active" : ""}" id="term-sh-ps" style="height:21px;padding:0 6px;font-size:10.5px">PS</button>
        <button type="button" class="wbd-top-btn ${shell === "cmd" ? "active" : ""}" id="term-sh-cmd" style="height:21px;padding:0 6px;font-size:10.5px">CMD</button>
        ${
          isAgentMode
            ? `<button type="button" id="term-cwd-btn" title="点击修改终端工作目录 (cwd)" style="background:none;border:none;color:#93c5fd;cursor:pointer;font-family:inherit;font-size:11px;padding:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:210px">📂 ${escapeHtml(cwdLabel)}</button>`
            : `<span style="font-size:11px;color:#64748b">59997 模式</span>`
        }
      </div>
      <div style="white-space:nowrap;font-size:11px;color:${running ? "#38bdf8" : last && !last.ok ? "#fca5a5" : "#94a3b8"}">
        ${escapeHtml(metaText)}
      </div>
    `;

    subSlot.querySelector("#term-sh-ps").onclick = () => store.setState({ terminalShell: "ps" });
    subSlot.querySelector("#term-sh-cmd").onclick = () => store.setState({ terminalShell: "cmd" });
    const cwdBtn = subSlot.querySelector("#term-cwd-btn");
    if (cwdBtn) {
      cwdBtn.onclick = () => {
        const next = prompt("设置终端工作目录 (留空使用服务端默认目录):", state.terminalCwd || "");
        if (next === null) return;
        store.setState({ terminalCwd: next.trim() });
      };
    }

    // Running vs Idle buttons
    killBtn.style.display = running && running.backend === "agent" ? "" : "none";
    runBtn.disabled = Boolean(running);
    runBtn.textContent = running ? "⏳ 运行中..." : "▶ 执行 (Ctrl+Enter)";

    if (activeTab === "output") {
      screenSlot.style.display = "";
      histSlot.style.display = "none";

      if (running) {
        screenSlot.className = "term-screen";
        screenSlot.textContent = running.liveText || `⏳ 正在执行 [${running.title}] ...\n`;
        if (lastRenderedTaskId !== running.taskId) {
          lastRenderedTaskId = running.taskId;
          screenSlot.scrollTop = screenSlot.scrollHeight;
        }
        diagSlot.innerHTML = "";
      } else if (last) {
        screenSlot.className = `term-screen ${last.ok ? "ok" : "fail"}`;
        const headerLine = `$ [${last.timestamp}] ${last.title} (${last.apiLabel}${last.cwd ? " @ " + last.cwd : ""})\n`;
        const bodyText = last.outputText && last.outputText.length > 0 ? last.outputText : "(命令执行完毕，无标准输出)";
        screenSlot.textContent = headerLine + "─".repeat(44) + "\n" + bodyText;
        if (lastRenderedTaskId !== last.id) {
          lastRenderedTaskId = last.id;
          screenSlot.scrollTop = screenSlot.scrollHeight;
        }

        if (last.diagnostics && Array.isArray(last.diagnostics.tips) && last.diagnostics.tips.length) {
          const mismatch = last.diagnostics.context && last.diagnostics.context.envMismatchHint;
          diagSlot.innerHTML = `
            <div class="term-diag">
              <strong>🔍 连接诊断</strong>
              <ul>${last.diagnostics.tips.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                ${
                  mismatch
                    ? `<button type="button" class="btn btn-primary btn-xs" id="diag-swap-host">切换为 ${escapeHtml(mismatch.targetHost)} 并重试</button>`
                    : ""
                }
                ${
                  last.backend === "agent"
                    ? `<button type="button" class="btn btn-success btn-xs" id="diag-goto-boot">🚀 去一键启动自有服务端</button>
                       <button type="button" class="btn btn-secondary btn-xs" id="diag-retry-tm">改用 59997 重试</button>`
                    : ""
                }
              </div>
            </div>
          `;
          const swapBtn = diagSlot.querySelector("#diag-swap-host");
          if (swapBtn && mismatch) {
            swapBtn.onclick = () => onSwitchHostAndRetry(mismatch.targetHost, last);
          }
          const bootBtn = diagSlot.querySelector("#diag-goto-boot");
          if (bootBtn) bootBtn.onclick = () => onGotoBootstrap();
          const retryTm = diagSlot.querySelector("#diag-retry-tm");
          if (retryTm) {
            retryTm.onclick = () => {
              store.setState({ backendMode: "taskmanager" });
              onRunCommand({
                title: last.title,
                command: last.command,
                shell: last.apiLabel.includes("CMD") ? "cmd" : "ps",
                forceBackend: "taskmanager"
              });
            };
          }
        } else {
          diagSlot.innerHTML = "";
        }
      } else {
        screenSlot.className = "term-screen";
        screenSlot.textContent =
          "Web Bridge v3 常驻终端已就绪。\n\n" +
          "• 在左侧「⚡ 命令」点选任意模板即可直接输出到此；\n" +
          "• 在左侧「📁 文件」点击「在此开终端」可一键切换工作目录；\n" +
          "• 连接自有服务端 (:18999) 后支持实时流式输出、任意长度脚本、完整中文与随时中止 (Kill)。";
        diagSlot.innerHTML = "";
      }
    } else {
      screenSlot.style.display = "none";
      diagSlot.innerHTML = "";
      histSlot.style.display = "flex";

      if (!history.length) {
        histSlot.innerHTML = `<div style="margin:auto;color:#64748b;text-align:center">暂无历史记录</div>`;
      } else {
        histSlot.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:2px">
            <span style="font-size:11.5px;color:#94a3b8">最近 ${history.length} 条记录</span>
            <button type="button" class="wbd-top-btn" id="term-hist-clear" style="height:22px;font-size:11px">清空历史</button>
          </div>
          ${history
            .map(
              (item, idx) => `
            <div class="term-hist-item">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                <strong style="color:${item.ok ? "#6ee7b7" : "#fca5a5"}">${item.ok ? "✅" : "❌"} ${escapeHtml(item.title)}</strong>
                <span style="font-size:11px;color:#94a3b8">${escapeHtml(item.timestamp)} · ${escapeHtml(item.durationMs)}ms</span>
              </div>
              <div class="term-hist-cmd" title="${escapeHtml(item.command)}">${escapeHtml(item.command)}</div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button type="button" class="wbd-top-btn" style="height:22px;font-size:11px" data-h-view="${idx}">查看输出</button>
                <button type="button" class="wbd-top-btn" style="height:22px;font-size:11px" data-h-copy="${idx}">📋 复制输出</button>
                ${
                  item.backend === "frontend"
                    ? ""
                    : `<button type="button" class="wbd-top-btn" style="height:22px;font-size:11px" data-h-fill="${idx}">填入输入</button>
                       <button type="button" class="wbd-top-btn active" style="height:22px;font-size:11px" data-h-rerun="${idx}">▶ 重跑</button>`
                }
              </div>
            </div>
          `
            )
            .join("")}
        `;

        histSlot.querySelector("#term-hist-clear").onclick = () => store.clearHistory();
        histSlot.querySelectorAll("[data-h-view]").forEach((btn) => {
          btn.onclick = () => {
            const item = history[Number(btn.getAttribute("data-h-view"))];
            if (item) {
              activeTab = "output";
              store.setState({ lastResult: item }, { persist: false, notify: true });
            }
          };
        });
        histSlot.querySelectorAll("[data-h-copy]").forEach((btn) => {
          btn.onclick = async () => {
            const item = history[Number(btn.getAttribute("data-h-copy"))];
            const txt = (item && item.outputText) || "";
            if (!txt) return showToast("该记录暂无输出可复制");
            const ok = await copyTextSafe(txt);
            showToast(ok ? `✅ 已复制 [${item.title}] 输出` : "复制失败");
          };
        });
        histSlot.querySelectorAll("[data-h-fill]").forEach((btn) => {
          btn.onclick = () => {
            const item = history[Number(btn.getAttribute("data-h-fill"))];
            if (item) {
              setDraft(item.command, item.apiLabel && item.apiLabel.includes("CMD") ? "cmd" : "ps");
            }
          };
        });
        histSlot.querySelectorAll("[data-h-rerun]").forEach((btn) => {
          btn.onclick = () => {
            const item = history[Number(btn.getAttribute("data-h-rerun"))];
            if (item) {
              activeTab = "output";
              onRunCommand({
                title: item.title,
                command: item.command,
                shell: item.apiLabel && item.apiLabel.includes("CMD") ? "cmd" : "ps",
                cwd: item.cwd || ""
              });
            }
          };
        });
      }
    }
  }

  return {
    render,
    setDraft,
    showOutputTab,
    updateLiveOutput,
    focusInput: () => inputEl.focus()
  };
}
