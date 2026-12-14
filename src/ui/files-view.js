import { escapeHtml, formatBytes, formatUnixTime, showToast } from "./dom.js";
import { agentGet, agentPost, getAgentDownloadUrl } from "../core/transport.js";

const TEXT_EXTS = new Set([
  ".txt", ".md", ".json", ".toml", ".yaml", ".yml", ".ini", ".cfg", ".conf", ".log", ".env",
  ".ps1", ".psm1", ".py", ".js", ".mjs", ".ts", ".css", ".html", ".htm", ".xml", ".csv",
  ".bat", ".cmd", ".sh", ".lua", ".sql", ".c", ".cpp", ".h", ".go", ".rs", ".java", ".reg", ""
]);

const RUNNABLE_EXTS = new Set([".ps1", ".py", ".bat", ".cmd", ".exe"]);

export function createFilesView({ container, store, onRunInTerminal, onOpenTerminalHere }) {
  let listing = null; // { path, parent, entries }
  let drivesInfo = { drives: [], bookmarks: [] };
  let loading = false;
  let errorMsg = "";
  let filterText = "";
  let loadedOnce = false;

  async function refreshDrives() {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) return;
    try {
      const data = await agentGet(s.agentBaseUrl, s.agentToken, "/api/fs/drives");
      drivesInfo = { drives: data.drives || [], bookmarks: data.bookmarks || [] };
    } catch (_) {}
  }

  async function loadDir(targetPath) {
    const s = store.getState();
    if (!s.agentHealth || !s.agentHealth.online) {
      errorMsg = "请先启动并连接自有服务端 (:18999) 后使用 Web 文件管理器。";
      render();
      return;
    }
    const dir = targetPath || s.fsPath || (s.agentHealth.info && s.agentHealth.info.downloads) || "";
    loading = true;
    errorMsg = "";
    render();
    try {
      if (!drivesInfo.drives.length) await refreshDrives();
      const data = await agentGet(s.agentBaseUrl, s.agentToken, "/api/fs/list", { path: dir });
      listing = data;
      loadedOnce = true;
      store.setState({ fsPath: data.path }, { persist: true, notify: false });
    } catch (err) {
      errorMsg = err.message;
    } finally {
      loading = false;
      render();
    }
  }

  async function openFileForEdit(filePath) {
    const s = store.getState();
    try {
      const data = await agentGet(s.agentBaseUrl, s.agentToken, "/api/fs/read", { path: filePath });
      store.setState({
        openFile: {
          path: data.path,
          name: data.name,
          content: data.content,
          savedContent: data.content,
          encoding: data.encoding || "utf-8",
          dirty: false
        }
      });
    } catch (err) {
      showToast("无法打开编辑: " + err.message, 3200);
    }
  }

  async function saveOpenFile({ runAfter = false } = {}) {
    const s = store.getState();
    const f = s.openFile;
    if (!f) return;
    const editorEl = container.querySelector("#wb-editor-textarea");
    const encEl = container.querySelector("#wb-editor-enc");
    const bakEl = container.querySelector("#wb-editor-bak");
    const content = editorEl ? editorEl.value : f.content;
    const encoding = encEl ? encEl.value : f.encoding;
    const backup = bakEl ? bakEl.checked : false;

    try {
      const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/fs/write", {
        path: f.path,
        content,
        encoding,
        backup
      });
      store.setState({
        openFile: { ...f, content, savedContent: content, encoding, dirty: false }
      });
      showToast(`✅ 已保存 ${f.name} (${formatBytes(res.size)})`);
      if (runAfter) {
        runFileEntry({ path: f.path, name: f.name, ext: "." + f.name.split(".").pop().toLowerCase() });
      }
    } catch (err) {
      showToast("保存失败: " + err.message, 3200);
    }
  }

  async function runFileEntry(entry) {
    const s = store.getState();
    const ext = (entry.ext || "").toLowerCase();
    const dir = entry.path.replace(/[\\/][^\\/]+$/, "");

    if (ext === ".exe") {
      try {
        const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/launch", { path: entry.path, cwd: dir });
        showToast(`🚀 已启动 ${entry.name}${res.pid ? " (PID " + res.pid + ")" : ""}`);
      } catch (err) {
        showToast("启动失败: " + err.message, 3200);
      }
      return;
    }

    if (ext === ".ps1") {
      onRunInTerminal({
        title: `运行 ${entry.name}`,
        shell: "ps",
        cwd: dir,
        command: `& '${entry.path.replace(/'/g, "''")}'`
      });
    } else if (ext === ".py") {
      onRunInTerminal({
        title: `运行 ${entry.name}`,
        shell: "ps",
        cwd: dir,
        command: `python -u '${entry.path.replace(/'/g, "''")}'`
      });
    } else if (ext === ".bat" || ext === ".cmd") {
      onRunInTerminal({
        title: `运行 ${entry.name}`,
        shell: "cmd",
        cwd: dir,
        command: `call "${entry.path}"`
      });
    } else {
      try {
        await agentPost(s.agentBaseUrl, s.agentToken, "/api/launch", { path: entry.path, cwd: dir });
        showToast(`🚀 已唤起 ${entry.name}`);
      } catch (err) {
        showToast("打开失败: " + err.message);
      }
    }
  }

  function renderEditor(openFile) {
    const ext = ("." + (openFile.name.split(".").pop() || "")).toLowerCase();
    const canRun = RUNNABLE_EXTS.has(ext) && ext !== ".exe";

    container.innerHTML = `
      <div class="editor-wrap">
        <div class="editor-bar">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">
            <button type="button" class="wbd-top-btn" id="ed-back">← 返回目录</button>
            <strong style="font-family:var(--font-mono);font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(openFile.path)}">
              ✏️ ${escapeHtml(openFile.path)} ${openFile.dirty ? "●" : ""}
            </strong>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <select id="wb-editor-enc" class="wbd-top-btn" style="padding:0 6px">
              <option value="utf-8" ${openFile.encoding === "utf-8" ? "selected" : ""}>UTF-8 (无BOM)</option>
              <option value="utf-8-bom" ${openFile.encoding === "utf-8-bom" ? "selected" : ""}>UTF-8 BOM (PS5.1中文)</option>
              <option value="gbk" ${openFile.encoding === "gbk" ? "selected" : ""}>GBK / ANSI</option>
            </select>
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:#cbd5e1;cursor:pointer">
              <input type="checkbox" id="wb-editor-bak" /> 备份旧版
            </label>
            <button type="button" class="btn btn-primary btn-xs" id="ed-save">💾 保存 (Ctrl+S)</button>
            ${canRun ? `<button type="button" class="btn btn-success btn-xs" id="ed-save-run">▶ 保存并运行</button>` : ""}
          </div>
        </div>
        <textarea id="wb-editor-textarea" class="editor-textarea" spellcheck="false">${escapeHtml(openFile.content)}</textarea>
      </div>
    `;

    const ta = container.querySelector("#wb-editor-textarea");
    ta.addEventListener("input", () => {
      const f = store.getState().openFile;
      if (f) {
        store.setState(
          { openFile: { ...f, content: ta.value, dirty: ta.value !== f.savedContent } },
          { persist: false, notify: false }
        );
      }
    });
    ta.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveOpenFile();
      }
    });

    container.querySelector("#ed-back").onclick = () => {
      store.setState({ openFile: null });
      loadDir(listing ? listing.path : store.getState().fsPath);
    };
    container.querySelector("#ed-save").onclick = () => saveOpenFile();
    const sr = container.querySelector("#ed-save-run");
    if (sr) sr.onclick = () => saveOpenFile({ runAfter: true });
  }

  function render() {
    const s = store.getState();

    if (s.openFile) {
      renderEditor(s.openFile);
      return;
    }

    if (!s.agentHealth || !s.agentHealth.online) {
      container.innerHTML = `
        <div class="tm-layout">
          <div class="surface-card">
            <h3>📁 Web 文件管理器与在线编辑器（免系统 Explorer）</h3>
            <p style="color:var(--text-secondary)">
              在受限沙箱里无需依赖 Windows 资源管理器，即可直接浏览任意盘符、查看和编辑文本/代码、上传/下载文件以及直接运行脚本或程序。
            </p>
            <p style="color:#b45309;font-weight:600">当前尚未连接到自有服务端 (<code>${escapeHtml(s.agentBaseUrl)}</code>)。</p>
            <button type="button" class="btn btn-primary" id="fs-goto-tm">🚀 前往 59997 面板一键启动自有服务端</button>
          </div>
        </div>
      `;
      container.querySelector("#fs-goto-tm").onclick = () => store.setState({ activeNav: "tm" });
      return;
    }

    if (!loadedOnce && !loading && !errorMsg) {
      loadDir(s.fsPath);
      return;
    }

    const curPath = (listing && listing.path) || s.fsPath || "";
    const entries = (listing && listing.entries) || [];
    const q = filterText.trim().toLowerCase();
    const visibleEntries = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;

    container.innerHTML = `
      <div class="fs-layout">
        <div class="fs-toolbar">
          <div class="fs-bookmarks">
            ${(drivesInfo.drives || [])
              .map(
                (d) =>
                  `<button type="button" class="btn btn-secondary btn-xs" data-jump="${escapeHtml(d.path)}" title="可用 ${escapeHtml(
                    d.freeGb
                  )} GB / 共 ${escapeHtml(d.totalGb)} GB">💽 ${escapeHtml(d.label)}</button>`
              )
              .join("")}
            ${(drivesInfo.bookmarks || [])
              .map(
                (b) =>
                  `<button type="button" class="btn btn-ghost btn-xs" data-jump="${escapeHtml(b.path)}">📌 ${escapeHtml(b.name)}</button>`
              )
              .join("")}
          </div>

          <div class="fs-path-row">
            <button type="button" class="btn btn-secondary btn-xs" id="fs-up" ${listing && listing.parent ? "" : "disabled"}>⬆ 上级</button>
            <input type="text" id="fs-path-input" class="fs-path-input" value="${escapeHtml(curPath)}" spellcheck="false" />
            <button type="button" class="btn btn-secondary btn-xs" id="fs-go">跳转</button>
            <button type="button" class="btn btn-secondary btn-xs" id="fs-refresh">🔄</button>
            <button type="button" class="btn btn-primary btn-xs" id="fs-term-here" title="将右侧终端工作目录切换到当前路径">💻 在此开终端</button>
          </div>

          <div class="fs-path-row">
            <input type="search" id="fs-filter" class="fs-path-input" style="max-width:220px" value="${escapeHtml(filterText)}" placeholder="过滤当前目录文件名..." />
            <button type="button" class="btn btn-ghost btn-xs" id="fs-new-file">＋ 新建文件</button>
            <button type="button" class="btn btn-ghost btn-xs" id="fs-new-dir">＋ 新建文件夹</button>
            <button type="button" class="btn btn-ghost btn-xs" id="fs-upload-btn">⬆ 上传文件到此</button>
            <input type="file" id="fs-upload-input" style="display:none" />
            <span style="margin-left:auto;font-size:11.5px;color:var(--text-muted)">共 ${visibleEntries.length} 项</span>
          </div>
        </div>

        ${
          errorMsg
            ? `<div style="padding:14px;color:#b91c1c;background:#fef2f2">${escapeHtml(errorMsg)}</div>`
            : loading
            ? `<div style="padding:24px;text-align:center;color:var(--text-muted)">⏳ 正在读取目录...</div>`
            : `<div class="fs-table-wrap">
                <table class="fs-table">
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th style="width:90px">大小</th>
                      <th style="width:130px">修改时间</th>
                      <th style="width:210px;text-align:right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${
                      visibleEntries.length === 0
                        ? `<tr><td colspan="4" style="text-align:center;padding:24px;color:var(--text-muted)">目录为空</td></tr>`
                        : visibleEntries
                            .map((e, idx) => {
                              const icon = e.isDir ? "📁" : RUNNABLE_EXTS.has(e.ext) ? "⚙️" : TEXT_EXTS.has(e.ext) ? "📄" : "📦";
                              const canEdit = !e.isDir && (TEXT_EXTS.has(e.ext) || e.size < 262144);
                              const canRun = !e.isDir && RUNNABLE_EXTS.has(e.ext);
                              return `
                                <tr>
                                  <td>
                                    <button type="button" class="fs-name-btn" data-open-idx="${idx}">
                                      <span>${icon}</span><span>${escapeHtml(e.name)}</span>
                                    </button>
                                  </td>
                                  <td style="font-family:var(--font-mono);font-size:11.5px;color:var(--text-muted)">${e.isDir ? "&lt;DIR&gt;" : escapeHtml(formatBytes(e.size))}</td>
                                  <td style="font-family:var(--font-mono);font-size:11.5px;color:var(--text-muted)">${escapeHtml(formatUnixTime(e.mtime))}</td>
                                  <td style="text-align:right;white-space:nowrap">
                                    ${canEdit ? `<button type="button" class="btn btn-ghost btn-xs" data-edit-idx="${idx}">✏️ 编辑</button>` : ""}
                                    ${canRun ? `<button type="button" class="btn btn-primary btn-xs" data-run-idx="${idx}">▶ 运行</button>` : ""}
                                    ${!e.isDir ? `<a class="btn btn-ghost btn-xs" href="${escapeHtml(getAgentDownloadUrl(s.agentBaseUrl, s.agentToken, e.path))}" target="_blank">⬇</a>` : ""}
                                    <button type="button" class="btn btn-ghost btn-xs" data-ren-idx="${idx}" title="重命名">✎</button>
                                    <button type="button" class="btn btn-ghost btn-xs" data-del-idx="${idx}" title="删除" style="color:#dc2626">🗑</button>
                                  </td>
                                </tr>
                              `;
                            })
                            .join("")
                    }
                  </tbody>
                </table>
              </div>`
        }
      </div>
    `;

    // Bind events
    container.querySelectorAll("[data-jump]").forEach((btn) => {
      btn.onclick = () => {
        filterText = "";
        loadDir(btn.getAttribute("data-jump"));
      };
    });

    const upBtn = container.querySelector("#fs-up");
    if (upBtn) upBtn.onclick = () => listing && listing.parent && loadDir(listing.parent);

    const pathInput = container.querySelector("#fs-path-input");
    container.querySelector("#fs-go").onclick = () => loadDir(pathInput.value.trim());
    pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") loadDir(pathInput.value.trim());
    });
    container.querySelector("#fs-refresh").onclick = () => loadDir(curPath);

    container.querySelector("#fs-term-here").onclick = () => {
      onOpenTerminalHere(curPath);
      showToast(`右侧终端工作目录已切换至: ${curPath}`);
    };

    const filterInput = container.querySelector("#fs-filter");
    filterInput.addEventListener("input", () => {
      filterText = filterInput.value;
      render();
      const nf = container.querySelector("#fs-filter");
      if (nf) {
        nf.focus();
        nf.setSelectionRange(nf.value.length, nf.value.length);
      }
    });

    container.querySelector("#fs-new-file").onclick = async () => {
      const name = prompt("请输入新文件名（如 test.ps1 或 config.json）:");
      if (!name || !name.trim()) return;
      const fullPath = curPath.replace(/[\\/]+$/, "") + "\\" + name.trim();
      try {
        await agentPost(s.agentBaseUrl, s.agentToken, "/api/fs/write", {
          path: fullPath,
          content: "",
          encoding: "utf-8"
        });
        await openFileForEdit(fullPath);
      } catch (err) {
        showToast("创建失败: " + err.message);
      }
    };

    container.querySelector("#fs-new-dir").onclick = async () => {
      const name = prompt("请输入新文件夹名称:");
      if (!name || !name.trim()) return;
      const fullPath = curPath.replace(/[\\/]+$/, "") + "\\" + name.trim();
      try {
        await agentPost(s.agentBaseUrl, s.agentToken, "/api/fs/mkdir", { path: fullPath });
        showToast("已创建文件夹");
        loadDir(curPath);
      } catch (err) {
        showToast("创建失败: " + err.message);
      }
    };

    const upInput = container.querySelector("#fs-upload-input");
    container.querySelector("#fs-upload-btn").onclick = () => upInput.click();
    upInput.onchange = () => {
      const file = upInput.files && upInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const b64 = String(reader.result || "").split(",")[1] || "";
        try {
          const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/fs/upload", {
            dir: curPath,
            name: file.name,
            base64: b64
          });
          showToast(`✅ 上传成功: ${file.name} (${formatBytes(res.size)})`);
          loadDir(curPath);
        } catch (err) {
          showToast("上传失败: " + err.message);
        }
      };
      reader.readAsDataURL(file);
    };

    container.querySelectorAll("[data-open-idx]").forEach((btn) => {
      btn.onclick = () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-open-idx"))];
        if (!entry) return;
        if (entry.isDir) {
          filterText = "";
          loadDir(entry.path);
        } else {
          openFileForEdit(entry.path);
        }
      };
    });

    container.querySelectorAll("[data-edit-idx]").forEach((btn) => {
      btn.onclick = () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-edit-idx"))];
        if (entry) openFileForEdit(entry.path);
      };
    });

    container.querySelectorAll("[data-run-idx]").forEach((btn) => {
      btn.onclick = () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-run-idx"))];
        if (entry) runFileEntry(entry);
      };
    });

    container.querySelectorAll("[data-ren-idx]").forEach((btn) => {
      btn.onclick = async () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-ren-idx"))];
        if (!entry) return;
        const newName = prompt("重命名为:", entry.name);
        if (!newName || newName.trim() === entry.name) return;
        const dst = curPath.replace(/[\\/]+$/, "") + "\\" + newName.trim();
        try {
          await agentPost(s.agentBaseUrl, s.agentToken, "/api/fs/rename", { from: entry.path, to: dst });
          showToast("已重命名");
          loadDir(curPath);
        } catch (err) {
          showToast("重命名失败: " + err.message);
        }
      };
    });

    container.querySelectorAll("[data-del-idx]").forEach((btn) => {
      btn.onclick = async () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-del-idx"))];
        if (!entry) return;
        if (btn.getAttribute("data-armed") !== "1") {
          btn.setAttribute("data-armed", "1");
          btn.textContent = "确认删?";
          setTimeout(() => {
            btn.removeAttribute("data-armed");
            btn.textContent = "🗑";
          }, 3000);
          return;
        }
        try {
          await agentPost(s.agentBaseUrl, s.agentToken, "/api/fs/delete", { path: entry.path });
          showToast("已删除: " + entry.name);
          loadDir(curPath);
        } catch (err) {
          showToast("删除失败: " + err.message);
        }
      };
    });
  }

  return { render, loadDir, openFileForEdit, resetLoaded: () => { loadedOnce = false; } };
}
