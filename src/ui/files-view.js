import { escapeHtml, formatBytes, formatUnixTime, copyTextSafe, showToast } from "./dom.js";
import { agentGet, agentPost, getAgentDownloadUrl, subscribeFileTailStream } from "../core/transport.js";

const TEXT_EXTS = new Set([
  ".txt", ".md", ".json", ".toml", ".yaml", ".yml", ".ini", ".cfg", ".conf", ".log", ".env",
  ".ps1", ".psm1", ".py", ".js", ".mjs", ".ts", ".css", ".html", ".htm", ".xml", ".csv",
  ".bat", ".cmd", ".sh", ".lua", ".sql", ".c", ".cpp", ".h", ".go", ".rs", ".java", ".reg", ""
]);

const RUNNABLE_EXTS = new Set([".ps1", ".py", ".bat", ".cmd", ".exe"]);

const ARCHIVE_EXTS = new Set([
  ".zip", ".7z", ".rar", ".tar", ".gz", ".tgz", ".bz2", ".tbz2", ".xz", ".txz", ".zst", ".whl", ".jar", ".apk"
]);

function isArchiveName(name = "", ext = "") {
  const low = String(name || "").toLowerCase();
  if (low.endsWith(".tar.gz") || low.endsWith(".tar.bz2") || low.endsWith(".tar.xz") || low.endsWith(".tar.zst")) {
    return true;
  }
  return ARCHIVE_EXTS.has(String(ext || "").toLowerCase());
}

