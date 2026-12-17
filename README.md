# Web Bridge v4 · 多级火箭架构的轻量本地 WebOS 与常驻终端

专为**云机沙箱、MuMu 模拟器、Tailscale 多机及任意 Windows 主机**设计的**多级火箭渐进式 WebOS**：只需一个浏览器访问在线前端，即可逐级点火部署本地内核、托管常驻服务与热插拔后端插件，最终完全切换为离线可用的本地 Web 操作系统。

---

## 一、v4.2.0 双端口轻守卫 + 全自动多级火箭架构 (Stage 0 → Stage 3)

| 阶段 | 定位 | 职责与能力 |
| --- | --- | --- |
| **Stage 0 · 固定浏览器入口** | 短链 / CDN / 专属 `#ignite=` 链接 | 自动探测 `59997` 与 `:18998` 守护端口：有 `59997` 一键点火，无 `59997` 提供 **~200 字符极简通用 Mini 命令（PowerShell / CMD / Python 三选一）** 并自动监听接管。**Stage 0 全部功能纯浏览器、零后端依赖**，含「🧪 协议触发实验室」：单条/批量协议触发（`window.open` / `location.href` / 隐藏 iframe）、焦点与可见性变化判定、URI 组装、剪贴板自检、环境自检与记录导出；`?mode=mini` 可在任何地址（含 GitHub Pages）强制进入该入口 |
| **Stage 1 · 原子引导 + 独立守护** | `server/start-server.ps1` + `server/wb_keeper.py` (`:18998`) | 纯 ASCII、零依赖；**影子目录预检 `py_compile` + 原子切换 + 健康失败自动回滚 `web-bridge.prev`**；常驻独立 `:18998` 守护端口（运行于 `~/.web-bridge/keeper/`，崩溃看门狗 + 带外 HTML 救援台 + 远程 Tailscale 一键重启/回滚/原子热更） |
| **Stage 2 · 后端自主点火内核** | `server/wb_server.py` (`:18999`) + `server/ignition_engine.py` + `server/webos_runtime.py` | 后端持久化多级点火（刷新/切换不中断，日志自动脱敏 AuthKey，动态扫描便携目录注入 `PATH`）：**Wave 1** 同步 `wb.ps1` 与防火墙 → **Wave 2 并行**自动配置 **Tailscale（管理员走 Wintun 系统服务；非管理员自动降级 `-windows-mode=dev -tun=userspace-networking` 免驱动模式 + `serve`）**、**SSHD（非管理员优雅标 `blocked` 保留 WebOS 终端）**、**常用软件多线程装机** → **Wave 3** 加载插件与全项体检 |
| **Stage 3 · 稳态可扩展 WebOS** | `server/plugins/*.py` + `/api/services` | 完全脱离外网本地同源运行；`/api/health` 暴露 `capabilities` 能力清单；托管常驻服务 + 热插拔 Python 插件（内置 `sys_tools` 与 `sandbox_doctor` `/api/ext/doctor` 含 Keeper 巡检） |

---

## 二、核心能力一览

1. **前后端分离 · 通用自有服务端 (`server/wb_server.py`, 零第三方依赖, Python 3.7+)**
   - **同源托管前端 + 完整桌面 API**：启动后直接作为 Web 服务器对外提供前端页面与全套 REST / SSE 接口，支持可选 `X-WB-Token` 认证（适合 Tailscale 远程接入）。
   - **流式终端 + 随时中止**：基于 UTF-8 临时脚本执行 PowerShell / CMD，支持任意长度脚本、完整中文无乱码、实时分块流式输出与 `Kill` 强杀进程树。
   - **保留 `59997` 通道与一键引导**：在左侧 `🔧 59997` 视图中可一键通过 `59997` 拉起自有服务端，也可独立向 `59997` 发命令或作救援备用。
2. **彻底解决 MuMu 模拟器不可用问题**
   - **同源 HTTP 终极解法**：云机启动自有服务端后，在 MuMu 浏览器直接访问 **`http://10.0.2.2:18999/`** —— 100% 同源 HTTP，彻底避开 HTTPS→HTTP 混合内容拦截、CORS、跨源 iframe 权限策略与外部 CDN 延迟。
   - **旧版 WebView 兼容**：`src/boot.js`、`bridge-mini.js` 与 Web Maker 短链骨架全部移除裸 `Promise.any`，修复 MuMu 桌面模式 UA 误判为 `127.0.0.1` 的问题，并自动将宿主机执行的资产 URL 中的 `10.0.2.2` 重写为 `127.0.0.1`。
