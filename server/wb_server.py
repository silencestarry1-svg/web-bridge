#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Web Bridge v3 Local Agent Server (Zero external dependencies, Python 3.7+)

Provides a universal, standalone Windows/cross-platform HTTP + SSE backend so the
Web Desktop & Terminal UI works completely independently of TaskManager (59997):
  - Same-origin static UI hosting (eliminates MuMu Mixed-Content / CORS / iframe / CDN issues)
  - Real-time streaming PowerShell / CMD execution via SSE + process termination
  - Full Web File Manager & Editor API (drives, list, read/write with encoding, upload, download, mkdir, rename, delete)
  - Detached Application Launcher & Installed Apps Scanner (zero Explorer dependency)
  - Running Process Monitor & Kill API
  - Host Clipboard Read / Write API

Usage:
  python wb_server.py --host 0.0.0.0 --port 18999 [--root <web-bridge-dir>] [--token <optional-token>]
"""

import argparse
import base64
import concurrent.futures
import ctypes
import glob
import gzip
import hashlib
import http.server
import json
import mimetypes
import os
import platform
import queue
import re
import shutil
import socket
import socketserver
import ssl
import string
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path

SERVER_VERSION = "5.5.40"
STARTED_AT = time.time()
LISTEN_PORT = 18999
KEEPER_PORT = 18998

SECRET_PATTERNS = [
    (re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"), "***SSH_PRIVATE_KEY_REDACTED***"),
    (re.compile(r"tskey-(?:auth|api|client)-[A-Za-z0-9_-]{8,}", re.IGNORECASE), "tskey-***REDACTED***"),
    (re.compile(r"\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b"), "ghp_***REDACTED***"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"), "github_pat_***REDACTED***"),
    (re.compile(r"(-Token\s+['\"]?)([^'\"\s]+)(['\"]?)", re.IGNORECASE), r"\1***REDACTED***\3"),
    (re.compile(r"(X-WB-Token\s*[:=]\s*)([^\s\"']+)", re.IGNORECASE), r"\1***REDACTED***"),
    (re.compile(r"(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})", re.IGNORECASE), r"\1***REDACTED***"),
]


def redact_secrets(text: str) -> str:
    if not text:
        return text
    out = str(text)
    for pat, repl in SECRET_PATTERNS:
        out = pat.sub(repl, out)
    return out

# Active running processes/tasks keyed by task_id -> {proc, cancel, procs, cwd, started_at}
ACTIVE_TASKS = {}
ACTIVE_TASKS_LOCK = threading.Lock()
MSI_INSTALL_LOCK = threading.Lock()
SYSTEM_APPS_CACHE = {"ts": 0.0, "data": None}
SYSTEM_APPS_LOCK = threading.Lock()

# Optional bearer token (disabled by default for local loopback/emulator frictionless use)
AUTH_TOKEN = ""
STATIC_ROOT = Path(__file__).resolve().parent.parent

# Stage 2/3 WebOS Runtime managers (initialized in init_webos_runtime)
STATE_STORE = None
JOB_MANAGER = None
SERVICE_MANAGER = None
PLUGIN_MANAGER = None
IGNITION_MANAGER = None
LOG_WATCH_MANAGER = None
WEBOS_RUNTIME_MOD = None


def build_plugin_ctx(port: int = None) -> dict:
    p = int(port or LISTEN_PORT)
    return {
        "home": str(get_sandbox_user_home()),
        "staticRoot": str(STATIC_ROOT),
        "port": p,
        "listenPort": p,
        "keeperPort": KEEPER_PORT,
        "isAdmin": is_admin(),
        "serverVersion": SERVER_VERSION,
        "getTailscaleStatus": lambda: get_tailscale_status(p),
        "scanKnownApps": scan_known_apps,
    }


def deploy_software_items(
    items: list,
    profile: dict,
    mode: str = "direct",
    mirror: str = "https://gh-proxy.com/",
    concurrency: int = 4,
    auto_launch: bool = True,
    log_cb=None,
    cancel_ev: threading.Event = None,
    child_procs: list = None,
    child_lock: threading.Lock = None,
    listen_port: int = None,
) -> list:
    """Reusable multi-threaded software installer + auto-configurer shared by /api/deploy/run and Ignition."""
    mode = str(mode or "direct").lower()
    concurrency = max(1, min(8, int(concurrency or 4)))
    cancel_ev = cancel_ev or threading.Event()
    child_procs = child_procs if child_procs is not None else []
    child_lock = child_lock or threading.Lock()
    port = int(listen_port or LISTEN_PORT)
    prelude_path = STATIC_ROOT / "templates" / "prelude.ps1"
    wb_url = f"http://127.0.0.1:{port}/scripts/wb.ps1"
    profile_with_wb = {**(profile or {}), "wbUrl": wb_url}

    def log(tag: str, msg: str):
        if callable(log_cb):
            log_cb(tag, msg)

    def run_ps_with_prelude(ps_body: str, tag: str, timeout_sec: int = 600):
        if cancel_ev.is_set():
            raise RuntimeError("cancelled")
        prelude_load = (
            f". '{str(prelude_path).replace(chr(39), chr(39)*2)}'\r\n"
            if prelude_path.is_file()
            else ""
        )
        args, tmp_file = build_shell_command(prelude_load + ps_body, "ps")
        try:
            proc = subprocess.Popen(
                args,
                cwd=str(get_sandbox_user_home()),
                env=get_process_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                bufsize=0,
            )
            with child_lock:
                child_procs.append(proc)
            out_lines = []
            while True:
                line = proc.stdout.readline()
                if not line:
                    break
                decoded = decode_console_line(line).rstrip("\r\n")
                if decoded.strip():
                    out_lines.append(decoded)
                    log(tag, decoded)
            rc = proc.wait(timeout=timeout_sec)
            if rc != 0:
                raise RuntimeError(f"PowerShell exit={rc}")
            return "\n".join(out_lines)
        finally:
            try:
                os.remove(tmp_file)
            except OSError:
                pass

    def run_item_post_config(item: dict, installed_path: str, tag: str):
        item_id = str(item.get("id") or "")
        custom_script = str(item.get("postScript") or "")
        prof_b64 = base64.b64encode(json.dumps(profile_with_wb, ensure_ascii=False).encode("utf-8")).decode("ascii")
        cs_b64 = base64.b64encode(custom_script.encode("utf-8")).decode("ascii")
        ps_code = (
            f"$prof = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{prof_b64}')) | ConvertFrom-Json)\n"
            f"$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{cs_b64}'))\n"
            f"Apply-SoftwarePostConfig -Id '{item_id.replace(chr(39), chr(39)*2)}' -Profile $prof "
            f"-InstalledPath '{installed_path.replace(chr(39), chr(39)*2)}' -CustomScript $cs -AutoLaunch:$false\n"
        )
        run_ps_with_prelude(ps_code, tag, timeout_sec=600)

    def maybe_launch_item(item: dict, installed_path: str, tag: str):
        should_launch = item.get("autoLaunch")
        if should_launch is None:
            should_launch = auto_launch
        if not should_launch:
            return
        exe = str(item.get("launchExe") or "").strip() or installed_path or resolve_known_app_path(item.get("id"))
        if not exe:
            log(tag, f"⚠️ 未找到可执行路径，跳过自动启动 (id={item.get('id')})")
            return
        try:
            launch_args = item.get("launchArgs") or ""
            if not launch_args and str(item.get("id") or "").lower() == "qutebrowser":
                q_url = str((profile or {}).get("quteStartUrl") or "").strip() or f"http://127.0.0.1:{int(listen_port)}/"
                launch_args = [q_url]
            res = launch_program(exe, args=launch_args)
            extra = f" [{res.get('method')}]" if res.get("method") else ""
            pid_s = f" (PID {res['pid']})" if res.get("pid") else ""
            arg_s = f" ({launch_args[0]})" if isinstance(launch_args, list) and launch_args else ""
            log(tag, f"🚀 已启动: {exe}{arg_s}{pid_s}{extra}")
        except Exception as exc:
            log(tag, f"⚠️ 自动启动失败: {exc}")

    def worker_direct(item: dict):
        name = str(item.get("name") or item.get("id") or "app")
        item_id = str(item.get("id") or "")
        dir_spec = item.get("direct") or {}
        dl_dir = get_downloads_dir()
        home = get_sandbox_user_home()

        if cancel_ev.is_set():
            return (name, False, "已中止")

        existing = resolve_known_app_path(item_id)
        installed_path = existing
        if existing:
            log(name, f"已检测到安装路径: {existing}，跳过重复下载安装")
        else:
            dest_file = str(dir_spec.get("destFile") or f"{item_id}-setup.bin")
            dl_path = dl_dir / dest_file
            exp_type = str(dir_spec.get("type") or "ANY").upper()
            min_bytes = int(dir_spec.get("minBytes") or 102400)
            urls = expand_github_mirrors(str(dir_spec.get("url") or ""), mirror)
            try:
                download_file_robust(
                    urls,
                    dl_path,
                    expected_type=exp_type,
                    min_bytes=min_bytes,
                    log_cb=lambda m: log(name, m),
                    cancel_ev=cancel_ev,
                )
            except RuntimeError as exc:
                if cancel_ev.is_set() or "cancel" in str(exc).lower():
                    return (name, False, "已中止")
                raise

            if cancel_ev.is_set():
                return (name, False, "已中止")

            if exp_type == "ZIP":
                ex_rel = str(dir_spec.get("extractDir") or f"Tools\\{item_id}")
                ex_dir = home / ex_rel
                ex_dir.mkdir(parents=True, exist_ok=True)
                log(name, f"正在解压至 {ex_dir} ...")
                with zipfile.ZipFile(str(dl_path), "r") as zf:
                    zf.extractall(str(ex_dir))
                resolved_zip_exe = resolve_known_app_path(item_id)
                if resolved_zip_exe:
                    installed_path = resolved_zip_exe
                else:
                    exes = list(ex_dir.rglob("*.exe"))
                    preferred = next((e for e in exes if item_id and item_id.lower() in e.stem.lower()), exes[0] if exes else None)
                    installed_path = str(preferred) if preferred else str(ex_dir)
                log(name, f"✅ 解压完成: {installed_path}")
            elif exp_type == "MSI":
                s_args = str(dir_spec.get("silentArgs") or "/qn /norestart").split()
                log(name, "等待 Windows Installer 锁并静默安装 MSI ...")
                with MSI_INSTALL_LOCK:
                    if cancel_ev.is_set():
                        return (name, False, "已中止")
                    rc = subprocess.call(["msiexec.exe", "/i", str(dl_path)] + s_args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if rc not in (0, 3010):
                    raise RuntimeError(f"msiexec exit={rc}")
                installed_path = resolve_known_app_path(item_id)
                log(name, f"✅ MSI 安装完成 ({installed_path or 'OK'})")
            else:
                s_args_str = str(dir_spec.get("silentArgs") or "").strip()
                if s_args_str:
                    log(name, f"正在静默安装: {dl_path.name} {s_args_str}")
                    proc = subprocess.Popen([str(dl_path)] + s_args_str.split(), cwd=str(dl_dir))
                    with child_lock:
                        child_procs.append(proc)
                    rc = proc.wait(timeout=420)
                    if rc != 0:
                        raise RuntimeError(f"installer exit={rc}")
                    installed_path = resolve_known_app_path(item_id)
                    log(name, f"✅ 安装完成 ({installed_path or 'OK'})")
                else:
                    launch_program(str(dl_path))
                    installed_path = resolve_known_app_path(item_id) or str(dl_path)
                    log(name, f"✅ 已拉起安装向导: {dl_path.name}")

        run_item_post_config(item, installed_path or "", name)
        maybe_launch_item(item, installed_path or "", name)
        return (name, True, "OK")

    def worker_scoop_batch(scoop_items: list):
        names = [str(it.get("name") or it.get("id")) for it in scoop_items]
        log("Scoop", f"并行线程启动：准备安装 {len(scoop_items)} 个 Scoop 软件 ({', '.join(names)})")
        buckets = ["main"]
        pkgs = []
        for it in scoop_items:
            sc = it.get("scoop") or {}
            b = str(sc.get("bucket") or "main")
            p = str(sc.get("pkg") or "")
            if b not in buckets:
                buckets.append(b)
            if it.get("id") == "ghidra":
                if "java" not in buckets:
                    buckets.append("java")
                if "java/temurin25-jdk" not in pkgs:
                    pkgs.append("java/temurin25-jdk")
            full_p = f"{b}/{p}" if b else p
            if full_p and full_p not in pkgs:
                pkgs.append(full_p)
        b_arr = ",".join("'" + b.replace("'", "''") + "'" for b in buckets)
        p_arr = ",".join("'" + p.replace("'", "''") + "'" for p in pkgs)
        m_esc = mirror.replace("'", "''")
        ps_code = (
            f"$res = Install-ScoopPackagesRobust -Packages @({p_arr}) -Buckets @({b_arr}) -PreferredMirror '{m_esc}'\n"
            f"Write-Output \"[Scoop] 汇总: 新装=$($res.Installed.Count) 跳过=$($res.Skipped.Count) 失败=$($res.Failed.Count)\"\n"
        )
        run_ps_with_prelude(ps_code, "Scoop", timeout_sec=1200)

        # Invalidate cached app list so resolve_known_app_path and /api/apps see freshly installed Scoop apps
        with SYSTEM_APPS_LOCK:
            SYSTEM_APPS_CACHE["ts"] = 0.0
            SYSTEM_APPS_CACHE["data"] = None

        home = get_sandbox_user_home()
        results = []
        for it in scoop_items:
            n = str(it.get("name") or it.get("id"))
            sc = it.get("scoop") or {}
            pkg_short = str(sc.get("pkg") or it.get("id") or "").split("/")[-1]
            cur_dir = home / "scoop" / "apps" / pkg_short / "current"
            is_ok = (cur_dir / "scoop-manifest.json").is_file() or (cur_dir / "manifest.json").is_file()
            if not is_ok:
                log(n, f"❌ Scoop 安装未完成（未找到 {cur_dir} 清单），跳过后配置与启动")
                results.append((n, False, "Scoop install failed"))
                continue
            try:
                ip = resolve_known_app_path(it.get("id")) or _resolve_scoop_app_entry(cur_dir, pkg_short)[0]
                run_item_post_config(it, ip, n)
                maybe_launch_item(it, ip, n)
                results.append((n, True, "OK"))
            except Exception as exc:
                log(n, f"❌ 配置失败: {exc}")
                results.append((n, False, str(exc)))
        return results

    def worker_service(item: dict):
        name = str(item.get("name") or item.get("id"))
        log(name, "正在配置系统服务与环境...")
        run_item_post_config(item, "", name)
        return (name, True, "OK")

    outcomes = []
    # 1. Global user envVars
    env_raw = str((profile or {}).get("envVars") or "").strip()
    if env_raw:
        env_lines = []
        for line in env_raw.splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            k, v = k.strip(), v.strip()
            if k:
                os.environ[k] = v
                env_lines.append(
                    f"[Environment]::SetEnvironmentVariable('{k.replace(chr(39), chr(39)*2)}',"
                    f"'{v.replace(chr(39), chr(39)*2)}','User'); Write-Output 'env {k}={v}'"
                )
        if env_lines:
            run_ps_with_prelude("\n".join(env_lines), "Env", timeout_sec=30)

    # 2. Partition items
    direct_items, scoop_items, service_items = [], [], []
    for it in items:
        iid = str(it.get("id") or "")
        if iid == "openssh":
            service_items.append(it)
            continue
        has_d = bool(it.get("direct") and it["direct"].get("url"))
        has_s = bool(it.get("scoop") and it["scoop"].get("pkg"))
        if mode == "scoop":
            if has_s:
                scoop_items.append(it)
            elif has_d:
                direct_items.append(it)
        else:
            if has_d:
                direct_items.append(it)
            elif has_s:
                scoop_items.append(it)

    # 3. Execute Direct items, Scoop batch, and Services IN PARALLEL
    with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
        futs = []
        for it in direct_items:
            futs.append(("single", it.get("name") or it.get("id"), pool.submit(worker_direct, it)))
        if scoop_items:
            futs.append(("batch", "Scoop", pool.submit(worker_scoop_batch, scoop_items)))
        for it in service_items:
            futs.append(("single", it.get("name") or it.get("id"), pool.submit(worker_service, it)))

        for kind, label, fut in futs:
            try:
                res = fut.result()
                if kind == "batch":
                    outcomes.extend(res)
                else:
                    outcomes.append(res)
            except Exception as exc:
                log(str(label), f"❌ 失败: {exc}")
                outcomes.append((str(label), False, str(exc)))

    # 4. Global post-deploy script
    post_script = str((profile or {}).get("postScript") or "").strip()
    if post_script and not cancel_ev.is_set():
        log("PostScript", "执行全局收尾脚本...")
        run_ps_with_prelude(post_script, "PostScript", timeout_sec=300)

    # Always invalidate app scan cache after any deployment so UI immediately reflects new installs
    with SYSTEM_APPS_LOCK:
        SYSTEM_APPS_CACHE["ts"] = 0.0
        SYSTEM_APPS_CACHE["data"] = None

    return outcomes


def init_webos_runtime():
    global STATE_STORE, JOB_MANAGER, SERVICE_MANAGER, PLUGIN_MANAGER, IGNITION_MANAGER, LOG_WATCH_MANAGER, WEBOS_RUNTIME_MOD
    srv_dir = str(Path(__file__).resolve().parent)
    if srv_dir not in sys.path:
        sys.path.insert(0, srv_dir)
    try:
        import webos_runtime as wr
        WEBOS_RUNTIME_MOD = wr
        data_dir = wr.get_data_dir(get_sandbox_user_home())
        STATE_STORE = wr.WorkspaceStateStore(data_dir)
        JOB_MANAGER = wr.PersistentJobManager(data_dir)
        SERVICE_MANAGER = wr.ManagedServiceManager(data_dir, get_process_env)
        PLUGIN_MANAGER = wr.PluginManager(STATIC_ROOT / "server" / "plugins", data_dir / "plugins")
        try:
            import ignition_engine as ie
            IGNITION_MANAGER = ie.IgnitionOrchestrator(
                data_dir=data_dir,
                static_root=STATIC_ROOT,
                hooks={
                    "state_store": STATE_STORE,
                    "plugin_manager": PLUGIN_MANAGER,
                    "service_manager": SERVICE_MANAGER,
                    "msi_lock": MSI_INSTALL_LOCK,
                    "build_shell_command": build_shell_command,
                    "get_process_env": get_process_env,
                    "get_sandbox_user_home": get_sandbox_user_home,
                    "get_downloads_dir": get_downloads_dir,
                    "decode_console_line": decode_console_line,
                    "get_listen_port": lambda: LISTEN_PORT,
                    "get_keeper_port": lambda: KEEPER_PORT,
                    "is_admin": is_admin,
                    "redact_secrets": redact_secrets,
                    "find_tailscale_exe": find_tailscale_exe,
                    "find_tailscaled_exe": find_tailscaled_exe,
                    "get_userspace_tailscale_socket": get_userspace_tailscale_socket,
                    "stop_windows_tailscale_service": stop_windows_tailscale_service,
                    "migrate_tailscale_state_to_userspace": migrate_tailscale_state_to_userspace,
                    "open_firewall_port": open_firewall_port,
                    "start_ssh_reverse_tunnel": start_ssh_reverse_tunnel,
                    "get_tailscale_status": lambda: get_tailscale_status(LISTEN_PORT),
                    "download_file_robust": download_file_robust,
                    "scan_known_apps": scan_known_apps,
                    "deploy_software_items": deploy_software_items,
                    "get_plugin_ctx": lambda: build_plugin_ctx(LISTEN_PORT),
                },
            )
        except Exception as exc:
            try:
                sys.stderr.write(f"[wb-server] ignition_engine unavailable: {exc}\n")
            except Exception:
                pass
        try:
            import log_manager as lm
            LOG_WATCH_MANAGER = lm.LogWatchManager(
                state_dir=data_dir,
                static_root=STATIC_ROOT,
                hooks={
                    "get_home": get_sandbox_user_home,
                    "redact_secrets": redact_secrets,
                    "decode_bytes_smart": decode_bytes_smart,
                    "resolve_ssh_exe": lambda: _find_healthy_ssh_exe(get_sandbox_user_home()),
                    "shred_file": _shred_file_secure,
                },
            )
        except Exception as exc:
            try:
                sys.stderr.write(f"[wb-server] log_manager unavailable: {exc}\n")
            except Exception:
                pass
    except Exception as exc:
        try:
            sys.stderr.write(f"[wb-server] webos_runtime unavailable: {exc}\n")
        except Exception:
            pass


def get_sandbox_user_home() -> Path:
    cg = Path(r"C:\Users\cloudgame0")
    if cg.is_dir():
        return cg
    return Path.home()


def get_downloads_dir() -> Path:
    d = get_sandbox_user_home() / "Downloads"
    d.mkdir(parents=True, exist_ok=True)
    return d


def is_admin() -> bool:
    if os.name != "nt":
        return os.geteuid() == 0
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def decode_bytes_smart(raw: bytes):
    """Decode bytes cleanly, detecting BOM / UTF-8 / UTF-16 / GBK fallback."""
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", errors="replace"), "utf-8-bom"
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        return raw.decode("utf-16", errors="replace"), "utf-16"
    try:
        return raw.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        try:
            return raw.decode("gb18030"), "gbk"
        except UnicodeDecodeError:
            return raw.decode("utf-8", errors="replace"), "utf-8"


def decode_console_line(raw: bytes) -> str:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("gb18030", errors="replace")


def list_windows_drives():
    drives = []
    if os.name != "nt":
        total, used, free = shutil.disk_usage("/")
        return [{"path": "/", "label": "/", "totalGb": round(total / 1e9, 1), "freeGb": round(free / 1e9, 1)}]
    bitmask = ctypes.windll.kernel32.GetLogicalDrives()
    for i, letter in enumerate(string.ascii_uppercase):
        if bitmask & (1 << i):
            p = f"{letter}:\\"
            info = {"path": p, "label": f"{letter}:", "totalGb": None, "freeGb": None}
            try:
                usage = shutil.disk_usage(p)
                info["totalGb"] = round(usage.total / (1024 ** 3), 1)
                info["freeGb"] = round(usage.free / (1024 ** 3), 1)
            except OSError:
                pass
            drives.append(info)
    return drives


def get_quick_bookmarks():
    home = get_sandbox_user_home()
    candidates = [
        ("Downloads", home / "Downloads"),
        ("User Home", home),
        ("Desktop", home / "Desktop"),
        ("Scoop", home / "scoop"),
        ("Tools", home / "Tools"),
        ("CloudGameBundle", Path(r"D:\CloudGameBundle")),
        ("D: Drive", Path(r"D:\\")),
        ("C: Drive", Path(r"C:\\")),
    ]
    out = []
    for name, p in candidates:
        if p.exists():
            out.append({"name": name, "path": str(p)})
    return out


def _detect_pe_subsystem(exe_path: str) -> int:
    """Return Windows PE OptionalHeader.Subsystem: 2=GUI, 3=CUI (console), 0=unknown/non-PE."""
    try:
        if not exe_path or not exe_path.lower().endswith(".exe") or not os.path.isfile(exe_path):
            return 0
        with open(exe_path, "rb") as fh:
            mz = fh.read(64)
            if len(mz) < 64 or mz[:2] != b"MZ":
                return 0
            pe_off = int.from_bytes(mz[60:64], "little")
            fh.seek(pe_off)
            pe_hdr = fh.read(24 + 96)
            if len(pe_hdr) < 24 + 70 or pe_hdr[:4] != b"PE\x00\x00":
                return 0
            # OptionalHeader starts at pe_off + 24; Subsystem is uint16 at +68 inside OptionalHeader (both PE32 & PE32+)
            return int.from_bytes(pe_hdr[24 + 68 : 24 + 70], "little")
    except Exception:
        return 0


def _resolve_scoop_app_entry(cur_dir: Path, pkg_name: str):
    """Parse Scoop current/scoop-manifest.json (or manifest.json) -> (best_launch_path, version, kind)."""
    man_path = cur_dir / "scoop-manifest.json"
    if not man_path.is_file():
        man_path = cur_dir / "manifest.json"
    version = ""
    candidates = []
    if man_path.is_file():
        try:
            m = json.loads(man_path.read_text(encoding="utf-8", errors="ignore"))
            version = str(m.get("version") or "")
            # 1. Prefer Scoop `shortcuts` (these are the official GUI entrypoints!)
            shortcuts = m.get("shortcuts") or []
            if isinstance(shortcuts, list):
                for sc in shortcuts:
                    if isinstance(sc, list) and sc:
                        rel = str(sc[0]).strip()
                        if rel:
                            p = cur_dir / rel
                            if p.is_file():
                                candidates.append((0, str(p)))
            # 2. Next check `bin` entries
            bins = m.get("bin")
            if isinstance(bins, str):
                bins = [bins]
            if isinstance(bins, list):
                for b in bins:
                    rel = b[0] if isinstance(b, list) and b else (b if isinstance(b, str) else "")
                    if rel:
                        p = cur_dir / str(rel).strip()
                        if p.is_file():
                            sub = _detect_pe_subsystem(str(p))
                            prio = 1 if sub == 2 else 3
                            candidates.append((prio, str(p)))
        except Exception:
            pass
    # Sort: GUI shortcuts (0) -> GUI bins (1) -> CUI bins (3); prefer *-gui.exe or FM.exe or bash.exe
    def _sort_key(item):
        prio, p = item
        bn = os.path.basename(p).lower()
        gui_bonus = 0 if any(k in bn for k in ("-gui", "gui.", "fm.exe", "bash.exe", "run.bat", "terminal")) else 1
        return (prio, gui_bonus, len(bn))

    if candidates:
        candidates.sort(key=_sort_key)
        best = candidates[0][1]
    else:
        best = _pick_exe_in_dir(str(cur_dir), pkg_name)
    if not best:
        return ("", version, "cli")
    sub = _detect_pe_subsystem(best)
    if sub == 2 or best.lower().endswith(".bat"):
        kind = "gui"
    elif os.path.basename(best).lower() in ("nvim.exe", "yazi.exe", "fzf.exe", "htop.exe", "btop.exe", "lazygit.exe", "powershell.exe", "pwsh.exe", "cmd.exe"):
        kind = "tui"
    else:
        kind = "cli"
    return (best, version, kind)


def scan_known_apps():
    home = get_sandbox_user_home()
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    local = os.environ.get("LOCALAPPDATA", str(home / "AppData" / "Local"))
    shims = home / "scoop" / "shims"
    apps_dir = home / "scoop" / "apps"

    registry = [
        ("wt", "Windows Terminal", "Terminal", [
            str(apps_dir / "windows-terminal" / "current" / "WindowsTerminal.exe"),
            str(shims / "wt.exe"),
            os.path.join(local, r"Microsoft\WindowsApps\wt.exe"),
        ]),
        ("wezterm", "WezTerm", "Terminal", [
            str(apps_dir / "wezterm" / "current" / "wezterm-gui.exe"),
            str(shims / "wezterm-gui.exe"),
            os.path.join(pf, r"WezTerm\wezterm-gui.exe"),
            os.path.join(pf, r"WezTerm\wezterm.exe"),
            str(shims / "wezterm.exe"),
        ]),
        ("powershell", "Windows PowerShell", "Terminal", [
            os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), r"System32\WindowsPowerShell\v1.0\powershell.exe"),
        ]),
        ("cmd", "Command Prompt", "Terminal", [
            os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), r"System32\cmd.exe"),
        ]),
        ("git", "Git Bash", "Terminal", [
            str(apps_dir / "git" / "current" / "git-bash.exe"),
            os.path.join(pf, r"Git\git-bash.exe"),
        ]),
        ("nvim", "Neovim", "Editor", [
            str(apps_dir / "neovim" / "current" / "bin" / "nvim.exe"),
            str(shims / "nvim.exe"),
            os.path.join(pf, r"Neovim\bin\nvim.exe"),
        ]),
        ("sublime-text", "Sublime Text", "Editor", [
            str(apps_dir / "sublime-text" / "current" / "sublime_text.exe"),
            str(shims / "subl.exe"),
            os.path.join(pf, r"Sublime Text\sublime_text.exe"),
            str(home / "Tools" / "sublime-text" / "sublime_text.exe"),
        ]),
        ("yazi", "Yazi File Manager", "Tools", [
            str(apps_dir / "yazi" / "current" / "yazi.exe"),
            str(shims / "yazi.exe"),
            str(home / "Tools" / "yazi" / "*" / "yazi.exe"),
            str(home / "Tools" / "yazi" / "yazi.exe"),
        ]),
        ("7zip", "7-Zip File Manager", "Tools", [
            str(apps_dir / "7zip" / "current" / "7zFM.exe"),
            os.path.join(pf, r"7-Zip\7zFM.exe"),
        ]),
        ("python", "Python (Scoop)", "Dev", [
            str(apps_dir / "python" / "current" / "python.exe"),
        ]),
        ("lightwan", "LightWAN", "Network", [
            os.path.join(pf, r"LightWAN\LightWAN.exe"),
            os.path.join(pf86, r"LightWAN\LightWAN.exe"),
        ]),
        ("tailscale", "Tailscale", "Network", [
            os.path.join(pf, r"Tailscale\tailscale-ipn.exe"),
            str(apps_dir / "tailscale" / "current" / "tailscale-ipn.exe"),
            str(shims / "tailscale-ipn.exe"),
        ]),
        ("ghidra", "Ghidra", "Analysis", [
            str(apps_dir / "ghidra" / "current" / "ghidraRun.bat"),
        ]),
        ("x64dbg", "x64dbg", "Analysis", [
            str(apps_dir / "x64dbg" / "current" / "release" / "x64" / "x64dbg.exe"),
            str(shims / "x64dbg.exe"),
        ]),
        ("imhex", "ImHex", "Analysis", [
            str(apps_dir / "imhex" / "current" / "ImHex.exe"),
            os.path.join(pf, r"ImHex\imhex-gui.exe"),
            str(shims / "imhex.exe"),
        ]),
        ("neohtop", "NeoHtop", "Monitor", [
            str(apps_dir / "neohtop" / "current" / "NeoHtop.exe"),
            os.path.join(local, r"Programs\neohtop\NeoHtop.exe"),
            os.path.join(pf, r"NeoHtop\NeoHtop.exe"),
            str(shims / "neohtop.exe"),
        ]),
        ("qutebrowser", "qutebrowser", "Browser", [
            str(apps_dir / "qutebrowser" / "current" / "qutebrowser.exe"),
            os.path.join(pf, r"qutebrowser\qutebrowser.exe"),
            os.path.join(local, r"Programs\qutebrowser\qutebrowser.exe"),
            str(home / "Tools" / "qutebrowser" / "qutebrowser.exe"),
            str(home / "Tools" / "qutebrowser" / "*" / "qutebrowser.exe"),
            str(shims / "qutebrowser.exe"),
        ]),
        ("chrome", "Google Chrome", "Browser", [
            os.path.join(pf, r"Google\Chrome\Application\chrome.exe"),
            os.path.join(pf86, r"Google\Chrome\Application\chrome.exe"),
            os.path.join(local, r"Google\Chrome\Application\chrome.exe"),
        ]),
        ("edge", "Microsoft Edge", "Browser", [
            os.path.join(pf86, r"Microsoft\Edge\Application\msedge.exe"),
            os.path.join(pf, r"Microsoft\Edge\Application\msedge.exe"),
        ]),
        ("notepad", "Notepad", "Editor", [
            os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), r"System32\notepad.exe"),
        ]),
    ]

    results = []
    for app_id, name, category, patterns in registry:
        found_path = None
        for pat in patterns:
            if "*" in pat:
                matches = glob.glob(pat)
                if matches:
                    found_path = matches[0]
                    break
            elif os.path.isfile(pat):
                found_path = pat
                break
        is_sc = bool(found_path and ("\\scoop\\" in found_path.lower()))
        sub = _detect_pe_subsystem(found_path) if found_path else 0
        kind = "gui" if (sub == 2 or (found_path or "").lower().endswith(".bat")) else ("tui" if app_id in ("powershell", "cmd", "nvim", "yazi", "python") else "cli")
        results.append({
            "id": app_id,
            "name": name,
            "category": category,
            "installed": bool(found_path),
            "path": found_path or "",
            "isScoop": is_sc,
            "appKind": kind,
        })

    # Also discover Scoop-installed apps dynamically (validate manifest to ignore broken installs!)
    scoop_apps = []
    if apps_dir.is_dir():
        for entry in sorted(apps_dir.iterdir()):
            if entry.is_dir() and entry.name != "scoop":
                cur = entry / "current"
                if cur.is_dir() and ((cur / "scoop-manifest.json").is_file() or (cur / "manifest.json").is_file()):
                    exe_path, ver, kind = _resolve_scoop_app_entry(cur, entry.name)
                    scoop_apps.append({
                        "name": entry.name,
                        "dir": str(cur),
                        "version": ver,
                        "exe": exe_path,
                        "appKind": kind,
                    })

    return {"known": results, "scoop": scoop_apps}


_SKIP_EXE_RE = re.compile(
    r"(unins|uninst|uninstall|msiexec|setup|updater|update|crashpad|crashreport|helper|elevat|service|daemon|redist|vcredist)",
    re.IGNORECASE,
)


def _normalize_app_key(name: str) -> str:
    return re.sub(r"[^a-z0-9\u4e00-\u9fff]+", "", str(name or "").lower())


def _extract_exe_from_icon(display_icon: str) -> str:
    raw = str(display_icon or "").strip()
    if not raw:
        return ""
    if raw.startswith('"'):
        end_q = raw.find('"', 1)
        if end_q > 1:
            raw = raw[1:end_q]
    else:
        raw = re.sub(r",\s*-?\d+\s*$", "", raw).strip()
    raw = os.path.expandvars(raw).strip('"').strip()
    if not raw or not raw.lower().endswith(".exe"):
        return ""
    if _SKIP_EXE_RE.search(os.path.basename(raw)):
        return ""
    if os.path.isfile(raw):
        return raw
    return ""


def _pick_exe_in_dir(install_dir: str, app_name: str = "") -> str:
    if not install_dir or not os.path.isdir(install_dir):
        return ""
    base_low = os.path.abspath(install_dir).lower()
    if base_low in (r"c:\windows", r"c:\windows\system32", r"c:\program files", r"c:\program files (x86)"):
        return ""
    tokens = [t for t in re.findall(r"[a-z0-9\u4e00-\u9fff]{2,}", str(app_name or "").lower())]
    candidates = []
    search_dirs = [install_dir]
    for sub in ("bin", "Application", "app"):
        sp = os.path.join(install_dir, sub)
        if os.path.isdir(sp):
            search_dirs.append(sp)
    seen = set()
    for d in search_dirs:
        try:
            with os.scandir(d) as it:
                count = 0
                for entry in it:
                    count += 1
                    if count > 45:
                        break
                    if not entry.name.lower().endswith(".exe"):
                        continue
                    if not entry.is_file():
                        continue
                    full = entry.path
                    if full.lower() in seen:
                        continue
                    seen.add(full.lower())
                    stem = os.path.splitext(entry.name)[0].lower()
                    if _SKIP_EXE_RE.search(stem):
                        continue
                    score = 0
                    for tok in tokens:
                        if tok == stem:
                            score += 50
                        elif tok in stem or stem in tok:
                            score += 18
                    if d == install_dir:
                        score += 5
                    try:
                        sz = entry.stat().st_size
                    except OSError:
                        sz = 0
                    candidates.append((score, sz, full))
        except OSError:
            continue
    if not candidates:
        return ""
    candidates.sort(key=lambda x: (x[0], x[1]), reverse=True)
    return candidates[0][2]


def _scan_registry_installed_apps():
    if os.name != "nt":
        return []
    try:
        import winreg
    except ImportError:
        return []

    roots = [
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
    ]
    out = []
    seen_keys = set()

    def _reg_str(k, field):
        try:
            v, _ = winreg.QueryValueEx(k, field)
            return str(v).strip() if v is not None else ""
        except OSError:
            return ""

    def _reg_int(k, field):
        try:
            v, _ = winreg.QueryValueEx(k, field)
            return int(v)
        except Exception:
            return 0

    for hive, sub_path in roots:
        try:
            root_key = winreg.OpenKey(hive, sub_path)
        except OSError:
            continue
        try:
            num_sub, _, _ = winreg.QueryInfoKey(root_key)
            for idx in range(num_sub):
                try:
                    sub_name = winreg.EnumKey(root_key, idx)
                    sk = winreg.OpenKey(root_key, sub_name)
                except OSError:
                    continue
                try:
                    name = _reg_str(sk, "DisplayName")
                    if not name:
                        continue
                    if _reg_int(sk, "SystemComponent") == 1:
                        continue
                    if _reg_str(sk, "ParentKeyName"):
                        continue
                    rel_type = _reg_str(sk, "ReleaseType").lower()
                    if rel_type in ("security update", "update", "hotfix", "update rollup"):
                        continue
                    low_name = name.lower()
                    if low_name.startswith(("kb", "security update for", "update for windows", "windows driver package")):
                        continue

                    version = _reg_str(sk, "DisplayVersion")
                    publisher = _reg_str(sk, "Publisher")
                    install_loc = os.path.expandvars(_reg_str(sk, "InstallLocation")).strip('"').rstrip("\\")
                    display_icon = _reg_str(sk, "DisplayIcon")
                    uninstall_str = _reg_str(sk, "UninstallString")

                    exe_path = _extract_exe_from_icon(display_icon)
                    if not install_loc and exe_path:
                        install_loc = os.path.dirname(exe_path)
                    if not install_loc and uninstall_str:
                        u_clean = uninstall_str.strip()
                        if u_clean.startswith('"') and u_clean.find('"', 1) > 1:
                            u_path = os.path.expandvars(u_clean[1:u_clean.find('"', 1)])
                        else:
                            u_path = os.path.expandvars(u_clean.split(" ")[0])
                        if u_path and os.path.isfile(u_path):
                            cand_dir = os.path.dirname(u_path)
                            if cand_dir.lower() not in (r"c:\windows", r"c:\windows\system32", r"c:\windows\syswow64"):
                                install_loc = cand_dir
                    if not exe_path and install_loc and os.path.isdir(install_loc):
                        exe_path = _pick_exe_in_dir(install_loc, name)

                    dedup = _normalize_app_key(name)
                    if not dedup or dedup in seen_keys:
                        continue
                    seen_keys.add(dedup)
                    out.append({
                        "id": "reg_" + dedup[:32],
                        "name": name,
                        "version": version,
                        "publisher": publisher,
                        "source": "registry",
                        "category": "系统软件",
                        "path": exe_path or install_loc or "",
                        "launchTarget": exe_path,
                        "installDir": install_loc if (install_loc and os.path.isdir(install_loc)) else (os.path.dirname(exe_path) if exe_path else ""),
                        "canLaunch": bool(exe_path),
                    })
                finally:
                    winreg.CloseKey(sk)
        finally:
            winreg.CloseKey(root_key)
    return out


def _scan_start_apps():
    """Enumerate Windows Start Menu & Microsoft Store / UWP apps via Get-StartApps."""
    if os.name != "nt":
        return []
    ps_script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "$list = Get-StartApps | Sort-Object Name | Select-Object Name, AppID;"
        "$list | ConvertTo-Json -Compress"
    )
    args, tmp = build_shell_command(ps_script, "ps")
    try:
        out = subprocess.check_output(args, stderr=subprocess.DEVNULL, env=get_process_env(), timeout=10)
        text = decode_console_line(out).strip()
        if not text:
            return []
        raw_items = json.loads(text)
        if isinstance(raw_items, dict):
            raw_items = [raw_items]
        results = []
        for it in raw_items:
            name = str(it.get("Name") or "").strip()
            app_id = str(it.get("AppID") or "").strip()
            if not name or not app_id:
                continue
            low_n = name.lower()
            if any(skip in low_n for skip in ("uninstall ", "卸载", "readme", "release notes", "help", "manual", "website")):
                continue
            is_uwp = ("!" in app_id) and (not os.path.isfile(app_id))
            launch_target = app_id if os.path.isfile(app_id) else f"shell:AppsFolder\\{app_id}"
            install_dir = os.path.dirname(app_id) if os.path.isfile(app_id) else ""
            results.append({
                "id": ("uwp_" if is_uwp else "start_") + _normalize_app_key(name)[:32],
                "name": name,
                "version": "",
                "publisher": "Microsoft Store / UWP" if is_uwp else "Windows 开始菜单",
                "source": "store" if is_uwp else "start",
                "category": "商店/UWP" if is_uwp else "开始菜单",
                "path": app_id,
                "launchTarget": launch_target,
                "installDir": install_dir,
                "canLaunch": True,
            })
        return results
    except Exception:
        return []
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def scan_system_apps(force_refresh: bool = False):
    """Full WebOS installed software scanner (Known + Scoop + Registry + Store/UWP + Start Menu) with 60s TTL cache."""
    now = time.time()
    if not force_refresh:
        with SYSTEM_APPS_LOCK:
            if SYSTEM_APPS_CACHE["data"] is not None and (now - SYSTEM_APPS_CACHE["ts"]) < 60.0:
                cached = dict(SYSTEM_APPS_CACHE["data"])
                stats = dict(cached.get("stats") or {})
                stats["cached"] = True
                cached["stats"] = stats
                return cached

    known_bundle = scan_known_apps()
    home = get_sandbox_user_home()
    shims_dir = home / "scoop" / "shims"

    # Run Registry scan (pure Python winreg) and Start/Store scan (PowerShell) in parallel
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        f_reg = pool.submit(_scan_registry_installed_apps)
        f_start = pool.submit(_scan_start_apps)
        reg_apps = f_reg.result()
        start_apps = f_start.result()

    merged = {}
    path_to_key = {}

    def _upsert(entry: dict, priority: int):
        key = _normalize_app_key(entry.get("name") or "")
        if not key:
            return
        lt_norm = str(entry.get("launchTarget") or "").strip().lower()
        if lt_norm and not lt_norm.startswith("shell:") and lt_norm in path_to_key:
            key = path_to_key[lt_norm]
        cur = merged.get(key)
        if cur is None:
            item = dict(entry)
            item["_prio"] = priority
            merged[key] = item
            if lt_norm and not lt_norm.startswith("shell:"):
                path_to_key[lt_norm] = key
            return
        # Preserve Scoop membership flag across merges so the Scoop filter always shows every Scoop-installed app!
        if entry.get("isScoop"):
            cur["isScoop"] = True
        if not cur.get("appKind") and entry.get("appKind"):
            cur["appKind"] = entry["appKind"]
        # Enrich existing item with missing metadata or launch capability
        if not cur.get("version") and entry.get("version"):
            cur["version"] = entry["version"]
        if (not cur.get("publisher") or cur["publisher"].startswith(("Windows ", "常用"))) and entry.get("publisher"):
            cur["publisher"] = entry["publisher"]
        if not cur.get("installDir") and entry.get("installDir"):
            cur["installDir"] = entry["installDir"]
        # Prefer launchable target, or higher-priority source
        if (not cur.get("canLaunch") and entry.get("canLaunch")) or (
            priority < cur.get("_prio", 99) and entry.get("canLaunch")
        ):
            cur["launchTarget"] = entry.get("launchTarget") or cur.get("launchTarget") or ""
            cur["canLaunch"] = bool(cur["launchTarget"])
            if cur["launchTarget"] and not cur["launchTarget"].lower().startswith("shell:"):
                path_to_key[cur["launchTarget"].lower()] = key
            if not cur.get("path"):
                cur["path"] = entry.get("path") or ""
            if priority < cur.get("_prio", 99):
                cur["source"] = entry["source"]
                cur["category"] = entry.get("category") or cur.get("category") or ""
                cur["_prio"] = priority

    # 1. Known installed apps (highest priority)
    for k in known_bundle.get("known") or []:
        if not k.get("installed") or not k.get("path"):
            continue
        _upsert({
            "id": "known_" + k["id"],
            "name": k["name"],
            "version": "",
            "publisher": "Scoop" if k.get("isScoop") else "常用工具",
            "source": "known",
            "isScoop": bool(k.get("isScoop")),
            "appKind": k.get("appKind") or "gui",
            "category": k.get("category") or "常用",
            "path": k["path"],
            "launchTarget": k["path"],
            "installDir": os.path.dirname(k["path"]),
            "canLaunch": True,
        }, priority=1)

    # 2. Scoop apps (uses manifest shortcuts -> GUI exe first, preserves exact version & isScoop flag!)
    for sc in known_bundle.get("scoop") or []:
        sname = sc["name"]
        sdir = sc["dir"]
        exe = sc.get("exe") or ""
        if not exe:
            shim_exe = shims_dir / f"{sname}.exe"
            exe = str(shim_exe) if shim_exe.is_file() else _pick_exe_in_dir(sdir, sname)
        _upsert({
            "id": "scoop_" + _normalize_app_key(sname)[:32],
            "name": sname,
            "version": sc.get("version") or "",
            "publisher": "Scoop",
            "source": "scoop",
            "isScoop": True,
            "appKind": sc.get("appKind") or "cli",
            "category": "Scoop",
            "path": exe or sdir,
            "launchTarget": exe,
            "installDir": sdir,
            "canLaunch": bool(exe),
        }, priority=2)

    # 3. Store / UWP & Start Menu apps
    for sa in start_apps:
        _upsert(sa, priority=3 if sa.get("source") == "store" else 5)

    # 4. Registry installed Win32 software
    for ra in reg_apps:
        _upsert(ra, priority=4)

    system_list = []
    for item in merged.values():
        item.pop("_prio", None)
        system_list.append(item)

    src_order = {"known": 0, "store": 1, "scoop": 2, "registry": 3, "start": 4}
    system_list.sort(key=lambda x: (not x.get("canLaunch"), src_order.get(x.get("source"), 9), str(x.get("name") or "").lower()))

    counts = {"known": 0, "store": 0, "scoop": 0, "registry": 0, "start": 0}
    for it in system_list:
        s_key = it.get("source")
        if s_key in counts:
            counts[s_key] += 1
        # Count every Scoop-installed app (even if promoted into `known`, like WezTerm/Neovim/7-Zip!)
        if it.get("isScoop") and s_key != "scoop":
            counts["scoop"] += 1

    result = {
        "known": known_bundle.get("known") or [],
        "scoop": known_bundle.get("scoop") or [],
        "systemApps": system_list,
        "stats": {
            "total": len(system_list),
            "launchable": sum(1 for x in system_list if x.get("canLaunch")),
            **counts,
            "scannedAt": int(time.time()),
            "cached": False,
        },
    }
    with SYSTEM_APPS_LOCK:
        SYSTEM_APPS_CACHE["ts"] = time.time()
        SYSTEM_APPS_CACHE["data"] = result
    return result


def build_shell_command(command: str, shell: str = "ps"):
    """Build subprocess args and optional temp script path (avoids 8191-char limit & UTF-8 mojibake)."""
    shell_key = (shell or "ps").lower()
    if shell_key == "cmd":
        fd, tmp_path = tempfile.mkstemp(prefix="wb_cmd_", suffix=".cmd")
        os.close(fd)
        wrapped = "@echo off\r\nchcp 65001 >nul\r\n" + command.replace("\r\n", "\n").replace("\n", "\r\n") + "\r\n"
        Path(tmp_path).write_bytes(wrapped.encode("utf-8"))
        return ["cmd.exe", "/d", "/c", tmp_path], tmp_path

    # Default: Windows PowerShell with UTF-8 BOM script file so Chinese/Unicode & multi-line scripts work 100%
    fd, tmp_path = tempfile.mkstemp(prefix="wb_ps_", suffix=".ps1")
    os.close(fd)
    preamble = (
        "[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)\r\n"
        "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)\r\n"
        "$OutputEncoding = New-Object System.Text.UTF8Encoding($false)\r\n"
    )
    script_body = preamble + command.replace("\r\n", "\n").replace("\n", "\r\n") + "\r\n"
    # UTF-8 with BOM so Windows PowerShell 5.1 parses UTF-8 reliably
    Path(tmp_path).write_bytes(b"\xef\xbb\xbf" + script_body.encode("utf-8"))
    return ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", tmp_path], tmp_path


def get_process_env():
    env = os.environ.copy()
    home = get_sandbox_user_home()
    extra_bins = [
        str(home / "scoop" / "shims"),
        str(home / "Tools" / "bin"),
        str(home / "scoop" / "apps" / "python" / "current"),
        str(home / "scoop" / "apps" / "python" / "current" / "Scripts"),
        str(home / "scoop" / "apps" / "git" / "current" / "cmd"),
        str(home / "scoop" / "apps" / "tailscale" / "current"),
    ]
    # Dynamically include portable tool dirs under ~/Tools (registry-independent recovery!)
    tools_root = home / "Tools"
    if tools_root.is_dir():
        try:
            for sub in tools_root.iterdir():
                if sub.is_dir() and sub.name.lower() not in ("web-bridge", "web-bridge.prev", "web-bridge.staging", "bin"):
                    extra_bins.append(str(sub))
                    # Include one nested level for versioned portable zips (e.g. Tools\yazi\yazi-x86_64-...)
                    for child in sub.iterdir():
                        if child.is_dir() and any(child.glob("*.exe")):
                            extra_bins.append(str(child))
                            break
        except OSError:
            pass
    existing = env.get("PATH", "")
    existing_lower = existing.lower()
    add_list = []
    seen = set()
    for p in extra_bins:
        pl = p.lower()
        if pl not in seen and os.path.isdir(p) and pl not in existing_lower:
            seen.add(pl)
            add_list.append(p)
    if add_list:
        env["PATH"] = ";".join(add_list) + ";" + existing
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return env


def launch_program(target: str, args=None, cwd: str = "", admin: bool = False):
    target = str(target or "").strip()
    if not target:
        raise ValueError("path or target URL is required")

    # Resolve bare executable names (e.g. "powershell.exe", "wezterm-gui.exe") via PATH / known apps
    resolved = target
    is_uri = "://" in target or target.lower().startswith(("ms-", "shell:"))
    if not is_uri and not os.path.isfile(target):
        which_hit = shutil.which(target, path=get_process_env().get("PATH"))
        if which_hit:
            resolved = which_hit

    work_dir = cwd.strip() if cwd else ""
    if not work_dir and os.path.isfile(resolved):
        # For terminals/shells/TUI tools, default CWD to user home instead of System32!
        base_n = os.path.basename(resolved).lower()
        if base_n in ("powershell.exe", "pwsh.exe", "cmd.exe", "wezterm-gui.exe", "wezterm.exe", "wt.exe", "windowsterminal.exe", "nvim.exe", "yazi.exe", "git-bash.exe"):
            work_dir = str(get_sandbox_user_home())
        else:
            work_dir = os.path.dirname(os.path.abspath(resolved))
    if not work_dir or not os.path.isdir(work_dir):
        work_dir = str(get_sandbox_user_home())

    arg_list = []
    arg_str = ""
    if isinstance(args, list):
        arg_list = [str(x) for x in args]
        arg_str = subprocess.list2cmdline(arg_list)
    elif isinstance(args, str) and args.strip():
        import shlex
        arg_str = args.strip()
        arg_list = shlex.split(arg_str, posix=False)

    if os.name == "nt" and (is_uri or admin or resolved.lower().endswith((".bat", ".cmd", ".lnk", ".msc", ".cpl"))):
        verb = "runas" if admin else "open"
        rc = ctypes.windll.shell32.ShellExecuteW(
            None,
            verb,
            resolved,
            arg_str or None,
            work_dir,
            1,  # SW_SHOWNORMAL
        )
        if rc <= 32:
            if resolved.lower().startswith("shell:"):
                proc = subprocess.Popen(
                    ["explorer.exe", resolved],
                    cwd=work_dir,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return {"launched": resolved, "method": "explorer", "cwd": work_dir, "pid": proc.pid}
            raise RuntimeError(f"ShellExecuteW failed with code {rc} for {resolved}")
        return {"launched": resolved, "method": "ShellExecuteW", "cwd": work_dir, "pid": None}

    # Windows PE subsystem-aware launching:
    #   Subsystem 3 (CUI console/TUI): NEVER pass DETACHED_PROCESS or stdin=DEVNULL (causes instant silent exit!).
    #     - Interactive TUI (nvim, yazi, etc.): prefer launching inside WezTerm GUI if installed, else CREATE_NEW_CONSOLE!
    #     - Shells (powershell, pwsh, cmd, python): launch with CREATE_NEW_CONSOLE so a real visible console window opens!
    #     - One-shot CLI tools (rg, fd, jq, git, 7z, ssh): open an interactive console running `<exe> --help` / staying open!
    #   Subsystem 2 (GUI): launch with SW_SHOWNORMAL & CREATE_NEW_PROCESS_GROUP (no DETACHED_PROCESS) + short liveness check!
    if os.name == "nt":
        sub = _detect_pe_subsystem(resolved)
        base_n = os.path.basename(resolved).lower()
        if sub == 3:
            tui_tools = {"nvim.exe", "yazi.exe", "btop.exe", "htop.exe", "lazygit.exe", "fzf.exe"}
            shells = {"powershell.exe", "pwsh.exe", "cmd.exe", "python.exe", "bash.exe"}
            new_console_flags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0x00000010) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            si = subprocess.STARTUPINFO()
            si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            si.wShowWindow = 1  # SW_SHOWNORMAL

            # Prefer real GUI terminal emulator host (WezTerm -> Windows Terminal) so console/TUI/CLI apps
            # ALWAYS open a crisp visible window even when wb_server runs detached under WMI ShowWindow=0!
            wez_gui = resolve_known_app_path("wezterm")
            has_wez = bool(wez_gui and os.path.isfile(wez_gui) and "wezterm-gui" in wez_gui.lower())
            wt_exe = resolve_known_app_path("wt")
            has_wt = bool(wt_exe and os.path.isfile(wt_exe))

            if base_n in tui_tools or base_n in shells:
                run_args = arg_list if arg_list else (["-NoLogo"] if base_n in ("powershell.exe", "pwsh.exe") else [])
                kind_tag = "TUI" if base_n in tui_tools else "Shell"
                if has_wez:
                    cmd_list = [wez_gui, "start", "--cwd", work_dir, "--", resolved] + run_args
                    proc = subprocess.Popen(
                        cmd_list,
                        cwd=work_dir,
                        env=get_process_env(),
                        startupinfo=si,
                        creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200),
                    )
                    return {"launched": resolved, "method": f"WezTerm-{kind_tag}", "cwd": work_dir, "pid": proc.pid}
                if has_wt:
                    cmd_list = [wt_exe, "-d", work_dir, resolved] + run_args
                    proc = subprocess.Popen(
                        cmd_list,
                        cwd=work_dir,
                        env=get_process_env(),
                        startupinfo=si,
                        creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200),
                    )
                    return {"launched": resolved, "method": f"WT-{kind_tag}", "cwd": work_dir, "pid": proc.pid}
                # Fallback when no GUI terminal is installed: ensure COM STA initialized before ShellExecuteW
                try:
                    ctypes.windll.ole32.CoInitializeEx(None, 2)
                except Exception:
                    pass
                se_rc = ctypes.windll.shell32.ShellExecuteW(None, "open", resolved, subprocess.list2cmdline(run_args) if run_args else None, work_dir, 1)
                if se_rc > 32:
                    return {"launched": resolved, "method": f"ShellExecuteW-{kind_tag}", "cwd": work_dir, "pid": None}
                proc = subprocess.Popen(
                    [resolved] + run_args,
                    cwd=work_dir,
                    env=get_process_env(),
                    startupinfo=si,
                    creationflags=new_console_flags,
                    close_fds=True,
                )
                return {"launched": resolved, "method": f"NewConsole-{kind_tag}", "cwd": work_dir, "pid": proc.pid}

            # One-shot CLI tool -> wrap in interactive PowerShell inside WezTerm / WT / ShellExecuteW so window stays open!
            cli_dir = os.path.dirname(os.path.abspath(resolved))
            if arg_list:
                ps_wrap = f"$env:PATH='{cli_dir.replace(chr(39), chr(39)*2)};'+$env:PATH; & '{resolved.replace(chr(39), chr(39)*2)}' {arg_str}"
            else:
                ps_wrap = f"$env:PATH='{cli_dir.replace(chr(39), chr(39)*2)};'+$env:PATH; Write-Host '=== CLI 工具环境已就绪: {base_n} ===' -ForegroundColor Cyan; & '{resolved.replace(chr(39), chr(39)*2)}' --version 2>$null; if ($LASTEXITCODE -ne 0) {{ & '{resolved.replace(chr(39), chr(39)*2)}' -h 2>&1 | Select-Object -First 25 }}"
            if has_wez:
                cmd_list = [wez_gui, "start", "--cwd", work_dir, "--", "powershell.exe", "-NoLogo", "-NoExit", "-Command", ps_wrap]
                proc = subprocess.Popen(
                    cmd_list,
                    cwd=work_dir,
                    env=get_process_env(),
                    startupinfo=si,
                    creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200),
                )
                return {"launched": resolved, "method": "WezTerm-CLI", "cwd": work_dir, "pid": proc.pid}
            if has_wt:
                cmd_list = [wt_exe, "-d", work_dir, "powershell.exe", "-NoLogo", "-NoExit", "-Command", ps_wrap]
                proc = subprocess.Popen(
                    cmd_list,
                    cwd=work_dir,
                    env=get_process_env(),
                    startupinfo=si,
                    creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200),
                )
                return {"launched": resolved, "method": "WT-CLI", "cwd": work_dir, "pid": proc.pid}
            try:
                ctypes.windll.ole32.CoInitializeEx(None, 2)
            except Exception:
                pass
            ps_args = subprocess.list2cmdline(["-NoLogo", "-NoExit", "-Command", ps_wrap])
            se_rc = ctypes.windll.shell32.ShellExecuteW(None, "open", "powershell.exe", ps_args, work_dir, 1)
            if se_rc > 32:
                return {"launched": resolved, "method": "ShellExecuteW-CLI", "cwd": work_dir, "pid": None}
            proc = subprocess.Popen(
                ["powershell.exe", "-NoLogo", "-NoExit", "-Command", ps_wrap],
                cwd=work_dir,
                env=get_process_env(),
                startupinfo=si,
                creationflags=new_console_flags,
                close_fds=True,
            )
            return {"launched": resolved, "method": "NewConsole-CLI", "cwd": work_dir, "pid": proc.pid}

        # GUI executable (Subsystem 2 or unknown)
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 1  # SW_SHOWNORMAL
        cmd_list = [resolved] + arg_list
        proc = subprocess.Popen(
            cmd_list,
            cwd=work_dir,
            env=get_process_env(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            startupinfo=si,
            creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200),
        )
        # Brief check to detect immediate launch crashes (some GUI launchers fork and exit 0, which is fine!)
        time.sleep(0.25)
        rc = proc.poll()
        if rc is not None and rc != 0:
            # Fallback to ShellExecuteW for apps requiring Explorer shell context
            se_rc = ctypes.windll.shell32.ShellExecuteW(None, "open", resolved, arg_str or None, work_dir, 1)
            if se_rc > 32:
                return {"launched": resolved, "method": "ShellExecuteW-Fallback", "cwd": work_dir, "pid": None}
            raise RuntimeError(f"Process exited immediately with code {rc} for {resolved}")
        return {"launched": resolved, "method": "GUI", "cwd": work_dir, "pid": proc.pid}

    cmd_list = [resolved] + arg_list
    proc = subprocess.Popen(
        cmd_list,
        cwd=work_dir,
        env=get_process_env(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return {"launched": resolved, "method": "Popen", "cwd": work_dir, "pid": proc.pid}


def list_running_processes(query: str = "", limit: int = 120):
    ps_script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "$procs = Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 250 "
        "Id, ProcessName, @{N='MemMB';E={[math]::Round($_.WorkingSet64/1MB,1)}}, "
        "@{N='CPU';E={if($_.CPU){[math]::Round($_.CPU,1)}else{0}}}, "
        "@{N='Path';E={$_.Path}}, MainWindowTitle;"
        "$procs | ConvertTo-Json -Compress"
    )
    args, tmp = build_shell_command(ps_script, "ps")
    try:
        out = subprocess.check_output(args, stderr=subprocess.DEVNULL, env=get_process_env(), timeout=12)
        text = decode_console_line(out).strip()
        if not text:
            return []
        items = json.loads(text)
        if isinstance(items, dict):
            items = [items]
        q = query.strip().lower()
        result = []
        for it in items:
            name = str(it.get("ProcessName") or "")
            path = str(it.get("Path") or "")
            title = str(it.get("MainWindowTitle") or "")
            pid = it.get("Id")
            if q and (q not in name.lower() and q not in path.lower() and q not in title.lower() and q != str(pid)):
                continue
            result.append({
                "pid": pid,
                "name": name,
                "memMb": it.get("MemMB") or 0,
                "cpu": it.get("CPU") or 0,
                "path": path,
                "title": title,
            })
            if len(result) >= limit:
                break
        return result
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def get_userspace_tailscale_socket() -> str:
    if os.name == "nt":
        return "\\\\.\\pipe\\wb-tailscale-userspace"
    return str(get_sandbox_user_home() / ".web-bridge" / "tailscale" / "tailscaled.sock")


def get_service_tailscale_socket() -> str:
    if os.name == "nt":
        return "\\\\.\\pipe\\ProtectedPrefix\\Administrators\\Tailscale\\tailscaled"
    return "/var/run/tailscale/tailscaled.sock"


def _ts_pipe_present(sock_path: str) -> bool:
    if not sock_path:
        return False
    if os.name == "nt" and sock_path.startswith("\\\\.\\pipe\\"):
        pipe_name = sock_path[len("\\\\.\\pipe\\"):].lower()
        try:
            return any(n.lower() == pipe_name for n in os.listdir("\\\\.\\pipe"))
        except OSError:
            return False
    return os.path.exists(sock_path)


def _tailscale_service_state() -> str:
    if os.name != "nt":
        return "absent"
    try:
        out = subprocess.check_output(
            ["sc.exe", "query", "Tailscale"],
            stderr=subprocess.DEVNULL,
            timeout=8,
            creationflags=0x08000000,
        )
        txt = decode_console_line(out).upper()
        if "RUNNING" in txt:
            return "running"
        if "STOPPED" in txt or "STOP_PENDING" in txt:
            return "stopped"
        return "unknown"
    except Exception:
        return "absent"


def stop_windows_tailscale_service(wait_sec: float = 8.0) -> bool:
    """Stop the Windows service daemon (left over from a Scoop/MSI install) so it never competes
    with the userspace daemon. Returns True when no service daemon is running anymore."""
    if os.name != "nt":
        return True
    if _tailscale_service_state() == "absent":
        return True
    try:
        if _tailscale_service_state() == "running":
            subprocess.run(
                ["sc.exe", "stop", "Tailscale"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=20,
                creationflags=0x08000000,
            )
            deadline = time.time() + wait_sec
            while time.time() < deadline:
                time.sleep(0.5)
                if not _ts_pipe_present(get_service_tailscale_socket()):
                    break
        # Userspace is authoritative: never let the old service auto-start at boot and grab the node key again.
        subprocess.run(
            ["sc.exe", "config", "Tailscale", "start=", "demand"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            creationflags=0x08000000,
        )
    except Exception:
        pass
    return not _ts_pipe_present(get_service_tailscale_socket())


def migrate_tailscale_state_to_userspace() -> bool:
    """Copy the Windows service login state (ProgramData\\Tailscale\\tailscaled.state) into the
    userspace state dir when the userspace state is missing or logged-out. Keeps the same node
    identity, so switching service -> userspace does not come up as 'Logged out'."""
    home = get_sandbox_user_home()
    state_dir = home / ".web-bridge" / "tailscale"
    state_dir.mkdir(parents=True, exist_ok=True)
    us_state = state_dir / "tailscaled.state"
    pd = os.environ.get("ProgramData") or r"C:\ProgramData"
    svc_state = Path(pd) / "Tailscale" / "tailscaled.state"
    try:
        if not svc_state.is_file():
            return False
        svc_size = svc_state.stat().st_size
        us_size = us_state.stat().st_size if us_state.is_file() else 0
        # A logged-out state file is tiny (~119 bytes); a logged-in one carries keys/prefs (several KB).
        if svc_size >= 1024 and us_size < 1024:
            if us_state.is_file():
                try:
                    shutil.copy2(str(us_state), str(us_state) + ".bak")
                except OSError:
                    pass
            shutil.copy2(str(svc_state), str(us_state))
            return True
    except Exception:
        pass
    return False


def _get_active_ts_prefix() -> tuple:
    ts = find_tailscale_exe()
    if not ts:
        return "", "none", []
    us_sock = get_userspace_tailscale_socket()
    svc_sock = get_service_tailscale_socket()
    # 0ms named-pipe check: prefer live Userspace pipe immediately (zero 3.5s service-pipe timeout!)
    if _ts_pipe_present(us_sock):
        return ts, "userspace", [ts, f"--socket={us_sock}"]
    if _ts_pipe_present(svc_sock):
        return ts, "service", [ts]
    return ts, "stopped", [ts]


def find_tailscale_exe() -> str:
    home = get_sandbox_user_home()
    candidates = [
        str(home / "Tools" / "tailscale" / "tailscale.exe"),
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), r"Tailscale\tailscale.exe"),
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Tailscale\tailscale.exe"),
        str(home / "scoop" / "apps" / "tailscale" / "current" / "tailscale.exe"),
        str(home / "scoop" / "shims" / "tailscale.exe"),
    ]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return shutil.which("tailscale") or ""


def find_tailscaled_exe() -> str:
    home = get_sandbox_user_home()
    candidates = [
        str(home / "Tools" / "tailscale" / "tailscaled.exe"),
        str(home / "scoop" / "apps" / "tailscale" / "current" / "tailscaled.exe"),
        str(home / "scoop" / "shims" / "tailscaled.exe"),
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), r"Tailscale\tailscaled.exe"),
    ]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return shutil.which("tailscaled") or ""


def get_tailscale_status(listen_port: int = 18999) -> dict:
    ts = find_tailscale_exe()
    if not ts:
        return {
            "ok": True,
            "installed": False,
            "mode": "none",
            "backendState": "NotInstalled",
            "selfIp": "",
            "onlinePeers": 0,
            "self": None,
            "peers": [],
            "authUrl": "",
            "version": "",
        }
    data = None
    mode = "stopped"
    last_err = ""
    # Fast 0ms named-pipe presence check: never hang 3.5s probing an absent Windows service pipe!
    us_sock = get_userspace_tailscale_socket()
    svc_sock = get_service_tailscale_socket()
    attempts = []
    if _ts_pipe_present(us_sock):
        attempts.append(("userspace", [ts, f"--socket={us_sock}", "status", "--json"]))
    if _ts_pipe_present(svc_sock):
        attempts.append(("service", [ts, "status", "--json"]))
    for m_name, cmd in attempts:
        try:
            out = subprocess.check_output(
                cmd,
                stderr=subprocess.DEVNULL,
                env=get_process_env(),
                timeout=3.5,
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            data = json.loads(decode_console_line(out))
            mode = m_name
            break
        except Exception as exc:
            last_err = str(exc)
    if data is None:
        return {
            "ok": True,
            "installed": True,
            "mode": "stopped",
            "backendState": "Stopped",
            "error": last_err,
            "selfIp": "",
            "onlinePeers": 0,
            "self": None,
            "peers": [],
            "authUrl": "",
            "version": "",
        }

    self_obj = data.get("Self") or {}
    self_ips = self_obj.get("TailscaleIPs") or []
    self_ipv4 = next((ip for ip in self_ips if "." in str(ip)), self_ips[0] if self_ips else "")
    self_dns = str(self_obj.get("DNSName") or "").rstrip(".")
    self_short = self_dns.split(".")[0] if self_dns else (self_obj.get("HostName") or "")
    magic_suffix = str(data.get("MagicDNSSuffix") or "").strip(".")
    peers_raw = data.get("Peer") or {}
    peers = []
    for peer in peers_raw.values():
        p_ips = peer.get("TailscaleIPs") or []
        p_ipv4 = next((ip for ip in p_ips if "." in str(ip)), p_ips[0] if p_ips else "")
        p_dns = str(peer.get("DNSName") or "").rstrip(".")
        p_short = p_dns.split(".")[0] if p_dns else (peer.get("HostName") or p_ipv4)
        peers.append({
            "hostName": peer.get("HostName") or "",
            "shortName": p_short,
            "dnsName": p_dns,
            "ip": p_ipv4,
            "ips": p_ips,
            "os": peer.get("OS") or "",
            "online": bool(peer.get("Online", False)),
            "lastSeen": peer.get("LastSeen") or "",
        })
    peers.sort(key=lambda x: (not x["online"], (x["shortName"] or x["hostName"]).lower()))

    return {
        "ok": True,
        "installed": True,
        "mode": mode,
        "socks5": "127.0.0.1:1055" if mode == "userspace" else "",
        "httpProxy": "127.0.0.1:1056" if mode == "userspace" else "",
        "backendState": data.get("BackendState") or "",
        "version": data.get("Version") or "",
        "authUrl": data.get("AuthURL") or "",
        "magicDnsSuffix": magic_suffix,
        "selfIp": self_ipv4,
        "selfShortName": self_short,
        "selfDnsName": self_dns,
        "onlinePeers": sum(1 for p in peers if p.get("online")),
        "self": {
            "hostName": self_obj.get("HostName") or "",
            "shortName": self_short,
            "dnsName": self_dns,
            "ip": self_ipv4,
            "ips": self_ips,
            "agentUrl": f"http://{self_ipv4}:{listen_port}/" if self_ipv4 else "",
            "dnsUrl": f"http://{self_short}:{listen_port}/" if (self_short and magic_suffix) else "",
        },
        "peers": peers,
    }


def logout_tailscale() -> dict:
    ts, mode, prefix = _get_active_ts_prefix()
    if not ts:
        return {"ok": False, "error": "Tailscale CLI not found"}
    try:
        proc = subprocess.run(
            prefix + ["logout"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=get_process_env(),
            timeout=15,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        out = redact_secrets(decode_console_line(proc.stdout or b"").strip())
        return {"ok": proc.returncode == 0, "mode": mode, "exitCode": proc.returncode, "output": out}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def tailscale_down() -> dict:
    ts, mode, prefix = _get_active_ts_prefix()
    if not ts:
        return {"ok": False, "error": "Tailscale CLI not found"}
    try:
        proc = subprocess.run(
            prefix + ["down"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=get_process_env(),
            timeout=15,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        out = redact_secrets(decode_console_line(proc.stdout or b"").strip())
        return {"ok": proc.returncode == 0, "mode": mode, "exitCode": proc.returncode, "output": out}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def tailscale_up(auth_key: str = "", hostname: str = "", accept_routes: bool = False, accept_dns: bool = False, use_userspace: bool = False) -> dict:
    ts, mode, prefix = _get_active_ts_prefix()
    if not ts:
        return {"ok": False, "error": "Tailscale CLI not found"}
    # Auto-prefer userspace when Windows service pipe is absent and portable tailscaled.exe exists
    if not use_userspace and mode == "stopped" and not _ts_pipe_present(get_service_tailscale_socket()):
        if find_tailscaled_exe():
            use_userspace = True
    if use_userspace:
        us_sock = get_userspace_tailscale_socket()
        if not _ts_pipe_present(us_sock):
            # Userspace is authoritative: stop a leftover Windows service daemon first; if it
            # cannot be stopped (non-admin), reuse it instead of starting a second daemon.
            if not stop_windows_tailscale_service():
                use_userspace = False
                mode = "service" if _ts_pipe_present(get_service_tailscale_socket()) else "stopped"
        if use_userspace and not _ts_pipe_present(us_sock):
            tsd = find_tailscaled_exe()
            if not tsd or not SERVICE_MANAGER:
                return {"ok": False, "error": "未找到 tailscaled.exe 或 WebOS 托管服务不可用"}
            migrate_tailscale_state_to_userspace()
            home = get_sandbox_user_home()
            state_dir = home / ".web-bridge" / "tailscale"
            state_dir.mkdir(parents=True, exist_ok=True)
            esc_q = lambda s: str(s).replace("'", "''")
            tsd_cmd = (
                f"& '{esc_q(tsd)}' '--windows-mode=dev' '--tun=userspace-networking' "
                f"'--statedir={esc_q(state_dir)}' '--socket={esc_q(us_sock)}' "
                "'--socks5-server=127.0.0.1:1055' '--outbound-http-proxy-listen=127.0.0.1:1056' '--port=0'"
            )
            SERVICE_MANAGER.start_service(
                {"id": "tailscale-userspace", "name": "Tailscale Userspace (免驱动)", "command": tsd_cmd, "port": 1055},
                str(home),
            )
            for _ in range(40):
                if _ts_pipe_present(us_sock):
                    break
                time.sleep(0.2)
        prefix = [ts, f"--socket={us_sock}"]
        mode = "userspace"
    elif mode == "service" and os.name == "nt":
        # Ensure Windows Tailscale service is started if present
        try:
            subprocess.run(
                ["sc.exe", "start", "Tailscale"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
                creationflags=0x08000000,
            )
        except Exception:
            pass

    cmd = list(prefix) + ["up", "--qr=false", f"--accept-dns={'true' if accept_dns else 'false'}"]
    # On Windows, --unattended is REQUIRED for BOTH service AND userspace (-windows-mode=dev) modes,
    # otherwise tailscaled disconnects the tunnel the instant tailscale.exe exits!
    if os.name == "nt":
        cmd.append("--unattended")
    tmp_kf = None
    try:
        clean_k = str(auth_key or "").strip()
        if clean_k:
            tmp_dir = get_sandbox_user_home() / ".web-bridge"
            tmp_dir.mkdir(parents=True, exist_ok=True)
            tmp_kf = tmp_dir / f".ts-up-{uuid.uuid4().hex[:6]}"
            tmp_kf.write_text(clean_k, encoding="utf-8")
            cmd.extend([f"--auth-key=file:{tmp_kf}", "--timeout=30s"])
        else:
            cmd.append("--timeout=12s")
        clean_h = str(hostname or "").strip()
        if clean_h:
            cmd.append(f"--hostname={clean_h}")
        if accept_routes:
            cmd.append("--accept-routes")
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=get_process_env(),
            timeout=42,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        out = redact_secrets(decode_console_line(proc.stdout or b"").strip())
        st = get_tailscale_status(LISTEN_PORT)
        return {
            "ok": proc.returncode == 0 or (st.get("backendState") == "Running"),
            "mode": mode,
            "exitCode": proc.returncode,
            "output": out,
            "status": st,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        if tmp_kf:
            try:
                tmp_kf.unlink()
            except OSError:
                pass


def tailscale_ping(target: str, count: int = 3) -> dict:
    tgt = str(target or "").strip()
    if not tgt or not re.fullmatch(r"[A-Za-z0-9._:-]{1,120}", tgt):
        return {"ok": False, "error": "非法的 Ping 目标节点"}
    ts, mode, prefix = _get_active_ts_prefix()
    if not ts:
        return {"ok": False, "error": "Tailscale CLI not found"}
    cnt = max(1, min(6, int(count or 3)))
    try:
        proc = subprocess.run(
            prefix + ["ping", "-c", str(cnt), "--timeout=6s", tgt],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=get_process_env(),
            timeout=24,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        out = redact_secrets(decode_console_line(proc.stdout or b"").strip())
        direct = False
        via = ""
        latency_ms = None
        for ln in out.splitlines():
            m = re.search(r"pong from .*? via ([^\s]+) in ([0-9.]+)(ms|s)", ln, re.IGNORECASE)
            if m:
                via = m.group(1)
                val = float(m.group(2))
                unit = m.group(3).lower()
                latency_ms = round(val * 1000.0 if unit == "s" else val, 1)
                if not via.upper().startswith("DERP"):
                    direct = True
        return {
            "ok": latency_ms is not None,
            "target": tgt,
            "mode": mode,
            "direct": direct,
            "via": via or ("timeout" if latency_ms is None else ""),
            "latencyMs": latency_ms,
            "output": out,
        }
    except Exception as exc:
        return {"ok": False, "target": tgt, "error": str(exc)}


def tailscale_netcheck() -> dict:
    ts, mode, prefix = _get_active_ts_prefix()
    if not ts:
        return {"ok": False, "error": "Tailscale CLI not found"}
    try:
        proc = subprocess.run(
            prefix + ["netcheck"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=get_process_env(),
            timeout=20,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        out = redact_secrets(decode_console_line(proc.stdout or b"").strip())
        udp = None
        ipv4 = ""
        mapping_varies = None
        nearest = ""
        derps = []
        for ln in out.splitlines():
            s = ln.strip()
            if s.startswith("* UDP:"):
                udp = "true" in s.lower()
            elif s.startswith("* IPv4:"):
                ipv4 = s.split(":", 1)[1].strip()
            elif s.startswith("* MappingVariesByDestIP:"):
                mapping_varies = "true" in s.lower()
            elif s.startswith("* Nearest DERP:"):
                nearest = s.split(":", 1)[1].strip()
            else:
                dm = re.match(r"-\s*([a-z0-9]+):\s*([0-9.]+(?:ms|s))\s*\(([^)]+)\)", s, re.IGNORECASE)
                if dm and len(derps) < 8:
                    derps.append({"code": dm.group(1), "latency": dm.group(2), "region": dm.group(3)})
        return {
            "ok": proc.returncode == 0 or bool(nearest) or bool(derps),
            "mode": mode,
            "udp": udp,
            "ipv4": ipv4,
            "mappingVaries": mapping_varies,
            "nearestDerp": nearest,
            "derps": derps,
            "output": out,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


# ── Ephemeral-Key SSH Reverse Tunnel Manager (write key -> connect -> shred key!) ──
SSH_TUNNEL_LOCK = threading.Lock()
FRPC_LOCK = threading.Lock()
FRPC_STATE = {
    "proc": None,
    "status": "idle",  # idle | connecting | connected | failed | stopped
    "serverAddr": "20.89.120.152",
    "serverPort": 7000,
    "startedAt": None,
    "detail": "",
    "logs": [],
}


def _find_or_install_frpc_exe(home: Path, log_cb=None) -> str:
    def _emit(msg: str):
        if callable(log_cb):
            log_cb(msg)

    candidates = [
        home / "scoop" / "shims" / "frpc.exe",
        home / "scoop" / "apps" / "frp" / "current" / "frpc.exe",
        home / "Tools" / "frp" / "frpc.exe",
    ]
    for p in candidates:
        if p.is_file():
            return str(p)
    found = shutil.which("frpc.exe") or shutil.which("frpc")
    if found:
        return found

    # Auto-download official frp Windows amd64 portable binary via China GitHub mirrors
    ver = "0.61.1"
    raw_url = f"https://github.com/fatedier/frp/releases/download/v{ver}/frp_{ver}_windows_amd64.zip"
    urls = [
        "https://gh-proxy.com/" + raw_url,
        "https://ghproxy.net/" + raw_url,
        raw_url,
    ]
    dl_dir = get_downloads_dir()
    dl_dir.mkdir(parents=True, exist_ok=True)
    zip_dest = dl_dir / f"frp_{ver}_windows_amd64.zip"
    _emit(f"未检测到 frpc.exe，正在自动拉取便携版 frp v{ver}...")
    download_file_robust(urls, zip_dest, expected_type="ZIP", min_bytes=2000000, log_cb=_emit)
    dest_dir = home / "Tools" / "frp"
    dest_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(str(zip_dest), "r") as zf:
        for member in zf.namelist():
            if member.lower().endswith("frpc.exe"):
                (dest_dir / "frpc.exe").write_bytes(zf.read(member))
                break
    frpc_exe = dest_dir / "frpc.exe"
    if not frpc_exe.is_file():
        raise RuntimeError("解压 frp 压缩包后未找到 frpc.exe")
    _emit(f"✅ frpc.exe 便携版就绪: {frpc_exe}")
    return str(frpc_exe)


def get_frpc_status() -> dict:
    with FRPC_LOCK:
        proc = FRPC_STATE.get("proc")
        running = bool(proc is not None and proc.poll() is None)
        st = FRPC_STATE.get("status") or "idle"
        if st in ("connecting", "connected") and not running:
            st = "stopped"
            FRPC_STATE["status"] = st
        return {
            "ok": True,
            "running": running,
            "status": st,
            "serverAddr": FRPC_STATE.get("serverAddr") or "20.89.120.152",
            "serverPort": int(FRPC_STATE.get("serverPort") or 7000),
            "pid": proc.pid if running else None,
            "startedAt": FRPC_STATE.get("startedAt"),
            "detail": FRPC_STATE.get("detail") or "",
            "logTail": "\n".join((FRPC_STATE.get("logs") or [])[-80:]),
            "localClientCmd": "ssh -N wb  # 本机访问 http://127.0.0.1:28999 & http://127.0.0.1:28998，SSH 用 ssh migu",
        }


def stop_frpc() -> dict:
    with FRPC_LOCK:
        proc = FRPC_STATE.get("proc")
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=4)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        FRPC_STATE["proc"] = None
        FRPC_STATE["status"] = "stopped"
        FRPC_STATE["detail"] = "frpc 隧道已停止"
    return get_frpc_status()


def start_frpc(
    server_addr: str = "20.89.120.152",
    server_port: int = 7000,
    token: str = "",
    local_webos_port: int = 18999,
    local_keeper_port: int = 18998,
    local_ssh_port: int = 0,
    remote_webos_port: int = 18999,
    remote_keeper_port: int = 18998,
    remote_ssh_port: int = 2222,
) -> dict:
    clean_addr = str(server_addr or "20.89.120.152").strip() or "20.89.120.152"
    clean_port = int(server_port or 7000)
    clean_tok = str(token or "").strip()
    if not clean_tok:
        return {"ok": False, "error": "未提供 frps 认证 Token（请先解锁密文保险箱）"}

    stop_frpc()
    home = get_sandbox_user_home()
    data_dir = home / ".web-bridge"
    data_dir.mkdir(parents=True, exist_ok=True)
    cfg_path = data_dir / "frpc.toml"
    logs = []

    def _log(msg: str):
        line = f"[{time.strftime('%H:%M:%S')}] {redact_secrets(str(msg))}"
        with FRPC_LOCK:
            logs.append(line)
            if len(logs) > 200:
                del logs[:-200]
            FRPC_STATE["logs"] = list(logs)

    def _tcp_up(p: int) -> bool:
        if p <= 0:
            return False
        try:
            with socket.create_connection(("127.0.0.1", p), timeout=0.6):
                return True
        except OSError:
            return False

    try:
        frpc_exe = _find_or_install_frpc_exe(home, log_cb=_log)
        eff_ssh = int(local_ssh_port or 0)
        if eff_ssh <= 0 or (eff_ssh == 22 and not _tcp_up(22) and _tcp_up(2222)):
            eff_ssh = 2222 if _tcp_up(2222) else 22

        toml_text = (
            f'serverAddr = "{clean_addr}"\n'
            f"serverPort = {clean_port}\n"
            f'auth.method = "token"\n'
            f'auth.token = "{clean_tok}"\n'
            f"transport.tls.enable = true\n"
            f"loginFailExit = false\n\n"
            f"[[proxies]]\n"
            f'name = "wb-webos"\n'
            f'type = "tcp"\n'
            f'localIP = "127.0.0.1"\n'
            f"localPort = {int(local_webos_port or 18999)}\n"
            f"remotePort = {int(remote_webos_port or 18999)}\n\n"
            f"[[proxies]]\n"
            f'name = "wb-keeper"\n'
            f'type = "tcp"\n'
            f'localIP = "127.0.0.1"\n'
            f"localPort = {int(local_keeper_port or 18998)}\n"
            f"remotePort = {int(remote_keeper_port or 18998)}\n\n"
            f"[[proxies]]\n"
            f'name = "wb-sshd"\n'
            f'type = "tcp"\n'
            f'localIP = "127.0.0.1"\n'
            f"localPort = {eff_ssh}\n"
            f"remotePort = {int(remote_ssh_port or 2222)}\n"
        )
        cfg_path.write_text(toml_text, encoding="utf-8")
        _log(f"正在启动 frpc -> {clean_addr}:{clean_port} (TLS, R:{remote_webos_port}/{remote_keeper_port}/{remote_ssh_port})...")

        proc = subprocess.Popen(
            [frpc_exe, "-c", str(cfg_path)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        ok_ev = threading.Event()
        err_ev = threading.Event()

        with FRPC_LOCK:
            FRPC_STATE["proc"] = proc
            FRPC_STATE["status"] = "connecting"
            FRPC_STATE["serverAddr"] = clean_addr
            FRPC_STATE["serverPort"] = clean_port
            FRPC_STATE["startedAt"] = int(time.time() * 1000)
            FRPC_STATE["detail"] = f"正在连接 frps {clean_addr}:{clean_port}..."

        def _reader():
            try:
                while True:
                    raw = proc.stdout.readline()
                    if not raw:
                        break
                    txt = decode_console_line(raw).rstrip("\r\n")
                    if not txt:
                        continue
                    _log(txt)
                    low = txt.lower()
                    if "start proxy success" in low or "login to server success" in low:
                        ok_ev.set()
                        with FRPC_LOCK:
                            FRPC_STATE["status"] = "connected"
                            FRPC_STATE["detail"] = f"frpc 已连通 {clean_addr}:{clean_port} (TLS · 自动重连)"
                    if "token in login doesn't match" in low or "connect to server error" in low:
                        err_ev.set()
            except Exception:
                pass

        threading.Thread(target=_reader, daemon=True).start()

        deadline = time.time() + 10.0
        while time.time() < deadline:
            if ok_ev.is_set() or proc.poll() is not None:
                break
            time.sleep(0.2)

        if proc.poll() is None and ok_ev.is_set():
            return get_frpc_status()
        if proc.poll() is None:
            # loginFailExit=false keeps retrying in background (e.g. if VPS port 7000 NSG not opened yet)
            with FRPC_LOCK:
                FRPC_STATE["status"] = "connecting"
                FRPC_STATE["detail"] = f"frpc 后台持续重连 {clean_addr}:{clean_port} 中（请确认 VPS 端口 {clean_port} 已放行）"
            return get_frpc_status()

        with FRPC_LOCK:
            FRPC_STATE["proc"] = None
            FRPC_STATE["status"] = "failed"
            FRPC_STATE["detail"] = "frpc 启动退出，请查看日志"
        res = get_frpc_status()
        res["ok"] = False
        res["error"] = res["detail"]
        return res
    except Exception as exc:
        with FRPC_LOCK:
            FRPC_STATE["proc"] = None
            FRPC_STATE["status"] = "failed"
            FRPC_STATE["detail"] = f"frpc 启动异常: {exc}"
        res = get_frpc_status()
        res["ok"] = False
        res["error"] = str(exc)
        return res


SSH_TUNNEL_STATE = {
    "proc": None,
    "status": "idle",  # idle | connecting | connected | stopped | failed
    "host": "flyjp",
    "pid": None,
    "forwards": [],
    "startedAt": None,
    "keyDeleted": False,
    "detail": "",
    "logs": [],
}


def _shred_file_secure(path: Path) -> bool:
    try:
        if path and path.is_file():
            sz = max(1, path.stat().st_size)
            with open(str(path), "r+b") as fh:
                fh.write(b"\x00" * sz)
                fh.flush()
                os.fsync(fh.fileno())
            path.unlink()
            return True
    except Exception:
        try:
            if path and path.is_file():
                path.unlink()
                return True
        except Exception:
            pass
    return not (path and path.exists())


def _find_healthy_ssh_exe(home: Path, log_cb=None) -> str:
    cands = []
    tools_openssh = home / "Tools" / "openssh"
    if tools_openssh.is_dir():
        for p in sorted(tools_openssh.rglob("ssh.exe")):
            cands.append(p)
    scoop_ssh = home / "scoop" / "apps" / "openssh" / "current" / "ssh.exe"
    if scoop_ssh.is_file():
        cands.append(scoop_ssh)
    sys_ssh = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "OpenSSH" / "ssh.exe"
    if sys_ssh.is_file():
        cands.append(sys_ssh)
    which_ssh = shutil.which("ssh.exe") or shutil.which("ssh")
    if which_ssh:
        cands.append(Path(which_ssh))

    seen = set()
    for c in cands:
        key = str(c).lower()
        if key in seen or not c.is_file():
            continue
        seen.add(key)
        try:
            p = subprocess.run(
                [str(c), "-V"],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=5,
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            out = decode_console_line(p.stdout or b"").strip()
            if p.returncode == 0 or ("openssh" in out.lower()):
                return str(c)
        except Exception:
            continue

    # Auto-fetch 5MB portable Win32-OpenSSH if no healthy ssh.exe exists on Windows
    if os.name == "nt":
        dl_dir = get_downloads_dir()
        zip_dest = dl_dir / "OpenSSH-Win64.zip"
        raw_url = "https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.8.3.0p2-Preview/OpenSSH-Win64.zip"
        download_file_robust(
            expand_github_mirrors(raw_url, "https://gh-proxy.com/"),
            zip_dest,
            expected_type="ZIP",
            min_bytes=2000000,
            log_cb=log_cb,
        )
        tools_openssh.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(str(zip_dest), "r") as zf:
            zf.extractall(str(tools_openssh))
        found = sorted(tools_openssh.rglob("ssh.exe"))
        if found:
            return str(found[0])
    raise RuntimeError("未找到可用的 ssh.exe 客户端")


def get_ssh_reverse_tunnel_status() -> dict:
    with SSH_TUNNEL_LOCK:
        proc = SSH_TUNNEL_STATE.get("proc")
        running = bool(proc is not None and proc.poll() is None)
        st = SSH_TUNNEL_STATE.get("status") or "idle"
        if st in ("connecting", "connected") and not running:
            st = "stopped"
            SSH_TUNNEL_STATE["status"] = st
        host = SSH_TUNNEL_STATE.get("host") or "flyjp"
        return {
            "ok": True,
            "running": running,
            "status": st,
            "host": host,
            "pid": proc.pid if running else None,
            "forwards": list(SSH_TUNNEL_STATE.get("forwards") or []),
            "startedAt": SSH_TUNNEL_STATE.get("startedAt"),
            "keyDeleted": bool(SSH_TUNNEL_STATE.get("keyDeleted", False)),
            "detail": SSH_TUNNEL_STATE.get("detail") or "",
            "logTail": "\n".join((SSH_TUNNEL_STATE.get("logs") or [])[-80:]),
            "localClientCmd": "ssh -N -L 127.0.0.1:28999:127.0.0.1:18999 -L 127.0.0.1:28998:127.0.0.1:18998 -L 127.0.0.1:2222:127.0.0.1:2222 azureuser@20.89.120.152",
        }


def stop_ssh_reverse_tunnel() -> dict:
    with SSH_TUNNEL_LOCK:
        proc = SSH_TUNNEL_STATE.get("proc")
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=4)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        SSH_TUNNEL_STATE["proc"] = None
        SSH_TUNNEL_STATE["status"] = "stopped"
        SSH_TUNNEL_STATE["detail"] = "SSH 反向隧道已停止"
    return get_ssh_reverse_tunnel_status()


def start_ssh_reverse_tunnel(
    host: str = "flyjp",
    private_key: str = "",
    public_key: str = "",
    ssh_config: str = "",
    remote_webos_port: int = 18999,
    remote_keeper_port: int = 18998,
    remote_ssh_port: int = 2222,
    local_webos_port: int = 18999,
    local_keeper_port: int = 18998,
    local_ssh_port: int = 22,
    delete_key_after_connect: bool = True,
) -> dict:
    """Write vault-provided SSH private key temporarily with strict ACL, connect reverse tunnel (-R),
    and IMMEDIATELY shred & delete ~/.ssh/id_ed25519 the instant authentication/forwarding succeeds (or fails).
    Never generates a random keypair on its own.
    """
    home = get_sandbox_user_home()
    ssh_dir = home / ".ssh"
    ssh_dir.mkdir(parents=True, exist_ok=True)
    priv_path = ssh_dir / "id_ed25519"
    pub_path = ssh_dir / "id_ed25519.pub"
    cfg_path = ssh_dir / "config"

    clean_host = str(host or "flyjp").strip() or "flyjp"
    clean_priv = str(private_key or "").replace("\r\n", "\n").strip()
    clean_pub = str(public_key or "").strip()
    if not clean_priv:
        return {"ok": False, "error": "未提供加密保险箱中的 SSH 私钥（请先解锁密文保险箱）"}

    stop_ssh_reverse_tunnel()

    logs = []

    def _log(msg: str):
        line = f"[{time.strftime('%H:%M:%S')}] {redact_secrets(str(msg))}"
        with SSH_TUNNEL_LOCK:
            logs.append(line)
            if len(logs) > 200:
                del logs[:-200]
            SSH_TUNNEL_STATE["logs"] = list(logs)

    try:
        ssh_exe = _find_healthy_ssh_exe(home, log_cb=_log)
        _log(f"使用 ssh 客户端: {ssh_exe}")

        # Ensure ~/.ssh/config exists with non-interactive keepalive defaults
        default_cfg = (
            "Host flyjp\n"
            "    HostName 20.89.120.152\n"
            "    Port 22\n"
            "    User azureuser\n"
            "    IdentityFile ~/.ssh/id_ed25519\n"
            "    IdentitiesOnly yes\n"
            "    StrictHostKeyChecking accept-new\n"
            "    ServerAliveInterval 30\n"
            "    ServerAliveCountMax 3\n"
            "    ExitOnForwardFailure yes\n"
        )
        effective_cfg = str(ssh_config or "").strip() or (cfg_path.read_text(encoding="utf-8", errors="ignore").strip() if cfg_path.is_file() else default_cfg)
        cfg_path.write_text(effective_cfg.replace("\r\n", "\n").rstrip() + "\n", encoding="utf-8")

        # Temporarily write vault private key (LF, UTF-8 no BOM) and lock NTFS ACL strictly
        priv_path.write_bytes((clean_priv + "\n").encode("utf-8"))
        if clean_pub:
            pub_path.write_bytes((clean_pub + "\n").encode("utf-8"))
        if os.name == "nt":
            cur_user = os.environ.get("USERNAME") or "cloudgame0"
            subprocess.call(
                ["icacls.exe", str(priv_path), "/inheritance:r", "/grant:r", f"{cur_user}:F", "/grant:r", "*S-1-5-18:F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=0x08000000,
            )
        else:
            os.chmod(str(priv_path), 0o600)
        _log(f"已临时写入专用私钥并锁定权限: {priv_path}")

        # Auto-detect local SSHD listening port (22 vs 2222) and probe Keeper (:18998)
        def _tcp_listening(p: int) -> bool:
            if p <= 0:
                return False
            try:
                with socket.create_connection(("127.0.0.1", p), timeout=0.6):
                    return True
            except OSError:
                return False

        eff_local_ssh = int(local_ssh_port or 0)
        if eff_local_ssh <= 0 or (eff_local_ssh == 22 and not _tcp_listening(22) and _tcp_listening(2222)):
            eff_local_ssh = 2222 if _tcp_listening(2222) else (22 if _tcp_listening(22) else (eff_local_ssh or 22))
        if int(local_keeper_port or 0) > 0 and not _tcp_listening(int(local_keeper_port)):
            _log(f"⚠️ 本机 Keeper 端口 127.0.0.1:{local_keeper_port} 当前未监听，远端 18998/本地 28998 转发将无法访问（请通过 start-server.ps1 拉起 Keeper）")

        forwards = []
        r_args = []
        for rp, lp in (
            (int(remote_webos_port or 0), int(local_webos_port or 0)),
            (int(remote_keeper_port or 0), int(local_keeper_port or 0)),
            (int(remote_ssh_port or 0), eff_local_ssh),
        ):
            if rp > 0 and lp > 0:
                spec = f"127.0.0.1:{rp}:127.0.0.1:{lp}"
                forwards.append(spec)
                r_args.extend(["-R", spec])

        cmd = [
            ssh_exe,
            "-v",
            "-N",
            "-T",
            "-i",
            str(priv_path),
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            "ConnectTimeout=12",
            "-o",
            "ServerAliveInterval=30",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ExitOnForwardFailure=no",
            *r_args,
            clean_host,
        ]
        _log(f"正在建立反向隧道: {clean_host} ({', '.join(forwards)}) ...")

        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )

        connected_ev = threading.Event()
        failed_ev = threading.Event()
        fwd_ok_count = [0]
        fwd_fail_count = [0]

        with SSH_TUNNEL_LOCK:
            SSH_TUNNEL_STATE["proc"] = proc
            SSH_TUNNEL_STATE["status"] = "connecting"
            SSH_TUNNEL_STATE["host"] = clean_host
            SSH_TUNNEL_STATE["forwards"] = forwards
            SSH_TUNNEL_STATE["startedAt"] = int(time.time() * 1000)
            SSH_TUNNEL_STATE["keyDeleted"] = False
            SSH_TUNNEL_STATE["detail"] = f"正在握手连接 {clean_host}..."

        def _reader():
            try:
                while True:
                    raw = proc.stdout.readline()
                    if not raw:
                        break
                    txt = decode_console_line(raw).rstrip("\r\n")
                    if not txt:
                        continue
                    low = txt.lower()
                    if ("debug1:" in low and any(k in low for k in ("authenticated", "remote forward", "forwarding", "entering interactive", "connect", "permission denied", "failed", "error", "warning"))) or ("debug1:" not in low and "debug2:" not in low and "debug3:" not in low):
                        _log(txt)
                    if "remote forward success" in low:
                        fwd_ok_count[0] += 1
                    if "remote port forwarding failed" in low:
                        fwd_fail_count[0] += 1
                    if "all remote forwarding requests processed" in low:
                        if fwd_ok_count[0] > 0:
                            connected_ev.set()
                        else:
                            failed_ev.set()
                    elif "entering interactive session" in low or (fwd_ok_count[0] >= max(1, len(forwards))):
                        connected_ev.set()
                    if "permission denied" in low:
                        failed_ev.set()
            except Exception:
                pass
            finally:
                failed_ev.set()

        threading.Thread(target=_reader, daemon=True).start()

        # Wait up to 18s for tunnel auth & remote forward establishment
        deadline = time.time() + 18.0
        while time.time() < deadline:
            if connected_ev.is_set():
                time.sleep(0.6)
                break
            if proc.poll() is not None or failed_ev.is_set():
                time.sleep(0.3)
                break
            time.sleep(0.2)

        is_alive = proc.poll() is None
        is_connected = is_alive and connected_ev.is_set()

        # ALWAYS shred & delete temporary private key immediately after handshake (success OR failure)!
        shredded = False
        if delete_key_after_connect or not is_connected:
            shredded = _shred_file_secure(priv_path)
            _shred_file_secure(pub_path)
            _log(f"🧹 已覆写并删除临时私钥 ~/.ssh/id_ed25519 (deleted={shredded})")

        if is_connected:
            with SSH_TUNNEL_LOCK:
                SSH_TUNNEL_STATE["status"] = "connected"
                SSH_TUNNEL_STATE["keyDeleted"] = shredded
                SSH_TUNNEL_STATE["detail"] = f"已连通 {clean_host} ({', '.join(forwards)}) · 本机私钥已销毁"
            _log(f"✅ SSH 反向隧道已就绪 (PID {proc.pid})！本机私钥已销毁。")
            return get_ssh_reverse_tunnel_status()

        # Handshake failed or timed out -> kill process and report clear log
        if is_alive:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        with SSH_TUNNEL_LOCK:
            SSH_TUNNEL_STATE["proc"] = None
            SSH_TUNNEL_STATE["status"] = "failed"
            SSH_TUNNEL_STATE["keyDeleted"] = shredded
            SSH_TUNNEL_STATE["detail"] = f"连接 {clean_host} 失败或转发端口被占用（私钥已销毁，请确认公钥已写入 {clean_host}）"
        res = get_ssh_reverse_tunnel_status()
        res["ok"] = False
        res["error"] = SSH_TUNNEL_STATE["detail"]
        return res
    except Exception as exc:
        _shred_file_secure(priv_path)
        _shred_file_secure(pub_path)
        with SSH_TUNNEL_LOCK:
            SSH_TUNNEL_STATE["proc"] = None
            SSH_TUNNEL_STATE["status"] = "failed"
            SSH_TUNNEL_STATE["keyDeleted"] = True
            SSH_TUNNEL_STATE["detail"] = f"SSH 反向隧道异常: {exc}"
        res = get_ssh_reverse_tunnel_status()
        res["ok"] = False
        res["error"] = str(exc)
        return res


def open_firewall_port(port: int) -> dict:
    port = max(1, min(65535, int(port)))
    rule_name = f"WebBridge-Agent-{port}"
    ps_cmd = (
        f"$ErrorActionPreference = 'Stop'; "
        f"$res = ''; "
        f"try {{ "
        f"  $r = Get-NetFirewallRule -Name '{rule_name}' -ErrorAction SilentlyContinue; "
        f"  if (-not $r) {{ "
        f"    New-NetFirewallRule -Name '{rule_name}' -DisplayName 'Web Bridge Agent ({port})' "
        f"      -Enabled True -Direction Inbound -Protocol TCP -Action Allow -Profile Any -LocalPort {port} | Out-Null; "
        f"    $res = 'added(Profile=Any)' "
        f"  }} else {{ "
        f"    Set-NetFirewallRule -Name '{rule_name}' -Enabled True -Profile Any -Action Allow -ErrorAction SilentlyContinue | Out-Null; "
        f"    $res = 'verified(Profile=Any)' "
        f"  }} "
        f"}} catch {{ "
        f"  & netsh.exe advfirewall firewall delete rule name='{rule_name}' 2>$null | Out-Null; "
        f"  & netsh.exe advfirewall firewall add rule name='{rule_name}' dir=in action=allow protocol=TCP localport={port} profile=any 2>&1 | Out-Null; "
        f"  if ($LASTEXITCODE -eq 0) {{ $res = 'netsh-added(Profile=Any)' }} else {{ Write-Output ('ERR:' + $_.Exception.Message); exit 1 }} "
        f"}}; "
        f"$blk = @(Get-NetFirewallPortFilter -Protocol TCP -ErrorAction SilentlyContinue | Where-Object {{ $_.LocalPort -eq '{port}' }} | "
        f"  ForEach-Object {{ Get-NetFirewallRule -AssociatedNetFirewallPortFilter $_ -ErrorAction SilentlyContinue }} | "
        f"  Where-Object {{ $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' -and $_.Enabled -eq 'True' }}); "
        f"if ($blk.Count -gt 0) {{ $res += ' [WARN:block-rules=' + (($blk | ForEach-Object {{ $_.DisplayName }}) -join ',') + ']' }}; "
        f"Write-Output $res"
    )
    args, tmp = build_shell_command(ps_cmd, "ps")
    try:
        proc = subprocess.run(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=get_process_env(),
            timeout=15,
        )
        out = decode_console_line(proc.stdout).strip()
        return {"ok": proc.returncode == 0, "rule": rule_name, "port": port, "output": out}
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


_CURL_NO_REVOKE_SUPPORT = None


def _curl_has_no_revoke(curl_bin: str) -> bool:
    global _CURL_NO_REVOKE_SUPPORT
    if _CURL_NO_REVOKE_SUPPORT is not None:
        return _CURL_NO_REVOKE_SUPPORT
    try:
        out = subprocess.check_output(
            [curl_bin, "--help", "all"],
            stderr=subprocess.STDOUT,
            timeout=4,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        _CURL_NO_REVOKE_SUPPORT = b"--ssl-no-revoke" in out
    except Exception:
        _CURL_NO_REVOKE_SUPPORT = False
    return _CURL_NO_REVOKE_SUPPORT


def kill_process_tree(proc) -> None:
    """Force-terminate a subprocess AND its entire child tree on Windows (prevents zombie Scoop/curl locks)."""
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
    except OSError:
        pass


def expand_github_mirrors(url: str, preferred_mirror: str = "https://gh-proxy.com/"):
    url = str(url or "").strip()
    if not (url.startswith("https://github.com/") or url.startswith("https://raw.githubusercontent.com/")):
        return [url]
    mirrors = []
    if preferred_mirror and "ghfast.top" not in preferred_mirror:
        mirrors.append(preferred_mirror)
    for m in ("https://gh-proxy.com/", "https://ghproxy.net/"):
        if m not in mirrors:
            mirrors.append(m)
    out = []
    for m in mirrors:
        cand = m.rstrip("/") + "/" + url
        if cand not in out:
            out.append(cand)
    if url not in out:
        out.append(url)
    return out


def validate_downloaded_file(file_path: Path, expected_type: str = "ANY", min_bytes: int = 512) -> bool:
    if not file_path.is_file():
        return False
    if file_path.stat().st_size < min_bytes:
        return False
    try:
        with open(str(file_path), "rb") as fh:
            head = fh.read(512)
    except OSError:
        return False
    if len(head) < 4:
        return False
    et = (expected_type or "ANY").upper()
    if et == "EXE":
        return head[:2] == b"MZ"
    if et == "MSI":
        return head[:4] == b"\xd0\xcf\x11\xe0"
    if et == "ZIP":
        if head[:2] != b"PK":
            return False
        # Python 3.7 zipfile.is_zipfile() can return True on truncated PK\x03\x04 headers;
        # opening ZipFile strictly parses the End-of-Central-Directory at EOF!
        try:
            with zipfile.ZipFile(str(file_path), "r") as zf:
                return len(zf.infolist()) > 0
        except Exception:
            return False
    if et == "TEXT":
        low = head.decode("utf-8", errors="ignore").lower()
        return ("<html" not in low) and ("<!doctype html" not in low)
    return True


def download_file_robust(urls, dest_path: Path, expected_type: str = "ANY", min_bytes: int = 1024, log_cb=None, cancel_ev=None, fast_fail: bool = False):
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    if cancel_ev is not None and cancel_ev.is_set():
        raise RuntimeError("cancelled")
    if validate_downloaded_file(dest_path, expected_type, min_bytes):
        mb = round(dest_path.stat().st_size / (1024 * 1024), 2)
        if log_cb:
            log_cb(f"[reuse] {dest_path.name} ({mb} MB)")
        return dest_path

    tmp = Path(str(dest_path) + ".part")
    ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    curl = shutil.which("curl.exe") or shutil.which("curl")
    errors = []

    def _cleanup_part():
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass

    for u in urls:
        if cancel_ev is not None and cancel_ev.is_set():
            _cleanup_part()
            raise RuntimeError("cancelled")
        _cleanup_part()
        if log_cb:
            log_cb(f"downloading: {u}")
        curl_rc = None
        download_ok = False
        if curl:
            for attempt in range(2):
                proc = None
                try:
                    c_args = [
                        curl,
                        "-fsSL",
                    ]
                    if _curl_has_no_revoke(curl):
                        c_args.append("--ssl-no-revoke")
                    c_args.extend([
                        "--connect-timeout",
                        "5" if fast_fail else "12",
                        "--speed-limit",
                        "15360",
                        "--speed-time",
                        "10" if fast_fail else "25",
                        "--max-time",
                        "12" if fast_fail else "600",
                        "--retry",
                        "0" if fast_fail else "2",
                        "--retry-delay",
                        "1" if fast_fail else "2",
                        "-A",
                        ua,
                    ])
                    if attempt > 0 and tmp.exists() and tmp.stat().st_size > 1024 * 1024:
                        c_args.extend(["-C", "-"])
                        if log_cb:
                            log_cb(f"[resume] {dest_path.name} from {round(tmp.stat().st_size/(1024*1024),2)} MB...")
                    c_args.extend([u, "-o", str(tmp)])
                    proc = subprocess.Popen(
                        c_args,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        stdin=subprocess.DEVNULL,
                        creationflags=0x08000000 if os.name == "nt" else 0,
                    )
                    deadline = time.time() + 620.0
                    while True:
                        rc_now = proc.poll()
                        if rc_now is not None:
                            curl_rc = rc_now
                            break
                        if cancel_ev is not None and cancel_ev.is_set():
                            try:
                                kill_process_tree(proc)
                                proc.wait(timeout=3)
                            except Exception:
                                pass
                            _cleanup_part()
                            raise RuntimeError("cancelled")
                        if time.time() > deadline:
                            try:
                                kill_process_tree(proc)
                                proc.wait(timeout=3)
                            except Exception:
                                pass
                            curl_rc = 28
                            errors.append(f"{u} (curl: timeout)")
                            break
                        time.sleep(0.15)
                    if curl_rc == 0:
                        download_ok = True
                        break
                    # Only retry with -C - if partial transfer occurred (rc 18/28/56) and >1MB downloaded
                    if not (curl_rc in (18, 28, 56) and tmp.exists() and tmp.stat().st_size > 1024 * 1024):
                        errors.append(f"{u} (curl exit={curl_rc})")
                        break
                except RuntimeError:
                    raise
                except Exception as exc:
                    errors.append(f"{u} (curl: {exc})")
                    break
        # Never keep a truncated partial download from a failed curl attempt!
        if not download_ok:
            _cleanup_part()
        # Skip redundant urllib retry on the same stalled/timed-out mirror (curl exit 28/7) to fail over fast
        if (not download_ok) and (curl_rc not in (28, 7)):
            if cancel_ev is not None and cancel_ev.is_set():
                _cleanup_part()
                raise RuntimeError("cancelled")
            try:
                req = urllib.request.Request(u, headers={"User-Agent": ua})
                ctx = ssl._create_unverified_context()
                with urllib.request.urlopen(req, timeout=25, context=ctx) as resp, open(str(tmp), "wb") as out_f:
                    expected_len = int(resp.headers.get("Content-Length") or "0")
                    got = 0
                    while True:
                        if cancel_ev is not None and cancel_ev.is_set():
                            raise RuntimeError("cancelled")
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        out_f.write(chunk)
                        got += len(chunk)
                if expected_len <= 0 or got >= expected_len:
                    download_ok = True
                else:
                    errors.append(f"{u} (urllib: truncated {got}/{expected_len})")
                    _cleanup_part()
            except RuntimeError:
                _cleanup_part()
                raise
            except Exception as exc:
                errors.append(f"{u} (urllib: {exc})")
                _cleanup_part()
        if download_ok and validate_downloaded_file(tmp, expected_type, min_bytes):
            os.replace(str(tmp), str(dest_path))
            mb = round(dest_path.stat().st_size / (1024 * 1024), 2)
            if log_cb:
                log_cb(f"[ok] {dest_path.name} ({mb} MB)")
            return dest_path
        if download_ok and log_cb:
            sz_mb = round(tmp.stat().st_size / (1024 * 1024), 2) if tmp.exists() else 0
            log_cb(f"[invalid] {u} ({sz_mb} MB 未通过 {expected_type} 完整性校验，切换下一镜像...)")
        _cleanup_part()

    _cleanup_part()
    raise RuntimeError("all mirrors failed: " + "; ".join(errors[:3]))


def read_file_tail(target, max_lines: int = 120, max_bytes: int = None, filter_q: str = "") -> dict:
    target = Path(target)
    if not target.is_file():
        raise FileNotFoundError(f"File not found: {target}")
    size = target.stat().st_size
    q = str(filter_q or "").strip().lower()
    if max_bytes is None:
        # When searching by keyword, scan up to 4 MB backwards instead of 128 KB so matches aren't missed!
        eff_bytes = 4 * 1024 * 1024 if q else 262144
    else:
        eff_bytes = max(4096, min(16 * 1024 * 1024, int(max_bytes)))
    read_from = max(0, size - eff_bytes)
    with open(str(target), "rb") as fh:
        if read_from > 0:
            fh.seek(read_from)
        raw = fh.read()
    text, encoding = decode_bytes_smart(raw)
    if read_from > 0 and "\n" in text:
        # Drop partial first line when seeking mid-file
        text = text.split("\n", 1)[1]
    lines = text.splitlines()
    matched_count = len(lines)
    if q:
        lines = [ln for ln in lines if q in ln.lower()]
        matched_count = len(lines)
    tail_lines = lines[-max(1, min(2000, int(max_lines))):]
    safe_text = redact_secrets("\n".join(tail_lines))
    return {
        "ok": True,
        "path": str(target),
        "name": target.name,
        "size": size,
        "offset": size,
        "scannedBytes": size - read_from,
        "matchedCount": matched_count,
        "encoding": encoding,
        "lineCount": len(tail_lines),
        "text": safe_text,
    }


def resolve_known_app_path(app_id: str) -> str:
    aid = str(app_id or "").lower()
    if aid == "neovim":
        aid = "nvim"
    elif aid == "windows-terminal":
        aid = "wt"
    data = scan_known_apps()
    for item in data.get("known") or []:
        if item.get("id") == aid and item.get("installed") and item.get("path"):
            return item["path"]
    return ""


def resolve_latest_remote_base(preferred_base: str = "") -> str:
    """Resolve a fresh, non-stale remote base URL (never uses frozen @latest or testingcf@main!)."""
    cb = (preferred_base or "").strip()
    is_immutable_cdn = bool(
        re.match(
            r"^https://(?:fastly|testingcf|gcore|cdn)\.jsdelivr\.net/gh/silencestarry1-svg/web-bridge@(?:v\d+\.\d+\.\d+|[0-9a-f]{7,40})/?$",
            cb,
            re.IGNORECASE,
        )
    )
    if is_immutable_cdn:
        return cb.rstrip("/") + "/"

    ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0"
    # 1. Exact latest commit SHA on main -> immutable jsDelivr CDN (0s cache lag + CDN speed)
    try:
        req = urllib.request.Request(
            "https://api.github.com/repos/silencestarry1-svg/web-bridge/commits/main",
            headers={"Accept": "application/vnd.github.sha", "User-Agent": ua},
        )
        with urllib.request.urlopen(req, timeout=3) as r:
            sha = r.read().decode("ascii", errors="ignore").strip()
            if re.fullmatch(r"[0-9a-f]{40}", sha, re.IGNORECASE):
                return f"https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@{sha[:12]}/"
    except Exception:
        pass

    # 2. China-reachable jsDelivr package versions -> immutable latest tag (never frozen!)
    try:
        req = urllib.request.Request(
            "https://data.jsdelivr.com/v1/package/gh/silencestarry1-svg/web-bridge",
            headers={"User-Agent": ua},
        )
        with urllib.request.urlopen(req, timeout=3.5) as r:
            meta = json.loads(r.read().decode("utf-8", errors="ignore"))
            vers = meta.get("versions") or []
            if vers and re.fullmatch(r"\d+\.\d+\.\d+", str(vers[0]).strip()):
                return f"https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@v{str(vers[0]).strip()}/"
    except Exception:
        pass

    # 3. Zero-lag China raw mirror (always live main HEAD)
    return "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/"


def trigger_self_upgrade(listen_port: int, base_url: str = "", token: str = "") -> dict:
    """Self-update wb_server.py + static UI directly over :18999 without needing 59997."""
    clean_base = resolve_latest_remote_base(base_url)

    starter_urls = [
        clean_base + "server/start-server.ps1",
        "https://gh-proxy.com/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1",
        "https://gcore.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
        "https://fastly.jsdelivr.net/gh/silencestarry1-svg/web-bridge@main/server/start-server.ps1",
        "https://ghproxy.net/https://raw.githubusercontent.com/silencestarry1-svg/web-bridge/main/server/start-server.ps1",
    ]
    tmp_dir = Path(tempfile.gettempdir())
    tmp_starter = tmp_dir / "wb-self-upgrade.ps1"
    tmp_runner = tmp_dir / "wb-upgrade-runner.ps1"
    upgrade_log = tmp_dir / "wb-self-upgrade.log"
    try:
        if tmp_starter.exists():
            tmp_starter.unlink()
    except OSError:
        pass
    download_file_robust(starter_urls, tmp_starter, expected_type="TEXT", min_bytes=8000, fast_fail=True)
    starter_raw = tmp_starter.read_bytes()
    if (b"Sync-AssetsFast" not in starter_raw) or (b"[4/4]" not in starter_raw):
        try:
            tmp_starter.unlink()
        except OSError:
            pass
        raise RuntimeError("Downloaded start-server.ps1 failed integrity check (missing EOF markers)")

    is_git_repo = (STATIC_ROOT / ".git").exists()
    app_root = str(STATIC_ROOT)
    eff_token = token if token != "" else AUTH_TOKEN

    def _ps_quote(v: str) -> str:
        return "'" + str(v).replace("'", "''") + "'"

    invoke_args = (
        f"-NoProfile -ExecutionPolicy Bypass -File {_ps_quote(str(tmp_starter))} "
        f"-Port {int(listen_port)} -BaseUrl {_ps_quote(clean_base)} -AppRoot {_ps_quote(app_root)}"
    )
    if eff_token:
        invoke_args += f" -Token {_ps_quote(eff_token)}"
    if is_git_repo:
        invoke_args += " -SkipSync"

    runner_script = (
        "$ErrorActionPreference = 'Continue'\n"
        f"$log = {_ps_quote(str(upgrade_log))}\n"
        "\"[upgrade] started $(Get-Date -Format 's')\" | Set-Content -LiteralPath $log -Encoding UTF8\n"
        "Start-Sleep -Milliseconds 700\n"
        f"& powershell.exe {invoke_args} 2>&1 | ForEach-Object {{ \"$_\" }} | Add-Content -LiteralPath $log -Encoding UTF8\n"
        "\"[upgrade] finished $(Get-Date -Format 's') exit=$LASTEXITCODE\" | Add-Content -LiteralPath $log -Encoding UTF8\n"
    )
    tmp_runner.write_text(runner_script, encoding="utf-8-sig")

    # Note: NEVER combine DETACHED_PROCESS (0x08) with CREATE_NO_WINDOW (0x08000000) for powershell.exe;
    # on Windows PowerShell 5.1 that combination causes ConsoleHost to exit immediately with code 0.
    cmd = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(tmp_runner)]
    spawned_pid = None
    if os.name == "nt":
        flag_candidates = [
            getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            | getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000),
            getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200),
        ]
        last_exc = None
        for flags in flag_candidates:
            try:
                p = subprocess.Popen(
                    cmd,
                    cwd=str(tmp_dir),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=flags,
                    close_fds=True,
                )
                spawned_pid = p.pid
                last_exc = None
                break
            except OSError as exc:
                last_exc = exc
        if last_exc is not None:
            raise last_exc
    else:
        p = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
        )
        spawned_pid = p.pid

    return {
        "ok": True,
        "oldPid": os.getpid(),
        "oldVersion": SERVER_VERSION,
        "upgraderPid": spawned_pid,
        "port": int(listen_port),
        "appRoot": app_root,
        "isGitRepo": is_git_repo,
        "logFile": str(upgrade_log),
        "message": "Upgrade scheduled; server will sync latest files and restart shortly.",
    }


def read_host_clipboard() -> str:
    args, tmp = build_shell_command("$c = Get-Clipboard -Raw; if ($c) { [Console]::Out.Write($c) }", "ps")
    try:
        out = subprocess.check_output(args, stderr=subprocess.DEVNULL, env=get_process_env(), timeout=8)
        return decode_console_line(out)
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def write_host_clipboard(text: str):
    b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
    cmd = f"$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{b64}')); Set-Clipboard -Value $t"
    args, tmp = build_shell_command(cmd, "ps")
    try:
        subprocess.check_call(args, stderr=subprocess.DEVNULL, env=get_process_env(), timeout=8)
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def _find_7z_exe() -> str:
    home = get_sandbox_user_home()
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    cands = [
        os.path.join(pf, r"7-Zip\7z.exe"),
        os.path.join(pf86, r"7-Zip\7z.exe"),
        str(home / "scoop" / "shims" / "7z.exe"),
        str(home / "scoop" / "apps" / "7zip" / "current" / "7z.exe"),
    ]
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return shutil.which("7z.exe") or shutil.which("7z") or ""


def _strip_archive_stem(filename: str) -> str:
    low = filename.lower()
    for suf in (".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tgz", ".tbz2", ".txz", ".zip", ".7z", ".rar", ".tar", ".gz", ".bz2", ".xz", ".whl", ".jar", ".apk"):
        if low.endswith(suf) and len(filename) > len(suf):
            return filename[: len(filename) - len(suf)]
    return Path(filename).stem or "extracted"


def _decode_zip_member_name(info: zipfile.ZipInfo) -> str:
    name = info.filename
    # Windows GBK ZIPs lack UTF-8 flag (bit 11 = 0x800), causing Python to decode raw bytes as cp437
    if (info.flag_bits & 0x800) == 0:
        try:
            raw = name.encode("cp437")
            try:
                name = raw.decode("utf-8")
            except UnicodeDecodeError:
                name = raw.decode("gb18030")
        except Exception:
            pass
    return name.replace("\\", "/")


def _safe_extract_target(dest_root: Path, member_rel: str) -> Path:
    rel = str(member_rel or "").replace("\\", "/").lstrip("/")
    # Reject Windows drive letters or parent traversal
    parts = [p for p in rel.split("/") if p and p != "."]
    if not parts or any(p == ".." or ":" in p for p in parts):
        raise ValueError(f"Unsafe archive entry path blocked: {member_rel}")
    target = (dest_root / Path(*parts)).resolve()
    root_res = dest_root.resolve()
    try:
        target.relative_to(root_res)
    except ValueError:
        raise ValueError(f"Archive path traversal blocked: {member_rel}")
    return target


def _read_locked_file_bytes(fp: Path, max_bytes: int = 256 * 1024 * 1024):
    """Best-effort shared-read copy for files currently opened/locked by running Windows processes.
    Returns bytes on success, or None if the OS enforces an exclusive lock (e.g. flock.lock).
    """
    if os.name == "nt":
        try:
            k32 = ctypes.windll.kernel32
            GENERIC_READ = 0x80000000
            FILE_SHARE_ALL = 0x00000001 | 0x00000002 | 0x00000004
            OPEN_EXISTING = 3
            FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
            INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
            k32.CreateFileW.restype = ctypes.c_void_p
            k32.CreateFileW.argtypes = [
                ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32,
                ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
            ]
            h = k32.CreateFileW(str(fp), GENERIC_READ, FILE_SHARE_ALL, None, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, None)
            if h and h != INVALID_HANDLE_VALUE:
                try:
                    chunks = []
                    total = 0
                    buf = ctypes.create_string_buffer(65536)
                    read_n = ctypes.c_uint32(0)
                    while True:
                        ok = k32.ReadFile(ctypes.c_void_p(h), buf, 65536, ctypes.byref(read_n), None)
                        if not ok:
                            return None
                        if read_n.value == 0:
                            break
                        chunks.append(buf.raw[:read_n.value])
                        total += read_n.value
                        if total > max_bytes:
                            return None
                    return b"".join(chunks)
                finally:
                    k32.CloseHandle(ctypes.c_void_p(h))
        except Exception:
            pass
    return None


def _mcloud_encode_uri_component(s: str) -> str:
    r = urllib.parse.quote(s, safe="-_.!~*'()")
    return r


def _mcloud_cal_sign(body_str: str, ts: str, rand_str: str) -> str:
    enc = _mcloud_encode_uri_component(body_str)
    sorted_str = "".join(sorted(enc))
    b64 = base64.b64encode(sorted_str.encode("utf-8")).decode("ascii")
    h1 = hashlib.md5(b64.encode("utf-8")).hexdigest()
    h2 = hashlib.md5(f"{ts}:{rand_str}".encode("utf-8")).hexdigest()
    return hashlib.md5((h1 + h2).encode("utf-8")).hexdigest().upper()


def _mcloud_parse_credential(raw_cred: str):
    """Accept either:
    - Full browser Cookie string containing `authorization=...` (or `Basic ...`)
    - Raw `Authorization: Basic <token>` header value
    - Bare base64 token `<token>`
    Returns (basic_token_without_prefix, raw_cookie_header).
    """
    s = str(raw_cred or "").strip()
    if not s:
        raise ValueError("未提供移动云盘 (yun.139.com) 登录凭据，请先解锁密文保险箱并配置 Cookie / Authorization")
    cookie_hdr = ""
    token = ""
    if s.lower().startswith("authorization:"):
        s = s.split(":", 1)[1].strip()
    if s.lower().startswith("cookie:"):
        s = s.split(":", 1)[1].strip()
    if ";" in s or "=" in s:
        # Check if it's a cookie string containing authorization=...
        cookie_hdr = s
        m = re.search(r"(?:^|;\s*)(?:authorization|Authorization)\s*=\s*([^;]+)", s)
        if m:
            token = urllib.parse.unquote(m.group(1).strip().strip('"'))
        elif s.lower().startswith("basic "):
            token = s
            cookie_hdr = ""
        else:
            # Some users paste bare base64 containing '=' padding
            if re.fullmatch(r"[A-Za-z0-9+/=_-]{20,}", s):
                token = s
                cookie_hdr = ""
    else:
        token = s
    if token.lower().startswith("basic "):
        token = token[6:].strip()
    if not token:
        raise ValueError(
            "未能从 Cookie 中提取 authorization 字段。请在 yun.139.com 登录后按 F12 → Network 复制任意 hcy/file/list 请求头里的 Authorization (Basic ...) 或含 authorization= 的完整 Cookie"
        )
    return token, cookie_hdr


def _mcloud_api_post(pathname: str, payload: dict, token: str, cookie_hdr: str = "") -> dict:
    url = "https://personal-kd-njs.yun.139.com/hcy" + pathname
    body_str = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    rand_str = uuid.uuid4().hex[:16]
    sign = _mcloud_cal_sign(body_str, ts, rand_str)
    headers = {
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json;charset=UTF-8",
        "Authorization": "Basic " + token,
        "Caller": "web",
        "Cms-Device": "default",
        "Mcloud-Channel": "1000101",
        "Mcloud-Client": "10701",
        "Mcloud-Route": "001",
        "Mcloud-Sign": f"{ts},{rand_str},{sign}",
        "Mcloud-Version": "7.14.0",
        "x-DeviceInfo": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||",
        "x-huawei-channelSrc": "10000034",
        "x-inner-ntwk": "2",
        "x-m4c-caller": "PC",
        "x-m4c-src": "10002",
        "x-SvcType": "1",
        "X-Yun-Api-Version": "v1",
        "X-Yun-App-Channel": "10000034",
        "X-Yun-Channel-Source": "10000034",
        "X-Yun-Client-Info": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||",
        "X-Yun-Module-Type": "100",
        "X-Yun-Svc-Type": "1",
        "Origin": "https://yun.139.com",
        "Referer": "https://yun.139.com/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
    }
    if cookie_hdr:
        headers["Cookie"] = cookie_hdr
    req = urllib.request.Request(url, data=body_str.encode("utf-8"), headers=headers, method="POST")
    ctx = ssl._create_unverified_context()
    with urllib.request.urlopen(req, timeout=45, context=ctx) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    obj = json.loads(raw)
    if not obj.get("success"):
        code = obj.get("code") or ""
        msg = obj.get("message") or obj.get("desc") or raw[:240]
        raise RuntimeError(f"移动云盘接口错误 ({code}): {msg}")
    return obj.get("data") or {}


def mcloud_upload_file(file_path: str, credential: str, parent_file_id: str = "/") -> dict:
    """Direct streaming upload of a local file to China Mobile Cloud Drive (yun.139.com personal_new API)."""
    fp = Path(str(file_path or "").strip())
    if not fp.is_file():
        raise FileNotFoundError(f"文件不存在: {fp}")
    token, cookie_hdr = _mcloud_parse_credential(credential)
    parent_id = str(parent_file_id or "/").strip() or "/"
    t0 = time.monotonic()
    size = fp.stat().st_size

    # 1. Compute SHA-256 in 1MB chunks
    h = hashlib.sha256()
    with open(str(fp), "rb") as fh:
        while True:
            buf = fh.read(1024 * 1024)
            if not buf:
                break
            h.update(buf)
    full_hash = h.hexdigest()

    # 2. Build partInfos (100 MB per part, matching 139 personal_new spec)
    part_size = 100 * 1024 * 1024
    num_parts = max(1, (size + part_size - 1) // part_size)
    part_infos = []
    for idx in range(num_parts):
        offset = idx * part_size
        bsize = min(part_size, max(0, size - offset))
        part_infos.append({
            "partNumber": idx + 1,
            "partSize": bsize,
            "parallelHashCtx": {"partOffset": offset},
        })

    create_payload = {
        "contentHash": full_hash,
        "contentHashAlgorithm": "SHA256",
        "contentType": "application/octet-stream",
        "parallelUpload": False,
        "partInfos": part_infos[:100],
        "size": size,
        "parentFileId": parent_id,
        "name": fp.name,
        "type": "file",
        "fileRenameMode": "auto_rename",
    }
    data = _mcloud_api_post("/file/create", create_payload, token, cookie_hdr)
    file_id = str(data.get("fileId") or "")
    upload_id = str(data.get("uploadId") or "")
    if data.get("exist") or data.get("rapidUpload") or not data.get("partInfos"):
        return {
            "ok": True,
            "fileName": fp.name,
            "size": size,
            "fileId": file_id,
            "rapidUpload": True,
            "durationMs": int((time.monotonic() - t0) * 1000),
        }

    # 3. Upload parts via PUT to returned uploadUrls
    ctx = ssl._create_unverified_context()
    url_map = {int(p["partNumber"]): str(p.get("uploadUrl") or "") for p in (data.get("partInfos") or []) if p.get("uploadUrl")}
    # Fetch remaining part URLs in batches of 100 if file > 10GB
    for batch_start in range(100, len(part_infos), 100):
        batch = part_infos[batch_start:batch_start + 100]
        u_data = _mcloud_api_post("/file/getUploadUrl", {
            "fileId": file_id,
            "uploadId": upload_id,
            "partInfos": batch,
        }, token, cookie_hdr)
        for p in (u_data.get("partInfos") or []):
            if p.get("uploadUrl"):
                url_map[int(p["partNumber"])] = str(p["uploadUrl"])

    with open(str(fp), "rb") as fh:
        for pinfo in part_infos:
            pnum = int(pinfo["partNumber"])
            psize = int(pinfo["partSize"])
            up_url = url_map.get(pnum)
            if not up_url:
                raise RuntimeError(f"缺少分片 #{pnum} 的上传地址")
            chunk_bytes = fh.read(psize)
            put_req = urllib.request.Request(
                up_url,
                data=chunk_bytes,
                headers={
                    "Content-Type": "application/octet-stream",
                    "Content-Length": str(len(chunk_bytes)),
                },
                method="PUT",
            )
            with urllib.request.urlopen(put_req, timeout=300, context=ctx) as put_resp:
                if put_resp.status not in (200, 201, 204):
                    raise RuntimeError(f"分片 #{pnum} 上传失败 HTTP {put_resp.status}")

    # 4. Complete upload
    _mcloud_api_post("/file/complete", {
        "contentHash": full_hash,
        "contentHashAlgorithm": "SHA256",
        "fileId": file_id,
        "uploadId": upload_id,
    }, token, cookie_hdr)

    return {
        "ok": True,
        "fileName": fp.name,
        "size": size,
        "fileId": file_id,
        "rapidUpload": False,
        "parts": num_parts,
        "durationMs": int((time.monotonic() - t0) * 1000),
    }


def compress_paths(raw_paths, output_path: str = "", fmt: str = "zip", password: str = "") -> dict:
    if not isinstance(raw_paths, list) or not raw_paths:
        raise ValueError("请至少选择一个要压缩的文件或文件夹")
    sources = []
    for rp in raw_paths:
        s = str(rp or "").strip()
        if not s:
            continue
        p = Path(s)
        if not p.exists():
            raise FileNotFoundError(f"路径不存在: {s}")
        sources.append(p)
    if not sources:
        raise ValueError("未找到有效的压缩源路径")

    fmt_norm = str(fmt or "zip").strip().lower().lstrip(".")
    if fmt_norm in ("tgz", "targz"):
        fmt_norm = "tar.gz"
    if fmt_norm not in ("zip", "tar.gz", "7z"):
        raise ValueError(f"不支持的压缩格式: {fmt_norm}（支持 zip / tar.gz / 7z）")

    ext_map = {"zip": ".zip", "tar.gz": ".tar.gz", "7z": ".7z"}
    want_ext = ext_map[fmt_norm]

    if output_path and str(output_path).strip():
        out_p = Path(str(output_path).strip())
        if not str(out_p.name).lower().endswith(want_ext):
            out_p = out_p.with_name(out_p.name + want_ext)
    else:
        parent = sources[0].parent
        if len(sources) == 1:
            base_name = sources[0].name if sources[0].is_dir() else (sources[0].stem or sources[0].name)
            out_p = parent / f"{base_name}{want_ext}"
        else:
            stamp = time.strftime("%Y%m%d-%H%M%S")
            out_p = parent / f"archive-{stamp}{want_ext}"

    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_resolved = out_p.resolve()
    pwd = str(password or "").strip()
    t0 = time.monotonic()
    files_packed = 0
    copied_locked = 0
    skipped_files = []
    engine = ""

    seven_z = _find_7z_exe()
    if fmt_norm == "7z" or (fmt_norm == "zip" and pwd):
        if not seven_z:
            need_why = "创建 .7z 压缩包" if fmt_norm == "7z" else "创建带密码的加密 ZIP"
            raise RuntimeError(f"{need_why}需要 7-Zip；可前往「🚀 应用 → 装机配置表」一键安装 7-Zip")
        if out_p.exists():
            out_p.unlink()
        cmd = [seven_z, "a", f"-t{'7z' if fmt_norm == '7z' else 'zip'}", "-ssw", "-y"]
        if pwd:
            cmd.append(f"-p{pwd}")
            if fmt_norm == "7z":
                cmd.append("-mhe=on")
        cmd.append(str(out_p))
        cmd.extend(str(s) for s in sources)
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=600,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        # 7-Zip exit code 1 = Warning (e.g. some locked files skipped, archive still created)
        if proc.returncode not in (0, 1) or not out_p.is_file():
            err_txt = decode_console_line(proc.stdout or b"").strip()[-400:]
            raise RuntimeError(f"7z 压缩失败 (exit={proc.returncode}): {err_txt}")
        if proc.returncode == 1:
            skipped_files.append("(7z 警告：部分被独占锁定的文件已跳过)")
        engine = "7z"
        files_packed = len(sources)
    elif fmt_norm == "tar.gz":
        import io as _io
        tmp_out = out_p.with_name(out_p.name + ".wbtmp")

        def _tar_add_safe(tf_obj, fp_obj: Path, arc_name: str):
            nonlocal files_packed, copied_locked
            try:
                tf_obj.add(str(fp_obj), arcname=arc_name)
                files_packed += 1
            except (PermissionError, OSError):
                data = _read_locked_file_bytes(fp_obj)
                if data is not None:
                    ti = tarfile.TarInfo(name=arc_name.replace("\\", "/"))
                    ti.size = len(data)
                    try:
                        ti.mtime = int(fp_obj.stat().st_mtime)
                    except OSError:
                        ti.mtime = int(time.time())
                    tf_obj.addfile(ti, _io.BytesIO(data))
                    files_packed += 1
                    copied_locked += 1
                else:
                    skipped_files.append(arc_name)

        try:
            with tarfile.open(str(tmp_out), "w:gz") as tf:
                for src in sources:
                    if src.resolve() == out_resolved:
                        continue
                    if src.is_file():
                        _tar_add_safe(tf, src, src.name)
                    elif src.is_dir():
                        for root, dirs, files in os.walk(str(src)):
                            rel_root = os.path.relpath(root, str(src.parent))
                            if not files and not dirs:
                                try:
                                    tf.add(root, arcname=rel_root, recursive=False)
                                except (PermissionError, OSError):
                                    pass
                            for fn in files:
                                fp = Path(root) / fn
                                if fp.resolve() in (out_resolved, tmp_out.resolve()):
                                    continue
                                _tar_add_safe(tf, fp, os.path.join(rel_root, fn))
            os.replace(str(tmp_out), str(out_p))
        finally:
            if tmp_out.exists():
                try:
                    tmp_out.unlink()
                except OSError:
                    pass
        engine = "python-tar"
    else:
        tmp_out = out_p.with_name(out_p.name + ".wbtmp")

        def _zip_add_safe(zf_obj, fp_obj: Path, arc_name: str):
            nonlocal files_packed, copied_locked
            try:
                zf_obj.write(str(fp_obj), arcname=arc_name)
                files_packed += 1
            except (PermissionError, OSError):
                data = _read_locked_file_bytes(fp_obj)
                if data is not None:
                    try:
                        st = fp_obj.stat()
                        dt = time.localtime(st.st_mtime)[:6]
                        if dt[0] < 1980:
                            dt = (1980, 1, 1, 0, 0, 0)
                    except OSError:
                        dt = time.localtime()[:6]
                    zi = zipfile.ZipInfo(filename=arc_name, date_time=dt)
                    zi.compress_type = zipfile.ZIP_DEFLATED
                    zf_obj.writestr(zi, data)
                    files_packed += 1
                    copied_locked += 1
                else:
                    skipped_files.append(arc_name)

        try:
            with zipfile.ZipFile(str(tmp_out), "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
                for src in sources:
                    if src.resolve() == out_resolved:
                        continue
                    if src.is_file():
                        _zip_add_safe(zf, src, src.name)
                    elif src.is_dir():
                        for root, dirs, files in os.walk(str(src)):
                            rel_root = os.path.relpath(root, str(src.parent)).replace("\\", "/")
                            if not files and not dirs:
                                zf.writestr(rel_root.rstrip("/") + "/", b"")
                            for fn in files:
                                fp = Path(root) / fn
                                if fp.resolve() in (out_resolved, tmp_out.resolve()):
                                    continue
                                arc = f"{rel_root}/{fn}" if rel_root != "." else fn
                                _zip_add_safe(zf, fp, arc)
            os.replace(str(tmp_out), str(out_p))
        finally:
            if tmp_out.exists():
                try:
                    tmp_out.unlink()
                except OSError:
                    pass
        engine = "python-zip"

    size = out_p.stat().st_size if out_p.is_file() else 0
    return {
        "ok": True,
        "path": str(out_p),
        "name": out_p.name,
        "format": fmt_norm,
        "size": size,
        "itemsCount": len(sources),
        "filesPacked": files_packed,
        "copiedLocked": copied_locked,
        "skippedCount": len(skipped_files),
        "skippedFiles": skipped_files[:20],
        "engine": engine,
        "durationMs": int((time.monotonic() - t0) * 1000),
    }


def extract_archive(raw_path: str, dest_dir: str = "", password: str = "", into_subdir: bool = True) -> dict:
    src = Path(str(raw_path or "").strip())
    if not src.is_file():
        raise FileNotFoundError(f"压缩包不存在: {raw_path}")

    if dest_dir and str(dest_dir).strip():
        dest = Path(str(dest_dir).strip())
    elif into_subdir:
        dest = src.parent / _strip_archive_stem(src.name)
    else:
        dest = src.parent
    dest.mkdir(parents=True, exist_ok=True)

    low = src.name.lower()
    pwd = str(password or "").strip()
    t0 = time.monotonic()
    seven_z = _find_7z_exe()
    files_extracted = 0
    engine = ""

    def _run_7z_extract():
        cmd = [seven_z, "x", str(src), f"-o{str(dest)}", "-y"]
        if pwd:
            cmd.append(f"-p{pwd}")
        else:
            cmd.append("-p-")
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=600,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        if proc.returncode != 0:
            err_txt = decode_console_line(proc.stdout or b"").strip()[-400:]
            raise RuntimeError(f"7z 解压失败 (exit={proc.returncode}): {err_txt}")
        # Count extracted files in dest for feedback
        cnt = 0
        for _, _, fs in os.walk(str(dest)):
            cnt += len(fs)
        return cnt

    is_zip = low.endswith((".zip", ".whl", ".jar", ".apk"))
    is_tar = low.endswith((".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz"))
    is_single_gz = low.endswith(".gz") and not is_tar

    if is_zip:
        if pwd and seven_z:
            files_extracted = _run_7z_extract()
            engine = "7z"
        else:
            try:
                with zipfile.ZipFile(str(src), "r") as zf:
                    pwd_bytes = pwd.encode("utf-8") if pwd else None
                    for info in zf.infolist():
                        member_name = _decode_zip_member_name(info)
                        if not member_name or member_name.endswith("/"):
                            if member_name.strip("/"):
                                _safe_extract_target(dest, member_name.rstrip("/")).mkdir(parents=True, exist_ok=True)
                            continue
                        out_f = _safe_extract_target(dest, member_name)
                        out_f.parent.mkdir(parents=True, exist_ok=True)
                        with zf.open(info, "r", pwd=pwd_bytes) as src_fh, open(str(out_f), "wb") as dst_fh:
                            shutil.copyfileobj(src_fh, dst_fh)
                        files_extracted += 1
                engine = "python-zip"
            except (NotImplementedError, RuntimeError) as exc:
                if seven_z:
                    files_extracted = _run_7z_extract()
                    engine = "7z"
                else:
                    msg = str(exc)
                    if "encrypted" in msg.lower() or "password" in msg.lower():
                        raise RuntimeError("该 ZIP 已加密，请填写正确密码（若为 AES 加密请先安装 7-Zip）")
                    raise RuntimeError(f"ZIP 解压失败: {msg}")
    elif is_tar:
        with tarfile.open(str(src), "r:*") as tf:
            for member in tf.getmembers():
                if not member.name or member.name in (".", "./"):
                    continue
                if member.issym() or member.islnk():
                    continue
                out_f = _safe_extract_target(dest, member.name)
                if member.isdir():
                    out_f.mkdir(parents=True, exist_ok=True)
                elif member.isfile():
                    out_f.parent.mkdir(parents=True, exist_ok=True)
                    src_fh = tf.extractfile(member)
                    if src_fh is not None:
                        with src_fh, open(str(out_f), "wb") as dst_fh:
                            shutil.copyfileobj(src_fh, dst_fh)
                        files_extracted += 1
        engine = "python-tar"
    elif is_single_gz:
        out_name = _strip_archive_stem(src.name)
        out_f = dest / out_name
        with gzip.open(str(src), "rb") as src_fh, open(str(out_f), "wb") as dst_fh:
            shutil.copyfileobj(src_fh, dst_fh)
        files_extracted = 1
        engine = "python-gzip"
    elif seven_z:
        files_extracted = _run_7z_extract()
        engine = "7z"
    else:
        # Fallback to Windows 10/11 built-in bsdtar (tar.exe) when 7-Zip is not installed
        tar_bin = shutil.which("tar.exe") or shutil.which("tar")
        if tar_bin and not pwd:
            proc = subprocess.run(
                [tar_bin, "-xf", str(src), "-C", str(dest)],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=300,
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            if proc.returncode == 0:
                for _, _, fs in os.walk(str(dest)):
                    files_extracted += len(fs)
                engine = "bsdtar"
            else:
                raise RuntimeError(
                    f"暂不支持免依赖解压 {src.suffix} 格式（本机未安装 7-Zip）；请前往「🚀 应用 → 装机配置表」一键安装 7-Zip 后再解压"
                )
        else:
            raise RuntimeError(
                f"解压 {src.suffix} 格式需要 7-Zip；请前往「🚀 应用 → 装机配置表」一键安装 7-Zip 后再解压"
            )

    return {
        "ok": True,
        "source": str(src),
        "destDir": str(dest),
        "filesExtracted": files_extracted,
        "engine": engine,
        "durationMs": int((time.monotonic() - t0) * 1000),
    }


def _github_api_request(method: str, url: str, token: str, payload=None):
    """Call GitHub REST API with urllib + curl.exe fallback (handles old Win10 TLS chains cleanly)."""
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "User-Agent": "web-bridge-vault-sync/4.4",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    raw_body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    if raw_body is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"

    try:
        req = urllib.request.Request(url, data=raw_body, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=20) as resp:
            status = getattr(resp, "status", 200)
            data = resp.read().decode("utf-8", errors="replace")
            return status, (json.loads(data) if data.strip() else {})
    except urllib.error.HTTPError as he:
        err_body = ""
        try:
            err_body = he.read().decode("utf-8", errors="replace")
            parsed = json.loads(err_body)
        except Exception:
            parsed = {"message": err_body or str(he)}
        return he.code, parsed
    except Exception:
        # Fallback to curl.exe (handles old Python 3.7 OpenSSL/CA store issues)
        curl = shutil.which("curl.exe") or shutil.which("curl")
        if not curl:
            raise
        tmp_in = None
        try:
            cmd = [
                curl, "-sS", "-X", method,
                "--connect-timeout", "10", "--max-time", "25",
                "-H", "Accept: application/vnd.github+json",
                "-H", f"Authorization: Bearer {token}",
                "-H", "User-Agent: web-bridge-vault-sync/4.4",
                "-H", "X-GitHub-Api-Version: 2022-11-28",
                "-w", "\n__WB_HTTP_CODE__%{http_code}",
            ]
            if raw_body is not None:
                fd, tmp_in = tempfile.mkstemp(prefix="wb_gh_", suffix=".json")
                os.close(fd)
                Path(tmp_in).write_bytes(raw_body)
                cmd.extend(["-H", "Content-Type: application/json; charset=utf-8", "--data-binary", f"@{tmp_in}"])
            cmd.append(url)
            out = subprocess.check_output(cmd, stderr=subprocess.STDOUT, timeout=30)
            text = decode_console_line(out)
            marker = "\n__WB_HTTP_CODE__"
            idx = text.rfind(marker)
            if idx < 0:
                raise RuntimeError(f"curl github api failed: {redact_secrets(text[:300])}")
            body_part = text[:idx].strip()
            code = int(text[idx + len(marker):].strip() or "0")
            try:
                parsed = json.loads(body_part) if body_part else {}
            except Exception:
                parsed = {"message": body_part}
            return code, parsed
        finally:
            if tmp_in:
                try:
                    os.remove(tmp_in)
                except OSError:
                    pass


def sync_vault_to_github(vault_obj, github_token: str = "", repo: str = "", branch: str = "main", commit_message: str = ""):
    """Validate ciphertext-only vault.enc.json, save locally, and push to GitHub via API or local git."""
    if not isinstance(vault_obj, dict) or vault_obj.get("format") != "web-bridge-vault-v1":
        raise ValueError("拒绝同步：仅允许同步加密格式的 web-bridge-vault-v1 密文保险箱")
    for req_key in ("salt", "iv", "ciphertext"):
        if not str(vault_obj.get(req_key) or "").strip():
            raise ValueError(f"密文保险箱缺少必要字段: {req_key}")

    formatted = json.dumps(vault_obj, ensure_ascii=False, indent=2) + "\n"
    if re.search(r"tskey-(?:auth|api|client)-|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}", formatted):
        raise ValueError("安全拦截：检测到疑似明文凭据，拒绝写入或推送到 GitHub")

    # 1. Always update local STATIC_ROOT/config/vault.enc.json atomically
    rel_path = "config/vault.enc.json"
    local_target = STATIC_ROOT / "config" / "vault.enc.json"
    local_target.parent.mkdir(parents=True, exist_ok=True)
    tmp_target = local_target.with_name(local_target.name + ".wbtmp")
    tmp_target.write_bytes(formatted.encode("utf-8"))
    os.replace(str(tmp_target), str(local_target))

    eff_repo = str(repo or "silencestarry1-svg/web-bridge").strip().strip("/")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", eff_repo):
        raise ValueError(f"无效 GitHub 仓库格式: {eff_repo}（应为 owner/repo）")
    eff_branch = str(branch or "main").strip() or "main"
    eff_msg = str(commit_message or "").strip() or f"vault: sync encrypted {rel_path}"
    eff_token = str(github_token or os.environ.get("GITHUB_TOKEN") or "").strip()

    # 2A. Preferred universal path: GitHub REST Contents API (works from any cloud sandbox without git!)
    if eff_token:
        api_base = f"https://api.github.com/repos/{eff_repo}/contents/{rel_path}"
        get_code, get_data = _github_api_request("GET", f"{api_base}?ref={urllib.parse.quote(eff_branch)}", eff_token)
        existing_sha = ""
        if get_code == 200 and isinstance(get_data, dict):
            existing_sha = str(get_data.get("sha") or "")
        elif get_code != 404:
            msg = (get_data.get("message") if isinstance(get_data, dict) else str(get_data)) or f"HTTP {get_code}"
            return {
                "ok": False,
                "localSaved": True,
                "method": "github-api",
                "error": f"读取 GitHub 文件 SHA 失败 ({get_code}): {redact_secrets(msg)}",
            }

        put_body = {
            "message": eff_msg,
            "content": base64.b64encode(formatted.encode("utf-8")).decode("ascii"),
            "branch": eff_branch,
        }
        if existing_sha:
            put_body["sha"] = existing_sha
        put_code, put_data = _github_api_request("PUT", api_base, eff_token, put_body)
        if put_code in (200, 201) and isinstance(put_data, dict):
            commit_info = put_data.get("commit") or {}
            return {
                "ok": True,
                "localSaved": True,
                "method": "github-api",
                "repo": eff_repo,
                "branch": eff_branch,
                "path": rel_path,
                "commitSha": str(commit_info.get("sha") or ""),
                "htmlUrl": str(commit_info.get("html_url") or f"https://github.com/{eff_repo}/blob/{eff_branch}/{rel_path}"),
                "message": "已加密并推送 config/vault.enc.json 到 GitHub",
            }
        msg = (put_data.get("message") if isinstance(put_data, dict) else str(put_data)) or f"HTTP {put_code}"
        return {
            "ok": False,
            "localSaved": True,
            "method": "github-api",
            "error": f"GitHub API 推送失败 ({put_code}): {redact_secrets(msg)}",
        }

    # 2B. Local Git repo fallback (zero-PAT push when running directly in your local git clone!)
    if (STATIC_ROOT / ".git").exists() and shutil.which("git"):
        git_env = get_process_env()
        git_env["GIT_CONFIG_NOSYSTEM"] = "1"
        git_env["GCM_INTERACTIVE"] = "never"
        git_env["GIT_TERMINAL_PROMPT"] = "0"

        def _git(*gargs, timeout=25):
            return subprocess.run(
                ["git", *gargs],
                cwd=str(STATIC_ROOT),
                env=git_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=timeout,
            )

        _git("add", "--", rel_path)
        diff_res = _git("diff", "--cached", "--quiet", "--", rel_path)
        if diff_res.returncode != 0:
            c_res = _git("commit", "-m", eff_msg, "--", rel_path)
            if c_res.returncode != 0:
                return {
                    "ok": False,
                    "localSaved": True,
                    "method": "git-push",
                    "error": f"git commit 失败: {redact_secrets(decode_console_line(c_res.stdout).strip())}",
                }
        p_res = _git("push", "origin", eff_branch, timeout=45)
        if p_res.returncode != 0:
            return {
                "ok": False,
                "localSaved": True,
                "method": "git-push",
                "error": f"git push 失败: {redact_secrets(decode_console_line(p_res.stdout).strip())}",
            }
        sha_res = _git("rev-parse", "HEAD")
        commit_sha = decode_console_line(sha_res.stdout).strip() if sha_res.returncode == 0 else ""
        return {
            "ok": True,
            "localSaved": True,
            "method": "git-push",
            "repo": eff_repo,
            "branch": eff_branch,
            "path": rel_path,
            "commitSha": commit_sha,
            "htmlUrl": f"https://github.com/{eff_repo}/blob/{eff_branch}/{rel_path}",
            "message": "已通过本地 Git 自动提交并推送 config/vault.enc.json 到 GitHub",
        }

    # 2C. Saved locally only; prompt user for PAT in remote sandbox
    return {
        "ok": False,
        "localSaved": True,
        "needsToken": True,
        "method": "local-only",
        "error": "已写入本机 config/vault.enc.json；当前环境非本地 Git 仓库，请填入 GitHub Token (PAT) 即可直接推送到 GitHub（Token 可一并加密存入保险箱，以后免填）",
    }


class BridgeHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        # Compact console logging (safe when detached with no console handle)
        try:
            if sys.stderr:
                sys.stderr.write(f"[wb-server] {self.address_string()} - {format % args}\n")
                sys.stderr.flush()
        except Exception:
            pass

    def _send_cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-WB-Token")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")

    def _check_auth(self) -> bool:
        if not AUTH_TOKEN:
            return True
        provided = self.headers.get("X-WB-Token") or ""
        if not provided:
            auth = self.headers.get("Authorization") or ""
            if auth.lower().startswith("bearer "):
                provided = auth[7:].strip()
        if not provided:
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            provided = (qs.get("token") or [""])[0]
        if provided != AUTH_TOKEN:
            self._send_json(401, {"ok": False, "error": "Unauthorized: invalid or missing X-WB-Token"})
            return False
        return True

    def _send_json(self, status: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        if not raw.strip():
            return {}
        return json.loads(raw.decode("utf-8"))

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path.startswith("/api/"):
            if not self._check_auth():
                return
            try:
                self._handle_api_get(path, qs)
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if path == "/favicon.ico":
            svg = (
                b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
                b'<rect width="64" height="64" rx="14" fill="#2563eb"/>'
                b'<text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" '
                b'fill="#fff" font-family="sans-serif" font-size="28" font-weight="800">WB</text></svg>'
            )
            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "image/svg+xml")
            self.send_header("Cache-Control", "public, max-age=86400")
            self.send_header("Content-Length", str(len(svg)))
            self.end_headers()
            self.wfile.write(svg)
            return

        # Serve static frontend files from STATIC_ROOT (enables same-origin http://10.0.2.2:18999/ on MuMu!)
        self._serve_static(path)

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path.startswith("/api/"):
            if not self._check_auth():
                return
            try:
                self._handle_api_post(path, qs)
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        # Backward-compatible drop-in support for /v1/taskmanager/exec if anything calls it directly
        if path == "/v1/taskmanager/exec":
            length = int(self.headers.get("Content-Length") or "0")
            cmd_text = self.rfile.read(length).decode("utf-8", errors="replace")
            shell = (qs.get("shell") or ["ps"])[0]
            res = self._run_command_sync(cmd_text, shell=shell, cwd="", timeout_sec=180)
            self._send_json(200, {"body": res["output"], "ret": {"exit_code": res["exitCode"]}})
            return

        self._send_json(404, {"ok": False, "error": f"Unknown POST route: {path}"})

    # ── Static Frontend Hosting ──────────────────────────────────────────

    def _serve_static(self, req_path: str):
        rel = req_path.lstrip("/") or "index.html"
        target = (STATIC_ROOT / rel).resolve()
        try:
            target.relative_to(STATIC_ROOT.resolve())
        except ValueError:
            self._send_json(403, {"ok": False, "error": "Forbidden path"})
            return

        if target.is_dir():
            target = target / "index.html"

        if not target.is_file():
            self._send_json(404, {"ok": False, "error": f"Static file not found: {rel}"})
            return

        ctype, _ = mimetypes.guess_type(str(target))
        if target.suffix.lower() in (".js", ".mjs"):
            ctype = "application/javascript; charset=utf-8"
        elif target.suffix.lower() == ".css":
            ctype = "text/css; charset=utf-8"
        elif target.suffix.lower() == ".json":
            ctype = "application/json; charset=utf-8"
        elif target.suffix.lower() == ".html":
            ctype = "text/html; charset=utf-8"
        elif not ctype:
            ctype = "application/octet-stream"

        data = target.read_bytes()
        self.send_response(200)
        self._send_cors_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # ── REST GET Endpoints ───────────────────────────────────────────────

    def _handle_api_get(self, path: str, qs: dict):
        if path == "/api/health":
            home = get_sandbox_user_home()
            ign_snap = IGNITION_MANAGER.get_snapshot() if IGNITION_MANAGER else None
            caps = ["fs", "fs-archive", "fs-tail", "terminal", "processes", "apps", "apps-system", "deploy", "clipboard", "tailscale", "tailscale-ops", "ssh-tunnel", "upgrade", "vault-sync"]
            if STATE_STORE:
                caps.append("state")
            if JOB_MANAGER:
                caps.append("jobs")
            if SERVICE_MANAGER:
                caps.append("services")
            if PLUGIN_MANAGER:
                caps.append("plugins")
            if IGNITION_MANAGER:
                caps.append("ignition")
            if LOG_WATCH_MANAGER:
                caps.append("logs")
                caps.append("logs-blackbox")
            self._send_json(200, {
                "ok": True,
                "version": SERVER_VERSION,
                "webos": bool(WEBOS_RUNTIME_MOD),
                "keeperPort": KEEPER_PORT,
                "capabilities": caps,
                "ignition": {
                    "status": ign_snap["status"],
                    "running": ign_snap["running"],
                    "progressPct": ign_snap["progressPct"],
                } if ign_snap else None,
                "hostname": platform.node(),
                "username": os.environ.get("USERNAME") or os.environ.get("USER") or "",
                "home": str(home),
                "downloads": str(get_downloads_dir()),
                "cwd": os.getcwd(),
                "isAdmin": is_admin(),
                "pythonVersion": platform.python_version(),
                "pid": os.getpid(),
                "uptimeSec": int(time.time() - STARTED_AT),
                "hasStaticUi": (STATIC_ROOT / "index.html").is_file(),
                "drives": list_windows_drives(),
                "bookmarks": get_quick_bookmarks(),
            })
            return

        if path == "/api/fs/drives":
            self._send_json(200, {
                "ok": True,
                "drives": list_windows_drives(),
                "bookmarks": get_quick_bookmarks(),
            })
            return

        if path == "/api/fs/list":
            raw_path = (qs.get("path") or [str(get_downloads_dir())])[0]
            target = Path(raw_path).expanduser()
            if not target.exists():
                self._send_json(404, {"ok": False, "error": f"Path does not exist: {raw_path}"})
                return
            if not target.is_dir():
                target = target.parent

            entries = []
            try:
                with os.scandir(str(target)) as it:
                    for entry in it:
                        try:
                            st = entry.stat(follow_symlinks=False)
                            is_dir = entry.is_dir(follow_symlinks=False)
                            entries.append({
                                "name": entry.name,
                                "path": entry.path,
                                "isDir": is_dir,
                                "size": 0 if is_dir else st.st_size,
                                "mtime": int(st.st_mtime),
                                "ext": "" if is_dir else Path(entry.name).suffix.lower(),
                            })
                        except OSError:
                            entries.append({
                                "name": entry.name,
                                "path": entry.path,
                                "isDir": False,
                                "size": 0,
                                "mtime": 0,
                                "ext": "",
                                "restricted": True,
                            })
            except PermissionError as exc:
                self._send_json(403, {"ok": False, "error": f"Permission denied: {exc}"})
                return

            entries.sort(key=lambda e: (not e["isDir"], e["name"].lower()))
            parent = str(target.parent) if str(target.parent) != str(target) else ""
            self._send_json(200, {
                "ok": True,
                "path": str(target),
                "parent": parent,
                "entries": entries,
            })
            return

        if path == "/api/fs/read":
            raw_path = (qs.get("path") or [""])[0]
            max_bytes = min(int((qs.get("maxBytes") or ["2097152"])[0]), 5 * 1024 * 1024)
            target = Path(raw_path)
            if not target.is_file():
                self._send_json(404, {"ok": False, "error": f"File not found: {raw_path}"})
                return
            size = target.stat().st_size
            if size > max_bytes:
                self._send_json(413, {
                    "ok": False,
                    "error": f"File too large for inline editor ({round(size / 1048576, 2)} MB > {round(max_bytes / 1048576, 1)} MB). Use Download instead.",
                    "size": size,
                })
                return
            raw = target.read_bytes()
            # Reject obvious binary files containing NUL bytes (except UTF-16)
            if b"\x00" in raw[:4096] and not (raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff")):
                self._send_json(415, {
                    "ok": False,
                    "isBinary": True,
                    "size": size,
                    "error": "Binary file cannot be edited as plain text. Use Download or Launch instead.",
                })
                return
            content, encoding = decode_bytes_smart(raw)
            self._send_json(200, {
                "ok": True,
                "path": str(target),
                "name": target.name,
                "size": size,
                "encoding": encoding,
                "content": content,
            })
            return

        if path == "/api/fs/tail":
            raw_path = (qs.get("path") or [""])[0]
            lines_n = int((qs.get("lines") or ["120"])[0] or "120")
            q_str = (qs.get("q") or [""])[0]
            scan_kb_raw = (qs.get("scanKb") or [""])[0]
            max_b = int(scan_kb_raw) * 1024 if scan_kb_raw.isdigit() else None
            try:
                res = read_file_tail(Path(raw_path), max_lines=lines_n, max_bytes=max_b, filter_q=q_str)
                self._send_json(200, res)
            except FileNotFoundError as exc:
                self._send_json(404, {"ok": False, "error": str(exc)})
            return

        if path == "/api/fs/tail/stream":
            raw_path = (qs.get("path") or [""])[0]
            lines_n = int((qs.get("lines") or ["120"])[0] or "120")
            q_str = (qs.get("q") or [""])[0].strip().lower()
            target = Path(raw_path)
            if not target.is_file():
                self._send_json(404, {"ok": False, "error": f"File not found: {raw_path}"})
                return
            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            def emit_tail(evt: str, obj: dict):
                raw = f"event: {evt}\ndata: {json.dumps(obj, ensure_ascii=False)}\n\n".encode("utf-8")
                self.wfile.write(f"{len(raw):x}\r\n".encode("ascii") + raw + b"\r\n")
                self.wfile.flush()

            try:
                init_data = read_file_tail(target, max_lines=lines_n, filter_q=q_str)
                offset = int(init_data.get("offset") or 0)
                emit_tail("init", init_data)
                last_ping = time.time()
                while True:
                    time.sleep(0.5)
                    try:
                        if not target.is_file():
                            emit_tail("info", {"message": "文件暂时不存在，等待重建..."})
                            offset = 0
                            continue
                        sz = target.stat().st_size
                    except (PermissionError, FileNotFoundError):
                        continue
                    if sz < offset:
                        offset = 0
                        emit_tail("info", {"message": "检测到日志轮转/截断，已从头跟踪..."})
                    if sz > offset:
                        read_len = min(sz - offset, 262144)
                        try:
                            with open(str(target), "rb") as fh:
                                fh.seek(offset)
                                chunk_raw = fh.read(read_len)
                        except (PermissionError, FileNotFoundError):
                            continue
                        offset += len(chunk_raw)
                        txt, _ = decode_bytes_smart(chunk_raw)
                        if q_str:
                            matched = [ln for ln in txt.splitlines() if q_str in ln.lower()]
                            txt = "\n".join(matched) + ("\n" if matched else "")
                        if txt:
                            emit_tail("chunk", {"text": redact_secrets(txt), "offset": offset, "size": sz})
                    elif time.time() - last_ping >= 10.0:
                        last_ping = time.time()
                        ping = b": ping\n\n"
                        self.wfile.write(f"{len(ping):x}\r\n".encode("ascii") + ping + b"\r\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                try:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except OSError:
                    pass
            return

        if path == "/api/fs/download":
            raw_path = (qs.get("path") or [""])[0]
            target = Path(raw_path)
            if not target.is_file():
                self._send_json(404, {"ok": False, "error": f"File not found: {raw_path}"})
                return
            data = target.read_bytes()
            encoded_name = urllib.parse.quote(target.name)
            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{encoded_name}")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path == "/api/apps":
            quick = (qs.get("quick") or [""])[0] in ("1", "true")
            refresh = (qs.get("refresh") or [""])[0] in ("1", "true")
            if quick:
                self._send_json(200, {"ok": True, **scan_known_apps()})
            else:
                self._send_json(200, {"ok": True, **scan_system_apps(force_refresh=refresh)})
            return

        if path == "/api/processes":
            q = (qs.get("q") or [""])[0]
            self._send_json(200, {"ok": True, "processes": list_running_processes(q)})
            return

        if path == "/api/tailscale/status":
            listen_port = self.server.server_port
            self._send_json(200, get_tailscale_status(listen_port))
            return

        if path == "/api/tailscale/netcheck":
            res = tailscale_netcheck()
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/ssh/reverse-tunnel":
            self._send_json(200, get_ssh_reverse_tunnel_status())
            return

        if path == "/api/frpc/status":
            self._send_json(200, get_frpc_status())
            return

        if path == "/api/clipboard":
            self._send_json(200, {"ok": True, "text": read_host_clipboard()})
            return

        # ── Stage 2/3 WebOS Runtime GET Endpoints ──
        if path == "/api/state" and STATE_STORE:
            self._send_json(200, STATE_STORE.get())
            return

        if path == "/api/system/metrics" and WEBOS_RUNTIME_MOD:
            self._send_json(
                200,
                WEBOS_RUNTIME_MOD.get_system_metrics(
                    list_windows_drives,
                    JOB_MANAGER,
                    SERVICE_MANAGER,
                    PLUGIN_MANAGER,
                    self.server.server_port,
                    SERVER_VERSION,
                ),
            )
            return

        if path == "/api/jobs" and JOB_MANAGER:
            self._send_json(200, {"ok": True, "jobs": JOB_MANAGER.list_jobs()})
            return

        if path == "/api/jobs/stream" and JOB_MANAGER:
            job_id = (qs.get("id") or [""])[0]
            job = JOB_MANAGER.get_job(job_id)
            if not job:
                self._send_json(404, {"ok": False, "error": f"Job not found: {job_id}"})
                return
            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            def emit_job(evt: str, obj: dict):
                raw = f"event: {evt}\ndata: {json.dumps(obj, ensure_ascii=False)}\n\n".encode("utf-8")
                self.wfile.write(f"{len(raw):x}\r\n".encode("ascii") + raw + b"\r\n")
                self.wfile.flush()

            sub_q = queue.Queue()
            with job.lock:
                snapshot = "".join(job.chunks)
                already_done = job.status != "running"
                done_code = job.exit_code
                if not already_done:
                    job.subscribers.add(sub_q)
            try:
                emit_job("start", {"jobId": job.id, "title": job.title, "status": job.status})
                if snapshot:
                    emit_job("chunk", {"text": snapshot})
                if already_done:
                    emit_job("done", {"jobId": job.id, "exitCode": done_code, "ok": done_code == 0})
                else:
                    while True:
                        try:
                            kind, payload = sub_q.get(timeout=15)
                        except queue.Empty:
                            if job.status != "running":
                                emit_job("done", {"jobId": job.id, "exitCode": job.exit_code, "ok": job.exit_code == 0})
                                break
                            continue
                        if kind == "chunk":
                            emit_job("chunk", {"text": payload})
                        elif kind == "done":
                            emit_job("done", {"jobId": job.id, "exitCode": payload, "ok": payload == 0})
                            break
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                with job.lock:
                    job.subscribers.discard(sub_q)
            return

        if path == "/api/ignition/status" and IGNITION_MANAGER:
            self._send_json(200, IGNITION_MANAGER.get_snapshot())
            return

        if path == "/api/ignition/stream" and IGNITION_MANAGER:
            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            def emit_ign(evt: str, obj: dict):
                raw = f"event: {evt}\ndata: {json.dumps(obj, ensure_ascii=False)}\n\n".encode("utf-8")
                self.wfile.write(f"{len(raw):x}\r\n".encode("ascii") + raw + b"\r\n")
                self.wfile.flush()

            sub_q = IGNITION_MANAGER.subscribe()
            try:
                snap = IGNITION_MANAGER.get_snapshot()
                emit_ign("snapshot", snap)
                if not snap.get("running"):
                    emit_ign("done", snap)
                else:
                    while True:
                        try:
                            evt, payload = sub_q.get(timeout=12)
                        except queue.Empty:
                            cur = IGNITION_MANAGER.get_snapshot()
                            if not cur.get("running"):
                                emit_ign("done", cur)
                                break
                            ping = b": keepalive\n\n"
                            self.wfile.write(f"{len(ping):x}\r\n".encode("ascii") + ping + b"\r\n")
                            self.wfile.flush()
                            continue
                        emit_ign(evt, payload)
                        if evt == "done":
                            break
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                IGNITION_MANAGER.unsubscribe(sub_q)
            return

        if path == "/api/services" and SERVICE_MANAGER:
            self._send_json(200, {"ok": True, "services": SERVICE_MANAGER.list_services()})
            return

        if path == "/api/plugins" and PLUGIN_MANAGER:
            self._send_json(200, {"ok": True, "plugins": PLUGIN_MANAGER.list_plugins(), "userPluginsDir": str(PLUGIN_MANAGER.user_dir)})
            return

        if path == "/api/logs/watchlist" and LOG_WATCH_MANAGER:
            self._send_json(200, LOG_WATCH_MANAGER.get_watchlist_payload())
            return

        if path == "/api/logs/archive/status" and LOG_WATCH_MANAGER:
            self._send_json(200, LOG_WATCH_MANAGER.get_watchlist_payload())
            return

        if path == "/api/logs/stream-all" and LOG_WATCH_MANAGER:
            init_lines = max(10, min(300, int((qs.get("initLines") or ["80"])[0] or "80")))
            poll_ms = max(250, min(2000, int((qs.get("pollMs") or ["400"])[0] or "400")))
            only_enabled = (qs.get("onlyEnabled") or ["0"])[0] in ("1", "true")

            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            def emit_mux(evt: str, obj: dict):
                raw_ev = f"event: {evt}\ndata: {json.dumps(obj, ensure_ascii=False)}\n\n".encode("utf-8")
                self.wfile.write(f"{len(raw_ev):x}\r\n".encode("ascii") + raw_ev + b"\r\n")
                self.wfile.flush()

            try:
                snap = LOG_WATCH_MANAGER.get_stream_watch_targets()
                tracked_offsets = {}
                init_items = []
                saved_offsets = snap.get("offsets") or {}
                for it in snap.get("items") or []:
                    if only_enabled and not it.get("enabled", True):
                        continue
                    iid = str(it.get("id") or "")
                    p = Path(str(it.get("path") or ""))
                    if it.get("kind") == "win_event" and not p.is_file():
                        LOG_WATCH_MANAGER.refresh_win_event_snapshot(str(it.get("eventChannel") or "System"), max_events=120)
                    txt = ""
                    sz = 0
                    if p.is_file():
                        try:
                            td = read_file_tail(p, max_lines=init_lines, max_bytes=98304)
                            txt = td.get("text") or ""
                            sz = int(td.get("size") or 0)
                        except OSError:
                            pass
                    tracked_offsets[iid] = sz
                    init_items.append({
                        "id": iid,
                        "name": it.get("name") or iid,
                        "category": it.get("category") or "custom",
                        "kind": it.get("kind") or "file",
                        "eventChannel": it.get("eventChannel") or "",
                        "path": str(p),
                        "enabled": bool(it.get("enabled", True)),
                        "size": sz,
                        "offset": sz,
                        "ackedOffset": int(saved_offsets.get(iid) or 0),
                        "text": txt,
                    })

                last_ack_ver = int(snap.get("ackVersion") or 0)
                emit_mux("init", {
                    "hostname": snap.get("hostname") or platform.node(),
                    "ts": int(time.time()),
                    "ack": snap.get("lastAck"),
                    "items": init_items,
                })

                last_ping = time.time()
                last_win_refresh = time.time()
                while True:
                    time.sleep(poll_ms / 1000.0)
                    now = time.time()
                    cur_snap = LOG_WATCH_MANAGER.get_stream_watch_targets()
                    cur_ack_ver = int(cur_snap.get("ackVersion") or 0)
                    if cur_ack_ver > last_ack_ver and cur_snap.get("lastAck"):
                        last_ack_ver = cur_ack_ver
                        emit_mux("ack", cur_snap["lastAck"])

                    # Refresh Windows System/Application event snapshots periodically (every 25s) so Black Box stays fresh
                    refresh_win_now = (now - last_win_refresh) >= 25.0
                    if refresh_win_now:
                        last_win_refresh = now

                    emitted_any = False
                    for it in cur_snap.get("items") or []:
                        if only_enabled and not it.get("enabled", True):
                            continue
                        iid = str(it.get("id") or "")
                        p = Path(str(it.get("path") or ""))
                        is_win_evt = (it.get("kind") == "win_event")
                        if is_win_evt and refresh_win_now:
                            try:
                                LOG_WATCH_MANAGER.refresh_win_event_snapshot(str(it.get("eventChannel") or "System"), max_events=120)
                            except Exception:
                                pass
                        try:
                            if not p.is_file():
                                continue
                            sz = p.stat().st_size
                        except (PermissionError, FileNotFoundError, OSError):
                            continue

                        if iid not in tracked_offsets:
                            # Newly added item mid-stream
                            try:
                                td = read_file_tail(p, max_lines=init_lines, max_bytes=98304)
                                tracked_offsets[iid] = int(td.get("size") or sz)
                                emit_mux("delta", {
                                    "id": iid,
                                    "name": it.get("name") or iid,
                                    "category": it.get("category") or "custom",
                                    "kind": it.get("kind") or "file",
                                    "path": str(p),
                                    "size": sz,
                                    "offset": tracked_offsets[iid],
                                    "replace": is_win_evt,
                                    "text": td.get("text") or "",
                                })
                                emitted_any = True
                            except OSError:
                                pass
                            continue

                        prev_off = tracked_offsets[iid]
                        if is_win_evt:
                            if refresh_win_now and sz != prev_off:
                                try:
                                    td = read_file_tail(p, max_lines=init_lines, max_bytes=98304)
                                    tracked_offsets[iid] = sz
                                    emit_mux("delta", {
                                        "id": iid,
                                        "name": it.get("name") or iid,
                                        "category": it.get("category") or "custom",
                                        "kind": "win_event",
                                        "path": str(p),
                                        "size": sz,
                                        "offset": sz,
                                        "replace": True,
                                        "text": td.get("text") or "",
                                    })
                                    emitted_any = True
                                except OSError:
                                    pass
                            continue

                        if sz < prev_off:
                            prev_off = 0
                            tracked_offsets[iid] = 0
                            emit_mux("info", {"id": iid, "message": "检测到日志轮转/截断，已从头跟踪"})
                        if sz > prev_off:
                            read_len = min(sz - prev_off, 131072)
                            try:
                                with open(str(p), "rb") as fh:
                                    fh.seek(prev_off)
                                    chunk_raw = fh.read(read_len)
                            except (PermissionError, FileNotFoundError, OSError):
                                continue
                            if not chunk_raw:
                                continue
                            tracked_offsets[iid] = prev_off + len(chunk_raw)
                            txt, _ = decode_bytes_smart(chunk_raw)
                            if txt:
                                emit_mux("delta", {
                                    "id": iid,
                                    "name": it.get("name") or iid,
                                    "category": it.get("category") or "custom",
                                    "kind": "file",
                                    "path": str(p),
                                    "size": sz,
                                    "offset": tracked_offsets[iid],
                                    "replace": False,
                                    "text": redact_secrets(txt),
                                })
                                emitted_any = True

                    if (not emitted_any) and (now - last_ping >= 8.0):
                        last_ping = now
                        ping = b": ping\n\n"
                        self.wfile.write(f"{len(ping):x}\r\n".encode("ascii") + ping + b"\r\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                try:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except OSError:
                    pass
            return

        if path == "/api/logs/win-event" and LOG_WATCH_MANAGER:
            ch = (qs.get("channel") or ["System"])[0]
            cnt = int((qs.get("count") or ["160"])[0] or "160")
            res = LOG_WATCH_MANAGER.refresh_win_event_snapshot(ch, max_events=cnt)
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/logs/archive/download" and LOG_WATCH_MANAGER:
            fname = (qs.get("name") or [""])[0]
            target = LOG_WATCH_MANAGER.get_local_archive_path(fname)
            if not target:
                self._send_json(404, {"ok": False, "error": f"Archive not found: {fname}"})
                return
            data = target.read_bytes()
            encoded_name = urllib.parse.quote(target.name)
            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/gzip")
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{encoded_name}")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path.startswith("/api/ext/") and PLUGIN_MANAGER:
            ctx = build_plugin_ctx(self.server.server_port)
            res = PLUGIN_MANAGER.dispatch_get(path, qs, ctx)
            if res is not None:
                self._send_json(200 if res.get("ok", True) else 500, res)
                return

        self._send_json(404, {"ok": False, "error": f"Unknown GET endpoint: {path}"})

    # ── REST POST Endpoints ──────────────────────────────────────────────

    def _run_command_sync(self, command: str, shell: str = "ps", cwd: str = "", timeout_sec: int = 180):
        work_dir = cwd if (cwd and os.path.isdir(cwd)) else str(get_sandbox_user_home())
        args, tmp_file = build_shell_command(command, shell)
        t0 = time.monotonic()
        try:
            proc = subprocess.Popen(
                args,
                cwd=work_dir,
                env=get_process_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
            try:
                raw_out, _ = proc.communicate(timeout=max(5, int(timeout_sec)))
                exit_code = proc.returncode
            except subprocess.TimeoutExpired:
                kill_process_tree(proc)
                raw_out, _ = proc.communicate()
                exit_code = -1
                raw_out += b"\n[wb-server] Command timed out and was terminated.\n"
            output = decode_console_line(raw_out)
            return {
                "ok": exit_code == 0,
                "exitCode": exit_code,
                "durationMs": int((time.monotonic() - t0) * 1000),
                "cwd": work_dir,
                "output": output,
            }
        finally:
            try:
                os.remove(tmp_file)
            except OSError:
                pass

    def _handle_exec_stream(self, body: dict):
        command = str(body.get("command") or "")
        shell = str(body.get("shell") or "ps")
        cwd = str(body.get("cwd") or "")
        timeout_sec = int(body.get("timeoutSec") or 600)
        task_id = str(body.get("taskId") or uuid.uuid4().hex[:10])

        if not command.strip():
            self._send_json(400, {"ok": False, "error": "Empty command"})
            return

        work_dir = cwd if (cwd and os.path.isdir(cwd)) else str(get_sandbox_user_home())
        args, tmp_file = build_shell_command(command, shell)

        self.send_response(200)
        self._send_cors_headers()
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        def emit(event_name: str, data_obj: dict):
            payload_bytes = f"event: {event_name}\ndata: {json.dumps(data_obj, ensure_ascii=False)}\n\n".encode("utf-8")
            frame = f"{len(payload_bytes):x}\r\n".encode("ascii") + payload_bytes + b"\r\n"
            self.wfile.write(frame)
            self.wfile.flush()

        t0 = time.monotonic()
        proc = subprocess.Popen(
            args,
            cwd=work_dir,
            env=get_process_env(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
        )

        with ACTIVE_TASKS_LOCK:
            ACTIVE_TASKS[task_id] = {"proc": proc, "startedAt": t0, "cwd": work_dir}

        q = queue.Queue()

        def reader_thread():
            try:
                while True:
                    chunk = proc.stdout.read(2048)
                    if not chunk:
                        break
                    q.put(("chunk", decode_console_line(chunk)))
            except Exception as exc:
                q.put(("error", str(exc)))
            finally:
                q.put(("eof", None))

        rt = threading.Thread(target=reader_thread, daemon=True)
        rt.start()

        try:
            emit("start", {"taskId": task_id, "pid": proc.pid, "cwd": work_dir, "shell": shell})
            deadline = t0 + max(5, timeout_sec)
            while True:
                remaining = max(0.05, deadline - time.monotonic())
                if time.monotonic() >= deadline:
                    kill_process_tree(proc)
                    emit("chunk", {"text": "\n[wb-server] Execution timeout reached; process tree terminated.\n"})
                    break
                try:
                    kind, payload = q.get(timeout=min(0.4, remaining))
                except queue.Empty:
                    if proc.poll() is not None and not rt.is_alive():
                        break
                    continue
                if kind == "chunk":
                    emit("chunk", {"text": payload})
                elif kind == "error":
                    emit("chunk", {"text": f"\n[stream error] {payload}\n"})
                elif kind == "eof":
                    break

            exit_code = proc.wait(timeout=5)
            emit("done", {
                "taskId": task_id,
                "exitCode": exit_code,
                "ok": exit_code == 0,
                "durationMs": int((time.monotonic() - t0) * 1000),
            })
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            kill_process_tree(proc)
        finally:
            with ACTIVE_TASKS_LOCK:
                ACTIVE_TASKS.pop(task_id, None)
            try:
                os.remove(tmp_file)
            except OSError:
                pass

    def _handle_deploy_run(self, body: dict):
        """Multi-threaded software deployment pipeline (download -> install -> auto-config -> launch) with live SSE."""
        task_id = str(body.get("taskId") or f"dep_{uuid.uuid4().hex[:8]}")
        mode = str(body.get("mode") or "direct").lower()
        mirror = str(body.get("mirror") if body.get("mirror") is not None else "https://gh-proxy.com/")
        concurrency = max(1, min(8, int(body.get("concurrency") or 4)))
        global_auto_launch = bool(body.get("autoLaunch", True))
        items = body.get("items") or []
        profile = body.get("profile") or {}
        if not isinstance(items, list) or not items:
            self._send_json(400, {"ok": False, "error": "items list is required"})
            return

        self.send_response(200)
        self._send_cors_headers()
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        emit_lock = threading.Lock()

        def emit(event_name: str, data_obj: dict):
            payload_bytes = f"event: {event_name}\ndata: {json.dumps(data_obj, ensure_ascii=False)}\n\n".encode("utf-8")
            frame = f"{len(payload_bytes):x}\r\n".encode("ascii") + payload_bytes + b"\r\n"
            with emit_lock:
                self.wfile.write(frame)
                self.wfile.flush()

        q = queue.Queue()
        cancel_ev = threading.Event()
        child_procs = []
        child_lock = threading.Lock()
        t0 = time.monotonic()

        with ACTIVE_TASKS_LOCK:
            ACTIVE_TASKS[task_id] = {"proc": None, "cancel": cancel_ev, "procs": child_procs, "lock": child_lock, "startedAt": t0}

        def log(tag: str, msg: str):
            ts = time.strftime("%H:%M:%S")
            q.put(("chunk", f"[{ts}] [{tag}] {msg}\n"))

        def orchestrator():
            try:
                log("Deploy", f"开始多线程部署：{len(items)} 项 · 模式={mode} · 并发={concurrency} 线程")
                outcomes = deploy_software_items(
                    items=items,
                    profile=profile,
                    mode=mode,
                    mirror=mirror,
                    concurrency=concurrency,
                    auto_launch=global_auto_launch,
                    log_cb=log,
                    cancel_ev=cancel_ev,
                    child_procs=child_procs,
                    child_lock=child_lock,
                    listen_port=self.server.server_port,
                )
                ok_cnt = sum(1 for _, ok, _ in outcomes if ok)
                fail_cnt = len(outcomes) - ok_cnt
                elapsed = round(time.monotonic() - t0, 1)
                log("Deploy", f"=== 全部任务结束 ({elapsed}s)：成功 {ok_cnt} 项 / 失败 {fail_cnt} 项 ===")
                q.put(("done", 0 if fail_cnt == 0 else 1))
            except Exception as exc:
                log("Deploy", f"❌ 异常中止: {exc}")
                q.put(("done", 1))

        ot = threading.Thread(target=orchestrator, daemon=True)
        ot.start()

        try:
            emit("start", {"taskId": task_id, "mode": mode, "concurrency": concurrency})
            exit_code = 0
            while True:
                kind, payload = q.get()
                if kind == "chunk":
                    emit("chunk", {"text": payload})
                elif kind == "done":
                    exit_code = int(payload)
                    break
            emit("done", {
                "taskId": task_id,
                "exitCode": exit_code,
                "ok": exit_code == 0,
                "durationMs": int((time.monotonic() - t0) * 1000),
            })
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            cancel_ev.set()
        finally:
            with ACTIVE_TASKS_LOCK:
                ACTIVE_TASKS.pop(task_id, None)

    def _handle_api_post(self, path: str, qs: dict):
        if path == "/api/fs/upload-chunk":
            dir_path = str((qs.get("dir") or [str(get_downloads_dir())])[0]).strip()
            name = os.path.basename(str((qs.get("name") or [""])[0]).strip())
            offset = int((qs.get("offset") or ["0"])[0] or "0")
            done = str((qs.get("done") or ["0"])[0]).lower() in ("1", "true", "yes")
            if not name:
                self._send_json(400, {"ok": False, "error": "name is required"})
                return
            dest_dir = Path(dir_path)
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest = dest_dir / name
            tmp_dest = dest_dir / (name + ".wbpart")
            length = int(self.headers.get("Content-Length") or "0")
            mode = "wb" if offset == 0 else "r+b"
            if offset > 0 and not tmp_dest.is_file():
                mode = "wb"
            written = 0
            with open(str(tmp_dest), mode) as fh:
                if offset > 0 and mode == "r+b":
                    fh.seek(offset)
                rem = length
                while rem > 0:
                    chunk = self.rfile.read(min(65536, rem))
                    if not chunk:
                        break
                    fh.write(chunk)
                    written += len(chunk)
                    rem -= len(chunk)
            if done:
                os.replace(str(tmp_dest), str(dest))
                final_size = dest.stat().st_size if dest.is_file() else offset + written
                self._send_json(200, {"ok": True, "done": True, "path": str(dest), "size": final_size, "written": written})
            else:
                self._send_json(200, {"ok": True, "done": False, "offset": offset + written, "written": written})
            return

        if path == "/api/exec/stream":
            body = self._read_json_body()
            self._handle_exec_stream(body)
            return

        if path == "/api/deploy/run":
            body = self._read_json_body()
            self._handle_deploy_run(body)
            return

        body = self._read_json_body()

        if path == "/api/server/upgrade":
            res = trigger_self_upgrade(
                listen_port=int(body.get("port") or self.server.server_port),
                base_url=str(body.get("baseUrl") or ""),
                token=str(body.get("token") if body.get("token") is not None else AUTH_TOKEN),
            )
            self._send_json(200, res)
            return

        if path == "/api/exec":
            cmd = str(body.get("command") or "")
            if not cmd.strip():
                self._send_json(400, {"ok": False, "error": "Empty command"})
                return
            res = self._run_command_sync(
                cmd,
                shell=str(body.get("shell") or "ps"),
                cwd=str(body.get("cwd") or ""),
                timeout_sec=int(body.get("timeoutSec") or 180),
            )
            self._send_json(200, res)
            return

        if path == "/api/exec/kill":
            task_id = str(body.get("taskId") or "")
            killed = False
            with ACTIVE_TASKS_LOCK:
                item = ACTIVE_TASKS.get(task_id)
                if item:
                    if item.get("cancel"):
                        item["cancel"].set()
                        killed = True
                    procs_to_kill = []
                    if item.get("proc") is not None:
                        procs_to_kill.append(item["proc"])
                    if item.get("procs"):
                        procs_to_kill.extend(item["procs"])
                    for p in procs_to_kill:
                        if p and p.poll() is None:
                            try:
                                if os.name == "nt":
                                    subprocess.call(
                                        ["taskkill.exe", "/F", "/T", "/PID", str(p.pid)],
                                        stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL,
                                    )
                                else:
                                    p.kill()
                                killed = True
                            except OSError:
                                pass
            self._send_json(200, {"ok": True, "killed": killed, "taskId": task_id})
            return

        if path == "/api/fs/write":
            raw_path = str(body.get("path") or "").strip()
            content = str(body.get("content") if body.get("content") is not None else "")
            encoding = str(body.get("encoding") or "utf-8").lower()
            make_backup = bool(body.get("backup", False))
            if not raw_path:
                self._send_json(400, {"ok": False, "error": "path is required"})
                return
            target = Path(raw_path)
            target.parent.mkdir(parents=True, exist_ok=True)
            backup_path = ""
            if make_backup and target.is_file():
                backup_path = str(target) + ".bak-" + time.strftime("%Y%m%d-%H%M%S")
                shutil.copy2(str(target), backup_path)
            if encoding == "utf-8-bom":
                raw_bytes = b"\xef\xbb\xbf" + content.encode("utf-8")
            elif encoding == "gbk":
                raw_bytes = content.encode("gb18030", errors="replace")
            elif encoding == "utf-16":
                raw_bytes = content.encode("utf-16")
            else:
                raw_bytes = content.encode("utf-8")
            tmp_target = target.with_name(target.name + ".wbtmp")
            tmp_target.write_bytes(raw_bytes)
            os.replace(str(tmp_target), str(target))
            self._send_json(200, {
                "ok": True,
                "path": str(target),
                "size": len(raw_bytes),
                "encoding": encoding,
                "backup": backup_path,
            })
            return

        if path == "/api/fs/upload":
            dir_path = str(body.get("dir") or str(get_downloads_dir())).strip()
            name = os.path.basename(str(body.get("name") or "").strip())
            b64 = str(body.get("base64") or "")
            if not name:
                self._send_json(400, {"ok": False, "error": "name is required"})
                return
            dest_dir = Path(dir_path)
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest = dest_dir / name
            raw_bytes = base64.b64decode(b64)
            dest.write_bytes(raw_bytes)
            self._send_json(200, {"ok": True, "path": str(dest), "size": len(raw_bytes)})
            return

        if path == "/api/mcloud/upload":
            res = mcloud_upload_file(
                file_path=str(body.get("path") or ""),
                credential=str(body.get("credential") or ""),
                parent_file_id=str(body.get("parentFileId") or "/"),
            )
            self._send_json(200, res)
            return

        if path == "/api/fs/mkdir":
            raw_path = str(body.get("path") or "").strip()
            if not raw_path:
                self._send_json(400, {"ok": False, "error": "path is required"})
                return
            Path(raw_path).mkdir(parents=True, exist_ok=True)
            self._send_json(200, {"ok": True, "path": raw_path})
            return

        if path == "/api/fs/rename":
            src = str(body.get("from") or "").strip()
            dst = str(body.get("to") or "").strip()
            if not src or not dst:
                self._send_json(400, {"ok": False, "error": "from and to are required"})
                return
            os.replace(src, dst)
            self._send_json(200, {"ok": True, "from": src, "to": dst})
            return

        if path == "/api/fs/delete":
            raw_path = str(body.get("path") or "").strip()
            if not raw_path or len(raw_path) <= 3:
                self._send_json(400, {"ok": False, "error": "Refusing to delete empty or drive root path"})
                return
            target = Path(raw_path)
            if not target.exists():
                self._send_json(404, {"ok": False, "error": f"Path not found: {raw_path}"})
                return
            if target.is_dir():
                shutil.rmtree(str(target))
            else:
                target.unlink()
            self._send_json(200, {"ok": True, "deleted": raw_path})
            return

        if path == "/api/fs/compress":
            try:
                res = compress_paths(
                    raw_paths=body.get("paths") or [],
                    output_path=str(body.get("outputPath") or ""),
                    fmt=str(body.get("format") or "zip"),
                    password=str(body.get("password") or ""),
                )
                self._send_json(200, res)
            except (ValueError, FileNotFoundError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if path == "/api/fs/extract":
            try:
                res = extract_archive(
                    raw_path=str(body.get("path") or ""),
                    dest_dir=str(body.get("destDir") or ""),
                    password=str(body.get("password") or ""),
                    into_subdir=bool(body.get("intoSubdir", True)),
                )
                self._send_json(200, res)
            except (ValueError, FileNotFoundError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if path == "/api/launch":
            info = launch_program(
                target=str(body.get("path") or ""),
                args=body.get("args"),
                cwd=str(body.get("cwd") or ""),
                admin=bool(body.get("admin", False)),
            )
            self._send_json(200, {"ok": True, **info})
            return

        if path == "/api/processes/kill":
            pid = int(body.get("pid") or 0)
            if pid <= 4 or pid == os.getpid():
                self._send_json(400, {"ok": False, "error": f"Refusing to kill protected PID {pid}"})
                return
            if os.name == "nt":
                rc = subprocess.call(
                    ["taskkill.exe", "/F", "/PID", str(pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                if rc != 0:
                    self._send_json(500, {"ok": False, "error": f"taskkill failed with exit code {rc}"})
                    return
            else:
                os.kill(pid, 9)
            self._send_json(200, {"ok": True, "killedPid": pid})
            return

        if path == "/api/tailscale/firewall":
            port = int(body.get("port") or self.server.server_port)
            res = open_firewall_port(port)
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/tailscale/logout":
            res = logout_tailscale()
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/tailscale/up":
            res = tailscale_up(
                auth_key=str(body.get("authKey") or ""),
                hostname=str(body.get("hostname") or ""),
                accept_routes=bool(body.get("acceptRoutes", False)),
                accept_dns=bool(body.get("acceptDns", False)),
                use_userspace=bool(body.get("userspace", False)),
            )
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/tailscale/down":
            res = tailscale_down()
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/tailscale/ping":
            res = tailscale_ping(
                target=str(body.get("target") or ""),
                count=int(body.get("count") or 3),
            )
            self._send_json(200, res)
            return

        if path == "/api/tailscale/netcheck":
            res = tailscale_netcheck()
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/ssh/reverse-tunnel":
            res = start_ssh_reverse_tunnel(
                host=str(body.get("host") or "flyjp"),
                private_key=str(body.get("privateKey") or ""),
                public_key=str(body.get("publicKey") or ""),
                ssh_config=str(body.get("sshConfig") or ""),
                remote_webos_port=int(body.get("remoteWebosPort") if body.get("remoteWebosPort") is not None else 18999),
                remote_keeper_port=int(body.get("remoteKeeperPort") if body.get("remoteKeeperPort") is not None else 18998),
                remote_ssh_port=int(body.get("remoteSshPort") if body.get("remoteSshPort") is not None else 2222),
                local_webos_port=int(body.get("localWebosPort") if body.get("localWebosPort") is not None else self.server.server_port),
                local_keeper_port=int(body.get("localKeeperPort") if body.get("localKeeperPort") is not None else KEEPER_PORT),
                local_ssh_port=int(body.get("localSshPort") if body.get("localSshPort") is not None else 0),
                delete_key_after_connect=bool(body.get("deleteKeyAfterConnect", True)),
            )
            if LOG_WATCH_MANAGER and (body.get("privateKey") or body.get("sshConfig")):
                LOG_WATCH_MANAGER.set_runtime_ssh_key(
                    str(body.get("privateKey") or ""),
                    str(body.get("sshConfig") or ""),
                )
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/ssh/reverse-tunnel/stop":
            res = stop_ssh_reverse_tunnel()
            self._send_json(200, res)
            return

        if path == "/api/frpc/start":
            res = start_frpc(
                server_addr=str(body.get("serverAddr") or "20.89.120.152"),
                server_port=int(body.get("serverPort") if body.get("serverPort") is not None else 7000),
                token=str(body.get("token") or ""),
                local_webos_port=int(body.get("localWebosPort") if body.get("localWebosPort") is not None else self.server.server_port),
                local_keeper_port=int(body.get("localKeeperPort") if body.get("localKeeperPort") is not None else KEEPER_PORT),
                local_ssh_port=int(body.get("localSshPort") if body.get("localSshPort") is not None else 0),
                remote_webos_port=int(body.get("remoteWebosPort") if body.get("remoteWebosPort") is not None else 18999),
                remote_keeper_port=int(body.get("remoteKeeperPort") if body.get("remoteKeeperPort") is not None else 18998),
                remote_ssh_port=int(body.get("remoteSshPort") if body.get("remoteSshPort") is not None else 2222),
            )
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/frpc/stop":
            res = stop_frpc()
            self._send_json(200, res)
            return

        if path == "/api/clipboard":
            write_host_clipboard(str(body.get("text") or ""))
            self._send_json(200, {"ok": True})
            return

        if path == "/api/vault/sync-github":
            try:
                res = sync_vault_to_github(
                    vault_obj=body.get("vaultObj"),
                    github_token=str(body.get("githubToken") or ""),
                    repo=str(body.get("repo") or ""),
                    branch=str(body.get("branch") or "main"),
                    commit_message=str(body.get("commitMessage") or ""),
                )
                self._send_json(200 if res.get("ok") else (400 if res.get("needsToken") else 502), res)
            except ValueError as ve:
                self._send_json(400, {"ok": False, "error": str(ve)})
            return

        # ── Stage 2/3 WebOS Runtime POST Endpoints ──
        if path == "/api/state" and STATE_STORE:
            patch = body.get("state") if isinstance(body.get("state"), dict) else body
            if isinstance(patch, dict) and isinstance(patch.get("deployProfile"), dict) and "sshClientPrivateKey" in patch["deployProfile"]:
                patch = dict(patch)
                dp_clean = dict(patch["deployProfile"])
                dp_clean.pop("sshClientPrivateKey", None)
                patch["deployProfile"] = dp_clean
            res = STATE_STORE.save(patch, replace=bool(body.get("replace", False)))
            self._send_json(200, res)
            return

        if path == "/api/jobs/run" and JOB_MANAGER:
            cmd = str(body.get("command") or "")
            if not cmd.strip():
                self._send_json(400, {"ok": False, "error": "Empty command"})
                return
            cwd = str(body.get("cwd") or "")
            work_dir = cwd if (cwd and os.path.isdir(cwd)) else str(get_sandbox_user_home())
            job = JOB_MANAGER.start_job(
                title=str(body.get("title") or "后台持久化任务"),
                command=cmd,
                shell=str(body.get("shell") or "ps"),
                cwd=work_dir,
                env=get_process_env(),
                build_cmd_fn=build_shell_command,
                decode_fn=decode_console_line,
            )
            self._send_json(200, {"ok": True, "job": job.summary()})
            return

        if path == "/api/jobs/kill" and JOB_MANAGER:
            killed = JOB_MANAGER.kill_job(str(body.get("id") or body.get("jobId") or ""))
            self._send_json(200, {"ok": True, "killed": killed})
            return

        if path == "/api/jobs/clear" and JOB_MANAGER:
            removed = JOB_MANAGER.clear_finished()
            self._send_json(200, {"ok": True, "removed": removed})
            return

        if path == "/api/services/start" and SERVICE_MANAGER:
            svc = SERVICE_MANAGER.start_service(body, str(get_sandbox_user_home()))
            self._send_json(200, {"ok": True, "service": svc})
            return

        if path == "/api/services/stop" and SERVICE_MANAGER:
            stopped = SERVICE_MANAGER.stop_service(str(body.get("id") or ""))
            self._send_json(200, {"ok": True, "stopped": stopped})
            return

        if path == "/api/services/delete" and SERVICE_MANAGER:
            deleted = SERVICE_MANAGER.delete_service(str(body.get("id") or ""))
            self._send_json(200, {"ok": True, "deleted": deleted})
            return

        if path == "/api/ignition/start" and IGNITION_MANAGER:
            res = IGNITION_MANAGER.start(body)
            self._send_json(200, res)
            return

        if path == "/api/logs/watchlist/add" and LOG_WATCH_MANAGER:
            res = LOG_WATCH_MANAGER.add_item(body)
            self._send_json(200 if res.get("ok") else 400, res)
            return

        if path == "/api/logs/watchlist/update" and LOG_WATCH_MANAGER:
            res = LOG_WATCH_MANAGER.update_item(body)
            self._send_json(200 if res.get("ok") else 400, res)
            return

        if path == "/api/logs/watchlist/delete" and LOG_WATCH_MANAGER:
            res = LOG_WATCH_MANAGER.delete_item(str(body.get("id") or ""))
            self._send_json(200 if res.get("ok") else 404, res)
            return

        if path == "/api/logs/discover" and LOG_WATCH_MANAGER:
            res = LOG_WATCH_MANAGER.discover_logs(
                root_dir=str(body.get("rootDir") or ""),
                auto_add=bool(body.get("autoAdd", False)),
                max_items=int(body.get("maxItems") or 40),
            )
            self._send_json(200, res)
            return

        if path == "/api/logs/archive/config" and LOG_WATCH_MANAGER:
            res = LOG_WATCH_MANAGER.update_archive_config(body)
            self._send_json(200, res)
            return

        if path == "/api/logs/archive/push" and LOG_WATCH_MANAGER:
            res = LOG_WATCH_MANAGER.push_now(
                trigger="manual",
                item_ids=body.get("itemIds"),
                force_full_tail=bool(body.get("forceFullTail", False)),
                ssh_private_key=str(body.get("sshPrivateKey") or ""),
                ssh_config=str(body.get("sshConfig") or ""),
            )
            self._send_json(200 if res.get("ok") else 500, res)
            return

        if path == "/api/ignition/retry" and IGNITION_MANAGER:
            stage_id = str(body.get("stageId") or "").strip()
            res = IGNITION_MANAGER.retry(stage_id=stage_id)
            self._send_json(200 if res.get("ok") else 409, res)
            return

        if path == "/api/ignition/stop" and IGNITION_MANAGER:
            res = IGNITION_MANAGER.stop()
            self._send_json(200, res)
            return

        if path == "/api/plugins/reload" and PLUGIN_MANAGER:
            plugins = PLUGIN_MANAGER.reload()
            self._send_json(200, {"ok": True, "plugins": plugins})
            return

        if path == "/api/plugins/create" and PLUGIN_MANAGER:
            res = PLUGIN_MANAGER.create_scaffold(str(body.get("name") or "custom_ext"))
            self._send_json(200, res)
            return

        if path.startswith("/api/ext/") and PLUGIN_MANAGER:
            ctx = build_plugin_ctx(self.server.server_port)
            res = PLUGIN_MANAGER.dispatch_post(path, body, ctx)
            if res is not None:
                self._send_json(200 if res.get("ok", True) else 500, res)
                return

        self._send_json(404, {"ok": False, "error": f"Unknown POST endpoint: {path}"})


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def configure_detached_stdio(log_file: str = ""):
    """Ensure stdio streams are valid when launched detached (WMI / DETACHED_PROCESS)."""
    try:
        devnull = open(os.devnull, "r")
        sys.stdin = devnull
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
    # If started headless without a console, guard None/invalid handles
    for attr in ("stdout", "stderr"):
        stream = getattr(sys, attr, None)
        if stream is None:
            try:
                setattr(sys, attr, open(os.devnull, "w", encoding="utf-8"))
            except Exception:
                pass


def main():
    global AUTH_TOKEN, STATIC_ROOT, LISTEN_PORT
    parser = argparse.ArgumentParser(description="Web Bridge v4 Standalone Local WebOS Server")
    parser.add_argument("--host", default="0.0.0.0", help="Bind address (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=18999, help="Listen port (default: 18999)")
    parser.add_argument("--root", default="", help="Static frontend directory containing index.html")
    parser.add_argument("--token", default="", help="Optional API token (header X-WB-Token)")
    parser.add_argument("--log-file", default="", help="Write server logs to file (recommended for detached start)")
    parser.add_argument("--auto-ignite", action="store_true", help="Automatically trigger Multi-Stage Ignition Pipeline on startup")
    parser.add_argument("--ignition-file", default="", help="Optional JSON file containing ignition config & deployProfile")
    args = parser.parse_args()

    configure_detached_stdio(args.log_file)

    AUTH_TOKEN = args.token.strip()
    LISTEN_PORT = int(args.port)
    if args.root:
        STATIC_ROOT = Path(args.root).resolve()

    init_webos_runtime()
    server = ThreadingHTTPServer((args.host, args.port), BridgeHandler)

    if args.auto_ignite and IGNITION_MANAGER:
        def _auto_ignite_boot():
            time.sleep(0.45)
            req_payload = {}
            if args.ignition_file:
                try:
                    p = Path(args.ignition_file)
                    if p.is_file():
                        req_payload = json.loads(p.read_text(encoding="utf-8-sig"))
                except Exception as exc:
                    try:
                        print(f"[wb-server] ignition-file load failed: {exc}", flush=True)
                    except Exception:
                        pass
            try:
                IGNITION_MANAGER.start(req_payload)
            except Exception as exc:
                try:
                    print(f"[wb-server] auto-ignite start failed: {exc}", flush=True)
                except Exception:
                    pass

        threading.Thread(target=_auto_ignite_boot, daemon=True).start()
    try:
        print(
            f"[wb-server v{SERVER_VERSION}] Listening on http://{args.host}:{args.port} "
            f"(PC: http://127.0.0.1:{args.port} | MuMu: http://10.0.2.2:{args.port}) "
            f"| staticRoot={STATIC_ROOT} | uiReady={(STATIC_ROOT / 'index.html').is_file()}",
            flush=True,
        )
    except Exception:
        pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        try:
            print("\n[wb-server] Shutting down.", flush=True)
        except Exception:
            pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
