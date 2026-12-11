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
  - **模板层**（`templates/*.json`）：内置五大临时沙箱专属模板包：
    - `sandbox-quick.json`：一键唤起商店安装 **Windows Terminal**、快速打开 **Outlook**、原子切换目录执行 **`checkHealth.ps1`**、云机剪贴板读写。
    - `tailscale.json`：**一键装 Tailscale 并入网**、**只装服务不登录**、**登录入网 (`up`)**、状态 / 节点 / IP 一览、`ping` 排障、`serve` 反代本机端口（默认明文 HTTP，避开未开 HTTPS 时的卡死）与**清除反代**、**出口节点**、断开与卸载。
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

### 3. `@latest` 直连模块入口（推荐，绕开 CDN 包索引延迟）

`data.jsdelivr.com` 的包索引刷新有延迟（可长达数小时），上面第 1 条链接靠索引解析版本，
延迟期间会一直加载旧提交。这条链接直接以 `@latest` 拉 `src/main.js`（模块相对路径自动解析
`@latest` 为根），跳过 `boot.js` 与索引，新 tag 推上去后通常立刻生效（jsDelivr 单文件缓存
偶尔会短暂滞后几分钟，刷新即恢复）：

```text
https://webmaker.app/create/?layout=full&settings=autoPreview%3Atrue&html=%3Cmeta%20charset%3D%22utf-8%22%3E%3Cmeta%20name%3D%22viewport%22%20content%3D%22width%3Ddevice-width%2Cinitial-scale%3D1%22%3E%3Clink%20rel%3D%22stylesheet%22%20href%3D%22https%3A%2F%2Ftestingcf.jsdelivr.net%2Fgh%2Fsilencestarry1-svg%2Fweb-bridge%40latest%2Fstyles%2Fworkbench.css%22%3E%3Cdiv%20id%3D%22app%22%3ELoading...%3C%2Fdiv%3E&js=var%20s%3Ddocument.createElement(%22script%22)%3Bs.type%3D%22module%22%3Bs.src%3D%22https%3A%2F%2Ftestingcf.jsdelivr.net%2Fgh%2Fsilencestarry1-svg%2Fweb-bridge%40latest%2Fsrc%2Fmain.js%22%3Bs.onerror%3Dfunction()%7Bdocument.getElementById(%22app%22).textContent%3D%22main.js%20load%20failed%22%7D%3Bdocument.head.appendChild(s)%3B
```

判断当前跑的是哪一版：看右上角 `📦` 徽标。走这条链接会显示 `Direct Module`。

---

## 三、如何新增模板与接口

- **只改模板**：直接编辑 `templates/*.json` 提交即可（或在网页内点击 **「＋ 新建模板」** 调通后点 **「⇄ 导出/导入模板 JSON」** 复制回仓库）。支持 `{{ps:变量}}` 自动单引号安全转义与 `{{num:变量}}` 数值校验。
- **保存满意环境母版**：点击网页内的 **「📤 导出当前满意环境配置」**，将输出的 JSON 覆盖粘贴至 `config/scoopfile.json` 提交，后续新开沙箱点击 **「⚡ 一键复现满意环境」** 即可全自动还原。
- **只改接口**：在 `config/endpoints.json` 中增改环境地址或 `apis` 映射，前端自动渲染下拉选项。

---

## 四、命令契约（v2.5.0 起强制）

v2.4.0 把 12.5 KB 的 `templates/prelude.ps1` 和 34 KB 的 `wb.ps1` base64 直接拼进了每条命令，
导致大量模板在沙箱侧执行失败。v2.5.0 起改为「下载一次 + dot-source」，并把规则写进编译器：

| 规则 | 原因 | 违反时 |
| --- | --- | --- |
| 命令内不得有非 ASCII 字符（含 BOM、中文、全角标点） | 59997 把 body 交给 PowerShell 的 `-Command`；首字符为 U+FEFF 时第一条语句会变成未知命令 `?$ErrorActionPreference`；中文会按 ANSI/GBK 解码成乱码 | 编译期抛错，报出出错片段 |
| 单条命令 ≤ 7000 字符 | Windows 命令行经 `cmd.exe` 只有 8191 字符预算 | 编译期抛错，提示改用下载脚本 |
| 不再内联大段内容 | 同上，内联 34 KB base64 必然截断 | `{{b64asset}}` 超过 1500 字符直接拒绝 |

可用占位符：

- `{{ps:key}}` 单引号安全转义（路径、枚举值）
- `{{num:key}}` 数值校验
- `{{b64:key}}` 把中文等非 ASCII 输入按 UTF-8 base64 传输，命令体保持纯 ASCII（用于公钥、剪贴板文本）
- `{{url:scripts/wb.ps1}}` 解析为当前 CDN 版本的绝对地址，让沙箱侧自己下载
- `usePrelude: true` 只注入约 290 字符的引导头（缓存到 `~/Downloads/wb-prelude.ps1` 后 dot-source），不再内联 prelude

提交前跑一次校验：

```bash
node scripts/check-commands.mjs
```

它会检查 ASCII、长度、占位符残留、重复 id、prelude 编码，并打印每条命令的编译后长度。

---

## 五、`scripts/wb.ps1` 命令行（网页卡片与终端共用同一套逻辑）

沙箱里可以直接 `wb <action>`，也可以只点卡片——两边走的是同一份实现。

**一键类**

| 命令 | 作用 |
| --- | --- |
| `wb tailscale` | 装 Tailscale + 注册启动 tailscaled + 入网登录 |
| `wb all` | init + 逆向套件 + sshd + tailscale |
| `wb sshd` | 启用并配置 sshd（优先系统内置 OpenSSH.Server，失败退回 Scoop） |

**Tailscale 单项**

| 命令 | 作用 |
| --- | --- |
| `wb ts-install` | 只装并注册服务，不登录 |
| `wb ts-up [-Hostname x] [-AcceptRoutes] [-EnableSsh]` | 只做登录入网 |
| `wb ts-status` / `wb ts-ip` / `wb ts-peers` | 状态总览 / 本机 IP / 节点列表 |
| `wb ts-ping -Target <host 或 100.x>` | 连通性测试 |
| `wb ts-serve [-Port 59997] [-Http 80]` | 把本地端口反代到 tailnet |
| `wb ts-serve-off` | 清除所有 serve 反代 |
| `wb ts-exit-node [-Mode advertise/use/off] [-Target <node>]` | 出口节点 |
| `wb ts-down` / `wb ts-uninstall` | 断开组网 / 卸载 |

两个坑已经写进代码，别再踩：

- **`tailscale serve --bg` 在没开 HTTPS 的 tailnet 上会一直阻塞**（不报错、不返回，直到超时）。
  所以 `ts-serve` 会先探 `CertDomains`，为空就立刻给出可操作的报错，默认改走 `--http=80` 明文。
- **`@($null).Count` 等于 1**。用 `@($j.CertDomains).Count -eq 0` 判断「空」是错的，必须先
  `Where-Object { $_ }` 过滤再计数，否则守卫形同虚设。