3. **优雅的 Web 桌面布局（零整页长滚动）**
   - **命令与终端始终并列**：左侧紧凑可选命令列表 + 中间参数检视面板 + 右侧可拖拽宽度的常驻黑底终端（窄屏 / MuMu 自动切换「工作区 / 终端」标签）。
   - **免系统 Explorer 的完整 Web 桌面**（专为受限沙箱打造）：
     - `📁 文件`：盘符与常用目录书签、目录浏览、**内置深色代码编辑器**（自动识别 UTF-8 / UTF-8 BOM / GBK，`Ctrl+S` 保存、保存并运行）、新建文件/目录、上传/下载、重命名/删除、**「在此开终端」**。
     - `🚀 应用`：**📥 装机与环境配置中心**（统一维护 `config/software-catalog.json` + 自定义增删软件，单选/多选勾选安装，一键切换**「🌐 直链直装优先」/「🪣 Scoop 安装优先」**，装完自动应用 **Shell / Git 账户 / SSH 公钥与 config / Tailscale AuthKey / Pip 源 / 全局环境变量 / 收尾脚本**，支持整套方案 JSON 导入导出）、应用启动器、进程查杀、剪贴板同步。
     - **🌐 Tailscale 顶栏三端联动**（与「本机 127.0.0.1」「MuMu 10.0.2.2」并列）：自动读取本机 `100.x` 地址与 Tailnet 节点，一键复制远程 Web 桌面/SSH 地址、放行 18999 防火墙、并发扫描在线节点的 `:18999` 服务并一键切换远程管控多台机器。
     - `🔧 59997`：一键部署自有服务端、通用手动启动命令、独立 `59997` 交互控制台。
4. **模板缺陷修复**
   - Prelude 缓存按版本号命名（`wb-prelude-v3.0.0.ps1`），避免旧缓存遮蔽新增辅助函数；
   - 修复 `ImHex`（Scoop 无 shim，实际路径 `scoop\apps\imhex\current\ImHex.exe`）与 `Tailscale`（补充 Scoop 路径）的检测；
   - 修复 `app-open` 启动 `.bat`/工具时补齐工作目录；`open-downloads-dir` 默认不强弹受限的 `explorer.exe`。

---

## 二、快速使用方式

### 方式 A：直接启动自有服务端（最稳，PC / MuMu / 任意机器通用）

1. **在本地仓库直接启动**：
   ```bash
   python server/wb_server.py --host 0.0.0.0 --port 18999
   # 如需通过 Tailscale 远程访问，建议加令牌：
   python server/wb_server.py --host 0.0.0.0 --port 18999 --token your-secret
   ```
2. **或在任意 Windows PowerShell 粘贴一次 ~200 字符极简 Mini 点火命令**（无需 git、无需 59997，同时拉起 `:18998` 独立守护 + `:18999` WebOS 并自动点火）：
   ```powershell
   $f="$env:TEMP\wb.ps1";curl.exe -fsSL --ssl-no-revoke https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1 -o $f;& powershell -NoP -EP Bypass -File $f -AutoIgnite
   ```
3. **浏览器直接打开（零跨域、零拦截）**：
   - 云机 / 本机桌面：`http://127.0.0.1:18999/`
   - MuMu 模拟器浏览器：`http://10.0.2.2:18999/`
   - Tailscale 远程访问：`http://<你的100.x地址>:18999/`

---

### 方式 B：免部署 Web 入口（适合云机先打开网页，再用 59997 一键启动自有服务端）

1. **MuMu 兼容极简固定骨架链接（无 `Promise.any`，四镜像自动容灾，适合生成永久短链）**：
   ```text
   https://webmaker.app/create/?layout=full&settings=autoPreview%3Atrue&html=%3Cmeta%20charset%3D%22utf-8%22%3E%3Cmeta%20name%3D%22viewport%22%20content%3D%22width%3Ddevice-width%2Cinitial-scale%3D1%22%3E%3Cdiv%20id%3D%22app%22%3ELoading...%3C%2Fdiv%3E&js=var%20m%3D%5B%22testingcf%22%2C%22fastly%22%2C%22gcore%22%2C%22cdn%22%5D%2Ci%3D0%3B%28function%20n%28%29%7Bif%28i%3E%3Dm.length%29return%3Bvar%20s%3Ddocument.createElement%28%22script%22%29%3Bs.src%3D%22https%3A%2F%2F%22%2Bm%5Bi%2B%2B%5D%2B%22.jsdelivr.net%2Fgh%2Fsilencestarry1-svg%2Fweb-bridge%40latest%2Fsrc%2Fboot.js%22%3Bs.onerror%3Dn%3Bdocument.head.appendChild%28s%29%7D%29%28%29%3B
   ```
