import { escapeHtml, copyTextSafe, showToast } from "./dom.js";
import {
  inspectBrowserContext,
  isTailscaleHost,
  checkAgentHealth,
  tailscaleUp,
  tailscaleDown,
  tailscalePing,
  tailscaleNetcheck
} from "../core/transport.js";

export function createTopbar({
  container,
  alertContainer,
  store,
  onProbeAgent,
  onAutoDetectAgent,
  onHotReloadTemplates,
  onForceUpdateApp,
  onUpgradeOwnServer,
  onRefreshTailscale,
  onConnectTailscalePeer,
  onOpenFirewall,
  onExposeTailscaleServe,
  onLogoutTailscale
}) {
  function openTailscaleModal() {
    const state = store.getState();
    const peerProbeMap = new Map(); // ip -> { online, latencyMs, version }
    const peerPingMap = new Map(); // ip -> { loading, ok, direct, via, latencyMs, error }
    let autoProbing = false;
    let netcheckLoading = false;
    let netcheckData = null;
    let opsBusy = false;
    let sshUser = "cloudgame0";
    try {
      sshUser = localStorage.getItem("wb_ts_ssh_user") || "cloudgame0";
    } catch (_) {}

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };

    async function probeOnlinePeers({ notify = false } = {}) {
      const ts = store.getState().tailscaleStatus;
      const peers = (ts && ts.peers) || [];
      const onlinePeers = peers.filter((p) => p.online && p.ip);
      if (!onlinePeers.length) {
        if (notify) showToast("当前没有在线的对端节点");
        return;
      }
      autoProbing = true;
      if (document.body.contains(backdrop)) renderModal();
      if (notify) showToast(`正在并发探测 ${onlinePeers.length} 个在线节点的 :18999 ...`);
      await Promise.all(
        onlinePeers.map(async (p) => {
          const res = await checkAgentHealth(`http://${p.ip}:18999`, store.getState().agentToken, 2000);
          peerProbeMap.set(p.ip, {
            online: res.online,
            latencyMs: res.latencyMs,
            version: res.info && res.info.version
          });
        })
      );
      autoProbing = false;
      if (document.body.contains(backdrop)) renderModal();
    }

    function renderModal() {
      const s = store.getState();
      const ts = s.tailscaleStatus;
      const selfInfo = ts && ts.self;
      const peers = (ts && ts.peers) || [];
      const onlinePeers = peers.filter((p) => p.online && p.ip);
      const wbOnlinePeers = onlinePeers.filter((p) => {
        const pr = peerProbeMap.get(p.ip);
        return pr && pr.online;
      });
      const quickTarget = wbOnlinePeers.length === 1 ? wbOnlinePeers[0] : onlinePeers.length === 1 ? onlinePeers[0] : null;
      const savedNodes = s.tailscaleNodes || [];
      const health = s.agentHealth || {};
      const userName = (health.info && (health.info.username || health.info.user)) || "cloudgame0";
      const selfIp = (selfInfo && selfInfo.ip) || "";
      const selfShort = (selfInfo && selfInfo.shortName) || (selfInfo && selfInfo.hostName) || "";
      const selfDnsUrl = (selfInfo && selfInfo.dnsUrl) || "";
      const selfAgentUrl = (selfInfo && selfInfo.agentUrl) || (selfIp ? `http://${selfIp}:18999/` : "");
      const selfSshTarget = selfDnsUrl && selfShort ? selfShort : selfIp;

      backdrop.innerHTML = `
        <div class="wb-modal" style="max-width:740px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px">
            <h3 style="margin:0">🌐 Tailscale 组网联动中心（多机零冲突 · 自动发现）</h3>
            <div style="display:flex;gap:6px">
              <button type="button" class="btn btn-secondary btn-xs" id="tsm-refresh">🔄 刷新并探活</button>
              <button type="button" class="btn btn-ghost btn-xs" id="tsm-close">✕</button>
            </div>
          </div>

          <!-- Section 1: Current Host Tailscale Info -->
          <div style="background:${selfIp ? "#ecfdf5" : "#f8fafc"};border:1px solid ${selfIp ? "#a7f3d0" : "var(--border)"};border-radius:9px;padding:12px;margin-bottom:12px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px">
              <strong>当前宿主 Tailscale 状态</strong>
              ${
                !health.online
                  ? `<span class="badge">需先连接自有服务端 (:18999) 读取本机状态</span>`
                  : !ts
                  ? `<span class="badge">读取中...</span>`
                  : ts.installed && ts.backendState === "Running"
                  ? `<span class="badge badge-green">🟢 Running · ${ts.mode === "userspace" ? "Userspace 免驱动" : "Wintun 服务"} · ${escapeHtml(selfShort || selfInfo.hostName)} (${escapeHtml(selfIp)})</span>`
                  : ts.installed
                  ? `<span class="badge badge-red">🟠 ${escapeHtml(ts.backendState || "Stopped")}</span>`
                  : `<span class="badge">⚪ 本机未安装 Tailscale</span>`
              }
            </div>
            ${
              selfIp
                ? `<div style="font-size:12.5px;color:#065f46;margin-bottom:8px;line-height:1.6">
                     其他已加入同一 Tailnet 的设备可直接访问本机 WebOS：
                     ${
                       selfDnsUrl
                         ? `<code style="background:#fff;padding:2px 6px;border-radius:4px;border:1px solid #a7f3d0;user-select:all">${escapeHtml(selfDnsUrl)}</code> <span style="font-size:11.5px;color:#047857">(MagicDNS 唯一名)</span> · `
                         : ""
                     }
                     <code style="background:#fff;padding:2px 6px;border-radius:4px;border:1px solid #a7f3d0;user-select:all">${escapeHtml(selfAgentUrl)}</code>
                     ${ts.mode === "userspace" ? ` · <span class="badge badge-blue">SOCKS5 :1055 / HTTP :1056</span>` : ""}
                   </div>
                   <div style="display:flex;gap:6px;flex-wrap:wrap">
                     <button type="button" class="btn btn-success btn-xs" id="tsm-copy-url">📋 复制 ${selfDnsUrl ? "MagicDNS" : "远程"}地址</button>
                     ${selfDnsUrl ? `<button type="button" class="btn btn-secondary btn-xs" id="tsm-copy-ip-url">📋 复制 IP 地址</button>` : ""}
                     <button type="button" class="btn btn-secondary btn-xs" id="tsm-copy-ssh">🔐 复制 ssh ${escapeHtml(userName)}@${escapeHtml(selfSshTarget)}</button>
                     <button type="button" class="btn btn-secondary btn-xs" id="tsm-netcheck" ${netcheckLoading ? "disabled" : ""}>${netcheckLoading ? "⏳ 诊断中..." : "📡 网络诊断 (Netcheck)"}</button>
                     <button type="button" class="btn btn-secondary btn-xs" id="tsm-fw">🛡️ 放行 18999 防火墙</button>
                     <button type="button" class="btn btn-secondary btn-xs" id="tsm-serve">🔗 tailscale serve</button>
                     <button type="button" class="btn btn-secondary btn-xs" id="tsm-down" ${opsBusy ? "disabled" : ""} title="临时暂停组网但保留登录态">⏹ 暂停 (down)</button>
                     <button type="button" class="btn btn-ghost btn-xs" style="color:#b91c1c" id="tsm-logout" title="退出当前沙箱前注销 Tailscale，立即释放节点名，不影响其他在线机器">🚪 注销释放节点</button>
                   </div>`
                : `<div style="font-size:12px;color:var(--text-secondary);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                     <span>${ts && ts.installed ? `Tailscale 已安装但当前处于 ${escapeHtml(ts.backendState || "Stopped")} 状态。` : "当前机器尚未连入 Tailscale（如果你正在手机/Mac 上用 Tailscale 远程连云机，可在下方直接添加目标云机的 100.x 地址）。"}</span>
                     <div style="display:flex;gap:6px;flex-wrap:wrap">
                       ${ts && ts.installed ? `<button type="button" class="btn btn-success btn-xs" id="tsm-up" ${opsBusy ? "disabled" : ""}>${opsBusy ? "⏳ 启动中..." : "▶ 启动并入网 (up)"}</button>` : ""}
                       ${ts && ts.installed ? `<button type="button" class="btn btn-secondary btn-xs" id="tsm-netcheck" ${netcheckLoading ? "disabled" : ""}>📡 Netcheck</button>` : ""}
                       <button type="button" class="btn btn-primary btn-xs" id="tsm-goto-install">🌐 ${ts && ts.installed ? "高级命令" : "去装 Tailscale"}</button>
                     </div>
                   </div>`
            }
            ${
              netcheckData
                ? `<div style="margin-top:8px;padding:8px 10px;border-radius:7px;background:#fff;border:1px solid var(--border);font-size:11.5px">
                     <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:5px">
                       <strong>📡 Tailscale Netcheck</strong>
                       <span class="badge ${netcheckData.udp ? "badge-green" : "badge-red"}">UDP: ${netcheckData.udp ? "通" : "受限"}</span>
                       <span class="badge ${netcheckData.mappingVaries ? "badge-red" : "badge-green"}">NAT: ${netcheckData.mappingVaries ? "对称(难直连)" : "锥形(易直连)"}</span>
                       ${netcheckData.nearestDerp ? `<span class="badge badge-blue">最近 DERP: ${escapeHtml(netcheckData.nearestDerp)}</span>` : ""}
                       ${netcheckData.ipv4 ? `<span style="font-family:var(--font-mono);color:var(--text-muted)">${escapeHtml(netcheckData.ipv4)}</span>` : ""}
                     </div>
                     ${
                       netcheckData.derps && netcheckData.derps.length
                         ? `<div style="display:flex;gap:5px;flex-wrap:wrap">
                              ${netcheckData.derps.map((d) => `<span class="badge" style="font-family:var(--font-mono)">${escapeHtml(d.code)}: ${escapeHtml(d.latency)} (${escapeHtml(d.region)})</span>`).join("")}
                            </div>`
                         : ""
                     }
                   </div>`
                : ""
            }
          </div>

          <!-- Section 2: Discovered Tailnet Peers -->
          ${
            peers.length > 0
              ? `<div style="margin-bottom:12px">
                   <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px">
                     <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                       <strong style="font-size:13px">👥 Tailnet 自动发现节点（在线 ${onlinePeers.length}/${peers.length}）</strong>
                       ${autoProbing ? `<span class="badge badge-blue">⏳ 自动探活 :18999...</span>` : ""}
                       ${
                         quickTarget
                           ? `<button type="button" class="btn btn-success btn-xs" id="tsm-quick-conn">⚡ 秒连在线节点 ${escapeHtml(quickTarget.shortName || quickTarget.hostName || quickTarget.ip)}</button>`
                           : ""
                       }
                     </div>
                     <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                       <label style="font-size:11.5px;color:var(--text-muted);display:inline-flex;align-items:center;gap:4px">SSH 用户:
                         <input type="text" id="tsm-ssh-user" value="${escapeHtml(sshUser)}" spellcheck="false" style="width:94px;height:24px;padding:0 6px;border:1px solid var(--border-strong);border-radius:5px;font-family:var(--font-mono);font-size:11.5px" />
                       </label>
                       <button type="button" class="btn btn-primary btn-xs" id="tsm-scan-peers">🔍 重扫 :18999</button>
                     </div>
                   </div>
                   <div style="display:flex;flex-direction:column;gap:6px;max-height:210px;overflow-y:auto">
                     ${peers
                       .map((p) => {
                         const probe = peerProbeMap.get(p.ip);
                         const pingInfo = peerPingMap.get(p.ip);
                         const displayName = p.shortName || p.hostName || p.ip;
                         const sshTarget = (ts && ts.magicDnsSuffix && p.shortName) ? p.shortName : p.ip;
                         const isCurrent = s.agentBaseUrl.includes(p.ip) || (p.shortName && s.agentBaseUrl.includes(`//${p.shortName}:`));
                         return `
                           <div class="ts-peer-row" style="${p.online ? "" : "opacity:0.62"}">
                             <div style="min-width:0;flex:1">
                               <strong>${p.online ? "🟢" : "⚪"} ${escapeHtml(displayName)}</strong>
                               <span class="badge" style="margin-left:4px">${escapeHtml(p.os || "-")}</span>
                               <span style="font-family:var(--font-mono);font-size:11.5px;color:var(--text-secondary);margin-left:6px">${escapeHtml(p.ip)}</span>
                               ${
                                 probe
                                   ? probe.online
                                     ? `<span class="badge badge-green" style="margin-left:4px">WB v${escapeHtml(probe.version || "5")} (${probe.latencyMs}ms)</span>`
                                     : `<span class="badge" style="margin-left:4px">未起 :18999</span>`
                                   : ""
                               }
                               ${
                                 pingInfo
                                   ? pingInfo.loading
                                     ? `<span class="badge badge-blue" style="margin-left:4px">⏳ Ping...</span>`
                                     : pingInfo.ok
                                     ? `<span class="badge ${pingInfo.direct ? "badge-green" : "badge-blue"}" style="margin-left:4px" title="${escapeHtml(pingInfo.output || "")}">${pingInfo.direct ? "⚡ 直连" : "🌐 " + escapeHtml(pingInfo.via)} ${pingInfo.latencyMs}ms</span>`
                                     : `<span class="badge badge-red" style="margin-left:4px" title="${escapeHtml(pingInfo.output || pingInfo.error || "")}">❌ 超时</span>`
                                   : ""
                               }
                             </div>
                             <div style="display:flex;gap:4px;flex-wrap:wrap">
                               <button type="button" class="btn ${isCurrent ? "btn-success" : "btn-primary"} btn-xs" data-ts-conn="${escapeHtml(p.ip)}" data-ts-name="${escapeHtml(displayName)}">
                                 ${isCurrent ? "✅ 当前" : "🔌 切控"}
                               </button>
                               <a class="btn btn-secondary btn-xs" href="http://${escapeHtml(p.ip)}:18999/" target="_blank" rel="noopener" title="新标签直接打开该节点的同源 WebOS">↗ 直开</a>
                               <button type="button" class="btn btn-secondary btn-xs" data-ts-ping="${escapeHtml(p.ip)}" title="实测直连 UDP 还是走 DERP 中继">📡 Ping</button>
                               <button type="button" class="btn btn-secondary btn-xs" data-ts-ssh="${escapeHtml(sshTarget)}" title="一键复制 ssh 命令（自动用 MagicDNS 唯一名）">🔐 SSH</button>
                               <button type="button" class="btn btn-ghost btn-xs" data-ts-save="${escapeHtml(p.ip)}" data-ts-name="${escapeHtml(displayName)}" title="收藏到常用节点">⭐</button>
                             </div>
                           </div>
                         `;
                       })
                       .join("")}
                   </div>
                 </div>`
              : selfIp
              ? `<div style="margin-bottom:12px;font-size:12px;color:var(--text-muted);padding:7px 10px;background:var(--bg-subtle);border-radius:6px">👥 Tailnet 自动发现：当前网络暂无其他在线/历史节点（沙箱点火加入 Tailnet 后点「刷新并探活」会自动出现，同时支持在终端直接执行 <code>wb ssh</code> / <code>wb open</code> 秒连）。</div>`
              : ""
          }

          <!-- Section 3: Saved Custom Tailscale Nodes -->
          <div>
            <strong style="font-size:13px;display:block;margin-bottom:6px">⭐ 常用 Tailscale 节点（支持手动增删，跨端通用）</strong>
            <div style="display:grid;grid-template-columns:1fr 140px 80px auto;gap:6px;margin-bottom:8px">
              <input type="text" id="tsm-add-name" placeholder="节点备注（如：云机A / 公司PC）" style="height:32px;padding:0 8px;border:1px solid var(--border-strong);border-radius:6px" />
              <input type="text" id="tsm-add-ip" placeholder="100.x.x.x 或域名" spellcheck="false" style="height:32px;padding:0 8px;border:1px solid var(--border-strong);border-radius:6px;font-family:var(--font-mono);font-size:12px" />
              <input type="number" id="tsm-add-port" value="18999" min="1" max="65535" style="height:32px;padding:0 8px;border:1px solid var(--border-strong);border-radius:6px" />
              <button type="button" class="btn btn-primary btn-sm" id="tsm-add-btn">＋ 添加并连接</button>
            </div>
            ${
              savedNodes.length === 0
                ? `<div style="font-size:12px;color:var(--text-muted);padding:8px 10px;background:var(--bg-subtle);border-radius:6px">暂无收藏节点。输入任意 Tailscale <code>100.x</code> IP 即可一键切换管控。</div>`
                : `<div style="display:flex;flex-direction:column;gap:6px;max-height:160px;overflow-y:auto">
                     ${savedNodes
                       .map((n) => {
                         const url = `http://${n.ip}:${n.port || 18999}`;
                         const isCur = s.agentBaseUrl === url;
                         return `
                           <div class="ts-peer-row">
                             <div>
                               <strong>🌐 ${escapeHtml(n.name || n.ip)}</strong>
                               <code style="margin-left:6px;font-size:12px;color:var(--text-secondary)">${escapeHtml(url)}</code>
                             </div>
                             <div style="display:flex;gap:5px">
                               <button type="button" class="btn ${isCur ? "btn-success" : "btn-primary"} btn-xs" data-ts-conn="${escapeHtml(n.ip)}" data-ts-port="${escapeHtml(n.port || 18999)}">
                                 ${isCur ? "✅ 当前" : "🔌 连接"}
                               </button>
                               <button type="button" class="btn btn-ghost btn-xs" style="color:#dc2626" data-ts-del="${escapeHtml(n.id)}">🗑</button>
                             </div>
                           </div>
                         `;
                       })
                       .join("")}
                   </div>`
            }
          </div>
        </div>
      `;

      // Bind modal events
      backdrop.querySelector("#tsm-close").onclick = close;
      backdrop.querySelector("#tsm-refresh").onclick = async () => {
        if (typeof onRefreshTailscale === "function") {
          await onRefreshTailscale({ notify: false });
          if (document.body.contains(backdrop)) renderModal();
          await probeOnlinePeers({ notify: false });
          showToast("Tailscale 节点与探活状态已刷新");
        }
      };

      const copyUrlBtn = backdrop.querySelector("#tsm-copy-url");
      if (copyUrlBtn) {
        copyUrlBtn.onclick = async () => {
          const targetUrl = selfDnsUrl || selfAgentUrl;
          const ok = await copyTextSafe(targetUrl);
          showToast(ok ? `已复制 ${targetUrl}` : "复制失败");
        };
      }
      const copyIpUrlBtn = backdrop.querySelector("#tsm-copy-ip-url");
      if (copyIpUrlBtn) {
        copyIpUrlBtn.onclick = async () => {
          const ok = await copyTextSafe(selfAgentUrl);
          showToast(ok ? `已复制 ${selfAgentUrl}` : "复制失败");
        };
      }
      const copySshBtn = backdrop.querySelector("#tsm-copy-ssh");
      if (copySshBtn) {
        copySshBtn.onclick = async () => {
          const cmd = `ssh ${userName}@${selfSshTarget}`;
          const ok = await copyTextSafe(cmd);
          showToast(ok ? `已复制 ${cmd}` : "复制失败");
        };
      }
      const fwBtn = backdrop.querySelector("#tsm-fw");
      if (fwBtn && typeof onOpenFirewall === "function") {
        fwBtn.onclick = () => onOpenFirewall();
      }
      const ncBtn = backdrop.querySelector("#tsm-netcheck");
      if (ncBtn) {
        ncBtn.onclick = async () => {
          netcheckLoading = true;
          renderModal();
          try {
            const res = await tailscaleNetcheck(s.agentBaseUrl, s.agentToken);
            netcheckData = res;
            showToast(res && res.nearestDerp ? `📡 最近 DERP: ${res.nearestDerp}` : "Netcheck 完成");
          } catch (err) {
            showToast("Netcheck 失败: " + err.message, 3200);
          } finally {
            netcheckLoading = false;
            if (document.body.contains(backdrop)) renderModal();
          }
        };
      }
      const upBtn = backdrop.querySelector("#tsm-up");
      if (upBtn) {
        upBtn.onclick = async () => {
          opsBusy = true;
          renderModal();
          try {
            const dp = s.deployProfile || {};
            const res = await tailscaleUp(s.agentBaseUrl, s.agentToken, {
              authKey: dp.tsAuthKey || "",
              hostname: dp.tsHostname || "",
              acceptRoutes: Boolean(dp.tsAcceptRoutes),
              acceptDns: false,
              userspace: ((s.ignitionConfig && s.ignitionConfig.tailscaleMode) || "userspace") === "userspace"
            });
            showToast(res && res.ok ? "✅ Tailscale 已启动入网" : "启动提示: " + ((res && (res.output || res.error)) || ""), 3200);
            if (typeof onRefreshTailscale === "function") await onRefreshTailscale({ notify: false });
          } catch (err) {
            showToast("启动失败: " + err.message, 3400);
          } finally {
            opsBusy = false;
            if (document.body.contains(backdrop)) renderModal();
          }
        };
      }
      const downBtn = backdrop.querySelector("#tsm-down");
      if (downBtn) {
        downBtn.onclick = async () => {
          opsBusy = true;
          renderModal();
          try {
            const res = await tailscaleDown(s.agentBaseUrl, s.agentToken);
            showToast(res && res.ok ? "⏹ Tailscale 已暂停组网（保留登录态）" : "暂停失败: " + ((res && (res.error || res.output)) || ""));
            if (typeof onRefreshTailscale === "function") await onRefreshTailscale({ notify: false });
          } catch (err) {
            showToast("暂停失败: " + err.message, 3400);
          } finally {
            opsBusy = false;
            if (document.body.contains(backdrop)) renderModal();
          }
        };
      }
      backdrop.querySelectorAll("[data-ts-ping]").forEach((btn) => {
        btn.onclick = async () => {
          const ip = btn.getAttribute("data-ts-ping");
          peerPingMap.set(ip, { loading: true });
          renderModal();
          try {
            const res = await tailscalePing(s.agentBaseUrl, s.agentToken, ip, 3);
            peerPingMap.set(ip, res || { ok: false, error: "无响应" });
          } catch (err) {
            peerPingMap.set(ip, { ok: false, error: err.message });
          }
          if (document.body.contains(backdrop)) renderModal();
        };
      });
      const serveBtn = backdrop.querySelector("#tsm-serve");
      if (serveBtn && typeof onExposeTailscaleServe === "function") {
        serveBtn.onclick = () => {
          close();
          onExposeTailscaleServe();
        };
      }
      const logoutBtn = backdrop.querySelector("#tsm-logout");
      if (logoutBtn && typeof onLogoutTailscale === "function") {
        logoutBtn.onclick = async () => {
          if (!confirm("确认注销当前机器的 Tailscale 节点？\n适合关闭云机沙箱前使用，可立即释放节点名，不影响其他在线设备。")) return;
          try {
            const res = await onLogoutTailscale();
            showToast(res && res.ok ? "🚪 已注销 Tailscale 并释放节点名" : "注销失败: " + ((res && (res.error || res.output)) || ""));
            if (document.body.contains(backdrop)) renderModal();
          } catch (err) {
            showToast("注销失败: " + err.message, 3500);
          }
        };
      }
      const instBtn = backdrop.querySelector("#tsm-goto-install");
      if (instBtn) {
        instBtn.onclick = () => {
          close();
          store.setState({ activeNav: "commands", activeGroupId: "tailscale", selectedTemplateId: "ts-install" });
        };
      }

      const sshUserInput = backdrop.querySelector("#tsm-ssh-user");
      if (sshUserInput) {
        sshUserInput.addEventListener("input", () => {
          sshUser = sshUserInput.value.trim() || "cloudgame0";
          try {
            localStorage.setItem("wb_ts_ssh_user", sshUser);
          } catch (_) {}
        });
      }

      const quickConnBtn = backdrop.querySelector("#tsm-quick-conn");
      if (quickConnBtn && quickTarget) {
        quickConnBtn.onclick = () => {
          close();
          if (typeof onConnectTailscalePeer === "function") {
            onConnectTailscalePeer({ ip: quickTarget.ip, port: 18999 });
          }
        };
      }

      const scanBtn = backdrop.querySelector("#tsm-scan-peers");
      if (scanBtn) {
        scanBtn.onclick = () => probeOnlinePeers({ notify: true });
      }

      backdrop.querySelectorAll("[data-ts-ssh]").forEach((btn) => {
        btn.onclick = async () => {
          const target = btn.getAttribute("data-ts-ssh");
          const u = (sshUserInput && sshUserInput.value.trim()) || sshUser || "cloudgame0";
          const cmd = `ssh ${u}@${target}`;
          const ok = await copyTextSafe(cmd);
          showToast(ok ? `✅ 已复制 ${cmd}` : "复制失败");
        };
      });

      backdrop.querySelectorAll("[data-ts-conn]").forEach((btn) => {
        btn.onclick = () => {
          const ip = btn.getAttribute("data-ts-conn");
          const port = Number(btn.getAttribute("data-ts-port")) || 18999;
          close();
          if (typeof onConnectTailscalePeer === "function") {
            onConnectTailscalePeer({ ip, port });
          }
        };
      });

      backdrop.querySelectorAll("[data-ts-save]").forEach((btn) => {
        btn.onclick = () => {
          const ip = btn.getAttribute("data-ts-save");
          const name = btn.getAttribute("data-ts-name") || ip;
          store.upsertTailscaleNode({ name, ip, port: 18999 });
          showToast(`已收藏节点 ${name}`);
          renderModal();
        };
      });

      backdrop.querySelectorAll("[data-ts-del]").forEach((btn) => {
        btn.onclick = () => {
          store.deleteTailscaleNode(btn.getAttribute("data-ts-del"));
          renderModal();
        };
      });

      backdrop.querySelector("#tsm-add-btn").onclick = () => {
        const name = backdrop.querySelector("#tsm-add-name").value.trim();
        const ip = backdrop.querySelector("#tsm-add-ip").value.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
        const port = Number(backdrop.querySelector("#tsm-add-port").value) || 18999;
        if (!ip) return showToast("请填写 Tailscale 100.x IP 或域名");
        store.upsertTailscaleNode({ name: name || ip, ip, port });
        close();
        if (typeof onConnectTailscalePeer === "function") {
          onConnectTailscalePeer({ ip, port });
        }
      };
    }

    renderModal();
    if (state.agentHealth && state.agentHealth.online && typeof onRefreshTailscale === "function") {
      onRefreshTailscale({ notify: false }).then(() => {
        if (document.body.contains(backdrop)) {
          renderModal();
          probeOnlinePeers({ notify: false });
        }
      });
    }
  }

  function render() {
    const state = store.getState();
    const health = state.agentHealth || {};
    const isAgentMode = state.backendMode === "agent";
    const activeUrl = isAgentMode ? state.agentBaseUrl : state.tmBaseUrl;
    const ctx = inspectBrowserContext(activeUrl);

    const statusClass = health.online ? "ok" : "warn";
    const statusText = health.online
      ? `🟢 自有服务在线 (${health.latencyMs}ms)`
      : isAgentMode
      ? "🟠 自有服务未连接"
      : "🔧 59997 通道模式";

    const isLocalHost = activeUrl.includes("127.0.0.1") || activeUrl.includes("localhost");
    const isMuMuHost = activeUrl.includes("10.0.2.2");
    const isTsHost = isTailscaleHost(ctx.hostname);
    const selfTsIp = state.tailscaleStatus && state.tailscaleStatus.self && state.tailscaleStatus.self.ip;
    const onlinePeersCount = (state.tailscaleStatus && Number(state.tailscaleStatus.onlinePeers)) || 0;
    const tsLabel = isTsHost
      ? `🌐 TS ${ctx.hostname}`
      : onlinePeersCount > 0
      ? `🌐 TS · ${onlinePeersCount} 台在线`
      : selfTsIp
      ? `🌐 TS ${selfTsIp}`
      : "🌐 Tailscale";

    container.innerHTML = `
      <div class="wbd-brand">
        <div class="wbd-logo">WB</div>
        <div class="wbd-brand-name">Web Bridge 桌面</div>
      </div>

      <div class="wbd-top-center">
        <button type="button" class="wbd-pill-status ${statusClass}" id="top-btn-status" title="点击探测自有服务端连接状态">
          ${escapeHtml(statusText)}
        </button>

        <button type="button" class="wbd-top-btn ${isLocalHost ? "active" : ""}" id="top-host-pc" title="切换本机地址 127.0.0.1">
          本机 127.0.0.1
        </button>
        <button type="button" class="wbd-top-btn ${isMuMuHost ? "active" : ""}" id="top-host-mumu" title="切换 MuMu 宿主机地址 10.0.2.2">
          MuMu 10.0.2.2
        </button>
        <button type="button" class="wbd-top-btn ${isTsHost ? "ts-active" : ""}" id="top-host-ts" title="Tailscale 组网联动：查看本机 100.x 远程入口、发现与切换 Tailnet 节点">
          ${escapeHtml(tsLabel)}
        </button>

        <input
          type="text"
          id="top-url-input"
          class="wbd-top-input"
          value="${escapeHtml(state.agentBaseUrl)}"
          spellcheck="false"
          placeholder="http://127.0.0.1:18999"
          title="自有服务端地址（支持任意 IP / Tailscale 100.x:18999）"
        />
        <button type="button" class="wbd-top-btn" id="top-btn-connect" title="连接并检测当前填写的自有服务端地址">连接</button>
        <button type="button" class="wbd-top-btn" id="top-btn-autoprobe" title="自动探测 127.0.0.1:18999 与 10.0.2.2:18999">自动探测</button>
      </div>

      <div class="wbd-top-right">
        ${
          health.online && !state.runtime.isSelfHosted
            ? `<a class="wbd-top-btn accent" href="${escapeHtml(state.agentBaseUrl)}/" target="_blank" rel="noopener" title="直接在自有服务端地址打开（零跨域、MuMu 最佳体验）">↗ 直连打开</a>`
            : ""
        }
        <button type="button" class="wbd-top-btn" id="top-btn-hot" title="热更新命令模板 JSON">🔄 模板</button>
        <button type="button" class="wbd-top-btn ${health.online ? "accent" : ""}" id="top-btn-pull" title="${
          health.online ? "直接通过自有服务端 (:18999) 拉取最新版并自动重启刷新（无需 59997）" : "拉取仓库最新版本"
        }">${health.online ? "⚡ 更新服务端" : "⚡ 更新"}</button>
      </div>
    `;

    // Contextual alert strip
    let alertHtml = "";
    if (!health.online && state.activeNav !== "tm") {
      if (ctx.isCrossOriginIframe && ctx.policyAllowed === false) {
        alertHtml = `
          <div class="wbd-alert-strip danger">
            <div>⚠️ 检测到 Web Maker 跨源 iframe 拦截本地网络访问。建议点击右侧「去部署自有服务端」启动后，直接访问 <strong>http://127.0.0.1:18999/</strong>（MuMu 访问 <strong>http://10.0.2.2:18999/</strong>，Tailscale 访问 <strong>http://100.x:18999/</strong>）。</div>
            <button type="button" class="btn btn-primary btn-xs" id="strip-goto-tm">🔧 去部署自有服务端</button>
          </div>
        `;
      } else {
        alertHtml = `
          <div class="wbd-alert-strip info">
            <div>🚀 尚未接入本地 WebOS 内核 (<code>${escapeHtml(state.agentBaseUrl)}</code>)。前往「🖥️ 系统」一键全自动点火（内核 + Tailscale + SSHD + 常用软件），或复制 Mini 命令自动接管。</div>
            <div style="display:flex;gap:6px">
              <button type="button" class="btn btn-primary btn-xs" id="strip-goto-tm">🚀 一键全自动点火 WebOS</button>
              <button type="button" class="btn btn-secondary btn-xs" id="strip-use-tm">暂用 59997 通道</button>
            </div>
          </div>
        `;
      }
    }
    alertContainer.innerHTML = alertHtml;

    // Bind topbar events
    container.querySelector("#top-btn-status").onclick = () => onProbeAgent();

    container.querySelector("#top-host-pc").onclick = () => {
      store.setState({
        agentBaseUrl: "http://127.0.0.1:18999",
        tmBaseUrl: "http://127.0.0.1:59997",
        backendMode: "agent"
      });
      onProbeAgent("http://127.0.0.1:18999");
    };

    container.querySelector("#top-host-mumu").onclick = () => {
      store.setState({
        agentBaseUrl: "http://10.0.2.2:18999",
        tmBaseUrl: "http://10.0.2.2:59997",
        backendMode: "agent"
      });
      onProbeAgent("http://10.0.2.2:18999");
    };

    container.querySelector("#top-host-ts").onclick = () => openTailscaleModal();

    const urlInput = container.querySelector("#top-url-input");
    const applyUrl = () => {
      const val = urlInput.value.trim();
      if (!val) return;
      store.setState({ agentBaseUrl: val, backendMode: "agent" });
      onProbeAgent(val);
    };
    container.querySelector("#top-btn-connect").onclick = applyUrl;
    urlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") applyUrl();
    });

    container.querySelector("#top-btn-autoprobe").onclick = () => onAutoDetectAgent();
    container.querySelector("#top-btn-hot").onclick = () => onHotReloadTemplates();
    container.querySelector("#top-btn-pull").onclick = () => {
      if (health.online && typeof onUpgradeOwnServer === "function") {
        onUpgradeOwnServer();
      } else {
        onForceUpdateApp();
      }
    };

    const gotoTm = alertContainer.querySelector("#strip-goto-tm");
    if (gotoTm) gotoTm.onclick = () => store.setState({ activeNav: "webos" });
    const useTm = alertContainer.querySelector("#strip-use-tm");
    if (useTm) {
      useTm.onclick = () => {
        store.setState({ backendMode: "taskmanager" });
        showToast("已临时切换至 59997 通道");
      };
    }
  }

  return { render, openTailscaleModal };
}
