# -*- coding: utf-8 -*-
"""Built-in WebOS Stage 3 Plugin: Sandbox Stability & Readiness Doctor."""

import os
import shutil
import socket
import subprocess
from pathlib import Path

PLUGIN_META = {
    "id": "sandbox_doctor",
    "name": "沙箱稳态体检 (Doctor)",
    "version": "1.0.0",
    "description": "一键巡检 WebOS 内核、Tailscale、SSHD、wb CLI、Scoop、Python、防火墙与磁盘健康度",
    "routes": [
        {"method": "GET", "path": "/api/ext/doctor", "label": "运行沙箱全项体检"},
    ],
}


def _tcp_listening(port: int) -> bool:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.35)
    try:
        return s.connect_ex(("127.0.0.1", int(port))) == 0
    except Exception:
        return False
    finally:
        try:
            s.close()
        except Exception:
            pass


def _count_keys(path: Path) -> int:
    if not path.is_file():
        return 0
    try:
        lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
        return sum(1 for ln in lines if ln.strip() and not ln.strip().startswith("#"))
    except OSError:
        return 0


def handle_get(path, qs, ctx):
    home = Path(ctx.get("home") or os.path.expanduser("~"))
    listen_port = int(ctx.get("listenPort") or 18999)
    checks = []

    def add(item_id: str, label: str, status: str, detail: str):
        checks.append({"id": item_id, "label": label, "status": status, "detail": detail})

    # 1. Local WebOS Kernel & Independent Keeper (:18998)
    add("kernel", f"WebOS 内核 (:{listen_port})", "pass", f"运行中 · v{ctx.get('serverVersion', '-')}" + (" · 管理员" if ctx.get("isAdmin") else " · 非管理员用户态"))
    keeper_port = int(ctx.get("keeperPort") or 18998)
    if _tcp_listening(keeper_port):
        add("keeper", f"独立守护端口 Keeper (:{keeper_port})", "pass", f"在线 · 支持带外重启/原子回滚/远程救援")
    else:
        add("keeper", f"独立守护端口 Keeper (:{keeper_port})", "warn", "未启动（建议通过 start-server.ps1 拉起守护端口）")

    # 2. Tailscale
    ts_fn = ctx.get("getTailscaleStatus")
    ts = ts_fn() if callable(ts_fn) else {}
    if ts.get("installed") and ts.get("backendState") == "Running" and str(ts.get("selfIp") or "").startswith("100."):
        tmode = "Userspace 免驱动" if ts.get("mode") == "userspace" else "系统服务"
        add("tailscale", "Tailscale 组网", "pass", f"在线 ({tmode}) · {ts['selfIp']}（{ts.get('onlinePeers', 0)} 节点在线）")
    elif ts.get("installed"):
        add("tailscale", "Tailscale 组网", "warn", f"已安装但未入网 · 状态={ts.get('backendState') or 'Stopped'}")
    else:
        add("tailscale", "Tailscale 组网", "warn", "尚未安装")

    # 3. SSHD & Authorized Keys
    ssh_up = _tcp_listening(22)
    user_keys = _count_keys(home / ".ssh" / "authorized_keys")
    admin_keys = _count_keys(Path(os.environ.get("ProgramData") or r"C:\ProgramData") / "ssh" / "administrators_authorized_keys")
    if ssh_up:
        add("sshd", "OpenSSH Server (:22)", "pass", f"端口 22 监听中 · 公钥 user={user_keys} / admin={admin_keys}")
    else:
        add("sshd", "OpenSSH Server (:22)", "warn", f"端口 22 未监听 · 公钥 user={user_keys} / admin={admin_keys}")

    # 4. wb.ps1 CLI
    wb_ps1 = home / "Tools" / "wb.ps1"
    if wb_ps1.is_file():
        add("wb_cli", "本地 wb.ps1 CLI", "pass", str(wb_ps1))
    else:
        add("wb_cli", "本地 wb.ps1 CLI", "warn", "尚未同步至 ~/Tools/wb.ps1")

    # 5. Scoop
    scoop_ps1 = home / "scoop" / "apps" / "scoop" / "current" / "bin" / "scoop.ps1"
    if scoop_ps1.is_file():
        buckets_dir = home / "scoop" / "buckets"
        buckets = [p.name for p in buckets_dir.iterdir() if p.is_dir()] if buckets_dir.is_dir() else []
        add("scoop", "Scoop 包管理器", "pass", f"已就绪 · buckets: {', '.join(buckets) or 'main'}")
    else:
        add("scoop", "Scoop 包管理器", "warn", "未安装（仅直链模式可不装）")

    # 6. Installed Software Fleet
    scan_fn = ctx.get("scanKnownApps")
    apps = scan_fn() if callable(scan_fn) else {}
    known = apps.get("known") or []
    installed = [a["name"] for a in known if a.get("installed")]
    add(
        "software",
        "已识别常用软件",
        "pass" if len(installed) >= 2 else "warn",
        f"{len(installed)}/{len(known)} 项: {', '.join(installed[:8]) or '无'}",
    )

    # 7. Disk free space on system drive
    try:
        usage = shutil.disk_usage(str(home))
        free_gb = round(usage.free / (1024 ** 3), 1)
        total_gb = round(usage.total / (1024 ** 3), 1)
        add(
            "disk",
            "宿主磁盘剩余空间",
            "pass" if free_gb >= 5 else "fail",
            f"剩余 {free_gb} GB / 总计 {total_gb} GB",
        )
    except Exception as exc:
        add("disk", "宿主磁盘剩余空间", "warn", str(exc))

    # 8. 59997 TaskManager probe
    tm_up = _tcp_listening(59997)
    add("tm59997", "云机 59997 通道", "pass" if tm_up else "warn", "59997 在线（可随时救援）" if tm_up else "未监听（纯自有 WebOS 独立运行模式）")

    passed = sum(1 for c in checks if c["status"] == "pass")
    total = len(checks)
    score = f"{passed}/{total}"
    lines = [f"=== WebOS 沙箱稳态体检 ({score} 项达标) ==="]
    icon_map = {"pass": "✅", "warn": "⚠️", "fail": "❌"}
    for c in checks:
        lines.append(f"{icon_map.get(c['status'], '•')} {c['label']}: {c['detail']}")

    return {
        "ok": True,
        "score": score,
        "passed": passed,
        "total": total,
        "checks": checks,
        "text": "\n".join(lines),
    }