2. **GitHub Pages 顶层独立页**：
   `https://silencestarry1-svg.github.io/web-bridge/`

打开后点击左侧 **`🔧 59997` →「🚀 通过 59997 一键部署并启动自有服务端」**，等待约 5 秒服务端启动完成即可自动接入，之后在 MuMu 里直接访问 `http://10.0.2.2:18999/` 即可获得满血体验。

---

## 三、自有服务端 API 一览 (`server/wb_server.py`)

| 类别 | 接口 | 说明 |
| --- | --- | --- |
| 状态与升级 | `GET /api/health` / `POST /api/server/upgrade` | 状态查询、通过自有服务端 (:18999) 直接拉取最新版并热重启（免 59997） |
| 多线程装机 | `POST /api/deploy/run` | Python `ThreadPoolExecutor` 多线程并行下载、安装、自动环境配置与启动（SSE 实时日志） |
| 终端 | `POST /api/exec` / `POST /api/exec/stream` / `POST /api/exec/kill` | 同步执行 / 分块流式执行 / 强杀任务进程树 |
| 文件 | `GET /api/fs/drives` `/list` `/read` `/download` | 盘符列表、目录遍历、智能编码读取、原始下载 |
| 文件 | `POST /api/fs/write` `/upload` `/mkdir` `/rename` `/delete` | 原子保存（支持编码与 `.bak` 备份）、上传、增删改 |
| 桌面 | `GET /api/apps` / `POST /api/launch` | 扫描本机与 Scoop 应用、独立启动程序/URL/管理员运行 |
| 进程 | `GET /api/processes` / `POST /api/processes/kill` | 实时进程过滤列表与结束进程 |
| 剪贴板 | `GET /api/clipboard` / `POST /api/clipboard` | 主机系统剪贴板读写 |
| Tailscale | `GET /api/tailscale/status` / `POST /api/tailscale/firewall` | 读取本机 Tailscale IP 与对端节点、一键放行 Web Bridge 端口防火墙 |
| 状态同步 | `GET /api/state` / `POST /api/state` | 服务端持久化 `~/.web-bridge/workspace-state.json`（PC / MuMu / Tailscale 三端共享配置） |
| 后台任务 | `GET /api/jobs` `/stream` / `POST /api/jobs/run` `/kill` `/clear` | 关网页不中断的持久化后台任务与 SSE 日志随时重连 |
| 系统监控 | `GET /api/system/metrics` | 实时内存、磁盘、CPU 核数、运行时长与多级火箭阶段状态 |
| Stage 3 | `GET/POST /api/services/*` & `/api/plugins/*` & `/api/ext/*` | 本地常驻服务托管与热插拔 Python 插件动态路由 |
| 兼容 | `POST /v1/taskmanager/exec` | 向下兼容原 59997 JSON 响应格式 |

---

## 四、模块结构与命令契约

```text
web-bridge/
├── server/
│   ├── wb_server.py            # 零依赖 Python 3.7+ 服务端（API + 同源静态 UI）
│   └── start-server.ps1        # 纯 ASCII 一键同步静态资源并后台启动脚本
├── config/
│   ├── endpoints.json          # 自有服务端 (:18999) 与 59997 端点配置
│   └── scoopfile.json          # 满意环境快照母版
├── templates/                  # 五大命令模板包（只改 JSON 即可增改命令）
│   ├── manifest.json
│   ├── prelude.ps1             # 共享辅助函数（纯 ASCII，按版本缓存）
│   ├── sandbox-quick.json
│   ├── tailscale.json
│   ├── ssh-setup.json
│   ├── python-scoop.json
│   └── china-apps.json
├── scripts/
│   ├── wb.ps1                  # 沙箱本地 CLI 全能脚本（网页与终端共用）
│   └── check-commands.mjs      # 59997 命令契约静态校验器
├── src/
│   ├── boot.js                 # 无 Promise.any 启动器（本地同源 / 国内 CDN 竞速）
│   ├── main.js                 # Web 桌面主壳与状态编排
│   ├── core/                   # state.js / transport.js / template-engine.js
│   └── ui/                     # topbar / command-view / files-view / apps-view / tm-bootstrap-view / terminal-dock
└── styles/workbench.css        # 全视口 Web 桌面与响应式布局样式
```

### 命令契约校验（保留兼容 59997）

当通过自有服务端 (`:18999`) 执行时，无字符集与长度限制；为确保仓库内置模板在未启动自有服务端、仍走 `59997` 时也 100% 可用，所有内置模板保持纯 ASCII 且编译后 ≤ 7000 字符。提交前运行：

```bash
node scripts/check-commands.mjs
```
