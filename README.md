# Web Bridge · 临时云机沙箱与 MuMu 模块化命令工作台

专为**国内网络环境下的临时 Windows 云机沙箱 (`127.0.0.1:59997`) 与 MuMu 模拟器 (`10.0.2.2:59997`)** 打造：免自建服务器、免跨端手敲粘贴，开箱即用完成终端环境部署、国内镜像软件直装、跨目录脚本调用、满意环境一键导出复现与 SSH 服务配置。

---

## 一、核心特性

1. **国内免代理极速加载 + 零 12 小时缓存滞后**
   - 启动器并行竞速 GitHub SHA 接口与国内直连可达的 `data.jsdelivr.com` 自动标签元数据（配合 GitHub Actions 每次提交自动打 `v2.1.x` 标签并主动 Purge），在 `testingcf` / `fastly` / `gcore` / `cdn.jsdelivr.net` 四大镜像间自动择优。
   - 右上角 **「🔄 热更新模板」** 支持直接走 `ghfast.top` / `gh-proxy.com` 国内镜像实时拉取最新 `templates/*.json`，无需开启代理、无需刷新页面。
2. **云机桌面 & MuMu 模拟器双端通吃**
   - 自动根据浏览器 UA 识别 **云机本机 (`127.0.0.1:59997`)** 与 **MuMu 模拟器 (`10.0.2.2:59997`)**，恢复纯净 CORS 简单请求并在点击调用栈内同步发起 `fetch`，彻底修复旧版在 MuMu 内核下失效的问题。
3. **四层彻底解耦，日常维护只改 JSON**
   - **接口层**（`config/endpoints.json`）：独立定义主机环境与 HTTP 协议映射。
   - **快照母版**（`config/scoopfile.json`）：保存你的满意环境清单（软件桶 + 应用 + Pip 库）。
   - **模板层**（`templates/*.json`）：内置四大临时沙箱专属模板包：
     - `sandbox-quick.json`：一键唤起商店安装 **Windows Terminal**、快速打开 **Outlook**、原子切换目录执行 **`checkHealth.ps1`**、云机剪贴板读写。
     - `python-scoop.json`：**南京大学镜像 (`mirror.nju.edu.cn`) 免代理全新安装 Scoop 与最新版 Python**、**📤 导出当前满意环境快照**、**⚡ 新沙箱一键完整复现**。
     - `china-apps.json`：国内镜像一键直装 **LightWAN**、**开局三件套 (`LightWAN + WezTerm + Neovim`)**、按需安装 **Yazi / NeoHtop / qutebrowser / 7-Zip** 及已装软件盘点。
     - `ssh-setup.json`：Scoop **OpenSSH 服务注册与公钥配置**、状态检查与密钥生成。

---

## 二、入口链接（国内环境免代理可用，生成一次短链永久不变）

### 1. 极简固定骨架链接（推荐生成新短链永久使用）
由于仓库中的 `bridge-mini.js` 与 `src/boot.js` 已内置实时版本解析与多 CDN 竞速，此链接永久无需修改：

```text
https://webmaker.app/create/?layout=full&settings=autoPreview%3Atrue&html=%3Cmeta%20charset%3D%22utf-8%22%3E%3Cmeta%20name%3D%22viewport%22%20content%3D%22width%3Ddevice-width%2Cinitial-scale%3D1%22%3E%3Cdiv%20id%3D%22app%22%3ELoading...%3C%2Fdiv%3E&js=Promise.any%28%5Bfetch%28%22https%3A%2F%2Fdata.jsdelivr.com%2Fv1%2Fpackage%2Fgh%2Fsilencestarry1-svg%2Fweb-bridge%22%2C%7Bcache%3A%22no-store%22%7D%29.then%28r%3D%3Er.json%28%29%29.then%28d%3D%3E%22v%22%2B%28d.tags.latest%7C%7Cd.versions%5B0%5D%29.replace%28%2F%5Ev%2F%2C%22%22%29%29%2Cfetch%28%22https%3A%2F%2Fapi.github.com%2Frepos%2Fsilencestarry1-svg%2Fweb-bridge%2Fcommits%2Fmain%22%2C%7Bheaders%3A%7BAccept%3A%22application%2Fvnd.github.sha%22%7D%2Ccache%3A%22no-store%22%7D%29.then%28r%3D%3Er.ok%3Fr.text%28%29%3APromise.reject%28%29%29%5D%29.catch%28%28%29%3D%3E%22main%22%29.then%28v%3D%3E%7Bvar%20s%3Ddocument.createElement%28%22script%22%29%3Bs.src%3D%22https%3A%2F%2Ftestingcf.jsdelivr.net%2Fgh%2Fsilencestarry1-svg%2Fweb-bridge%40%22%2Bv.trim%28%29%2B%22%2Fsrc%2Fboot.js%22%3Bs.onerror%3Dfunction%28%29%7Bvar%20f%3Ddocument.createElement%28%22script%22%29%3Bf.src%3D%22https%3A%2F%2Ffastly.jsdelivr.net%2Fgh%2Fsilencestarry1-svg%2Fweb-bridge%40%22%2Bv.trim%28%29%2B%22%2Fsrc%2Fboot.js%22%3Bdocument.head.appendChild%28f%29%7D%3Bdocument.head.appendChild%28s%29%7D%29%3B
```

### 2. GitHub Pages 顶层独立页（开启仓库 Settings → Pages → `main` / `root` 后可用）
`https://silencestarry1-svg.github.io/web-bridge/`

---

## 三、如何新增模板与接口

- **只改模板**：直接编辑 `templates/*.json` 提交即可（或在网页内点击 **「＋ 新建模板」** 调通后点 **「⇄ 导出/导入模板 JSON」** 复制回仓库）。支持 `{{ps:变量}}` 自动单引号安全转义与 `{{num:变量}}` 数值校验。
- **保存满意环境母版**：点击网页内的 **「📤 导出当前满意环境配置」**，将输出的 JSON 覆盖粘贴至 `config/scoopfile.json` 提交，后续新开沙箱点击 **「⚡ 一键复现满意环境」** 即可全自动还原。
- **只改接口**：在 `config/endpoints.json` 中增改环境地址或 `apis` 映射，前端自动渲染下拉选项。
