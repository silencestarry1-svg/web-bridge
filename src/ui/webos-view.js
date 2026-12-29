import { escapeHtml, copyTextSafe, showToast } from "./dom.js";
import {
  agentGet,
  agentPost,
  deriveKeeperUrl,
  fetchIgnitionStatus,
  startIgnition,
  retryIgnition,
  stopIgnition,
  subscribeIgnitionStream,
  subscribeFileTailStream
} from "../core/transport.js";
import {
  DEFAULT_IGNITION_CONFIG,
  buildIgnitionPayload,
  buildPortableIgnitionUrl,
  buildUniversalMiniCommands
} from "../core/ignition-profile.js";
import {
  decryptVaultPayload,
  encryptVaultPayload,
  buildVaultDataFromState,
  getSessionVaultPass,
  setSessionVaultPass,
  clearSessionVaultPass,
  getSessionSshClientKey,
  syncVaultDirectlyToGithubApi
} from "../core/vault.js";

function formatUptime(sec) {
  const s = Number(sec) || 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)}天 ${h % 24}小时`;
  return `${h}小时 ${m}分钟`;
}

function stageBadge(status) {
  switch (status) {
    case "running":
      return { cls: "badge-blue", text: "⏳ 执行中" };
    case "done":
      return { cls: "badge-green", text: "✅ 就绪" };
    case "action_required":
      return { cls: "badge-amber", text: "⚠️ 需授权" };
    case "partial":
      return { cls: "badge-amber", text: "🟡 部分完成" };
    case "blocked":
      return { cls: "badge-amber", text: "🔒 权限降级" };
    case "skipped":
      return { cls: "", text: "⏭ 已跳过" };
    case "cancelled":
      return { cls: "badge-red", text: "⏹ 已中止" };
    case "failed":
      return { cls: "badge-red", text: "❌ 失败" };
    default:
      return { cls: "", text: "⚪ 待命" };
  }
}

export function createWebOsView({
  container,
  store,
  getSoftwareCatalog,
  getVaultObject,
  getAutoWatchState,
  getKeeperState,
  getAutoBootPolicy,
  onStartAutoWatch,
  onStopAutoWatch,
  onOneClickIgnite,
  onKeeperAction,
  onVaultUnlocked,
  onVaultUpdated,
  onAttachJob,
  onShowOutputInTerminal,
  onOpenFileInEditor,
  onSyncStateNow,
  onUpgradeOwnServer,
  onIgnitionComplete,
  onOpenLogsCenter
}) {
  let metrics = null;
  let ignition = null;
  let jobs = [];
  let services = [];
  let plugins = [];
  let userPluginsDir = "";
  let loading = false;
  let loadedOnce = false;
  let bgJobTitle = "";
  let bgJobCmd = "";
  let showBlueprint = false;
  let showIgnLog = false;
  let embedProfileInMini = false;
  let miniCmdTab = "psShort"; // "psShort" | "cmdShort" | "pyShort" | "psHa"
  let vaultUnlocked = false;
  let vaultBusy = false;
  let vaultPassDraft = "";
  let ignLogText = "";
  let ignStream = null;
  let deployPort = 18999;
  let sshTunnel = null;
  let tunnelBusy = false;
  let frpcState = null;
  let frpcBusy = false;
  let tailPath = "";
  let tailFilter = "";
  let tailText = "";
  let tailStatus = "idle"; // idle | streaming | error
  let tailSize = 0;
  let tailStream = null;

  function stopTailStream() {
    if (tailStream) {
      try { tailStream.close(); } catch (_) {}
      tailStream = null;
    }
    if (tailStatus === "streaming") tailStatus = "idle";
  }

  function closeIgnitionStream() {
    if (ignStream) {
      try {
        ignStream.close();
      } catch (_) {}
      ignStream = null;
    }
  }

  function ensureIgnitionStream() {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) {
      closeIgnitionStream();
      return;
    }
    if (ignStream) return;
    ignStream = subscribeIgnitionStream({
      baseUrl: s.agentBaseUrl,
      token: s.agentToken,
      onSnapshot: (snap) => {
        if (snap && snap.ok) {
          ignition = snap;
          ignLogText = snap.logTail || ignLogText;
          render();
        }
      },
      onStage: (evt) => {
        if (evt && evt.snapshot) {
          ignition = evt.snapshot;
          render();
        }
      },
      onLog: (evt) => {
        if (!evt || !evt.text) return;
        ignLogText += evt.text;
        if (ignLogText.length > 60000) {
          ignLogText = ignLogText.slice(-50000);
        }
        const pre = container.querySelector("#wos-ign-log-pre");
        if (pre) {
          pre.textContent = ignLogText;
          pre.scrollTop = pre.scrollHeight;
        }
      },
      onDone: (snap) => {
        ignStream = null;
        if (snap && snap.ok) {
          ignition = snap;
          ignLogText = snap.logTail || ignLogText;
        }
        refreshAll({ silent: true });
        if (typeof onIgnitionComplete === "function") onIgnitionComplete(ignition);
      },
      onError: () => {
        closeIgnitionStream();
      }
    });
  }

  async function refreshAll({ silent = false } = {}) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) {
      closeIgnitionStream();
      render();
      return;
    }
    if (!silent) {
      loading = true;
      render();
    }
    try {
      const [mRes, iRes, jRes, sRes, pRes, tRes, fRes] = await Promise.all([
        agentGet(s.agentBaseUrl, s.agentToken, "/api/system/metrics").catch(() => null),
        fetchIgnitionStatus(s.agentBaseUrl, s.agentToken).catch(() => null),
        agentGet(s.agentBaseUrl, s.agentToken, "/api/jobs").catch(() => ({ jobs: [] })),
        agentGet(s.agentBaseUrl, s.agentToken, "/api/services").catch(() => ({ services: [] })),
        agentGet(s.agentBaseUrl, s.agentToken, "/api/plugins").catch(() => ({ plugins: [] })),
        agentGet(s.agentBaseUrl, s.agentToken, "/api/ssh/reverse-tunnel").catch(() => null),
        agentGet(s.agentBaseUrl, s.agentToken, "/api/frpc/status").catch(() => null)
      ]);
      metrics = mRes;
      sshTunnel = tRes && tRes.ok ? tRes : sshTunnel;
      frpcState = fRes && fRes.ok ? fRes : frpcState;
      if (iRes && iRes.ok) {
        ignition = iRes;
        if (iRes.logTail) ignLogText = iRes.logTail;
        if (iRes.running) {
          showIgnLog = true;
          ensureIgnitionStream();
        }
      }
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

  async function triggerBackendIgnition({ force = false } = {}) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) {
      if (typeof onOneClickIgnite === "function") {
        onOneClickIgnite({ port: deployPort, token: s.agentToken, tmBaseUrl: s.tmBaseUrl });
      }
      return;
    }
    try {
      const sessKey = getSessionSshClientKey();
      const extraDp = sessKey.privateKey
        ? { sshClientPrivateKey: sessKey.privateKey, sshClientPublicKey: sessKey.publicKey }
        : {};
      const payload = buildIgnitionPayload(s, { force, deployProfile: extraDp });
      const res = await startIgnition(s.agentBaseUrl, s.agentToken, payload);
      if (res && res.state) {
        ignition = res.state;
        ignLogText = res.state.logTail || "";
      }
      showIgnLog = true;
      closeIgnitionStream();
      ensureIgnitionStream();
      showToast(res && res.alreadyRunning ? "⏳ 点火流水线已在运行，已接管实时日志" : "🚀 全自动多级点火已启动（Tailscale + SSHD + 装机并行）");
      render();
    } catch (err) {
      showToast("启动点火失败: " + err.message, 3800);
    }
  }

  function openVaultSyncModal() {
    const s = store.getState();
    const dp = s.deployProfile || {};
    const cachedPass = getSessionVaultPass();
    const defaultRepo = dp.githubRepo || "silencestarry1-svg/web-bridge";
    const defaultBranch = dp.githubBranch || "main";
    const defaultToken = dp.githubToken || "";

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:560px">
        <h3 style="margin:0 0 6px">🔐 加密配置并同步到 GitHub (config/vault.enc.json)</h3>
        <p style="margin:0 0 10px;font-size:12px;color:var(--text-secondary);line-height:1.5">
          使用 <strong>PBKDF2-SHA256 (31万次) + AES-256-GCM</strong> 在本地加密 Tailscale AuthKey、SSH 公钥、装机表与蓝图。
          GitHub 仓库仅保存密文，明文口令与密钥<strong>绝不落盘、绝不上传</strong>。
        </p>

        <div class="wb-form-row">
          <label>加密主口令 * ${cachedPass ? `<span class="badge badge-green">已自动带入本次解锁口令</span>` : ""}</label>
          <div style="display:flex;gap:6px">
            <input type="password" id="vs-pass" value="${escapeHtml(cachedPass)}" autocomplete="off" placeholder="至少 4 位（解锁后会自动记住在本次会话内存中）" style="flex:1" />
            <button type="button" class="btn btn-ghost btn-xs" id="vs-pass-eye">👁 显示</button>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 120px;gap:8px">
          <div class="wb-form-row">
            <label>GitHub 仓库 (owner/repo)</label>
            <input type="text" id="vs-repo" value="${escapeHtml(defaultRepo)}" spellcheck="false" placeholder="silencestarry1-svg/web-bridge" />
          </div>
          <div class="wb-form-row">
            <label>分支</label>
            <input type="text" id="vs-branch" value="${escapeHtml(defaultBranch)}" spellcheck="false" placeholder="main" />
          </div>
        </div>

        <div class="wb-form-row">
          <label>GitHub Token / PAT（远程云沙箱直推必填；本机 Git 仓库可留空自动 git push）</label>
          <div style="display:flex;gap:6px">
            <input type="password" id="vs-gh-token" value="${escapeHtml(defaultToken)}" autocomplete="off" spellcheck="false" placeholder="github_pat_... 或 ghp_...（Fine-grained PAT 仅需本仓库 Contents 读写）" style="flex:1" />
            <button type="button" class="btn btn-ghost btn-xs" id="vs-tok-eye">👁 显示</button>
          </div>
          <label style="display:inline-flex;align-items:center;gap:6px;margin-top:6px;font-size:11.5px;color:var(--text-secondary);cursor:pointer">
            <input type="checkbox" id="vs-save-tok" checked />
            将此 GitHub Token 一并加密存入 vault.enc.json（下次新沙箱输入主口令解锁即自动带出，1 键同步免重填）
          </label>
        </div>

        <div id="vs-status" style="font-size:12px;margin:8px 0;min-height:18px;line-height:1.5"></div>

        <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:10px">
          <button type="button" class="btn btn-secondary btn-sm" id="vs-copy-btn">📋 仅加密并复制 JSON</button>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-ghost btn-sm" id="vs-close">关闭</button>
            <button type="button" class="btn btn-primary btn-sm" id="vs-sync-btn">☁️ 加密并一键同步到 GitHub</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    backdrop.querySelector("#vs-close").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };

    const passEl = backdrop.querySelector("#vs-pass");
    const tokEl = backdrop.querySelector("#vs-gh-token");
    const repoEl = backdrop.querySelector("#vs-repo");
    const branchEl = backdrop.querySelector("#vs-branch");
    const saveTokEl = backdrop.querySelector("#vs-save-tok");
    const statusEl = backdrop.querySelector("#vs-status");
    const syncBtn = backdrop.querySelector("#vs-sync-btn");
    const copyBtn = backdrop.querySelector("#vs-copy-btn");

    backdrop.querySelector("#vs-pass-eye").onclick = (e) => {
      passEl.type = passEl.type === "password" ? "text" : "password";
      e.currentTarget.textContent = passEl.type === "password" ? "👁 显示" : "🙈 隐藏";
    };
    backdrop.querySelector("#vs-tok-eye").onclick = (e) => {
      tokEl.type = tokEl.type === "password" ? "text" : "password";
      e.currentTarget.textContent = tokEl.type === "password" ? "👁 显示" : "🙈 隐藏";
    };

    const setBusy = (busy, msg = "", color = "var(--text-secondary)") => {
      syncBtn.disabled = busy;
      copyBtn.disabled = busy;
      if (msg) {
        statusEl.style.color = color;
        statusEl.innerHTML = msg;
      }
    };

    const buildAndEncrypt = async () => {
      const pass = passEl.value;
      if (!pass || pass.length < 4) {
        throw new Error("请输入至少 4 位的加密主口令");
      }
      const repo = repoEl.value.trim() || "silencestarry1-svg/web-bridge";
      const branch = branchEl.value.trim() || "main";
      const ghToken = tokEl.value.trim();
      const includeTok = Boolean(saveTokEl.checked);

      store.updateDeployProfile(
        {
          githubRepo: repo,
          githubBranch: branch,
          ...(includeTok && ghToken ? { githubToken: ghToken } : {})
        },
        false
      );
      setSessionVaultPass(pass);

      const cur = store.getState();
      const plainData = buildVaultDataFromState(cur, {
        includeGithubToken: includeTok,
        githubToken: ghToken,
        githubRepo: repo,
        githubBranch: branch
      });
      const encObj = await encryptVaultPayload(plainData, pass);
      return { encObj, repo, branch, ghToken };
    };

    copyBtn.onclick = async () => {
      setBusy(true, "⏳ 正在本地执行 PBKDF2 + AES-256-GCM 加密...");
      await new Promise((r) => setTimeout(r, 20));
      try {
        const { encObj } = await buildAndEncrypt();
        const txt = JSON.stringify(encObj, null, 2) + "\n";
        const ok = await copyTextSafe(txt);
        if (typeof onVaultUpdated === "function") onVaultUpdated(encObj);
        if (onShowOutputInTerminal) {
          onShowOutputInTerminal("已生成 AES-256-GCM 密文 config/vault.enc.json", txt);
        }
        setBusy(false, ok ? "✅ 密文 JSON 已复制到剪贴板，并同步输出在右侧终端" : "✅ 密文已输出到右侧终端，请手动复制", "#047857");
      } catch (err) {
        setBusy(false, "❌ " + escapeHtml(err.message), "#b91c1c");
      }
    };

    syncBtn.onclick = async () => {
      setBusy(true, "⏳ 正在本地 AES-256-GCM 加密并推送 config/vault.enc.json 到 GitHub...");
      await new Promise((r) => setTimeout(r, 20));
      try {
        const { encObj, repo, branch, ghToken } = await buildAndEncrypt();
        let res;
        const cur = store.getState();
        if (cur.agentHealth && cur.agentHealth.online) {
          res = await agentPost(cur.agentBaseUrl, cur.agentToken, "/api/vault/sync-github", {
            vaultObj: encObj,
            githubToken: ghToken,
            repo,
            branch
          });
        } else {
          res = await syncVaultDirectlyToGithubApi({
            vaultObj: encObj,
            githubToken: ghToken,
            repo,
            branch
          });
        }
        if (typeof onVaultUpdated === "function") onVaultUpdated(encObj);
        vaultUnlocked = true;
        const shaShort = res && res.commitSha ? String(res.commitSha).slice(0, 8) : "";
        const linkHtml =
          res && res.htmlUrl
            ? ` · <a href="${escapeHtml(res.htmlUrl)}" target="_blank" rel="noopener" style="color:#1d4ed8;text-decoration:underline">查看提交 ${escapeHtml(shaShort || "GitHub")} ↗</a>`
            : "";
        const via = res && res.method === "git-push" ? "本地 Git Push" : "GitHub API";
        setBusy(false, `✅ 同步成功（${via}）！密文已写入本机与 GitHub 仓库${linkHtml}`, "#047857");
        showToast(`☁️ 密文 vault.enc.json 已同步到 GitHub (${shaShort || via})`, 4200);
        render();
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        setBusy(false, "❌ " + escapeHtml(msg), "#b91c1c");
        if (msg.includes("Token") || msg.includes("PAT")) {
          tokEl.focus();
        }
      }
    };

    if (!cachedPass) passEl.focus();
  }

  function renderVaultBarHtml(state) {
    const vaultObj = typeof getVaultObject === "function" ? getVaultObject() : null;
    const hasVault = Boolean(vaultObj && vaultObj.format === "web-bridge-vault-v1");
    const hasKey = Boolean(state.deployProfile && String(state.deployProfile.tsAuthKey || "").trim());
    const hasSessPass = Boolean(getSessionVaultPass());
    const hasPrivKey = Boolean(getSessionSshClientKey().privateKey);

    if (hasPrivKey || (vaultUnlocked && !hasVault)) {
      return `
        <div class="ign-watch-bar" style="background:#ecfdf5;border-color:#6ee7b7;color:#065f46;margin-bottom:10px">
          <span>🔓 <strong>密文保险箱已完整解锁</strong>（Tailscale AuthKey、flyjp 专用私钥、SSH 公钥与装机蓝图已就绪${hasSessPass ? " · 本次会话口令已缓存" : ""}）</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-success btn-xs" id="wos-vault-sync-gh">☁️ 加密并同步到 GitHub</button>
            <button type="button" class="btn btn-ghost btn-xs" id="wos-vault-relock">🔐 锁定 / 换口令</button>
          </div>
        </div>
      `;
    }
    if (hasKey && hasVault && !hasPrivKey) {
      return `
        <div class="ign-watch-bar" style="background:#fffbeb;border-color:#fcd34d;color:#92400e;margin-bottom:10px">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;width:100%">
            <span style="font-weight:700;white-space:nowrap">🔑 基础配置已载入 · 需输入口令载入 flyjp 专用私钥</span>
            <input
              type="password"
              id="wos-vault-pass"
              value="${escapeHtml(vaultPassDraft)}"
              placeholder="输入主口令载入加密私钥（反向隧道 / 日志 SSH 推送需要）..."
              autocomplete="off"
              style="flex:1;min-width:190px;height:30px;padding:0 10px;border:1px solid #f59e0b;border-radius:6px;background:#fff;font-size:12.5px"
            />
            <button type="button" class="btn btn-primary btn-xs" id="wos-vault-unlock" ${vaultBusy ? "disabled" : ""}>
              ${vaultBusy ? "⏳ 解密中..." : "🔓 解密载入私钥"}
            </button>
            <button type="button" class="btn btn-success btn-xs" id="wos-vault-sync-gh" title="用主口令加密当前配置并推送到 GitHub">☁️ 加密同步</button>
            <button type="button" class="btn btn-ghost btn-xs" id="wos-vault-relock">🔐 清空</button>
          </div>
        </div>
      `;
    }
    if (hasKey && !hasVault) {
      return `
        <div class="ign-watch-bar" style="background:#ecfdf5;border-color:#6ee7b7;color:#065f46;margin-bottom:10px">
          <span>🔓 <strong>基础凭据已载入</strong>（Tailscale AuthKey、SSH 公钥与装机蓝图已就绪）</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-success btn-xs" id="wos-vault-sync-gh">☁️ 加密并同步到 GitHub</button>
            <button type="button" class="btn btn-ghost btn-xs" id="wos-vault-relock">🔐 清空凭据</button>
          </div>
        </div>
      `;
    }
    if (!hasVault) {
      return `
        <div class="ign-watch-bar" style="background:#eef2ff;border-color:#a5b4fc;color:#312e81;margin-bottom:10px">
          <span>🔐 <strong>密文保险箱 (AES-256-GCM)</strong>：可将 Tailscale Key、SSH 公钥与装机配置加密同步至 GitHub</span>
          <button type="button" class="btn btn-primary btn-xs" id="wos-vault-sync-gh">☁️ 创建并同步到 GitHub</button>
        </div>
      `;
    }
    return `
      <div class="ign-watch-bar" style="background:#eef2ff;border-color:#a5b4fc;color:#312e81;margin-bottom:10px">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;width:100%">
          <span style="font-weight:700;white-space:nowrap">🔐 密文保险箱 (AES-256-GCM)</span>
          <input
            type="password"
            id="wos-vault-pass"
            value="${escapeHtml(vaultPassDraft)}"
            placeholder="输入主口令自动填入 Tailscale AuthKey、flyjp 私钥与蓝图..."
            autocomplete="off"
            style="flex:1;min-width:190px;height:30px;padding:0 10px;border:1px solid #818cf8;border-radius:6px;background:#fff;font-size:12.5px"
          />
          <button type="button" class="btn btn-secondary btn-xs" id="wos-vault-unlock" ${vaultBusy ? "disabled" : ""}>
            ${vaultBusy ? "⏳ 解密中..." : "🔓 解锁配置"}
          </button>
          <button type="button" class="btn btn-primary btn-xs" id="wos-vault-unlock-ignite" ${vaultBusy ? "disabled" : ""}>
            🚀 解锁并立即点火
          </button>
          <button type="button" class="btn btn-ghost btn-xs" id="wos-vault-sync-gh" title="用主口令加密当前配置并推送到 GitHub">☁️ 加密同步</button>
        </div>
      </div>
    `;
  }

  async function unlockVaultWithPass(pass, { igniteNow = false, silentToast = false } = {}) {
    const vaultObj = typeof getVaultObject === "function" ? getVaultObject() : null;
    if (!vaultObj || vaultObj.format !== "web-bridge-vault-v1") {
      throw new Error("未加载到 config/vault.enc.json 密文保险箱");
    }
    if (!pass) {
      throw new Error("请输入密文保险箱主口令");
    }
    const decrypted = await decryptVaultPayload(vaultObj, pass);
    setSessionVaultPass(pass);
    vaultPassDraft = "";
    vaultUnlocked = true;
    if (typeof onVaultUnlocked === "function") {
      await onVaultUnlocked(decrypted, { igniteNow });
    }
    if (!silentToast) {
      const hasPriv = Boolean(getSessionSshClientKey().privateKey);
      showToast(
        hasPriv
          ? "🔓 解密成功！Tailscale AuthKey、flyjp 专用私钥与装机蓝图已载入"
          : "🔓 解密成功！Tailscale AuthKey 与点火蓝图已自动载入",
        3600
      );
    }
    return decrypted;
  }

  function openQuickVaultUnlockModal({ title = "🔓 输入保险箱主口令", subtitle = "", actionLabel = "🔓 解锁并继续", onUnlocked }) {
    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:440px">
        <h3 style="margin:0 0 6px">${escapeHtml(title)}</h3>
        ${subtitle ? `<p style="margin:0 0 10px;font-size:12px;color:var(--text-secondary);line-height:1.5">${escapeHtml(subtitle)}</p>` : ""}
        <div class="wb-form-row">
          <label>密文保险箱主口令 *</label>
          <input type="password" id="qvu-pass" value="${escapeHtml(vaultPassDraft)}" autocomplete="off" placeholder="输入主口令（回车直接执行）..." style="width:100%" />
        </div>
        <div id="qvu-err" style="font-size:12px;color:#b91c1c;min-height:18px;margin-top:4px"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
          <button type="button" class="btn btn-ghost btn-sm" id="qvu-cancel">取消</button>
          <button type="button" class="btn btn-primary btn-sm" id="qvu-submit">${escapeHtml(actionLabel)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const passEl = backdrop.querySelector("#qvu-pass");
    const errEl = backdrop.querySelector("#qvu-err");
    const subBtn = backdrop.querySelector("#qvu-submit");
    const close = () => backdrop.remove();
    backdrop.querySelector("#qvu-cancel").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };
    const submit = async () => {
      const pass = passEl.value;
      if (!pass) {
        errEl.textContent = "请输入主口令";
        passEl.focus();
        return;
      }
      subBtn.disabled = true;
      subBtn.textContent = "⏳ 解密中...";
      errEl.textContent = "";
      await new Promise((r) => setTimeout(r, 20));
      try {
        await unlockVaultWithPass(pass, { igniteNow: false, silentToast: true });
        close();
        render();
        if (typeof onUnlocked === "function") {
          await onUnlocked();
        }
      } catch (err) {
        subBtn.disabled = false;
        subBtn.textContent = actionLabel;
        errEl.textContent = "❌ " + (err && err.message ? err.message : String(err));
        passEl.focus();
        passEl.select();
      }
    };
    subBtn.onclick = submit;
    passEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    setTimeout(() => passEl.focus(), 20);
  }

  function bindVaultEvents() {
    const syncGhBtn = container.querySelector("#wos-vault-sync-gh");
    if (syncGhBtn) {
      syncGhBtn.onclick = () => openVaultSyncModal();
    }
    const relockBtn = container.querySelector("#wos-vault-relock");
    if (relockBtn) {
      relockBtn.onclick = () => {
        vaultUnlocked = false;
        vaultPassDraft = "";
        clearSessionVaultPass();
        store.updateDeployProfile({ tsAuthKey: "", githubToken: "", mcloudCookie: "", frpToken: "" }, true);
        render();
      };
    }
    const passInput = container.querySelector("#wos-vault-pass");
    const unlockBtn = container.querySelector("#wos-vault-unlock");
    const unlockIgnBtn = container.querySelector("#wos-vault-unlock-ignite");
    if (!passInput) return;

    passInput.addEventListener("input", () => {
      vaultPassDraft = passInput.value;
    });

    const doUnlock = async (igniteNow) => {
      const pass = passInput.value;
      if (!pass) {
        showToast("请输入密文保险箱主口令");
        passInput.focus();
        return;
      }
      vaultBusy = true;
      render();
      await new Promise((r) => setTimeout(r, 20));
      try {
        await unlockVaultWithPass(pass, { igniteNow });
        vaultBusy = false;
        render();
      } catch (err) {
        vaultBusy = false;
        showToast("❌ " + err.message, 3800);
        render();
      }
    };

    if (unlockBtn) unlockBtn.onclick = () => doUnlock(false);
    if (unlockIgnBtn) unlockIgnBtn.onclick = () => doUnlock(true);
    passInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        doUnlock(Boolean(e.shiftKey));
      }
    });
  }

  function renderBlueprintHtml(state) {
    const ic = { ...DEFAULT_IGNITION_CONFIG, ...(state.ignitionConfig || {}) };
    const dp = state.deployProfile || {};
    const catalog = (typeof getSoftwareCatalog === "function" ? getSoftwareCatalog() : null) || { items: [] };
    const swItems = (catalog.items || []).filter((it) => it.id !== "tailscale" && it.id !== "openssh" && Boolean(it.scoop));
    const selSet = new Set(state.selectedSoftwareIds || []);
    const cmds = buildUniversalMiniCommands({
      baseRoot: state.runtime && state.runtime.baseRoot,
      port: deployPort,
      token: state.agentToken,
      autoIgnite: true,
      embedProfile: embedProfileInMini,
      state
    });
    const activeTab = embedProfileInMini ? "psHa" : miniCmdTab;
    const miniCmd = cmds[activeTab] || cmds.psShort;

    return `
      <div class="ign-blueprint" id="wos-blueprint-box">
        <div style="font-size:12px;font-weight:700;color:var(--text-primary);margin-bottom:8px">
          ⚙️ 多级自动点火蓝图（配置一次，支持同步三端 / 编码进专属链接 / 嵌入 Mini 命令）
        </div>

        <div class="ign-toggle-grid">
          <label class="ign-chk"><input type="checkbox" data-ic="enableKernel" ${ic.enableKernel ? "checked" : ""} /> Stage 1 · 内核 & wb CLI & 防火墙</label>
          <label class="ign-chk"><input type="checkbox" data-ic="enableSoftware" ${ic.enableSoftware ? "checked" : ""} /> Stage 2 · Scoop 镜像与软件装机</label>
          <label class="ign-chk"><input type="checkbox" data-ic="enableSshd" ${ic.enableSshd ? "checked" : ""} /> Stage 3 · SSHD + 双写公钥 + config</label>
          <label class="ign-chk"><input type="checkbox" data-ic="enableReverseTunnel" ${ic.enableReverseTunnel ? "checked" : ""} /> 可选 · 点火后自动建立 SSH 反向隧道 (flyjp · 连上即删私钥)</label>
          <label class="ign-chk"><input type="checkbox" data-ic="enableWebos" ${ic.enableWebos ? "checked" : ""} /> Stage 4 · 插件热加载 & 沙箱体检</label>
          <label class="ign-chk"><input type="checkbox" data-ic="runSandboxCheck" ${ic.runSandboxCheck ? "checked" : ""} /> 可选 · 点火收官再执行一次 Defender uninstall.ps1（:18998 启动已自动跑过）</label>
        </div>

        <div style="margin-top:10px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:5px">
            <span style="font-size:12px;font-weight:600;color:var(--text-secondary)">Scoop 镜像自动装机清单（已选 ${swItems.filter((x) => selSet.has(x.id)).length} 项 · 装完自动写环境配置）</span>
            <div style="display:flex;gap:8px;align-items:center">
              <span class="badge badge-blue" style="font-size:11px">🪣 统一 Scoop 镜像源（直链装机 / Tailscale 已移至命令卡片手动按需使用）</span>
              <label style="font-size:11.5px;display:flex;align-items:center;gap:4px;cursor:pointer">
                <input type="checkbox" id="bp-sw-autolaunch" ${state.softwareAutoLaunch !== false ? "checked" : ""} /> 装完启动
              </label>
            </div>
          </div>
          <div class="ign-sw-chips">
            ${swItems
              .map(
                (it) => `
              <button type="button" class="ign-sw-chip ${selSet.has(it.id) ? "selected" : ""}" data-bp-sw="${escapeHtml(it.id)}" title="${escapeHtml(it.configHint || it.description || "")}">
                ${selSet.has(it.id) ? "✓ " : ""}${escapeHtml(it.name)}
              </button>
            `
              )
              .join("")}
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px">
          <div class="param-field">
            <label for="bp-ssh-keys">SSHD 自动授权公钥（每行一条，双写管理员与用户 authorized_keys）</label>
            <textarea id="bp-ssh-keys" rows="3" spellcheck="false" style="font-family:var(--font-mono);font-size:11.5px">${escapeHtml(dp.sshPubKeys || "")}</textarea>
          </div>
          <div class="param-field">
            <label for="bp-ssh-config">客户端 ~/.ssh/config（用于反向隧道 / 跳板机，如 flyjp）</label>
            <textarea id="bp-ssh-config" rows="3" spellcheck="false" style="font-family:var(--font-mono);font-size:11.5px">${escapeHtml(dp.sshConfig || "")}</textarea>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 180px;gap:8px;margin-top:8px">
          <div class="param-field">
            <label for="bp-mcloud-cookie">☁️ 移动云盘 (yun.139.com) 登录 Cookie / Authorization（随主口令加密存入 vault.enc.json；解锁后可在「📁 文件」一键直传云盘）</label>
            <input type="password" id="bp-mcloud-cookie" value="${escapeHtml(dp.mcloudCookie || "")}" placeholder="粘贴 Basic ... 或含 authorization= 的 Cookie（填完点下方加密同步到 GitHub）" autocomplete="off" spellcheck="false" />
          </div>
          <div class="param-field">
            <label for="bp-mcloud-dir">云盘目标目录 ID（默认 /）</label>
            <input type="text" id="bp-mcloud-dir" value="${escapeHtml(dp.mcloudParentDirId || "/")}" placeholder="/" spellcheck="false" />
          </div>
        </div>

        <div style="display:grid;grid-template-columns:180px 95px 1fr;gap:8px;margin-top:8px">
          <div class="param-field">
            <label for="bp-frp-addr">🌐 frps 服务器地址</label>
            <input type="text" id="bp-frp-addr" value="${escapeHtml(dp.frpServerAddr || "20.89.120.152")}" placeholder="20.89.120.152" spellcheck="false" />
          </div>
          <div class="param-field">
            <label for="bp-frp-port">frps 端口</label>
            <input type="number" id="bp-frp-port" value="${escapeHtml(dp.frpServerPort || 7000)}" min="1" max="65535" />
          </div>
          <div class="param-field">
            <label for="bp-frp-token">🔐 frps 认证 Token（加密存入 vault.enc.json，TLS 自动重连转发 18999/18998/2222）</label>
            <input type="password" id="bp-frp-token" value="${escapeHtml(dp.frpToken || "")}" placeholder="解锁保险箱自动载入..." autocomplete="off" spellcheck="false" />
          </div>
        </div>

        <div style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--border-subtle)">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px">
            <span style="font-size:12px;font-weight:600;color:var(--text-secondary)">📦 通用 Stage 1 Mini 点火命令（免 59997 · 任意电脑 / 其他云沙箱通用）</span>
            <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
              <label style="font-size:11.5px;display:flex;align-items:center;gap:4px;cursor:pointer">
                <input type="checkbox" id="bp-embed-mini" ${embedProfileInMini ? "checked" : ""} /> 嵌入自定义配置到命令
              </label>
              <label style="font-size:11.5px;display:flex;align-items:center;gap:4px;cursor:pointer">
                <input type="checkbox" data-ic="autoStartOnHash" ${ic.autoStartOnHash ? "checked" : ""} /> 打开专属链接时自动点火
              </label>
            </div>
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:6px">
            <button type="button" class="ign-sw-chip ${activeTab === "psShort" ? "selected" : ""}" data-mini-tab="psShort">⚡ PowerShell 极简 (${cmds.psShort.length}字)</button>
            <button type="button" class="ign-sw-chip ${activeTab === "cmdShort" ? "selected" : ""}" data-mini-tab="cmdShort">🪟 CMD / Win+R (${cmds.cmdShort.length}字)</button>
            <button type="button" class="ign-sw-chip ${activeTab === "pyShort" ? "selected" : ""}" data-mini-tab="pyShort">🐍 Python 通用 (${cmds.pyShort.length}字)</button>
            <button type="button" class="ign-sw-chip ${activeTab === "psHa" ? "selected" : ""}" data-mini-tab="psHa">🛡️ 三镜像高可用版 (${cmds.psHa.length}字)</button>
          </div>
          <pre class="cmd-preview-code" style="max-height:76px;margin-bottom:8px">${escapeHtml(miniCmd)}</pre>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-primary btn-xs" id="bp-copy-mini">📋 复制当前 Mini 命令 (${miniCmd.length} 字符)</button>
            <button type="button" class="btn btn-secondary btn-xs" id="bp-copy-link">🔗 复制专属点火链接 (#ignite=...)</button>
            <button type="button" class="btn btn-success btn-xs" id="bp-encrypt-vault" title="用主口令将当前蓝图、软件表与 Tailscale AuthKey 加密并直接同步到 GitHub">☁️ 加密并同步到 GitHub (vault.enc.json)</button>
            <span style="font-size:11px;color:var(--text-muted);align-self:center">启动后同时拉起 :18998 守护端口与 :${deployPort} WebOS</span>
          </div>
        </div>
      </div>
    `;
  }

  function bindBlueprintEvents(state) {
    const box = container.querySelector("#wos-blueprint-box");
    if (!box) return;

    box.querySelectorAll("[data-ic]").forEach((el) => {
      el.onchange = () => {
        store.updateIgnitionConfig({ [el.getAttribute("data-ic")]: el.checked });
      };
    });

    const swMode = box.querySelector("#bp-sw-mode");
    if (swMode) {
      swMode.onchange = () => store.setState({ softwareInstallMode: swMode.value });
    }
    const swAuto = box.querySelector("#bp-sw-autolaunch");
    if (swAuto) {
      swAuto.onchange = () => store.setState({ softwareAutoLaunch: swAuto.checked });
    }

    box.querySelectorAll("[data-bp-sw]").forEach((btn) => {
      btn.onclick = () => store.toggleSoftwareSelected(btn.getAttribute("data-bp-sw"));
    });

    const tsKey = box.querySelector("#bp-ts-key");
    if (tsKey) tsKey.oninput = () => store.updateDeployProfile({ tsAuthKey: tsKey.value.trim() }, false);

    const tsHost = box.querySelector("#bp-ts-host");
    if (tsHost) tsHost.oninput = () => store.updateDeployProfile({ tsHostname: tsHost.value.trim() }, false);

    const tsMode = box.querySelector("#bp-ts-mode");
    if (tsMode) tsMode.onchange = () => store.updateIgnitionConfig({ tailscaleMode: tsMode.value });

    const sshKeys = box.querySelector("#bp-ssh-keys");
    if (sshKeys) sshKeys.oninput = () => store.updateDeployProfile({ sshPubKeys: sshKeys.value }, false);

    const sshCfg = box.querySelector("#bp-ssh-config");
    if (sshCfg) sshCfg.oninput = () => store.updateDeployProfile({ sshConfig: sshCfg.value }, false);

    const mcCookie = box.querySelector("#bp-mcloud-cookie");
    if (mcCookie) mcCookie.oninput = () => store.updateDeployProfile({ mcloudCookie: mcCookie.value.trim() }, false);

    const mcDir = box.querySelector("#bp-mcloud-dir");
    if (mcDir) mcDir.oninput = () => store.updateDeployProfile({ mcloudParentDirId: mcDir.value.trim() || "/" }, false);

    const frpAddr = box.querySelector("#bp-frp-addr");
    if (frpAddr) frpAddr.oninput = () => store.updateDeployProfile({ frpServerAddr: frpAddr.value.trim() || "20.89.120.152" }, false);

    const frpPort = box.querySelector("#bp-frp-port");
    if (frpPort) frpPort.oninput = () => store.updateDeployProfile({ frpServerPort: Number(frpPort.value) || 7000 }, false);

    const frpTok = box.querySelector("#bp-frp-token");
    if (frpTok) frpTok.oninput = () => store.updateDeployProfile({ frpToken: frpTok.value.trim() }, false);

    box.querySelectorAll("[data-mini-tab]").forEach((btn) => {
      btn.onclick = () => {
        miniCmdTab = btn.getAttribute("data-mini-tab");
        if (miniCmdTab !== "psHa") embedProfileInMini = false;
        render();
      };
    });

    const embedChk = box.querySelector("#bp-embed-mini");
    if (embedChk) {
      embedChk.onchange = () => {
        embedProfileInMini = embedChk.checked;
        if (embedProfileInMini) miniCmdTab = "psHa";
        render();
      };
    }

    const copyMiniBtn = box.querySelector("#bp-copy-mini");
    if (copyMiniBtn) {
      copyMiniBtn.onclick = async () => {
        const cur = store.getState();
        const cmds = buildUniversalMiniCommands({
          baseRoot: cur.runtime && cur.runtime.baseRoot,
          port: deployPort,
          token: cur.agentToken,
          autoIgnite: true,
          embedProfile: embedProfileInMini,
          state: cur
        });
        const cmd = cmds[embedProfileInMini ? "psHa" : miniCmdTab] || cmds.psShort;
        const ok = await copyTextSafe(cmd);
        if (ok) {
          showToast("📋 已复制 Mini 点火命令！在任意终端粘贴运行一次即可全自动部署 WebOS", 4200);
          if (!cur.agentHealth || !cur.agentHealth.online) {
            if (typeof onStartAutoWatch === "function") onStartAutoWatch({ port: deployPort });
          }
        } else {
          showToast("复制失败，请手动选中命令复制");
        }
      };
    }

    const copyLinkBtn = box.querySelector("#bp-copy-link");
    if (copyLinkBtn) {
      copyLinkBtn.onclick = async () => {
        const cur = store.getState();
        const url = buildPortableIgnitionUrl(cur);
        const ok = await copyTextSafe(url);
        showToast(ok ? "🔗 已复制带蓝图的专属点火链接（#ignite=... 仅客户端本地解析）" : "复制失败", 4000);
      };
    }

    const encVaultBtn = box.querySelector("#bp-encrypt-vault");
    if (encVaultBtn) {
      encVaultBtn.onclick = () => openVaultSyncModal();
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
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };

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

  function renderOfflineLaunchpad(s) {
    const watch = (typeof getAutoWatchState === "function" ? getAutoWatchState() : null) || { watching: false, attempts: 0 };
    const keeper = (typeof getKeeperState === "function" ? getKeeperState() : null) || { online: false, baseUrl: "", info: null };
    const bootPolicy = (typeof getAutoBootPolicy === "function" ? getAutoBootPolicy() : null) || {
      repoEnabled: true,
      userEnabled: s.autoBootOn59997 !== false,
      effectiveEnabled: s.autoBootOn59997 !== false,
      keeperPort: 18998,
      webosPort: 18999
    };
    const tmOnline = Boolean(s.tmHealth && s.tmHealth.online);
    const isBusy = Boolean(s.runningTask);
    const keeperDeploying = Boolean(keeper.online && keeper.info && keeper.info.opInProgress);
    const ic = { ...DEFAULT_IGNITION_CONFIG, ...(s.ignitionConfig || {}) };
    const enabledList = [
      ic.enableKernel ? `守护 :${bootPolicy.keeperPort} → 内核 :${deployPort}` : null,
      ic.enableTailscale ? "Tailscale (终端无交互)" : null,
      ic.enableSshd ? "直链 OpenSSH (:22)" : null,
      ic.enableSoftware ? `常用软件 (${(s.selectedSoftwareIds || []).filter((x) => x !== "tailscale" && x !== "openssh").length} 项)` : null,
      ic.enableWebos ? "Stage 3 插件 & 体检" : null
    ].filter(Boolean);

    container.innerHTML = `
      <div class="tm-layout">
        ${
          keeper.online
            ? `<div class="ign-handoff-banner" style="background:${keeperDeploying ? "#eff6ff" : "#fffbeb"};border-color:${keeperDeploying ? "#93c5fd" : "#fcd34d"};color:${keeperDeploying ? "#1e3a8a" : "#92400e"}">
                 <div>
                   <strong>🛡️ Stage 1 守护端口 Keeper (${escapeHtml(keeper.baseUrl)}) 已在线${keeperDeploying ? ` · ⏳ 正在部署 :${deployPort} (${escapeHtml(keeper.info.opPhase || "running")})` : "！"}</strong>
                   <span style="margin-left:6px">${keeperDeploying ? "59997 已退役，完整 WebOS 部署日志正实时输出在右侧终端，上线后自动无缝切换。" : `主 WebOS (:${deployPort}) 当前离线，可直接经守护端口拉起、重装或回滚，无需 59997。`}</span>
                 </div>
                 <div style="display:flex;gap:6px;flex-wrap:wrap">
                   <button type="button" class="btn btn-success btn-xs" id="wos-k-restart" ${keeperDeploying ? "disabled" : ""}>🔄 拉起 WebOS</button>
                   ${keeper.info && keeper.info.hasPrevBackup ? `<button type="button" class="btn btn-secondary btn-xs" id="wos-k-rollback" ${keeperDeploying ? "disabled" : ""}>⏪ 回滚上一版</button>` : ""}
                   <button type="button" class="btn btn-primary btn-xs" id="wos-k-upgrade" ${keeperDeploying ? "disabled" : ""}>⚡ 原子重装最新</button>
                   <a class="btn btn-ghost btn-xs" href="${escapeHtml(keeper.baseUrl)}/" target="_blank" rel="noopener">↗ 救援台</a>
                 </div>
               </div>`
            : ""
        }
        <div class="surface-card ign-hero-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <div>
              <h3 style="margin:0">🚀 多级火箭两段式全自动点火台（Stage 0 → :18998 守护 → :${deployPort} 完整 WebOS）</h3>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:3px">
                进页先检 <code>:${bootPolicy.keeperPort}</code>，无守护且检测到 <code>59997</code> 时<strong>自动免点击拉起至 :${deployPort}</strong>；无 59997 环境贴一条 Mini 命令同样秒启：<strong>${escapeHtml(enabledList.join(" → "))}</strong>
              </div>
            </div>
            <span class="badge ${keeper.online ? "badge-green" : tmOnline ? "badge-green" : "badge-blue"}">${
              keeper.online
                ? `🛡️ :${bootPolicy.keeperPort} 守护在线 · 59997 已退役`
                : tmOnline
                ? "🟢 59997 在线 · 自动两段点火就绪"
                : "🌐 通用模式 · 免 59997"
            }</span>
          </div>

          <div class="rocket-stages" style="margin-bottom:12px">
            <div class="rocket-stage active">
              <strong>Stage 0 · 固定入口</strong>
              <div style="font-size:11px;color:var(--text-secondary);margin-top:3px">当前浏览器已就绪</div>
            </div>
            <div class="rocket-stage ${keeper.online ? "active" : watch.watching || isBusy ? "ready" : "standby"}">
              <strong>Stage 1 · :${bootPolicy.keeperPort} 迷你守护</strong>
              <div style="font-size:11px;color:var(--text-secondary);margin-top:3px">${keeper.online ? `✅ 已在线 (v${escapeHtml((keeper.info && keeper.info.version) || "4.5")})` : watch.watching || isBusy ? "⏳ 正在拉起 wb_keeper.py..." : "仅下 1 个 22KB 文件秒启"}</div>
            </div>
            <div class="rocket-stage ${keeperDeploying ? "ready" : "standby"}">
              <strong>Stage 2 · :${deployPort} 完整 WebOS</strong>
              <div style="font-size:11px;color:var(--text-secondary);margin-top:3px">${keeperDeploying ? `⏳ ${escapeHtml((keeper.info && keeper.info.opPhase) || "正在拉取并启动...")}` : `由 :${bootPolicy.keeperPort} 原子拉起与守护`}</div>
            </div>
            <div class="rocket-stage standby">
              <strong>Stage 3 · 全栈环境就绪</strong>
              <div style="font-size:11px;color:var(--text-secondary);margin-top:3px">Tailscale + 直链 OpenSSH + 装机</div>
            </div>
          </div>

          ${renderVaultBarHtml(s)}

          <!-- Auto-Boot Policy Bar (Default ON when 59997 exists; local toggle + GitHub remote kill-switch) -->
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:7px 10px;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-subtle);margin-bottom:10px;font-size:12px">
            ${
              !bootPolicy.repoEnabled
                ? `<span style="color:#92400e">🔒 <strong>进页自动经 59997 点火已被 GitHub 配置远程关闭</strong>（如需重新开启，请改仓库 <code>config/endpoints.json</code> 中 <code>autoBoot.enabled: true</code>）</span>`
                : `<label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:600">
                     <input type="checkbox" id="wos-autoboot-toggle" ${bootPolicy.userEnabled ? "checked" : ""} />
                     ⚡ 进网页检测无 :${bootPolicy.keeperPort} 且存在 59997 时自动点火至 :${deployPort}（默认开启，可随时关闭）
                   </label>
                   <span style="font-size:11px;color:var(--text-muted)">远程开关：GitHub <code>config/endpoints.json</code> → <code>autoBoot.enabled</code></span>`
            }
          </div>

          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
            <button type="button" class="btn ${tmOnline || keeper.online ? "btn-primary" : "btn-secondary"}" id="wos-ign-oneclick" ${isBusy ? "disabled" : ""}>
              ${
                isBusy
                  ? "⏳ 正在拉起 Stage 1 守护..."
                  : keeper.online
                  ? `🚀 由 :${bootPolicy.keeperPort} 拉起 :${deployPort} 并继续全栈点火`
                  : `🚀 经 59997 两段点火 (:${bootPolicy.keeperPort} → :${deployPort} → 全栈)`
              }
            </button>
            <button type="button" class="btn ${tmOnline || keeper.online ? "btn-success" : "btn-primary"}" id="wos-ign-copy-watch">
              📋 复制极简 Mini 命令并等待接管（通用 · 免 59997）
            </button>
            <button type="button" class="btn btn-ghost btn-sm" id="wos-goto-tm-raw">🔧 59997 终端</button>
          </div>

          ${
            watch.watching
              ? `<div class="ign-watch-bar">
                   <span>📡 <strong>自动接管监听中</strong>（第 <span id="wos-watch-attempts">${watch.attempts}</span> 次探测 :${bootPolicy.keeperPort} 守护 / :${deployPort} WebOS）— ${
                     keeper.online ? `守护端口已在线，正等待 :${deployPort} 就绪并无缝切换！` : "正等待 Stage 1 守护上线并拉起完整 WebOS..."
                   }${watch.pendingIgnite ? " · 🔥 已排队接续全栈点火" : ""}</span>
                   <button type="button" class="btn btn-ghost btn-xs" id="wos-stop-watch">停止监听</button>
                 </div>`
              : ""
          }

          ${renderBlueprintHtml(s)}
        </div>
      </div>
    `;

    const abToggle = container.querySelector("#wos-autoboot-toggle");
    if (abToggle) {
      abToggle.onchange = () => {
        store.setState({ autoBootOn59997: abToggle.checked });
        showToast(abToggle.checked ? "✅ 已开启：检测到 59997 且无 :18998 时自动点火至 :18999" : "⏹ 已手动关闭进页 59997 自动点火");
      };
    }

    const kRest = container.querySelector("#wos-k-restart");
    if (kRest && onKeeperAction) kRest.onclick = () => onKeeperAction("restart");
    const kRb = container.querySelector("#wos-k-rollback");
    if (kRb && onKeeperAction) kRb.onclick = () => onKeeperAction("rollback");
    const kUpg = container.querySelector("#wos-k-upgrade");
    if (kUpg && onKeeperAction) kUpg.onclick = () => onKeeperAction("upgrade");

    container.querySelector("#wos-ign-oneclick").onclick = () => {
      if (typeof onOneClickIgnite === "function") {
        onOneClickIgnite({ port: deployPort, token: s.agentToken, tmBaseUrl: s.tmBaseUrl });
      }
    };

    container.querySelector("#wos-ign-copy-watch").onclick = async () => {
      const cur = store.getState();
      const cmds = buildUniversalMiniCommands({
        baseRoot: cur.runtime && cur.runtime.baseRoot,
        port: deployPort,
        token: cur.agentToken,
        autoIgnite: true,
        embedProfile: embedProfileInMini,
        state: cur
      });
      const cmd = cmds[embedProfileInMini ? "psHa" : miniCmdTab] || cmds.psShort;
      const ok = await copyTextSafe(cmd);
      if (ok) {
        showToast("📋 极简 Mini 点火命令已复制！正在自动等待本机 :18999 上线接管...", 4200);
      } else {
        showToast("自动复制受限，请直接复制下方框内命令；已开启自动等待接管", 4200);
      }
      if (typeof onStartAutoWatch === "function") onStartAutoWatch({ port: deployPort });
    };

    const stopWatchBtn = container.querySelector("#wos-stop-watch");
    if (stopWatchBtn) {
      stopWatchBtn.onclick = () => onStopAutoWatch && onStopAutoWatch();
    }
    container.querySelector("#wos-goto-tm-raw").onclick = () => store.setState({ activeNav: "tm" });

    bindVaultEvents();
    bindBlueprintEvents(s);
  }

  function render() {
    // Preserve #wos-vault-pass focus & cursor across async background state updates (e.g. :18998 -> :18999 handover)
    const activeEl = document.activeElement;
    const wasVaultFocused = Boolean(activeEl && activeEl.id === "wos-vault-pass");
    const selStart = wasVaultFocused ? activeEl.selectionStart : null;
    const selEnd = wasVaultFocused ? activeEl.selectionEnd : null;
    if (wasVaultFocused) {
      vaultPassDraft = activeEl.value;
    }

    const restoreVaultFocus = () => {
      if (!wasVaultFocused) return;
      const ni = container.querySelector("#wos-vault-pass");
      if (ni) {
        ni.focus();
        try {
          if (selStart !== null && selEnd !== null) ni.setSelectionRange(selStart, selEnd);
        } catch (_) {}
      }
    };

    const s = store.getState();
    const online = Boolean(s.agentHealth && s.agentHealth.online);

    if (!online) {
      closeIgnitionStream();
      renderOfflineLaunchpad(s);
      restoreVaultFocus();
      return;
    }

    if (!loadedOnce && !loading) {
      refreshAll();
      return;
    }

    const stages = (metrics && metrics.rocketStages) || [
      { stage: 0, name: "浏览器助推壳", status: "ready", detail: "单浏览器入口" },
      { stage: 1, name: "迷你引导器", status: "ready", detail: "WMI 脱离拉起" },
      { stage: 2, name: "本地 WebOS 内核", status: "active", detail: `v${(s.agentHealth.info && s.agentHealth.info.version) || "4.1"}` },
      { stage: 3, name: "可扩展运行时", status: "standby", detail: "插件与托管服务" }
    ];
    const mem = (metrics && metrics.memory) || { usedGb: 0, totalGb: 0, percent: 0 };
    const drives = (metrics && metrics.drives) || [];
    const counts = (metrics && metrics.counts) || { jobsRunning: 0, servicesRunning: 0, pluginsLoaded: 0 };

    const ign = ignition || {
      status: "idle",
      running: false,
      progressPct: 0,
      durationMs: 0,
      stages: [
        { id: "kernel", title: "Stage 1 · 内核与 CLI 就绪", status: "pending", detail: "待命", durationMs: 0, meta: {} },
        { id: "tailscale", title: "Stage 2A · Tailscale 组网", status: "pending", detail: "待命", durationMs: 0, meta: {} },
        { id: "sshd", title: "Stage 2B · SSHD 与公钥授权", status: "pending", detail: "待命", durationMs: 0, meta: {} },
        { id: "software", title: "Stage 2C · 常用软件并发装机", status: "pending", detail: "待命", durationMs: 0, meta: {} },
        { id: "webos", title: "Stage 3 · 扩展插件与稳态体检", status: "pending", detail: "待命", durationMs: 0, meta: {} }
      ],
      summary: {}
    };
    const ignBadge = stageBadge(ign.status === "idle" ? "pending" : ign.status);
    const hasRetryable = (ign.stages || []).some((st) => ["failed", "action_required", "partial", "cancelled"].includes(st.status));
    const sum = ign.summary || {};
    const listenPort = (metrics && metrics.listenPort) || deployPort;
    const keeperPort = (s.agentHealth && s.agentHealth.info && s.agentHealth.info.keeperPort) || 18998;
    const keeper = (typeof getKeeperState === "function" ? getKeeperState() : null) || { online: false, baseUrl: deriveKeeperUrl(s.agentBaseUrl, keeperPort), info: null };
    const keeperUrl = keeper.baseUrl || deriveKeeperUrl(s.agentBaseUrl, keeperPort);
    const pcUrl = sum.pcUrl || `http://127.0.0.1:${listenPort}/`;
    const mumuUrl = sum.mumuUrl || `http://10.0.2.2:${listenPort}/`;

    container.innerHTML = `
      <div class="tm-layout">
        ${
          !(s.runtime && s.runtime.isSelfHosted)
            ? `<div class="ign-handoff-banner">
                 <div>
                   <strong>🏠 本地 WebOS 内核 (:${listenPort}) 已在线！</strong>
                   <span style="margin-left:6px">建议切换至本地同源地址运行，彻底脱离外网 CDN/短链，断网也能稳态使用。</span>
                 </div>
                 <div style="display:flex;gap:6px;flex-wrap:wrap">
                   <a class="btn btn-success btn-xs" href="${escapeHtml(pcUrl)}">💻 切至本地 ${escapeHtml(pcUrl)}</a>
                   <a class="btn btn-primary btn-xs" href="${escapeHtml(mumuUrl)}" target="_blank" rel="noopener">📱 MuMu ${escapeHtml(mumuUrl)}</a>
                 </div>
               </div>`
            : ""
        }

        <!-- Auto-Ignition Pipeline Card (Hero) -->
        <div class="surface-card ign-hero-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <h3 style="margin:0">🔥 多级火箭全自动点火流水线</h3>
                <span class="badge ${ignBadge.cls}">${ign.status === "idle" ? "⚪ 待点火" : ignBadge.text}</span>
                ${ign.durationMs ? `<span style="font-size:11.5px;color:var(--text-muted);font-family:var(--font-mono)">${(ign.durationMs / 1000).toFixed(1)}s · ${ign.progressPct || 0}%</span>` : ""}
              </div>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                后端自主编排执行（刷新页面 / 切换同源地址 / 换 MuMu 或 Tailscale 不中断），自动完成 Tailscale、SSHD、常用软件与插件加载
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${
                ign.running
                  ? `<button type="button" class="btn btn-danger btn-xs" id="wos-ign-stop">⏹ 中止点火</button>`
                  : `<button type="button" class="btn btn-primary btn-xs" id="wos-ign-start">🚀 一键全自动点火</button>`
              }
              ${
                !ign.running && hasRetryable
                  ? `<button type="button" class="btn btn-secondary btn-xs" id="wos-ign-retry-all">🔄 仅重试未完成项</button>`
                  : ""
              }
              <button type="button" class="btn ${sshTunnel && sshTunnel.running ? "btn-success" : "btn-secondary"} btn-xs" id="wos-ssh-tunnel" ${tunnelBusy ? "disabled" : ""} title="使用保险箱加密私钥临时握手建立 flyjp 反向隧道 (R:18999/18998/2222)，连上后立即覆写销毁本机私钥">
                ${tunnelBusy ? "⏳ 隧道握手中..." : sshTunnel && sshTunnel.running ? "🟢 反向隧道在线 · 断开" : "🚇 反向隧道 (flyjp)"}
              </button>
              <button type="button" class="btn ${frpcState && frpcState.running ? "btn-success" : "btn-secondary"} btn-xs" id="wos-frpc-btn" ${frpcBusy ? "disabled" : ""} title="自动拉取 frpc 并以 TLS + Token 自动重连至 VPS frps (R:18999/18998/2222)">
                ${frpcBusy ? "⏳ frpc 启动中..." : frpcState && frpcState.running ? (frpcState.status === "connected" ? "🟢 frpc 在线 · 断开" : "🟡 frpc 重连中 · 停止") : "🚀 frpc 隧道"}
              </button>
              <button type="button" class="btn btn-secondary btn-xs" id="wos-run-doctor">🩺 沙箱体检</button>
              <button type="button" class="btn btn-ghost btn-xs" id="wos-toggle-bp">${showBlueprint ? "▲ 收起蓝图" : "⚙️ 点火蓝图 & Mini 命令"}</button>
              <button type="button" class="btn btn-ghost btn-xs" id="wos-toggle-ign-log">${showIgnLog ? "▲ 隐藏日志" : "📜 实时日志"}</button>
            </div>
          </div>

          <div class="metric-bar" style="height:8px;margin-bottom:10px">
            <div class="metric-fill" style="width:${ign.running ? Math.max(8, ign.progressPct || 0) : ign.progressPct || 0}%;background:${
              ign.status === "failed" ? "#ef4444" : ign.status === "done" ? "#10b981" : ign.status === "action_required" || ign.status === "partial" ? "#f59e0b" : "#2563eb"
            }"></div>
          </div>

          ${renderVaultBarHtml(s)}

          <!-- 5 Stage Pipeline Cards -->
          <div class="ign-stage-grid">
            ${(ign.stages || [])
              .map((st) => {
                const b = stageBadge(st.status);
                const meta = st.meta || {};
                return `
                <div class="ign-stage-card st-${escapeHtml(st.status)}">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:4px">
                    <strong style="font-size:12px">${escapeHtml(st.title)}</strong>
                    <span class="badge ${b.cls}">${b.text}</span>
                  </div>
                  <div style="font-size:11.5px;color:var(--text-secondary);margin-top:4px;line-height:1.45">${escapeHtml(st.detail || "待命")}</div>
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:4px;margin-top:6px;flex-wrap:wrap">
                    <span style="font-size:10.5px;color:var(--text-muted);font-family:var(--font-mono)">${st.durationMs ? `${(st.durationMs / 1000).toFixed(1)}s` : ""}</span>
                    <div style="display:flex;gap:4px;flex-wrap:wrap">
                      ${
                        meta.authUrl
                          ? `<a class="btn btn-primary btn-xs" href="${escapeHtml(meta.authUrl)}" target="_blank" rel="noopener">🔗 网页授权</a>`
                          : ""
                      }
                      ${
                        !ign.running
                          ? `<button type="button" class="btn btn-ghost btn-xs" data-ign-retry-stage="${escapeHtml(st.id)}" title="单独运行/重试此阶段">↻</button>`
                          : ""
                      }
                    </div>
                  </div>
                </div>
              `;
              })
              .join("")}
          </div>

          ${
            sum.pcUrl || sum.tsUrl || sum.authUrl || sum.doctorScore || (sshTunnel && sshTunnel.running)
              ? `<div class="ign-summary-strip">
                   <a class="btn btn-ghost btn-xs" href="${escapeHtml(pcUrl)}" target="_blank" rel="noopener">💻 本机 ${escapeHtml(pcUrl)}</a>
                   <button type="button" class="btn btn-ghost btn-xs" data-copy-val="${escapeHtml(mumuUrl)}">📱 复制 MuMu 地址</button>
                   ${sum.tsDnsUrl ? `<button type="button" class="btn btn-success btn-xs" data-copy-val="${escapeHtml(sum.tsDnsUrl)}">🌐 ${escapeHtml(sum.tsDnsUrl)}</button>` : ""}
                   ${sum.tsUrl ? `<button type="button" class="btn ${sum.tsDnsUrl ? "btn-ghost" : "btn-success"} btn-xs" data-copy-val="${escapeHtml(sum.tsUrl)}">🌐 ${escapeHtml(sum.tsUrl)}</button>` : ""}
                   ${sum.sshCmd ? `<button type="button" class="btn btn-secondary btn-xs" data-copy-val="${escapeHtml(sum.sshCmd)}">🔐 复制 ${escapeHtml(sum.sshCmd)}</button>` : ""}
                   ${sshTunnel && sshTunnel.running ? `<button type="button" class="btn btn-success btn-xs" data-copy-val="${escapeHtml(sshTunnel.localClientCmd || "")}" title="${escapeHtml(sshTunnel.detail || "")}">🚇 隧道 ${escapeHtml(sshTunnel.host || "flyjp")} 在线 · 复制拉回命令</button>` : ""}
                   ${sum.authUrl ? `<a class="btn btn-primary btn-xs" href="${escapeHtml(sum.authUrl)}" target="_blank" rel="noopener">🔗 完成 Tailscale 登录授权</a>` : ""}
                   ${sum.doctorScore ? `<span class="badge badge-green">🩺 体检 ${escapeHtml(sum.doctorScore)}</span>` : ""}
                 </div>`
              : ""
          }

          ${showBlueprint ? renderBlueprintHtml(s) : ""}

          ${
            showIgnLog
              ? `<div style="margin-top:10px">
                   <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:4px">
                     <span style="font-size:11.5px;font-weight:600;color:var(--text-secondary)">📜 后端点火实时日志（自动持久化至 ~/.web-bridge/ignition.log）</span>
                     <div style="display:flex;gap:5px;align-items:center">
                       <button type="button" class="btn btn-secondary btn-xs" id="wos-ign-log-copy">📋 复制日志</button>
                       <button type="button" class="btn btn-ghost btn-xs" id="wos-ign-log-to-term">📟 发到右侧终端</button>
                     </div>
                   </div>
                   <pre id="wos-ign-log-pre" class="ign-log-pre">${escapeHtml(ignLogText || "(等待点火输出...)")}</pre>
                 </div>`
              : ""
          }
        </div>

        <!-- Rocket Stages + Host Telemetry Card -->
        <div class="surface-card" style="border-color:#93c5fd">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px">
            <div>
              <h3 style="margin:0">🖥️ 本地 WebOS 内核遥测 · ${(metrics && escapeHtml(metrics.hostname)) || "Local Host"}</h3>
              <div style="font-size:12px;color:var(--text-muted);margin-top:2px">
                内核 v${escapeHtml((metrics && metrics.serverVersion) || (s.agentHealth.info && s.agentHealth.info.version) || "4.1")}
                · ${escapeHtml((metrics && metrics.os) || "Windows")}
                · ${escapeHtml((metrics && metrics.cpuCount) || "-")} 核
                · 已运行 ${escapeHtml(formatUptime(metrics && metrics.uptimeSec))}
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
              ${
                keeper.online
                  ? `<a class="badge badge-green" href="${escapeHtml(keeperUrl)}/" target="_blank" rel="noopener" style="text-decoration:none" title="打开独立守护救援台 (:${keeperPort})">🛡️ 守护 :${keeperPort} 在线 ↗</a>`
                  : `<span class="badge" title="通过最新 start-server.ps1 启动后自动常驻独立守护端口 :${keeperPort}">🛡️ 守护 :${keeperPort} 未启</span>`
              }
              ${
                keeper.online && keeper.info && keeper.info.defenderUninstall && keeper.info.defenderUninstall.ran
                  ? `<button type="button" class="btn btn-ghost btn-xs" id="wos-keeper-uninst-log" title="${escapeHtml(keeper.info.defenderUninstall.detail || "")}">
                       ${keeper.info.defenderUninstall.status === "done" ? "🧹 uninstall 完成" : "⚠️ uninstall 异常"}
                     </button>`
                  : ""
              }
              ${
                keeper.online && keeper.info && keeper.info.hasPrevBackup
                  ? `<button type="button" class="btn btn-secondary btn-xs" id="wos-keeper-rollback" title="一键原子回滚至上一可用版本 (web-bridge.prev)">⏪ 回滚上一版</button>`
                  : ""
              }
              <button type="button" class="btn btn-secondary btn-xs" id="wos-sync-state" title="把当前浏览器配置立即同步至服务端 ~/.web-bridge/workspace-state.json">☁️ 同步三端配置</button>
              <button type="button" class="btn btn-success btn-xs" id="wos-self-upgrade">⚡ ${keeper.online ? "守护原子热更" : "自更新内核"}</button>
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

        <!-- Live Log Tailer Card (Supports arbitrarily large logs via SSE) -->
        <div class="surface-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <h3 style="margin:0">📜 实时日志流监控（支持超大日志尾部 SSE 跟踪）</h3>
              <span class="badge ${tailStatus === "streaming" ? "badge-green" : tailStatus === "error" ? "badge-red" : ""}" id="wos-tail-badge">
                ${tailStatus === "streaming" ? `🟢 跟踪中 (${(tailSize / 1024).toFixed(1)} KB)` : tailStatus === "error" ? "🔴 连接异常" : "⚪ 待机"}
              </span>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap">
              <button type="button" class="btn btn-ghost btn-xs" data-tail-preset="server">server.log</button>
              <button type="button" class="btn btn-ghost btn-xs" data-tail-preset="ignition">ignition.log</button>
              <button type="button" class="btn btn-ghost btn-xs" data-tail-preset="keeper">keeper.log</button>
              ${onOpenLogsCenter ? `<button type="button" class="btn btn-primary btn-xs" id="wos-open-logs-center">📜 进入日志与定时归档中心 →</button>` : ""}
              <button type="button" class="btn btn-secondary btn-xs" id="wos-tail-copy">📋 复制日志</button>
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
            <input type="text" id="wos-tail-path" class="fs-path-input" style="flex:2;min-width:240px" value="${escapeHtml(tailPath)}" placeholder="输入任意本机日志路径（或在「📁 文件」直接点 📜 跟踪）..." spellcheck="false" />
            <input type="text" id="wos-tail-q" class="fs-path-input" style="flex:1;max-width:200px" value="${escapeHtml(tailFilter)}" placeholder="关键词过滤（可选）" spellcheck="false" />
            ${
              tailStatus === "streaming"
                ? `<button type="button" class="btn btn-danger btn-sm" id="wos-tail-stop">⏹ 停止跟踪</button>`
                : `<button type="button" class="btn btn-primary btn-sm" id="wos-tail-start">▶ 实时跟踪</button>`
            }
          </div>
          ${
            tailText || tailStatus === "streaming"
              ? `<pre id="wos-tail-pre" class="ign-log-pre" style="max-height:240px">${escapeHtml(tailText || "(等待日志输出...)")}</pre>`
              : ""
          }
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
              ? `<div style="font-size:12px;color:var(--text-muted);padding:10px;background:var(--bg-subtle);border-radius:6px">暂无后台任务。提交长耗时脚本或构建任务后，即使关闭浏览器或切换到 MuMu/手机，也可随时点击「👁 日志」继续观看！</div>`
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

    // Bind Ignition Pipeline events
    const startBtn = container.querySelector("#wos-ign-start");
    if (startBtn) startBtn.onclick = () => triggerBackendIgnition({ force: false });

    const stopBtn = container.querySelector("#wos-ign-stop");
    if (stopBtn) {
      stopBtn.onclick = async () => {
        try {
          const res = await stopIgnition(s.agentBaseUrl, s.agentToken);
          if (res && res.state) ignition = res.state;
          showToast("⏹ 已发送点火中止指令");
          render();
        } catch (err) {
          showToast("中止失败: " + err.message);
        }
      };
    }

    const retryAllBtn = container.querySelector("#wos-ign-retry-all");
    if (retryAllBtn) {
      retryAllBtn.onclick = async () => {
        try {
          const res = await retryIgnition(s.agentBaseUrl, s.agentToken, "");
          if (res && res.state) ignition = res.state;
          showIgnLog = true;
          closeIgnitionStream();
          ensureIgnitionStream();
          showToast("🔄 正在仅重试未完成阶段...");
          render();
        } catch (err) {
          showToast("重试失败: " + err.message);
        }
      };
    }

    container.querySelectorAll("[data-ign-retry-stage]").forEach((btn) => {
      btn.onclick = async () => {
        const sid = btn.getAttribute("data-ign-retry-stage");
        try {
          const res = await retryIgnition(s.agentBaseUrl, s.agentToken, sid);
          if (res && res.state) ignition = res.state;
          showIgnLog = true;
          closeIgnitionStream();
          ensureIgnitionStream();
          showToast(`🔄 正在运行阶段: ${sid}`);
          render();
        } catch (err) {
          showToast("重试阶段失败: " + err.message);
        }
      };
    });

    const tunnelBtn = container.querySelector("#wos-ssh-tunnel");
    if (tunnelBtn) {
      const launchReverseTunnel = async () => {
        const curState = store.getState();
        const sessKey = getSessionSshClientKey();
        if (!sessKey.privateKey) {
          showToast("❌ 当前保险箱中未包含 flyjp 专用私钥，请检查 vault.enc.json", 4200);
          return;
        }
        tunnelBusy = true;
        render();
        showToast("🚇 正在使用保险箱私钥连接 flyjp 反向隧道（连上即销毁本地私钥）...", 3500);
        try {
          const dp = curState.deployProfile || {};
          const res = await agentPost(curState.agentBaseUrl, curState.agentToken, "/api/ssh/reverse-tunnel", {
            host: "flyjp",
            privateKey: sessKey.privateKey,
            publicKey: sessKey.publicKey,
            sshConfig: dp.sshConfig || "",
            remoteWebosPort: 18999,
            remoteKeeperPort: 18998,
            remoteSshPort: 2222,
            deleteKeyAfterConnect: true
          });
          sshTunnel = res;
          if (onShowOutputInTerminal) {
            onShowOutputInTerminal(
              "🚇 SSH 反向隧道 (flyjp · 私钥已销毁)",
              `${res.detail || ""}\n\n主力机拉回命令:\n${res.localClientCmd || ""}\n\n--- 隧道日志 ---\n${res.logTail || ""}`
            );
          }
          showToast("✅ 反向隧道已连通 flyjp！本机临时私钥已覆写销毁", 4500);
        } catch (err) {
          showToast("❌ 反向隧道失败（临时私钥已清理）: " + err.message, 4500);
          const st = await agentGet(curState.agentBaseUrl, curState.agentToken, "/api/ssh/reverse-tunnel").catch(() => null);
          if (st) {
            sshTunnel = st;
            if (onShowOutputInTerminal && st.logTail) {
              onShowOutputInTerminal("🚇 SSH 反向隧道诊断日志", `${st.detail || ""}\n\n${st.logTail}`);
            }
          }
        } finally {
          tunnelBusy = false;
          render();
        }
      };

      tunnelBtn.onclick = async () => {
        if (sshTunnel && sshTunnel.running) {
          tunnelBusy = true;
          render();
          try {
            const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/ssh/reverse-tunnel/stop", {});
            sshTunnel = res;
            showToast("⏹ SSH 反向隧道已断开");
          } catch (err) {
            showToast("断开失败: " + err.message, 3200);
          } finally {
            tunnelBusy = false;
            render();
          }
          return;
        }
        const sessKey = getSessionSshClientKey();
        if (!sessKey.privateKey) {
          const inlinePassEl = container.querySelector("#wos-vault-pass");
          const typedPass = (inlinePassEl && inlinePassEl.value) || vaultPassDraft || "";
          if (typedPass) {
            try {
              await unlockVaultWithPass(typedPass, { igniteNow: false, silentToast: true });
              render();
              await launchReverseTunnel();
              return;
            } catch (err) {
              showToast("❌ " + err.message, 3600);
            }
          }
          openQuickVaultUnlockModal({
            title: "🚇 解锁密文保险箱并建立 flyjp 反向隧道",
            subtitle: "flyjp 专用私钥仅保存在本次标签页内存中（刷新/换源后自动清空，不落盘）。输入主口令解密后将直接建立隧道并在连上后销毁本地临时私钥。",
            actionLabel: "🔓 解密并立即建立隧道",
            onUnlocked: launchReverseTunnel
          });
          return;
        }
        await launchReverseTunnel();
      };
    }

    const frpcBtn = container.querySelector("#wos-frpc-btn");
    if (frpcBtn) {
      const launchFrpc = async () => {
        const curState = store.getState();
        const dp = curState.deployProfile || {};
        const tok = String(dp.frpToken || "").trim();
        if (!tok) {
          showToast("❌ 当前保险箱中未包含 frps Token，请检查 vault.enc.json 或蓝图配置", 4200);
          return;
        }
        frpcBusy = true;
        render();
        showToast("🚀 正在启动 frpc (TLS 自动重连，首次会自动下载 frpc.exe)...", 3500);
        try {
          const res = await agentPost(curState.agentBaseUrl, curState.agentToken, "/api/frpc/start", {
            serverAddr: dp.frpServerAddr || "20.89.120.152",
            serverPort: Number(dp.frpServerPort) || 7000,
            token: tok,
            remoteWebosPort: 18999,
            remoteKeeperPort: 18998,
            remoteSshPort: 2222
          });
          frpcState = res;
          if (onShowOutputInTerminal) {
            onShowOutputInTerminal(
              `🚀 frpc 隧道 (${res.serverAddr}:${res.serverPort})`,
              `${res.detail || ""}\n\n主力机拉回命令:\n${res.localClientCmd || ""}\n\n--- frpc 日志 ---\n${res.logTail || ""}`
            );
          }
          showToast(res.status === "connected" ? "✅ frpc 已连通 VPS！(TLS 自动重连)" : `🟡 ${res.detail || "frpc 后台重连中"}`, 4500);
        } catch (err) {
          showToast("❌ frpc 启动失败: " + err.message, 4500);
          const st = await agentGet(curState.agentBaseUrl, curState.agentToken, "/api/frpc/status").catch(() => null);
          if (st) {
            frpcState = st;
            if (onShowOutputInTerminal && st.logTail) {
              onShowOutputInTerminal("🚀 frpc 诊断日志", `${st.detail || ""}\n\n${st.logTail}`);
            }
          }
        } finally {
          frpcBusy = false;
          render();
        }
      };

      frpcBtn.onclick = async () => {
        if (frpcState && frpcState.running) {
          frpcBusy = true;
          render();
          try {
            const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/frpc/stop", {});
            frpcState = res;
            showToast("⏹ frpc 隧道已停止");
          } catch (err) {
            showToast("停止失败: " + err.message, 3200);
          } finally {
            frpcBusy = false;
            render();
          }
          return;
        }
        const dp = store.getState().deployProfile || {};
        if (!String(dp.frpToken || "").trim()) {
          openQuickVaultUnlockModal({
            title: "🚀 解锁密文保险箱并启动 frpc 隧道",
            subtitle: "输入主口令解密 frps Token，立即建立 TLS 加密自动重连隧道 (R:18999/18998/2222)。",
            actionLabel: "🔓 解密并启动 frpc",
            onUnlocked: launchFrpc
          });
          return;
        }
        await launchFrpc();
      };
    }

    container.querySelector("#wos-run-doctor").onclick = async () => {
      try {
        const data = await agentGet(s.agentBaseUrl, s.agentToken, "/api/ext/doctor");
        if (onShowOutputInTerminal) {
          onShowOutputInTerminal(`沙箱稳态体检 (${data.score || "-"})`, data.text || JSON.stringify(data, null, 2));
        }
        showToast(`🩺 沙箱体检完成：${data.score || "OK"}`);
      } catch (err) {
        showToast("体检失败: " + err.message, 3200);
      }
    };

    container.querySelector("#wos-toggle-bp").onclick = () => {
      showBlueprint = !showBlueprint;
      render();
    };
    container.querySelector("#wos-toggle-ign-log").onclick = () => {
      showIgnLog = !showIgnLog;
      render();
      const pre = container.querySelector("#wos-ign-log-pre");
      if (pre) pre.scrollTop = pre.scrollHeight;
    };

    const logCopyBtn = container.querySelector("#wos-ign-log-copy");
    if (logCopyBtn) {
      logCopyBtn.onclick = async () => {
        const pre = container.querySelector("#wos-ign-log-pre");
        const txt = (ignLogText || (pre && pre.textContent) || "").trim();
        if (!txt || txt === "(等待点火输出...)") return showToast("暂无点火日志可复制");
        const ok = await copyTextSafe(txt);
        const lineCount = txt.split(/\r?\n/).length;
        showToast(ok ? `✅ 已复制点火日志（${lineCount} 行）` : "复制失败，请手动选中日志按 Ctrl+C");
      };
    }

    const logToTerm = container.querySelector("#wos-ign-log-to-term");
    if (logToTerm) {
      logToTerm.onclick = () => {
        if (onShowOutputInTerminal) {
          onShowOutputInTerminal("多级火箭点火日志", ignLogText || "(暂无日志)");
        }
      };
    }

    container.querySelectorAll("[data-copy-val]").forEach((btn) => {
      btn.onclick = async () => {
        const val = btn.getAttribute("data-copy-val");
        const ok = await copyTextSafe(val);
        showToast(ok ? `已复制 ${val}` : "复制失败");
      };
    });

    bindVaultEvents();
    if (showBlueprint) bindBlueprintEvents(s);
    restoreVaultFocus();

    // Scroll live ignition log to bottom if visible
    const logPre = container.querySelector("#wos-ign-log-pre");
    if (logPre) logPre.scrollTop = logPre.scrollHeight;

    // Bind Telemetry, Jobs, Services, Plugins events
    const kUninstLogBtn = container.querySelector("#wos-keeper-uninst-log");
    if (kUninstLogBtn && keeper.info && keeper.info.defenderUninstall) {
      kUninstLogBtn.onclick = () => {
        const du = keeper.info.defenderUninstall;
        if (onShowOutputInTerminal) {
          onShowOutputInTerminal(
            `🧹 Defender uninstall.ps1 (${du.status})`,
            `${du.detail || ""}\n\n${du.outputTail || "(无更多输出，可在 :18998 救援台查看完整日志)"}`
          );
        }
      };
    }
    const kRbOnline = container.querySelector("#wos-keeper-rollback");
    if (kRbOnline && onKeeperAction) {
      kRbOnline.onclick = () => {
        if (confirm("确认通过守护端口 :18998 原子回滚到上一可用版本？")) {
          onKeeperAction("rollback");
        }
      };
    }
    container.querySelector("#wos-refresh").onclick = () => refreshAll();
    container.querySelector("#wos-sync-state").onclick = () => onSyncStateNow && onSyncStateNow();
    container.querySelector("#wos-self-upgrade").onclick = () => onUpgradeOwnServer && onUpgradeOwnServer();
    container.querySelector("#wos-svc-add").onclick = () => openNewServiceModal();

    // Live Log Tailer card events
    const tailPathEl = container.querySelector("#wos-tail-path");
    const tailQEl = container.querySelector("#wos-tail-q");
    if (tailPathEl) tailPathEl.addEventListener("input", () => { tailPath = tailPathEl.value; });
    if (tailQEl) tailQEl.addEventListener("input", () => { tailFilter = tailQEl.value; });

    const startTailWatcher = (overridePath) => {
      const targetP = String(overridePath !== undefined ? overridePath : tailPath || "").trim();
      if (!targetP) return showToast("请输入或选择一个日志文件路径");
      tailPath = targetP;
      stopTailStream();
      tailStatus = "streaming";
      tailText = "(正在接入实时日志流...)";
      render();
      tailStream = subscribeFileTailStream({
        baseUrl: s.agentBaseUrl,
        token: s.agentToken,
        path: tailPath,
        lines: 120,
        q: tailFilter,
        onInit: (d) => {
          tailText = d.text || "(文件末尾暂无匹配行，持续等待新日志...)";
          tailSize = d.size || 0;
          const pre = container.querySelector("#wos-tail-pre");
          const bdg = container.querySelector("#wos-tail-badge");
          if (pre) { pre.textContent = tailText; pre.scrollTop = pre.scrollHeight; }
          if (bdg) { bdg.className = "badge badge-green"; bdg.textContent = `🟢 跟踪中 (${(tailSize / 1024).toFixed(1)} KB)`; }
        },
        onChunk: (d) => {
          if (!d || !d.text) return;
          tailSize = d.size || tailSize;
          tailText += (tailText && !tailText.endsWith("\n") ? "\n" : "") + d.text;
          if (tailText.length > 100000) tailText = tailText.slice(-80000);
          const pre = container.querySelector("#wos-tail-pre");
          const bdg = container.querySelector("#wos-tail-badge");
          if (pre) { pre.textContent = tailText; pre.scrollTop = pre.scrollHeight; }
          if (bdg) { bdg.textContent = `🟢 跟踪中 (${(tailSize / 1024).toFixed(1)} KB)`; }
        },
        onError: (err) => {
          tailStatus = "error";
          tailStream = null;
          showToast("日志跟踪失败: " + err.message, 3200);
          render();
        }
      });
    };

    const userHome = (s.agentHealth && s.agentHealth.info && s.agentHealth.info.home) || "C:\\Users\\cloudgame0";
    container.querySelectorAll("[data-tail-preset]").forEach((btn) => {
      btn.onclick = () => {
        const k = btn.getAttribute("data-tail-preset");
        const p =
          k === "ignition"
            ? `${userHome}\\.web-bridge\\ignition.log`
            : k === "keeper"
            ? `${userHome}\\.web-bridge\\keeper\\keeper.log`
            : `${userHome}\\Tools\\web-bridge\\server.log`;
        startTailWatcher(p);
      };
    });
    const tailStartBtn = container.querySelector("#wos-tail-start");
    if (tailStartBtn) tailStartBtn.onclick = () => startTailWatcher();
    const tailStopBtn = container.querySelector("#wos-tail-stop");
    if (tailStopBtn) tailStopBtn.onclick = () => { stopTailStream(); render(); };
    if (tailPathEl) tailPathEl.addEventListener("keydown", (e) => { if (e.key === "Enter") startTailWatcher(); });
    if (tailQEl) tailQEl.addEventListener("keydown", (e) => { if (e.key === "Enter") startTailWatcher(); });
    const tailCopyBtn = container.querySelector("#wos-tail-copy");
    const openLogsBtn = container.querySelector("#wos-open-logs-center");
    if (openLogsBtn && onOpenLogsCenter) openLogsBtn.onclick = () => onOpenLogsCenter();
    if (tailCopyBtn) {
      tailCopyBtn.onclick = async () => {
        if (!tailText.trim()) return showToast("暂无日志可复制");
        const ok = await copyTextSafe(tailText);
        showToast(ok ? `✅ 已复制实时日志（${tailText.trim().split(/\r?\n/).length} 行）` : "复制失败");
      };
    }

    const jtInput = container.querySelector("#wos-job-title");
    const jcInput = container.querySelector("#wos-job-cmd");
    jtInput.addEventListener("input", () => {
      bgJobTitle = jtInput.value;
    });
    jcInput.addEventListener("input", () => {
      bgJobCmd = jcInput.value;
    });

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
            onShowOutputInTerminal(`插件 · ${lbl}`, data && data.text ? data.text : JSON.stringify(data, null, 2));
          }
        } catch (err) {
          showToast("插件执行失败: " + err.message, 3200);
        }
      };
    });
  }

  function updateWatchCounter(attempts) {
    const el = container.querySelector("#wos-watch-attempts");
    if (el) {
      el.textContent = String(attempts);
    } else if (store.getState().activeNav === "webos") {
      render();
    }
  }

  return {
    render,
    refreshAll,
    triggerBackendIgnition,
    openVaultSyncModal,
    updateWatchCounter,
    resetLoaded: () => {
      loadedOnce = false;
      closeIgnitionStream();
      stopTailStream();
    }
  };
}
