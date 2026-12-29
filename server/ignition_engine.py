#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Web Bridge v4.1 — Autonomous Multi-Stage Ignition Orchestrator (Zero dependencies, Python 3.7+)

Drives the full sandbox bootstrap lifecycle automatically on the local WebOS backend so the user
only has to open the fixed URL + click once (or paste the Mini Ignition Command once):
  Wave 1 (kernel)    : Local wb.ps1 CLI sync, firewall rule, custom env vars
  Wave 2 (parallel)  :
    - tailscale      : Idempotent Tailscale install (MSI lock-safe) + service + up + AuthURL capture
    - sshd           : Idempotent OpenSSH Server setup + dual authorized_keys + ~/.ssh/config
    - software       : Multi-threaded Software Fleet download + install + post-config + launch
  Wave 3 (webos)     : Stage 3 plugin reload, auto-start services, optional Sandbox Check, Doctor summary

Survives browser refreshes, origin switches (CDN -> 127.0.0.1:18999), and multi-device reconnects.
"""

import base64
import concurrent.futures
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.request
import uuid
import zipfile
from pathlib import Path

DEFAULT_IGNITION_CONFIG = {
    "enableKernel": True,
    "enableTailscale": False,
    "tailscaleMode": "userspace",  # userspace (zero Wintun/service) | auto | service
    "enableSshd": True,
    "enableReverseTunnel": False,
    "enableSoftware": True,
    "enableWebos": True,
    "exposeTailscaleServe": False,
    "runSandboxCheck": False,
    "softwareIds": ["wezterm", "neovim"],
    "softwareMode": "scoop",
    "softwareMirror": "https://gh-proxy.com/",
    "softwareConcurrency": 4,
    "softwareAutoLaunch": True,
    "autoStartServices": [],
    "force": False,
}

STAGE_DEFS = [
    ("kernel", "Stage 1 · 内核与 CLI 就绪", "同步 wb.ps1、放行防火墙并注入环境变量"),
    ("software", "Stage 2 · Scoop 镜像与软件装机", "统一通过 Scoop 国内镜像初始化环境、安装所选软件并写入环境配置"),
    ("sshd", "Stage 3 · SSHD 与公钥授权", "在 Scoop 环境就绪后启用 OpenSSH 服务、开 22 端口并写入公钥与 config"),
    ("webos", "Stage 4 · 扩展插件与稳态体检", "热加载插件、拉起托管服务并输出全栈就绪报告"),
]

AUTH_URL_RE = re.compile(r"https://login\.tailscale\.com/[^\s\"'<>]+", re.IGNORECASE)


class IgnitionOrchestrator:
    def __init__(self, data_dir: Path, static_root: Path, hooks: dict):
        self.data_dir = data_dir
        self.static_root = static_root
        self.hooks = hooks
        self.profile_path = data_dir / "ignition-profile.json"
        self.state_path = data_dir / "ignition-state.json"
        self.log_path = data_dir / "ignition.log"

        self.lock = threading.Lock()
        self.subscribers = set()  # set of queue.Queue
        self.cancel_ev = threading.Event()
        self.child_procs = []
        self.child_lock = threading.Lock()
        self._thread = None

        self.run_id = ""
        self.status = "idle"  # idle | running | done | partial | action_required | failed | cancelled
        self.started_at = None
        self.finished_at = None
        self.config = dict(DEFAULT_IGNITION_CONFIG)
        self.deploy_profile = {}
        self.stages = self._make_fresh_stages()
        self.summary = {}
        self.log_lines = []

        self._load_saved_profile()
        self._load_saved_state()

    def _make_fresh_stages(self) -> list:
        out = []
        for sid, title, desc in STAGE_DEFS:
            out.append({
                "id": sid,
                "title": title,
                "description": desc,
                "status": "pending",  # pending | running | done | skipped | action_required | partial | failed | cancelled
                "detail": "待命",
                "startedAt": None,
                "finishedAt": None,
                "durationMs": 0,
                "meta": {},
            })
        return out

    def _load_saved_profile(self):
        if self.profile_path.is_file():
            try:
                raw = json.loads(self.profile_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    cfg = raw.get("config") if isinstance(raw.get("config"), dict) else raw
                    merged = dict(DEFAULT_IGNITION_CONFIG)
                    for k in DEFAULT_IGNITION_CONFIG:
                        if k in cfg:
                            merged[k] = cfg[k]
                    self.config = merged
                    if isinstance(raw.get("deployProfile"), dict):
                        self.deploy_profile = dict(raw["deployProfile"])
            except Exception:
                pass

    def _save_profile(self, cfg: dict, deploy_profile: dict):
        try:
            # Never persist raw outbound SSH private key, mcloudCookie, or frpToken to disk!
            safe_dp = {
                k: v
                for k, v in (deploy_profile or {}).items()
                if k not in ("sshClientPrivateKey", "mcloudCookie", "frpToken")
            }
            payload = {
                "updatedAt": int(time.time() * 1000),
                "config": cfg,
                "deployProfile": safe_dp,
            }
            tmp = self.profile_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(str(tmp), str(self.profile_path))
        except OSError:
            pass

    def _load_saved_state(self):
        if self.state_path.is_file():
            try:
                raw = json.loads(self.state_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and raw.get("runId"):
                    # If server restarted mid-run, mark stale running stages as cancelled
                    st = str(raw.get("status") or "idle")
                    if st == "running":
                        st = "cancelled"
                    self.run_id = str(raw.get("runId") or "")
                    self.status = st
                    self.started_at = raw.get("startedAt")
                    self.finished_at = raw.get("finishedAt")
                    if isinstance(raw.get("stages"), list) and len(raw["stages"]) == len(STAGE_DEFS):
                        self.stages = raw["stages"]
                        for s in self.stages:
                            if s.get("status") == "running":
                                s["status"] = "cancelled"
                                s["detail"] = "服务重启中断（可一键重试）"
                    if isinstance(raw.get("summary"), dict):
                        self.summary = raw["summary"]
            except Exception:
                pass
        if self.log_path.is_file():
            try:
                txt = self.log_path.read_text(encoding="utf-8", errors="replace")
                lines = txt.splitlines()
                self.log_lines = lines[-350:]
            except OSError:
                pass

    def _persist_state_locked(self):
        try:
            payload = {
                "runId": self.run_id,
                "status": self.status,
                "startedAt": self.started_at,
                "finishedAt": self.finished_at,
                "stages": self.stages,
                "summary": self.summary,
            }
            tmp = self.state_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(str(tmp), str(self.state_path))
        except OSError:
            pass

    def _broadcast(self, event_name: str, data_obj: dict):
        with self.lock:
            subs = list(self.subscribers)
        for q in subs:
            try:
                q.put_nowait((event_name, data_obj))
            except Exception:
                pass

    def _log(self, tag: str, msg: str):
        if msg is None:
            return
        ts = time.strftime("%H:%M:%S")
        redactor = self.hooks.get("redact_secrets")
        raw_text = redactor(str(msg)) if callable(redactor) else str(msg)
        text = raw_text.rstrip("\r\n")
        if not text:
            return
        lines_to_emit = []
        for ln in text.splitlines():
            line = f"[{ts}] [{tag}] {ln}"
            lines_to_emit.append(line)
        with self.lock:
            self.log_lines.extend(lines_to_emit)
            if len(self.log_lines) > 500:
                self.log_lines = self.log_lines[-500:]
        try:
            with open(str(self.log_path), "a", encoding="utf-8", errors="replace") as fh:
                fh.write("\n".join(lines_to_emit) + "\n")
        except OSError:
            pass
        self._broadcast("log", {"text": "\n".join(lines_to_emit) + "\n"})

    def _update_stage(self, stage_id: str, **patch):
        with self.lock:
            target = None
            for s in self.stages:
                if s["id"] == stage_id:
                    target = s
                    break
            if not target:
                return
            for k, v in patch.items():
                if k == "meta" and isinstance(v, dict):
                    merged = dict(target.get("meta") or {})
                    merged.update(v)
                    target["meta"] = merged
                else:
                    target[k] = v
            if target.get("startedAt") and target.get("finishedAt"):
                target["durationMs"] = max(0, int(target["finishedAt"] - target["startedAt"]))
            self._persist_state_locked()
            snap = self._snapshot_locked()
        self._broadcast("stage", {"stageId": stage_id, "snapshot": snap})

    def _compute_progress_locked(self) -> int:
        if not self.stages:
            return 0
        done_states = {"done", "skipped", "blocked", "action_required", "partial", "failed", "cancelled"}
        score = 0.0
        for s in self.stages:
            st = s.get("status")
            if st in done_states:
                score += 1.0
            elif st == "running":
                score += 0.4
        return int(round((score / len(self.stages)) * 100))

    def _snapshot_locked(self) -> dict:
        now_ms = int(time.time() * 1000)
        dur = 0
        if self.started_at:
            end = self.finished_at or now_ms
            dur = max(0, int(end - self.started_at))
        return {
            "ok": True,
            "runId": self.run_id,
            "status": self.status,
            "running": self.status == "running",
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "durationMs": dur,
            "progressPct": self._compute_progress_locked(),
            "config": dict(self.config),
            "stages": [dict(s) for s in self.stages],
            "summary": dict(self.summary),
            "logTail": "\n".join(self.log_lines[-160:]),
            "profilePath": str(self.profile_path),
            "logPath": str(self.log_path),
        }

    def get_snapshot(self) -> dict:
        with self.lock:
            return self._snapshot_locked()

    def subscribe(self) -> queue.Queue:
        q = queue.Queue()
        with self.lock:
            self.subscribers.add(q)
        return q

    def unsubscribe(self, q: queue.Queue):
        with self.lock:
            self.subscribers.discard(q)

    def _resolve_effective_inputs(self, req_body: dict = None) -> tuple:
        req = req_body if isinstance(req_body, dict) else {}
        cfg = dict(DEFAULT_IGNITION_CONFIG)
        cfg.update(self.config)

        # Pull latest workspace-state defaults if available
        state_store = self.hooks.get("state_store")
        ws_state = {}
        if state_store:
            try:
                ws_state = state_store.get().get("state") or {}
            except Exception:
                ws_state = {}

        deploy_profile = {}
        if isinstance(ws_state.get("deployProfile"), dict):
            deploy_profile.update(ws_state["deployProfile"])
        if isinstance(self.deploy_profile, dict):
            deploy_profile.update(self.deploy_profile)
        if isinstance(req.get("deployProfile"), dict):
            deploy_profile.update(req["deployProfile"])

        # Pull saved software preferences from workspace-state if not overridden
        if isinstance(ws_state.get("ignitionConfig"), dict):
            for k in DEFAULT_IGNITION_CONFIG:
                if k in ws_state["ignitionConfig"]:
                    cfg[k] = ws_state["ignitionConfig"][k]
        if isinstance(ws_state.get("selectedSoftwareIds"), list) and "softwareIds" not in req and "config" not in req:
            cfg["softwareIds"] = list(ws_state["selectedSoftwareIds"])
        if ws_state.get("softwareInstallMode") and "softwareMode" not in req:
            cfg["softwareMode"] = ws_state["softwareInstallMode"]
        if ws_state.get("softwareMirror") is not None and "softwareMirror" not in req:
            cfg["softwareMirror"] = ws_state["softwareMirror"]
        if ws_state.get("softwareConcurrency") and "softwareConcurrency" not in req:
            cfg["softwareConcurrency"] = int(ws_state["softwareConcurrency"])
        if ws_state.get("softwareAutoLaunch") is not None and "softwareAutoLaunch" not in req:
            cfg["softwareAutoLaunch"] = bool(ws_state["softwareAutoLaunch"])

        # Explicit request config takes highest priority
        req_cfg = req.get("config") if isinstance(req.get("config"), dict) else {}
        for k in DEFAULT_IGNITION_CONFIG:
            if k in req_cfg:
                cfg[k] = req_cfg[k]
            elif k in req:
                cfg[k] = req[k]

        custom_software = req.get("customSoftware")
        if not isinstance(custom_software, list):
            custom_software = ws_state.get("customSoftware") if isinstance(ws_state.get("customSoftware"), list) else []

        software_overrides = req.get("softwareOverrides")
        if not isinstance(software_overrides, dict):
            software_overrides = ws_state.get("softwareOverrides") if isinstance(ws_state.get("softwareOverrides"), dict) else {}

        return cfg, deploy_profile, custom_software, software_overrides

    def _run_ps_prelude(self, ps_body: str, tag: str, timeout_sec: int = 600) -> str:
        if self.cancel_ev.is_set():
            raise RuntimeError("cancelled")
        prelude_path = self.static_root / "templates" / "prelude.ps1"
        prelude_load = (
            f". '{str(prelude_path).replace(chr(39), chr(39)*2)}'\r\n"
            if prelude_path.is_file()
            else ""
        )
        build_cmd = self.hooks["build_shell_command"]
        get_env = self.hooks["get_process_env"]
        get_home = self.hooks["get_sandbox_user_home"]
        decode_line = self.hooks["decode_console_line"]

        args, tmp_file = build_cmd(prelude_load + ps_body, "ps")
        try:
            proc = subprocess.Popen(
                args,
                cwd=str(get_home()),
                env=get_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                bufsize=0,
            )
            with self.child_lock:
                self.child_procs.append(proc)
            out_lines = []
            while True:
                line = proc.stdout.readline()
                if not line:
                    break
                decoded = decode_line(line).rstrip("\r\n")
                if decoded.strip():
                    out_lines.append(decoded)
                    self._log(tag, decoded)
            rc = proc.wait(timeout=timeout_sec)
            if rc != 0:
                raise RuntimeError(f"PowerShell exit={rc}")
            return "\n".join(out_lines)
        finally:
            try:
                os.remove(tmp_file)
            except OSError:
                pass

    # ── Stage Implementations ──────────────────────────────────────────────

    def _stage_kernel(self, cfg: dict, deploy_profile: dict):
        sid = "kernel"
        if not cfg.get("enableKernel", True):
            self._update_stage(sid, status="skipped", detail="已跳过")
            return
        t0 = int(time.time() * 1000)
        self._update_stage(sid, status="running", startedAt=t0, finishedAt=None, detail="正在初始化 wb CLI 与防火墙...")
        try:
            home = self.hooks["get_sandbox_user_home"]()
            tools_dir = home / "Tools"
            bin_dir = tools_dir / "bin"
            bin_dir.mkdir(parents=True, exist_ok=True)

            # Instant local copy of wb.ps1 (UTF-8 BOM for PowerShell 5.1 Chinese strings)
            src_wb = self.static_root / "scripts" / "wb.ps1"
            dst_wb = tools_dir / "wb.ps1"
            wb_synced = False
            if src_wb.is_file():
                txt = src_wb.read_text(encoding="utf-8")
                dst_wb.write_text(txt, encoding="utf-8-sig")
                cmd_path = bin_dir / "wb.cmd"
                cmd_path.write_text(
                    f'@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "{dst_wb}" %*\r\n',
                    encoding="ascii",
                )
                wb_synced = True
                self._log("Kernel", f"✅ 已同步本地 CLI: {dst_wb} & {cmd_path}")

            # Ensure Tools\bin is in user PATH & current process PATH
            bin_str = str(bin_dir)
            if bin_str.lower() not in os.environ.get("PATH", "").lower():
                os.environ["PATH"] = bin_str + ";" + os.environ.get("PATH", "")

            # Best-effort firewall rule for listen port
            listen_port = int(self.hooks["get_listen_port"]())
            fw_ok = False
            try:
                fw_res = self.hooks["open_firewall_port"](listen_port)
                fw_ok = bool(fw_res.get("ok"))
                if fw_ok:
                    self._log("Kernel", f"🛡️ 防火墙 TCP {listen_port} 规则已就绪")
            except Exception as exc:
                self._log("Kernel", f"⚠️ 防火墙放行跳过（非管理员可忽略）: {exc}")

            # Apply global envVars from deployProfile
            env_count = 0
            env_raw = str(deploy_profile.get("envVars") or "").strip()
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
                        env_count += 1
                        env_lines.append(
                            f"[Environment]::SetEnvironmentVariable('{k.replace(chr(39), chr(39)*2)}',"
                            f"'{v.replace(chr(39), chr(39)*2)}','User')"
                        )
                if env_lines:
                    self._run_ps_prelude("\n".join(env_lines), "Kernel", timeout_sec=30)
                    self._log("Kernel", f"✅ 已写入 {env_count} 项用户环境变量")

            detail_parts = [f"端口 :{listen_port} 在线"]
            if wb_synced:
                detail_parts.append("wb CLI 已同步")
            if fw_ok:
                detail_parts.append("防火墙已放行")
            if env_count:
                detail_parts.append(f"{env_count} 项环境变量")

            self._update_stage(
                sid,
                status="done",
                finishedAt=int(time.time() * 1000),
                detail=" · ".join(detail_parts),
                meta={"port": listen_port, "wbPath": str(dst_wb) if wb_synced else "", "firewall": fw_ok},
            )
        except Exception as exc:
            st = "cancelled" if self.cancel_ev.is_set() else "failed"
            self._log("Kernel", f"❌ 内核初始化失败: {exc}")
            self._update_stage(sid, status=st, finishedAt=int(time.time() * 1000), detail=str(exc)[:140])

    def _stage_tailscale(self, cfg: dict, deploy_profile: dict):
        sid = "tailscale"
        if not cfg.get("enableTailscale", True):
            self._update_stage(sid, status="skipped", detail="未启用 Tailscale 自动组网")
            return
        t0 = int(time.time() * 1000)
        self._update_stage(sid, status="running", startedAt=t0, finishedAt=None, detail="正在检测 Tailscale 状态...")
        try:
            listen_port = int(self.hooks["get_listen_port"]())
            ts_fn = self.hooks["get_tailscale_status"]
            force = bool(cfg.get("force", False))
            cur = ts_fn()

            def _maybe_serve():
                if not cfg.get("exposeTailscaleServe", False):
                    return
                try:
                    self._log("Tailscale", f"正在配置 Tailscale Serve HTTP :80 -> 127.0.0.1:{listen_port} ...")
                    self._run_ps_prelude(
                        f"$t=Get-TailscaleExe;$pfx=Get-TailscaleCliPrefix; & $t @pfx serve --http=80 --bg 'http://127.0.0.1:{listen_port}' 2>&1 | Out-String | Write-Output",
                        "Tailscale",
                        timeout_sec=45,
                    )
                except Exception as exc:
                    self._log("Tailscale", f"⚠️ Tailscale Serve 跳过: {exc}")

            has_admin = bool(self.hooks.get("is_admin", lambda: True)())
            ts_mode_pref = str(cfg.get("tailscaleMode") or "userspace").strip().lower()
            want_userspace = (ts_mode_pref == "userspace") or (ts_mode_pref == "auto" and not has_admin)

            # Fast idempotent path: already running with 100.x IP. When userspace is preferred but
            # the live daemon is the Windows service (Scoop/MSI leftover), fall through so we can
            # stop it, migrate its login state and switch to userspace (no Wintun driver).
            if (
                cur.get("installed")
                and cur.get("backendState") == "Running"
                and str(cur.get("selfIp") or "").startswith("100.")
                and not force
                and not (want_userspace and (cur.get("mode") or "service") == "service")
            ):
                ip = cur["selfIp"]
                peers_on = cur.get("onlinePeers", 0)
                cur_mode = cur.get("mode") or "service"
                _maybe_serve()
                mode_tag = "Userspace免驱动" if cur_mode == "userspace" else "系统服务"
                self._log("Tailscale", f"✅ Tailscale 已在线 ({mode_tag})，跳过重装 ({ip}，在线节点 {peers_on})")
                self._update_stage(
                    sid,
                    status="done",
                    finishedAt=int(time.time() * 1000),
                    detail=f"已在线 ({mode_tag}) · {ip}（{peers_on} 个节点在线）",
                    meta={
                        "ip": ip,
                        "mode": cur_mode,
                        "socks5": cur.get("socks5") or "",
                        "webosUrl": f"http://{ip}:{listen_port}/",
                        "authUrl": "",
                        "backendState": "Running",
                    },
                )
                return

            use_userspace = want_userspace

            # Userspace is the authoritative mode. A Windows service daemon (left over from a
            # Scoop/MSI install) would compete for the same node identity, so stop it first.
            # If it cannot be stopped (e.g. non-admin), reuse it instead of starting a second daemon.
            if use_userspace and os.name == "nt":
                stop_svc = self.hooks.get("stop_windows_tailscale_service")
                if stop_svc:
                    try:
                        if stop_svc():
                            self._log("Tailscale", "已确保 Windows 系统服务 Tailscale 停止并设为手动启动（避免与用户态 daemon 争抢节点身份）")
                        else:
                            self._log("Tailscale", "⚠️ 系统服务 Tailscale 无法停止（可能权限不足），改为复用现有系统服务，避免启动第二个 daemon")
                            use_userspace = False
                    except Exception as exc:
                        self._log("Tailscale", f"⚠️ 检查/停止系统服务 Tailscale 失败: {exc}")

            # ── Userspace Networking Mode (Zero Wintun kernel driver, Zero Windows Service!) ──
            if use_userspace:
                reason_txt = "Userspace 免驱动模式（零 Wintun 虚拟网卡 · 零系统服务 · 云沙箱稳态默认）" if has_admin else "检测到当前为非管理员权限，自动切换至 Tailscale Userspace 免驱动模式"
                self._log("Tailscale", f"🔒 {reason_txt}...")
                self._update_stage(sid, detail="Userspace 免驱动模式 · 准备便携版 tailscaled...")
                home = self.hooks["get_sandbox_user_home"]()
                ts_exe = self.hooks["find_tailscale_exe"]()
                tsd_exe = self.hooks["find_tailscaled_exe"]()
                if not ts_exe or not tsd_exe:
                    # Fast portable MSI administrative extract (unpacks tailscale.exe + tailscaled.exe with ZERO driver/service/registry install!)
                    try:
                        dl_dir = self.hooks["get_downloads_dir"]()
                        msi_path = dl_dir / "tailscale-setup-latest-amd64.msi"
                        self.hooks["download_file_robust"](
                            ["https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi"],
                            msi_path,
                            expected_type="MSI",
                            min_bytes=20_000_000,
                            log_cb=lambda m: self._log("Tailscale", m),
                            cancel_ev=self.cancel_ev,
                        )
                        if self.cancel_ev.is_set():
                            raise RuntimeError("cancelled")
                        extract_root = home / "Tools" / "tailscale-extract"
                        tools_ts = home / "Tools" / "tailscale"
                        shutil.rmtree(str(extract_root), ignore_errors=True)
                        extract_root.mkdir(parents=True, exist_ok=True)
                        tools_ts.mkdir(parents=True, exist_ok=True)
                        self._log("Tailscale", f"📦 正在免安装解包 Tailscale 便携二进制 (msiexec /a，零驱动零服务) -> {tools_ts} ...")
                        with self.hooks["msi_lock"]:
                            if self.cancel_ev.is_set():
                                raise RuntimeError("cancelled")
                            ext_proc = subprocess.run(
                                ["msiexec.exe", "/a", str(msi_path), "/qn", f"TARGETDIR={str(extract_root)}"],
                                stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT,
                                timeout=120,
                                creationflags=0x08000000 if os.name == "nt" else 0,
                            )
                        extracted = []
                        for bin_name in ("tailscale.exe", "tailscaled.exe"):
                            found_b = next(extract_root.rglob(bin_name), None)
                            if found_b and found_b.is_file():
                                dst_b = tools_ts / bin_name
                                shutil.copy2(str(found_b), str(dst_b))
                                extracted.append(f"{bin_name} ({dst_b.stat().st_size / (1024*1024):.1f} MB)")
                        shutil.rmtree(str(extract_root), ignore_errors=True)
                        if extracted:
                            self._log("Tailscale", f"✅ 便携解包成功 (msiexec rc={ext_proc.returncode}): {', '.join(extracted)}")
                        else:
                            self._log("Tailscale", f"⚠️ msiexec /a (rc={ext_proc.returncode}) 未找到可执行文件")
                        ts_exe = self.hooks["find_tailscale_exe"]()
                        tsd_exe = self.hooks["find_tailscaled_exe"]()
                    except Exception as exc:
                        self._log("Tailscale", f"❌ MSI 便携解包失败: {exc}")
                if not ts_exe or not tsd_exe:
                    # Fallback: MSI administrative extract failed -> let Scoop fetch extras/tailscale.
                    # Only the binaries are used; we still run them in userspace mode (no Windows service registered here).
                    try:
                        self._log("Tailscale", "⚠️ 便携解包未得到可执行文件，尝试 Scoop 兜底安装 extras/tailscale（仅取二进制，仍走用户态）...")
                        scoop_cmd = None
                        scoop_ps1 = home / "scoop" / "shims" / "scoop.ps1"
                        if scoop_ps1.is_file():
                            scoop_cmd = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(scoop_ps1)]
                        else:
                            scoop_exe = shutil.which("scoop")
                            if scoop_exe:
                                scoop_cmd = [scoop_exe]
                        if scoop_cmd:
                            if self.cancel_ev.is_set():
                                raise RuntimeError("cancelled")
                            sp = subprocess.run(
                                scoop_cmd + ["install", "--no-update-scoop", "extras/tailscale"],
                                stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT,
                                timeout=240,
                                creationflags=0x08000000 if os.name == "nt" else 0,
                            )
                            self._log("Tailscale", f"Scoop 安装返回码: {sp.returncode}")
                            ts_exe = self.hooks["find_tailscale_exe"]()
                            tsd_exe = self.hooks["find_tailscaled_exe"]()
                        else:
                            self._log("Tailscale", "未找到 Scoop（scoop.ps1 / scoop 命令），跳过兜底")
                    except Exception as exc:
                        self._log("Tailscale", f"⚠️ Scoop 兜底安装失败: {exc}")
                if not ts_exe or not tsd_exe:
                    self._update_stage(
                        sid,
                        status="blocked",
                        finishedAt=int(time.time() * 1000),
                        detail="未能解包便携版 Tailscale（未安装任何驱动/服务），已保留本地 WebOS 可用",
                        meta={"mode": "blocked"},
                    )
                    return

                state_dir = home / ".web-bridge" / "tailscale"
                state_dir.mkdir(parents=True, exist_ok=True)
                # Switching from the old Windows service (Scoop/MSI) to userspace must carry the login
                # state over, otherwise the fresh userspace daemon comes up "Logged out" and Tailscale
                # looks stopped even though the process is running.
                migrate_state = self.hooks.get("migrate_tailscale_state_to_userspace")
                if migrate_state:
                    try:
                        if migrate_state():
                            self._log("Tailscale", "📋 已把系统服务 Tailscale 的登录态迁移到用户态（保留原节点身份，无需重新登录）")
                    except Exception as exc:
                        self._log("Tailscale", f"⚠️ 迁移系统服务登录态失败（可忽略，可填 AuthKey 重新入网）: {exc}")
                sock_getter = self.hooks.get("get_userspace_tailscale_socket")
                sock_path = sock_getter() if callable(sock_getter) else "\\\\.\\pipe\\wb-tailscale-userspace"
                # Write handy CLI wrappers so user terminals automatically target the userspace named pipe
                # (plain `tailscale` would otherwise talk to the stopped service socket and fail).
                try:
                    bin_dir = home / "Tools" / "bin"
                    bin_dir.mkdir(parents=True, exist_ok=True)
                    wrapper = f'@echo off\r\n"{ts_exe}" --socket={sock_path} %*\r\n'
                    (bin_dir / "ts.cmd").write_text(wrapper, encoding="utf-8")
                    (bin_dir / "tailscale.cmd").write_text(wrapper, encoding="utf-8")
                except OSError:
                    pass
                svc_mgr = self.hooks.get("service_manager")
                esc_q = lambda s: str(s).replace("'", "''")
                tsd_candidates = [str(tsd_exe)]
                for cand in (
                    home / "Tools" / "tailscale" / "tailscaled.exe",
                    home / "scoop" / "apps" / "tailscale" / "current" / "tailscaled.exe",
                    Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Tailscale" / "tailscaled.exe",
                ):
                    cs = str(cand)
                    if cand.is_file() and cs.lower() not in [x.lower() for x in tsd_candidates]:
                        tsd_candidates.append(cs)

                def _us_pipe_alive() -> bool:
                    if os.name == "nt" and sock_path.startswith("\\\\.\\pipe\\"):
                        pn = sock_path[len("\\\\.\\pipe\\"):].lower()
                        try:
                            return any(n.lower() == pn for n in os.listdir("\\\\.\\pipe"))
                        except OSError:
                            return False
                    return os.path.exists(sock_path)

                pipe_ready = False
                if svc_mgr:
                    for cand_tsd in tsd_candidates:
                        # Every Go flag MUST be single-quoted for PowerShell 5.1 (otherwise 127.0.0.1 splits on '.')!
                        tsd_cmd = (
                            f"& '{esc_q(cand_tsd)}' '--windows-mode=dev' '--tun=userspace-networking' "
                            f"'--statedir={esc_q(state_dir)}' '--socket={esc_q(sock_path)}' "
                            "'--socks5-server=127.0.0.1:1055' '--outbound-http-proxy-listen=127.0.0.1:1056' '--port=0'"
                        )
                        svc_mgr.start_service(
                            {"id": "tailscale-userspace", "name": "Tailscale Userspace (免驱动)", "command": tsd_cmd, "port": 1055},
                            str(home),
                        )
                        self._log("Tailscale", f"🚀 已启动用户态 tailscaled（{cand_tsd} · 零 Wintun 驱动 · SOCKS5 :1055 · HTTP :1056）")
                        for _ in range(40):
                            if _us_pipe_alive():
                                pipe_ready = True
                                break
                            time.sleep(0.2)
                        if pipe_ready:
                            break
                        self._log("Tailscale", f"⚠️ 该 tailscaled 未能拉起用户态管道，尝试下一个候选: {cand_tsd}")
                if not pipe_ready:
                    self._log("Tailscale", "⚠️ 用户态 Named Pipe 启动超时，请查看 Stage 3 托管服务 tailscale-userspace 日志")

                up_args = [ts_exe, f"--socket={sock_path}", "up", "--qr=false", "--accept-dns=false"]
                if os.name == "nt":
                    up_args.append("--unattended")
                ts_key = str(deploy_profile.get("tsAuthKey") or "").strip()
                ts_host = str(deploy_profile.get("tsHostname") or "").strip()
                tmp_us_key = None
                up_out = ""
                try:
                    if ts_key:
                        tmp_us_key = self.data_dir / f".ts-us-key-{uuid.uuid4().hex[:6]}"
                        tmp_us_key.write_text(ts_key, encoding="utf-8")
                        up_args.extend([f"--auth-key=file:{tmp_us_key}", "--timeout=30s"])
                    else:
                        up_args.append("--timeout=12s")
                    if ts_host:
                        up_args.append(f"--hostname={ts_host}")
                    if deploy_profile.get("tsAcceptRoutes"):
                        up_args.append("--accept-routes")
                    self._log("Tailscale", "正在执行无驱动终端入网: tailscale --socket=... up --accept-dns=false ...")
                    up_proc = subprocess.run(
                        up_args,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        env=self.hooks["get_process_env"](),
                        timeout=40,
                        creationflags=0x08000000 if os.name == "nt" else 0,
                    )
                    up_out = self.hooks["decode_console_line"](up_proc.stdout or b"")
                    if up_out.strip():
                        self._log("Tailscale", up_out)
                finally:
                    if tmp_us_key:
                        try:
                            tmp_us_key.unlink()
                        except OSError:
                            pass

                after_us = ts_fn()
                ip_us = str(after_us.get("selfIp") or "")
                short_us = str(after_us.get("selfShortName") or "")
                dns_us = str(after_us.get("selfDnsName") or "")
                magic_us = str(after_us.get("magicDnsSuffix") or "")
                auth_us = str(after_us.get("authUrl") or "")
                if not auth_us:
                    m = AUTH_URL_RE.search(up_out or "")
                    if m:
                        auth_us = m.group(0)
                if ip_us.startswith("100.") and after_us.get("backendState") == "Running":
                    webos_url = f"http://{ip_us}:{listen_port}/"
                    dns_url = f"http://{short_us}:{listen_port}/" if (short_us and magic_us) else ""
                    self._log(
                        "Tailscale",
                        f"✅ Tailscale Userspace 免驱动组网成功: {webos_url}"
                        + (f" ({dns_url})" if dns_url else "")
                        + " | 零 Wintun 驱动 · SOCKS5 127.0.0.1:1055 · HTTP 127.0.0.1:1056",
                    )
                    if cfg.get("exposeTailscaleServe"):
                        try:
                            srv_p = subprocess.run(
                                [ts_exe, f"--socket={sock_path}", "serve", "--http=80", "--bg", f"http://127.0.0.1:{listen_port}"],
                                stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT,
                                timeout=12,
                                creationflags=0x08000000 if os.name == "nt" else 0,
                            )
                            srv_out = self.hooks["decode_console_line"](srv_p.stdout or b"").strip()
                            self._log("Tailscale", f"🌐 Tailscale Serve (rc={srv_p.returncode}): {srv_out or 'OK'}")
                        except Exception as exc:
                            self._log("Tailscale", f"⚠️ Tailscale Serve 跳过: {exc}")
                    self._update_stage(
                        sid,
                        status="done",
                        finishedAt=int(time.time() * 1000),
                        detail=f"Userspace 免驱动已在线 · {ip_us}（零驱动 · SOCKS5 :1055）",
                        meta={
                            "ip": ip_us,
                            "shortName": short_us,
                            "dnsName": dns_us,
                            "mode": "userspace",
                            "socks5": "127.0.0.1:1055",
                            "httpProxy": "127.0.0.1:1056",
                            "webosUrl": webos_url,
                            "dnsUrl": dns_url,
                            "authUrl": "",
                            "backendState": "Running",
                        },
                    )
                elif auth_us:
                    self._log("Tailscale", f"🔗 Userspace 待网页授权登录: {auth_us}")
                    self._update_stage(
                        sid,
                        status="action_required",
                        finishedAt=int(time.time() * 1000),
                        detail="Userspace 已启动 · 点击右侧链接完成网页授权",
                        meta={"ip": ip_us, "mode": "userspace", "authUrl": auth_us, "backendState": "NeedsLogin"},
                    )
                else:
                    self._update_stage(
                        sid,
                        status="blocked",
                        finishedAt=int(time.time() * 1000),
                        detail=f"Userspace 状态: {after_us.get('backendState') or 'Pending'}（可填入 AuthKey 后重试）",
                        meta={"ip": ip_us, "mode": "userspace", "authUrl": auth_us},
                    )
                return

            # ── Admin Path (100% Headless CLI: TS_NOLAUNCH=1 + tailscale.exe up --auth-key=file: --unattended) ──
            if not cur.get("installed"):
                self._update_stage(sid, detail="正在下载 Tailscale 安装包（静默无弹窗）...")
                dl_dir = self.hooks["get_downloads_dir"]()
                msi_path = dl_dir / "tailscale-setup-latest-amd64.msi"
                self.hooks["download_file_robust"](
                    ["https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi"],
                    msi_path,
                    expected_type="MSI",
                    min_bytes=20_000_000,
                    log_cb=lambda m: self._log("Tailscale", m),
                    cancel_ev=self.cancel_ev,
                )
                if self.cancel_ev.is_set():
                    raise RuntimeError("cancelled")
                self._update_stage(sid, detail="等待 Windows Installer 锁并静默安装 Tailscale（禁用 GUI 弹窗）...")
                self._log("Tailscale", "正在静默安装 Tailscale MSI (TS_NOLAUNCH=1 TS_UNATTENDEDMODE=always) ...")
                with self.hooks["msi_lock"]:
                    if self.cancel_ev.is_set():
                        raise RuntimeError("cancelled")
                    rc = subprocess.call(
                        [
                            "msiexec.exe",
                            "/i",
                            str(msi_path),
                            "/qn",
                            "/norestart",
                            "TS_NOLAUNCH=1",
                            "TS_UNATTENDEDMODE=always",
                        ],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                if rc not in (0, 3010):
                    raise RuntimeError(f"Tailscale msiexec exit={rc}")
                self._log("Tailscale", "✅ Tailscale MSI 静默安装完成（无 GUI 窗口）")

            # Close any stray tailscale-ipn GUI onboarding popup if already open, and ensure Tailscale service is Running
            subprocess.call(
                ["taskkill.exe", "/F", "/IM", "tailscale-ipn.exe"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            self._update_stage(sid, detail="正在启动 tailscaled 系统服务并等待管道就绪...")
            tsd_exe = self.hooks["find_tailscaled_exe"]()
            ts_exe = self.hooks["find_tailscale_exe"]()
            svc_ensure_ps = (
                "$ErrorActionPreference='Continue'; "
                + (
                    f"if(-not(Get-Service Tailscale -EA SilentlyContinue)){{ & '{tsd_exe.replace(chr(39), chr(39)*2)}' install-system-daemon 2>&1|Out-String|Write-Output }}; "
                    if tsd_exe
                    else ""
                )
                + "Set-Service -Name Tailscale -StartupType Automatic -EA SilentlyContinue; "
                "Start-Service Tailscale -EA SilentlyContinue; "
                "Get-Service Tailscale -EA SilentlyContinue | Select-Object Name,Status,StartType | Format-Table -AutoSize | Out-String | Write-Output"
            )
            self._run_ps_prelude(svc_ensure_ps, "Tailscale", timeout_sec=60)
            if not ts_exe:
                ts_exe = self.hooks["find_tailscale_exe"]()
            if not ts_exe:
                raise RuntimeError("tailscale.exe not found after install")

            # Wait up to 10s for tailscaled IPC pipe to become responsive before running `tailscale up`
            for _ in range(20):
                probe = ts_fn()
                if probe.get("backendState") and probe.get("backendState") != "Stopped":
                    break
                time.sleep(0.5)

            # Pure CLI `tailscale up` (passes AuthKey via temporary file: path so key never leaks in CLI args!
            # --accept-dns=false preserves the cloud sandbox's native datacenter DNS so platform heartbeats never break;
            # remote PCs can STILL connect to this sandbox by 100.x IP or MagicDNS hostname!)
            ts_key = str(deploy_profile.get("tsAuthKey") or "").strip()
            ts_host = str(deploy_profile.get("tsHostname") or "").strip()
            up_cmd = [ts_exe, "up", "--unattended", "--qr=false", "--accept-dns=false"]
            tmp_key_file = None
            try:
                if ts_key:
                    self._update_stage(sid, detail="正在通过终端 CLI 使用 AuthKey 无交互自动入网（保留原生 DNS）...")
                    self._log("Tailscale", "正在执行纯终端无交互入网: tailscale up --auth-key=file:*** --unattended --accept-dns=false ...")
                    tmp_key_file = self.data_dir / f".ts-key-{uuid.uuid4().hex[:6]}"
                    tmp_key_file.write_text(ts_key, encoding="utf-8")
                    up_cmd.extend([f"--auth-key=file:{tmp_key_file}", "--timeout=35s"])
                else:
                    self._update_stage(sid, detail="未填写 AuthKey，非阻塞获取网页授权链接...")
                    self._log("Tailscale", "未检测到 AuthKey，通过终端 CLI 获取授权链接 (--timeout=12s)...")
                    up_cmd.append("--timeout=12s")
                if ts_host:
                    up_cmd.append(f"--hostname={ts_host}")
                if deploy_profile.get("tsAcceptRoutes"):
                    up_cmd.append("--accept-routes")

                up_proc = subprocess.run(
                    up_cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    env=self.hooks["get_process_env"](),
                    timeout=50,
                    creationflags=0x08000000 if os.name == "nt" else 0,
                )
                out_text = self.hooks["decode_console_line"](up_proc.stdout or b"")
                if out_text.strip():
                    self._log("Tailscale", out_text)
            finally:
                if tmp_key_file:
                    try:
                        tmp_key_file.unlink()
                    except OSError:
                        pass

            after = ts_fn()
            ip = str(after.get("selfIp") or "")
            auth_url = str(after.get("authUrl") or "")
            if not auth_url:
                m = AUTH_URL_RE.search(out_text or "")
                if m:
                    auth_url = m.group(0)

            if ip.startswith("100.") and after.get("backendState") == "Running":
                _maybe_serve()
                peers_on = after.get("onlinePeers", 0)
                self._log("Tailscale", f"✅ Tailscale 终端无交互组网成功: http://{ip}:{listen_port}/")
                self._update_stage(
                    sid,
                    status="done",
                    finishedAt=int(time.time() * 1000),
                    detail=f"已组网 · {ip}（{peers_on} 节点在线）",
                    meta={
                        "ip": ip,
                        "webosUrl": f"http://{ip}:{listen_port}/",
                        "authUrl": "",
                        "backendState": "Running",
                    },
                )
            elif auth_url:
                self._log("Tailscale", f"🔗 需要网页授权登录（未提供 AuthKey 或 Key 已失效）: {auth_url}")
                self._update_stage(
                    sid,
                    status="action_required",
                    finishedAt=int(time.time() * 1000),
                    detail="服务已就绪 · 请先解锁密文保险箱(含 AuthKey)后重试，或点击右侧网页授权",
                    meta={
                        "ip": ip,
                        "webosUrl": "",
                        "authUrl": auth_url,
                        "backendState": after.get("backendState") or "NeedsLogin",
                    },
                )
            else:
                bs = after.get("backendState") or "Unknown"
                self._update_stage(
                    sid,
                    status="action_required" if after.get("installed") else "failed",
                    finishedAt=int(time.time() * 1000),
                    detail=f"Tailscale 状态: {bs}（请检查 AuthKey 是否有效后点击重试）",
                    meta={"ip": ip, "authUrl": auth_url, "backendState": bs},
                )
        except Exception as exc:
            st = "cancelled" if self.cancel_ev.is_set() else "failed"
            self._log("Tailscale", f"❌ Tailscale 自动部署失败: {exc}")
            self._update_stage(sid, status=st, finishedAt=int(time.time() * 1000), detail=str(exc)[:140])

    def _stage_sshd(self, cfg: dict, deploy_profile: dict):
        sid = "sshd"
        if not cfg.get("enableSshd", True):
            self._update_stage(sid, status="skipped", detail="未启用 SSHD 自动部署")
            return
        t0 = int(time.time() * 1000)
        self._update_stage(sid, status="running", startedAt=t0, finishedAt=None, detail="正在检测 OpenSSH 服务状态...")
        try:
            force = bool(cfg.get("force", False))
            home = self.hooks["get_sandbox_user_home"]()
            dl_dir = self.hooks["get_downloads_dir"]()
            dl_fn = self.hooks["download_file_robust"]
            has_admin = bool(self.hooks.get("is_admin", lambda: True)())
            pub_keys = str(deploy_profile.get("sshPubKeys") or "").strip()
            ssh_cfg = str(deploy_profile.get("sshConfig") or "").strip()
            def_shell = str(deploy_profile.get("defaultShell") or "powershell.exe").strip() or "powershell.exe"
            mirror = str(cfg.get("softwareMirror") if cfg.get("softwareMirror") is not None else "https://ghfast.top/")

            def _is_port22_listening() -> bool:
                ps = (
                    "$l = Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction SilentlyContinue; "
                    "Write-Output ('PORT22=' + $(if($l){'1'}else{'0'}))"
                )
                try:
                    out = self._run_ps_prelude(ps, "SSHD", timeout_sec=15)
                    return "PORT22=1" in out
                except Exception:
                    return False

            def _probe_sshd_binary(exe: Path):
                if not exe or not exe.is_file():
                    return False, "missing"
                try:
                    p = subprocess.run(
                        [str(exe), "-V"],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        timeout=6,
                        creationflags=0x08000000 if os.name == "nt" else 0,
                    )
                    out = self.hooks["decode_console_line"](p.stdout or b"").strip()
                    # OpenSSH `sshd -V` prints version to stderr and exits 0 (or 1 on older builds when printing usage)
                    # Corrupted DLLs on sandboxes exit with NTSTATUS like -1073741511 (0xC0000139) and empty output!
                    if p.returncode == 0 or ("openssh" in out.lower()):
                        return True, out.splitlines()[0] if out else "ok"
                    return False, f"exit={p.returncode}"
                except Exception as exc:
                    return False, str(exc)

            def _probe_ssh_banner(port: int) -> str:
                s = None
                try:
                    s = socket.create_connection(("127.0.0.1", int(port)), timeout=3)
                    s.settimeout(3)
                    raw = s.recv(128)
                    return raw.decode("utf-8", errors="ignore").strip().splitlines()[0] if raw else ""
                except Exception:
                    return ""
                finally:
                    if s is not None:
                        try:
                            s.close()
                        except OSError:
                            pass

            def _ensure_ssh_firewall(port: int):
                if not has_admin:
                    return
                try:
                    fw_res = self.hooks["open_firewall_port"](port)
                    if fw_res and fw_res.get("ok"):
                        self._log("SSHD", f"🛡️ 防火墙 TCP {port} 规则已就绪 ({fw_res.get('output') or 'ok'})")
                    else:
                        self._log("SSHD", f"⚠️ 防火墙 TCP {port} 规则异常: {(fw_res or {}).get('output') or 'failed'}")
                except Exception as exc:
                    self._log("SSHD", f"⚠️ 防火墙 TCP {port} 跳过: {exc}")

            def _sync_keys_and_config(sshd_bin_dir: Path = None):
                ssh_dir = home / ".ssh"
                ssh_dir.mkdir(parents=True, exist_ok=True)
                cur_user = os.environ.get("USERNAME") or "cloudgame0"
                if ssh_cfg:
                    (ssh_dir / "config").write_text(ssh_cfg.rstrip() + "\r\n", encoding="utf-8")
                    self._log("SSHD", f"✅ 已写入 ~/.ssh/config -> {ssh_dir / 'config'}")
                if pub_keys:
                    lines = [ln.strip() for ln in pub_keys.splitlines() if ln.strip() and not ln.strip().startswith("#")]
                    if lines:
                        ak_user = ssh_dir / "authorized_keys"
                        existing = [ln.strip() for ln in ak_user.read_text(encoding="utf-8", errors="ignore").splitlines() if ln.strip()] if ak_user.is_file() else []
                        merged = list(existing)
                        for k in lines:
                            if k not in merged:
                                merged.append(k)
                        ak_user.write_text("\r\n".join(merged) + "\r\n", encoding="utf-8")
                        if os.name == "nt":
                            subprocess.call(
                                ["icacls.exe", str(ak_user), "/inheritance:r", "/grant:r", f"{cur_user}:F", "/grant:r", "*S-1-5-32-544:F", "/grant:r", "*S-1-5-18:F"],
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                creationflags=0x08000000,
                            )
                        self._log("SSHD", f"✅ 已写入 {len(merged)} 条公钥 -> {ak_user}")
                        if has_admin:
                            prog_ssh = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "ssh"
                            prog_ssh.mkdir(parents=True, exist_ok=True)
                            ak_admin = prog_ssh / "administrators_authorized_keys"
                            ex_a = [ln.strip() for ln in ak_admin.read_text(encoding="utf-8", errors="ignore").splitlines() if ln.strip()] if ak_admin.is_file() else []
                            merged_a = list(ex_a)
                            for k in lines:
                                if k not in merged_a:
                                    merged_a.append(k)
                            ak_admin.write_text("\r\n".join(merged_a) + "\r\n", encoding="utf-8")
                            subprocess.call(
                                ["icacls.exe", str(ak_admin), "/inheritance:r", "/grant:r", "*S-1-5-32-544:F", "/grant:r", "*S-1-5-18:F"],
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                creationflags=0x08000000 if os.name == "nt" else 0,
                            )
                            self._log("SSHD", f"✅ 已同步管理员公钥 ACL -> {ak_admin}")
                if sshd_bin_dir and sshd_bin_dir.is_dir():
                    b_str = str(sshd_bin_dir)
                    if b_str.lower() not in os.environ.get("PATH", "").lower():
                        os.environ["PATH"] = b_str + ";" + os.environ.get("PATH", "")

            already_up = _is_port22_listening() and not force
            if already_up:
                self._log("SSHD", "✅ 检测到端口 22 已在监听，执行快速公钥、防火墙与握手自检...")
                self._update_stage(sid, detail="端口 22 已在线，正在同步授权公钥与防火墙...")
                _sync_keys_and_config()
                _ensure_ssh_firewall(22)
                banner = _probe_ssh_banner(22)
                if banner:
                    self._log("SSHD", f"✅ SSH 本地握手验证通过 (127.0.0.1:22): {banner}")
                username = os.environ.get("USERNAME") or "cloudgame0"
                key_cnt = len([ln for ln in pub_keys.splitlines() if ln.strip() and not ln.strip().startswith("#")])
                self._update_stage(
                    sid,
                    status="done",
                    finishedAt=int(time.time() * 1000),
                    detail=f"端口 22 监听中 · 已同步 {key_cnt} 条公钥",
                    meta={"port": 22, "mode": "existing", "username": username, "keysCount": key_cnt, "listening": True, "banner": banner},
                )
                return

            # 1. Locate a healthy sshd.exe (Scoop first, then portable Tools/openssh, then System32)
            tools_openssh_dir = home / "Tools" / "openssh"
            candidate_paths = []
            scoop_sshd = home / "scoop" / "apps" / "openssh" / "current" / "sshd.exe"
            if scoop_sshd.is_file():
                candidate_paths.append(("scoop", scoop_sshd))
            if tools_openssh_dir.is_dir():
                for found in sorted(tools_openssh_dir.rglob("sshd.exe")):
                    candidate_paths.append(("portable", found))
            sys32_sshd = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "OpenSSH" / "sshd.exe"
            if sys32_sshd.is_file():
                candidate_paths.append(("system32", sys32_sshd))

            sshd_exe = None
            sshd_origin = ""
            for origin, cand in candidate_paths:
                ok_bin, info = _probe_sshd_binary(cand)
                if ok_bin:
                    sshd_exe = cand
                    sshd_origin = origin
                    self._log("SSHD", f"✅ 检测到可用 sshd ({origin}): {cand} ({info})")
                    break
                else:
                    self._log("SSHD", f"⚠️ 跳过不可用 sshd ({origin}: {cand}) -> {info}")

            # 2A. Preferred: install OpenSSH via Scoop mirror (consistent with Stage 2 Scoop-first flow)
            if sshd_exe is None:
                scoop_ps1 = home / "scoop" / "apps" / "scoop" / "current" / "bin" / "scoop.ps1"
                if scoop_ps1.is_file():
                    self._update_stage(sid, detail="正在通过 Scoop 镜像安装 main/openssh ...")
                    self._log("SSHD", "🪣 优先通过 Scoop 镜像安装 openssh ...")
                    try:
                        self._run_ps_prelude(
                            f"$s = Ensure-ScoopChinaReady -PreferredMirror '{mirror or 'https://gh-proxy.com/'}' -EnableGhProxy $true; "
                            "& $s install --no-update-scoop openssh 2>&1 | Out-String | Write-Output",
                            "SSHD",
                            timeout_sec=240,
                        )
                        if scoop_sshd.is_file():
                            ok_bin, info = _probe_sshd_binary(scoop_sshd)
                            if ok_bin:
                                sshd_exe = scoop_sshd
                                sshd_origin = "scoop"
                                self._log("SSHD", f"✅ Scoop OpenSSH 就绪: {sshd_exe} ({info})")
                    except Exception as exc:
                        self._log("SSHD", f"⚠️ Scoop 安装 openssh 失败，将回退便携包兜底: {exc}")

            # 2B. Fallback: Direct download official portable Win32-OpenSSH ZIP (~5 MB) if Scoop failed/unavailable
            if sshd_exe is None:
                self._update_stage(sid, detail="Scoop 未就绪，回退下载 Win32-OpenSSH 便携包 (~5 MB)...")
                raw_url = "https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.8.3.0p2-Preview/OpenSSH-Win64.zip"
                mirror_urls = []
                if mirror:
                    mirror_urls.append(mirror.rstrip("/") + "/" + raw_url)
                for m in ("https://gh-proxy.com/", "https://ghproxy.net/", "https://ghfast.top/"):
                    u = m.rstrip("/") + "/" + raw_url
                    if u not in mirror_urls:
                        mirror_urls.append(u)
                mirror_urls.append(raw_url)

                zip_dest = dl_dir / "OpenSSH-Win64.zip"
                dl_fn(
                    mirror_urls,
                    zip_dest,
                    expected_type="ZIP",
                    min_bytes=2000000,
                    log_cb=lambda m: self._log("SSHD", m),
                    cancel_ev=self.cancel_ev,
                )
                tools_openssh_dir.mkdir(parents=True, exist_ok=True)
                self._log("SSHD", f"📦 正在解压 Win32-OpenSSH -> {tools_openssh_dir} ...")
                try:
                    with zipfile.ZipFile(str(zip_dest), "r") as zf:
                        zf.extractall(str(tools_openssh_dir))
                except zipfile.BadZipFile:
                    try:
                        zip_dest.unlink()
                    except OSError:
                        pass
                    self._log("SSHD", "⚠️ 检测到压缩包损坏，已自动清理并切换镜像重新下载...")
                    dl_fn(
                        mirror_urls[1:] + mirror_urls[:1],
                        zip_dest,
                        expected_type="ZIP",
                        min_bytes=4000000,
                        log_cb=lambda m: self._log("SSHD", m),
                        cancel_ev=self.cancel_ev,
                    )
                    with zipfile.ZipFile(str(zip_dest), "r") as zf:
                        zf.extractall(str(tools_openssh_dir))
                found_bins = sorted(tools_openssh_dir.rglob("sshd.exe"))
                if not found_bins:
                    raise RuntimeError("解压 OpenSSH-Win64.zip 后未找到 sshd.exe")
                sshd_exe = found_bins[0]
                sshd_origin = "portable"
                ok_bin, info = _probe_sshd_binary(sshd_exe)
                if not ok_bin:
                    raise RuntimeError(f"便携版 sshd.exe 自检失败: {info}")
                self._log("SSHD", f"✅ 官方 Win32-OpenSSH 便携版就绪: {sshd_exe} ({info})")

            # 3. Sync keys, ~/.ssh/config, firewall TCP 22, DefaultShell, and User PATH
            _sync_keys_and_config(sshd_exe.parent)
            _ensure_ssh_firewall(22)

            listening = False
            sshd_mode = "service"

            # 4A. Admin mode: try registering & starting official Windows sshd service pointing to healthy sshd_exe
            if has_admin and not self.cancel_ev.is_set():
                self._update_stage(sid, detail="正在注册并启动 OpenSSH 系统服务 (:22)...")
                install_ps1 = sshd_exe.parent / "install-sshd.ps1"
                shell_resolved = def_shell
                if def_shell.lower() == "powershell.exe":
                    shell_resolved = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
                elif def_shell.lower() == "cmd.exe":
                    shell_resolved = r"C:\Windows\System32\cmd.exe"
                esc_dir = str(sshd_exe.parent).replace("'", "''")
                esc_inst = str(install_ps1).replace("'", "''")
                esc_shell = shell_resolved.replace("'", "''")
                esc_def_cfg = str(sshd_exe.parent / "sshd_config_default").replace("'", "''")
                svc_setup_ps = (
                    f"Add-SandboxUserPath @('{esc_dir}') | Out-Null\n"
                    f"New-Item -Path 'HKLM:\\SOFTWARE\\OpenSSH' -Force | Out-Null\n"
                    f"New-ItemProperty -Path 'HKLM:\\SOFTWARE\\OpenSSH' -Name DefaultShell -Value '{esc_shell}' -PropertyType String -Force | Out-Null\n"
                    f"$ErrorActionPreference = 'Continue'\n"
                    f"Stop-Service sshd -Force -ErrorAction SilentlyContinue\n"
                    f"if (Test-Path -LiteralPath '{esc_inst}') {{\n"
                    f"  $curSvc = Get-CimInstance Win32_Service -Filter \"Name='sshd'\" -ErrorAction SilentlyContinue\n"
                    f"  if ($curSvc -and ($curSvc.PathName -notlike '*{esc_dir}*')) {{\n"
                    f"    sc.exe delete sshd 2>&1 | Out-Null; Start-Sleep -Milliseconds 500\n"
                    f"  }}\n"
                    f"  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File '{esc_inst}' 2>&1 | Out-String | Write-Output\n"
                    f"}}\n"
                    f"$cfg = 'C:\\ProgramData\\ssh\\sshd_config'\n"
                    f"if ((-not (Test-Path -LiteralPath $cfg)) -and (Test-Path -LiteralPath '{esc_def_cfg}')) {{\n"
                    f"  New-Item -ItemType Directory -Force -Path 'C:\\ProgramData\\ssh' | Out-Null\n"
                    f"  Copy-Item -LiteralPath '{esc_def_cfg}' -Destination $cfg -Force\n"
                    f"}}\n"
                    f"if (Test-Path -LiteralPath $cfg) {{\n"
                    f"  $txt = [IO.File]::ReadAllText($cfg)\n"
                    f"  $txt = $txt.TrimStart([char]0xFEFF)\n"
                    f"  $txt = $txt -replace '(?m)^#?PubkeyAuthentication\\s+.*','PubkeyAuthentication yes'\n"
                    f"  [IO.File]::WriteAllText($cfg, $txt, (New-Object Text.UTF8Encoding($false)))\n"
                    f"}}\n"
                    f"Set-Service -Name sshd -StartupType Automatic -ErrorAction SilentlyContinue\n"
                    f"try {{ Start-Service -Name sshd -ErrorAction Stop; Write-Output 'SVC_STARTED=1' }} catch {{ Write-Output ('SVC_START_ERR=' + $_.Exception.Message) }}\n"
                )
                try:
                    self._run_ps_prelude(svc_setup_ps, "SSHD", timeout_sec=60)
                except Exception as exc:
                    self._log("SSHD", f"⚠️ 系统服务注册/启动返回异常: {exc}")

                for _ in range(6):
                    if _is_port22_listening():
                        listening = True
                        sshd_mode = "service"
                        self._log("SSHD", "✅ OpenSSH 系统服务 (sshd) 已在端口 22 启动监听！")
                        break
                    time.sleep(0.5)

            # 4B. Universal fallback (works when SCM blocks Start-Service OR Non-Admin!):
            # Launch portable sshd.exe -D directly as a WebOS Managed Service on port 22 (or 2222 if non-admin)!
            if not listening and not self.cancel_ev.is_set():
                svc_mgr = self.hooks.get("service_manager")
                ssh_port = 22 if has_admin else 2222
                if svc_mgr:
                    self._log("SSHD", f"⚡ 自动切换为便携独立守护模式启动 {sshd_exe} -D (:{ssh_port}) ...")
                    self._update_stage(sid, detail=f"正在以独立守护模式启动 {sshd_exe.name} (:{ssh_port})...")
                    ssh_run_dir = home / ".web-bridge" / "ssh"
                    ssh_run_dir.mkdir(parents=True, exist_ok=True)
                    host_key = ssh_run_dir / "ssh_host_ed25519_key"
                    if not host_key.is_file():
                        kg = sshd_exe.parent / "ssh-keygen.exe"
                        if kg.is_file():
                            subprocess.call(
                                [str(kg), "-t", "ed25519", "-N", "", "-f", str(host_key), "-q"],
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                creationflags=0x08000000 if os.name == "nt" else 0,
                            )
                    if host_key.is_file() and os.name == "nt":
                        cur_user = os.environ.get("USERNAME") or "cloudgame0"
                        subprocess.call(
                            [
                                "icacls.exe",
                                str(host_key),
                                "/inheritance:r",
                                "/grant:r",
                                f"{cur_user}:F",
                                "/grant:r",
                                "Administrators:F",
                                "/grant:r",
                                "SYSTEM:F",
                            ],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            creationflags=0x08000000,
                        )
                    user_auth_keys = home / ".ssh" / "authorized_keys"
                    user_auth_keys.parent.mkdir(parents=True, exist_ok=True)

                    def _fwd(p: Path) -> str:
                        return str(p).replace("\\", "/")

                    standalone_cfg = ssh_run_dir / "sshd_config"
                    standalone_log = ssh_run_dir / "sshd.log"
                    sftp_bin = sshd_exe.parent / "sftp-server.exe"
                    sftp_line = f"Subsystem sftp {_fwd(sftp_bin)}\n" if sftp_bin.is_file() else "Subsystem sftp internal-sftp\n"
                    cfg_body = (
                        f"Port {ssh_port}\n"
                        "ListenAddress 0.0.0.0\n"
                        f"HostKey {_fwd(host_key)}\n"
                        f"AuthorizedKeysFile {_fwd(user_auth_keys)}\n"
                        "PubkeyAuthentication yes\n"
                        "PasswordAuthentication no\n"
                        "StrictModes no\n"
                        + sftp_line
                    )
                    standalone_cfg.write_text(cfg_body, encoding="utf-8")

                    test_p = subprocess.run(
                        [str(sshd_exe), "-t", "-e", "-f", str(standalone_cfg)],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        creationflags=0x08000000 if os.name == "nt" else 0,
                    )
                    test_out = self.hooks["decode_console_line"](test_p.stdout or b"").strip()
                    if test_p.returncode != 0:
                        self._log("SSHD", f"sshd -t -e 失败 (rc={test_p.returncode}): {test_out or '(无输出)'}")
                    else:
                        run_cmd = (
                            f"& '{str(sshd_exe).replace(chr(39), chr(39)*2)}' -D -e "
                            f"-f '{str(standalone_cfg).replace(chr(39), chr(39)*2)}' "
                            f"-E '{str(standalone_log).replace(chr(39), chr(39)*2)}'"
                        )
                        svc_mgr.start_service(
                            {"id": "sshd-standalone", "name": f"OpenSSH Server (直链便携守护 :{ssh_port})", "command": run_cmd, "port": ssh_port},
                            str(home),
                        )
                        port_chk_ps = (
                            f"$l = Get-NetTCPConnection -LocalPort {ssh_port} -State Listen -ErrorAction SilentlyContinue; "
                            "Write-Output ('PORT_OK=' + $(if($l){'1'}else{'0'}))"
                        )
                        for _ in range(10):
                            time.sleep(0.4)
                            chk3 = self._run_ps_prelude(port_chk_ps, "SSHD", timeout_sec=15)
                            if "PORT_OK=1" in chk3:
                                listening = True
                                sshd_mode = f"standalone:{ssh_port}"
                                self._log("SSHD", f"✅ 直链 Win32-OpenSSH 独立守护已在端口 {ssh_port} 启动监听！")
                                break
                        if not listening and standalone_log.is_file():
                            tail = standalone_log.read_text(encoding="utf-8", errors="replace")[-600:].strip()
                            if tail:
                                self._log("SSHD", f"sshd.log: {tail}")

            username = os.environ.get("USERNAME") or "cloudgame0"
            key_cnt = len([ln for ln in pub_keys.splitlines() if ln.strip() and not ln.strip().startswith("#")])

            if listening:
                listen_p = 2222 if sshd_mode == "standalone:2222" else 22
                if listen_p != 22:
                    _ensure_ssh_firewall(listen_p)
                banner = _probe_ssh_banner(listen_p)
                if banner:
                    self._log("SSHD", f"✅ SSH 本地握手验证通过 (127.0.0.1:{listen_p}): {banner}")
                else:
                    self._log("SSHD", f"⚠️ 端口 {listen_p} 已监听但未读到 SSH-2.0 Banner（请检查 sshd 日志或防火墙）")

                # Optional ephemeral-key reverse SSH tunnel (writes vault private key -> connects -> shreds key immediately!)
                tunnel_info = None
                priv_key = str(deploy_profile.get("sshClientPrivateKey") or "").strip()
                tunnel_fn = self.hooks.get("start_ssh_reverse_tunnel")
                if cfg.get("enableReverseTunnel") and priv_key and callable(tunnel_fn):
                    t_host = str(deploy_profile.get("sshTunnelHost") or "flyjp").strip() or "flyjp"
                    self._log("SSHD", f"🚇 正在用保险箱专用私钥建立反向隧道 ({t_host}，连上即覆写销毁本机私钥)...")
                    tunnel_info = tunnel_fn(
                        host=t_host,
                        private_key=priv_key,
                        public_key=str(deploy_profile.get("sshClientPublicKey") or "").strip(),
                        ssh_config=ssh_cfg,
                        local_ssh_port=listen_p,
                        delete_key_after_connect=True,
                    )
                    if tunnel_info.get("ok"):
                        self._log("SSHD", f"✅ 反向隧道已连通 {t_host}，本机临时私钥已覆写销毁！")
                    else:
                        self._log("SSHD", f"⚠️ 反向隧道未连通 ({tunnel_info.get('error')})，临时私钥已销毁")

                mode_lbl = "系统服务" if sshd_mode == "service" else f"便携独立守护 (:{listen_p})"
                tun_suffix = " · 🚇 反向隧道在线(私钥已销毁)" if (tunnel_info and tunnel_info.get("ok")) else ""
                self._update_stage(
                    sid,
                    status="done",
                    finishedAt=int(time.time() * 1000),
                    detail=f"端口 {listen_p} 监听中 ({mode_lbl} · {sshd_origin}) · 已同步 {key_cnt} 条公钥{tun_suffix}",
                    meta={"port": listen_p, "mode": sshd_mode, "origin": sshd_origin, "username": username, "keysCount": key_cnt, "listening": True, "banner": banner, "reverseTunnel": bool(tunnel_info and tunnel_info.get("ok"))},
                )
            else:
                self._update_stage(
                    sid,
                    status="failed",
                    finishedAt=int(time.time() * 1000),
                    detail="直链 Win32-OpenSSH 服务与独立守护均未监听（请查看日志）",
                    meta={"port": 22, "username": username, "keysCount": key_cnt, "listening": False},
                )
        except Exception as exc:
            st = "cancelled" if self.cancel_ev.is_set() else "failed"
            self._log("SSHD", f"❌ SSHD 自动部署失败: {exc}")
            self._update_stage(sid, status=st, finishedAt=int(time.time() * 1000), detail=str(exc)[:140])

    def _stage_software(self, cfg: dict, deploy_profile: dict, custom_software: list, software_overrides: dict):
        sid = "software"
        if not cfg.get("enableSoftware", True):
            self._update_stage(sid, status="skipped", detail="未启用自动装机")
            return
        t0 = int(time.time() * 1000)
        self._update_stage(sid, status="running", startedAt=t0, finishedAt=None, detail="正在解析常用软件目录...")
        try:
            catalog_path = self.static_root / "config" / "software-catalog.json"
            catalog_items = []
            if catalog_path.is_file():
                raw = json.loads(catalog_path.read_text(encoding="utf-8"))
                catalog_items = raw.get("items") or []

            # Merge customSoftware + overrides
            by_id = {}
            for it in catalog_items:
                if isinstance(it, dict) and it.get("id"):
                    by_id[str(it["id"])] = dict(it)
            for it in (custom_software or []):
                if isinstance(it, dict) and it.get("id"):
                    by_id[str(it["id"])] = dict(it)
            for oid, ov in (software_overrides or {}).items():
                if oid in by_id and isinstance(ov, dict):
                    merged = dict(by_id[oid])
                    if isinstance(ov.get("direct"), dict):
                        merged["direct"] = {**(merged.get("direct") or {}), **ov["direct"]}
                    if isinstance(ov.get("scoop"), dict):
                        merged["scoop"] = {**(merged.get("scoop") or {}), **ov["scoop"]}
                    for k, v in ov.items():
                        if k not in ("direct", "scoop"):
                            merged[k] = v
                    by_id[oid] = merged

            want_ids = [
                str(x)
                for x in (cfg.get("softwareIds") or [])
                if str(x) and str(x) not in ("tailscale", "openssh")
            ]
            skipped_direct = []
            items = []
            for i in want_ids:
                if i not in by_id:
                    continue
                it = by_id[i]
                if not it.get("scoop"):
                    skipped_direct.append(str(it.get("name") or i))
                    continue
                items.append(it)
            if skipped_direct:
                self._log("Software", f"ℹ️ 点火流程已统一使用 Scoop 镜像，跳过仅直链软件（请在「📥 手动直链装机」卡片按需安装）: {', '.join(skipped_direct)}")
            if not items:
                self._update_stage(
                    sid,
                    status="skipped",
                    finishedAt=int(time.time() * 1000),
                    detail="未勾选 Scoop 软件（直链软件请在命令卡片手动安装）",
                    meta={"total": 0, "ok": 0, "failed": 0},
                )
                return

            names_preview = ", ".join(str(x.get("name") or x.get("id")) for x in items[:5])
            self._update_stage(sid, detail=f"Scoop 镜像装机中 ({len(items)} 项): {names_preview}")

            outcomes = self.hooks["deploy_software_items"](
                items=items,
                profile=deploy_profile,
                mode="scoop",
                mirror=str(cfg.get("softwareMirror") if cfg.get("softwareMirror") is not None else "https://ghfast.top/"),
                concurrency=max(1, min(6, int(cfg.get("softwareConcurrency") or 4))),
                auto_launch=bool(cfg.get("softwareAutoLaunch", True)),
                log_cb=self._log,
                cancel_ev=self.cancel_ev,
                child_procs=self.child_procs,
                child_lock=self.child_lock,
            )

            ok_names = [n for n, ok, _ in outcomes if ok]
            fail_items = [(n, err) for n, ok, err in outcomes if not ok]
            if len(fail_items) == 0:
                self._update_stage(
                    sid,
                    status="done",
                    finishedAt=int(time.time() * 1000),
                    detail=f"全部就绪 ({len(ok_names)}/{len(items)}): {', '.join(ok_names[:5])}",
                    meta={"total": len(items), "ok": len(ok_names), "failed": 0, "okNames": ok_names, "failedNames": []},
                )
            elif len(ok_names) > 0:
                f_names = [n for n, _ in fail_items]
                self._update_stage(
                    sid,
                    status="partial",
                    finishedAt=int(time.time() * 1000),
                    detail=f"部分完成 ({len(ok_names)}/{len(items)})，失败: {', '.join(f_names)}",
                    meta={"total": len(items), "ok": len(ok_names), "failed": len(fail_items), "okNames": ok_names, "failedNames": f_names},
                )
            else:
                f_names = [n for n, _ in fail_items]
                self._update_stage(
                    sid,
                    status="cancelled" if self.cancel_ev.is_set() else "failed",
                    finishedAt=int(time.time() * 1000),
                    detail=f"装机失败 ({len(fail_items)}/{len(items)}): {', '.join(f_names)}",
                    meta={"total": len(items), "ok": 0, "failed": len(fail_items), "okNames": [], "failedNames": f_names},
                )
        except Exception as exc:
            st = "cancelled" if self.cancel_ev.is_set() else "failed"
            self._log("Software", f"❌ 批量装机异常: {exc}")
            self._update_stage(sid, status=st, finishedAt=int(time.time() * 1000), detail=str(exc)[:140])

    def _stage_webos(self, cfg: dict, deploy_profile: dict):
        sid = "webos"
        if not cfg.get("enableWebos", True):
            self._update_stage(sid, status="skipped", detail="已跳过")
            return
        t0 = int(time.time() * 1000)
        self._update_stage(sid, status="running", startedAt=t0, finishedAt=None, detail="正在加载 Stage 3 插件并体检...")
        try:
            plugin_mgr = self.hooks.get("plugin_manager")
            svc_mgr = self.hooks.get("service_manager")
            listen_port = int(self.hooks["get_listen_port"]())

            # 1. Reload all Stage 3 plugins
            loaded_plugins = []
            if plugin_mgr:
                loaded_plugins = plugin_mgr.reload()
                ok_p = [p for p in loaded_plugins if p.get("ok")]
                self._log("WebOS", f"🧩 已热加载 {len(ok_p)} 个 Stage 3 插件: {', '.join(p['id'] for p in ok_p)}")

            # 2. Auto-start configured managed services
            started_svcs = 0
            auto_svcs = cfg.get("autoStartServices") or []
            if svc_mgr and isinstance(auto_svcs, list) and auto_svcs:
                existing = {s.get("name"): s for s in svc_mgr.list_services()}
                home = str(self.hooks["get_sandbox_user_home"]())
                for spec in auto_svcs:
                    if self.cancel_ev.is_set():
                        break
                    if not isinstance(spec, dict) or not spec.get("name") or not spec.get("command"):
                        continue
                    ex = existing.get(spec["name"])
                    if ex and ex.get("running"):
                        self._log("WebOS", f"🔄 托管服务已在运行: {spec['name']} (PID {ex.get('pid')})")
                        started_svcs += 1
                        continue
                    res = svc_mgr.start_service(spec, home)
                    self._log("WebOS", f"🚀 已拉起托管服务: {res['name']} (PID {res.get('pid')})")
                    started_svcs += 1

            # 3. Optional Sandbox Defender Uninstall (runs ONLY uninstall.ps1; install/checkHealth remain manual)
            if cfg.get("runSandboxCheck", False) and not self.cancel_ev.is_set():
                defender_dir = Path(r"D:\CloudGameBundle\apps\defender\current")
                uninst_ps1 = defender_dir / "uninstall.ps1"
                if uninst_ps1.is_file():
                    self._update_stage(sid, detail="正在执行沙箱组件卸载 (仅 uninstall.ps1)...")
                    self._log("WebOS", "🧹 检测到沙箱 Defender 目录，仅执行 uninstall.ps1（不自动跑 install/checkHealth）...")
                    chk_ps = (
                        "$ErrorActionPreference='Continue';"
                        "$d='D:\\CloudGameBundle\\apps\\defender\\current';"
                        "Set-Location -LiteralPath $d;"
                        "Write-Output '=== uninstall.ps1 ===';"
                        "& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $d 'uninstall.ps1') 2>&1|Out-String|Write-Output"
                    )
                    try:
                        self._run_ps_prelude(chk_ps, "SandboxUninstall", timeout_sec=180)
                    except Exception as exc:
                        self._log("WebOS", f"⚠️ uninstall.ps1 返回异常: {exc}")
                else:
                    self._log("WebOS", "ℹ️ 未检测到 D:\\CloudGameBundle\\apps\\defender\\current\\uninstall.ps1，已跳过")

            # 4. Global custom postScript (if not already run inside software deploy)
            post_script = str(deploy_profile.get("postScript") or "").strip()
            if post_script and not cfg.get("enableSoftware", True) and not self.cancel_ev.is_set():
                self._log("WebOS", "执行全局收尾脚本 postScript...")
                self._run_ps_prelude(post_script, "PostScript", timeout_sec=300)

            # 5. Run Stage 3 Sandbox Doctor plugin if loaded
            doctor_info = None
            if plugin_mgr:
                try:
                    doctor_info = plugin_mgr.dispatch_get(
                        "/api/ext/doctor",
                        {},
                        self.hooks["get_plugin_ctx"](),
                    )
                except Exception:
                    doctor_info = None

            # 6. Build unified Ready Summary
            ts = self.hooks["get_tailscale_status"]()
            ts_ip = str(ts.get("selfIp") or "") if str(ts.get("selfIp") or "").startswith("100.") else ""
            ts_short = str(ts.get("selfShortName") or "").strip() if ts.get("magicDnsSuffix") else ""
            ts_dns = str(ts.get("selfDnsName") or "").strip()
            ssh_target = ts_short or ts_ip or "127.0.0.1"
            username = os.environ.get("USERNAME") or "cloudgame0"
            ts_stage = next((s for s in self.stages if s["id"] == "tailscale"), {})
            auth_url = (ts_stage.get("meta") or {}).get("authUrl") or ts.get("authUrl") or ""

            apps_scan = self.hooks["scan_known_apps"]()
            installed_apps = [a["name"] for a in (apps_scan.get("known") or []) if a.get("installed")]
            ok_plugins = [p["id"] for p in loaded_plugins if p.get("ok")]

            summary = {
                "pcUrl": f"http://127.0.0.1:{listen_port}/",
                "mumuUrl": f"http://10.0.2.2:{listen_port}/",
                "tsIp": ts_ip,
                "tsShortName": ts_short,
                "tsDnsName": ts_dns,
                "tsDnsUrl": f"http://{ts_short}:{listen_port}/" if ts_short else "",
                "tsUrl": f"http://{ts_ip}:{listen_port}/" if ts_ip else "",
                "sshCmd": f"ssh {username}@{ssh_target}",
                "authUrl": auth_url,
                "installedAppsCount": len(installed_apps),
                "installedApps": installed_apps,
                "pluginsLoaded": len(ok_plugins),
                "servicesStarted": started_svcs,
                "doctorScore": (doctor_info or {}).get("score") if isinstance(doctor_info, dict) else None,
            }
            with self.lock:
                self.summary = summary

            score_str = f" · 体检 {summary['doctorScore']}" if summary.get("doctorScore") else ""
            ts_label = f"{summary['tsDnsUrl']} ({ts_ip})" if summary.get("tsDnsUrl") else summary.get("tsUrl")
            self._log(
                "WebOS",
                f"🎉 WebOS 平台点火收官：插件 {len(ok_plugins)} 个 · 已装软件 {len(installed_apps)} 个"
                + (f" · Tailscale {ts_label}" if ts_ip else ""),
            )
            self._update_stage(
                sid,
                status="done",
                finishedAt=int(time.time() * 1000),
                detail=f"插件 {len(ok_plugins)} 个 · 识别软件 {len(installed_apps)} 个{score_str}",
                meta={"plugins": ok_plugins, "doctorScore": summary.get("doctorScore")},
            )
        except Exception as exc:
            st = "cancelled" if self.cancel_ev.is_set() else "failed"
            self._log("WebOS", f"❌ 扩展组件阶段异常: {exc}")
            self._update_stage(sid, status=st, finishedAt=int(time.time() * 1000), detail=str(exc)[:140])

    # ── Orchestrator Lifecycle ─────────────────────────────────────────────

    def start(self, req_body: dict = None, stage_filter: set = None) -> dict:
        with self.lock:
            if self.status == "running":
                return {"ok": True, "started": False, "alreadyRunning": True, "state": self._snapshot_locked()}

            cfg, deploy_profile, custom_software, software_overrides = self._resolve_effective_inputs(req_body)
            if stage_filter:
                # Explicit retry / per-stage refresh (the ↻ button on a stage card) must run the
                # stage even when its blueprint toggle is off (e.g. Stage 2A was unchecked earlier).
                _stage_toggle = {
                    "kernel": "enableKernel",
                    "sshd": "enableSshd",
                    "software": "enableSoftware",
                    "webos": "enableWebos",
                }
                for _sid, _key in _stage_toggle.items():
                    if _sid in stage_filter:
                        cfg[_key] = True
            self.config = cfg
            self.deploy_profile = deploy_profile
            self._save_profile(cfg, deploy_profile)

            self.cancel_ev.clear()
            with self.child_lock:
                self.child_procs.clear()

            if stage_filter is None:
                self.run_id = "ign_" + time.strftime("%H%M%S") + "_" + uuid.uuid4().hex[:4]
                self.stages = self._make_fresh_stages()
                self.summary = {}
                self.log_lines = []
                try:
                    self.log_path.write_text("", encoding="utf-8")
                except OSError:
                    pass
            else:
                # Retry mode: reset only targeted stages
                for s in self.stages:
                    if s["id"] in stage_filter:
                        s["status"] = "pending"
                        s["detail"] = "等待重试..."
                        s["startedAt"] = None
                        s["finishedAt"] = None
                        s["durationMs"] = 0

            self.status = "running"
            self.started_at = int(time.time() * 1000)
            self.finished_at = None
            self._persist_state_locked()
            init_snap = self._snapshot_locked()

        self._broadcast("snapshot", init_snap)

        def runner():
            def should_run(stage_id: str) -> bool:
                return stage_filter is None or stage_id in stage_filter

            self._log(
                "Ignition",
                f"🚀 多级火箭全自动点火启动 (runId={self.run_id}"
                + (f", retry={','.join(sorted(stage_filter))}" if stage_filter else ", full pipeline")
                + ")",
            )
            try:
                # Wave 1: Kernel & CLI
                if should_run("kernel") and not self.cancel_ev.is_set():
                    self._stage_kernel(cfg, deploy_profile)

                # Wave 2: Scoop mirror & Software Fleet FIRST (ensures Scoop + PATH + mirrors are ready)
                if should_run("software") and not self.cancel_ev.is_set():
                    self._stage_software(cfg, deploy_profile, custom_software, software_overrides)

                # Wave 3: SSHD & Reverse Tunnel AFTER Scoop environment is ready
                if should_run("sshd") and not self.cancel_ev.is_set():
                    self._stage_sshd(cfg, deploy_profile)

                # Wave 4: Stage 4 Plugins, Services & Final Ready Report
                if (should_run("webos") or stage_filter is not None) and not self.cancel_ev.is_set():
                    self._stage_webos(cfg, deploy_profile)
            finally:
                with self.lock:
                    self.finished_at = int(time.time() * 1000)
                    statuses = [s["status"] for s in self.stages]
                    if self.cancel_ev.is_set():
                        for s in self.stages:
                            if s["status"] in ("pending", "running"):
                                s["status"] = "cancelled"
                                s["detail"] = "已手动中止"
                        self.status = "cancelled"
                    elif any(st == "failed" for st in statuses):
                        self.status = "partial" if any(st == "done" for st in statuses) else "failed"
                    elif any(st in ("action_required", "partial", "blocked") for st in statuses):
                        self.status = "action_required" if "action_required" in statuses else "partial"
                    else:
                        self.status = "done"
                    self._persist_state_locked()
                    final_snap = self._snapshot_locked()
                self._log("Ignition", f"=== 点火流程结束 · 状态={final_snap['status']} · 总耗时={round(final_snap['durationMs']/1000, 1)}s ===")
                self._broadcast("done", final_snap)

        self._thread = threading.Thread(target=runner, daemon=True)
        self._thread.start()
        return {"ok": True, "started": True, "state": init_snap}

    def retry(self, stage_id: str = "") -> dict:
        with self.lock:
            if self.status == "running":
                return {"ok": False, "error": "Ignition is currently running"}
            if stage_id:
                targets = {stage_id}
            else:
                targets = {
                    s["id"]
                    for s in self.stages
                    if s["status"] in ("failed", "action_required", "partial", "cancelled", "pending")
                }
        if not targets:
            return {"ok": True, "started": False, "message": "所有阶段均已就绪，无需重试", "state": self.get_snapshot()}
        return self.start(req_body={}, stage_filter=targets)

    def stop(self) -> dict:
        self.cancel_ev.set()
        killed = 0
        with self.child_lock:
            procs = list(self.child_procs)
        for p in procs:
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
                    killed += 1
                except OSError:
                    pass
        self._log("Ignition", f"⏹ 收到中止指令，已终止 {killed} 个子进程")
        return {"ok": True, "killed": killed, "state": self.get_snapshot()}
