import { escapeHtml, copyTextSafe, showToast } from "./dom.js";
import {
  getDefaultParamsForTemplate,
  compileTemplateCommand,
  shouldRequireConfirm
} from "../core/template-engine.js";

export function createTemplatePanel({
  container,
  store,
  getCatalog,
  getEndpointsConfig,
  onRunCommand,
  onSendToConsole
}) {
  let armedTemplateId = null;
  let armTimer = null;
  const expandedPreviews = new Set();

  // Render static outer frame once so search input never loses Chinese IME focus
  container.innerHTML = `
    <div class="wb-panel">
      <div class="wb-template-toolbar">
        <input
          type="search"
          id="wb-tpl-search"
          class="wb-search-input"
          placeholder="🔍 搜索命令模板、关键字、标签（如 剪贴板 / 端口 / ADB）..."
        />
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="btn btn-primary btn-sm" id="wb-btn-new-tpl">＋ 新建模板</button>
          <button type="button" class="btn btn-ghost btn-sm" id="wb-btn-io-tpl">⇄ 导出/导入模板 JSON</button>
        </div>
      </div>
      <div class="wb-group-tabs" id="wb-group-tabs-slot"></div>
      <div id="wb-cards-slot"></div>
    </div>
  `;

  const searchInput = container.querySelector("#wb-tpl-search");
  const tabsSlot = container.querySelector("#wb-group-tabs-slot");
  const cardsSlot = container.querySelector("#wb-cards-slot");

  searchInput.addEventListener("input", () => {
    store.setState({ searchQuery: searchInput.value }, { persist: false, notify: true });
  });

  container.querySelector("#wb-btn-new-tpl").onclick = () => {
    openTemplateEditorModal({ initialTemplate: null });
  };

  container.querySelector("#wb-btn-io-tpl").onclick = () => {
    openImportExportModal();
  };

  function disarmConfirm() {
    armedTemplateId = null;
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
        const hay = [
          t.title,
          t.subtitle,
          t.command,
          t.groupName,
          ...(Array.isArray(t.tags) ? t.tags : [])
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      });
    }
    return list;
  }

  function renderParamControl(tplId, param, currentVal) {
    const inputId = `param_${tplId}_${param.key}`;
    if (param.type === "select") {
      const opts = (param.options || [])
        .map((opt) => {
          const val = typeof opt === "object" ? opt.value : opt;
          const label = typeof opt === "object" ? opt.label : opt;
          const selected = String(val) === String(currentVal) ? "selected" : "";
          return `<option value="${escapeHtml(val)}" ${selected}>${escapeHtml(label)}</option>`;
        })
        .join("");
      return `
        <div class="wb-param-field">
          <label for="${escapeHtml(inputId)}">${escapeHtml(param.label || param.key)}</label>
          <select id="${escapeHtml(inputId)}" data-tpl-id="${escapeHtml(tplId)}" data-param-key="${escapeHtml(param.key)}">
            ${opts}
          </select>
        </div>
      `;
    }

    if (param.type === "switch") {
      return `
        <div class="wb-param-field" style="display:flex;align-items:center;gap:8px;padding-top:4px">
          <input
            type="checkbox"
            id="${escapeHtml(inputId)}"
            style="width:16px;height:16px"
            data-tpl-id="${escapeHtml(tplId)}"
            data-param-key="${escapeHtml(param.key)}"
            ${currentVal ? "checked" : ""}
          />
          <label for="${escapeHtml(inputId)}" style="margin:0">${escapeHtml(param.label || param.key)}</label>
        </div>
      `;
    }

    if (param.type === "textarea") {
      return `
        <div class="wb-param-field">
          <label for="${escapeHtml(inputId)}">${escapeHtml(param.label || param.key)}</label>
          <textarea
            id="${escapeHtml(inputId)}"
            rows="${escapeHtml(param.rows || 3)}"
            placeholder="${escapeHtml(param.placeholder || "")}"
            spellcheck="false"
            data-tpl-id="${escapeHtml(tplId)}"
            data-param-key="${escapeHtml(param.key)}"
          >${escapeHtml(currentVal)}</textarea>
        </div>
      `;
    }

    const inputType = param.type === "number" ? "number" : "text";
    const minAttr = param.min !== undefined ? `min="${escapeHtml(param.min)}"` : "";
    const maxAttr = param.max !== undefined ? `max="${escapeHtml(param.max)}"` : "";
    return `
      <div class="wb-param-field">
        <label for="${escapeHtml(inputId)}">${escapeHtml(param.label || param.key)}</label>
        <input
          type="${inputType}"
          id="${escapeHtml(inputId)}"
          value="${escapeHtml(currentVal)}"
          placeholder="${escapeHtml(param.placeholder || "")}"
          ${minAttr}
          ${maxAttr}
          spellcheck="false"
          data-tpl-id="${escapeHtml(tplId)}"
          data-param-key="${escapeHtml(param.key)}"
        />
      </div>
    `;
  }

  function render() {
    const state = store.getState();
    const catalog = getCatalog();
    const endpointsConfig = getEndpointsConfig();
    const apis = (endpointsConfig && endpointsConfig.apis) || {};

    if (searchInput.value !== (state.searchQuery || "")) {
      searchInput.value = state.searchQuery || "";
    }

    const favCount = (catalog.allTemplates || []).filter((t) => state.favorites.includes(t.id)).length;
    const groups = catalog.groups || [];

    // Ensure activeGroupId still exists
    let activeGroupId = state.activeGroupId || "all";
    if (
      activeGroupId !== "all" &&
      activeGroupId !== "favorites" &&
      !groups.some((g) => g.id === activeGroupId)
    ) {
      activeGroupId = "all";
    }

    tabsSlot.innerHTML = `
      <button type="button" class="wb-group-tab ${activeGroupId === "all" ? "active" : ""}" data-group-id="all">
        全部 (${(catalog.allTemplates || []).length})
      </button>
      <button type="button" class="wb-group-tab ${activeGroupId === "favorites" ? "active" : ""}" data-group-id="favorites">
        ⭐ 常用收藏 (${favCount})
      </button>
      ${groups
        .map(
          (g) => `
        <button type="button" class="wb-group-tab ${activeGroupId === g.id ? "active" : ""}" data-group-id="${escapeHtml(g.id)}">
          ${escapeHtml(g.icon || "📦")} ${escapeHtml(g.name)} (${g.templates.length})
        </button>
      `
        )
        .join("")}
    `;

    tabsSlot.querySelectorAll("[data-group-id]").forEach((btn) => {
      btn.onclick = () => {
        disarmConfirm();
        store.setState({ activeGroupId: btn.getAttribute("data-group-id") });
      };
    });

    const filtered = filterTemplates(catalog, { ...state, activeGroupId });

    if (filtered.length === 0) {
      cardsSlot.innerHTML = `
        <div style="text-align:center;padding:36px 16px;color:var(--text-muted)">
          没有匹配的命令模板。可清空搜索词，或点击右上角「＋ 新建模板」添加专属命令。
        </div>
      `;
      return;
    }

    cardsSlot.innerHTML = `
      <div class="wb-cards-grid">
        ${filtered
          .map((tpl) => {
            const savedVals = state.paramValues[tpl.id] || {};
            const effectiveVals = getDefaultParamsForTemplate(tpl, savedVals);
            const hasParams = Array.isArray(tpl.params) && tpl.params.length > 0;
            const apiId = tpl.api || endpointsConfig.defaultApi || "ps-exec";
            const apiDef = apis[apiId];
            const apiBadge = (apiDef && apiDef.shortLabel) || apiId;
            const isStarred = state.favorites.includes(tpl.id);
            const needConfirm = shouldRequireConfirm(tpl, effectiveVals);
            const isArmed = armedTemplateId === tpl.id;
            const isRunning = state.runningTaskId === tpl.id;
            const showPreview = expandedPreviews.has(tpl.id);

            let previewCmd = "";
            try {
              previewCmd = compileTemplateCommand(tpl, effectiveVals);
            } catch (e) {
              previewCmd = "# 参数待完善: " + e.message;
            }

            return `
              <div class="wb-tpl-card" data-card-id="${escapeHtml(tpl.id)}">
                <div>
                  <div class="wb-tpl-head">
                    <div class="wb-tpl-title">${escapeHtml(tpl.title)}</div>
                    <div class="wb-tpl-badges">
                      <span class="wb-badge wb-badge-api">${escapeHtml(apiBadge)}</span>
                      <span
                        class="wb-badge wb-badge-danger"
                        data-confirm-badge="${escapeHtml(tpl.id)}"
                        style="${needConfirm ? "" : "display:none"}"
                      >需二次确认</span>
                      <button
                        type="button"
                        class="wb-star-btn ${isStarred ? "starred" : ""}"
                        data-star-id="${escapeHtml(tpl.id)}"
                        title="${isStarred ? "取消收藏" : "加入收藏"}"
                      >⭐</button>
                    </div>
                  </div>
                  <div class="wb-tpl-sub">${escapeHtml(tpl.subtitle || "")}</div>

                  ${
                    hasParams
                      ? `<div class="wb-params-box">
                          ${tpl.params.map((p) => renderParamControl(tpl.id, p, effectiveVals[p.key])).join("")}
                        </div>`
                      : ""
                  }

                  <pre
                    class="wb-cmd-preview"
                    data-preview-for="${escapeHtml(tpl.id)}"
                    style="${showPreview ? "" : "display:none"}"
                  >${escapeHtml(previewCmd)}</pre>
                </div>

                <div class="wb-tpl-foot">
                  <button
                    type="button"
                    class="btn ${isArmed ? "btn-danger-arm" : "btn-primary"} btn-run"
                    data-run-tpl="${escapeHtml(tpl.id)}"
                    ${isRunning ? "disabled" : ""}
                  >
                    ${
                      isRunning
                        ? "⏳ 执行中..."
                        : isArmed
                        ? "⚠️ 再点一次确认执行"
                        : "▶ 立即执行"
                    }
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-toggle-preview="${escapeHtml(tpl.id)}"
                    title="查看实际生成的命令"
                  >{ }</button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-to-console="${escapeHtml(tpl.id)}"
                    title="填入右侧自由终端以便微调"
                  >↗ 终端</button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-edit-tpl="${escapeHtml(tpl.id)}"
                    title="${tpl.isCustom ? "编辑或删除此自定义模板" : "基于此模板克隆为自定义模板"}"
                  >${tpl.isCustom ? "✎" : "⧉"}</button>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;

    bindCardInteractions(catalog);
  }

  function bindCardInteractions(catalog) {
    const tplById = new Map((catalog.allTemplates || []).map((t) => [t.id, t]));

    // Parameter changes update in-place without re-rendering DOM (preserves focus & IME)
    cardsSlot.querySelectorAll("[data-param-key]").forEach((el) => {
      const handler = () => {
        const tplId = el.getAttribute("data-tpl-id");
        const key = el.getAttribute("data-param-key");
        const tpl = tplById.get(tplId);
        if (!tpl) return;

        const value = el.type === "checkbox" ? el.checked : el.value;
        store.setTemplateParam(tplId, key, value);
        disarmConfirm();

        const vals = getDefaultParamsForTemplate(tpl, store.getState().paramValues[tplId] || {});
        const previewEl = cardsSlot.querySelector(`[data-preview-for="${CSS.escape(tplId)}"]`);
        if (previewEl) {
          try {
            previewEl.textContent = compileTemplateCommand(tpl, vals);
          } catch (e) {
            previewEl.textContent = "# 参数待完善: " + e.message;
          }
        }
        const badgeEl = cardsSlot.querySelector(`[data-confirm-badge="${CSS.escape(tplId)}"]`);
        if (badgeEl) {
          badgeEl.style.display = shouldRequireConfirm(tpl, vals) ? "" : "none";
        }
      };
      el.addEventListener("input", handler);
      el.addEventListener("change", handler);
    });

    cardsSlot.querySelectorAll("[data-star-id]").forEach((btn) => {
      btn.onclick = () => {
        store.toggleFavorite(btn.getAttribute("data-star-id"));
      };
    });

    cardsSlot.querySelectorAll("[data-toggle-preview]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute("data-toggle-preview");
        const pre = cardsSlot.querySelector(`[data-preview-for="${CSS.escape(id)}"]`);
        if (!pre) return;
        if (expandedPreviews.has(id)) {
          expandedPreviews.delete(id);
          pre.style.display = "none";
        } else {
          expandedPreviews.add(id);
          pre.style.display = "";
        }
      };
    });

    cardsSlot.querySelectorAll("[data-to-console]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute("data-to-console");
        const tpl = tplById.get(id);
        if (!tpl) return;
        try {
          const vals = getDefaultParamsForTemplate(tpl, store.getState().paramValues[id] || {});
          const cmd = compileTemplateCommand(tpl, vals, { includePrelude: true });
          onSendToConsole({ command: cmd, apiId: tpl.api || "ps-exec", title: tpl.title });
        } catch (err) {
          showToast(err.message);
        }
      };
    });

    cardsSlot.querySelectorAll("[data-edit-tpl]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute("data-edit-tpl");
        const tpl = tplById.get(id);
        if (!tpl) return;
        if (tpl.isCustom) {
          openTemplateEditorModal({ initialTemplate: tpl });
        } else {
          openTemplateEditorModal({
            initialTemplate: {
              ...tpl,
              id: "custom_" + Date.now().toString(36),
              title: tpl.title + " (副本)",
              isCustom: true
            }
          });
        }
      };
    });

    cardsSlot.querySelectorAll("[data-run-tpl]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute("data-run-tpl");
        const tpl = tplById.get(id);
        if (!tpl) return;

        const savedVals = store.getState().paramValues[id] || {};
        let compiled;
        try {
          compiled = compileTemplateCommand(tpl, savedVals, { includePrelude: true });
        } catch (err) {
          showToast("⚠️ " + err.message);
          return;
        }

        const needConfirm = shouldRequireConfirm(tpl, savedVals);
        if (needConfirm && armedTemplateId !== id) {
          disarmConfirm();
          armedTemplateId = id;
          btn.classList.remove("btn-primary");
          btn.classList.add("btn-danger-arm");
          btn.textContent = "⚠️ 再点一次确认执行";
          armTimer = setTimeout(() => {
            disarmConfirm();
            render();
          }, 3500);
          return;
        }

        disarmConfirm();
        // Synchronously pass click gesture into transport layer
        onRunCommand({
          taskId: id,
          title: tpl.title,
          apiId: tpl.api || "ps-exec",
          command: compiled,
          timeoutMs: tpl.timeoutMs
        });
      };
    });
  }

  function openTemplateEditorModal({ initialTemplate }) {
    const endpointsConfig = getEndpointsConfig();
    const apis = (endpointsConfig && endpointsConfig.apis) || {};
    const isEditExisting = Boolean(initialTemplate && store.getState().customTemplates.some((t) => t.id === initialTemplate.id));

    const tpl = initialTemplate || {
      id: "custom_" + Date.now().toString(36),
      title: "",
      subtitle: "",
      api: endpointsConfig.defaultApi || "ps-exec",
      confirm: false,
      params: [],
      command: ""
    };

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal">
        <h3>${isEditExisting ? "编辑自定义模板" : "新建命令模板"}</h3>
        <div class="wb-form-row">
          <label>模板标题 *</label>
          <input type="text" id="m-tpl-title" value="${escapeHtml(tpl.title)}" placeholder="例如：重启测试后台服务" />
        </div>
        <div class="wb-form-row">
          <label>功能说明</label>
          <input type="text" id="m-tpl-sub" value="${escapeHtml(tpl.subtitle || "")}" placeholder="一句话说明用途" />
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div class="wb-form-row">
            <label>绑定调用接口</label>
            <select id="m-tpl-api">
              ${Object.entries(apis)
                .map(
                  ([k, v]) =>
                    `<option value="${escapeHtml(k)}" ${k === tpl.api ? "selected" : ""}>${escapeHtml(v.name || k)}</option>`
                )
                .join("")}
            </select>
          </div>
          <div class="wb-form-row" style="display:flex;align-items:center;gap:8px;padding-top:22px">
            <input type="checkbox" id="m-tpl-confirm" style="width:16px;height:16px" ${tpl.confirm ? "checked" : ""} />
            <label for="m-tpl-confirm" style="margin:0">高危命令（需点两次确认）</label>
          </div>
        </div>
        <div class="wb-form-row">
          <label>命令模板内容 *（支持 <code>{{ps:变量}}</code> 安全转义或 <code>{{num:变量}}</code>）</label>
          <textarea id="m-tpl-cmd" rows="4" style="font-family:var(--font-mono);font-size:12.5px" spellcheck="false" placeholder="whoami">${escapeHtml(tpl.command)}</textarea>
        </div>
        <div class="wb-form-row">
          <label>参数表单定义 JSON（可选，留空为一键直执按钮）</label>
          <textarea id="m-tpl-params" rows="4" style="font-family:var(--font-mono);font-size:12px" spellcheck="false" placeholder='[{"key":"port","label":"端口号","type":"number","default":59997}]'>${escapeHtml(
            tpl.params && tpl.params.length ? JSON.stringify(tpl.params, null, 2) : ""
          )}</textarea>
        </div>
        <div style="display:flex;justify-content:space-between;gap:8px;margin-top:16px">
          <div>
            ${
              isEditExisting
                ? `<button type="button" class="btn btn-danger-arm btn-sm" id="m-btn-del" style="animation:none">删除模板</button>`
                : ""
            }
          </div>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-ghost" id="m-btn-cancel">取消</button>
            <button type="button" class="btn btn-primary" id="m-btn-save">保存模板</button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    backdrop.querySelector("#m-btn-cancel").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };

    const delBtn = backdrop.querySelector("#m-btn-del");
    if (delBtn) {
      delBtn.onclick = () => {
        store.deleteCustomTemplate(tpl.id);
        showToast("已删除自定义模板");
        close();
      };
    }

    backdrop.querySelector("#m-btn-save").onclick = () => {
      const title = backdrop.querySelector("#m-tpl-title").value.trim();
      const subtitle = backdrop.querySelector("#m-tpl-sub").value.trim();
      const api = backdrop.querySelector("#m-tpl-api").value;
      const confirm = backdrop.querySelector("#m-tpl-confirm").checked;
      const command = backdrop.querySelector("#m-tpl-cmd").value;
      const paramsRaw = backdrop.querySelector("#m-tpl-params").value.trim();

      if (!title || !command.trim()) {
        showToast("请填写模板标题与命令内容");
        return;
      }

      let params = [];
      if (paramsRaw) {
        try {
          params = JSON.parse(paramsRaw);
          if (!Array.isArray(params)) throw new Error("必须是数组");
        } catch (err) {
          showToast("参数 JSON 格式错误: " + err.message);
          return;
        }
      }

      store.upsertCustomTemplate({
        id: tpl.id,
        title,
        subtitle,
        api,
        confirm,
        params,
        command,
        tags: ["自定义"]
      });
      store.setState({ activeGroupId: "local-custom" });
      showToast("已保存到「我的自定义」模板");
      close();
    };
  }

  function openImportExportModal() {
    const customList = store.getState().customTemplates || [];
    const exportPayload = JSON.stringify(
      {
        groupId: "custom-pack",
        templates: customList
      },
      null,
      2
    );

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal">
        <h3>模板 JSON 导出与导入</h3>
        <p style="font-size:12.5px;color:var(--text-secondary);margin-top:0">
          可将下方 JSON 直接保存为仓库 <code>templates/*.json</code> 文件实现永久共享，也可粘贴外部模板包一键导入本地。
        </p>
        <div class="wb-form-row">
          <textarea id="m-io-json" rows="11" style="font-family:var(--font-mono);font-size:12px" spellcheck="false">${escapeHtml(exportPayload)}</textarea>
        </div>
        <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-secondary btn-sm" id="m-io-copy">📋 复制 JSON</button>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-ghost" id="m-io-close">关闭</button>
            <button type="button" class="btn btn-primary" id="m-io-import">导入并合并</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    backdrop.querySelector("#m-io-close").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };

    backdrop.querySelector("#m-io-copy").onclick = async () => {
      const ok = await copyTextSafe(backdrop.querySelector("#m-io-json").value);
      showToast(ok ? "已复制模板 JSON" : "复制失败，请手动全选复制");
    };

    backdrop.querySelector("#m-io-import").onclick = () => {
      try {
        const parsed = JSON.parse(backdrop.querySelector("#m-io-json").value);
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.templates) ? parsed.templates : null;
        if (!arr) throw new Error("未找到 templates 数组");
        let count = 0;
        for (const item of arr) {
          if (item && item.title && item.command) {
            store.upsertCustomTemplate({
              id: item.id || "custom_" + Date.now().toString(36) + "_" + count,
              title: item.title,
              subtitle: item.subtitle || "",
              api: item.api || "ps-exec",
              confirm: Boolean(item.confirm),
              params: Array.isArray(item.params) ? item.params : [],
              command: item.command,
              tags: item.tags || ["导入"]
            });
            count++;
          }
        }
        showToast(`成功导入 ${count} 个模板`);
        close();
      } catch (err) {
        showToast("JSON 解析失败: " + err.message);
      }
    };
  }

  return {
    render,
    openTemplateEditorModal
  };
}