function stripArchiveStem(name = "") {
  const low = String(name || "").toLowerCase();
  for (const suf of [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tgz", ".tbz2", ".txz", ".zip", ".7z", ".rar", ".tar", ".gz", ".bz2", ".xz", ".zst", ".whl", ".jar", ".apk"]) {
    if (low.endsWith(suf) && name.length > suf.length) {
      return name.slice(0, name.length - suf.length);
    }
  }
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(0, idx) : name || "extracted";
}

function joinWinPath(dir, child) {
  return String(dir || "").replace(/[\\/]+$/, "") + "\\" + String(child || "").replace(/^[\\/]+/, "");
}

export function createFilesView({ container, store, onRunInTerminal, onOpenTerminalHere, onWatchInLogs }) {
  let listing = null; // { path, parent, entries }
  let drivesInfo = { drives: [], bookmarks: [] };
  let loading = false;
  let errorMsg = "";
  let filterText = "";
  let loadedOnce = false;
  let selectedPaths = new Set();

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
      selectedPaths = new Set();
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

  function openCompressModal(targetEntries, curPath) {
    const s = store.getState();
    const list = Array.isArray(targetEntries) ? targetEntries : [];
    if (!list.length) {
      showToast("请先勾选要压缩的文件或文件夹");
      return;
    }
    const single = list.length === 1 ? list[0] : null;
    const defaultBase = single
      ? single.isDir
        ? single.name
        : single.name.includes(".")
        ? single.name.slice(0, single.name.lastIndexOf(".")) || single.name
        : single.name
      : `archive-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:500px">
        <h3 style="margin:0 0 6px">🗜️ 压缩打包 (${list.length} 项)</h3>
        <div style="font-size:12px;color:var(--text-secondary);margin-bottom:10px;max-height:54px;overflow:auto">
          已选：${list
            .slice(0, 8)
            .map((e) => `<code>${escapeHtml(e.name)}</code>`)
            .join("、")}${list.length > 8 ? ` 等共 ${list.length} 项` : ""}
        </div>
        <div style="display:grid;grid-template-columns:1fr 140px;gap:8px">
          <div class="wb-form-row">
            <label>输出压缩包名称</label>
            <input type="text" id="cmp-name" value="${escapeHtml(defaultBase + ".zip")}" spellcheck="false" />
          </div>
          <div class="wb-form-row">
            <label>压缩格式</label>
            <select id="cmp-fmt">
              <option value="zip" selected>ZIP (.zip · 通用)</option>
              <option value="tar.gz">TAR.GZ (.tar.gz)</option>
              <option value="7z">7Z (.7z · 需7-Zip)</option>
            </select>
          </div>
        </div>
        <div class="wb-form-row">
          <label>压缩密码（可选，设置密码需本机已安装 7-Zip）</label>
          <input type="password" id="cmp-pwd" autocomplete="off" placeholder="留空表示不加密" />
        </div>
        <div id="cmp-status" style="font-size:12px;margin:6px 0;min-height:18px;color:var(--text-secondary)"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
          <button type="button" class="btn btn-ghost btn-sm" id="cmp-cancel">取消</button>
          <button type="button" class="btn btn-primary btn-sm" id="cmp-go">🗜️ 开始压缩</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    backdrop.querySelector("#cmp-cancel").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };

    const nameEl = backdrop.querySelector("#cmp-name");
    const fmtEl = backdrop.querySelector("#cmp-fmt");
    const pwdEl = backdrop.querySelector("#cmp-pwd");
    const statusEl = backdrop.querySelector("#cmp-status");
    const goBtn = backdrop.querySelector("#cmp-go");

    fmtEl.onchange = () => {
      const ext = fmtEl.value === "tar.gz" ? ".tar.gz" : fmtEl.value === "7z" ? ".7z" : ".zip";
      const curName = nameEl.value.trim() || defaultBase;
      const stem = curName.replace(/\.(?:tar\.gz|zip|7z)$/i, "");
      nameEl.value = (stem || defaultBase) + ext;
    };

    goBtn.onclick = async () => {
      const outName = nameEl.value.trim();
      if (!outName) {
        showToast("请输入输出压缩包名称");
        return;
      }
      const outputPath = /^[a-zA-Z]:[\\/]/.test(outName) ? outName : joinWinPath(curPath, outName);
      goBtn.disabled = true;
      statusEl.style.color = "var(--text-secondary)";
      statusEl.textContent = "⏳ 正在后台打包压缩，请稍候...";
      try {
        const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/fs/compress", {
          paths: list.map((e) => e.path),
          outputPath,
          format: fmtEl.value,
          password: pwdEl.value
        });
        const extras = [];
        if (res.copiedLocked) extras.push(`共享读取 ${res.copiedLocked}`);
        if (res.skippedCount) extras.push(`跳过独占锁定 ${res.skippedCount}`);
        const extraStr = extras.length ? ` · ${extras.join(" · ")}` : "";
        showToast(`✅ 压缩完成: ${res.name} (${formatBytes(res.size)} · ${res.filesPacked} 文件${extraStr} · ${(res.durationMs / 1000).toFixed(1)}s)`, 5200);
        close();
        loadDir(curPath);
      } catch (err) {
        goBtn.disabled = false;
        statusEl.style.color = "#b91c1c";
        statusEl.textContent = "❌ " + err.message;
      }
    };
  }

  function openTailModal(filePath, fileName) {
    const s = store.getState();
    let stream = null;
    let paused = false;
    let rawBuf = "";
    let filterQ = "";
    let deepResultText = null;

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:880px;width:94vw">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <div>
            <h3 style="margin:0">📜 实时日志跟踪 · ${escapeHtml(fileName || filePath)}</h3>
            <div style="font-family:var(--font-mono);font-size:11.5px;color:var(--text-muted);word-break:break-all">${escapeHtml(filePath)}</div>
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
            <span class="badge badge-blue" id="tail-meta">连接中...</span>
            <span class="badge" id="tail-match" style="display:none"></span>
            ${onWatchInLogs ? `<button type="button" class="btn btn-primary btn-xs" id="tail-pin-watch">➕ 加入日志监控</button>` : ""}
            <button type="button" class="btn btn-secondary btn-xs" id="tail-pause">⏸ 暂停滚动</button>
            <button type="button" class="btn btn-secondary btn-xs" id="tail-copy">📋 复制日志</button>
            <button type="button" class="btn btn-ghost btn-xs" id="tail-clear">🧹 清屏</button>
            <button type="button" class="btn btn-ghost btn-xs" id="tail-close">✕</button>
          </div>
        </div>
        <div style="display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap">
          <input type="text" id="tail-q" class="fs-path-input" placeholder="输入关键词即时过滤已收到的日志（零断流、不清空）；点右侧「深搜」扫描文件末尾 4 MB..." spellcheck="false" />
          <button type="button" class="btn btn-ghost btn-sm" id="tail-clear-q" style="display:none">✕ 清除</button>
          <button type="button" class="btn btn-primary btn-sm" id="tail-deep-q" title="向服务端扫描文件末尾 4 MB 历史日志">🔎 深搜 4MB</button>
        </div>
        <pre id="tail-pre" class="ign-log-pre" style="max-height:62vh;min-height:280px">(正在接入实时日志流...)</pre>
      </div>
    `;
    document.body.appendChild(backdrop);

    const preEl = backdrop.querySelector("#tail-pre");
    const metaEl = backdrop.querySelector("#tail-meta");
    const matchEl = backdrop.querySelector("#tail-match");
    const pauseBtn = backdrop.querySelector("#tail-pause");
    const qInput = backdrop.querySelector("#tail-q");
    const clearQBtn = backdrop.querySelector("#tail-clear-q");

    const renderView = () => {
      if (deepResultText !== null) {
        preEl.textContent = deepResultText;
        if (!paused) preEl.scrollTop = preEl.scrollHeight;
        return;
      }
      const q = filterQ.trim().toLowerCase();
      if (clearQBtn) clearQBtn.style.display = q ? "inline-flex" : "none";
      if (!q) {
        if (matchEl) matchEl.style.display = "none";
        preEl.textContent = rawBuf || "(文件末尾暂无内容，持续等待新日志...)";
      } else {
        const allLines = rawBuf ? rawBuf.split(/\r?\n/) : [];
        const matched = allLines.filter((ln) => ln.toLowerCase().includes(q));
        if (matchEl) {
          matchEl.style.display = "inline-flex";
          matchEl.className = matched.length ? "badge badge-green" : "badge badge-red";
          matchEl.textContent = `命中 ${matched.length}/${allLines.length} 行`;
        }
        preEl.textContent = matched.length
          ? matched.join("\n")
          : `(当前屏幕缓存的 ${allLines.length} 行中暂未命中 "${filterQ}" — 点「🔎 深搜 4MB」扫描磁盘更早日志，或点「✕ 清除」恢复全部日志)`;
      }
      if (!paused) preEl.scrollTop = preEl.scrollHeight;
    };

    const close = () => {
      if (stream) {
        stream.close();
        stream = null;
      }
      backdrop.remove();
    };

    const startStream = () => {
      if (stream) stream.close();
      deepResultText = null;
      rawBuf = "";
      preEl.textContent = "(正在读取末尾 180 行并接入实时流...)";
      metaEl.className = "badge badge-blue";
      metaEl.textContent = "⏳ 接入中...";
      stream = subscribeFileTailStream({
        baseUrl: s.agentBaseUrl,
        token: s.agentToken,
        path: filePath,
        lines: 180,
        q: "",
        onInit: (d) => {
          rawBuf = d.text || "";
          metaEl.className = "badge badge-green";
          metaEl.textContent = `🟢 跟踪中 · ${formatBytes(d.size || 0)}`;
          renderView();
        },
        onChunk: (d) => {
          if (!d || !d.text) return;
          rawBuf += (rawBuf && !rawBuf.endsWith("\n") ? "\n" : "") + d.text;
          if (rawBuf.length > 260000) rawBuf = rawBuf.slice(-210000);
          metaEl.textContent = `🟢 跟踪中 · ${formatBytes(d.size || 0)}`;
          renderView();
        },
        onInfo: (d) => {
          if (d && d.message) {
            rawBuf += `\n--- ${d.message} ---\n`;
            renderView();
          }
        },
        onError: (err) => {
          metaEl.className = "badge badge-red";
          metaEl.textContent = "🔴 流已断开（已保留缓存）";
          rawBuf += `\n--- ⚠️ 实时流断开 (${err.message})，以上已收到的全部日志均已保留，可继续搜索或复制 ---\n`;
          renderView();
        }
      });
    };

    backdrop.querySelector("#tail-close").onclick = close;
    const pinBtn = backdrop.querySelector("#tail-pin-watch");
    if (pinBtn && onWatchInLogs) {
      pinBtn.onclick = () => {
        close();
        onWatchInLogs(filePath, fileName);
      };
    }
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };
    pauseBtn.onclick = () => {
      paused = !paused;
      pauseBtn.textContent = paused ? "▶ 恢复滚动" : "⏸ 暂停滚动";
      if (!paused) preEl.scrollTop = preEl.scrollHeight;
    };
    backdrop.querySelector("#tail-clear").onclick = () => {
      deepResultText = null;
      rawBuf = "";
      renderView();
    };
    backdrop.querySelector("#tail-copy").onclick = async () => {
      const txt = preEl.textContent || "";
      if (!txt.trim()) return showToast("暂无日志可复制");
      const ok = await copyTextSafe(txt);
      showToast(ok ? `✅ 已复制日志（${txt.trim().split(/\r?\n/).length} 行）` : "复制失败");
    };
    qInput.addEventListener("input", () => {
      deepResultText = null;
      filterQ = qInput.value;
      renderView();
    });
    if (clearQBtn) {
      clearQBtn.onclick = () => {
        qInput.value = "";
        filterQ = "";
        deepResultText = null;
        renderView();
      };
    }
    const runDeepSearch = async () => {
      const q = qInput.value.trim();
      if (!q) {
        deepResultText = null;
        filterQ = "";
        renderView();
        return;
      }
      filterQ = q;
      try {
        const res = await agentGet(
          s.agentBaseUrl,
          s.agentToken,
          `/api/fs/tail?path=${encodeURIComponent(filePath)}&lines=400&scanKb=4096&q=${encodeURIComponent(q)}`
        );
        if (res && res.ok) {
          const cnt = res.lineCount || 0;
          const scannedMb = ((res.scannedBytes || 0) / 1048576).toFixed(2);
          if (cnt > 0) {
            deepResultText = `=== 🔎 磁盘深搜 "${q}"（扫描末尾 ${scannedMb} MB，命中 ${res.matchedCount || cnt} 行，展示末尾 ${cnt} 行；修改或清空搜索框即返回实时缓存）===\n\n${res.text}`;
            if (matchEl) {
              matchEl.style.display = "inline-flex";
              matchEl.className = "badge badge-green";
              matchEl.textContent = `深搜命中 ${res.matchedCount || cnt} 行`;
            }
            renderView();
          } else {
            showToast(`末尾 ${scannedMb} MB 未命中 "${q}"，已保留当前屏幕日志`, 3200);
          }
        }
      } catch (err) {
        showToast(`服务端深搜失败 (${err.message})，当前屏幕缓存已完整保留`, 3600);
      }
    };
    backdrop.querySelector("#tail-deep-q").onclick = runDeepSearch;
    qInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") runDeepSearch();
    });

    startStream();
  }

  function openExtractModal(entry, curPath) {
    const s = store.getState();
    const stem = stripArchiveStem(entry.name);
    const subDest = joinWinPath(curPath, stem);

    const backdrop = document.createElement("div");
    backdrop.className = "wb-modal-backdrop";
    backdrop.innerHTML = `
      <div class="wb-modal" style="max-width:520px">
        <h3 style="margin:0 0 6px">📂 解压压缩包：${escapeHtml(entry.name)}</h3>
        <div style="font-size:12px;color:var(--text-secondary);margin-bottom:10px">
          大小：<code>${escapeHtml(formatBytes(entry.size))}</code> · 自动修复 Windows 中文文件名乱码与路径穿越防护
        </div>
        <div class="wb-form-row">
          <label>解压目标目录</label>
          <input type="text" id="ext-dest" value="${escapeHtml(subDest)}" spellcheck="false" />
          <label style="display:inline-flex;align-items:center;gap:6px;margin-top:6px;font-size:12px;cursor:pointer">
            <input type="checkbox" id="ext-subdir" checked /> 解压到同名子文件夹（避免散落文件铺满当前目录）
          </label>
        </div>
        <div class="wb-form-row">
          <label>解压密码（可选，无密码留空）</label>
          <input type="password" id="ext-pwd" autocomplete="off" placeholder="留空表示无密码" />
        </div>
        <div id="ext-status" style="font-size:12px;margin:6px 0;min-height:18px;color:var(--text-secondary)"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
          <button type="button" class="btn btn-ghost btn-sm" id="ext-cancel">取消</button>
          <button type="button" class="btn btn-secondary btn-sm" id="ext-go">📂 仅解压</button>
          <button type="button" class="btn btn-primary btn-sm" id="ext-go-open">📂 解压并进入目录</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    backdrop.querySelector("#ext-cancel").onclick = close;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close();
    };

    const destEl = backdrop.querySelector("#ext-dest");
    const subEl = backdrop.querySelector("#ext-subdir");
    const pwdEl = backdrop.querySelector("#ext-pwd");
    const statusEl = backdrop.querySelector("#ext-status");
    const goBtn = backdrop.querySelector("#ext-go");
    const goOpenBtn = backdrop.querySelector("#ext-go-open");

    subEl.onchange = () => {
      destEl.value = subEl.checked ? subDest : curPath;
    };

    const doExtract = async (openAfter) => {
      const destDir = destEl.value.trim();
      if (!destDir) {
        showToast("请输入解压目标目录");
        return;
      }
      goBtn.disabled = true;
      goOpenBtn.disabled = true;
      statusEl.style.color = "var(--text-secondary)";
      statusEl.textContent = "⏳ 正在解压，请稍候...";
      try {
        const res = await agentPost(s.agentBaseUrl, s.agentToken, "/api/fs/extract", {
          path: entry.path,
          destDir,
          password: pwdEl.value,
          intoSubdir: subEl.checked
        });
        showToast(
          `✅ 解压完成 (${res.engine}): ${res.filesExtracted} 个文件 → ${res.destDir} (${(res.durationMs / 1000).toFixed(1)}s)`,
          4200
        );
        close();
        loadDir(openAfter ? res.destDir : curPath);
      } catch (err) {
        goBtn.disabled = false;
        goOpenBtn.disabled = false;
        statusEl.style.color = "#b91c1c";
        statusEl.textContent = "❌ " + err.message;
      }
    };

    goBtn.onclick = () => doExtract(false);
    goOpenBtn.onclick = () => doExtract(true);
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
    const selectedEntries = entries.filter((e) => selectedPaths.has(e.path));
    const allVisibleChecked = visibleEntries.length > 0 && visibleEntries.every((e) => selectedPaths.has(e.path));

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
            <input type="search" id="fs-filter" class="fs-path-input" style="max-width:210px" value="${escapeHtml(filterText)}" placeholder="过滤当前目录文件名..." />
            <button type="button" class="btn btn-ghost btn-xs" id="fs-new-file">＋ 新建文件</button>
            <button type="button" class="btn btn-ghost btn-xs" id="fs-new-dir">＋ 新建文件夹</button>
            <button type="button" class="btn btn-ghost btn-xs" id="fs-upload-btn" title="4MB 分片流式上传，支持大文件">⬆ 分片上传</button>
            <span id="fs-upload-progress" style="font-size:11.5px;color:var(--accent);font-family:var(--font-mono)"></span>
            <button type="button" class="btn ${selectedEntries.length ? "btn-primary" : "btn-secondary"} btn-xs" id="fs-compress-sel" title="${selectedEntries.length ? `打包压缩已勾选的 ${selectedEntries.length} 项` : "勾选文件/文件夹批量压缩，或直接打包当前目录全部内容"}">
              🗜️ ${selectedEntries.length ? `压缩选中 (${selectedEntries.length})` : "压缩打包"}
            </button>
            <input type="file" id="fs-upload-input" style="display:none" />
            <span style="margin-left:auto;font-size:11.5px;color:var(--text-muted)">共 ${visibleEntries.length} 项${selectedEntries.length ? ` · 已选 ${selectedEntries.length}` : ""}</span>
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
                      <th style="width:28px;text-align:center"><input type="checkbox" id="fs-check-all" ${allVisibleChecked ? "checked" : ""} title="全选/取消全选当前列表" /></th>
                      <th>名称</th>
                      <th style="width:86px">大小</th>
                      <th style="width:124px">修改时间</th>
                      <th style="width:240px;text-align:right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${
                      visibleEntries.length === 0
                        ? `<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--text-muted)">目录为空</td></tr>`
                        : visibleEntries
                            .map((e, idx) => {
                              const isArchive = !e.isDir && isArchiveName(e.name, e.ext);
                              const icon = e.isDir
                                ? "📁"
                                : isArchive
                                ? "🗜️"
                                : RUNNABLE_EXTS.has(e.ext)
                                ? "⚙️"
                                : TEXT_EXTS.has(e.ext)
                                ? "📄"
                                : "📦";
                              const canEdit = !e.isDir && !isArchive && (TEXT_EXTS.has(e.ext) || e.size < 262144);
                              const canTail = !e.isDir && !isArchive && (e.ext === ".log" || e.ext === ".txt" || e.ext === ".out" || e.ext === ".err" || TEXT_EXTS.has(e.ext));
                              const canRun = !e.isDir && RUNNABLE_EXTS.has(e.ext);
                              const checked = selectedPaths.has(e.path);
                              return `
                                <tr class="${checked ? "checked" : ""}">
                                  <td style="text-align:center">
                                    <input type="checkbox" data-fs-cb="${idx}" ${checked ? "checked" : ""} />
                                  </td>
                                  <td>
                                    <button type="button" class="fs-name-btn" data-open-idx="${idx}">
                                      <span>${icon}</span><span>${escapeHtml(e.name)}</span>
                                    </button>
                                  </td>
                                  <td style="font-family:var(--font-mono);font-size:11.5px;color:var(--text-muted)">${e.isDir ? "&lt;DIR&gt;" : escapeHtml(formatBytes(e.size))}</td>
                                  <td style="font-family:var(--font-mono);font-size:11.5px;color:var(--text-muted)">${escapeHtml(formatUnixTime(e.mtime))}</td>
                                  <td style="text-align:right;white-space:nowrap">
                                    ${isArchive ? `<button type="button" class="btn btn-primary btn-xs" data-extract-idx="${idx}" title="解压此压缩包">📂 解压</button>` : ""}
                                    ${canTail && (e.ext === ".log" || e.size >= 524288) ? `<button type="button" class="btn btn-secondary btn-xs" data-tail-idx="${idx}" title="实时跟踪文件尾部（支持超大日志文件）">📜 跟踪</button>` : ""}
                                    ${canEdit && e.size < 2097152 ? `<button type="button" class="btn btn-ghost btn-xs" data-edit-idx="${idx}">✏️ 编辑</button>` : ""}
                                    ${canRun ? `<button type="button" class="btn btn-primary btn-xs" data-run-idx="${idx}">▶ 运行</button>` : ""}
                                    <button type="button" class="btn btn-ghost btn-xs" data-compress-idx="${idx}" title="压缩此项">🗜️</button>
                                    ${!e.isDir ? `<button type="button" class="btn btn-ghost btn-xs" data-mcloud-idx="${idx}" title="用保险箱加密凭据直接上传到移动云盘 (yun.139.com)">☁️</button>` : ""}
                                    ${!e.isDir ? `<a class="btn btn-ghost btn-xs" href="${escapeHtml(getAgentDownloadUrl(s.agentBaseUrl, s.agentToken, e.path))}" target="_blank" title="下载">⬇</a>` : ""}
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
    const upProgEl = container.querySelector("#fs-upload-progress");
    container.querySelector("#fs-upload-btn").onclick = () => upInput.click();
    upInput.onchange = async () => {
      const file = upInput.files && upInput.files[0];
      if (!file) return;
      upInput.value = "";
      const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB raw binary streaming chunks
      const base = String(s.agentBaseUrl || "").replace(/\/+$/, "");
      const headers = { "Content-Type": "application/octet-stream" };
      if (s.agentToken) headers["X-WB-Token"] = s.agentToken;
      const t0 = performance.now();
      let offset = 0;
      try {
        do {
          const end = Math.min(file.size, offset + CHUNK_SIZE);
          const done = end >= file.size;
          const slice = file.slice(offset, end);
          const qs = new URLSearchParams({
            dir: curPath,
            name: file.name,
            offset: String(offset),
            done: done ? "1" : "0"
          });
          if (upProgEl) {
            const pct = file.size > 0 ? Math.min(99, Math.round((offset / file.size) * 100)) : 100;
            upProgEl.textContent = `⬆ ${file.name} ${pct}% (${formatBytes(offset)}/${formatBytes(file.size)})`;
          }
          const resp = await fetch(`${base}/api/fs/upload-chunk?${qs.toString()}`, {
            method: "POST",
            headers,
            body: slice
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            throw new Error(data.error || `HTTP ${resp.status}`);
          }
          offset = end;
        } while (offset < file.size);
        const secs = Math.max(0.1, (performance.now() - t0) / 1000);
        const speed = formatBytes(Math.round(file.size / secs)) + "/s";
        if (upProgEl) upProgEl.textContent = "";
        showToast(`✅ 分片上传完成: ${file.name} (${formatBytes(file.size)} · ${speed})`, 4200);
        loadDir(curPath);
      } catch (err) {
        if (upProgEl) upProgEl.textContent = "";
        showToast("❌ 上传失败: " + err.message, 4500);
      }
    };

    container.querySelectorAll("[data-mcloud-idx]").forEach((btn) => {
      btn.onclick = async () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-mcloud-idx"))];
        if (!entry || entry.isDir) return;
        const curState = store.getState();
        const dp = curState.deployProfile || {};
        const cred = String(dp.mcloudCookie || "").trim();
        if (!cred) {
          showToast("⚠️ 尚未解锁或配置移动云盘 Cookie！请前往「🚀 WebOS → 密文保险箱」解锁并在蓝图填写 yun.139.com Cookie/Authorization", 5500);
          return;
        }
        btn.disabled = true;
        showToast(`☁️ 正在直传移动云盘: ${entry.name} (${formatBytes(entry.size)})...`, 4000);
        try {
          const res = await agentPost(curState.agentBaseUrl, curState.agentToken, "/api/mcloud/upload", {
            path: entry.path,
            credential: cred,
            parentFileId: dp.mcloudParentDirId || "/"
          });
          const tag = res.rapidUpload ? "⚡ 秒传成功" : `✅ 上传成功 (${res.parts || 1} 分片)`;
          showToast(`☁️ ${tag}: ${res.fileName} (${formatBytes(res.size)} · ${(res.durationMs / 1000).toFixed(1)}s)`, 5200);
        } catch (err) {
          showToast("❌ 移动云盘上传失败: " + err.message, 5500);
        } finally {
          btn.disabled = false;
        }
      };
    });

    const checkAllEl = container.querySelector("#fs-check-all");
    if (checkAllEl) {
      checkAllEl.onchange = () => {
        for (const e of visibleEntries) {
          if (checkAllEl.checked) selectedPaths.add(e.path);
          else selectedPaths.delete(e.path);
        }
        render();
      };
    }
    container.querySelectorAll("[data-fs-cb]").forEach((cb) => {
      cb.onchange = () => {
        const entry = visibleEntries[Number(cb.getAttribute("data-fs-cb"))];
        if (!entry) return;
        if (cb.checked) selectedPaths.add(entry.path);
        else selectedPaths.delete(entry.path);
        render();
      };
    });

    const compressSelBtn = container.querySelector("#fs-compress-sel");
    if (compressSelBtn) {
      compressSelBtn.onclick = () => {
        if (selectedEntries.length > 0) {
          openCompressModal(selectedEntries, curPath);
        } else if (visibleEntries.length > 0) {
          openCompressModal(visibleEntries, curPath);
        } else {
          showToast("当前目录为空，没有可压缩的文件");
        }
      };
    }

    container.querySelectorAll("[data-open-idx]").forEach((btn) => {
      btn.onclick = () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-open-idx"))];
        if (!entry) return;
        if (entry.isDir) {
          filterText = "";
          loadDir(entry.path);
        } else if (isArchiveName(entry.name, entry.ext)) {
          openExtractModal(entry, curPath);
        } else if (entry.ext === ".log" && entry.size >= 524288) {
          openTailModal(entry.path, entry.name);
        } else {
          openFileForEdit(entry.path);
        }
      };
    });

    container.querySelectorAll("[data-tail-idx]").forEach((btn) => {
      btn.onclick = () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-tail-idx"))];
        if (entry) openTailModal(entry.path, entry.name);
      };
    });

    container.querySelectorAll("[data-extract-idx]").forEach((btn) => {
      btn.onclick = () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-extract-idx"))];
        if (entry) openExtractModal(entry, curPath);
      };
    });

    container.querySelectorAll("[data-compress-idx]").forEach((btn) => {
      btn.onclick = () => {
        const entry = visibleEntries[Number(btn.getAttribute("data-compress-idx"))];
        if (entry) openCompressModal([entry], curPath);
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
