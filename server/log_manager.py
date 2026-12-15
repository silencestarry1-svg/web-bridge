#!/usr/bin/env python3
"""
Web Bridge Log Watchlist, Windows System Event Collector, & Scheduled Remote Archiver.
- Pure Python 3.7+ stdlib only (no third-party packages).
- Persists watch list & schedule config in ~/.web-bridge/log-watch.json (never stores private keys on disk).
- Supports incremental byte-offset archival + gzip tar bundling to avoid re-uploading 50MB+ logs.
- Pushes snapshots to remote SSH servers (e.g., flyjp) using ephemeral zero-residual vault keys or default SSH keys,
  optionally appending incremental chunks to remote `live/<category>/<file>.log` for instant `tail`/`grep`.
- Also supports HTTP POST webhook archival or local-only compressed snapshots.
"""

import base64
import io
import json
import os
import re
import socket
import subprocess
import tarfile
import threading
import time
import urllib.request
import uuid
from pathlib import Path


DEFAULT_ARCHIVE_CONFIG = {
    "enabled": False,
    "intervalSec": 30,
    "mode": "incremental",  # incremental | tail
    "initialTailKb": 512,
    "maxBytesPerFileMb": 8,
    "redactSecrets": True,
    "localKeepCount": 24,
    "remoteType": "ssh",  # ssh | http | local_only
    "sshHost": "flyjp",
    "sshRemoteDir": "~/wb-logs",
    "appendRemoteLogs": True,
    "httpUrl": "",
    "httpHeader": "",
}

SANDBOX_KNOWN_LOGS = [
    ("cg-gsm", "LightStreamer GSM", r"D:\CloudGameBundle\logs\lightStreamer\gsm.log", "sandbox", True),
    ("cg-ls0", "LightStreamer 主日志", r"D:\CloudGameBundle\logs\lightStreamer\lightStreamer0.log", "sandbox", True),
    ("cg-mls", "LightStreamer MLS", r"D:\CloudGameBundle\logs\lightStreamer\mls.log", "sandbox", True),
    ("cg-xrtc", "XRTC SDK", r"D:\CloudGameBundle\logs\lightStreamer\xrtc_sdk\xrtc_sdk.log", "sandbox", True),
    ("cg-vmagent", "CGVMAgent 主日志", r"D:\CloudGameBundle\logs\cgvmagent\cgvmagent.log", "sandbox", True),
    ("cg-vmagent-err", "CGVMAgent Supervisor Err", r"D:\CloudGameBundle\logs\cgvmagent\cgvmagent-supervisor.err.log", "sandbox", True),
    ("cg-instagent", "CGInstanceAgent 主日志", r"D:\CloudGameBundle\apps\cginstanceagent\current\logs\cginstanceagent.log", "sandbox", True),
    ("cg-metrics", "CGVMMetrics", r"D:\CloudGameBundle\apps\cgvmmetrics\current\logs\app.log", "sandbox", True),
    ("cg-supervisord", "Supervisord 主日志", r"D:\CloudGameBundle\logs\supervisord\supervisord.log", "sandbox", True),
    ("cg-tm", "TaskManager 日志", r"D:\CloudGameBundle\apps\task_manager\current\logs\task_manager.log", "sandbox", True),
    ("cg-tm-err", "TaskManager Supervisor Err", r"D:\CloudGameBundle\logs\task_manager\task_manager-supervisor.err.log", "sandbox", True),
    ("cg-defender-uninst", "Defender Uninstall Log", r"D:\CloudGameBundle\apps\defender\current\uninstall.log", "sandbox", True),
]


def _safe_slug(text: str, fallback: str = "item") -> str:
    s = re.sub(r"[^A-Za-z0-9._-]+", "_", str(text or "").strip()).strip("._-")
    return (s or fallback)[:64]


def _safe_remote_dir(raw: str) -> str:
    s = str(raw or "~/wb-logs").strip()
    if not s:
        return "~/wb-logs"
    # Allow ~/, /, alphanumeric, _, -, ., /
    if not re.fullmatch(r"[~./A-Za-z0-9_-]+", s) or ".." in s:
        return "~/wb-logs"
    return s.rstrip("/") or "~/wb-logs"


def _is_likely_binary(raw: bytes) -> bool:
    if not raw:
        return False
    sample = raw[:4096]
    if b"\x00" in sample:
        return True
    return False


