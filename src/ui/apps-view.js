import { escapeHtml, copyTextSafe, showToast } from "./dom.js";
import { agentGet, agentPost } from "../core/transport.js";

export function createAppsView({ container, store }) {
  let subTab = "apps"; // "apps" | "procs" | "clipboard"
  let appsData = null;
  let procsData = [];
  let procFilter = "";
  let clipboardText = "";
  let loading = false;

  async function refreshApps() {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return;
    loading = true;
    render();
    try {
      appsData = await agentGet(s.agentBaseUrl, s.agentToken, "/api/apps");
    } catch (err) {
      showToast("扫描应用失败: " + err.message);
    } finally {
      loading = false;
      render();
    }
  }

  async function refreshProcs() {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return;
    loading = true;
    render();
    try {
      const res = await agentGet(s.agentBaseUrl, s.agentToken, "/api/processes", { q: procFilter });
      procsData = res.processes || [];
    } catch (err) {
      showToast("读取进程失败: " + err.message);
    } finally {
      loading = false;
      render();
    }
  }

  async function pullClipboard() {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return;
    try {
      const res = await agentGet(s.agentBaseUrl, s.agentToken, "/api/clipboard");
      clipboardText = res.text || "";
      render();
      showToast("已拉取云机剪贴板");
    } catch (err) {
      showToast("读取失败: " + err.message);
    }
  }

  async function launchTarget({ path, args = "", admin = false }) {
    const s = store.getState();
    try {
      const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/launch", { path, args, admin });
      showToast(`🚀 已启动: ${path}${res.pid ? " (PID " + res.pid + ")" : ""}`);
    } catch (err) {
      showToast("启动失败: " + err.message, 3200);
    }
  }

  function render() {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) {
      container.innerHTML = `
        <div class="tm-layout">
          <div class="surface-card">
            <h3>🚀 Web 应用启动器、进程管理与剪贴板（免系统 Explorer）</h3>
            <p style="color:var(--text-secondary)">支持自动扫描并一键启动本机/Scoop 软件、运行任意可执行文件或 Store/URL 协议、实时查杀进程与跨端剪贴板同步。</p>
            <p style="color:#b45309;font-weight:600">请先连接自有服务端 (<code>${escapeHtml(s.agentBaseUrl)}</code>)。</p>
            <button type="button" class="btn btn-primary" id="apps-goto-tm">🚀 前往 59997 面板一键启动自有服务端</button>
          </div>
        </div>
      `;
      container.querySelector("#apps-goto-tm").onclick = () => store.setState({ activeNav: "tm" });
      return;
    }

    if (subTab === "apps" && !appsData && !loading) {
      refreshApps();
      return;
    }

    let bodyHtml = "";
    if (subTab === "apps") {
      const known = (appsData && appsData.known) || [];
      const installed = known.filter((a) => a.installed);
      const missing = known.filter((a) => !a.installed);

      bodyHtml = `
        <div class="surface-card" style="margin-bottom:14px">
          <div style="font-weight:700;margin-bottom:8px">⚡ 快速运行任意程序 / 商店页面 / 网址（无需 Explorer）</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <input type="text" id="quick-launch-path" class="fs-path-input" placeholder="输入 exe 路径、ms-windows-store://... 或 https://..." />
            <input type="text" id="quick-launch-args" class="fs-path-input" style="max-width:180px" placeholder="启动参数（可选）" />
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px">
              <input type="checkbox" id="quick-launch-admin" /> 管理员
            </label>
            <button type="button" class="btn btn-primary btn-sm" id="quick-launch-btn">▶ 立即启动</button>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
            <button type="button" class="btn btn-ghost btn-xs" data-preset-launch="ms-windows-store://pdp/?ProductId=9N0DX20HK701">🛒 Store · Windows Terminal</button>
            <button type="button" class="btn btn-ghost btn-xs" data-preset-launch="https://outlook.live.com/mail/">📧 Outlook 网页版</button>
            <button type="button" class="btn btn-ghost btn-xs" data-preset-launch="ms-outlook:">📨 Outlook 客户端</button>
            <button type="button" class="btn btn-ghost btn-xs" data-preset-launch="powershell.exe">💻 PowerShell 窗口</button>
          </div>
        </div>

        <div style="font-weight:700;margin-bottom:8px">✅ 已安装应用 (${installed.length})</div>
        <div class="apps-grid" style="margin-bottom:16px">
          ${installed
            .map(
              (a) => `
            <div class="app-tile">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                <strong>${escapeHtml(a.name)}</strong>
                <span class="badge badge-green">${escapeHtml(a.category)}</span>
              </div>
              <div class="app-tile-path" title="${escapeHtml(a.path)}">${escapeHtml(a.path)}</div>
              <button type="button" class="btn btn-primary btn-sm" data-launch-path="${escapeHtml(a.path)}">▶ 启动</button>
            </div>
          `
            )
            .join("")}
        </div>

        ${
          missing.length
            ? `<div style="font-weight:600;color:var(--text-muted);margin-bottom:8px">未检测到 (${missing.length})</div>
               <div style="display:flex;gap:6px;flex-wrap:wrap">
                 ${missing.map((a) => `<span class="badge">${escapeHtml(a.name)}</span>`).join("")}
               </div>`
            : ""
        }
      `;
    } else if (subTab === "procs") {
      bodyHtml = `
        <div style="display:flex;gap:8px;margin-bottom:10px;align-items:center">
          <input type="search" id="proc-search" class="fs-path-input" value="${escapeHtml(procFilter)}" placeholder="按进程名、PID 或路径过滤..." />
          <button type="button" class="btn btn-primary btn-sm" id="proc-refresh">🔄 刷新进程</button>
        </div>
        <div class="surface-card" style="padding:0;overflow:hidden">
          <table class="fs-table">
            <thead>
              <tr>
                <th style="width:72px">PID</th>
                <th>进程名</th>
                <th style="width:86px">内存</th>
                <th>路径 / 窗口标题</th>
                <th style="width:82px;text-align:right">操作</th>
              </tr>
            </thead>
            <tbody>
              ${
                procsData.length === 0
                  ? `<tr><td colspan="5" style="text-align:center;padding:20px;color:var(--text-muted)">${loading ? "正在读取..." : "暂无数据，点击刷新"}</td></tr>`
                  : procsData
                      .map(
                        (p) => `
                      <tr>
                        <td style="font-family:var(--font-mono)">${escapeHtml(p.pid)}</td>
                        <td><strong>${escapeHtml(p.name)}</strong></td>
                        <td style="font-family:var(--font-mono)">${escapeHtml(p.memMb)} MB</td>
                        <td style="font-size:11.5px;color:var(--text-muted);max-width:260px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(p.path || p.title)}">${escapeHtml(p.title || p.path || "-")}</td>
                        <td style="text-align:right">
                          <button type="button" class="btn btn-ghost btn-xs" style="color:#dc2626" data-kill-pid="${escapeHtml(p.pid)}">⏹ 结束</button>
                        </td>
                      </tr>
                    `
                      )
                      .join("")
              }
            </tbody>
          </table>
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="surface-card">
          <h3>📋 云机系统剪贴板同步（跨端免粘贴）</h3>
          <textarea id="clip-area" rows="8" style="width:100%;font-family:var(--font-mono);font-size:12.5px;padding:10px;border:1px solid var(--border-strong);border-radius:7px" placeholder="点击「读取云机剪贴板」拉取，或在此输入后点击「写入云机剪贴板」...">${escapeHtml(clipboardText)}</textarea>
          <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
            <button type="button" class="btn btn-secondary" id="clip-pull">⬇ 读取云机剪贴板</button>
            <button type="button" class="btn btn-primary" id="clip-push">⬆ 写入云机剪贴板</button>
            <button type="button" class="btn btn-ghost" id="clip-copy-local">📋 复制到当前浏览器</button>
          </div>
        </div>
      `;
    }

    container.innerHTML = `
      <div class="apps-layout">
        <div class="apps-subbar">
          <div style="display:flex;gap:6px">
            <button type="button" class="cmd-pill ${subTab === "apps" ? "active" : ""}" data-sub="apps">📦 应用启动器</button>
            <button type="button" class="cmd-pill ${subTab === "procs" ? "active" : ""}" data-sub="procs">📊 进程管理</button>
            <button type="button" class="cmd-pill ${subTab === "clipboard" ? "active" : ""}" data-sub="clipboard">📋 剪贴板同步</button>
          </div>
          ${subTab === "apps" ? `<button type="button" class="btn btn-ghost btn-xs" id="apps-rescan">🔄 重新扫描</button>` : ""}
        </div>
        <div class="apps-content">${bodyHtml}</div>
      </div>
    `;

    container.querySelectorAll("[data-sub]").forEach((btn) => {
      btn.onclick = () => {
        subTab = btn.getAttribute("data-sub");
        render();
        if (subTab === "procs") refreshProcs();
        if (subTab === "clipboard") pullClipboard();
      };
    });

    const rescan = container.querySelector("#apps-rescan");
    if (rescan) rescan.onclick = () => refreshApps();

    const qlBtn = container.querySelector("#quick-launch-btn");
    if (qlBtn) {
      qlBtn.onclick = () => {
        const p = container.querySelector("#quick-launch-path").value.trim();
        const a = container.querySelector("#quick-launch-args").value.trim();
        const adm = container.querySelector("#quick-launch-admin").checked;
        if (!p) return showToast("请输入要启动的路径或 URL");
        launchTarget({ path: p, args: a, admin: adm });
      };
    }

    container.querySelectorAll("[data-preset-launch]").forEach((btn) => {
      btn.onclick = () => launchTarget({ path: btn.getAttribute("data-preset-launch") });
    });

    container.querySelectorAll("[data-launch-path]").forEach((btn) => {
      btn.onclick = () => launchTarget({ path: btn.getAttribute("data-launch-path") });
    });

    const pRef = container.querySelector("#proc-refresh");
    if (pRef) pRef.onclick = () => refreshProcs();
    const pSearch = container.querySelector("#proc-search");
    if (pSearch) {
      pSearch.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          procFilter = pSearch.value;
          refreshProcs();
        }
      });
    }

    container.querySelectorAll("[data-kill-pid]").forEach((btn) => {
      btn.onclick = async () => {
        const pid = Number(btn.getAttribute("data-kill-pid"));
        if (btn.getAttribute("data-armed") !== "1") {
          btn.setAttribute("data-armed", "1");
          btn.textContent = "确认?";
          setTimeout(() => {
            btn.removeAttribute("data-armed");
            btn.textContent = "⏹ 结束";
          }, 3000);
          return;
        }
        try {
          await agentPost(s.agentBaseUrl, s.agentToken, "/api/processes/kill", { pid });
          showToast(`已结束进程 PID ${pid}`);
          refreshProcs();
        } catch (err) {
          showToast("结束失败: " + err.message);
        }
      };
    });

    const cPull = container.querySelector("#clip-pull");
    if (cPull) cPull.onclick = () => pullClipboard();
    const cPush = container.querySelector("#clip-push");
    if (cPush) {
      cPush.onclick = async () => {
        const val = container.querySelector("#clip-area").value;
        clipboardText = val;
        try {
          await agentPost(s.agentBaseUrl, s.agentToken, "/api/clipboard", { text: val });
          showToast("✅ 已写入云机剪贴板");
        } catch (err) {
          showToast("写入失败: " + err.message);
        }
      };
    }
    const cCopy = container.querySelector("#clip-copy-local");
    if (cCopy) {
      cCopy.onclick = async () => {
        const val = container.querySelector("#clip-area").value;
        const ok = await copyTextSafe(val);
        showToast(ok ? "已复制到本机浏览器剪贴板" : "复制失败");
      };
    }
  }

  return { render, refreshApps };
}
