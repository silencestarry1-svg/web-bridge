#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Web Bridge v4.5 — Stage 1 Mini Kernel & Out-of-Band Keeper Guardian (:18998)
Zero third-party dependencies, Python 3.7+, single ~22 KB file that boots in < 1s.

Strict 2-Stage Rocket Role:
  Stage 1 (:18998 Keeper/Mini) — starts first (from 59997 or 1-line Mini command), retiring 59997 immediately.
  Stage 2 (:18999 Full WebOS)  — downloaded, verified (py_compile), launched, monitored, upgraded & rolled back
                                 autonomously by :18998 with real-time progress logs exposed via /api/keeper/status.

Runs from `~/.web-bridge/keeper/wb_keeper.py` (outside `Tools/web-bridge/`) so it never locks or gets
overwritten during atomic staging upgrades of :18999.
"""

import argparse
import http.server
import json
import os
import re
import shutil
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

KEEPER_VERSION = "5.5.35"
STARTED_AT = time.time()

AUTH_TOKEN = ""
WEBOS_PORT = 18999
KEEPER_PORT = 18998
APP_ROOT = Path.home() / "Tools" / "web-bridge"
DEFENDER_DIR = Path(r"D:\CloudGameBundle\apps\defender\current")
DEFAULT_BASE_URL = "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/"
PYTHON_EXE = sys.executable

OP_LOCK = threading.Lock()
LOG_LOCK = threading.Lock()
WATCHDOG_ENABLED = True
OP_IN_PROGRESS = False
OP_PHASE = "idle"
OP_ERROR = ""
CRASH_RESTARTS = 0
LAST_OP_MSG = ""
LAST_OP_AT = 0
LIVE_OP_LINES = []
DEFENDER_UNINSTALL_STATE = {
    "ran": False,
    "status": "idle",
    "exitCode": None,
    "detail": "待检测",
    "outputTail": "",
}


def _append_op_log(line: str):
    txt = str(line or "").rstrip("\r\n")
    if not txt:
        return
    ts = time.strftime("%H:%M:%S")
    entry = f"[{ts}] {txt}" if not txt.startswith("[") else txt
    with LOG_LOCK:
        LIVE_OP_LINES.append(entry)
        if len(LIVE_OP_LINES) > 200:
            del LIVE_OP_LINES[:-150]
    try:
        upg_log = Path(tempfile.gettempdir()) / "wb-self-upgrade.log"
        with open(str(upg_log), "a", encoding="utf-8", errors="replace") as fh:
            fh.write(entry + "\n")
    except OSError:
        pass


def _reset_op_log(header: str = ""):
    with LOG_LOCK:
        LIVE_OP_LINES.clear()
    try:
        upg_log = Path(tempfile.gettempdir()) / "wb-self-upgrade.log"
        upg_log.write_text("", encoding="utf-8")
    except OSError:
        pass
    if header:
        _append_op_log(header)


def _get_live_op_log(max_chars: int = 3500) -> str:
    with LOG_LOCK:
        if LIVE_OP_LINES:
            joined = "\n".join(LIVE_OP_LINES)
            return joined[-max_chars:] if len(joined) > max_chars else joined
    return _read_upgrade_log(max_chars)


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


def _has_installed_webos() -> bool:
    return (APP_ROOT / "server" / "wb_server.py").is_file()


def do_restart_webos() -> dict:
    global OP_IN_PROGRESS, OP_PHASE, OP_ERROR, LAST_OP_MSG, LAST_OP_AT
    with OP_LOCK:
        OP_IN_PROGRESS = True
        OP_PHASE = "restarting"
        OP_ERROR = ""
        _reset_op_log(f"[Keeper] 正在重启主 WebOS (:{WEBOS_PORT})...")
        try:
            _kill_port_listener(WEBOS_PORT)
            time.sleep(0.35)
            res = _spawn_webos_detached()
            ok = bool(res.get("ok"))
            OP_PHASE = "done" if ok else "failed"
            OP_ERROR = "" if ok else str(res.get("error") or "restart failed")
            LAST_OP_MSG = f"restart {'ok' if ok else 'failed'} (pid={res.get('pid')})"
            LAST_OP_AT = int(time.time() * 1000)
            _append_op_log(f"[Keeper] {LAST_OP_MSG}")
            return res
        except Exception as exc:
            OP_PHASE = "failed"
            OP_ERROR = str(exc)
            LAST_OP_MSG = f"restart error: {exc}"
            LAST_OP_AT = int(time.time() * 1000)
            _append_op_log(f"[Keeper] ❌ {LAST_OP_MSG}")
            return {"ok": False, "error": str(exc)}
        finally:
            OP_IN_PROGRESS = False


def do_rollback_webos() -> dict:
    global OP_IN_PROGRESS, OP_PHASE, OP_ERROR, LAST_OP_MSG, LAST_OP_AT
    with OP_LOCK:
        prev = _prev_dir()
        if not (prev / "server" / "wb_server.py").is_file():
            return {"ok": False, "error": f"No previous backup found at {prev}"}
        OP_IN_PROGRESS = True
        OP_PHASE = "rolling_back"
        OP_ERROR = ""
        _reset_op_log(f"[Keeper] 正在原子回滚至上一版本 ({prev})...")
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
            ok = bool(res.get("ok"))
            OP_PHASE = "done" if ok else "failed"
            OP_ERROR = "" if ok else str(res.get("error") or "rollback failed")
            LAST_OP_MSG = f"rollback {'ok' if ok else 'failed'}"
            LAST_OP_AT = int(time.time() * 1000)
            _append_op_log(f"[Keeper] {LAST_OP_MSG}")
            return {"rolledBackFrom": str(prev), **res}
        except Exception as exc:
            OP_PHASE = "failed"
            OP_ERROR = str(exc)
            LAST_OP_MSG = f"rollback error: {exc}"
            LAST_OP_AT = int(time.time() * 1000)
            _append_op_log(f"[Keeper] ❌ {LAST_OP_MSG}")
            return {"ok": False, "error": str(exc)}
        finally:
            OP_IN_PROGRESS = False


def _resolve_fresh_base(base_url: str = "") -> str:
    cb = (base_url or "").strip()
    # Trust only already-immutable SHA/semver pinned CDN URLs or live raw proxies (never @latest or testingcf@main!)
    is_immutable_cdn = bool(
        re.match(
            r"^https://(?:fastly|testingcf|gcore|cdn)\.jsdelivr\.net/gh/silencestarry1-svg/web-bridge@(?:v\d+\.\d+\.\d+|[0-9a-f]{7,40})/?$",
            cb,
            re.IGNORECASE,
        )
    )
    if is_immutable_cdn:
        return cb.rstrip("/") + "/"
    ctx = ssl._create_unverified_context()
    ua = "WebBridge-Keeper/5.3"
    # 1. Exact latest commit SHA from GitHub API
    try:
        req = urllib.request.Request(
            "https://api.github.com/repos/silencestarry1-svg/web-bridge/commits/main",
            headers={"Accept": "application/vnd.github.sha", "User-Agent": ua},
        )
        with urllib.request.urlopen(req, timeout=2.5, context=ctx) as r:
            sha = r.read().decode("ascii", errors="ignore").strip()
            if re.fullmatch(r"[0-9a-f]{40}", sha, re.IGNORECASE):
                return f"https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@{sha[:12]}/"
    except Exception:
        pass
    # 2. China-reachable jsDelivr package metadata -> immutable latest semver tag (0 cache lag!)
    try:
        req = urllib.request.Request(
            "https://data.jsdelivr.com/v1/package/gh/silencestarry1-svg/web-bridge",
            headers={"User-Agent": ua},
        )
        with urllib.request.urlopen(req, timeout=3.5, context=ctx) as r:
            meta = json.loads(r.read().decode("utf-8", errors="ignore"))
            vers = meta.get("versions") or []
            if vers and re.fullmatch(r"\d+\.\d+\.\d+", str(vers[0]).strip()):
                return f"https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@v{str(vers[0]).strip()}/"
    except Exception:
        pass
    # 3. Live China raw mirror
    return "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/"


def _kill_process_tree(proc) -> None:
    if proc is None:
        return
    try:
        if proc.poll() is not None:
            return
    except Exception:
        return
    if os.name == "nt":
        try:
            subprocess.call(
                ["taskkill.exe", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=0x08000000,
                timeout=8,
            )
            return
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        pass


def _curl_supports_no_revoke(curl_bin: str) -> bool:
    if not curl_bin:
        return False
    try:
        out = subprocess.check_output(
            [curl_bin, "--help", "all"],
            stderr=subprocess.STDOUT,
            timeout=4,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        return b"--ssl-no-revoke" in out
    except Exception:
        return False


def _download_starter_fast(starter_path: Path, clean_base: str) -> str:
    urls = []
    for u in (
        clean_base + "server/start-server.ps1",
        "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1",
        "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
        "https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
        "https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1",
    ):
        if u not in urls:
            urls.append(u)

    curl = shutil.which("curl.exe") or shutil.which("curl")
    no_revoke = _curl_supports_no_revoke(curl) if curl else False
    ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0"
    ctx = ssl._create_unverified_context()

    def _starter_ok(data: bytes) -> bool:
        return (
            len(data) > 8000
            and b"Sync-AssetsFast" in data
            and b"Build-ServerArgs" in data
            and b"[4/4]" in data
        )

    for u in urls:
        try:
            if starter_path.exists():
                starter_path.unlink()
        except OSError:
            pass
        _append_op_log(f"[Keeper] 拉取引导器: {u}")
        if curl:
            try:
                c_args = [curl, "-fsSL"]
                if no_revoke:
                    c_args.append("--ssl-no-revoke")
                c_args.extend(["--connect-timeout", "4", "--max-time", "12", "-A", ua, u, "-o", str(starter_path)])
                cp = subprocess.run(
                    c_args,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=15,
                    creationflags=0x08000000 if os.name == "nt" else 0,
                )
                if cp.returncode == 0 and starter_path.is_file() and _starter_ok(starter_path.read_bytes()):
                    return u
            except Exception:
                pass
            try:
                if starter_path.exists():
                    starter_path.unlink()
            except OSError:
                pass
        try:
            req = urllib.request.Request(u, headers={"User-Agent": ua})
            with urllib.request.urlopen(req, timeout=10, context=ctx) as r:
                data = r.read()
                cl = r.headers.get("Content-Length")
                if cl and len(data) < int(cl):
                    raise IOError("truncated starter")
            if _starter_ok(data):
                starter_path.write_bytes(data)
                return u
        except Exception:
            pass
    raise RuntimeError("Failed to download start-server.ps1 from all China/CDN mirrors")


def do_upgrade_webos(base_url: str = "", keep_log: bool = False) -> dict:
    global OP_IN_PROGRESS, OP_PHASE, OP_ERROR, LAST_OP_MSG, LAST_OP_AT
    clean_base = _resolve_fresh_base(base_url)

    with OP_LOCK:
        OP_IN_PROGRESS = True
        OP_PHASE = "downloading_starter"
        OP_ERROR = ""
        header = f"[Keeper v{KEEPER_VERSION}] 开始部署/原子升级完整 WebOS (:{WEBOS_PORT}) ..."
        if keep_log:
            _append_op_log("")
            _append_op_log(header)
        else:
            _reset_op_log(header)
        try:
            tmp_dir = Path(tempfile.gettempdir())
            starter = tmp_dir / "wb-keeper-upgrade.ps1"
            upg_log = tmp_dir / "wb-self-upgrade.log"

            won_url = _download_starter_fast(starter, clean_base)
            _append_op_log(f"[Keeper] 引导器就绪 ({won_url})")

            OP_PHASE = "staging_webos"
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

            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                bufsize=0,
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            out_lines = []
            timed_out = [False]
            def _kill_on_timeout():
                if proc.poll() is None:
                    timed_out[0] = True
                    _kill_process_tree(proc)
                    _append_op_log("[Keeper] ❌ 部署超时 (120s) 已强杀进程树")
            watchdog = threading.Timer(120.0, _kill_on_timeout)
            watchdog.daemon = True
            watchdog.start()
            try:
                while True:
                    line = proc.stdout.readline()
                    if not line:
                        if proc.poll() is not None:
                            break
                        time.sleep(0.05)
                        continue
                    try:
                        decoded = line.decode("utf-8").rstrip("\r\n")
                    except UnicodeDecodeError:
                        decoded = line.decode("gb18030", errors="replace").rstrip("\r\n")
                    if decoded.strip():
                        out_lines.append(decoded)
                        _append_op_log(decoded)
                        if "[2/4]" in decoded:
                            OP_PHASE = "starting_webos"
                        elif "[4/4]" in decoded:
                            OP_PHASE = "verifying"
            finally:
                watchdog.cancel()

            rc = -2 if timed_out[0] else proc.wait(timeout=10)
            h = _probe_webos(2.5)
            ok = (rc == 0) and bool(h.get("online"))
            OP_PHASE = "done" if ok else "failed"
            OP_ERROR = "" if ok else (h.get("error") or f"exit={rc}")
            LAST_OP_MSG = f"upgrade {'ok' if ok else 'failed'} (exit={rc})"
            LAST_OP_AT = int(time.time() * 1000)
            _append_op_log(f"[Keeper] {'✅ 完整 WebOS 已上线!' if ok else '❌ 部署未完成: ' + LAST_OP_MSG}")
            return {
                "ok": ok,
                "exitCode": rc,
                "output": "\n".join(out_lines)[-3000:],
                "health": h.get("info"),
                "logFile": str(upg_log),
            }
        except Exception as exc:
            OP_PHASE = "failed"
            OP_ERROR = str(exc)
            LAST_OP_MSG = f"upgrade error: {exc}"
            LAST_OP_AT = int(time.time() * 1000)
            _append_op_log(f"[Keeper] ❌ {LAST_OP_MSG}")
            return {"ok": False, "error": str(exc)}
        finally:
            OP_IN_PROGRESS = False


def start_upgrade_async(base_url: str = "") -> dict:
    if OP_IN_PROGRESS:
        return {"ok": True, "started": False, "alreadyRunning": True, "opPhase": OP_PHASE}
    t = threading.Thread(target=do_upgrade_webos, args=(base_url,), daemon=True)
    t.start()
    return {"ok": True, "started": True, "alreadyRunning": False, "opPhase": "starting"}


def _verify_defender_removed() -> list:
    """Return any remaining defender Windows services still present after uninstall.ps1."""
    if os.name != "nt":
        return []
    remaining = []
    for svc in ("my_defender", "iofilter"):
        try:
            p = subprocess.run(
                ["sc.exe", "query", svc],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                timeout=6,
                creationflags=0x08000000,
            )
            # sc query exits 1060 when service does not exist
            if p.returncode == 0:
                remaining.append(svc)
        except Exception:
            pass
    return remaining


def do_auto_uninstall_defender(force: bool = False, keep_busy: bool = False):
    """Run ONLY D:\\CloudGameBundle\\apps\\defender\\current\\uninstall.ps1 once on :18998 Keeper startup,
    strictly waiting for completion and streaming live output into OP_LOG before Stage 2 starts.
    Never executes install.ps1 or checkHealth.ps1 (those remain strictly manual).
    """
    global DEFENDER_UNINSTALL_STATE, OP_IN_PROGRESS, OP_PHASE
    script_path = DEFENDER_DIR / "uninstall.ps1"
    if not script_path.is_file():
        DEFENDER_UNINSTALL_STATE = {
            "ran": False,
            "status": "skipped",
            "exitCode": None,
            "durationMs": 0,
            "verified": True,
            "remainingServices": [],
            "detail": f"未检测到 {script_path}（非云沙箱环境已跳过）",
            "outputTail": "",
        }
        if not keep_busy:
            OP_IN_PROGRESS = False
            OP_PHASE = "idle"
        return DEFENDER_UNINSTALL_STATE

    marker = Path(tempfile.gettempdir()) / "wb-defender-uninstall.done"
    if not force and marker.is_file():
        DEFENDER_UNINSTALL_STATE = {
            "ran": True,
            "status": "done",
            "exitCode": 0,
            "durationMs": 0,
            "verified": True,
            "remainingServices": [],
            "detail": "本会话已自动执行过 uninstall.ps1（跳过重复执行）",
            "outputTail": "",
        }
        _append_op_log("[Keeper] ✅ 本会话已执行过 uninstall.ps1（跳过重复执行）")
        if not keep_busy:
            OP_IN_PROGRESS = False
            OP_PHASE = "idle"
        return DEFENDER_UNINSTALL_STATE

    # Fast pre-check: if Defender services are already absent (not forced), skip the 15s uninstall.ps1 immediately!
    if not force:
        pre_rem = _verify_defender_removed()
        if len(pre_rem) == 0:
            try:
                marker.write_text(f"exit=0 ts={int(time.time())} precheck=clean\n", encoding="utf-8")
            except OSError:
                pass
            DEFENDER_UNINSTALL_STATE = {
                "ran": False,
                "status": "done",
                "exitCode": 0,
                "durationMs": 0,
                "verified": True,
                "remainingServices": [],
                "detail": "预检确认 my_defender/iofilter 服务均不存在，已秒级跳过 uninstall.ps1",
                "outputTail": "",
            }
            _append_op_log("[Keeper] ✅ 预检确认 my_defender/iofilter 服务均不存在，跳过 uninstall.ps1 直接启动 WebOS")
            if not keep_busy:
                OP_IN_PROGRESS = False
                OP_PHASE = "idle"
            return DEFENDER_UNINSTALL_STATE

    with OP_LOCK:
        OP_IN_PROGRESS = True
        OP_PHASE = "uninstalling_defender"
        t0 = time.time()
        DEFENDER_UNINSTALL_STATE = {
            "ran": False,
            "status": "running",
            "exitCode": None,
            "durationMs": 0,
            "verified": False,
            "remainingServices": [],
            "detail": "正在执行 defender uninstall.ps1 并严格等待结束...",
            "outputTail": "",
        }
        _reset_op_log(f"[Keeper v{KEEPER_VERSION}] 🧹 检测到沙箱 Defender，优先执行 {script_path} 并严格等待结束（不跑 install/checkHealth）...")
        out_lines = []
        try:
            proc = subprocess.Popen(
                ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script_path)],
                cwd=str(DEFENDER_DIR),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                bufsize=0,
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            timed_out = [False]
            def _kill_uninst_on_timeout():
                if proc.poll() is None:
                    timed_out[0] = True
                    _kill_process_tree(proc)
                    _append_op_log("[uninstall] ❌ 执行超时 (120s) 已强杀进程树")
            uninst_watchdog = threading.Timer(120.0, _kill_uninst_on_timeout)
            uninst_watchdog.daemon = True
            uninst_watchdog.start()
            try:
                while True:
                    line = proc.stdout.readline()
                    if not line:
                        if proc.poll() is not None:
                            break
                        time.sleep(0.05)
                        continue
                    try:
                        decoded = line.decode("utf-8").rstrip("\r\n")
                    except UnicodeDecodeError:
                        decoded = line.decode("gb18030", errors="replace").rstrip("\r\n")
                    if decoded.strip():
                        out_lines.append(decoded)
                        _append_op_log(f"[uninstall] {decoded}")
            finally:
                uninst_watchdog.cancel()

            rc = -2 if timed_out[0] else proc.wait(timeout=10)
            dur_ms = int((time.time() - t0) * 1000)
            remaining = _verify_defender_removed()
            # Some uninstall.ps1 commands (taskkill / sc delete) return non-zero when a service/process is already absent;
            # treat as success whenever not timed out and no defender services remain!
            ok = (not timed_out) and (len(remaining) == 0)
            if ok:
                try:
                    marker.write_text(f"exit={rc} ts={int(time.time())} durMs={dur_ms}\n", encoding="utf-8")
                except OSError:
                    pass
            verify_txt = "服务复检通过 (my_defender/iofilter 已移除)" if not remaining else f"残留服务: {', '.join(remaining)}"
            DEFENDER_UNINSTALL_STATE = {
                "ran": True,
                "status": "done" if ok else "failed",
                "exitCode": rc,
                "durationMs": dur_ms,
                "verified": len(remaining) == 0,
                "remainingServices": remaining,
                "detail": f"uninstall.ps1 已结束 (exit={rc}, {dur_ms / 1000.0:.1f}s) · {verify_txt}",
                "outputTail": "\n".join(out_lines)[-2500:],
            }
            _append_op_log(f"[Keeper] {'✅' if ok else '⚠️'} uninstall.ps1 执行结束 (exit={rc}, {dur_ms / 1000.0:.1f}s) · {verify_txt}")
            return DEFENDER_UNINSTALL_STATE
        except Exception as exc:
            dur_ms = int((time.time() - t0) * 1000)
            DEFENDER_UNINSTALL_STATE = {
                "ran": True,
                "status": "failed",
                "exitCode": -1,
                "durationMs": dur_ms,
                "verified": False,
                "remainingServices": [],
                "detail": f"自动执行 uninstall.ps1 异常: {exc}",
                "outputTail": "\n".join(out_lines)[-2500:],
            }
            _append_op_log(f"[Keeper] ⚠️ 自动执行 uninstall.ps1 异常: {exc}")
            return DEFENDER_UNINSTALL_STATE
        finally:
            if not keep_busy:
                OP_IN_PROGRESS = False
                OP_PHASE = "idle"


def _watchdog_loop():
    global CRASH_RESTARTS
    consecutive_fails = 0
    time.sleep(12)
    while True:
        time.sleep(8)
        if not WATCHDOG_ENABLED or OP_IN_PROGRESS or not _has_installed_webos():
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
        with OP_LOCK:
            if OP_IN_PROGRESS or not WATCHDOG_ENABLED or not _has_installed_webos():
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
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%23059669'/%3E%3Ctext x='50%25' y='54%25' dominant-baseline='middle' text-anchor='middle' fill='%23ffffff' font-family='sans-serif' font-size='28' font-weight='800'%3EWB%3C/text%3E%3C/svg%3E" />
<title>Web Bridge Keeper · Stage 1 独立守护与救援台 (:__KPORT__)</title>
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;padding:20px}
  .wrap{max-width:860px;margin:0 auto}
  .card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px 18px;margin-bottom:14px}
  h1{margin:0 0 6px;font-size:18px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .muted{color:#94a3b8;font-size:12.5px}
  .pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:700}
  .ok{background:#064e3b;color:#6ee7b7}.bad{background:#7f1d1d;color:#fca5a5}.busy{background:#1e3a8a;color:#93c5fd}
  .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
  button,a.btn{border:1px solid #475569;background:#334155;color:#f8fafc;padding:7px 13px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none}
  button.primary,a.primary{background:#2563eb;border-color:#3b82f6}
  button.okbtn{background:#059669;border-color:#10b981}
  button.warn{background:#b45309;border-color:#f59e0b}
  button:disabled{opacity:.5;cursor:not-allowed}
  pre{background:#020617;color:#cbd5e1;padding:12px;border-radius:8px;overflow:auto;max-height:320px;font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-all;user-select:text;-webkit-user-select:text}
  input{background:#0f172a;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:6px 9px;font-size:12.5px}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>🛡️ Web Bridge Stage 1 独立守护救援台 <span class="pill ok">Keeper v__KVER__ (:__KPORT__)</span></h1>
    <div class="muted">本迷你守护进程独立于主 WebOS (:__WPORT__) 运行；负责从零拉起、崩溃自愈、原子热更与一键回滚，完全不依赖 59997 与 SSH。</div>
    <div id="status" style="margin-top:12px;font-size:13.5px">正在检测主 WebOS (:__WPORT__) 状态...</div>
    <div class="row">
      <a class="btn primary" id="open-webos" href="#">🏠 打开主 WebOS (:__WPORT__)</a>
      <button class="okbtn" id="btn-restart">🔄 重启 WebOS (:__WPORT__)</button>
      <button class="warn" id="btn-rollback">⏪ 回滚到上一版</button>
      <button class="primary" id="btn-upgrade">⚡ 原子安装 / 拉取最新版</button>
      <button id="btn-refresh">🔎 刷新状态</button>
    </div>
    <div class="row" style="align-items:center">
      <span class="muted">令牌 (如已设 X-WB-Token):</span>
      <input id="tok" placeholder="留空表示免密" style="width:200px" />
    </div>
  </div>
  <div class="card">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <strong style="font-size:13.5px">📄 实时装机 / 升级日志 &amp; server.log</strong>
      <button id="btn-copy-log" style="padding:4px 10px;font-size:12px">📋 复制日志</button>
    </div>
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
let pollTimer = null;
async function refresh(){
  try{
    const r = await fetch('/api/keeper/status', {headers: hdrs()});
    const d = await r.json();
    const h = d.webos || {};
    const busyBadge = d.opInProgress ? ' <span class="pill busy">⏳ ' + (d.opPhase||'部署中') + '</span>' : '';
    document.getElementById('status').innerHTML =
      (h.online
        ? '<span class="pill ok">🟢 主 WebOS 在线</span> v' + (h.info.version||'-') + ' · PID ' + (h.info.pid||'-') + ' · ' + (h.info.hostname||'')
        : '<span class="pill bad">🔴 主 WebOS 离线</span> ' + (h.error||'')) + busyBadge +
      ' &nbsp;|&nbsp; 上一版备份: <strong>' + (d.hasPrevBackup ? '✅ 可回滚' : '⚪ 暂无') + '</strong>' +
      ' &nbsp;|&nbsp; 看门狗重启: ' + (d.crashRestarts||0);
    document.getElementById('btn-rollback').disabled = !d.hasPrevBackup || d.opInProgress;
    document.getElementById('btn-upgrade').disabled = d.opInProgress;
    document.getElementById('out').textContent =
      (d.upgradeLogTail ? '=== 实时部署 / 升级日志 ===\\n' + d.upgradeLogTail + '\\n\\n' : '') +
      (d.serverLogTail ? '=== server.log ===\\n' + d.serverLogTail : '(暂无 server.log)');
    if (d.opInProgress && !pollTimer) {
      pollTimer = setInterval(refresh, 1500);
    } else if (!d.opInProgress && pollTimer) {
      clearInterval(pollTimer); pollTimer = null;
    }
  }catch(e){
    document.getElementById('status').textContent = '获取状态失败: ' + e.message;
  }
}
async function act(path, label, extra){
  const out = document.getElementById('out');
  out.textContent = '⏳ 正在执行 ' + label + ' ...';
  try{
    const r = await fetch(path, {method:'POST', headers: hdrs(), body: JSON.stringify(extra || {})});
    const d = await r.json();
    out.textContent = JSON.stringify(d, null, 2);
    setTimeout(refresh, 500);
  }catch(e){
    out.textContent = '执行失败: ' + e.message;
  }
}
document.getElementById('btn-refresh').onclick = refresh;
document.getElementById('btn-copy-log').onclick = async () => {
  const txt = document.getElementById('out').textContent || '';
  const btn = document.getElementById('btn-copy-log');
  let ok = false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(txt); ok = true; } catch (_) {}
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = txt; ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      ok = document.execCommand('copy'); document.body.removeChild(ta);
    } catch (_) {}
  }
  btn.textContent = ok ? '✅ 已复制日志' : '❌ 复制失败';
  setTimeout(() => { btn.textContent = '📋 复制日志'; }, 2000);
};
document.getElementById('btn-restart').onclick = () => act('/api/keeper/restart', '重启 WebOS');
document.getElementById('btn-rollback').onclick = () => act('/api/keeper/rollback', '回滚上一版');
document.getElementById('btn-upgrade').onclick = () => act('/api/keeper/upgrade', '原子拉取最新版', {async: true});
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
        if path == "/favicon.ico":
            svg = (
                b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
                b'<rect width="64" height="64" rx="14" fill="#059669"/>'
                b'<text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" '
                b'fill="#fff" font-family="sans-serif" font-size="28" font-weight="800">WB</text></svg>'
            )
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "image/svg+xml")
            self.send_header("Content-Length", str(len(svg)))
            self.end_headers()
            self.wfile.write(svg)
            return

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
                "hasInstalledWebos": _has_installed_webos(),
                "hasPrevBackup": (_prev_dir() / "server" / "wb_server.py").is_file(),
                "watchdogEnabled": WATCHDOG_ENABLED,
                "opInProgress": OP_IN_PROGRESS,
                "opPhase": OP_PHASE,
                "opError": OP_ERROR,
                "crashRestarts": CRASH_RESTARTS,
                "uptimeSec": int(time.time() - STARTED_AT),
                "lastOp": LAST_OP_MSG,
                "lastOpAt": LAST_OP_AT,
                "defenderUninstall": DEFENDER_UNINSTALL_STATE,
                "webos": _probe_webos(1.5),
                "serverLogTail": _read_server_log(2500),
                "upgradeLogTail": _get_live_op_log(3500),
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
            base_u = str(body.get("baseUrl") or "")
            if body.get("async"):
                res = start_upgrade_async(base_u)
                self._json(200, res)
            else:
                res = do_upgrade_webos(base_u)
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
    global AUTH_TOKEN, WEBOS_PORT, KEEPER_PORT, APP_ROOT, DEFAULT_BASE_URL, OP_IN_PROGRESS, OP_PHASE
    ap = argparse.ArgumentParser(description="Web Bridge Stage 1 Mini Kernel & Keeper Guardian")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=18998)
    ap.add_argument("--webos-port", type=int, default=18999)
    ap.add_argument("--app-root", default="")
    ap.add_argument("--base-url", default=DEFAULT_BASE_URL)
    ap.add_argument("--token", default="")
    ap.add_argument("--log-file", default="")
    ap.add_argument("--auto-bootstrap", action="store_true", help="Automatically install & launch WebOS (:18999) on startup if offline")
    ap.add_argument("--no-auto-uninstall", action="store_true", help="Disable automatic defender uninstall.ps1 execution on Keeper startup")
    args = ap.parse_args()

    _configure_stdio(args.log_file)
    AUTH_TOKEN = args.token.strip()
    KEEPER_PORT = int(args.port)
    WEBOS_PORT = int(args.webos_port)
    if args.app_root:
        APP_ROOT = Path(args.app_root).resolve()
    else:
        cg = Path(r"C:\Users\cloudgame0")
        home = cg if cg.is_dir() else Path.home()
        APP_ROOT = home / "Tools" / "web-bridge"
    if args.base_url:
        DEFAULT_BASE_URL = args.base_url.rstrip("/") + "/"

    # Bind :18998 HTTP server FIRST so the browser connects within ~1 second!
    srv = ThreadingHTTPServer((args.host, KEEPER_PORT), KeeperHandler)

    threading.Thread(target=_watchdog_loop, daemon=True).start()

    # Strictly sequential startup sequence:
    # 1) Wait for Defender uninstall.ps1 to finish (streaming live logs into OP_LOG)
    # 2) Only AFTER uninstall.ps1 completes, proceed to deploy/start Stage 2 WebOS (:18999)!
    will_uninstall = not args.no_auto_uninstall
    will_boot = bool(args.auto_bootstrap)
    if will_uninstall or will_boot:
        OP_IN_PROGRESS = True
        OP_PHASE = "uninstalling_defender" if will_uninstall else "bootstrapping"

        def _startup_sequence():
            global OP_IN_PROGRESS, OP_PHASE
            try:
                if will_uninstall:
                    do_auto_uninstall_defender(keep_busy=will_boot)
                if will_boot:
                    h = _probe_webos(1.2)
                    if not h["online"]:
                        do_upgrade_webos(DEFAULT_BASE_URL, keep_log=will_uninstall)
                    else:
                        OP_IN_PROGRESS = False
                        OP_PHASE = "idle"
            except Exception as exc:
                _append_op_log(f"[Keeper] ⚠️ 启动序列异常: {exc}")
                OP_IN_PROGRESS = False
                OP_PHASE = "failed"
            finally:
                if not OP_LOCK.locked():
                    OP_IN_PROGRESS = False
                    if OP_PHASE in ("uninstalling_defender", "bootstrapping"):
                        OP_PHASE = "idle"

        threading.Thread(target=_startup_sequence, daemon=True).start()

    try:
        print(f"[wb-keeper v{KEEPER_VERSION}] Stage 1 Mini Guardian online at http://{args.host}:{KEEPER_PORT}/ (guarding :{WEBOS_PORT}, appRoot={APP_ROOT})", flush=True)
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
