import { escapeHtml, copyTextSafe, showToast } from "./dom.js";
import { agentGet, agentPost } from "../core/transport.js";
import { buildSoftwareDeployCommand, assertCommandExecutable } from "../core/template-engine.js";

export function createAppsView({
  container,
  store,
  getSoftwareCatalog,
  onRunCommand,
  onSendToTerminal
}) {
  let appsData = null;
  let procsData = [];
  let procFilter = "";
  let clipboardText = "";
  let loading = false;
  let profileExpanded = true;
  let swCategoryFilter = "all";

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

  function getMergedSoftwareItems(state) {
    const catalog = (typeof getSoftwareCatalog === "function" && getSoftwareCatalog()) || { items: [], presets: [] };
    const hidden = new Set(state.hiddenSoftwareIds || []);
    const builtIns = (catalog.items || [])
      .filter((it) => !hidden.has(it.id))
      .map((it) => ({ ...it, isCustom: false }));
    const customs = (state.customSoftware || []).map((it) => ({ ...it, isCustom: true }));
    return {
      items: [...builtIns, ...customs],
      presets: catalog.presets || []
    };
  }

  function getInstalledIdSet() {
    const set = new Set();
    if (!appsData) return set;
    for (const k of appsData.known || []) {
      if (k.installed) {
        set.add(k.id);
        if (k.id === "nvim") set.add("neovim");
        if (k.id === "wt") set.add("windows-terminal");
      }
    }
    for (const sc of appsData.scoop || []) {
      set.add(sc.name);
    }
    return set;
  }

  function openCustomSoftwareModal(existing = null) {
    const isEdit = Boolean(existing);
    const it = existing || {
      id: "sw_" + Date.now().toString(36),
      name: "",
      category: "自定义软件",
      description: "",
      configHint: "",
      direct: null,
      scoop: null,
      postScript: ""
    };
    const scoopStr = it.scoop ? (it.scoop.bucket ? `${it.scoop.bucket}/${it.scoop.pkg}` : it.scoop.pkg) : "";

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal">
        <h3 style="margin:0 0 10px">${isEdit ? "编辑自定义软件" : "＋ 添加软件到装机清单"}</h3>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          <div class="wb-form-row">
            <label>软件名称 *</label>
            <input type="text" id="swm-name" value="${escapeHtml(it.name)}" placeholder="如：VS Code / ripgrep / RustDesk" />
          </div>
          <div class="wb-form-row">
            <label>分类</label>
            <input type="text" id="swm-cat" value="${escapeHtml(it.category || "自定义软件")}" />
          </div>
        </div>
        <div class="wb-form-row">
          <label>说明（可选）</label>
          <input type="text" id="swm-desc" value="${escapeHtml(it.description || "")}" placeholder="一句话说明用途" />
        </div>
        <div class="wb-form-row">
          <label>Scoop 包名（可选，格式如 <code>extras/vscode</code> 或 <code>main/ripgrep</code>）</label>
          <input type="text" id="swm-scoop" value="${escapeHtml(scoopStr)}" spellcheck="false" placeholder="bucket/pkg" />
        </div>
        <div class="wb-form-row">
          <label>直链下载地址（可选，GitHub 链接会自动走国内镜像加速）</label>
          <input type="text" id="swm-url" value="${escapeHtml((it.direct && it.direct.url) || "")}" spellcheck="false" placeholder="https://github.com/.../setup.exe" />
        </div>
        <div style="display:grid;grid-template-columns:100px 1fr 1fr;gap:8px">
          <div class="wb-form-row">
            <label>直链类型</label>
            <select id="swm-type">
              <option value="EXE" ${!it.direct || it.direct.type === "EXE" ? "selected" : ""}>EXE</option>
              <option value="MSI" ${it.direct && it.direct.type === "MSI" ? "selected" : ""}>MSI</option>
              <option value="ZIP" ${it.direct && it.direct.type === "ZIP" ? "selected" : ""}>ZIP 解压</option>
            </select>
          </div>
          <div class="wb-form-row">
            <label>保存文件名 / 解压目录</label>
            <input type="text" id="swm-file" value="${escapeHtml((it.direct && it.direct.destFile) || "")}" spellcheck="false" placeholder="app-setup.exe" />
          </div>
          <div class="wb-form-row">
            <label>静默参数（如 /S 或 /VERYSILENT）</label>
            <input type="text" id="swm-sargs" value="${escapeHtml((it.direct && it.direct.silentArgs) || "")}" spellcheck="false" placeholder="/S" />
          </div>
        </div>
        <div class="wb-form-row">
          <label>安装后自动配置 PowerShell 脚本（可选，如写配置、加环境变量、登录命令）</label>
          <textarea id="swm-post" rows="3" spellcheck="false" style="font-family:var(--font-mono);font-size:12px" placeholder="例如：Set-Content ... 或 [Environment]::SetEnvironmentVariable(...)">${escapeHtml(it.postScript || "")}</textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
          <button type="button" class="btn btn-ghost" id="swm-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="swm-save">保存到装机清单</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector("#swm-cancel").onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };

    backdrop.querySelector("#swm-save").onclick = () => {
      const name = backdrop.querySelector("#swm-name").value.trim();
      const scoopRaw = backdrop.querySelector("#swm-scoop").value.trim();
      const urlRaw = backdrop.querySelector("#swm-url").value.trim();
      const postScript = backdrop.querySelector("#swm-post").value.trim();
      if (!name) return showToast("请填写软件名称");
      if (!scoopRaw && !urlRaw && !postScript) {
        return showToast("请至少填写 Scoop 包名、直链地址或安装后配置脚本之一");
      }

      let scoopObj = null;
      if (scoopRaw) {
        const parts = scoopRaw.split("/");
        scoopObj = parts.length >= 2 ? { bucket: parts[0].trim(), pkg: parts[1].trim() } : { bucket: "main", pkg: scoopRaw };
      }

      let directObj = null;
      if (urlRaw) {
        const type = backdrop.querySelector("#swm-type").value;
        const destFile =
          backdrop.querySelector("#swm-file").value.trim() ||
          urlRaw.split("/").pop().split("?")[0] ||
          `${it.id}.${type.toLowerCase()}`;
        directObj = {
          url: urlRaw,
          type,
          destFile,
          silentArgs: backdrop.querySelector("#swm-sargs").value.trim(),
          extractDir: type === "ZIP" ? `Tools\\${it.id}` : undefined,
          minBytes: 50000
        };
      }

      store.upsertCustomSoftware({
        id: it.id,
        name,
        category: backdrop.querySelector("#swm-cat").value.trim() || "自定义软件",
        description: backdrop.querySelector("#swm-desc").value.trim(),
        configHint: postScript ? "含自定义自动配置脚本" : "",
        direct: directObj,
        scoop: scoopObj,
        postScript
      });
      showToast(`✅ 已添加「${name}」到装机清单并勾选`);
      close();
    };
  }

  function openDeployIoModal() {
    const s = store.getState();
    const bundle = {
      version: "3.2.0",
      selectedSoftwareIds: s.selectedSoftwareIds,
      softwareInstallMode: s.softwareInstallMode,
      softwareMirror: s.softwareMirror,
      softwareAutoLaunch: s.softwareAutoLaunch,
      customSoftware: s.customSoftware,
      hiddenSoftwareIds: s.hiddenSoftwareIds,
      deployProfile: s.deployProfile
    };
    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal">
        <h3 style="margin:0 0 6px">⇄ 导入 / 导出完整装机与环境配置方案</h3>
        <p style="margin:0 0 8px;font-size:12px;color:var(--text-secondary)">
          包含勾选软件清单、直链/Scoop 模式、自定义软件、以及 Git 账户 / SSH 公钥 / ~/.ssh/config / Tailscale Key / 环境变量（注意妥善保管含 Key 的 JSON）。
        </p>
        <textarea id="dp-io" rows="12" style="width:100%;font-family:var(--font-mono);font-size:11.5px" spellcheck="false">${escapeHtml(
          JSON.stringify(bundle, null, 2)
        )}</textarea>
        <div style="display:flex;justify-content:space-between;margin-top:10px">
          <button type="button" class="btn btn-secondary btn-sm" id="dp-copy">📋 复制 JSON</button>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-ghost" id="dp-close">关闭</button>
            <button type="button" class="btn btn-primary" id="dp-import">导入覆盖</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector("#dp-close").onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
    backdrop.querySelector("#dp-copy").onclick = async () => {
      const ok = await copyTextSafe(backdrop.querySelector("#dp-io").value);
      showToast(ok ? "已复制装机方案 JSON" : "复制失败");
    };
    backdrop.querySelector("#dp-import").onclick = () => {
      try {
        const parsed = JSON.parse(backdrop.querySelector("#dp-io").value);
        if (!parsed || typeof parsed !== "object") throw new Error("无效 JSON 对象");
        const patch = {};
        if (Array.isArray(parsed.selectedSoftwareIds)) patch.selectedSoftwareIds = parsed.selectedSoftwareIds;
        if (parsed.softwareInstallMode) patch.softwareInstallMode = parsed.softwareInstallMode;
        if (parsed.softwareMirror !== undefined) patch.softwareMirror = parsed.softwareMirror;
        if (parsed.softwareAutoLaunch !== undefined) patch.softwareAutoLaunch = Boolean(parsed.softwareAutoLaunch);
        if (Array.isArray(parsed.customSoftware)) patch.customSoftware = parsed.customSoftware;
        if (Array.isArray(parsed.hiddenSoftwareIds)) patch.hiddenSoftwareIds = parsed.hiddenSoftwareIds;
        if (parsed.deployProfile && typeof parsed.deployProfile === "object") {
          patch.deployProfile = { ...store.getState().deployProfile, ...parsed.deployProfile };
        }
        store.setState(patch);
        showToast("✅ 已导入完整装机与环境配置方案");
        close();
      } catch (err) {
        showToast("导入失败: " + err.message, 3200);
      }
    };
  }

  function compileSelectedDeploy(s, { includePrelude = true } = {}) {
    const { items } = getMergedSoftwareItems(s);
    const selSet = new Set(s.selectedSoftwareIds || []);
    const chosen = items.filter((it) => selSet.has(it.id));
    return {
      chosen,
      cmd: buildSoftwareDeployCommand({
        items: chosen,
        mode: s.softwareInstallMode || "direct",
        mirror: s.softwareMirror ?? "https://ghfast.top/",
        autoLaunch: s.softwareAutoLaunch !== false,
        profile: s.deployProfile || {},
        includePrelude
      })
    };
  }

  function renderDeployTab(s) {
    const { items, presets } = getMergedSoftwareItems(s);
    const selSet = new Set(s.selectedSoftwareIds || []);
    const installedSet = getInstalledIdSet();
    const mode = s.softwareInstallMode || "direct";
    const mirror = s.softwareMirror ?? "https://ghfast.top/";
    const profile = s.deployProfile || {};
    const hiddenCount = (s.hiddenSoftwareIds || []).length;

    const categories = Array.from(new Set(items.map((x) => x.category || "其他")));
    const visibleItems = swCategoryFilter === "all" ? items : items.filter((x) => (x.category || "其他") === swCategoryFilter);

    const chosenItems = items.filter((x) => selSet.has(x.id));
    let directCount = 0;
    let scoopCount = 0;
    for (const it of chosenItems) {
      if (it.id === "openssh") continue;
      if (mode === "direct") {
        if (it.direct && it.direct.url) directCount++;
        else if (it.scoop && it.scoop.pkg) scoopCount++;
      } else {
        if (it.scoop && it.scoop.pkg) scoopCount++;
        else if (it.direct && it.direct.url) directCount++;
      }
    }

    const configuredBadges = [
      profile.defaultShell ? `Shell:${profile.defaultShell.replace(".exe", "")}` : "",
      profile.gitName || profile.gitEmail ? "Git账户" : "",
      profile.tsAuthKey ? "TS AuthKey" : "",
      profile.sshPubKeys && profile.sshPubKeys.trim() ? "SSH公钥" : "",
      profile.sshConfig && profile.sshConfig.trim() ? "SSH Config" : "",
      profile.pipPackages && profile.pipPackages.trim() ? "Pip库" : "",
      profile.envVars && profile.envVars.trim() ? "环境变量" : "",
      profile.postScript && profile.postScript.trim() ? "收尾脚本" : ""
    ].filter(Boolean);

    return {
      contentHtml: `
        <!-- Top Strategy Bar -->
        <div class="surface-card" style="margin-bottom:12px;padding:12px 14px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong style="font-size:13px">安装方式：</strong>
              <button type="button" class="btn ${mode === "direct" ? "btn-primary" : "btn-secondary"} btn-xs" id="dp-mode-direct">
                🌐 直链直装优先
              </button>
              <button type="button" class="btn ${mode === "scoop" ? "btn-primary" : "btn-secondary"} btn-xs" id="dp-mode-scoop">
                🪣 Scoop 安装优先
              </button>
              <select id="dp-mirror" style="height:26px;padding:0 7px;border:1px solid var(--border-strong);border-radius:6px;font-size:12px">
                <option value="https://ghfast.top/" ${mirror === "https://ghfast.top/" ? "selected" : ""}>镜像: ghfast.top</option>
                <option value="https://gh-proxy.com/" ${mirror === "https://gh-proxy.com/" ? "selected" : ""}>镜像: gh-proxy.com</option>
                <option value="https://ghproxy.net/" ${mirror === "https://ghproxy.net/" ? "selected" : ""}>镜像: ghproxy.net</option>
                <option value="" ${mirror === "" ? "selected" : ""}>直连 GitHub</option>
              </select>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn btn-primary btn-xs" id="dp-add-sw">＋ 添加自定义软件</button>
              <button type="button" class="btn btn-secondary btn-xs" id="dp-io-btn">⇄ 导入/导出方案</button>
              ${hiddenCount > 0 ? `<button type="button" class="btn btn-ghost btn-xs" id="dp-restore-hidden">↺ 恢复隐藏项 (${hiddenCount})</button>` : ""}
            </div>
          </div>

          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
            <span style="font-size:12px;color:var(--text-muted)">快速预设：</span>
            ${presets
              .map(
                (p) =>
                  `<button type="button" class="btn btn-ghost btn-xs" data-dp-preset="${escapeHtml(p.id)}">${escapeHtml(p.name)}</button>`
              )
              .join("")}
            <button type="button" class="btn btn-ghost btn-xs" id="dp-sel-all">全选</button>
            <button type="button" class="btn btn-ghost btn-xs" id="dp-sel-none">清空</button>
            <span style="margin-left:auto;display:flex;gap:4px;flex-wrap:wrap">
              <button type="button" class="cmd-pill ${swCategoryFilter === "all" ? "active" : ""}" style="height:24px;font-size:11px" data-sw-cat="all">全部 (${items.length})</button>
              ${categories
                .map(
                  (c) =>
                    `<button type="button" class="cmd-pill ${swCategoryFilter === c ? "active" : ""}" style="height:24px;font-size:11px" data-sw-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`
                )
                .join("")}
            </span>
          </div>
        </div>

        <!-- Software Checklist Grid -->
        <div class="sw-grid" style="margin-bottom:14px">
          ${visibleItems
            .map((it) => {
              const checked = selSet.has(it.id);
              const isInstalled = installedSet.has(it.id);
              const hasDirect = Boolean(it.direct && it.direct.url);
              const hasScoop = Boolean(it.scoop && it.scoop.pkg);
              const activeMethod =
                it.id === "openssh"
                  ? "系统内置/Scoop"
                  : mode === "direct"
                  ? hasDirect
                    ? "将走直链"
                    : "回退Scoop"
                  : hasScoop
                  ? "将走Scoop"
                  : "回退直链";
              return `
                <div class="sw-card ${checked ? "checked" : ""}" data-sw-toggle="${escapeHtml(it.id)}">
                  <div class="sw-card-head">
                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;min-width:0;flex:1" onclick="event.stopPropagation()">
                      <input type="checkbox" data-sw-cb="${escapeHtml(it.id)}" ${checked ? "checked" : ""} style="width:15px;height:15px;margin:0;flex-shrink:0" />
                      <strong style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(it.name)}</strong>
                    </label>
                    <div style="display:flex;align-items:center;gap:3px;flex-shrink:0">
                      ${isInstalled ? `<span class="badge badge-green">已装</span>` : ""}
                      ${it.isCustom ? `<button type="button" class="btn btn-ghost btn-xs" style="min-height:20px;padding:0 5px" data-sw-edit="${escapeHtml(it.id)}" title="编辑">✎</button>` : ""}
                      <button type="button" class="btn btn-ghost btn-xs" style="min-height:20px;padding:0 5px;color:#94a3b8" data-sw-del="${escapeHtml(it.id)}" data-sw-custom="${it.isCustom ? "1" : "0"}" title="${it.isCustom ? "删除自定义软件" : "从清单移除（可恢复）"}">✕</button>
                    </div>
                  </div>
                  <div class="sw-card-desc">${escapeHtml(it.description || "")}</div>
                  <div style="display:flex;gap:4px;flex-wrap:wrap;align-items:center">
                    <span class="badge badge-blue">${escapeHtml(activeMethod)}</span>
                    ${hasDirect ? `<span class="badge">直链</span>` : ""}
                    ${hasScoop ? `<span class="badge">Scoop</span>` : ""}
                  </div>
                  ${it.configHint ? `<div class="sw-card-hint">⚙️ ${escapeHtml(it.configHint)}</div>` : ""}
                </div>
              `;
            })
            .join("")}
        </div>

        <!-- Auto-Configuration Profile (Env / Account / Shell / Keys) -->
        <div class="surface-card" style="padding:12px 14px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;cursor:pointer" id="dp-prof-toggle">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>⚙️ 安装后自动环境配置（账户 / Shell / Key / 环境变量）</strong>
              ${configuredBadges.map((b) => `<span class="badge badge-green">${escapeHtml(b)}</span>`).join("")}
            </div>
            <button type="button" class="btn btn-ghost btn-xs">${profileExpanded ? "收起 ▲" : "展开配置 ▼"}</button>
          </div>

          <div id="dp-prof-body" style="margin-top:12px;display:${profileExpanded ? "flex" : "none"};flex-direction:column;gap:10px">
            <div class="profile-grid">
              <div class="param-field">
                <label>默认终端 Shell（WezTerm & SSHD）</label>
                <select data-prof-key="defaultShell">
                  <option value="powershell.exe" ${profile.defaultShell === "powershell.exe" ? "selected" : ""}>Windows PowerShell (powershell.exe)</option>
                  <option value="pwsh.exe" ${profile.defaultShell === "pwsh.exe" ? "selected" : ""}>PowerShell 7 (pwsh.exe)</option>
                  <option value="cmd.exe" ${profile.defaultShell === "cmd.exe" ? "selected" : ""}>CMD (cmd.exe)</option>
                </select>
              </div>
              <div class="param-field">
                <label>qutebrowser 默认启动页</label>
                <input type="text" data-prof-key="quteStartUrl" value="${escapeHtml(profile.quteStartUrl || "")}" spellcheck="false" placeholder="http://127.0.0.1:18999/" />
              </div>
              <div class="param-field">
                <label>Git 用户名 (user.name)</label>
                <input type="text" data-prof-key="gitName" value="${escapeHtml(profile.gitName || "")}" spellcheck="false" placeholder="留空不改" />
              </div>
              <div class="param-field">
                <label>Git 邮箱 (user.email)</label>
                <input type="text" data-prof-key="gitEmail" value="${escapeHtml(profile.gitEmail || "")}" spellcheck="false" placeholder="you@example.com" />
              </div>
              <div class="param-field">
                <label>Tailscale AuthKey（勾选 Tailscale 时自动登录）</label>
                <input type="text" data-prof-key="tsAuthKey" value="${escapeHtml(profile.tsAuthKey || "")}" spellcheck="false" placeholder="tskey-auth-...（留空走网页登录）" />
              </div>
              <div class="param-field">
                <label>Tailscale 节点主机名</label>
                <input type="text" data-prof-key="tsHostname" value="${escapeHtml(profile.tsHostname || "")}" spellcheck="false" placeholder="如：sandbox-01" />
              </div>
              <div class="param-field">
                <label>Python Pip 预装库（空格分隔，自动清华源）</label>
                <input type="text" data-prof-key="pipPackages" value="${escapeHtml(profile.pipPackages || "")}" spellcheck="false" placeholder="requests httpx rich" />
              </div>
              <div class="param-field" style="display:flex;align-items:center;gap:6px;padding-top:20px">
                <input type="checkbox" id="prof-ts-routes" data-prof-key="tsAcceptRoutes" style="width:16px;height:16px" ${profile.tsAcceptRoutes ? "checked" : ""} />
                <label for="prof-ts-routes" style="margin:0;cursor:pointer">Tailscale 开启 --accept-routes</label>
              </div>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <div class="param-field">
                <label>SSH 授权公钥（勾选 OpenSSH 时管理员+当前用户双写）</label>
                <textarea rows="3" spellcheck="false" data-prof-key="sshPubKeys">${escapeHtml(profile.sshPubKeys || "")}</textarea>
              </div>
              <div class="param-field">
                <label>SSH 客户端配置 (~/.ssh/config)</label>
                <textarea rows="3" spellcheck="false" data-prof-key="sshConfig">${escapeHtml(profile.sshConfig || "")}</textarea>
              </div>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <div class="param-field">
                <label>全局用户环境变量（每行一条 KEY=VALUE）</label>
                <textarea rows="2" spellcheck="false" data-prof-key="envVars" placeholder="EDITOR=nvim&#10;HTTP_PROXY=http://127.0.0.1:7890">${escapeHtml(profile.envVars || "")}</textarea>
              </div>
              <div class="param-field">
                <label>自定义收尾 PowerShell 脚本（全部装完后执行）</label>
                <textarea rows="2" spellcheck="false" data-prof-key="postScript" placeholder="任意初始化 PowerShell 命令...">${escapeHtml(profile.postScript || "")}</textarea>
              </div>
            </div>
          </div>
        </div>
      `,
      footerHtml: `
        <div class="deploy-footer">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px">
            <strong>已选 ${chosenItems.length} 项</strong>
            <span style="color:var(--text-muted)">(${mode === "direct" ? "直链优先" : "Scoop 优先"}：直链 ${directCount} · Scoop ${scoopCount})</span>
            <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px">
              <input type="checkbox" id="dp-auto-launch" ${s.softwareAutoLaunch !== false ? "checked" : ""} /> 装完自动启动 GUI
            </label>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-secondary btn-sm" id="dp-to-term" ${chosenItems.length === 0 ? "disabled" : ""}>↗ 填入终端</button>
            <button type="button" class="btn btn-primary" id="dp-run-now" ${chosenItems.length === 0 || s.runningTask ? "disabled" : ""}>
              ${s.runningTask ? "⏳ 终端执行中..." : `▶ 一键安装并自动配置 (${chosenItems.length} 项)`}
            </button>
          </div>
        </div>
      `
    };
  }

  function render() {
    const s = store.getState();
    const subTab = s.appsSubTab || "deploy";
    const agentOnline = Boolean(s.agentHealth && s.agentHealth.online);

    if (agentOnline && !appsData && !loading && (subTab === "apps" || subTab === "deploy")) {
      refreshApps();
      if (subTab === "apps") return;
    }

    let bodyHtml = "";
    let footerHtml = "";

    if (subTab === "deploy") {
      const rendered = renderDeployTab(s);
      bodyHtml = rendered.contentHtml;
      footerHtml = rendered.footerHtml;
    } else if (!agentOnline) {
      bodyHtml = `
        <div class="surface-card">
          <h3>🚀 应用启动器、进程管理与剪贴板（免系统 Explorer）</h3>
          <p style="color:var(--text-secondary)">此面板需要连接自有服务端 (<code>${escapeHtml(s.agentBaseUrl)}</code>)；「📥 装机与环境配置」面板则同时兼容自有服务端与 59997 通道。</p>
          <button type="button" class="btn btn-primary" id="apps-goto-tm">🚀 前往 59997 面板一键启动自有服务端</button>
        </div>
      `;
    } else if (subTab === "apps") {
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
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="cmd-pill ${subTab === "deploy" ? "active" : ""}" data-sub="deploy">📥 装机与环境配置</button>
            <button type="button" class="cmd-pill ${subTab === "apps" ? "active" : ""}" data-sub="apps">📦 应用启动器</button>
            <button type="button" class="cmd-pill ${subTab === "procs" ? "active" : ""}" data-sub="procs">📊 进程管理</button>
            <button type="button" class="cmd-pill ${subTab === "clipboard" ? "active" : ""}" data-sub="clipboard">📋 剪贴板同步</button>
          </div>
          ${agentOnline && (subTab === "apps" || subTab === "deploy") ? `<button type="button" class="btn btn-ghost btn-xs" id="apps-rescan">🔄 扫描已装</button>` : ""}
        </div>
        <div class="apps-content">${bodyHtml}</div>
        ${footerHtml}
      </div>
    `;

    // Sub-tab navigation
    container.querySelectorAll("[data-sub]").forEach((btn) => {
      btn.onclick = () => {
        const next = btn.getAttribute("data-sub");
        store.setState({ appsSubTab: next }, { persist: false, notify: true });
        if (next === "procs" && agentOnline) refreshProcs();
        if (next === "clipboard" && agentOnline) pullClipboard();
      };
    });

    const rescan = container.querySelector("#apps-rescan");
    if (rescan) rescan.onclick = () => refreshApps();

    const gotoTm = container.querySelector("#apps-goto-tm");
    if (gotoTm) gotoTm.onclick = () => store.setState({ activeNav: "tm" });

    // Deploy tab bindings
    if (subTab === "deploy") {
      const { items, presets } = getMergedSoftwareItems(s);
      container.querySelector("#dp-mode-direct").onclick = () => store.setState({ softwareInstallMode: "direct" });
      container.querySelector("#dp-mode-scoop").onclick = () => store.setState({ softwareInstallMode: "scoop" });
      container.querySelector("#dp-mirror").onchange = (e) => store.setState({ softwareMirror: e.target.value });
      container.querySelector("#dp-add-sw").onclick = () => openCustomSoftwareModal(null);
      container.querySelector("#dp-io-btn").onclick = () => openDeployIoModal();
      const restoreBtn = container.querySelector("#dp-restore-hidden");
      if (restoreBtn) restoreBtn.onclick = () => store.restoreHiddenSoftware();

      container.querySelectorAll("[data-dp-preset]").forEach((btn) => {
        btn.onclick = () => {
          const p = presets.find((x) => x.id === btn.getAttribute("data-dp-preset"));
          if (p) store.setState({ selectedSoftwareIds: [...p.items] });
        };
      });
      container.querySelector("#dp-sel-all").onclick = () => {
        store.setState({ selectedSoftwareIds: items.map((x) => x.id) });
      };
      container.querySelector("#dp-sel-none").onclick = () => {
        store.setState({ selectedSoftwareIds: [] });
      };
      container.querySelectorAll("[data-sw-cat]").forEach((btn) => {
        btn.onclick = () => {
          swCategoryFilter = btn.getAttribute("data-sw-cat");
          render();
        };
      });

      container.querySelectorAll("[data-sw-toggle]").forEach((card) => {
        card.onclick = (e) => {
          if (e.target.closest("button") || e.target.tagName === "INPUT") return;
          store.toggleSoftwareSelected(card.getAttribute("data-sw-toggle"));
        };
      });
      container.querySelectorAll("[data-sw-cb]").forEach((cb) => {
        cb.onchange = () => store.toggleSoftwareSelected(cb.getAttribute("data-sw-cb"));
      });
      container.querySelectorAll("[data-sw-edit]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const it = (store.getState().customSoftware || []).find((x) => x.id === btn.getAttribute("data-sw-edit"));
          if (it) openCustomSoftwareModal(it);
        };
      });
      container.querySelectorAll("[data-sw-del]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          store.deleteSoftwareItem(btn.getAttribute("data-sw-del"), btn.getAttribute("data-sw-custom") === "1");
          showToast("已从装机清单移除");
        };
      });

      container.querySelector("#dp-prof-toggle").onclick = () => {
        profileExpanded = !profileExpanded;
        render();
      };

      // In-place profile inputs (preserves IME focus!)
      container.querySelectorAll("[data-prof-key]").forEach((el) => {
        const sync = () => {
          const k = el.getAttribute("data-prof-key");
          const v = el.type === "checkbox" ? el.checked : el.value;
          store.updateDeployProfile({ [k]: v }, false);
        };
        el.addEventListener("input", sync);
        el.addEventListener("change", sync);
      });

      container.querySelector("#dp-auto-launch").onchange = (e) => {
        store.setState({ softwareAutoLaunch: e.target.checked });
      };

      container.querySelector("#dp-to-term").onclick = () => {
        try {
          const { cmd } = compileSelectedDeploy(store.getState(), { includePrelude: true });
          onSendToTerminal({ command: cmd, shell: "ps" });
        } catch (err) {
          showToast(err.message);
        }
      };

      container.querySelector("#dp-run-now").onclick = () => {
        const cur = store.getState();
        try {
          const { chosen, cmd } = compileSelectedDeploy(cur, { includePrelude: true });
          if (cur.backendMode === "taskmanager") {
            assertCommandExecutable({ title: "批量装机" }, cmd);
          }
          onRunCommand({
            title: `装机与环境配置 (${chosen.length} 项 · ${cur.softwareInstallMode === "scoop" ? "Scoop" : "直链"})`,
            command: cmd,
            shell: "ps",
            timeoutMs: 900000
          });
        } catch (err) {
          showToast("⚠️ " + err.message, 4200);
        }
      };
    }

    // Apps launcher / procs / clipboard bindings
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
