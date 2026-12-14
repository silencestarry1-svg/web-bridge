#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Web Bridge v4 — Modular Stage 2/3 Local WebOS Runtime (Zero third-party dependencies, Python 3.7+)

Shifts core intelligence from the browser into the local backend ("Multi-Stage Rocket" Stage 2 & 3):
  1. Server-side persistent workspace state (`~/.web-bridge/workspace-state.json`) — syncs PC, MuMu & Tailscale devices.
  2. Persistent background Job Engine (`JobManager`) — long-running jobs survive tab refresh/close with live SSE re-attach.
  3. Managed Local Services supervisor (`ServiceManager`) — start/stop/monitor persistent local daemons & dev servers.
  4. Dynamic Stage 3 Python Plugin loader (`PluginManager`) — hot-reloads `server/plugins/*.py` & `~/.web-bridge/plugins/*.py`.
  5. Instant Win32 System Telemetry (`get_system_metrics`) — RAM, Disk, Uptime, CPU, Drives, Rocket Stage status.
"""

import ctypes
import importlib.util
import json
import os
import platform
import queue
import re
import shutil
import socket
import subprocess
import threading
import time
import uuid
from pathlib import Path

RUNTIME_VERSION = "4.2.0"

_SECRET_RE = [
    (re.compile(r"tskey-(?:auth|api|client)-[A-Za-z0-9_-]{8,}", re.IGNORECASE), "tskey-***REDACTED***"),
    (re.compile(r"(-Token\s+['\"]?)([^'\"\s]+)(['\"]?)", re.IGNORECASE), r"\1***REDACTED***\3"),
    (re.compile(r"(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})", re.IGNORECASE), r"\1***REDACTED***"),
]


def _redact(text: str) -> str:
    for pat, repl in _SECRET_RE:
        text = pat.sub(repl, text)
    return text


def get_data_dir(user_home: Path) -> Path:
    d = user_home / ".web-bridge"
    d.mkdir(parents=True, exist_ok=True)
    return d


# ── 1. Server-Side Persistent Workspace State ──────────────────────────────

class WorkspaceStateStore:
    def __init__(self, data_dir: Path):
        self.path = data_dir / "workspace-state.json"
        self.lock = threading.Lock()
        self._state = {}
        self._updated_at = 0
        self._load()

    def _load(self):
        if self.path.is_file():
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    self._state = raw.get("state") if isinstance(raw.get("state"), dict) else {}
                    self._updated_at = int(raw.get("updatedAt") or 0)
            except Exception:
                self._state = {}
                self._updated_at = 0

    def get(self) -> dict:
        with self.lock:
            return {
                "ok": True,
                "state": dict(self._state),
                "updatedAt": self._updated_at,
                "path": str(self.path),
            }

    def save(self, patch: dict, replace: bool = False) -> dict:
        if not isinstance(patch, dict):
            raise ValueError("state patch must be a JSON object")
        with self.lock:
            if replace:
                self._state = dict(patch)
            else:
                for k, v in patch.items():
                    if isinstance(v, dict) and isinstance(self._state.get(k), dict) and k in ("deployProfile", "softwareOverrides", "ignitionConfig"):
                        merged = dict(self._state[k])
                        merged.update(v)
                        self._state[k] = merged
                    else:
                        self._state[k] = v
            self._updated_at = int(time.time() * 1000)
            payload = {"version": RUNTIME_VERSION, "updatedAt": self._updated_at, "state": self._state}
            tmp = self.path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(str(tmp), str(self.path))
            return {
                "ok": True,
                "state": dict(self._state),
                "updatedAt": self._updated_at,
                "path": str(self.path),
            }


# ── 2. Persistent Background Job Engine (Survives Browser Refresh!) ────────

class PersistentJob:
    def __init__(self, job_id: str, title: str, command: str, shell: str, cwd: str, log_path: Path):
        self.id = job_id
        self.title = title
        self.command = command
        self.shell = shell
        self.cwd = cwd
        self.log_path = log_path
        self.status = "running"  # running | done | failed | cancelled
        self.pid = None
        self.exit_code = None
        self.started_at = time.time()
        self.finished_at = None
        self.proc = None
        self.lock = threading.Lock()
        self.chunks = []
        self.total_chars = 0
        self.subscribers = set()  # set of queue.Queue

    def append_text(self, text: str):
        if not text:
            return
        text = _redact(text)
        with self.lock:
            self.chunks.append(text)
            self.total_chars += len(text)
            # Keep memory bounded (~2 MB per job); full text is on disk
            while self.total_chars > 2_000_000 and len(self.chunks) > 1:
                removed = self.chunks.pop(0)
                self.total_chars -= len(removed)
            subs = list(self.subscribers)
        try:
            with open(str(self.log_path), "a", encoding="utf-8", errors="replace") as fh:
                fh.write(text)
        except OSError:
            pass
        for q in subs:
            try:
                q.put_nowait(("chunk", text))
            except Exception:
                pass

    def finish(self, exit_code: int, cancelled: bool = False):
        with self.lock:
            self.exit_code = exit_code
            self.finished_at = time.time()
            if cancelled:
                self.status = "cancelled"
            else:
                self.status = "done" if exit_code == 0 else "failed"
            subs = list(self.subscribers)
        for q in subs:
            try:
                q.put_nowait(("done", exit_code))
            except Exception:
                pass

    def full_output(self) -> str:
        with self.lock:
            return "".join(self.chunks)

    def summary(self) -> dict:
        with self.lock:
            now = self.finished_at or time.time()
            full = "".join(self.chunks)
            tail = full[-400:] if len(full) > 400 else full
            return {
                "id": self.id,
                "title": self.title,
                "command": self.command[:240],
                "shell": self.shell,
                "cwd": self.cwd,
                "status": self.status,
                "pid": self.pid,
                "exitCode": self.exit_code,
                "startedAt": int(self.started_at * 1000),
                "finishedAt": int(self.finished_at * 1000) if self.finished_at else None,
                "durationMs": int((now - self.started_at) * 1000),
                "outputChars": self.total_chars,
                "tail": tail,
            }


class PersistentJobManager:
    def __init__(self, data_dir: Path):
        self.logs_dir = data_dir / "jobs"
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.jobs = {}  # job_id -> PersistentJob
        self.order = []  # newest first

    def list_jobs(self) -> list:
        with self.lock:
            return [self.jobs[jid].summary() for jid in self.order if jid in self.jobs]

    def get_job(self, job_id: str):
        with self.lock:
            return self.jobs.get(job_id)

    def start_job(self, title: str, command: str, shell: str, cwd: str, env: dict, build_cmd_fn, decode_fn) -> PersistentJob:
        job_id = "job_" + time.strftime("%H%M%S") + "_" + uuid.uuid4().hex[:5]
        log_path = self.logs_dir / f"{job_id}.log"
        job = PersistentJob(job_id, title or "后台任务", command, shell or "ps", cwd, log_path)

        with self.lock:
            self.jobs[job_id] = job
            self.order.insert(0, job_id)
            while len(self.order) > 40:
                old_id = self.order.pop()
                old = self.jobs.get(old_id)
                if old and old.status != "running":
                    self.jobs.pop(old_id, None)

        def runner():
            args, tmp_file = build_cmd_fn(command, shell or "ps")
            try:
                proc = subprocess.Popen(
                    args,
                    cwd=cwd,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    bufsize=0,
                )
                job.proc = proc
                job.pid = proc.pid
                while True:
                    chunk = proc.stdout.read(2048)
                    if not chunk:
                        break
                    job.append_text(decode_fn(chunk))
                rc = proc.wait()
                job.finish(rc, cancelled=(job.status == "cancelled"))
            except Exception as exc:
                job.append_text(f"\n[job error] {exc}\n")
                job.finish(1, cancelled=(job.status == "cancelled"))
            finally:
                try:
                    os.remove(tmp_file)
                except OSError:
                    pass

        threading.Thread(target=runner, daemon=True).start()
        return job

    def kill_job(self, job_id: str) -> bool:
        job = self.get_job(job_id)
        if not job or job.status != "running":
            return False
        job.status = "cancelled"
        if job.proc and job.proc.poll() is None:
            try:
                if os.name == "nt":
                    subprocess.call(
                        ["taskkill.exe", "/F", "/T", "/PID", str(job.proc.pid)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                else:
                    job.proc.kill()
                return True
            except OSError:
                pass
        return False

    def clear_finished(self) -> int:
        removed = 0
        with self.lock:
            keep = []
            for jid in self.order:
                j = self.jobs.get(jid)
                if j and j.status == "running":
                    keep.append(jid)
                else:
                    self.jobs.pop(jid, None)
                    removed += 1
            self.order = keep
        return removed


# ── 3. Stage 3 Managed Local Services Supervisor ───────────────────────────

class ManagedServiceManager:
    def __init__(self, data_dir: Path, get_env_fn):
        self.data_dir = data_dir
        self.logs_dir = data_dir / "services"
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        self.cfg_path = data_dir / "services.json"
        self.get_env_fn = get_env_fn
        self.lock = threading.Lock()
        self.services = {}  # id -> {id, name, command, cwd, port, url, pid, startedAt}
        self._procs = {}    # id -> subprocess.Popen
        self._load()

    def _load(self):
        if self.cfg_path.is_file():
            try:
                items = json.loads(self.cfg_path.read_text(encoding="utf-8"))
                if isinstance(items, list):
                    for it in items:
                        if isinstance(it, dict) and it.get("id"):
                            self.services[it["id"]] = it
            except Exception:
                pass

    def _save(self):
        data = list(self.services.values())
        tmp = self.cfg_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(self.cfg_path))

    def _is_pid_alive(self, pid) -> bool:
        if not pid or int(pid) <= 4:
            return False
        if os.name == "nt":
            try:
                out = subprocess.check_output(
                    ["tasklist.exe", "/FI", f"PID eq {int(pid)}", "/NH"],
                    stderr=subprocess.DEVNULL,
                    timeout=3,
                ).decode("gb18030", errors="ignore")
                return str(int(pid)) in out
            except Exception:
                return False
        try:
            os.kill(int(pid), 0)
            return True
        except OSError:
            return False

    def list_services(self) -> list:
        with self.lock:
            out = []
            for sid, svc in self.services.items():
                proc = self._procs.get(sid)
                running = False
                if proc is not None and proc.poll() is None:
                    running = True
                elif svc.get("pid"):
                    running = self._is_pid_alive(svc.get("pid"))
                log_file = self.logs_dir / f"{sid}.log"
                log_tail = ""
                if log_file.is_file():
                    try:
                        txt = log_file.read_text(encoding="utf-8", errors="replace")
                        log_tail = txt[-1200:] if len(txt) > 1200 else txt
                    except OSError:
                        pass
                out.append({
                    **svc,
                    "running": running,
                    "logFile": str(log_file),
                    "logTail": log_tail,
                })
            return out

    def start_service(self, spec: dict, default_cwd: str) -> dict:
        name = str(spec.get("name") or "").strip()
        command = str(spec.get("command") or "").strip()
        if not name or not command:
            raise ValueError("name and command are required")
        sid = str(spec.get("id") or ("svc_" + uuid.uuid4().hex[:6])).strip()
        cwd = str(spec.get("cwd") or "").strip()
        if not cwd or not os.path.isdir(cwd):
            cwd = default_cwd
        port = int(spec.get("port") or 0)
        url = str(spec.get("url") or (f"http://127.0.0.1:{port}/" if port > 0 else "")).strip()

        # Stop existing if already running
        self.stop_service(sid)

        log_file = self.logs_dir / f"{sid}.log"
        fh = open(str(log_file), "w", encoding="utf-8", errors="replace")
        fh.write(f"[webos-service] starting '{name}' in {cwd}: {command}\n")
        fh.flush()

        flags = 0
        if os.name == "nt":
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)

        proc = subprocess.Popen(
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
            cwd=cwd,
            env=self.get_env_fn(),
            stdin=subprocess.DEVNULL,
            stdout=fh,
            stderr=subprocess.STDOUT,
            creationflags=flags,
        )

        record = {
            "id": sid,
            "name": name,
            "command": command,
            "cwd": cwd,
            "port": port,
            "url": url,
            "pid": proc.pid,
            "startedAt": int(time.time() * 1000),
        }
        with self.lock:
            self.services[sid] = record
            self._procs[sid] = proc
            self._save()
        return {**record, "running": True, "logFile": str(log_file)}

    def stop_service(self, sid: str) -> bool:
        with self.lock:
            svc = self.services.get(sid)
            proc = self._procs.pop(sid, None)
        pid = proc.pid if (proc and proc.poll() is None) else (svc.get("pid") if svc else None)
        stopped = False
        if pid and int(pid) > 4:
            try:
                if os.name == "nt":
                    subprocess.call(
                        ["taskkill.exe", "/F", "/T", "/PID", str(int(pid))],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                else:
                    os.kill(int(pid), 9)
                stopped = True
            except OSError:
                pass
        if svc:
            with self.lock:
                svc["pid"] = None
                self._save()
        return stopped

    def delete_service(self, sid: str) -> bool:
        self.stop_service(sid)
        with self.lock:
            existed = sid in self.services
            self.services.pop(sid, None)
            self._save()
        return existed


# ── 4. Stage 3 Dynamic Python Plugin Loader ────────────────────────────────

class PluginManager:
    def __init__(self, builtin_plugins_dir: Path, user_plugins_dir: Path):
        self.builtin_dir = builtin_plugins_dir
        self.user_dir = user_plugins_dir
        self.user_dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.plugins = {}     # plugin_id -> {meta, module, path, source, error}
        self.get_routes = {}  # "/api/ext/..." -> (plugin_id, fn)
        self.post_routes = {} # "/api/ext/..." -> (plugin_id, fn)
        self.reload()

    def reload(self) -> list:
        new_plugins = {}
        new_get = {}
        new_post = {}

        dirs = [("builtin", self.builtin_dir), ("user", self.user_dir)]
        for source, d in dirs:
            if not d.is_dir():
                continue
            for py_file in sorted(d.glob("*.py")):
                if py_file.name.startswith("_"):
                    continue
                mod_name = f"wb_plugin_{source}_{py_file.stem}_{int(time.time() * 1000)}"
                try:
                    spec = importlib.util.spec_from_file_location(mod_name, str(py_file))
                    mod = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(mod)
                    meta = getattr(mod, "PLUGIN_META", {}) or {}
                    pid = str(meta.get("id") or py_file.stem)
                    info = {
                        "id": pid,
                        "name": str(meta.get("name") or pid),
                        "version": str(meta.get("version") or "1.0.0"),
                        "description": str(meta.get("description") or ""),
                        "routes": meta.get("routes") or [],
                        "path": str(py_file),
                        "source": source,
                        "ok": True,
                        "error": "",
                    }
                    new_plugins[pid] = {"meta": info, "module": mod}
                    for r in info["routes"]:
                        r_path = str(r.get("path") or "")
                        r_method = str(r.get("method") or "GET").upper()
                        if not r_path.startswith("/api/ext/"):
                            continue
                        if r_method == "GET" and hasattr(mod, "handle_get"):
                            new_get[r_path] = (pid, mod.handle_get)
                        elif r_method == "POST" and hasattr(mod, "handle_post"):
                            new_post[r_path] = (pid, mod.handle_post)
                except Exception as exc:
                    pid = py_file.stem
                    new_plugins[pid] = {
                        "meta": {
                            "id": pid,
                            "name": pid,
                            "version": "-",
                            "description": "",
                            "routes": [],
                            "path": str(py_file),
                            "source": source,
                            "ok": False,
                            "error": str(exc),
                        },
                        "module": None,
                    }

        with self.lock:
            self.plugins = new_plugins
            self.get_routes = new_get
            self.post_routes = new_post
        return self.list_plugins()

    def list_plugins(self) -> list:
        with self.lock:
            return [v["meta"] for v in self.plugins.values()]

    def dispatch_get(self, path: str, qs: dict, ctx: dict):
        with self.lock:
            entry = self.get_routes.get(path)
        if not entry:
            return None
        _, fn = entry
        return fn(path, qs, ctx)

    def dispatch_post(self, path: str, body: dict, ctx: dict):
        with self.lock:
            entry = self.post_routes.get(path)
        if not entry:
            return None
        _, fn = entry
        return fn(path, body, ctx)

    def create_scaffold(self, raw_name: str) -> dict:
        safe = "".join(ch for ch in str(raw_name or "custom_ext").lower() if ch.isalnum() or ch == "_").strip("_") or "custom_ext"
        target = self.user_dir / f"{safe}.py"
        if not target.exists():
            code = f'''# -*- coding: utf-8 -*-
"""Custom WebOS Stage 3 Plugin: {safe}"""

PLUGIN_META = {{
    "id": "{safe}",
    "name": "{safe}",
    "version": "1.0.0",
    "description": "自定义后端插件示例（修改后在 WebOS 点击「热重载插件」即刻生效）",
    "routes": [
        {{"method": "GET", "path": "/api/ext/{safe}", "label": "运行 {safe}"}}
    ],
}}


def handle_get(path, qs, ctx):
    return {{
        "ok": True,
        "plugin": "{safe}",
        "message": "Hello from Stage 3 WebOS plugin!",
        "cwd": ctx.get("home", ""),
    }}
'''
            target.write_text(code, encoding="utf-8")
        self.reload()
        return {"ok": True, "id": safe, "path": str(target)}


# ── 5. Instant System Telemetry & Multi-Stage Rocket Status ────────────────

def _get_windows_memory() -> dict:
    if os.name != "nt":
        return {"totalGb": 0, "usedGb": 0, "freeGb": 0, "percent": 0}
    try:
        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]
        stat = MEMORYSTATUSEX()
        stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat))
        total = stat.ullTotalPhys / (1024 ** 3)
        avail = stat.ullAvailPhys / (1024 ** 3)
        used = max(0.0, total - avail)
        return {
            "totalGb": round(total, 1),
            "usedGb": round(used, 1),
            "freeGb": round(avail, 1),
            "percent": int(stat.dwMemoryLoad),
        }
    except Exception:
        return {"totalGb": 0, "usedGb": 0, "freeGb": 0, "percent": 0}


def _get_uptime_sec() -> int:
    if os.name == "nt":
        try:
            ctypes.windll.kernel32.GetTickCount64.restype = ctypes.c_ulonglong
            return int(ctypes.windll.kernel32.GetTickCount64() // 1000)
        except Exception:
            pass
    return 0


def get_system_metrics(drives_fn, jobs_mgr: PersistentJobManager, svc_mgr: ManagedServiceManager, plugin_mgr: PluginManager, listen_port: int, server_version: str) -> dict:
    mem = _get_windows_memory()
    drives = drives_fn()
    jobs = jobs_mgr.list_jobs()
    running_jobs = sum(1 for j in jobs if j.get("status") == "running")
    services = svc_mgr.list_services()
    running_svcs = sum(1 for s in services if s.get("running"))
    plugins = plugin_mgr.list_plugins()
    ok_plugins = sum(1 for p in plugins if p.get("ok"))

    local_ips = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and ip != "127.0.0.1" and ip not in local_ips:
                local_ips.append(ip)
    except Exception:
        pass

    return {
        "ok": True,
        "runtimeVersion": RUNTIME_VERSION,
        "serverVersion": server_version,
        "hostname": platform.node(),
        "os": f"{platform.system()} {platform.release()}",
        "cpuCount": os.cpu_count() or 1,
        "memory": mem,
        "uptimeSec": _get_uptime_sec(),
        "drives": drives,
        "localIps": local_ips,
        "listenPort": listen_port,
        "counts": {
            "jobsTotal": len(jobs),
            "jobsRunning": running_jobs,
            "servicesTotal": len(services),
            "servicesRunning": running_svcs,
            "pluginsLoaded": ok_plugins,
        },
        "rocketStages": [
            {"stage": 0, "name": "浏览器助推壳", "status": "ready", "detail": "单浏览器入口 + 离线前端 + 59997 救援"},
            {"stage": 1, "name": "迷你引导器", "status": "ready", "detail": "WMI 脱离进程树，秒级拉起本地内核"},
            {"stage": 2, "name": "本地 WebOS 内核", "status": "active", "detail": f"v{server_version} 同源服务 · 状态同步 · 后台任务 · 多线程装机"},
            {
                "stage": 3,
                "name": "可扩展本地运行时",
                "status": "active" if (ok_plugins > 0 or running_svcs > 0) else "standby",
                "detail": f"已加载 {ok_plugins} 个热插拔插件 · {running_svcs} 个托管常驻服务",
            },
        ],
    }
