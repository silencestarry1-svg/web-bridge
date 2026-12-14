import { escapeHtml, showToast } from "./dom.js";
import { agentGet, agentPost } from "../core/transport.js";

function formatUptime(sec) {
  const s = Number(sec) || 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)}天 ${h % 24}小时`;
  return `${h}小时 ${m}分钟`;
}

export function createWebOsView({
  container,
  store,
  onAttachJob,
  onShowOutputInTerminal,
  onOpenFileInEditor,
  onSyncStateNow,
  onUpgradeOwnServer
}) {
  let metrics = null;
  let jobs = [];
  let services = [];
  let plugins = [];
  let userPluginsDir = "";
  let loading = false;
  let loadedOnce = false;
  let bgJobTitle = "";
  let bgJobCmd = "";

  async function refreshAll({ silent = false } = {}) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) {
      render();
      return;
    }
    if (!silent) {
      loading = true;
      render();
    }
    try {
      const [mRes, jRes, sRes, pRes] = await Promise.all([
        agentGet(s.agentBaseUrl, s.agentToken, "/api/system/metrics").catch(() => null),
        agentGet(s.agentBaseUrl, s.agentToken, "/api/jobs").catch(() => ({ jobs: [] })),
        agentGet(s.agentBaseUrl, s.agentToken, "/api/services").catch(() => ({ services: [] })),
        agentGet(s.agentBaseUrl, s.agentToken, "/api/plugins").catch(() => ({ plugins: [] }))
      ]);
      metrics = mRes;
      jobs = (jRes && jRes.jobs) || [];
      services = (sRes && sRes.services) || [];
      plugins = (pRes && pRes.plugins) || [];
      userPluginsDir = (pRes && pRes.userPluginsDir) || "";
      loadedOnce = true;
    } finally {
      loading = false;
      render();
    }
  }

  function openNewServiceModal() {
    const s = store.getState();
    const defaultCwd = (s.agentHealth && s.agentHealth.info && s.agentHealth.info.downloads) || "";
    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal">
        <h3 style="margin:0 0 10px">＋ 启动托管常驻本地服务 (Stage 3)</h3>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
          <button type="button" class="btn btn-ghost btn-xs" id="svcm-tpl-http">📁 Downloads 静态文件服 (:8080)</button>
          <button type="button" class="btn btn-ghost btn-xs" id="svcm-tpl-py">🐍 自定义 Python HTTP (:9000)</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 110px;gap:8px">
          <div class="wb-form-row">
            <label>服务名称 *</label>
            <input type="text" id="svcm-name" placeholder="如：Downloads 静态服务" />
          </div>
          <div class="wb-form-row">
            <label>监听端口（可选）</label>
            <input type="number" id="svcm-port" value="8080" min="0" max="65535" />
          </div>
        </div>
        <div class="wb-form-row">
          <label>启动命令 (PowerShell) *</label>
          <input type="text" id="svcm-cmd" spellcheck="false" placeholder="python -m http.server 8080 --bind 0.0.0.0" style="font-family:var(--font-mono);font-size:12px" />
        </div>
        <div class="wb-form-row">
          <label>工作目录 (cwd)</label>
          <input type="text" id="svcm-cwd" value="${escapeHtml(defaultCwd)}" spellcheck="false" style="font-family:var(--font-mono);font-size:12px" />
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
          <button type="button" class="btn btn-ghost" id="svcm-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="svcm-start">🚀 启动并托管</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector("#svcm-cancel").onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };

    backdrop.querySelector("#svcm-tpl-http").onclick = () => {
      backdrop.querySelector("#svcm-name").value = "Downloads 文件服务";
      backdrop.querySelector("#svcm-port").value = "8080";
      backdrop.querySelector("#svcm-cmd").value = "python -m http.server 8080 --bind 0.0.0.0";
    };
    backdrop.querySelector("#svcm-tpl-py").onclick = () => {
      backdrop.querySelector("#svcm-name").value = "本地开发服务";
      backdrop.querySelector("#svcm-port").value = "9000";
      backdrop.querySelector("#svcm-cmd").value = "python -m http.server 9000 --bind 0.0.0.0";
    };

    backdrop.querySelector("#svcm-start").onclick = async () => {
      const name = backdrop.querySelector("#svcm-name").value.trim();
      const command = backdrop.querySelector("#svcm-cmd").value.trim();
      const port = Number(backdrop.querySelector("#svcm-port").value) || 0;
      const cwd = backdrop.querySelector("#svcm-cwd").value.trim();
      if (!name || !command) return showToast("请填写服务名称与启动命令");
      try {
        await agentPost(s.agentBaseUrl, s.agentToken, "/api/services/start", { name, command, port, cwd });
        showToast(`🚀 已托管启动服务: ${name}`);
        close();
        refreshAll({ silent: true });
      } catch (err) {
        showToast("启动失败: " + err.message, 3500);
      }
    };
  }

  function render() {
    const s = store.getState();
    const online = Boolean(s.agentHealth && s.agentHealth.online);

    if (!online) {
      container.innerHTML = `
        <div class="tm-layout">
          <div class="surface-card">
            <h3>🚀 WebOS 多级火箭控制台（当前处于 Stage 0：浏览器助推外壳）</h3>
            <p style="color:var(--text-secondary)">
              当前仅在浏览器运行，尚未接入本地 WebOS 内核。点击下方按钮发射 Stage 1 引导器，自动拉起本地 <strong>Stage 2 WebOS 内核 (:18999)</strong> 后，即可解锁：
            </p>
            <ul style="font-size:12.5px;color:var(--text-secondary);margin:8px 0 14px 18px;padding:0;line-height:1.8">
              <li><strong>三端状态自动同步</strong>（PC / MuMu / Tailscale 手机共享装机表、账户/Key 与自定义模板）</li>
              <li><strong>后端持久化后台任务引擎</strong>（关网页、刷新、切设备不断线，随时重连查看实时日志）</li>
              <li><strong>宿主机实时资源监控</strong>（内存 / 磁盘 / 运行时长 / 端口扫描）</li>
              <li><strong>Stage 3 热插拔后端插件 & 常驻服务托管</strong>（浏览器内写 Python 插件，热重载即生效）</li>
            </ul>
            <button type="button" class="btn btn-primary" id="wos-goto-boot">🚀 发射 Stage 1 · 一键部署本地 WebOS 内核</button>
          </div>
        </div>
      `;
      container.querySelector("#wos-goto-boot").onclick = () => store.setState({ activeNav: "tm" });
      return;
    }

    if (!loadedOnce && !loading) {
      refreshAll();
      return;
    }

    const stages = (metrics && metrics.rocketStages) || [
      { stage: 0, name: "浏览器助推壳", status: "ready", detail: "单浏览器入口" },
      { stage: 1, name: "迷你引导器", status: "ready", detail: "WMI 脱离拉起" },
      { stage: 2, name: "本地 WebOS 内核", status: "active", detail: `v${(s.agentHealth.info && s.agentHealth.info.version) || "4.0"}` },
      { stage: 3, name: "可扩展运行时", status: "standby", detail: "插件与托管服务" }
    ];
    const mem = (metrics && metrics.memory) || { usedGb: 0, totalGb: 0, percent: 0 };
    const drives = (metrics && metrics.drives) || [];
    const counts = (metrics && metrics.counts) || { jobsRunning: 0, servicesRunning: 0, pluginsLoaded: 0 };

    container.innerHTML = `
      <div class="tm-layout">
        <!-- Rocket Stages Card -->
        <div class="surface-card" style="border-color:#93c5fd">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px">
            <div>
              <h3 style="margin:0">🚀 WebOS 多级火箭控制台 · ${(metrics && escapeHtml(metrics.hostname)) || "Local Host"}</h3>
              <div style="font-size:12px;color:var(--text-muted);margin-top:2px">
                内核 v${escapeHtml((metrics && metrics.serverVersion) || (s.agentHealth.info && s.agentHealth.info.version) || "4.0")}
                · ${escapeHtml((metrics && metrics.os) || "Windows")}
                · ${escapeHtml((metrics && metrics.cpuCount) || "-")} 核
                · 已运行 ${escapeHtml(formatUptime(metrics && metrics.uptimeSec))}
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn btn-secondary btn-xs" id="wos-sync-state" title="把当前浏览器配置立即同步至服务端 ~/.web-bridge/workspace-state.json">☁️ 同步三端配置</button>
              <button type="button" class="btn btn-success btn-xs" id="wos-self-upgrade">⚡ 自更新内核</button>
              <button type="button" class="btn btn-ghost btn-xs" id="wos-refresh">🔄 刷新</button>
            </div>
          </div>

          <div class="rocket-stages">
            ${stages
              .map(
                (st) => `
              <div class="rocket-stage ${st.status}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:4px">
                  <strong>Stage ${st.stage} · ${escapeHtml(st.name)}</strong>
                  <span class="badge ${st.status === "active" ? "badge-green" : st.status === "ready" ? "badge-blue" : ""}">${st.status === "active" ? "运行中" : st.status === "ready" ? "就绪" : "待命"}</span>
                </div>
                <div style="font-size:11px;color:var(--text-secondary);margin-top:3px">${escapeHtml(st.detail)}</div>
              </div>
            `
              )
              .join("")}
          </div>

          <!-- Resource Telemetry Strip -->
          <div class="metrics-grid" style="margin-top:10px">
            <div class="metric-box">
              <div style="display:flex;justify-content:space-between;font-size:12px">
                <span>🧠 内存</span>
                <strong>${escapeHtml(mem.usedGb)} / ${escapeHtml(mem.totalGb)} GB (${escapeHtml(mem.percent)}%)</strong>
              </div>
              <div class="metric-bar"><div class="metric-fill" style="width:${Math.min(100, mem.percent || 0)}%;background:${mem.percent > 85 ? "#ef4444" : "#3b82f6"}"></div></div>
            </div>
            ${drives
              .slice(0, 3)
              .map((d) => {
                const used = d.totalGb ? Math.max(0, d.totalGb - (d.freeGb || 0)).toFixed(1) : 0;
                const pct = d.totalGb ? Math.round((used / d.totalGb) * 100) : 0;
                return `
                  <div class="metric-box">
                    <div style="display:flex;justify-content:space-between;font-size:12px">
                      <span>💽 磁盘 ${escapeHtml(d.label)}</span>
                      <strong>剩 ${escapeHtml(d.freeGb)} GB / ${escapeHtml(d.totalGb)} GB</strong>
                    </div>
                    <div class="metric-bar"><div class="metric-fill" style="width:${Math.min(100, pct)}%;background:${pct > 90 ? "#ef4444" : "#10b981"}"></div></div>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>

        <!-- Stage 2: Persistent Background Job Queue -->
        <div class="surface-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <h3 style="margin:0">⚙️ 后端后台任务引擎（关网页 / 换设备不中断 · 运行中 ${counts.jobsRunning}）</h3>
            <button type="button" class="btn btn-ghost btn-xs" id="wos-jobs-clear">🧹 清理已完成</button>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
            <input type="text" id="wos-job-title" class="fs-path-input" style="max-width:170px" value="${escapeHtml(bgJobTitle)}" placeholder="任务名称（可选）" />
            <input type="text" id="wos-job-cmd" class="fs-path-input" value="${escapeHtml(bgJobCmd)}" placeholder="输入任意长耗时 PowerShell 命令提交到后端持续运行..." />
            <button type="button" class="btn btn-primary btn-sm" id="wos-job-submit">🚀 后台提交</button>
          </div>
          ${
            jobs.length === 0
              ? `<div style="font-size:12px;color:var(--text-muted);padding:10px;background:var(--bg-subtle);border-radius:6px">暂无后台任务。提交长耗时脚本或构建任务后，即使关闭浏览器或切换到 MuMu/手机，也可随时点击「👁 接入实时日志」继续观看！</div>`
              : `<table class="fs-table">
                   <thead><tr><th>状态</th><th>任务名</th><th style="width:76px">耗时</th><th style="width:140px;text-align:right">操作</th></tr></thead>
                   <tbody>
                     ${jobs
                       .map(
                         (j) => `
                       <tr>
                         <td><span class="badge ${j.status === "running" ? "badge-blue" : j.status === "done" ? "badge-green" : "badge-red"}">${
                           j.status === "running" ? "⏳ 运行中" : j.status === "done" ? "✅ 完成" : j.status === "cancelled" ? "⏹ 已中止" : "❌ 失败"
                         }</span></td>
                         <td>
                           <strong>${escapeHtml(j.title)}</strong>
                           <div style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);max-width:300px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(j.command)}</div>
                         </td>
                         <td style="font-family:var(--font-mono);font-size:11.5px">${(j.durationMs / 1000).toFixed(1)}s</td>
                         <td style="text-align:right;white-space:nowrap">
                           <button type="button" class="btn btn-primary btn-xs" data-job-attach="${escapeHtml(j.id)}" data-job-title="${escapeHtml(j.title)}">👁 日志</button>
                           ${j.status === "running" ? `<button type="button" class="btn btn-danger btn-xs" data-job-kill="${escapeHtml(j.id)}">⏹</button>` : ""}
                         </td>
                       </tr>
                     `
                       )
                       .join("")}
                   </tbody>
                 </table>`
          }
        </div>

        <!-- Stage 3: Managed Local Services & Hot-Reloadable Plugins -->
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div class="surface-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:8px">
              <h3 style="margin:0">🧩 Stage 3 本地托管服务 (${counts.servicesRunning}/${services.length})</h3>
              <button type="button" class="btn btn-primary btn-xs" id="wos-svc-add">＋ 新增托管服务</button>
            </div>
            ${
              services.length === 0
                ? `<div style="font-size:12px;color:var(--text-muted);padding:10px;background:var(--bg-subtle);border-radius:6px">可将任意 Python / Node / 静态文件服务器或常驻工具托管到 WebOS，统一启停与查日志。</div>`
                : `<div style="display:flex;flex-direction:column;gap:7px">
                     ${services
                       .map(
                         (sv) => `
                       <div class="ts-peer-row">
                         <div style="min-width:0;flex:1">
                           <div><strong>${sv.running ? "🟢" : "⚪"} ${escapeHtml(sv.name)}</strong> ${sv.pid && sv.running ? `<span class="badge">PID ${sv.pid}</span>` : ""}</div>
                           <div style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(sv.command)}</div>
                         </div>
                         <div style="display:flex;gap:4px">
                           ${sv.running && sv.url ? `<a class="btn btn-success btn-xs" href="${escapeHtml(sv.url)}" target="_blank" rel="noopener">↗</a>` : ""}
                           <button type="button" class="btn btn-ghost btn-xs" data-svc-log="${escapeHtml(sv.id)}" title="查看服务日志">📄</button>
                           ${
                             sv.running
                               ? `<button type="button" class="btn btn-danger btn-xs" data-svc-stop="${escapeHtml(sv.id)}">停</button>`
                               : `<button type="button" class="btn btn-primary btn-xs" data-svc-restart="${escapeHtml(sv.id)}">启</button>`
                           }
                           <button type="button" class="btn btn-ghost btn-xs" style="color:#dc2626" data-svc-del="${escapeHtml(sv.id)}">✕</button>
                         </div>
                       </div>
                     `
                       )
                       .join("")}
                   </div>`
            }
          </div>

          <div class="surface-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:8px">
              <h3 style="margin:0">🔌 Stage 3 热插拔后端插件 (${plugins.length})</h3>
              <div style="display:flex;gap:4px">
                <button type="button" class="btn btn-secondary btn-xs" id="wos-plg-new">＋ 新建插件</button>
                <button type="button" class="btn btn-ghost btn-xs" id="wos-plg-reload">🔄 热重载</button>
              </div>
            </div>
            <div style="display:flex;flex-direction:column;gap:7px">
              ${plugins
                .map(
                  (p) => `
                <div class="ts-peer-row" style="flex-direction:column;align-items:stretch;gap:5px">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                    <div>
                      <strong>${p.ok ? "🟢" : "🔴"} ${escapeHtml(p.name)}</strong>
                      <span class="badge">${escapeHtml(p.source === "builtin" ? "内置" : "自定义")}</span>
                    </div>
                    <button type="button" class="btn btn-ghost btn-xs" data-plg-edit="${escapeHtml(p.path)}">✏️ 源码</button>
                  </div>
                  <div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(p.error || p.description || "")}</div>
                  ${
                    p.ok && Array.isArray(p.routes) && p.routes.length
                      ? `<div style="display:flex;gap:5px;flex-wrap:wrap">
                           ${p.routes
                             .map(
                               (r) =>
                                 `<button type="button" class="btn btn-secondary btn-xs" data-ext-call="${escapeHtml(r.path)}" data-ext-method="${escapeHtml(
                                   r.method || "GET"
                                 )}" data-ext-label="${escapeHtml(r.label || r.path)}">${escapeHtml(r.label || r.path)}</button>`
                             )
                             .join("")}
                         </div>`
                      : ""
                  }
                </div>
              `
                )
                .join("")}
            </div>
          </div>
        </div>
      </div>
    `;

    // Bind events
    container.querySelector("#wos-refresh").onclick = () => refreshAll();
    container.querySelector("#wos-sync-state").onclick = () => onSyncStateNow && onSyncStateNow();
    container.querySelector("#wos-self-upgrade").onclick = () => onUpgradeOwnServer && onUpgradeOwnServer();
    container.querySelector("#wos-svc-add").onclick = () => openNewServiceModal();

    const jtInput = container.querySelector("#wos-job-title");
    const jcInput = container.querySelector("#wos-job-cmd");
    jtInput.addEventListener("input", () => { bgJobTitle = jtInput.value; });
    jcInput.addEventListener("input", () => { bgJobCmd = jcInput.value; });

    const submitBgJob = async () => {
      const cmd = jcInput.value.trim();
      if (!cmd) return showToast("请输入要提交的后台命令");
      const title = jtInput.value.trim() || cmd.slice(0, 28);
      try {
        const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/jobs/run", {
          title,
          command: cmd,
          shell: s.terminalShell || "ps",
          cwd: s.terminalCwd || ""
        });
        bgJobTitle = "";
        bgJobCmd = "";
        showToast(`🚀 后台任务已启动: ${res.job.id}`);
        await refreshAll({ silent: true });
        if (onAttachJob) onAttachJob(res.job.id, res.job.title);
      } catch (err) {
        showToast("提交失败: " + err.message, 3500);
      }
    };
    container.querySelector("#wos-job-submit").onclick = submitBgJob;
    jcInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitBgJob();
    });

    container.querySelector("#wos-jobs-clear").onclick = async () => {
      await agentPost(s.agentBaseUrl, s.agentToken, "/api/jobs/clear", {});
      refreshAll({ silent: true });
    };

    container.querySelectorAll("[data-job-attach]").forEach((btn) => {
      btn.onclick = () => {
        if (onAttachJob) onAttachJob(btn.getAttribute("data-job-attach"), btn.getAttribute("data-job-title"));
      };
    });
    container.querySelectorAll("[data-job-kill]").forEach((btn) => {
      btn.onclick = async () => {
        await agentPost(s.agentBaseUrl, s.agentToken, "/api/jobs/kill", { id: btn.getAttribute("data-job-kill") });
        showToast("已发送中止信号");
        refreshAll({ silent: true });
      };
    });

    const svcMap = new Map(services.map((x) => [x.id, x]));
    container.querySelectorAll("[data-svc-log]").forEach((btn) => {
      btn.onclick = () => {
        const sv = svcMap.get(btn.getAttribute("data-svc-log"));
        if (sv && onShowOutputInTerminal) {
          onShowOutputInTerminal(`服务日志 · ${sv.name}`, sv.logTail || "(暂无日志)");
        }
      };
    });
    container.querySelectorAll("[data-svc-stop]").forEach((btn) => {
      btn.onclick = async () => {
        await agentPost(s.agentBaseUrl, s.agentToken, "/api/services/stop", { id: btn.getAttribute("data-svc-stop") });
        showToast("服务已停止");
        refreshAll({ silent: true });
      };
    });
    container.querySelectorAll("[data-svc-restart]").forEach((btn) => {
      btn.onclick = async () => {
        const sv = svcMap.get(btn.getAttribute("data-svc-restart"));
        if (!sv) return;
        await agentPost(s.agentBaseUrl, s.agentToken, "/api/services/start", sv);
        showToast(`已重启服务: ${sv.name}`);
        refreshAll({ silent: true });
      };
    });
    container.querySelectorAll("[data-svc-del]").forEach((btn) => {
      btn.onclick = async () => {
        await agentPost(s.agentBaseUrl, s.agentToken, "/api/services/delete", { id: btn.getAttribute("data-svc-del") });
        showToast("已删除托管服务");
        refreshAll({ silent: true });
      };
    });

    container.querySelector("#wos-plg-reload").onclick = async () => {
      await agentPost(s.agentBaseUrl, s.agentToken, "/api/plugins/reload", {});
      showToast("✅ 已热重载全部 Stage 3 插件");
      refreshAll({ silent: true });
    };
    container.querySelector("#wos-plg-new").onclick = async () => {
      const name = prompt("请输入新插件英文名（将在 " + (userPluginsDir || "~/.web-bridge/plugins") + " 下生成 .py 文件）:", "my_tool");
      if (!name || !name.trim()) return;
      try {
        const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/plugins/create", { name: name.trim() });
        showToast(`✅ 已创建插件 ${res.id}，正在打开内置编辑器...`);
        await refreshAll({ silent: true });
        if (onOpenFileInEditor) onOpenFileInEditor(res.path);
      } catch (err) {
        showToast("创建失败: " + err.message);
      }
    };
    container.querySelectorAll("[data-plg-edit]").forEach((btn) => {
      btn.onclick = () => {
        if (onOpenFileInEditor) onOpenFileInEditor(btn.getAttribute("data-plg-edit"));
      };
    });
    container.querySelectorAll("[data-ext-call]").forEach((btn) => {
      btn.onclick = async () => {
        const p = btn.getAttribute("data-ext-call");
        const m = btn.getAttribute("data-ext-method") || "GET";
        const lbl = btn.getAttribute("data-ext-label") || p;
        try {
          const data = m === "POST" ? await agentPost(s.agentBaseUrl, s.agentToken, p, {}) : await agentGet(s.agentBaseUrl, s.agentToken, p);
          if (onShowOutputInTerminal) {
            onShowOutputInTerminal(`插件 · ${lbl}`, JSON.stringify(data, null, 2));
          }
        } catch (err) {
          showToast("插件执行失败: " + err.message, 3200);
        }
      };
    });
  }

  return { render, refreshAll, resetLoaded: () => { loadedOnce = false; } };
}
