import { escapeHtml, copyTextSafe, showToast } from "./dom.js";
import {
  getDefaultParamsForTemplate,
  compileTemplateCommand,
  shouldRequireConfirm
} from "../core/template-engine.js";
import { isFrontendTemplate, previewFrontendTemplate } from "../core/frontend-lab.js";

export function createCommandView({
  container,
  store,
  getCatalog,
  onRunCommand,
  onRunFrontend,
  onRunMultiThreadDeploy,
  onSendToTerminal,
  onOpenDeployCenter
}) {
  let armedId = null;
  let armTimer = null;
  let showPreview = false;
  let openMsKey = null;
  let msFilterText = "";

  // Render static outer shell once so search input never loses IME focus
  container.innerHTML = `
    <div class="cmd-layout">
      <div class="cmd-header">
        <div class="cmd-search-row">
          <input type="search" id="cmd-search" class="cmd-search-input" placeholder="🔍 过滤命令模板（按名称、标签、内容）..." />
          <button type="button" class="btn btn-primary btn-sm" id="cmd-btn-new">＋ 新建</button>
          <button type="button" class="btn btn-ghost btn-sm" id="cmd-btn-io">⇄ JSON</button>
        </div>
        <div class="cmd-group-pills" id="cmd-pills-slot"></div>
      </div>
      <div class="cmd-split">
        <div class="cmd-list-scroll" id="cmd-list-slot"></div>
        <div class="cmd-inspector" id="cmd-inspector-slot"></div>
      </div>
    </div>
  `;

  const searchInput = container.querySelector("#cmd-search");
  const pillsSlot = container.querySelector("#cmd-pills-slot");
  const listSlot = container.querySelector("#cmd-list-slot");
  const inspectorSlot = container.querySelector("#cmd-inspector-slot");

  searchInput.addEventListener("input", () => {
    store.setState({ searchQuery: searchInput.value }, { persist: false, notify: true });
  });
  container.querySelector("#cmd-btn-new").onclick = () => openEditorModal(null);
  container.querySelector("#cmd-btn-io").onclick = () => openIoModal();

  function disarm() {
    armedId = null;
    if (armTimer) {
      clearTimeout(armTimer);
      armTimer = null;
    }
  }

  function filterTemplates(catalog, state) {
    const q = (state.searchQuery || "").trim().toLowerCase();
    let list = catalog.allTemplates || [];
    if (state.activeGroupId === "favorites") {
      list = list.filter((t) => state.favorites.includes(t.id));
    } else if (state.activeGroupId && state.activeGroupId !== "all") {
      list = list.filter((t) => t.groupId === state.activeGroupId);
    }
    if (q) {
      list = list.filter((t) => {
        const hay = [t.title, t.subtitle, t.command, t.groupName, ...(t.tags || [])]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      });
    }
    return list;
  }

  function renderParamField(tplId, param, val) {
    const inputId = `p_${tplId}_${param.key}`;
    if (param.type === "select") {
      const opts = (param.options || [])
        .map((o) => {
          const v = typeof o === "object" ? o.value : o;
          const l = typeof o === "object" ? o.label : o;
          return `<option value="${escapeHtml(v)}" ${String(v) === String(val) ? "selected" : ""}>${escapeHtml(l)}</option>`;
        })
        .join("");
      return `
        <div class="param-field">
          <label for="${escapeHtml(inputId)}">${escapeHtml(param.label || param.key)}</label>
          <select id="${escapeHtml(inputId)}" data-param-key="${escapeHtml(param.key)}">${opts}</select>
        </div>
      `;
    }
    if (param.type === "switch") {
      return `
        <div class="param-field" style="display:flex;align-items:center;gap:8px">
          <input type="checkbox" id="${escapeHtml(inputId)}" data-param-key="${escapeHtml(param.key)}" style="width:16px;height:16px" ${val ? "checked" : ""} />
          <label for="${escapeHtml(inputId)}" style="margin:0;cursor:pointer">${escapeHtml(param.label || param.key)}</label>
        </div>
      `;
    }
    if (param.type === "multiselect") {
      const checkedArr = Array.isArray(val) ? val : String(val || "").split(",").filter(Boolean);
      const checkedSet = new Set(checkedArr);
      const opts = param.options || [];
      const optLabelMap = new Map(
        opts.map((o) => [typeof o === "object" ? String(o.value) : String(o), typeof o === "object" ? String(o.label) : String(o)])
      );
      const isOpen = openMsKey === param.key;
      const q = msFilterText.trim().toLowerCase();
      const filteredOpts = q
        ? opts.filter((o) => {
            const l = (typeof o === "object" ? o.label : o).toLowerCase();
            const v = (typeof o === "object" ? o.value : o).toLowerCase();
            return l.includes(q) || v.includes(q);
          })
        : opts;

      return `
        <div class="param-field ms-wrap" data-ms-key="${escapeHtml(param.key)}">
          <label>${escapeHtml(param.label || param.key)}（已选 ${checkedArr.length}/${opts.length}）</label>
          <div class="ms-trigger" data-ms-toggle="${escapeHtml(param.key)}">
            <div class="ms-chips">
              ${
                checkedArr.length === 0
                  ? `<span style="color:var(--text-muted);font-size:12px">点击下拉框勾选一个或多个软件...</span>`
                  : checkedArr
                      .map((v) => {
                        const shortLbl = (optLabelMap.get(v) || v).split(" ")[0];
                        return `<span class="ms-chip">${escapeHtml(shortLbl)}<button type="button" data-ms-rm="${escapeHtml(param.key)}" data-ms-val="${escapeHtml(v)}" title="移除">×</button></span>`;
                      })
                      .join("")
              }
            </div>
            <span style="font-size:11px;color:var(--text-muted);flex-shrink:0">${isOpen ? "▲" : "▼"}</span>
          </div>
          ${
            isOpen
              ? `<div class="ms-menu">
                   <div style="display:flex;gap:6px;align-items:center">
                     <input type="search" class="fs-path-input" style="height:28px;font-size:12px" data-ms-search="${escapeHtml(param.key)}" value="${escapeHtml(msFilterText)}" placeholder="搜索软件名..." />
                     <button type="button" class="btn btn-ghost btn-xs" data-cl-all="${escapeHtml(param.key)}">全选</button>
                     <button type="button" class="btn btn-ghost btn-xs" data-cl-none="${escapeHtml(param.key)}">清空</button>
                     <button type="button" class="btn btn-primary btn-xs" data-ms-done="${escapeHtml(param.key)}">完成</button>
                   </div>
                   <div class="ms-menu-list">
                     ${filteredOpts
                       .map((o) => {
                         const v = typeof o === "object" ? o.value : o;
                         const l = typeof o === "object" ? o.label : o;
                         return `
                           <label class="checklist-item">
                             <input type="checkbox" data-cl-item="${escapeHtml(param.key)}" value="${escapeHtml(v)}" ${checkedSet.has(v) ? "checked" : ""} />
                             <span>${escapeHtml(l)}</span>
                           </label>
                         `;
                       })
                       .join("")}
                   </div>
                 </div>`
              : ""
          }
        </div>
      `;
    }
    if (param.type === "checklist") {
      const checkedSet = new Set(Array.isArray(val) ? val : String(val || "").split(",").filter(Boolean));
      const opts = param.options || [];
      return `
        <div class="param-field" data-checklist-key="${escapeHtml(param.key)}">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px">
            <label style="margin:0">${escapeHtml(param.label || param.key)} (<span data-cl-count="${escapeHtml(param.key)}">${checkedSet.size}</span>/${opts.length})</label>
            <div style="display:flex;gap:4px">
              <button type="button" class="btn btn-ghost btn-xs" data-cl-all="${escapeHtml(param.key)}">全选</button>
              <button type="button" class="btn btn-ghost btn-xs" data-cl-none="${escapeHtml(param.key)}">清空</button>
            </div>
          </div>
          <div class="checklist-grid">
            ${opts
              .map((o) => {
                const v = typeof o === "object" ? o.value : o;
                const l = typeof o === "object" ? o.label : o;
                return `
                  <label class="checklist-item">
                    <input type="checkbox" data-cl-item="${escapeHtml(param.key)}" value="${escapeHtml(v)}" ${checkedSet.has(v) ? "checked" : ""} />
                    <span>${escapeHtml(l)}</span>
                  </label>
                `;
              })
              .join("")}
          </div>
        </div>
      `;
    }
    if (param.type === "textarea") {
      return `
        <div class="param-field">
          <label for="${escapeHtml(inputId)}">${escapeHtml(param.label || param.key)}</label>
          <textarea id="${escapeHtml(inputId)}" rows="${escapeHtml(param.rows || 3)}" spellcheck="false" placeholder="${escapeHtml(param.placeholder || "")}" data-param-key="${escapeHtml(param.key)}">${escapeHtml(val)}</textarea>
        </div>
      `;
    }
    return `
      <div class="param-field">
        <label for="${escapeHtml(inputId)}">${escapeHtml(param.label || param.key)}</label>
        <input
          type="${param.type === "number" ? "number" : "text"}"
          id="${escapeHtml(inputId)}"
          value="${escapeHtml(val)}"
          placeholder="${escapeHtml(param.placeholder || "")}"
          ${param.min !== undefined ? `min="${escapeHtml(param.min)}"` : ""}
          ${param.max !== undefined ? `max="${escapeHtml(param.max)}"` : ""}
          spellcheck="false"
          data-param-key="${escapeHtml(param.key)}"
        />
      </div>
    `;
  }

  function buildPreviewText(tpl, vals, strictTm) {
    if (isFrontendTemplate(tpl)) {
      return previewFrontendTemplate(tpl, vals);
    }
    try {
      return compileTemplateCommand(tpl, vals, { includePrelude: false, strictTaskManager: strictTm });
    } catch (e) {
      return "# " + e.message;
    }
  }

  function executeTemplate(tpl) {
    const state = store.getState();
    const savedVals = state.paramValues[tpl.id] || {};
    const vals = getDefaultParamsForTemplate(tpl, savedVals);

    // Pure-frontend templates (api: "frontend") run entirely in the browser — never touch :18999 / :59997
    if (isFrontendTemplate(tpl)) {
      if (typeof onRunFrontend === "function") {
        onRunFrontend({ template: tpl, values: vals });
      } else {
        showToast("当前环境不支持纯前端执行");
      }
      return;
    }

    // If this is the unified software deploy card and :18999 is online, run true Python ThreadPoolExecutor deploy!
    if (
      tpl.useDeployEngine &&
      state.backendMode === "agent" &&
      state.agentHealth &&
      state.agentHealth.online &&
      typeof onRunMultiThreadDeploy === "function"
    ) {
      const selectedIds = Array.isArray(vals.items) ? vals.items : String(vals.items || "").split(",").filter(Boolean);
      if (!selectedIds.length) {
        showToast("⚠️ 请至少勾选一个软件");
        return;
      }
      onRunMultiThreadDeploy({
        selectedIds,
        mode: vals.installMode || "direct",
        mirror: vals.mirrorPrefix ?? "https://gh-proxy.com/",
        concurrency: Number(vals.concurrency) || 4,
        autoLaunch: Boolean(vals.autoLaunch)
      });
      return;
    }

    const strictTm = state.backendMode === "taskmanager";
    let compiled;
    try {
      compiled = compileTemplateCommand(tpl, savedVals, {
        includePrelude: true,
        strictTaskManager: strictTm
      });
    } catch (err) {
      showToast("⚠️ " + err.message, 3600);
      return;
    }

    const shell = tpl.api === "cmd-exec" ? "cmd" : "ps";
    onRunCommand({
      title: tpl.title,
      command: compiled,
      shell,
      timeoutMs: tpl.timeoutMs
    });
  }

  function renderInspector(tpl, state) {
    if (!tpl) {
      inspectorSlot.innerHTML = `
        <div style="margin:auto;text-align:center;color:var(--text-muted);padding:24px">
          👈 在左侧列表点选任意命令，即可在此配置参数并运行到右侧常驻终端。
        </div>
      `;
      return;
    }

    const savedVals = state.paramValues[tpl.id] || {};
    const vals = getDefaultParamsForTemplate(tpl, savedVals);
    const hasParams = Array.isArray(tpl.params) && tpl.params.length > 0;
    const isStarred = state.favorites.includes(tpl.id);
    const needConfirm = shouldRequireConfirm(tpl, vals);
    const isArmed = armedId === tpl.id;
    const isFe = isFrontendTemplate(tpl);
    const isRunning = Boolean(state.runningTask) && !isFe;
    const strictTm = state.backendMode === "taskmanager";

    const previewText = buildPreviewText(tpl, vals, strictTm);

    inspectorSlot.innerHTML = `
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px">
        <div>
          <h3 class="cmd-inspector-title">${escapeHtml(tpl.title)}</h3>
          <p class="cmd-inspector-sub">${escapeHtml(tpl.subtitle || "")}</p>
        </div>
        <button type="button" class="btn btn-ghost btn-xs" id="insp-star" title="收藏/取消收藏">
          ${isStarred ? "⭐ 已收藏" : "☆ 收藏"}
        </button>
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <span class="badge badge-blue">${escapeHtml(tpl.groupIcon || "📦")} ${escapeHtml(tpl.groupName || "")}</span>
        ${
          isFe
            ? `<span class="badge badge-green">🧩 纯前端 · 无需后端</span>`
            : `<span class="badge">${tpl.api === "cmd-exec" ? "CMD" : "PowerShell"}</span>`
        }
        ${tpl.usePrelude && !isFe ? `<span class="badge">prelude</span>` : ""}
        ${needConfirm ? `<span class="badge badge-red" id="insp-confirm-badge">需二次确认</span>` : `<span class="badge badge-red" id="insp-confirm-badge" style="display:none">需二次确认</span>`}
      </div>

      ${
        isFe
          ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:7px;padding:8px 10px;font-size:12px;color:#065f46">
               💡 此卡片完全在浏览器内执行，<strong>不会请求 :18999 / :59997 后端</strong>；即使后端不可达（沙箱/静态预览）也能运行，结果输出到右侧终端。
             </div>`
          : ""
      }

      ${
        tpl.openDeployCenter
          ? `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:7px;padding:8px 10px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
               <span style="font-size:12px;color:#1e40af">💡 需要<strong>增删自定义软件</strong>或配置 <strong>Git账户 / SSH公钥 / Tailscale Key / 环境变量</strong>？</span>
               <button type="button" class="btn btn-primary btn-xs" id="insp-open-deploy">⚙️ 打开装机与环境配置中心</button>
             </div>`
          : ""
      }

      ${
        hasParams
          ? `<div class="param-box">${tpl.params.map((p) => renderParamField(tpl.id, p, vals[p.key])).join("")}</div>`
          : `<div style="font-size:12px;color:var(--text-muted);background:var(--bg-subtle);padding:8px 10px;border-radius:6px;border:1px solid var(--border)">
               无需填写参数，点击下方按钮即可直接在右侧终端运行。
             </div>`
      }

      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button
          type="button"
          class="btn ${isArmed ? "btn-danger" : "btn-primary"}"
          id="insp-run"
          style="flex:1;min-height:38px"
          ${isRunning ? "disabled" : ""}
        >
          ${isRunning ? "⏳ 终端执行中..." : isArmed ? "⚠️ 再点一次确认执行" : isFe ? "▶ 在浏览器内执行（无需后端）" : "▶ 执行到右侧终端"}
        </button>
        ${
          isFe
            ? ""
            : `<button type="button" class="btn btn-secondary" id="insp-draft" title="填入右侧终端输入框以便手动微调">↗ 填入终端</button>`
        }
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;border-top:1px solid var(--border);padding-top:10px">
        <button type="button" class="btn btn-ghost btn-xs" id="insp-toggle-preview">${showPreview ? "隐藏命令源码" : isFe ? "{ } 查看动作说明" : "{ } 查看命令源码"}</button>
        <button type="button" class="btn btn-ghost btn-xs" id="insp-edit">${tpl.isCustom ? "✎ 编辑/删除模板" : "⧉ 克隆为自定义模板"}</button>
      </div>

      <pre class="cmd-preview-code" id="insp-preview" style="${showPreview ? "" : "display:none"}">${escapeHtml(previewText)}</pre>
    `;

    // In-place parameter bindings (preserves input focus & Chinese IME!)
    inspectorSlot.querySelectorAll("[data-param-key]").forEach((el) => {
      const update = () => {
        const key = el.getAttribute("data-param-key");
        const val = el.type === "checkbox" ? el.checked : el.value;
        store.setTemplateParam(tpl.id, key, val);
        disarm();
        const nextVals = getDefaultParamsForTemplate(tpl, store.getState().paramValues[tpl.id] || {});
        const pre = inspectorSlot.querySelector("#insp-preview");
        if (pre) {
          pre.textContent = buildPreviewText(tpl, nextVals, store.getState().backendMode === "taskmanager");
        }
        const badge = inspectorSlot.querySelector("#insp-confirm-badge");
        if (badge) {
          badge.style.display = shouldRequireConfirm(tpl, nextVals) ? "" : "none";
        }
      };
      el.addEventListener("input", update);
      el.addEventListener("change", update);
    });

    // Multi-select dropdown & checklist bindings
    const syncChecklist = (key, rerender = false) => {
      const curState = store.getState();
      const paramDef = (tpl.params || []).find((p) => p.key === key);
      const curArr = Array.isArray((curState.paramValues[tpl.id] || {})[key])
        ? [...curState.paramValues[tpl.id][key]]
        : Array.isArray(paramDef && paramDef.default)
        ? [...paramDef.default]
        : [];
      const set = new Set(curArr);
      inspectorSlot.querySelectorAll(`[data-cl-item="${key}"]`).forEach((c) => {
        if (c.checked) set.add(c.value);
        else set.delete(c.value);
      });
      const checked = Array.from(set);
      store.setTemplateParam(tpl.id, key, checked);
      disarm();
      if (rerender) {
        renderInspector(tpl, store.getState());
        return;
      }
      const cntEl = inspectorSlot.querySelector(`[data-cl-count="${key}"]`);
      if (cntEl) cntEl.textContent = String(checked.length);
      const nextVals = getDefaultParamsForTemplate(tpl, store.getState().paramValues[tpl.id] || {});
      const pre = inspectorSlot.querySelector("#insp-preview");
      if (pre) {
        pre.textContent = buildPreviewText(tpl, nextVals, store.getState().backendMode === "taskmanager");
      }
    };

    inspectorSlot.querySelectorAll("[data-ms-toggle]").forEach((el) => {
      el.onclick = (e) => {
        if (e.target.closest("[data-ms-rm]")) return;
        const key = el.getAttribute("data-ms-toggle");
        openMsKey = openMsKey === key ? null : key;
        msFilterText = "";
        renderInspector(tpl, store.getState());
      };
    });
    inspectorSlot.querySelectorAll("[data-ms-done]").forEach((btn) => {
      btn.onclick = () => {
        openMsKey = null;
        msFilterText = "";
        renderInspector(tpl, store.getState());
      };
    });
    inspectorSlot.querySelectorAll("[data-ms-rm]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const key = btn.getAttribute("data-ms-rm");
        const rmVal = btn.getAttribute("data-ms-val");
        const curVals = getDefaultParamsForTemplate(tpl, store.getState().paramValues[tpl.id] || {});
        const next = (Array.isArray(curVals[key]) ? curVals[key] : []).filter((v) => v !== rmVal);
        store.setTemplateParam(tpl.id, key, next);
        renderInspector(tpl, store.getState());
      };
    });
    inspectorSlot.querySelectorAll("[data-ms-search]").forEach((inp) => {
      inp.addEventListener("input", () => {
        msFilterText = inp.value;
        renderInspector(tpl, store.getState());
        const nextInp = inspectorSlot.querySelector(`[data-ms-search="${inp.getAttribute("data-ms-search")}"]`);
        if (nextInp) {
          nextInp.focus();
          nextInp.setSelectionRange(nextInp.value.length, nextInp.value.length);
        }
      });
    });

    inspectorSlot.querySelectorAll("[data-cl-item]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const key = cb.getAttribute("data-cl-item");
        syncChecklist(key, Boolean(openMsKey === key));
      });
    });
    inspectorSlot.querySelectorAll("[data-cl-all]").forEach((btn) => {
      btn.onclick = () => {
        const key = btn.getAttribute("data-cl-all");
        const pDef = (tpl.params || []).find((p) => p.key === key);
        const allVals = ((pDef && pDef.options) || []).map((o) => (typeof o === "object" ? o.value : o));
        store.setTemplateParam(tpl.id, key, allVals);
        renderInspector(tpl, store.getState());
      };
    });
    inspectorSlot.querySelectorAll("[data-cl-none]").forEach((btn) => {
      btn.onclick = () => {
        const key = btn.getAttribute("data-cl-none");
        store.setTemplateParam(tpl.id, key, []);
        renderInspector(tpl, store.getState());
      };
    });

    const deployJump = inspectorSlot.querySelector("#insp-open-deploy");
    if (deployJump && typeof onOpenDeployCenter === "function") {
      deployJump.onclick = () => onOpenDeployCenter();
    }

    inspectorSlot.querySelector("#insp-star").onclick = () => store.toggleFavorite(tpl.id);

    inspectorSlot.querySelector("#insp-toggle-preview").onclick = () => {
      showPreview = !showPreview;
      renderInspector(tpl, store.getState());
    };

    const draftBtn = inspectorSlot.querySelector("#insp-draft");
    if (draftBtn) {
      draftBtn.onclick = () => {
        try {
          const curVals = store.getState().paramValues[tpl.id] || {};
          const cmd = compileTemplateCommand(tpl, curVals, {
            includePrelude: true,
            strictTaskManager: false
          });
          onSendToTerminal({ command: cmd, shell: tpl.api === "cmd-exec" ? "cmd" : "ps" });
        } catch (err) {
          showToast(err.message);
        }
      };
    }

    inspectorSlot.querySelector("#insp-edit").onclick = () => {
      if (tpl.isCustom) {
        openEditorModal(tpl);
      } else {
        openEditorModal({
          ...tpl,
          id: "custom_" + Date.now().toString(36),
          title: tpl.title + " (副本)",
          isCustom: true
        });
      }
    };

    const runBtn = inspectorSlot.querySelector("#insp-run");
    runBtn.onclick = () => {
      const curVals = store.getState().paramValues[tpl.id] || {};
      if (shouldRequireConfirm(tpl, curVals) && armedId !== tpl.id) {
        disarm();
        armedId = tpl.id;
        runBtn.className = "btn btn-danger";
        runBtn.textContent = "⚠️ 再点一次确认执行";
        armTimer = setTimeout(() => {
          disarm();
          renderInspector(tpl, store.getState());
        }, 3500);
        return;
      }
      disarm();
      executeTemplate(tpl);
    };
  }

  function render() {
    const state = store.getState();
    const catalog = getCatalog();

    if (searchInput.value !== (state.searchQuery || "")) {
      searchInput.value = state.searchQuery || "";
    }

    const groups = catalog.groups || [];
    const all = catalog.allTemplates || [];
    const favCount = all.filter((t) => state.favorites.includes(t.id)).length;
    let activeGroupId = state.activeGroupId || "all";
    if (activeGroupId !== "all" && activeGroupId !== "favorites" && !groups.some((g) => g.id === activeGroupId)) {
      activeGroupId = "all";
    }

    pillsSlot.innerHTML = `
      <button type="button" class="cmd-pill ${activeGroupId === "all" ? "active" : ""}" data-gid="all">全部 (${all.length})</button>
      <button type="button" class="cmd-pill ${activeGroupId === "favorites" ? "active" : ""}" data-gid="favorites">⭐ 收藏 (${favCount})</button>
      ${groups
        .map(
          (g) =>
            `<button type="button" class="cmd-pill ${activeGroupId === g.id ? "active" : ""}" data-gid="${escapeHtml(g.id)}">${escapeHtml(
              g.icon || "📦"
            )} ${escapeHtml(g.name)} (${g.templates.length})</button>`
        )
        .join("")}
    `;
    pillsSlot.querySelectorAll("[data-gid]").forEach((btn) => {
      btn.onclick = () => {
        disarm();
        store.setState({ activeGroupId: btn.getAttribute("data-gid") });
      };
    });

    const filtered = filterTemplates(catalog, { ...state, activeGroupId });
    let selectedTpl = filtered.find((t) => t.id === state.selectedTemplateId) || filtered[0] || null;
    if (selectedTpl && selectedTpl.id !== state.selectedTemplateId) {
      store.setState({ selectedTemplateId: selectedTpl.id }, { persist: true, notify: false });
    }

    if (filtered.length === 0) {
      listSlot.innerHTML = `<div style="padding:24px 10px;text-align:center;color:var(--text-muted)">无匹配模板</div>`;
    } else {
      listSlot.innerHTML = filtered
        .map((tpl) => {
          const isSel = selectedTpl && selectedTpl.id === tpl.id;
          const isStar = state.favorites.includes(tpl.id);
          const hasParams = Array.isArray(tpl.params) && tpl.params.length > 0;
          const needConfirm = Boolean(tpl.confirm || tpl.confirmWhen);
          const rowFe = isFrontendTemplate(tpl);
          return `
            <div class="cmd-row ${isSel ? "selected" : ""}" data-select-id="${escapeHtml(tpl.id)}">
              <div class="cmd-row-main">
                <div class="cmd-row-title">${escapeHtml(tpl.title)}</div>
                <div class="cmd-row-meta">
                  <span>${escapeHtml(tpl.groupIcon || "📦")} ${escapeHtml(tpl.groupName || "")}</span>
                  ${rowFe ? `<span style="color:#047857">· 纯前端/离线</span>` : hasParams ? `<span>· ${tpl.params.length} 参数</span>` : `<span>· 一键直执</span>`}
                  ${needConfirm ? `<span style="color:#dc2626">· 需确认</span>` : ""}
                </div>
              </div>
              <div class="cmd-row-actions">
                ${
                  !hasParams && !needConfirm
                    ? `<button type="button" class="btn btn-primary btn-xs" data-quick-run="${escapeHtml(tpl.id)}" title="立即运行">▶</button>`
                    : ""
                }
                <button type="button" class="btn btn-ghost btn-xs" data-row-star="${escapeHtml(tpl.id)}" title="收藏" style="opacity:${isStar ? 1 : 0.4}">⭐</button>
              </div>
            </div>
          `;
        })
        .join("");

      const tplMap = new Map(filtered.map((t) => [t.id, t]));
      listSlot.querySelectorAll("[data-select-id]").forEach((row) => {
        row.onclick = (e) => {
          if (e.target.closest("button")) return;
          disarm();
          const id = row.getAttribute("data-select-id");
          store.setState({ selectedTemplateId: id });
        };
      });
      listSlot.querySelectorAll("[data-row-star]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          store.toggleFavorite(btn.getAttribute("data-row-star"));
        };
      });
      listSlot.querySelectorAll("[data-quick-run]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const tpl = tplMap.get(btn.getAttribute("data-quick-run"));
          if (tpl) {
            store.setState({ selectedTemplateId: tpl.id }, { persist: true, notify: false });
            executeTemplate(tpl);
          }
        };
      });
    }

    renderInspector(selectedTpl, store.getState());
  }

  function openEditorModal(initialTpl) {
    const isEdit = Boolean(initialTpl && store.getState().customTemplates.some((t) => t.id === initialTpl.id));
    const tpl = initialTpl || {
      id: "custom_" + Date.now().toString(36),
      title: "",
      subtitle: "",
      api: "ps-exec",
      confirm: false,
      params: [],
      command: ""
    };

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal">
        <h3 style="margin:0 0 12px">${isEdit ? "编辑自定义模板" : "新建命令模板"}</h3>
        <div class="wb-form-row">
          <label>模板标题 *</label>
          <input type="text" id="m-title" value="${escapeHtml(tpl.title)}" placeholder="例如：查看端口占用" />
        </div>
        <div class="wb-form-row">
          <label>功能说明</label>
          <input type="text" id="m-sub" value="${escapeHtml(tpl.subtitle || "")}" />
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <div class="wb-form-row">
            <label>Shell 类型</label>
            <select id="m-api">
              <option value="ps-exec" ${tpl.api !== "cmd-exec" ? "selected" : ""}>PowerShell</option>
              <option value="cmd-exec" ${tpl.api === "cmd-exec" ? "selected" : ""}>CMD</option>
            </select>
          </div>
          <div class="wb-form-row" style="display:flex;align-items:center;gap:6px;padding-top:20px">
            <input type="checkbox" id="m-confirm" style="width:16px;height:16px" ${tpl.confirm ? "checked" : ""} />
            <label for="m-confirm" style="margin:0">需二次确认</label>
          </div>
        </div>
        <div class="wb-form-row">
          <label>命令内容 *（支持 {{ps:变量}} / {{num:变量}} / {{b64:变量}}）</label>
          <textarea id="m-cmd" rows="4" style="font-family:var(--font-mono);font-size:12px" spellcheck="false">${escapeHtml(tpl.command)}</textarea>
        </div>
        <div class="wb-form-row">
          <label>参数定义 JSON（可选）</label>
          <textarea id="m-params" rows="3" style="font-family:var(--font-mono);font-size:12px" spellcheck="false">${escapeHtml(
            tpl.params && tpl.params.length ? JSON.stringify(tpl.params, null, 2) : ""
          )}</textarea>
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:12px">
          <div>${isEdit ? `<button type="button" class="btn btn-danger btn-sm" id="m-del">删除</button>` : ""}</div>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-ghost" id="m-cancel">取消</button>
            <button type="button" class="btn btn-primary" id="m-save">保存</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector("#m-cancel").onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };

    const delBtn = backdrop.querySelector("#m-del");
    if (delBtn) {
      delBtn.onclick = () => {
        store.deleteCustomTemplate(tpl.id);
        showToast("已删除自定义模板");
        close();
      };
    }

    backdrop.querySelector("#m-save").onclick = () => {
      const title = backdrop.querySelector("#m-title").value.trim();
      const command = backdrop.querySelector("#m-cmd").value;
      if (!title || !command.trim()) {
        showToast("请填写标题与命令");
        return;
      }
      let params = [];
      const pRaw = backdrop.querySelector("#m-params").value.trim();
      if (pRaw) {
        try {
          params = JSON.parse(pRaw);
          if (!Array.isArray(params)) throw new Error("必须是数组");
        } catch (err) {
          showToast("参数 JSON 错误: " + err.message);
          return;
        }
      }
      store.upsertCustomTemplate({
        id: tpl.id,
        title,
        subtitle: backdrop.querySelector("#m-sub").value.trim(),
        api: backdrop.querySelector("#m-api").value,
        confirm: backdrop.querySelector("#m-confirm").checked,
        params,
        command,
        tags: ["自定义"]
      });
      store.setState({ activeGroupId: "local-custom", selectedTemplateId: tpl.id });
      showToast("模板已保存");
      close();
    };
  }

  function openIoModal() {
    const payload = JSON.stringify({ groupId: "custom-pack", templates: store.getState().customTemplates || [] }, null, 2);
    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal">
        <h3 style="margin:0 0 8px">导入 / 导出自定义模板 JSON</h3>
        <textarea id="m-io" rows="10" style="width:100%;font-family:var(--font-mono);font-size:12px" spellcheck="false">${escapeHtml(payload)}</textarea>
        <div style="display:flex;justify-content:space-between;margin-top:12px">
          <button type="button" class="btn btn-secondary btn-sm" id="m-copy">📋 复制</button>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-ghost" id="m-close">关闭</button>
            <button type="button" class="btn btn-primary" id="m-import">导入合并</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector("#m-close").onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
    backdrop.querySelector("#m-copy").onclick = async () => {
      const ok = await copyTextSafe(backdrop.querySelector("#m-io").value);
      showToast(ok ? "已复制 JSON" : "复制失败");
    };
    backdrop.querySelector("#m-import").onclick = () => {
      try {
        const parsed = JSON.parse(backdrop.querySelector("#m-io").value);
        const arr = Array.isArray(parsed) ? parsed : parsed.templates;
        if (!Array.isArray(arr)) throw new Error("缺少 templates 数组");
        let n = 0;
        for (const item of arr) {
          if (item && item.title && item.command) {
            store.upsertCustomTemplate({
              id: item.id || "custom_" + Date.now().toString(36) + "_" + n,
              title: item.title,
              subtitle: item.subtitle || "",
              api: item.api || "ps-exec",
              confirm: Boolean(item.confirm),
              params: Array.isArray(item.params) ? item.params : [],
              command: item.command
            });
            n++;
          }
        }
        showToast(`成功导入 ${n} 条模板`);
        close();
      } catch (err) {
        showToast("JSON 格式错误: " + err.message);
      }
    };
  }

  return { render, openEditorModal };
}