class LogWatchManager:
    def __init__(self, state_dir: Path, static_root: Path, hooks: dict):
        self.state_dir = Path(state_dir)
        self.static_root = Path(static_root)
        self.hooks = hooks or {}

        self.config_path = self.state_dir / "log-watch.json"
        self.snapshots_dir = self.state_dir / "log-snapshots"
        self.archives_dir = self.state_dir / "log-archives"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.snapshots_dir.mkdir(parents=True, exist_ok=True)
        self.archives_dir.mkdir(parents=True, exist_ok=True)

        self._lock = threading.RLock()
        self._push_lock = threading.Lock()
        self._wake_ev = threading.Event()
        self._stop_ev = threading.Event()

        # Strictly RAM-only credentials (NEVER persisted to disk or returned via GET)
        self._mem_ssh_priv_key = ""
        self._mem_ssh_config = ""

        self._pushing = False
        self._next_run_at = 0.0
        self._last_push = None
        self._ack_version = 0
        self._last_ack = None

        self.data = self._load_or_seed()
        self._thread = threading.Thread(target=self._scheduler_loop, name="wb-log-archiver", daemon=True)
        self._thread.start()

    # ── Hook Helpers ─────────────────────────────────────────────────────

    def _home(self) -> Path:
        fn = self.hooks.get("get_home")
        return Path(fn()) if fn else Path.home()

    def _redact(self, text: str) -> str:
        fn = self.hooks.get("redact_secrets")
        return fn(text) if fn else text

    def _decode(self, raw: bytes):
        fn = self.hooks.get("decode_bytes_smart")
        if fn:
            return fn(raw)
        return raw.decode("utf-8", errors="replace"), "utf-8"

    def _resolve_ssh(self) -> str:
        fn = self.hooks.get("resolve_ssh_exe")
        if fn:
            p = fn()
            if p:
                return p
        return "ssh.exe" if os.name == "nt" else "ssh"

    def _shred_file(self, p: Path):
        fn = self.hooks.get("shred_file")
        if fn:
            fn(p)
            return
        try:
            if p.exists():
                sz = p.stat().st_size
                with open(str(p), "r+b") as fh:
                    fh.write(b"\x00" * max(64, sz))
                    fh.flush()
                p.unlink()
        except OSError:
            try:
                if p.exists():
                    p.unlink()
            except OSError:
                pass

    def _hostname(self) -> str:
        return _safe_slug(socket.gethostname(), "host")

    # ── Persistence & Seeding ────────────────────────────────────────────

    def _build_default_items(self) -> list:
        home = self._home()
        wb_server_log = self.static_root / "server.log"
        if not wb_server_log.exists():
            alt = home / "Tools" / "web-bridge" / "server.log"
            wb_server_log = alt if alt.exists() else wb_server_log

        items = [
            {
                "id": "wb-server",
                "name": "WebOS 主服务 (server.log)",
                "category": "webos",
                "kind": "file",
                "path": str(wb_server_log),
                "eventChannel": "",
                "enabled": True,
                "pinned": True,
            },
            {
                "id": "wb-ignition",
                "name": "多级点火日志 (ignition.log)",
                "category": "webos",
                "kind": "file",
                "path": str(self.state_dir / "ignition.log"),
                "eventChannel": "",
                "enabled": True,
                "pinned": True,
            },
            {
                "id": "wb-keeper",
                "name": "Keeper 守护日志 (keeper.log)",
                "category": "webos",
                "kind": "file",
                "path": str(self.state_dir / "keeper" / "keeper.log"),
                "eventChannel": "",
                "enabled": True,
                "pinned": True,
            },
        ]

        if os.name == "nt":
            items.extend([
                {
                    "id": "win-system",
                    "name": "Windows 系统关键事件 (System)",
                    "category": "system",
                    "kind": "win_event",
                    "path": str(self.snapshots_dir / "win_System.log"),
                    "eventChannel": "System",
                    "enabled": True,
                    "pinned": True,
                },
                {
                    "id": "win-application",
                    "name": "Windows 应用异常事件 (Application)",
                    "category": "system",
                    "kind": "win_event",
                    "path": str(self.snapshots_dir / "win_Application.log"),
                    "eventChannel": "Application",
                    "enabled": True,
                    "pinned": False,
                },
            ])

        for sid, sname, spath, scat, senabled in SANDBOX_KNOWN_LOGS:
            if os.path.isfile(spath):
                items.append({
                    "id": sid,
                    "name": sname,
                    "category": scat,
                    "kind": "file",
                    "path": spath,
                    "eventChannel": "",
                    "enabled": senabled,
                    "pinned": sid in ("cg-gsm", "cg-vmagent", "cg-instagent", "cg-ls0"),
                })

        return items

    def _load_or_seed(self) -> dict:
        if self.config_path.is_file():
            try:
                raw = json.loads(self.config_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    cfg = dict(DEFAULT_ARCHIVE_CONFIG)
                    cfg.update(raw.get("archive") or {})
                    # Strip any accidentally saved secret fields
                    cfg.pop("sshPrivateKey", None)
                    # Migrate legacy untouched 180s default -> 30s
                    if int(cfg.get("intervalSec") or 0) == 180 and not cfg.get("enabled") and not (raw.get("history") or []):
                        cfg["intervalSec"] = 30
                    items = raw.get("items")
                    if not isinstance(items, list) or len(items) == 0:
                        items = self._build_default_items()
                    else:
                        # Auto-append newly discovered known sandbox logs if D:\CloudGameBundle exists and wasn't seeded yet
                        existing_paths = set(str(it.get("path") or "").lower() for it in items)
                        for sid, sname, spath, scat, senabled in SANDBOX_KNOWN_LOGS:
                            if spath.lower() not in existing_paths and os.path.isfile(spath):
                                items.append({
                                    "id": sid,
                                    "name": sname,
                                    "category": scat,
                                    "kind": "file",
                                    "path": spath,
                                    "eventChannel": "",
                                    "enabled": senabled,
                                    "pinned": sid in ("cg-gsm", "cg-vmagent", "cg-instagent", "cg-ls0"),
                                })
                    return {
                        "version": 1,
                        "items": items,
                        "archive": cfg,
                        "offsets": raw.get("offsets") if isinstance(raw.get("offsets"), dict) else {},
                        "history": raw.get("history") if isinstance(raw.get("history"), list) else [],
                    }
            except Exception:
                pass

        data = {
            "version": 1,
            "items": self._build_default_items(),
            "archive": dict(DEFAULT_ARCHIVE_CONFIG),
            "offsets": {},
            "history": [],
        }
        self._save_locked(data)
        return data

    def _save_locked(self, data_obj=None):
        target = data_obj if data_obj is not None else self.data
        # Ensure RAM-only keys are never persisted
        if isinstance(target.get("archive"), dict):
            target["archive"].pop("sshPrivateKey", None)
        tmp = self.config_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(target, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(self.config_path))

    # ── Runtime RAM-only SSH Key Arming ──────────────────────────────────

    def set_runtime_ssh_key(self, private_key: str = "", ssh_config: str = ""):
        clean_pk = str(private_key or "").replace("\r\n", "\n").strip()
        clean_cfg = str(ssh_config or "").replace("\r\n", "\n").strip()
        with self._lock:
            if clean_pk:
                self._mem_ssh_priv_key = clean_pk
            if clean_cfg:
                self._mem_ssh_config = clean_cfg
        if clean_cfg:
            self._ensure_ssh_config_written(clean_cfg)

    def _ensure_ssh_config_written(self, cfg_text: str):
        clean_cfg = str(cfg_text or "").replace("\r\n", "\n").strip()
        if not clean_cfg:
            return
        try:
            ssh_dir = self._home() / ".ssh"
            ssh_dir.mkdir(parents=True, exist_ok=True)
            cfg_path = ssh_dir / "config"
            cfg_path.write_text(clean_cfg + "\n", encoding="utf-8")
        except OSError:
            pass

    def has_armed_ssh_key(self) -> bool:
        with self._lock:
            if bool(self._mem_ssh_priv_key):
                return True
        # Also check if host already has a local default key
        ssh_dir = self._home() / ".ssh"
        for name in ("id_ed25519", "id_rsa", "id_ecdsa"):
            if (ssh_dir / name).is_file():
                return True
        return False

    # ── Windows Event Log Collector ──────────────────────────────────────

    def refresh_win_event_snapshot(self, channel: str = "System", max_events: int = 160) -> dict:
        ch = str(channel or "System").strip()
        if not re.fullmatch(r"[A-Za-z0-9 _/.-]{1,80}", ch):
            return {"ok": False, "error": f"Invalid event log channel: {ch}"}
        out_path = self.snapshots_dir / f"win_{_safe_slug(ch, 'Event')}.log"
        if os.name != "nt":
            out_path.write_text(f"[info] Windows Event Log '{ch}' is only available on Windows.\n", encoding="utf-8")
            return {"ok": True, "path": str(out_path), "size": out_path.stat().st_size, "channel": ch}

        cnt = max(20, min(500, int(max_events or 160)))
        flags = 0x08000000
        try:
            proc = subprocess.run(
                ["wevtutil.exe", "qe", ch, f"/c:{cnt}", "/rd:true", "/f:text"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=18,
                creationflags=flags,
            )
            raw_out = proc.stdout or b""
            txt, _ = self._decode(raw_out)
            txt = txt.replace("\x00", "")
            if proc.returncode != 0 and not txt.strip():
                err_txt, _ = self._decode(proc.stderr or b"")
                txt = f"[wevtutil exit={proc.returncode}] {err_txt.strip()}\n"
            else:
                # Reverse event blocks so newest event sits at the bottom for natural tail viewing
                blocks = [b.strip() for b in re.split(r"(?=^Event\[\d+\]:)", txt, flags=re.MULTILINE) if b.strip()]
                if len(blocks) > 1:
                    blocks.reverse()
                    txt = "\n\n".join(blocks) + "\n"
            header = (
                f"=== Windows Event Log: {ch} | Snapshot: {time.strftime('%Y-%m-%d %H:%M:%S')} | Max: {cnt} ===\n\n"
            )
            safe_txt = self._redact(header + txt)
            out_path.write_text(safe_txt, encoding="utf-8")
            st = out_path.stat()
            return {"ok": True, "path": str(out_path), "size": st.st_size, "mtime": st.st_mtime, "channel": ch}
        except Exception as exc:
            err_msg = f"[win-event error] {ch}: {exc}\n"
            try:
                out_path.write_text(err_msg, encoding="utf-8")
            except OSError:
                pass
            return {"ok": False, "path": str(out_path), "error": str(exc), "channel": ch}

    # ── Watchlist CRUD & Discovery ───────────────────────────────────────

    def _enrich_item(self, item: dict, now_ts: float) -> dict:
        out = dict(item)
        p = Path(str(item.get("path") or ""))
        if item.get("kind") == "win_event" and not p.exists():
            # Ensure snapshot path is canonical
            ch = str(item.get("eventChannel") or "System")
            p = self.snapshots_dir / f"win_{_safe_slug(ch, 'Event')}.log"
            out["path"] = str(p)
        exists = False
        size = 0
        mtime = 0.0
        try:
            if p.is_file():
                st = p.stat()
                exists = True
                size = st.st_size
                mtime = st.st_mtime
        except OSError:
            pass
        age_sec = int(max(0, now_ts - mtime)) if exists and mtime > 0 else None
        out["exists"] = exists
        out["size"] = size
        out["mtime"] = int(mtime) if mtime else 0
        out["ageSec"] = age_sec
        out["active"] = bool(exists and age_sec is not None and age_sec <= 120)
        out["lastPushedOffset"] = int((self.data.get("offsets") or {}).get(item.get("id"), 0))
        return out

    def get_watchlist_payload(self) -> dict:
        now_ts = time.time()
        with self._lock:
            items = [self._enrich_item(it, now_ts) for it in self.data.get("items", [])]
            archive_cfg = dict(self.data.get("archive") or DEFAULT_ARCHIVE_CONFIG)
            history = list(self.data.get("history") or [])[:30]
            mem_key_armed = bool(self._mem_ssh_priv_key)
            next_run = int(self._next_run_at) if (archive_cfg.get("enabled") and self._next_run_at > 0) else 0
            pushing = self._pushing
            last_push = self._last_push

        local_archives = self.list_local_archives()
        return {
            "ok": True,
            "hostname": self._hostname(),
            "items": items,
            "archive": archive_cfg,
            "scheduler": {
                "enabled": bool(archive_cfg.get("enabled")),
                "pushing": pushing,
                "nextRunAt": next_run,
                "memKeyArmed": mem_key_armed,
                "sshKeyReady": self.has_armed_ssh_key(),
                "lastPush": last_push or (history[0] if history else None),
            },
            "history": history,
            "localArchives": local_archives,
        }

    def add_item(self, payload: dict) -> dict:
        kind = str(payload.get("kind") or "file").strip().lower()
        if kind not in ("file", "win_event"):
            kind = "file"
        category = str(payload.get("category") or "custom").strip().lower()
        if category not in ("webos", "system", "sandbox", "custom"):
            category = "custom"

        if kind == "win_event":
            ch = str(payload.get("eventChannel") or "System").strip()
            if not ch:
                return {"ok": False, "error": "请填写 Windows 事件通道名（如 System / Application）"}
            path_str = str(self.snapshots_dir / f"win_{_safe_slug(ch, 'Event')}.log")
            name = str(payload.get("name") or f"Windows 事件 ({ch})").strip()
        else:
            path_str = str(payload.get("path") or "").strip()
            if not path_str:
                return {"ok": False, "error": "请填写日志文件路径"}
            name = str(payload.get("name") or Path(path_str).name or "自定义日志").strip()
            ch = ""

        with self._lock:
            for existing in self.data["items"]:
                if str(existing.get("path") or "").lower() == path_str.lower():
                    return {"ok": False, "error": f"该日志已在监控列表中：{existing.get('name')}"}
            item_id = _safe_slug(payload.get("id") or f"{category}-{uuid.uuid4().hex[:6]}", "log")
            item = {
                "id": item_id,
                "name": name[:80],
                "category": category,
                "kind": kind,
                "path": path_str,
                "eventChannel": ch,
                "enabled": bool(payload.get("enabled", True)),
                "pinned": bool(payload.get("pinned", False)),
            }
            self.data["items"].append(item)
            self._save_locked()
        if kind == "win_event":
            self.refresh_win_event_snapshot(ch)
        return {"ok": True, "item": item}

    def update_item(self, payload: dict) -> dict:
        item_id = str(payload.get("id") or "").strip()
        if not item_id:
            return {"ok": False, "error": "Missing item id"}
        with self._lock:
            for it in self.data["items"]:
                if it.get("id") == item_id:
                    for key in ("name", "path", "category", "eventChannel"):
                        if key in payload and payload[key] is not None:
                            it[key] = str(payload[key]).strip()
                    if "enabled" in payload:
                        it["enabled"] = bool(payload["enabled"])
                    if "pinned" in payload:
                        it["pinned"] = bool(payload["pinned"])
                    self._save_locked()
                    return {"ok": True, "item": dict(it)}
        return {"ok": False, "error": f"Log watch item not found: {item_id}"}

    def delete_item(self, item_id: str) -> dict:
        iid = str(item_id or "").strip()
        with self._lock:
            before = len(self.data["items"])
            self.data["items"] = [it for it in self.data["items"] if it.get("id") != iid]
            self.data.get("offsets", {}).pop(iid, None)
            if len(self.data["items"]) == before:
                return {"ok": False, "error": f"Item not found: {iid}"}
            self._save_locked()
        return {"ok": True, "id": iid}

    def discover_logs(self, root_dir: str = "", auto_add: bool = False, max_items: int = 40) -> dict:
        roots = []
        if str(root_dir or "").strip():
            roots.append(str(root_dir).strip())
        else:
            for d in (r"D:\CloudGameBundle", r"D:\logs", str(self.state_dir), str(self.static_root)):
                if os.path.isdir(d):
                    roots.append(d)

        found = []
        seen_paths = set()
        for rdir in roots:
            if not os.path.isdir(rdir):
                continue
            for r, dirs, files in os.walk(rdir):
                depth = r[len(rdir):].count(os.sep)
                if depth > 4:
                    dirs[:] = []
                    continue
                # Skip noisy dirs
                dirs[:] = [d for d in dirs if d.lower() not in (".git", "node_modules", "__pycache__", "log-archives", "log-snapshots")]
                for fn in files:
                    low = fn.lower()
                    if low.endswith(".gz") or low.endswith(".zip") or low.endswith(".tar"):
                        continue
                    if not (low.endswith(".log") or low.endswith(".err") or low.endswith(".out")):
                        continue
                    fp = os.path.join(r, fn)
                    low_fp = fp.lower()
                    if low_fp in seen_paths:
                        continue
                    seen_paths.add(low_fp)
                    try:
                        st = os.stat(fp)
                        if st.st_size <= 0:
                            continue
                        cat = "sandbox" if low_fp.startswith("d:\\cloudgamebundle") else ("webos" if "web-bridge" in low_fp else "custom")
                        found.append({
                            "path": fp,
                            "name": f"{Path(r).parent.name}/{fn}" if Path(r).name.lower() in ("log", "logs") else fn,
                            "category": cat,
                            "size": st.st_size,
                            "mtime": int(st.st_mtime),
                        })
                    except OSError:
                        pass

        found.sort(key=lambda x: x["mtime"], reverse=True)
        found = found[:max(1, min(80, int(max_items or 40)))]

        added = []
        with self._lock:
            existing_lower = set(str(it.get("path") or "").lower() for it in self.data["items"])
            for cand in found:
                cand["alreadyWatched"] = cand["path"].lower() in existing_lower
                if auto_add and not cand["alreadyWatched"]:
                    new_it = {
                        "id": _safe_slug(f"disc-{Path(cand['path']).stem}-{uuid.uuid4().hex[:4]}", "disc"),
                        "name": cand["name"][:80],
                        "category": cand["category"],
                        "kind": "file",
                        "path": cand["path"],
                        "eventChannel": "",
                        "enabled": True,
                        "pinned": False,
                    }
                    self.data["items"].append(new_it)
                    existing_lower.add(cand["path"].lower())
                    cand["alreadyWatched"] = True
                    added.append(new_it)
            if added:
                self._save_locked()

        return {"ok": True, "discovered": found, "addedCount": len(added), "added": added}

    # ── Archive Config & Local Snapshots ─────────────────────────────────

    def update_archive_config(self, payload: dict) -> dict:
        if payload.get("sshPrivateKey") or payload.get("sshConfig"):
            self.set_runtime_ssh_key(payload.get("sshPrivateKey", ""), payload.get("sshConfig", ""))

        with self._lock:
            cfg = dict(self.data.get("archive") or DEFAULT_ARCHIVE_CONFIG)
            was_enabled = bool(cfg.get("enabled"))
            if "enabled" in payload:
                cfg["enabled"] = bool(payload["enabled"])
            if "intervalSec" in payload:
                cfg["intervalSec"] = max(15, min(86400, int(payload["intervalSec"] or 30)))
            if "mode" in payload and payload["mode"] in ("incremental", "tail"):
                cfg["mode"] = payload["mode"]
            if "initialTailKb" in payload:
                cfg["initialTailKb"] = max(16, min(16384, int(payload["initialTailKb"] or 512)))
            if "maxBytesPerFileMb" in payload:
                cfg["maxBytesPerFileMb"] = max(1, min(32, int(payload["maxBytesPerFileMb"] or 8)))
            if "redactSecrets" in payload:
                cfg["redactSecrets"] = bool(payload["redactSecrets"])
            if "localKeepCount" in payload:
                cfg["localKeepCount"] = max(3, min(100, int(payload["localKeepCount"] or 24)))
            if "remoteType" in payload and payload["remoteType"] in ("ssh", "http", "local_only"):
                cfg["remoteType"] = payload["remoteType"]
            if "sshHost" in payload:
                cfg["sshHost"] = str(payload["sshHost"] or "flyjp").strip() or "flyjp"
            if "sshRemoteDir" in payload:
                cfg["sshRemoteDir"] = _safe_remote_dir(payload["sshRemoteDir"])
            if "appendRemoteLogs" in payload:
                cfg["appendRemoteLogs"] = bool(payload["appendRemoteLogs"])
            if "httpUrl" in payload:
                cfg["httpUrl"] = str(payload["httpUrl"] or "").strip()
            if "httpHeader" in payload:
                cfg["httpHeader"] = str(payload["httpHeader"] or "").strip()

            self.data["archive"] = cfg
            if cfg["enabled"]:
                if (not was_enabled) or payload.get("pushImmediately"):
                    self._next_run_at = time.time() + 1.5
                else:
                    self._next_run_at = time.time() + cfg["intervalSec"]
            else:
                self._next_run_at = 0.0
            self._save_locked()

        self._wake_ev.set()
        return self.get_watchlist_payload()

    def list_local_archives(self) -> list:
        out = []
        try:
            for p in sorted(self.archives_dir.glob("*.tar.gz"), key=lambda x: x.stat().st_mtime, reverse=True)[:30]:
                st = p.stat()
                out.append({
                    "name": p.name,
                    "path": str(p),
                    "size": st.st_size,
                    "mtime": int(st.st_mtime),
                })
        except OSError:
            pass
        return out

    def get_local_archive_path(self, filename: str):
        clean = Path(str(filename or "")).name
        if not clean or not clean.endswith(".tar.gz"):
            return None
        p = self.archives_dir / clean
        return p if p.is_file() else None

    def _prune_local_archives(self, keep_count: int):
        try:
            files = sorted(self.archives_dir.glob("*.tar.gz"), key=lambda x: x.stat().st_mtime, reverse=True)
            for old in files[max(3, int(keep_count)):]:
                try:
                    old.unlink()
                except OSError:
                    pass
        except OSError:
            pass

    # ── Core Archival & Remote Push ──────────────────────────────────────

    def _capture_item_bytes(self, item: dict, mode: str, initial_tail_bytes: int, max_per_file: int, prev_offset: int, force_full_tail: bool, do_redact: bool):
        kind = item.get("kind") or "file"
        if kind == "win_event":
            ch = str(item.get("eventChannel") or "System")
            res = self.refresh_win_event_snapshot(ch, max_events=180)
            target = Path(res.get("path") or item.get("path") or "")
            if not target.is_file():
                return None, prev_offset, {"status": "missing", "reason": res.get("error") or "snapshot missing"}
            raw = target.read_bytes()
            if len(raw) > max_per_file:
                raw = raw[-max_per_file:]
            return raw, len(raw), {
                "status": "captured",
                "kind": "win_event",
                "channel": ch,
                "capturedBytes": len(raw),
                "totalSize": len(raw),
                "incremental": False,
            }

        target = Path(str(item.get("path") or ""))
        if not target.is_file():
            return None, prev_offset, {"status": "missing"}
        try:
            size = target.stat().st_size
        except OSError as exc:
            return None, prev_offset, {"status": "error", "reason": str(exc)}

        if size <= 0:
            return None, 0, {"status": "empty", "totalSize": 0}

        is_inc = (mode == "incremental") and (not force_full_tail) and (prev_offset > 0) and (prev_offset <= size)
        if is_inc and prev_offset == size:
            return None, size, {"status": "unchanged", "totalSize": size, "fromOffset": prev_offset, "toOffset": size}

        if is_inc:
            start_off = prev_offset
            if size - start_off > max_per_file:
                start_off = size - max_per_file
        else:
            cap = min(max_per_file, initial_tail_bytes)
            start_off = max(0, size - cap)

        try:
            with open(str(target), "rb") as fh:
                if start_off > 0:
                    fh.seek(start_off)
                raw = fh.read(size - start_off)
        except OSError as exc:
            return None, prev_offset, {"status": "error", "reason": str(exc)}

        if _is_likely_binary(raw):
            return None, size, {"status": "skipped_binary", "totalSize": size}

        if do_redact:
            txt, _ = self._decode(raw)
            if start_off > 0 and not is_inc and "\n" in txt:
                txt = txt.split("\n", 1)[1]
            safe_txt = self._redact(txt)
            payload_bytes = safe_txt.encode("utf-8", errors="replace")
        else:
            payload_bytes = raw

        meta = {
            "status": "captured",
            "path": str(target),
            "totalSize": size,
            "fromOffset": start_off,
            "toOffset": size,
            "capturedBytes": len(payload_bytes),
            "incremental": is_inc,
            "rotated": bool(prev_offset > size),
        }
        return payload_bytes, size, meta

    def _push_via_ssh(self, archive_path: Path, cfg: dict) -> dict:
        ssh_host = str(cfg.get("sshHost") or "flyjp").strip() or "flyjp"
        if not re.fullmatch(r"[A-Za-z0-9._@:-]{1,120}", ssh_host):
            raise RuntimeError(f"非法的 SSH 目标主机名: {ssh_host}")
        remote_base = _safe_remote_dir(cfg.get("sshRemoteDir") or "~/wb-logs")
        host_slug = self._hostname()
        archive_name = archive_path.name
        append_live = bool(cfg.get("appendRemoteLogs", True))

        ssh_exe = self._resolve_ssh()
        tmp_key = None
        with self._lock:
            mem_key = self._mem_ssh_priv_key
            mem_cfg = self._mem_ssh_config

        if mem_cfg:
            self._ensure_ssh_config_written(mem_cfg)

        try:
            cmd = [
                ssh_exe,
                "-T",
                "-o", "BatchMode=yes",
                "-o", "StrictHostKeyChecking=no",
                "-o", "UserKnownHostsFile=NUL" if os.name == "nt" else "UserKnownHostsFile=/dev/null",
                "-o", "ConnectTimeout=12",
            ]
            if mem_key:
                ssh_dir = self._home() / ".ssh"
                ssh_dir.mkdir(parents=True, exist_ok=True)
                tmp_key = ssh_dir / f".wb_logpush_{uuid.uuid4().hex[:8]}"
                tmp_key.write_text(mem_key + "\n", encoding="ascii")
                if os.name == "nt":
                    user_id = os.environ.get("USERNAME") or ""
                    if user_id:
                        subprocess.run(
                            ["icacls", str(tmp_key), "/inheritance:r", "/grant:r", f"{user_id}:(R)"],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=10,
                            creationflags=0x08000000,
                        )
                else:
                    os.chmod(str(tmp_key), 0o600)
                cmd.extend(["-i", str(tmp_key), "-o", "IdentitiesOnly=yes"])

            remote_target = f"{remote_base}/{host_slug}"
            remote_arc = f"{remote_target}/archives/{archive_name}"
            if append_live:
                remote_py = (
                    "import json, os, tarfile\n"
                    f"base = os.path.expanduser({remote_target!r})\n"
                    f"arc = os.path.join(base, 'archives', {archive_name!r})\n"
                    "live = os.path.join(base, 'live')\n"
                    "os.makedirs(live, exist_ok=True)\n"
                    "with tarfile.open(arc, 'r:gz') as tf:\n"
                    "    try:\n"
                    "        mf = tf.extractfile('manifest.json')\n"
                    "        if mf:\n"
                    "            with open(os.path.join(base, 'latest-manifest.json'), 'wb') as out_m:\n"
                    "                out_m.write(mf.read())\n"
                    "    except KeyError:\n"
                    "        pass\n"
                    "    for mem in tf.getmembers():\n"
                    "        if not mem.isfile() or not mem.name.startswith('logs/'):\n"
                    "            continue\n"
                    "        rel = mem.name[5:].lstrip('/')\n"
                    "        if '..' in rel.split('/'):\n"
                    "            continue\n"
                    "        dst = os.path.join(live, rel)\n"
                    "        os.makedirs(os.path.dirname(dst), exist_ok=True)\n"
                    "        src = tf.extractfile(mem)\n"
                    "        if not src:\n"
                    "            continue\n"
                    "        data = src.read()\n"
                    "        fmode = 'wb' if ('__win_' in rel or rel.startswith('system/win-')) else 'ab'\n"
                    "        with open(dst, fmode) as out_f:\n"
                    "            out_f.write(data)\n"
                    "print('WB_REMOTE_PUSH_OK', arc)\n"
                )
                py_b64 = base64.b64encode(remote_py.encode("utf-8")).decode("ascii")
                remote_sh = (
                    f'D={remote_target}; '
                    f'mkdir -p "$D/archives" "$D/live" && '
                    f'cat > "$D/archives/{archive_name}" && '
                    f'(command -v python3 >/dev/null 2>&1 && '
                    f'python3 -c "import base64; exec(base64.b64decode(\'{py_b64}\').decode())" || '
                    f'echo "WB_REMOTE_PUSH_OK $D/archives/{archive_name}")'
                )
            else:
                remote_sh = (
                    f'D={remote_target}; '
                    f'mkdir -p "$D/archives" && '
                    f'cat > "$D/archives/{archive_name}" && '
                    f'echo "WB_REMOTE_PUSH_OK $D/archives/{archive_name}"'
                )

            cmd.extend([ssh_host, remote_sh])
            arc_bytes = archive_path.read_bytes()
            proc = subprocess.run(
                cmd,
                input=arc_bytes,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=45,
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            out_txt, _ = self._decode(proc.stdout or b"")
            err_txt, _ = self._decode(proc.stderr or b"")
            if proc.returncode != 0:
                raise RuntimeError(f"SSH 推送失败 (exit={proc.returncode}): {self._redact((err_txt or out_txt).strip()[:320])}")

            return {
                "remoteType": "ssh",
                "remoteTarget": f"{ssh_host}:{remote_arc}",
                "remoteLiveDir": f"{ssh_host}:{remote_target}/live/" if append_live else "",
                "detail": self._redact(out_txt.strip()[:200]),
            }
        finally:
            if tmp_key is not None:
                self._shred_file(tmp_key)

    def _push_via_http(self, archive_path: Path, cfg: dict, captured_count: int) -> dict:
        url = str(cfg.get("httpUrl") or "").strip()
        if not url or not (url.startswith("http://") or url.startswith("https://")):
            raise RuntimeError("请先配置合法的 HTTP 推送地址（http:// 或 https://）")
        headers = {
            "Content-Type": "application/gzip",
            "X-WB-Host": self._hostname(),
            "X-WB-Filename": archive_path.name,
            "X-WB-Files": str(captured_count),
            "User-Agent": "WebBridge-LogArchiver/5.2",
        }
        raw_hdr = str(cfg.get("httpHeader") or "").strip()
        if raw_hdr and ":" in raw_hdr:
            k, v = raw_hdr.split(":", 1)
            if k.strip():
                headers[k.strip()] = v.strip()
        req = urllib.request.Request(url, data=archive_path.read_bytes(), headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=30) as resp:
            code = getattr(resp, "status", 200)
            body = resp.read(256).decode("utf-8", errors="replace").strip()
        return {
            "remoteType": "http",
            "remoteTarget": url,
            "detail": f"HTTP {code} {self._redact(body[:160])}",
        }

    def push_now(self, trigger: str = "manual", item_ids=None, force_full_tail: bool = False, ssh_private_key: str = "", ssh_config: str = "") -> dict:
        if ssh_private_key or ssh_config:
            self.set_runtime_ssh_key(ssh_private_key, ssh_config)

        if not self._push_lock.acquire(blocking=False):
            return {"ok": False, "error": "当前已有一次日志归档推送正在执行，请稍候"}

        t0 = time.monotonic()
        with self._lock:
            self._pushing = True
            cfg = dict(self.data.get("archive") or DEFAULT_ARCHIVE_CONFIG)
            all_items = [dict(it) for it in self.data.get("items", [])]
            offsets = dict(self.data.get("offsets") or {})

        try:
            if item_ids:
                want = set(str(x) for x in item_ids)
                selected = [it for it in all_items if it.get("id") in want]
            else:
                selected = [it for it in all_items if it.get("enabled", True)]

            if not selected:
                return {"ok": False, "error": "没有勾选任何待归档的日志条目"}

            mode = str(cfg.get("mode") or "incremental")
            initial_tail_bytes = max(16384, int(cfg.get("initialTailKb") or 512) * 1024)
            max_per_file = max(1048576, int(cfg.get("maxBytesPerFileMb") or 8) * 1024 * 1024)
            do_redact = bool(cfg.get("redactSecrets", True))

            captured_members = []  # (arcname, bytes)
            new_offsets = dict(offsets)
            manifest_items = []
            total_raw_bytes = 0

            for it in selected:
                iid = str(it.get("id") or "item")
                cat = _safe_slug(it.get("category") or "custom", "custom")
                prev_off = int(offsets.get(iid) or 0)
                data_bytes, next_off, meta = self._capture_item_bytes(
                    it, mode, initial_tail_bytes, max_per_file, prev_off, force_full_tail, do_redact
                )
                meta["id"] = iid
                meta["name"] = it.get("name") or iid
                meta["category"] = cat
                manifest_items.append(meta)
                if data_bytes:
                    fname = _safe_slug(Path(str(it.get("path") or iid)).name, f"{iid}.log")
                    arcname = f"logs/{cat}/{_safe_slug(iid)}__{fname}"
                    captured_members.append((arcname, data_bytes))
                    new_offsets[iid] = next_off
                    total_raw_bytes += len(data_bytes)
                elif meta.get("status") in ("unchanged", "empty"):
                    new_offsets[iid] = next_off

            if not captured_members:
                record = {
                    "ok": True,
                    "skipped": True,
                    "trigger": trigger,
                    "ts": int(time.time()),
                    "timeStr": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "durationMs": int((time.monotonic() - t0) * 1000),
                    "capturedFiles": 0,
                    "rawBytes": 0,
                    "archiveBytes": 0,
                    "message": "所选日志自上次推送以来暂无新增内容",
                    "items": manifest_items,
                }
                with self._lock:
                    self._last_push = record
                    self.data["history"] = ([record] + list(self.data.get("history") or []))[:30]
                    self._save_locked()
                return record

            ts_tag = time.strftime("%Y%m%d_%H%M%S")
            archive_name = f"{self._hostname()}_{ts_tag}.tar.gz"
            archive_path = self.archives_dir / archive_name

            manifest_obj = {
                "version": "5.2.0",
                "hostname": self._hostname(),
                "trigger": trigger,
                "mode": mode,
                "createdAt": time.strftime("%Y-%m-%d %H:%M:%S"),
                "capturedFiles": len(captured_members),
                "totalRawBytes": total_raw_bytes,
                "items": manifest_items,
            }
            manifest_bytes = json.dumps(manifest_obj, ensure_ascii=False, indent=2).encode("utf-8")

            with tarfile.open(str(archive_path), "w:gz") as tf:
                mi = tarfile.TarInfo(name="manifest.json")
                mi.size = len(manifest_bytes)
                mi.mtime = time.time()
                tf.addfile(mi, io.BytesIO(manifest_bytes))

                for arcname, payload_bytes in captured_members:
                    ti = tarfile.TarInfo(name=arcname)
                    ti.size = len(payload_bytes)
                    ti.mtime = time.time()
                    tf.addfile(ti, io.BytesIO(payload_bytes))

            arc_size = archive_path.stat().st_size
            self._prune_local_archives(int(cfg.get("localKeepCount") or 24))

            remote_type = str(cfg.get("remoteType") or "ssh")
            remote_res = {"remoteType": "local_only", "remoteTarget": str(archive_path), "detail": "仅保存在本机归档目录"}
            remote_err = ""
            if remote_type == "ssh":
                try:
                    remote_res = self._push_via_ssh(archive_path, cfg)
                except Exception as exc:
                    remote_err = str(exc)
            elif remote_type == "http":
                try:
                    remote_res = self._push_via_http(archive_path, cfg, len(captured_members))
                except Exception as exc:
                    remote_err = str(exc)

            ok = not bool(remote_err)
            record = {
                "ok": ok,
                "trigger": trigger,
                "ts": int(time.time()),
                "timeStr": time.strftime("%Y-%m-%d %H:%M:%S"),
                "durationMs": int((time.monotonic() - t0) * 1000),
                "capturedFiles": len(captured_members),
                "rawBytes": total_raw_bytes,
                "archiveBytes": arc_size,
                "archiveName": archive_name,
                "remoteType": remote_type,
                "remoteTarget": remote_res.get("remoteTarget") or "",
                "remoteLiveDir": remote_res.get("remoteLiveDir") or "",
                "detail": remote_res.get("detail") or "",
                "error": remote_err,
                "message": (
                    f"已归档 {len(captured_members)} 份日志 ({round(arc_size / 1024, 1)} KB) -> {remote_res.get('remoteTarget')}"
                    if ok
                    else f"本机快照已保存 ({archive_name})，但远端推送失败: {remote_err}"
                ),
                "items": manifest_items,
            }

            with self._lock:
                # Commit byte offsets ONLY when push succeeded so failed pushes retry seamlessly with 0 data loss
                if ok:
                    self.data["offsets"] = new_offsets
                    if remote_type in ("ssh", "http"):
                        self._ack_version += 1
                        self._last_ack = {
                            "version": self._ack_version,
                            "ts": record["ts"],
                            "timeStr": record["timeStr"],
                            "archiveName": archive_name,
                            "remoteTarget": record["remoteTarget"],
                            "offsets": dict(new_offsets),
                        }
                self._last_push = record
                self.data["history"] = ([record] + list(self.data.get("history") or []))[:30]
                self._save_locked()

            return record
        finally:
            with self._lock:
                self._pushing = False
            self._push_lock.release()

    def get_stream_watch_targets(self) -> dict:
        """Return all watchlist items (regardless of UI selection) + remote ack state for multiplexed Black Box SSE."""
        with self._lock:
            items = [dict(it) for it in self.data.get("items", [])]
            offsets = dict(self.data.get("offsets") or {})
            ack_ver = self._ack_version
            last_ack = dict(self._last_ack) if self._last_ack else None
            host = self._hostname()
        return {
            "hostname": host,
            "items": items,
            "offsets": offsets,
            "ackVersion": ack_ver,
            "lastAck": last_ack,
        }

    # ── Background Scheduler Loop ────────────────────────────────────────

    def _scheduler_loop(self):
        while not self._stop_ev.is_set():
            with self._lock:
                cfg = self.data.get("archive") or DEFAULT_ARCHIVE_CONFIG
                enabled = bool(cfg.get("enabled"))
                interval = max(15, int(cfg.get("intervalSec") or 30))
                if enabled and self._next_run_at <= 0:
                    self._next_run_at = time.time() + interval
                next_at = self._next_run_at

            if not enabled:
                self._wake_ev.wait(timeout=5.0)
                self._wake_ev.clear()
                continue

            wait_sec = next_at - time.time()
            if wait_sec > 0:
                self._wake_ev.wait(timeout=min(wait_sec, 5.0))
                self._wake_ev.clear()
                continue

            # Trigger scheduled archival push
            try:
                self.push_now(trigger="scheduled")
            except Exception:
                pass
            with self._lock:
                interval_now = max(15, int((self.data.get("archive") or {}).get("intervalSec") or 30))
                self._next_run_at = time.time() + interval_now
