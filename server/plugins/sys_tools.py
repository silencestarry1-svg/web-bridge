# -*- coding: utf-8 -*-
"""Built-in Stage 3 WebOS Plugin: Listening TCP Ports & Environment Inspector."""

import json
import os
import subprocess

PLUGIN_META = {
    "id": "sys_tools",
    "name": "系统端口与环境巡检",
    "version": "1.0.0",
    "description": "实时查看本机所有监听端口（含 PID 与进程名）以及当前环境 PATH",
    "routes": [
        {"method": "GET", "path": "/api/ext/ports", "label": "🔌 查看监听端口"},
        {"method": "GET", "path": "/api/ext/env", "label": "🌐 查看 PATH 环境变量"},
    ],
}


def handle_get(path, qs, ctx):
    if path == "/api/ext/ports":
        ps = (
            "$ErrorActionPreference='SilentlyContinue';"
            "$pm=@{}; Get-Process | ForEach-Object { $pm[$_.Id]=$_.ProcessName };"
            "$rows = Get-NetTCPConnection -State Listen | Sort-Object LocalPort | Select-Object -First 80 "
            "LocalAddress, LocalPort, OwningProcess, @{N='Process';E={if($pm.ContainsKey($_.OwningProcess)){$pm[$_.OwningProcess]}else{'-'}}};"
            "$rows | ConvertTo-Json -Compress"
        )
        out = subprocess.check_output(
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
            stderr=subprocess.DEVNULL,
            timeout=8,
        ).decode("utf-8", errors="replace").strip()
        items = json.loads(out) if out else []
        if isinstance(items, dict):
            items = [items]
        return {"ok": True, "count": len(items), "ports": items}

    if path == "/api/ext/env":
        path_entries = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
        keys = {k: os.environ.get(k, "") for k in ("USERNAME", "COMPUTERNAME", "SCOOP", "JAVA_HOME", "EDITOR", "HTTP_PROXY", "HTTPS_PROXY") if os.environ.get(k)}
        return {"ok": True, "pathCount": len(path_entries), "paths": path_entries, "highlights": keys}

    return {"ok": False, "error": f"Unknown route: {path}"}
