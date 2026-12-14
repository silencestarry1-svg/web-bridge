#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Web Bridge v4.2 — Independent Out-of-Band Keeper / Guardian (:18998)
Zero third-party dependencies, Python 3.7+, intentionally tiny & ultra-stable.

Runs from `~/.web-bridge/keeper/wb_keeper.py` (completely outside `Tools/web-bridge/`) so it:
  1. Never locks or gets overwritten during WebOS (:18999) atomic staging upgrades.
  2. Acts as a crash watchdog: automatically restarts :18999 if it exits unexpectedly (with backoff).
  3. Provides an always-online Out-of-Band Rescue Console at http://<host>:18998/ (local, MuMu, Tailscale):
       - Inspect :18999 health, current/previous backups, and server.log tail
       - 1-click Restart :18999
       - 1-click Rollback to `web-bridge.prev` if a bad update broke :18999
       - 1-click Atomic Staging Upgrade from CDN (auto-rolls back on failure)
"""

import argparse
import http.server
import json
import os
import re
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

KEEPER_VERSION = "4.2.3"
STARTED_AT = time.time()

AUTH_TOKEN = ""
WEBOS_PORT = 18999
KEEPER_PORT = 18998
APP_ROOT = Path.home() / "Tools" / "web-bridge"
DEFAULT_BASE_URL = "https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/"
PYTHON_EXE = sys.executable

OP_LOCK = threading.Lock()
WATCHDOG_ENABLED = True
OP_IN_PROGRESS = False
CRASH_RESTARTS = 0
LAST_OP_MSG = ""
LAST_OP_AT = 0


def _probe_webos(timeout: float = 2.0) -> dict:
    url = f"http://127.0.0.1:{WEBOS_PORT}/api/health"
    req = urllib.request.Request(url, headers={"X-WB-Token": AUTH_TOKEN} if AUTH_TOKEN else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8", errors="replace"))
            return {"online": bool(data.get("ok")), "info": data}
    except Exception as exc:
        return {"online": False, "error": str(exc), "info": None}


def _kill_port_listener(port: int):
    if os.name != "nt":
        return
    ps = (
        f"$c = Get-NetTCPConnection -LocalPort {int(port)} -State Listen -ErrorAction SilentlyContinue; "
        "foreach ($x in $c) { if ($x.OwningProcess -gt 4) { Stop-Process -Id $x.OwningProcess -Force -ErrorAction SilentlyContinue } }"
    )
    subprocess.call(
        ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=0x08000000,
    )


def _spawn_webos_detached() -> dict:
    server_py = APP_ROOT / "server" / "wb_server.py"
    if not server_py.is_file():
        raise FileNotFoundError(f"wb_server.py not found in {APP_ROOT}")
    log_file = APP_ROOT / "server.log"
    cmd = [
        PYTHON_EXE,
        str(server_py),
        "--host",
        "0.0.0.0",
        "--port",
        str(WEBOS_PORT),
        "--root",
        str(APP_ROOT),
        "--log-file",
        str(log_file),
    ]
    if AUTH_TOKEN:
        cmd.extend(["--token", AUTH_TOKEN])

    flags = 0
    if os.name == "nt":
        # NEVER combine DETACHED_PROCESS with CREATE_NO_WINDOW
        flags = 0x08000000 | 0x00000200  # CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    p = subprocess.Popen(
        cmd,
        cwd=str(APP_ROOT),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
        close_fds=True,
    )
    for _ in range(32):
        time.sleep(0.25)
        if p.poll() is not None:
            break
        h = _probe_webos(1.5)
        if h["online"]:
            return {"ok": True, "pid": p.pid, "health": h["info"]}
    return {"ok": False, "pid": p.pid, "error": "WebOS failed to pass /api/health within 8s", "logTail": _read_server_log(2500)}


def _read_server_log(max_chars: int = 4000) -> str:
    lf = APP_ROOT / "server.log"
    if not lf.is_file():
        return ""
    try:
        txt = lf.read_text(encoding="utf-8", errors="replace")
        return txt[-max_chars:] if len(txt) > max_chars else txt
    except OSError:
        return ""


def _read_upgrade_log(max_chars: int = 4000) -> str:
    lf = Path(tempfile.gettempdir()) / "wb-self-upgrade.log"
    if not lf.is_file():
        return ""
    try:
        txt = lf.read_text(encoding="utf-8-sig", errors="replace")
        return txt[-max_chars:] if len(txt) > max_chars else txt
    except OSError:
        return ""


def _prev_dir() -> Path:
    return APP_ROOT.parent / (APP_ROOT.name + ".prev")


def do_restart_webos() -> dict:
    global OP_IN_PROGRESS, LAST_OP_MSG, LAST_OP_AT
    with OP_LOCK:
        OP_IN_PROGRESS = True
        try:
            _kill_port_listener(WEBOS_PORT)
            time.sleep(0.35)
            res = _spawn_webos_detached()
            LAST_OP_MSG = f"restart {'ok' if res.get('ok') else 'failed'} (pid={res.get('pid')})"
            LAST_OP_AT = int(time.time() * 1000)
            return res
        finally:
            OP_IN_PROGRESS = False


def do_rollback_webos() -> dict:
    global OP_IN_PROGRESS, LAST_OP_MSG, LAST_OP_AT
    with OP_LOCK:
        prev = _prev_dir()
        if not (prev / "server" / "wb_server.py").is_file():
            return {"ok": False, "error": f"No previous backup found at {prev}"}
        OP_IN_PROGRESS = True
        try:
            _kill_port_listener(WEBOS_PORT)
            time.sleep(0.45)
            broken = APP_ROOT.parent / (APP_ROOT.name + ".rollback-replaced")
            if broken.exists():
                shutil.rmtree(str(broken), ignore_errors=True)
            if APP_ROOT.exists():
                os.replace(str(APP_ROOT), str(broken))
            os.replace(str(prev), str(APP_ROOT))
            res = _spawn_webos_detached()
            LAST_OP_MSG = f"rollback {'ok' if res.get('ok') else 'failed'}"
            LAST_OP_AT = int(time.time() * 1000)
            return {"rolledBackFrom": str(prev), **res}
        except Exception as exc:
            LAST_OP_MSG = f"rollback error: {exc}"
            LAST_OP_AT = int(time.time() * 1000)
            return {"ok": False, "error": str(exc)}
        finally:
            OP_IN_PROGRESS = False


def _resolve_fresh_base(base_url: str = "") -> str:
    cb = (base_url or "").strip()
    if cb and not any(h in cb for h in ("127.0.0.1", "localhost", "10.", "192.168.", "100.", "@latest")):
        return cb.rstrip("/") + "/"
    try:
        req = urllib.request.Request(
            "https://api.github.com/repos/silencestarry1-svg/web-bridge/commits/main",
            headers={"Accept": "application/vnd.github.sha", "User-Agent": "WebBridge-Keeper/4.2"},
        )
        with urllib.request.urlopen(req, timeout=3) as r:
            sha = r.read().decode("ascii", errors="ignore").strip()
            if re.fullmatch(r"[0-9a-f]{40}", sha, re.IGNORECASE):
                return f"https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@{sha[:12]}/"
    except Exception:
        pass
    return "https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/"


def do_upgrade_webos(base_url: str = "") -> dict:
    global OP_IN_PROGRESS, LAST_OP_MSG, LAST_OP_AT
    clean_base = _resolve_fresh_base(base_url)

    with OP_LOCK:
        OP_IN_PROGRESS = True
        try:
            tmp_dir = Path(tempfile.gettempdir())
            starter = tmp_dir / "wb-keeper-upgrade.ps1"
            upg_log = tmp_dir / "wb-self-upgrade.log"
            urls = [
                clean_base + "server/start-server.ps1",
                "https://ghfast.top/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1",
                "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1",
                "https://testingcf.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
                "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
            ]
            downloaded = False
            curl = shutil.which("curl.exe") or shutil.which("curl")
            for u in urls:
                try:
                    if curl:
                        subprocess.run(
                            [curl, "-fsSL", "--ssl-no-revoke", "--connect-timeout", "8", "--max-time", "20", u, "-o", str(starter)],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=25,
                            creationflags=0x08000000 if os.name == "nt" else 0,
                        )
                    if starter.is_file() and starter.stat().st_size > 500:
                        downloaded = True
                        break
                    with urllib.request.urlopen(u, timeout=15) as r:
                        data = r.read()
                    if len(data) > 500:
                        starter.write_bytes(data)
                        downloaded = True
                        break
                except Exception:
                    pass
            if not downloaded:
                raise RuntimeError("Failed to download start-server.ps1 from all mirrors")

            cmd = [
                "powershell.exe",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(starter),
                "-Port",
                str(WEBOS_PORT),
                "-KeeperPort",
                str(KEEPER_PORT),
                "-BaseUrl",
                clean_base,
                "-AppRoot",
                str(APP_ROOT),
            ]
            if AUTH_TOKEN:
                cmd.extend(["-Token", AUTH_TOKEN])
            if (APP_ROOT / ".git").exists():
                cmd.append("-SkipSync")

            proc = subprocess.run(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=120,
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            out_txt = proc.stdout.decode("utf-8", errors="replace")
            try:
                upg_log.write_text(out_txt, encoding="utf-8-sig")
            except OSError:
                pass
            h = _probe_webos(2.0)
            ok = proc.returncode == 0 and h["online"]
            LAST_OP_MSG = f"upgrade {'ok' if ok else 'failed'} (exit={proc.returncode})"
            LAST_OP_AT = int(time.time() * 1000)
            return {
                "ok": ok,
                "exitCode": proc.returncode,
                "output": out_txt[-3000:],
                "health": h.get("info"),
                "logFile": str(upg_log),
            }
        except Exception as exc:
            LAST_OP_MSG = f"upgrade error: {exc}"
            LAST_OP_AT = int(time.time() * 1000)
            return {"ok": False, "error": str(exc)}
        finally:
            OP_IN_PROGRESS = False


def _watchdog_loop():
    global CRASH_RESTARTS
    consecutive_fails = 0
    time.sleep(10)
    while True:
        time.sleep(8)
        if not WATCHDOG_ENABLED or OP_IN_PROGRESS:
            consecutive_fails = 0
            continue
        h = _probe_webos(1.8)
        if h["online"]:
            consecutive_fails = 0
            continue
        consecutive_fails += 1
        if consecutive_fails < 2:
            continue
        if CRASH_RESTARTS >= 6:
            continue
        # Backoff before auto-restart
        with OP_LOCK:
            if OP_IN_PROGRESS or not WATCHDOG_ENABLED:
                continue
            if _probe_webos(1.5)["online"]:
                consecutive_fails = 0
                continue
            try:
                res = _spawn_webos_detached()
                if res.get("ok"):
                    CRASH_RESTARTS += 1
                    consecutive_fails = 0
            except Exception:
                pass


RESCUE_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Web Bridge Keeper · 独立守护与救援台 (:__KPORT__)</title>
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;padding:20px}
  .wrap{max-width:860px;margin:0 auto}
  .card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px 18px;margin-bottom:14px}
  h1{margin:0 0 6px;font-size:18px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .muted{color:#94a3b8;font-size:12.5px}
  .pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:700}
  .ok{background:#064e3b;color:#6ee7b7}.bad{background:#7f1d1d;color:#fca5a5}
  .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
  button,a.btn{border:1px solid #475569;background:#334155;color:#f8fafc;padding:7px 13px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none}
  button.primary,a.primary{background:#2563eb;border-color:#3b82f6}
  button.okbtn{background:#059669;border-color:#10b981}
  button.warn{background:#b45309;border-color:#f59e0b}
  button:disabled{opacity:.5;cursor:not-allowed}
  pre{background:#020617;color:#cbd5e1;padding:12px;border-radius:8px;overflow:auto;max-height:280px;font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-all}
  input{background:#0f172a;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:6px 9px;font-size:12.5px}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>🛡️ Web Bridge 独立守护救援台 <span class="pill ok">Keeper v__KVER__ (:__KPORT__)</span></h1>
    <div class="muted">本守护进程独立于主 WebOS (:__WPORT__) 运行；即便主服务更新失败、插件卡死或远程 Tailscale 失联，也可在此一键重启、回滚或重装，无需 59997 与 SSH。</div>
    <div id="status" style="margin-top:12px;font-size:13.5px">正在检测主 WebOS (:__WPORT__) 状态...</div>
    <div class="row">
      <a class="btn primary" id="open-webos" href="#">🏠 打开主 WebOS (:__WPORT__)</a>
      <button class="okbtn" id="btn-restart">🔄 重启 WebOS (:__WPORT__)</button>
      <button class="warn" id="btn-rollback">⏪ 回滚到上一版</button>
      <button class="primary" id="btn-upgrade">⚡ 原子拉取最新版并热更</button>
      <button id="btn-refresh">🔎 刷新状态</button>
    </div>
    <div class="row" style="align-items:center">
      <span class="muted">令牌 (如已设 X-WB-Token):</span>
      <input id="tok" placeholder="留空表示免密" style="width:200px" />
    </div>
  </div>
  <div class="card">
    <strong style="font-size:13.5px">📄 操作结果 / server.log</strong>
    <pre id="out">加载中...</pre>
  </div>
</div>
<script>
const WPORT = __WPORT__;
const tokEl = document.getElementById('tok');
tokEl.value = localStorage.getItem('wb_keeper_tok') || '';
tokEl.oninput = () => localStorage.setItem('wb_keeper_tok', tokEl.value.trim());
document.getElementById('open-webos').href = location.protocol + '//' + location.hostname + ':' + WPORT + '/';
function hdrs(){ const t = tokEl.value.trim(); return t ? {'Content-Type':'application/json','X-WB-Token':t} : {'Content-Type':'application/json'}; }
async function refresh(){
  try{
    const r = await fetch('/api/keeper/status', {headers: hdrs()});
    const d = await r.json();
    const h = d.webos || {};
    document.getElementById('status').innerHTML =
      (h.online
        ? '<span class="pill ok">🟢 主 WebOS 在线</span> v' + (h.info.version||'-') + ' · PID ' + (h.info.pid||'-') + ' · ' + (h.info.hostname||'')
        : '<span class="pill bad">🔴 主 WebOS 离线</span> ' + (h.error||'')) +
      ' &nbsp;|&nbsp; 上一版备份: <strong>' + (d.hasPrevBackup ? '✅ 可回滚' : '⚪ 暂无') + '</strong>' +
      ' &nbsp;|&nbsp; 自动看门狗重启次数: ' + (d.crashRestarts||0);
    document.getElementById('btn-rollback').disabled = !d.hasPrevBackup;
    document.getElementById('out').textContent = (d.serverLogTail || '(暂无 server.log)') + (d.upgradeLogTail ? '\\n\\n=== 最近升级日志 ===\\n' + d.upgradeLogTail : '');
  }catch(e){
    document.getElementById('status').textContent = '获取状态失败: ' + e.message;
  }
}
async function act(path, label){
  const out = document.getElementById('out');
  out.textContent = '⏳ 正在执行 ' + label + ' ...';
  try{
    const r = await fetch(path, {method:'POST', headers: hdrs(), body: '{}'});
    const d = await r.json();
    out.textContent = JSON.stringify(d, null, 2);
    setTimeout(refresh, 600);
  }catch(e){
    out.textContent = '执行失败: ' + e.message;
  }
}
document.getElementById('btn-refresh').onclick = refresh;
document.getElementById('btn-restart').onclick = () => act('/api/keeper/restart', '重启 WebOS');
document.getElementById('btn-rollback').onclick = () => act('/api/keeper/rollback', '回滚上一版');
document.getElementById('btn-upgrade').onclick = () => act('/api/keeper/upgrade', '原子拉取最新版');
refresh();
</script>
</body>
</html>
"""


class KeeperHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-WB-Token")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")

    def _check_auth(self) -> bool:
        if not AUTH_TOKEN:
            return True
        got = self.headers.get("X-WB-Token") or ""
        if not got:
            auth = self.headers.get("Authorization") or ""
            if auth.lower().startswith("bearer "):
                got = auth[7:].strip()
        if got != AUTH_TOKEN:
            self._json(401, {"ok": False, "error": "Unauthorized"})
            return False
        return True

    def _json(self, code: int, obj: dict):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_body(self) -> dict:
        n = int(self.headers.get("Content-Length") or "0")
        if n <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path in ("/", "/index.html"):
            html = (
                RESCUE_HTML.replace("__KPORT__", str(KEEPER_PORT))
                .replace("__WPORT__", str(WEBOS_PORT))
                .replace("__KVER__", KEEPER_VERSION)
                .encode("utf-8")
            )
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            return

        if path in ("/api/keeper/status", "/api/health"):
            if not self._check_auth():
                return
            self._json(200, {
                "ok": True,
                "role": "keeper",
                "version": KEEPER_VERSION,
                "pid": os.getpid(),
                "keeperPort": KEEPER_PORT,
                "webosPort": WEBOS_PORT,
                "appRoot": str(APP_ROOT),
                "hasPrevBackup": (_prev_dir() / "server" / "wb_server.py").is_file(),
                "watchdogEnabled": WATCHDOG_ENABLED,
                "crashRestarts": CRASH_RESTARTS,
                "uptimeSec": int(time.time() - STARTED_AT),
                "lastOp": LAST_OP_MSG,
                "lastOpAt": LAST_OP_AT,
                "webos": _probe_webos(1.8),
                "serverLogTail": _read_server_log(2500),
                "upgradeLogTail": _read_upgrade_log(1800),
            })
            return

        self._json(404, {"ok": False, "error": f"Unknown keeper path: {path}"})

    def do_POST(self):
        if not self._check_auth():
            return
        path = urllib.parse.urlsplit(self.path).path
        body = self._read_body()
        if path == "/api/keeper/restart":
            res = do_restart_webos()
            self._json(200 if res.get("ok") else 500, res)
            return
        if path == "/api/keeper/rollback":
            res = do_rollback_webos()
            self._json(200 if res.get("ok") else 500, res)
            return
        if path == "/api/keeper/upgrade":
            res = do_upgrade_webos(str(body.get("baseUrl") or ""))
            self._json(200 if res.get("ok") else 500, res)
            return
        if path == "/api/keeper/watchdog":
            global WATCHDOG_ENABLED
            WATCHDOG_ENABLED = bool(body.get("enabled", True))
            self._json(200, {"ok": True, "watchdogEnabled": WATCHDOG_ENABLED})
            return
        self._json(404, {"ok": False, "error": f"Unknown keeper POST: {path}"})


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _configure_stdio(log_file: str = ""):
    try:
        sys.stdin = open(os.devnull, "r")
    except Exception:
        pass
    if log_file:
        try:
            lp = Path(log_file)
            lp.parent.mkdir(parents=True, exist_ok=True)
            fh = open(str(lp), "a", encoding="utf-8", errors="replace", buffering=1)
            sys.stdout = fh
            sys.stderr = fh
            return
        except Exception:
            pass
    for attr in ("stdout", "stderr"):
        if getattr(sys, attr, None) is None:
            try:
                setattr(sys, attr, open(os.devnull, "w", encoding="utf-8"))
            except Exception:
                pass


