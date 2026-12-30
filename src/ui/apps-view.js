import { escapeHtml, copyTextSafe, showToast } from "./dom.js";
import { agentGet, agentPost } from "../core/transport.js";
import { buildSoftwareDeployCommand, assertCommandExecutable } from "../core/template-engine.js";

export function createAppsView({
  container,
  store,
  getSoftwareCatalog,
  onRunCommand,
  onRunMultiThreadDeploy,
  onSendToTerminal,
  onOpenDirInFiles,
  onOpenVaultSync
}) {
  let appsData = null;
  let procsData = [];
  let procFilter = "";
  let clipboardText = "";
  let loading = false;
  let profileExpanded = false;
  let swCategoryFilter = "all";
  let swSourceFilter = "all"; // "all" | "scoop" | "direct" | "installed" | "missing"
  let dropdownOpen = false;
  let dropdownQuery = "";
  let appSearchQuery = "";
  let appSourceFilter = "all"; // "all" | "known" | "store" | "registry" | "start" | "scoop"
  let appOnlyLaunchable = true;
  let appShowAll = false;
  let selectedStoreApp = "9N8G5RFZ9XK3";

  const STORE_QUICK_APPS = [
    { label: "🪟 Windows Terminal Preview（默认）", value: "9N8G5RFZ9XK3" },
    { label: "💻 Windows Terminal 稳定版", value: "9N0DX20HK701" },
    { label: "🧰 Microsoft PowerToys", value: "XP89DCGQ3K6VLD" },
    { label: "⚡ PowerShell 7", value: "9MZ1SNWT0N5D" },
    { label: "💬 微信 WeChat", value: "XPFCKBRNFZQ62G" },
    { label: "📧 Outlook for Windows", value: "9NRX63209R7B" },
    { label: "🏠 Microsoft Store 商店首页", value: "home" }
  ];

  async function refreshApps({ force = false } = {}) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return;
    loading = true;
    render();
    try {
      appsData = await agentGet(s.agentBaseUrl, s.agentToken, "/api/apps", force ? { refresh: "1" } : {});
      if (force && appsData && appsData.stats) {
        showToast(`✅ 系统软件扫描完成：共 ${appsData.stats.total} 款（可启动 ${appsData.stats.launchable} 款）`);
      }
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

  async function launchTarget({ path, args = "", admin = false, label = "" }) {
    const s = store.getState();
    try {
      const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/launch", { path, args, admin });
      const title = label || path.split(/[\\/]/).pop() || path;
      const meta = [res.method ? res.method : "", res.pid ? `PID ${res.pid}` : ""].filter(Boolean).join(" · ");
      showToast(`🚀 已启动 ${title}${meta ? ` (${meta})` : ""}`);
    } catch (err) {
      showToast("启动失败: " + err.message, 3600);
    }
  }

  function getMergedSoftwareItems(state) {
    const catalog = (typeof getSoftwareCatalog === "function" && getSoftwareCatalog()) || { items: [], presets: [] };
    const hidden = new Set(state.hiddenSoftwareIds || []);
    const overrides = state.softwareOverrides || {};
    const builtIns = (catalog.items || [])
      .filter((it) => !hidden.has(it.id))
      .map((it) => {
        const ov = overrides[it.id] || {};
        return {
          ...it,
          ...ov,
          direct: ov.direct !== undefined ? ov.direct : it.direct,
          scoop: ov.scoop !== undefined ? ov.scoop : it.scoop,
          isCustom: false,
          hasOverride: Boolean(overrides[it.id])
        };
      });
    const customs = (state.customSoftware || []).map((it) => ({ ...it, isCustom: true, hasOverride: false }));
    return {
      items: [...builtIns, ...customs],
      presets: catalog.presets || []
    };
  }

  function getInstalledInfoMap() {
    const map = new Map();
    if (!appsData) return map;
    for (const sc of appsData.scoop || []) {
      const info = {
        path: sc.exe || "",
        version: sc.version || "",
        isScoop: true,
        appKind: sc.appKind || "cli"
      };
      map.set(sc.name, info);
      if (sc.name === "neovim") map.set("nvim", info);
      if (sc.name === "windows-terminal") map.set("wt", info);
    }
    for (const k of appsData.known || []) {
      if (k.installed) {
        const prev = map.get(k.id) || {};
        const info = {
          path: k.path || prev.path || "",
          version: prev.version || "",
          isScoop: Boolean(k.isScoop || prev.isScoop),
          appKind: k.appKind || prev.appKind || "gui"
        };
        map.set(k.id, info);
        if (k.id === "nvim") map.set("neovim", info);
        if (k.id === "wt") map.set("windows-terminal", info);
      }
    }
    return map;
  }

  function getInstalledIdSet() {
    return new Set(getInstalledInfoMap().keys());
  }

  function openSoftwareRowModal(existing = null) {
    const isEdit = Boolean(existing);
    const isCustom = !existing || Boolean(existing.isCustom);
    const it = existing || {
      id: "sw_" + Date.now().toString(36),
      name: "",
      category: "自定义软件",
      description: "",
      configHint: "",
      autoLaunch: true,
      launchExe: "",
      launchArgs: "",
      direct: null,
      scoop: null,
      postScript: ""
    };
    const scoopStr = it.scoop ? (it.scoop.bucket ? `${it.scoop.bucket}/${it.scoop.pkg}` : it.scoop.pkg) : "";

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:650px">
        <h3 style="margin:0 0 10px">${isEdit ? `✎ 编辑软件行：${escapeHtml(it.name)}` : "＋ 新增软件到装机配置表"}</h3>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          <div class="wb-form-row">
            <label>软件名称 *</label>
            <input type="text" id="swm-name" value="${escapeHtml(it.name)}" placeholder="如：qutebrowser / VS Code / RustDesk" />
          </div>
          <div class="wb-form-row">
            <label>分类</label>
            <input type="text" id="swm-cat" value="${escapeHtml(it.category || "自定义软件")}" />
          </div>
        </div>
        <div class="wb-form-row">
          <label>用途说明</label>
          <input type="text" id="swm-desc" value="${escapeHtml(it.description || "")}" />
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          <div class="wb-form-row">
            <label>Scoop 包名（可选，如 <code>extras/qutebrowser</code>）</label>
            <input type="text" id="swm-scoop" value="${escapeHtml(scoopStr)}" spellcheck="false" placeholder="bucket/pkg" />
          </div>
          <div class="wb-form-row">
            <label>环境配置摘要说明（显示在表格中）</label>
            <input type="text" id="swm-hint" value="${escapeHtml(it.configHint || "")}" placeholder="如：加入 PATH + 写 config.py" />
          </div>
        </div>
        <div class="wb-form-row">
          <label>直链下载地址（GitHub 链接会自动走国内镜像加速）</label>
          <input type="text" id="swm-url" value="${escapeHtml((it.direct && it.direct.url) || "")}" spellcheck="false" placeholder="https://github.com/.../setup.exe" />
        </div>
        <div style="display:grid;grid-template-columns:100px 1fr 1fr;gap:8px">
          <div class="wb-form-row">
            <label>安装包类型</label>
            <select id="swm-type">
              <option value="EXE" ${!it.direct || it.direct.type === "EXE" ? "selected" : ""}>EXE 安装器</option>
              <option value="MSI" ${it.direct && it.direct.type === "MSI" ? "selected" : ""}>MSI 安装包</option>
              <option value="ZIP" ${it.direct && it.direct.type === "ZIP" ? "selected" : ""}>ZIP 绿色解压</option>
            </select>
          </div>
          <div class="wb-form-row">
            <label>保存文件名</label>
            <input type="text" id="swm-file" value="${escapeHtml((it.direct && it.direct.destFile) || "")}" spellcheck="false" placeholder="app-setup.exe" />
          </div>
          <div class="wb-form-row">
            <label>静默安装参数（留空=弹向导）</label>
            <input type="text" id="swm-sargs" value="${escapeHtml((it.direct && it.direct.silentArgs) || "")}" spellcheck="false" placeholder="/S 或 /VERYSILENT 或 /qn" />
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 140px auto;gap:8px;align-items:end">
          <div class="wb-form-row">
            <label>安装后启动路径（留空则自动探测已知路径）</label>
            <input type="text" id="swm-launch" value="${escapeHtml(it.launchExe || "")}" spellcheck="false" placeholder="C:\\Path\\To\\App.exe（可选）" />
          </div>
          <div class="wb-form-row">
            <label>启动参数（可选）</label>
            <input type="text" id="swm-largs" value="${escapeHtml(it.launchArgs || "")}" spellcheck="false" />
          </div>
          <div class="wb-form-row" style="display:flex;align-items:center;gap:5px;padding-bottom:6px">
            <input type="checkbox" id="swm-autolaunch" style="width:16px;height:16px" ${it.autoLaunch ? "checked" : ""} />
            <label for="swm-autolaunch" style="margin:0;cursor:pointer">装完启动</label>
          </div>
        </div>
        <div class="wb-form-row">
          <label>该软件专属「安装后自动环境配置」PowerShell 脚本（可选，在内置配置后追加执行）</label>
          <textarea id="swm-post" rows="3" spellcheck="false" style="font-family:var(--font-mono);font-size:12px" placeholder="例如：写配置文件、设置环境变量、登录/初始化命令...">${escapeHtml(it.postScript || "")}</textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
          <button type="button" class="btn btn-ghost" id="swm-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="swm-save">保存行配置</button>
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
      if (!scoopRaw && !urlRaw && !postScript && it.id !== "openssh") {
        return showToast("请至少填写 Scoop 包名、直链地址或配置脚本之一");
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
          extractDir: (it.direct && it.direct.extractDir) || (type === "ZIP" ? `Tools\\${it.id}` : undefined),
          minBytes: (it.direct && it.direct.minBytes) || 50000
        };
      }

      const payload = {
        id: it.id,
        name,
        category: backdrop.querySelector("#swm-cat").value.trim() || "自定义软件",
        description: backdrop.querySelector("#swm-desc").value.trim(),
        configHint: backdrop.querySelector("#swm-hint").value.trim() || (postScript ? "含自定义配置脚本" : ""),
        autoLaunch: backdrop.querySelector("#swm-autolaunch").checked,
        launchExe: backdrop.querySelector("#swm-launch").value.trim(),
        launchArgs: backdrop.querySelector("#swm-largs").value.trim(),
        direct: directObj,
        scoop: scoopObj,
        postScript
      };

      if (isCustom) {
        store.upsertCustomSoftware(payload);
      } else {
        store.saveSoftwareOverride(it.id, payload);
      }
      showToast(`✅ 已保存「${name}」`);
      close();
    };
  }

  function openDeployIoModal() {
    const s = store.getState();
    const bundle = {
      version: "3.3.0",
      selectedSoftwareIds: s.selectedSoftwareIds,
      softwareInstallMode: s.softwareInstallMode,
      softwareConcurrency: s.softwareConcurrency,
      softwareMirror: s.softwareMirror,
      softwareAutoLaunch: s.softwareAutoLaunch,
      customSoftware: s.customSoftware,
      softwareOverrides: s.softwareOverrides,
      hiddenSoftwareIds: s.hiddenSoftwareIds,
      deployProfile: s.deployProfile
    };
    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal">
        <h3 style="margin:0 0 6px">⇄ 导入 / 导出统一装机表与环境配置方案</h3>
        <p style="margin:0 0 8px;font-size:12px;color:var(--text-secondary)">
          包含整张软件配置表（含自定义行与修改覆盖）、勾选状态、线程数、直链/Scoop 模式及 Git/SSH/Tailscale/Shell/环境变量配置。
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
      showToast(ok ? "已复制装机表 JSON" : "复制失败");
    };
    backdrop.querySelector("#dp-import").onclick = () => {
      try {
        const parsed = JSON.parse(backdrop.querySelector("#dp-io").value);
        if (!parsed || typeof parsed !== "object") throw new Error("无效 JSON 对象");
        const patch = {};
        if (Array.isArray(parsed.selectedSoftwareIds)) patch.selectedSoftwareIds = parsed.selectedSoftwareIds;
        if (parsed.softwareInstallMode) patch.softwareInstallMode = parsed.softwareInstallMode;
        if (parsed.softwareConcurrency) patch.softwareConcurrency = Number(parsed.softwareConcurrency) || 4;
        if (parsed.softwareMirror !== undefined) patch.softwareMirror = parsed.softwareMirror;
        if (parsed.softwareAutoLaunch !== undefined) patch.softwareAutoLaunch = Boolean(parsed.softwareAutoLaunch);
        if (Array.isArray(parsed.customSoftware)) patch.customSoftware = parsed.customSoftware;
        if (parsed.softwareOverrides && typeof parsed.softwareOverrides === "object") patch.softwareOverrides = parsed.softwareOverrides;
        if (Array.isArray(parsed.hiddenSoftwareIds)) patch.hiddenSoftwareIds = parsed.hiddenSoftwareIds;
        if (parsed.deployProfile && typeof parsed.deployProfile === "object") {
          patch.deployProfile = { ...store.getState().deployProfile, ...parsed.deployProfile };
        }
        store.setState(patch);
        showToast("✅ 已导入完整装机表与环境配置");
        close();
      } catch (err) {
        showToast("导入失败: " + err.message, 3200);
      }
    };
  }

  function runSelectedItems(chosenItems, state) {
    if (!chosenItems.length) {
      showToast("⚠️ 请至少勾选一个软件");
      return;
    }
    const mode = state.softwareInstallMode || "scoop";
    const mirror = state.softwareMirror ?? "https://gh-proxy.com/";
    const concurrency = Number(state.softwareConcurrency) || 4;
    const autoLaunch = state.softwareAutoLaunch !== false;

    // Prefer true Python ThreadPoolExecutor live streaming when connected to :18999!
    if (
      state.backendMode === "agent" &&
      state.agentHealth &&
      state.agentHealth.online &&
      typeof onRunMultiThreadDeploy === "function"
    ) {
      onRunMultiThreadDeploy({
        items: chosenItems,
        mode,
        mirror,
        concurrency,
        autoLaunch
      });
      return;
    }

    // Fallback to PowerShell RunspacePool parallel deploy (for 59997 mode)
    try {
      const cmd = buildSoftwareDeployCommand({
        items: chosenItems,
        mode,
        mirror,
        autoLaunch,
        profile: state.deployProfile || {},
        includePrelude: true
      });
      if (state.backendMode === "taskmanager") {
        assertCommandExecutable({ title: "多线程装机" }, cmd);
      }
      onRunCommand({
        title: `多线程装机 (${chosenItems.length} 项 · ${mode === "scoop" ? "Scoop" : "直链"})`,
        command: cmd,
        shell: "ps",
        timeoutMs: 900000
      });
    } catch (err) {
      showToast("⚠️ " + err.message, 4200);
    }
  }

  function renderDeployTab(s) {
    const { items, presets } = getMergedSoftwareItems(s);
    const selSet = new Set(s.selectedSoftwareIds || []);
    const installedMap = getInstalledInfoMap();
    const installedSet = new Set(installedMap.keys());
    const agentOnline = Boolean(s.agentHealth && s.agentHealth.online);
    const mode = s.softwareInstallMode || "scoop";
    const concurrency = Number(s.softwareConcurrency) || 4;
    const mirror = s.softwareMirror ?? "https://gh-proxy.com/";
    const profile = s.deployProfile || {};
    const hiddenOrEdited =
      (s.hiddenSoftwareIds || []).length + Object.keys(s.softwareOverrides || {}).length;

    const categories = Array.from(new Set(items.map((x) => x.category || "其他")));
    const scoopCount = items.filter((x) => Boolean(x.scoop && x.scoop.pkg)).length;
    const directOnlyCount = items.filter((x) => !(x.scoop && x.scoop.pkg) && Boolean(x.direct && x.direct.url)).length;
    const installedCount = items.filter((x) => installedSet.has(x.id)).length;
    const visibleItems = items.filter((x) => {
      if (swCategoryFilter !== "all" && (x.category || "其他") !== swCategoryFilter) return false;
      if (swSourceFilter === "scoop" && !(x.scoop && x.scoop.pkg)) return false;
      if (swSourceFilter === "direct" && !(!(x.scoop && x.scoop.pkg) && x.direct && x.direct.url)) return false;
      if (swSourceFilter === "installed" && !installedSet.has(x.id)) return false;
      if (swSourceFilter === "missing" && installedSet.has(x.id)) return false;
      return true;
    });
    const chosenItems = items.filter((x) => selSet.has(x.id));
    const chosenLaunchable = chosenItems
      .map((it) => {
        const inf = installedMap.get(it.id);
        const lp = (it.launchExe || "").trim() || (inf && inf.path) || "";
        return lp ? { it, path: lp } : null;
      })
      .filter(Boolean);

    const dq = dropdownQuery.trim().toLowerCase();
    const ddItems = dq
      ? items.filter((x) => (x.name + " " + x.id + " " + (x.category || "")).toLowerCase().includes(dq))
      : items;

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
        <!-- Top Unified Controls: Multi-Select Dropdown + Mode + Concurrency + Mirror -->
        <div class="surface-card" style="margin-bottom:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong style="font-size:12.5px">安装方式：</strong>
              <button type="button" class="btn ${mode === "scoop" ? "btn-primary" : "btn-secondary"} btn-xs" id="dp-mode-scoop">🪣 Scoop 优先（推荐）</button>
              <button type="button" class="btn ${mode === "direct" ? "btn-primary" : "btn-secondary"} btn-xs" id="dp-mode-direct">🌐 直链优先</button>
              <select id="dp-threads" style="height:26px;padding:0 6px;border:1px solid var(--border-strong);border-radius:6px;font-size:12px" title="多线程并发数">
                <option value="1" ${concurrency === 1 ? "selected" : ""}>1 线程串行</option>
                <option value="2" ${concurrency === 2 ? "selected" : ""}>2 线程并行</option>
                <option value="4" ${concurrency === 4 ? "selected" : ""}>⚡ 4 线程并行</option>
                <option value="6" ${concurrency === 6 ? "selected" : ""}>🚀 6 线程极速</option>
              </select>
              <select id="dp-mirror" style="height:26px;padding:0 6px;border:1px solid var(--border-strong);border-radius:6px;font-size:12px">
                <option value="https://gh-proxy.com/" ${mirror === "https://gh-proxy.com/" ? "selected" : ""}>镜像: gh-proxy.com</option>
                <option value="https://ghproxy.net/" ${mirror === "https://ghproxy.net/" ? "selected" : ""}>镜像: ghproxy.net</option>
                <option value="" ${mirror === "" ? "selected" : ""}>直连 GitHub</option>
              </select>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap">
              <button type="button" class="btn btn-primary btn-xs" id="dp-add-sw">＋ 新增软件行</button>
              <button type="button" class="btn btn-secondary btn-xs" id="dp-io-btn">⇄ 导入/导出表</button>
              ${typeof onOpenVaultSync === "function" ? `<button type="button" class="btn btn-success btn-xs" id="dp-vault-sync" title="用主口令加密当前装机表与凭据并同步到 GitHub">🔒 加密同步 GitHub</button>` : ""}
              ${hiddenOrEdited > 0 ? `<button type="button" class="btn btn-ghost btn-xs" id="dp-restore-hidden">↺ 重置默认表</button>` : ""}
            </div>
          </div>

          <!-- Multi-Select Dropdown Picker -->
          <div class="ms-wrap">
            <div class="ms-trigger" id="dp-ms-trigger">
              <div class="ms-chips">
                ${
                  chosenItems.length === 0
                    ? `<span style="color:var(--text-muted);font-size:12px">点击下拉框勾选一个或多个软件，或直接勾选下方软件表...</span>`
                    : chosenItems
                        .map(
                          (it) =>
                            `<span class="ms-chip">${escapeHtml(it.name)}<button type="button" data-dp-chip-rm="${escapeHtml(it.id)}" title="取消勾选">×</button></span>`
                        )
                        .join("")
                }
              </div>
              <span style="font-size:11.5px;color:var(--text-muted);flex-shrink:0">下拉多选 (${chosenItems.length}/${items.length}) ${dropdownOpen ? "▲" : "▼"}</span>
            </div>
            ${
              dropdownOpen
                ? `<div class="ms-menu">
                     <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
                       <input type="search" id="dp-ms-search" class="fs-path-input" style="height:28px;font-size:12px" value="${escapeHtml(dropdownQuery)}" placeholder="搜索软件名称..." />
                       ${presets.map((p) => `<button type="button" class="btn btn-ghost btn-xs" data-dp-preset="${escapeHtml(p.id)}">${escapeHtml(p.name)}</button>`).join("")}
                       <button type="button" class="btn btn-ghost btn-xs" id="dp-sel-all">全选</button>
                       <button type="button" class="btn btn-ghost btn-xs" id="dp-sel-none">清空</button>
                       <button type="button" class="btn btn-primary btn-xs" id="dp-ms-close">完成</button>
                     </div>
                     <div class="ms-menu-list">
                       ${ddItems
                         .map(
                           (it) => `
                           <label class="checklist-item">
                             <input type="checkbox" data-sw-cb="${escapeHtml(it.id)}" ${selSet.has(it.id) ? "checked" : ""} />
                             <span>${escapeHtml(it.name)} ${installedSet.has(it.id) ? "✅" : ""}</span>
                           </label>
                         `
                         )
                         .join("")}
                     </div>
                   </div>`
                : ""
            }
          </div>

          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
            <span style="font-size:11.5px;color:var(--text-muted)">预设：</span>
            ${presets.map((p) => `<button type="button" class="btn btn-ghost btn-xs" data-dp-preset="${escapeHtml(p.id)}">${escapeHtml(p.name)}</button>`).join("")}
          </div>

          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
            <div style="display:flex;gap:4px;flex-wrap:wrap">
              <button type="button" class="cmd-pill ${swSourceFilter === "all" ? "active" : ""}" style="height:23px;font-size:11px" data-sw-src="all">全部 (${items.length})</button>
              <button type="button" class="cmd-pill ${swSourceFilter === "scoop" ? "active" : ""}" style="height:23px;font-size:11px" data-sw-src="scoop">🪣 Scoop (${scoopCount})</button>
              <button type="button" class="cmd-pill ${swSourceFilter === "direct" ? "active" : ""}" style="height:23px;font-size:11px" data-sw-src="direct">🌐 仅直链 (${directOnlyCount})</button>
              <button type="button" class="cmd-pill ${swSourceFilter === "installed" ? "active" : ""}" style="height:23px;font-size:11px" data-sw-src="installed">✅ 已装 (${installedCount})</button>
              <button type="button" class="cmd-pill ${swSourceFilter === "missing" ? "active" : ""}" style="height:23px;font-size:11px" data-sw-src="missing">⬜ 未装 (${items.length - installedCount})</button>
            </div>
            <div style="display:flex;gap:4px;flex-wrap:wrap">
              <button type="button" class="cmd-pill ${swCategoryFilter === "all" ? "active" : ""}" style="height:23px;font-size:11px" data-sw-cat="all">全部分类</button>
              ${categories
                .map(
                  (c) =>
                    `<button type="button" class="cmd-pill ${swCategoryFilter === c ? "active" : ""}" style="height:23px;font-size:11px" data-sw-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`
                )
                .join("")}
            </div>
          </div>
        </div>

        <!-- Unified Editable Software Table -->
        <div class="surface-card" style="padding:0;overflow:hidden;margin-bottom:10px">
          <div style="overflow-x:auto">
            <table class="sw-table">
              <thead>
                <tr>
                  <th style="width:28px;text-align:center"><input type="checkbox" id="dp-table-checkall" ${visibleItems.length > 0 && visibleItems.every((x) => selSet.has(x.id)) ? "checked" : ""} /></th>
                  <th style="width:128px">软件名称</th>
                  <th style="width:155px">下载地址 / Scoop</th>
                  <th style="width:76px">安装参数</th>
                  <th>安装后环境配置</th>
                  <th style="width:44px;text-align:center" title="批量安装结束后是否自动启动">装完启</th>
                  <th style="width:140px;text-align:right">启动 / 安装 / 编辑</th>
                </tr>
              </thead>
              <tbody>
                ${visibleItems
                  .map((it) => {
                    const checked = selSet.has(it.id);
                    const instInfo = installedMap.get(it.id);
                    const isInstalled = Boolean(instInfo);
                    const launchPath = (it.launchExe || "").trim() || (instInfo && instInfo.path) || "";
                    const hasD = Boolean(it.direct && it.direct.url);
                    const hasS = Boolean(it.scoop && it.scoop.pkg);
                    const useDirect = it.id !== "openssh" && (mode === "direct" ? hasD : !hasS && hasD);
                    const sourceText =
                      it.id === "openssh"
                        ? "Scoop main/openssh（备选便携包）"
                        : useDirect
                        ? it.direct.url
                        : hasS
                        ? `scoop: ${it.scoop.bucket ? it.scoop.bucket + "/" : ""}${it.scoop.pkg}`
                        : "-";
                    const installArgText =
                      it.id === "openssh"
                        ? "系统服务"
                        : useDirect
                        ? `${it.direct.type || "EXE"} ${it.direct.silentArgs || (it.direct.type === "ZIP" ? "解压" : "向导")}`
                        : "Scoop 镜像";
                    return `
                      <tr class="${checked ? "checked" : ""}">
                        <td style="text-align:center">
                          <input type="checkbox" data-sw-cb="${escapeHtml(it.id)}" ${checked ? "checked" : ""} style="width:15px;height:15px" />
                        </td>
                        <td>
                          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                            <strong>${escapeHtml(it.name)}</strong>
                            ${isInstalled ? `<span class="badge badge-green">已装${instInfo.version ? " v" + escapeHtml(instInfo.version) : ""}</span>` : ""}
                            ${it.hasOverride || it.isCustom ? `<span class="badge badge-blue">自定义</span>` : ""}
                          </div>
                          <div style="font-size:11px;color:var(--text-muted)">${escapeHtml(it.description || it.category || "")}</div>
                        </td>
                        <td>
                          <div class="sw-url-cell" title="${escapeHtml(sourceText)}">
                            <span class="badge ${useDirect ? "badge-blue" : "badge-green"}" style="margin-right:4px">${it.id === "openssh" ? "服务" : useDirect ? "直链" : "Scoop"}</span>${escapeHtml(
                              sourceText.replace(/^https:\/\/github\.com\//, "gh:/")
                            )}
                          </div>
                        </td>
                        <td style="font-family:var(--font-mono);font-size:11px;color:var(--text-secondary)">${escapeHtml(installArgText)}</td>
                        <td>
                          <div style="font-size:11.5px;color:#1e40af">${escapeHtml(it.configHint || (it.postScript ? "自定义脚本" : "-"))}</div>
                        </td>
                        <td style="text-align:center">
                          <input type="checkbox" data-sw-launch-cb="${escapeHtml(it.id)}" ${it.autoLaunch ? "checked" : ""} title="此软件装完后自动启动" style="width:15px;height:15px" />
                        </td>
                        <td style="text-align:right;white-space:nowrap">
                          ${
                            agentOnline && isInstalled && launchPath
                              ? `<button type="button" class="btn btn-success btn-xs" data-sw-launch-one="${escapeHtml(launchPath)}" data-sw-launch-name="${escapeHtml(it.name)}" data-sw-launch-args="${escapeHtml(it.launchArgs || "")}" title="直接启动 ${escapeHtml(it.name)} (${escapeHtml(launchPath)})">🚀 启动</button>`
                              : ""
                          }
                          <button type="button" class="btn ${isInstalled ? "btn-secondary" : "btn-primary"} btn-xs" data-sw-run-one="${escapeHtml(it.id)}" title="${isInstalled ? "重新检查/配置此软件" : "单独安装并配置此软件"}" ${s.runningTask ? "disabled" : ""}>${isInstalled ? "↻" : "⬇ 装"}</button>
                          <button type="button" class="btn btn-ghost btn-xs" data-sw-edit="${escapeHtml(it.id)}" title="编辑此行下载地址、安装参数、环境配置与启动设置">✎</button>
                          <button type="button" class="btn btn-ghost btn-xs" style="color:#dc2626" data-sw-del="${escapeHtml(it.id)}" data-sw-custom="${it.isCustom ? "1" : "0"}" title="删除/移除此行">✕</button>
                        </td>
                      </tr>
                    `;
                  })
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>

        <!-- Collapsible Global Environment / Account / Shell / Key Profile -->
        <div class="surface-card" style="padding:10px 14px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;cursor:pointer" id="dp-prof-toggle">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong>⚙️ 全局环境配置（账户 / Shell / Key / 环境变量，装完自动注入）</strong>
              ${configuredBadges.slice(0, 5).map((b) => `<span class="badge badge-green">${escapeHtml(b)}</span>`).join("")}
            </div>
            <button type="button" class="btn btn-ghost btn-xs">${profileExpanded ? "收起 ▲" : "展开配置 ▼"}</button>
          </div>

          <div id="dp-prof-body" style="margin-top:10px;display:${profileExpanded ? "flex" : "none"};flex-direction:column;gap:10px">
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
                <input type="text" data-prof-key="quteStartUrl" value="${escapeHtml(profile.quteStartUrl || "")}" spellcheck="false" />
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
                <label>Tailscale AuthKey</label>
                <input type="text" data-prof-key="tsAuthKey" value="${escapeHtml(profile.tsAuthKey || "")}" spellcheck="false" placeholder="tskey-auth-..." />
              </div>
              <div class="param-field">
                <label>Tailscale 节点主机名</label>
                <input type="text" data-prof-key="tsHostname" value="${escapeHtml(profile.tsHostname || "")}" spellcheck="false" placeholder="sandbox-01" />
              </div>
              <div class="param-field">
                <label>Python Pip 预装库（清华源）</label>
                <input type="text" data-prof-key="pipPackages" value="${escapeHtml(profile.pipPackages || "")}" spellcheck="false" />
              </div>
              <div class="param-field" style="display:flex;align-items:center;gap:6px;padding-top:20px">
                <input type="checkbox" id="prof-ts-routes" data-prof-key="tsAcceptRoutes" style="width:16px;height:16px" ${profile.tsAcceptRoutes ? "checked" : ""} />
                <label for="prof-ts-routes" style="margin:0;cursor:pointer">Tailscale 开启 --accept-routes</label>
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <div class="param-field">
                <label>SSH 授权公钥（管理员+当前用户双写）</label>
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
                <label>全局收尾 PowerShell 脚本</label>
                <textarea rows="2" spellcheck="false" data-prof-key="postScript">${escapeHtml(profile.postScript || "")}</textarea>
              </div>
            </div>
          </div>
        </div>
      `,
      footerHtml: `
        <div class="deploy-footer">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px">
            <strong>已勾选 ${chosenItems.length} 项</strong>
            <span style="color:var(--text-muted)">(${mode === "direct" ? "直链优先" : "Scoop 优先"} · ⚡ ${concurrency} 线程并行${s.agentHealth && s.agentHealth.online ? " · 服务端多线程流式" : " · RunspacePool 并行"})</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${
              agentOnline && chosenLaunchable.length > 0
                ? `<button type="button" class="btn btn-success btn-sm" id="dp-launch-selected">🚀 启动已装勾选 (${chosenLaunchable.length})</button>`
                : ""
            }
            <button type="button" class="btn btn-secondary btn-sm" id="dp-to-term" ${chosenItems.length === 0 ? "disabled" : ""}>↗ 导出命令到终端</button>
            <button type="button" class="btn btn-primary" id="dp-run-now" ${chosenItems.length === 0 || s.runningTask ? "disabled" : ""}>
              ${s.runningTask ? "⏳ 部署运行中..." : `▶ 批量安装、配置并启动 (${chosenItems.length} 项)`}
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
          <p style="color:var(--text-secondary)">此面板需要连接自有服务端 (<code>${escapeHtml(s.agentBaseUrl)}</code>)；「📥 装机配置表」则同时支持自有服务端多线程与 59997 通道。</p>
          <button type="button" class="btn btn-primary" id="apps-goto-tm">🚀 前往 59997 面板一键启动自有服务端</button>
        </div>
      `;
    } else if (subTab === "apps") {
      const known = (appsData && appsData.known) || [];
      const rawSystemApps =
        (appsData && Array.isArray(appsData.systemApps) && appsData.systemApps) ||
        known
          .filter((a) => a.installed)
          .map((a) => ({
            id: "known_" + a.id,
            name: a.name,
            version: "",
            publisher: "常用工具",
            source: "known",
            category: a.category || "常用",
            path: a.path,
            launchTarget: a.path,
            installDir: "",
            canLaunch: true
          }));
      const stats = (appsData && appsData.stats) || {
        total: rawSystemApps.length,
        launchable: rawSystemApps.filter((x) => x.canLaunch).length,
        known: rawSystemApps.filter((x) => x.source === "known").length,
        store: rawSystemApps.filter((x) => x.source === "store").length,
        registry: rawSystemApps.filter((x) => x.source === "registry").length,
        start: rawSystemApps.filter((x) => x.source === "start").length,
        scoop: rawSystemApps.filter((x) => x.source === "scoop").length
      };
      const aq = appSearchQuery.trim().toLowerCase();
      const filteredApps = rawSystemApps.filter((a) => {
        if (appOnlyLaunchable && !a.canLaunch) return false;
        if (appSourceFilter === "scoop") {
          if (!(a.isScoop || a.source === "scoop")) return false;
        } else if (appSourceFilter !== "all" && a.source !== appSourceFilter) {
          return false;
        }
        if (aq) {
          const hay = `${a.name} ${a.publisher || ""} ${a.category || ""} ${a.path || ""} ${a.version || ""}`.toLowerCase();
          if (!hay.includes(aq)) return false;
        }
        return true;
      });
      const limit = appShowAll || aq ? filteredApps.length : 60;
      const shownApps = filteredApps.slice(0, limit);
      const srcBadge = (src) => {
        if (src === "known") return { cls: "badge-green", label: "常用" };
        if (src === "store") return { cls: "badge-blue", label: "商店/UWP" };
        if (src === "scoop") return { cls: "badge-blue", label: "Scoop" };
        if (src === "registry") return { cls: "", label: "系统已装" };
        return { cls: "", label: "开始菜单" };
      };
      const kindBadge = (k) => {
        if (k === "gui") return `<span class="badge" style="font-size:10px">GUI</span>`;
        if (k === "tui") return `<span class="badge badge-blue" style="font-size:10px">终端</span>`;
        if (k === "cli") return `<span class="badge" style="font-size:10px">CLI</span>`;
        return "";
      };
      const missingKnown = known.filter((a) => !a.installed);
      const quickDockIds = ["wezterm", "wt", "powershell", "cmd", "git", "sublime-text", "nvim", "yazi", "7zip", "x64dbg", "imhex", "ghidra", "qutebrowser"];
      const knownById = new Map(known.map((k) => [k.id, k]));
      const quickDockItems = quickDockIds.map((id) => knownById.get(id)).filter(Boolean);

      bodyHtml = `
        <div class="surface-card" style="margin-bottom:12px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <strong>🚀 常用终端与工具一键速启（点击已装直接弹窗，未装一键去 Scoop 安装）</strong>
            <span style="font-size:11.5px;color:var(--text-muted)">终端 TUI 自动在 WezTerm / 独立控制台打开，不再静默闪退</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${quickDockItems
              .map((k) => {
                const catalogId = k.id === "nvim" ? "neovim" : k.id === "wt" ? "windows-terminal" : k.id;
                if (k.installed && k.path) {
                  return `<button type="button" class="btn btn-primary btn-xs" data-launch-path="${escapeHtml(k.path)}" data-launch-label="${escapeHtml(k.name)}" title="启动 ${escapeHtml(k.name)} (${escapeHtml(k.path)})">🚀 ${escapeHtml(k.name)}</button>`;
                }
                return `<button type="button" class="btn btn-ghost btn-xs" style="border:1px dashed var(--border-strong);color:var(--text-muted)" data-quick-install="${escapeHtml(catalogId)}" title="尚未安装，点击前往 Scoop 装机表勾选并安装">＋ 装 ${escapeHtml(k.name)}</button>`;
              })
              .join("")}
          </div>
        </div>

        <div class="surface-card" style="margin-bottom:12px">
          <div style="font-weight:700;margin-bottom:8px">⚡ 快速运行任意程序 / 微软商店 / 网址（无需 Explorer）</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <input type="text" id="quick-launch-path" class="fs-path-input" placeholder="输入 exe 路径、shell:AppsFolder\\...、ms-windows-store://... 或 https://..." />
            <input type="text" id="quick-launch-args" class="fs-path-input" style="max-width:170px" placeholder="启动参数（可选）" />
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px">
              <input type="checkbox" id="quick-launch-admin" /> 管理员
            </label>
            <button type="button" class="btn btn-primary btn-sm" id="quick-launch-btn">▶ 立即启动</button>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:8px">
            <select id="apps-store-select" style="height:28px;padding:0 8px;border:1px solid var(--border-strong);border-radius:6px;font-size:12px;max-width:260px">
              ${STORE_QUICK_APPS.map(
                (o) => `<option value="${escapeHtml(o.value)}" ${selectedStoreApp === o.value ? "selected" : ""}>${escapeHtml(o.label)}</option>`
              ).join("")}
            </select>
            <button type="button" class="btn btn-secondary btn-xs" id="apps-store-open">🛒 打开所选商店页</button>
            <button type="button" class="btn btn-ghost btn-xs" data-preset-launch="https://outlook.live.com/mail/">📧 Outlook 网页</button>
            <button type="button" class="btn btn-ghost btn-xs" data-preset-launch="ms-outlook:">📨 Outlook 客户端</button>
            <button type="button" class="btn btn-ghost btn-xs" data-preset-launch="powershell.exe">💻 PowerShell</button>
          </div>
        </div>

        <div class="surface-card" style="margin-bottom:12px;padding:10px 12px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>🖥️ 系统已安装软件全量扫描 (${stats.total} 款 · 可启动 ${stats.launchable} 款)</strong>
              ${loading ? `<span class="badge badge-blue">⏳ 扫描中...</span>` : ""}
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;cursor:pointer">
                <input type="checkbox" id="apps-only-launch" ${appOnlyLaunchable ? "checked" : ""} /> 仅显示可直接启动
              </label>
              <button type="button" class="btn btn-primary btn-xs" id="apps-force-rescan" ${loading ? "disabled" : ""}>🔄 重新全盘扫描</button>
            </div>
          </div>

          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
            <input type="search" id="apps-sys-search" class="fs-path-input" style="height:30px;font-size:12.5px" value="${escapeHtml(appSearchQuery)}" placeholder="搜索已装软件名、厂商、UWP 应用或安装路径..." />
          </div>

          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button type="button" class="cmd-pill ${appSourceFilter === "all" ? "active" : ""}" style="height:24px;font-size:11.5px" data-app-src="all">全部 (${stats.total})</button>
            <button type="button" class="cmd-pill ${appSourceFilter === "known" ? "active" : ""}" style="height:24px;font-size:11.5px" data-app-src="known">⭐ 常用工具 (${stats.known || 0})</button>
            <button type="button" class="cmd-pill ${appSourceFilter === "store" ? "active" : ""}" style="height:24px;font-size:11.5px" data-app-src="store">🛒 商店/UWP (${stats.store || 0})</button>
            <button type="button" class="cmd-pill ${appSourceFilter === "registry" ? "active" : ""}" style="height:24px;font-size:11.5px" data-app-src="registry">💿 系统软件 (${stats.registry || 0})</button>
            <button type="button" class="cmd-pill ${appSourceFilter === "start" ? "active" : ""}" style="height:24px;font-size:11.5px" data-app-src="start">🪟 开始菜单 (${stats.start || 0})</button>
            <button type="button" class="cmd-pill ${appSourceFilter === "scoop" ? "active" : ""}" style="height:24px;font-size:11.5px" data-app-src="scoop">🪣 Scoop (${stats.scoop || 0})</button>
          </div>
        </div>

        ${
          shownApps.length === 0
            ? `<div class="surface-card" style="text-align:center;color:var(--text-muted);padding:24px">${loading ? "正在扫描系统注册表、开始菜单与微软商店应用..." : "没有匹配当前筛选条件的已安装软件"}</div>`
            : `<div class="apps-grid" style="margin-bottom:12px">
                ${shownApps
                  .map((a) => {
                    const sb = srcBadge(a.source);
                    const isExe = a.launchTarget && !String(a.launchTarget).toLowerCase().startsWith("shell:");
                    return `
                  <div class="app-tile">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:6px">
                      <strong style="word-break:break-word;line-height:1.3">${escapeHtml(a.name)}</strong>
                      <div style="display:flex;gap:3px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end">
                        ${a.isScoop && a.source !== "scoop" ? `<span class="badge badge-blue" style="font-size:10px">Scoop</span>` : ""}
                        ${kindBadge(a.appKind)}
                        <span class="badge ${sb.cls}">${escapeHtml(sb.label)}</span>
                      </div>
                    </div>
                    <div style="font-size:11px;color:var(--text-secondary);display:flex;gap:6px;flex-wrap:wrap">
                      ${a.version ? `<span style="font-family:var(--font-mono)">v${escapeHtml(a.version)}</span>` : ""}
                      ${a.publisher ? `<span>${escapeHtml(a.publisher)}</span>` : ""}
                    </div>
                    <div class="app-tile-path" title="${escapeHtml(a.path || a.launchTarget || "")}">${escapeHtml(a.path || a.launchTarget || "-")}</div>
                    <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:auto">
                      ${
                        a.canLaunch
                          ? `<button type="button" class="btn btn-primary btn-xs" data-launch-path="${escapeHtml(a.launchTarget)}" data-launch-label="${escapeHtml(a.name)}">▶ 启动</button>`
                          : `<span class="badge" title="注册表未提供可执行入口，可点击目录查看">仅记录</span>`
                      }
                      ${
                        a.canLaunch && isExe
                          ? `<button type="button" class="btn btn-ghost btn-xs" data-launch-admin="${escapeHtml(a.launchTarget)}" title="以管理员身份启动">🛡️</button>`
                          : ""
                      }
                      ${
                        a.installDir && typeof onOpenDirInFiles === "function"
                          ? `<button type="button" class="btn btn-ghost btn-xs" data-open-dir="${escapeHtml(a.installDir)}" title="在 WebOS 文件管理器中打开安装目录">📁 目录</button>`
                          : ""
                      }
                    </div>
                  </div>
                `;
                  })
                  .join("")}
              </div>`
        }

        ${
          filteredApps.length > shownApps.length
            ? `<div style="text-align:center;margin-bottom:14px">
                 <button type="button" class="btn btn-secondary btn-sm" id="apps-show-all">展开全部 ${filteredApps.length} 款软件（当前显示 ${shownApps.length}）</button>
               </div>`
            : ""
        }

        ${
          missingKnown.length && appSourceFilter === "all" && !aq
            ? `<div style="font-weight:600;color:var(--text-muted);margin-bottom:6px;font-size:12px">常用推荐软件尚未检测到 (${missingKnown.length}) — 可前往「📥 装机配置表」一键安装</div>
               <div style="display:flex;gap:5px;flex-wrap:wrap">
                 ${missingKnown.map((a) => `<span class="badge">${escapeHtml(a.name)}</span>`).join("")}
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
            <button type="button" class="cmd-pill ${subTab === "deploy" ? "active" : ""}" data-sub="deploy">🪣 Scoop & 装机清单</button>
            <button type="button" class="cmd-pill ${subTab === "apps" ? "active" : ""}" data-sub="apps">🚀 应用启动器</button>
            <button type="button" class="cmd-pill ${subTab === "procs" ? "active" : ""}" data-sub="procs">📊 进程管理</button>
            <button type="button" class="cmd-pill ${subTab === "clipboard" ? "active" : ""}" data-sub="clipboard">📋 剪贴板同步</button>
          </div>
          ${agentOnline && (subTab === "apps" || subTab === "deploy") ? `<button type="button" class="btn btn-ghost btn-xs" id="apps-rescan">🔄 扫描已装</button>` : ""}
        </div>
        <div class="apps-content">${bodyHtml}</div>
        ${footerHtml}
      </div>
    `;

    container.querySelectorAll("[data-sub]").forEach((btn) => {
      btn.onclick = () => {
        const next = btn.getAttribute("data-sub");
        store.setState({ appsSubTab: next }, { persist: false, notify: true });
        if (next === "procs" && agentOnline) refreshProcs();
        if (next === "clipboard" && agentOnline) pullClipboard();
      };
    });

    const rescan = container.querySelector("#apps-rescan");
    if (rescan) rescan.onclick = () => refreshApps({ force: true });
    const gotoTm = container.querySelector("#apps-goto-tm");
    if (gotoTm) gotoTm.onclick = () => store.setState({ activeNav: "tm" });

    if (subTab === "deploy") {
      const { items, presets } = getMergedSoftwareItems(s);
      const itemMap = new Map(items.map((x) => [x.id, x]));
      const installedMap = getInstalledInfoMap();
      const installedSet = new Set(installedMap.keys());
      const visibleItems = items.filter((x) => {
        if (swCategoryFilter !== "all" && (x.category || "其他") !== swCategoryFilter) return false;
        if (swSourceFilter === "scoop" && !(x.scoop && x.scoop.pkg)) return false;
        if (swSourceFilter === "direct" && !(!(x.scoop && x.scoop.pkg) && x.direct && x.direct.url)) return false;
        if (swSourceFilter === "installed" && !installedSet.has(x.id)) return false;
        if (swSourceFilter === "missing" && installedSet.has(x.id)) return false;
        return true;
      });

      container.querySelector("#dp-mode-direct").onclick = () => store.setState({ softwareInstallMode: "direct" });
      container.querySelector("#dp-mode-scoop").onclick = () => store.setState({ softwareInstallMode: "scoop" });
      container.querySelector("#dp-threads").onchange = (e) => store.setState({ softwareConcurrency: Number(e.target.value) || 4 });
      container.querySelector("#dp-mirror").onchange = (e) => store.setState({ softwareMirror: e.target.value });
      container.querySelector("#dp-add-sw").onclick = () => openSoftwareRowModal(null);
      container.querySelector("#dp-io-btn").onclick = () => openDeployIoModal();
      const dpVaultBtn = container.querySelector("#dp-vault-sync");
      if (dpVaultBtn && typeof onOpenVaultSync === "function") dpVaultBtn.onclick = () => onOpenVaultSync();
      const restoreBtn = container.querySelector("#dp-restore-hidden");
      if (restoreBtn) restoreBtn.onclick = () => store.restoreHiddenSoftware();

      // Multi-select dropdown trigger & chip remove
      container.querySelector("#dp-ms-trigger").onclick = (e) => {
        if (e.target.closest("[data-dp-chip-rm]")) return;
        dropdownOpen = !dropdownOpen;
        render();
      };
      container.querySelectorAll("[data-dp-chip-rm]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          store.toggleSoftwareSelected(btn.getAttribute("data-dp-chip-rm"));
        };
      });
      const ddClose = container.querySelector("#dp-ms-close");
      if (ddClose) ddClose.onclick = () => { dropdownOpen = false; render(); };
      const ddSearch = container.querySelector("#dp-ms-search");
      if (ddSearch) {
        ddSearch.addEventListener("input", () => {
          dropdownQuery = ddSearch.value;
          render();
          const ni = container.querySelector("#dp-ms-search");
          if (ni) { ni.focus(); ni.setSelectionRange(ni.value.length, ni.value.length); }
        });
      }

      container.querySelectorAll("[data-dp-preset]").forEach((btn) => {
        btn.onclick = () => {
          const p = presets.find((x) => x.id === btn.getAttribute("data-dp-preset"));
          if (p) store.setState({ selectedSoftwareIds: [...p.items] });
        };
      });
      const selAll = container.querySelector("#dp-sel-all");
      if (selAll) selAll.onclick = () => store.setState({ selectedSoftwareIds: items.map((x) => x.id) });
      const selNone = container.querySelector("#dp-sel-none");
      if (selNone) selNone.onclick = () => store.setState({ selectedSoftwareIds: [] });

      container.querySelectorAll("[data-sw-src]").forEach((btn) => {
        btn.onclick = () => { swSourceFilter = btn.getAttribute("data-sw-src"); render(); };
      });
      container.querySelectorAll("[data-sw-cat]").forEach((btn) => {
        btn.onclick = () => { swCategoryFilter = btn.getAttribute("data-sw-cat"); render(); };
      });

      const checkAll = container.querySelector("#dp-table-checkall");
      if (checkAll) {
        checkAll.onchange = () => {
          const set = new Set(store.getState().selectedSoftwareIds || []);
          for (const it of visibleItems) {
            if (checkAll.checked) set.add(it.id);
            else set.delete(it.id);
          }
          store.setState({ selectedSoftwareIds: Array.from(set) });
        };
      }

      container.querySelectorAll("[data-sw-cb]").forEach((cb) => {
        cb.onchange = () => store.toggleSoftwareSelected(cb.getAttribute("data-sw-cb"));
      });

      container.querySelectorAll("[data-sw-launch-cb]").forEach((cb) => {
        cb.onchange = () => {
          const id = cb.getAttribute("data-sw-launch-cb");
          const it = itemMap.get(id);
          if (!it) return;
          if (it.isCustom) {
            store.upsertCustomSoftware({ ...it, autoLaunch: cb.checked });
          } else {
            store.saveSoftwareOverride(id, { autoLaunch: cb.checked });
          }
        };
      });

      container.querySelectorAll("[data-sw-edit]").forEach((btn) => {
        btn.onclick = () => {
          const it = itemMap.get(btn.getAttribute("data-sw-edit"));
          if (it) openSoftwareRowModal(it);
        };
      });

      container.querySelectorAll("[data-sw-launch-one]").forEach((btn) => {
        btn.onclick = () => {
          launchTarget({
            path: btn.getAttribute("data-sw-launch-one"),
            args: btn.getAttribute("data-sw-launch-args") || "",
            label: btn.getAttribute("data-sw-launch-name") || ""
          });
        };
      });

      const launchSelBtn = container.querySelector("#dp-launch-selected");
      if (launchSelBtn) {
        launchSelBtn.onclick = async () => {
          const cur = store.getState();
          const selSet = new Set(cur.selectedSoftwareIds || []);
          const imap = getInstalledInfoMap();
          const chosen = getMergedSoftwareItems(cur).items.filter((x) => selSet.has(x.id));
          let okN = 0;
          for (const it of chosen) {
            const inf = imap.get(it.id);
            const lp = (it.launchExe || "").trim() || (inf && inf.path) || "";
            if (!lp) continue;
            await launchTarget({ path: lp, args: it.launchArgs || "", label: it.name });
            okN += 1;
          }
          if (okN === 0) showToast("⚠️ 已勾选项中暂无可直接启动的已装软件");
        };
      }

      container.querySelectorAll("[data-sw-run-one]").forEach((btn) => {
        btn.onclick = () => {
          const it = itemMap.get(btn.getAttribute("data-sw-run-one"));
          if (it) runSelectedItems([it], store.getState());
        };
      });

      container.querySelectorAll("[data-sw-del]").forEach((btn) => {
        btn.onclick = () => {
          store.deleteSoftwareItem(btn.getAttribute("data-sw-del"), btn.getAttribute("data-sw-custom") === "1");
          showToast("已移除该软件行");
        };
      });

      container.querySelector("#dp-prof-toggle").onclick = () => {
        profileExpanded = !profileExpanded;
        render();
      };
      container.querySelectorAll("[data-prof-key]").forEach((el) => {
        const sync = () => {
          const k = el.getAttribute("data-prof-key");
          const v = el.type === "checkbox" ? el.checked : el.value;
          store.updateDeployProfile({ [k]: v }, false);
        };
        el.addEventListener("input", sync);
        el.addEventListener("change", sync);
      });

      container.querySelector("#dp-to-term").onclick = () => {
        const cur = store.getState();
        const selSet = new Set(cur.selectedSoftwareIds || []);
        const chosen = getMergedSoftwareItems(cur).items.filter((x) => selSet.has(x.id));
        try {
          const cmd = buildSoftwareDeployCommand({
            items: chosen,
            mode: cur.softwareInstallMode || "scoop",
            mirror: cur.softwareMirror ?? "https://gh-proxy.com/",
            autoLaunch: cur.softwareAutoLaunch !== false,
            profile: cur.deployProfile || {},
            includePrelude: true
          });
          onSendToTerminal({ command: cmd, shell: "ps" });
        } catch (err) {
          showToast(err.message);
        }
      };

      container.querySelector("#dp-run-now").onclick = () => {
        const cur = store.getState();
        const selSet = new Set(cur.selectedSoftwareIds || []);
        const chosen = getMergedSoftwareItems(cur).items.filter((x) => selSet.has(x.id));
        runSelectedItems(chosen, cur);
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
    const storeSel = container.querySelector("#apps-store-select");
    if (storeSel) {
      storeSel.onchange = () => {
        selectedStoreApp = storeSel.value;
      };
    }
    const storeOpenBtn = container.querySelector("#apps-store-open");
    if (storeOpenBtn) {
      storeOpenBtn.onclick = () => {
        const val = storeSel ? storeSel.value : selectedStoreApp;
        const uri = val === "home" ? "ms-windows-store://home" : `ms-windows-store://pdp/?ProductId=${val}`;
        launchTarget({ path: uri });
      };
    }
    const forceRescan = container.querySelector("#apps-force-rescan");
    if (forceRescan) forceRescan.onclick = () => refreshApps({ force: true });
    const onlyLaunchCb = container.querySelector("#apps-only-launch");
    if (onlyLaunchCb) {
      onlyLaunchCb.onchange = () => {
        appOnlyLaunchable = onlyLaunchCb.checked;
        render();
      };
    }
    const sysSearch = container.querySelector("#apps-sys-search");
    if (sysSearch) {
      sysSearch.addEventListener("input", () => {
        appSearchQuery = sysSearch.value;
        appShowAll = false;
        render();
        const ni = container.querySelector("#apps-sys-search");
        if (ni) {
          ni.focus();
          ni.setSelectionRange(ni.value.length, ni.value.length);
        }
      });
    }
    container.querySelectorAll("[data-app-src]").forEach((btn) => {
      btn.onclick = () => {
        appSourceFilter = btn.getAttribute("data-app-src");
        appShowAll = false;
        render();
      };
    });
    const showAllBtn = container.querySelector("#apps-show-all");
    if (showAllBtn) {
      showAllBtn.onclick = () => {
        appShowAll = true;
        render();
      };
    }
    container.querySelectorAll("[data-launch-path]").forEach((btn) => {
      btn.onclick = () =>
        launchTarget({
          path: btn.getAttribute("data-launch-path"),
          label: btn.getAttribute("data-launch-label") || ""
        });
    });
    container.querySelectorAll("[data-quick-install]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute("data-quick-install");
        const cur = store.getState();
        const set = new Set(cur.selectedSoftwareIds || []);
        if (id) set.add(id);
        store.setState(
          {
            selectedSoftwareIds: Array.from(set),
            softwareInstallMode: "scoop",
            appsSubTab: "deploy"
          },
          { persist: true, notify: true }
        );
        showToast(`🪣 已为您选中「${id}」，点底部「批量安装、配置并启动」或行尾「⬇ 装」即可安装`);
      };
    });
    container.querySelectorAll("[data-launch-admin]").forEach((btn) => {
      btn.onclick = () => launchTarget({ path: btn.getAttribute("data-launch-admin"), admin: true });
    });
    container.querySelectorAll("[data-open-dir]").forEach((btn) => {
      btn.onclick = () => {
        if (typeof onOpenDirInFiles === "function") onOpenDirInFiles(btn.getAttribute("data-open-dir"));
      };
    });

    const pRef = container.querySelector("#proc-refresh");
    if (pRef) pRef.onclick = () => refreshProcs();
    const pSearch = container.querySelector("#proc-search");
    if (pSearch) {
      pSearch.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { procFilter = pSearch.value; refreshProcs(); }
      });
    }
    container.querySelectorAll("[data-kill-pid]").forEach((btn) => {
      btn.onclick = async () => {
        const pid = Number(btn.getAttribute("data-kill-pid"));
        if (btn.getAttribute("data-armed") !== "1") {
          btn.setAttribute("data-armed", "1");
          btn.textContent = "确认?";
          setTimeout(() => { btn.removeAttribute("data-armed"); btn.textContent = "⏹ 结束"; }, 3000);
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
        const ok = await copyTextSafe(container.querySelector("#clip-area").value);
        showToast(ok ? "已复制到本机浏览器剪贴板" : "复制失败");
      };
    }
  }

  return { render, refreshApps, getMergedSoftwareItems };
}