def main():
    global AUTH_TOKEN, WEBOS_PORT, KEEPER_PORT, APP_ROOT, DEFAULT_BASE_URL
    ap = argparse.ArgumentParser(description="Web Bridge Out-of-Band Keeper Guardian")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=18998)
    ap.add_argument("--webos-port", type=int, default=18999)
    ap.add_argument("--app-root", default="")
    ap.add_argument("--base-url", default=DEFAULT_BASE_URL)
    ap.add_argument("--token", default="")
    ap.add_argument("--log-file", default="")
    args = ap.parse_args()

    _configure_stdio(args.log_file)
    AUTH_TOKEN = args.token.strip()
    KEEPER_PORT = int(args.port)
    WEBOS_PORT = int(args.webos_port)
    if args.app_root:
        APP_ROOT = Path(args.app_root).resolve()
    if args.base_url:
        DEFAULT_BASE_URL = args.base_url.rstrip("/") + "/"

    threading.Thread(target=_watchdog_loop, daemon=True).start()
    srv = ThreadingHTTPServer((args.host, KEEPER_PORT), KeeperHandler)
    try:
        print(f"[wb-keeper v{KEEPER_VERSION}] Guarding WebOS :{WEBOS_PORT} from http://{args.host}:{KEEPER_PORT}/ (appRoot={APP_ROOT})", flush=True)
    except Exception:
        pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
