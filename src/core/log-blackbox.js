/**
 * Web Bridge v5.4 — Frontend Multi-Log Flight Recorder ("Black Box")
 *
 * Designed specifically for volatile cloud sandboxes that can terminate without warning:
 *  1. Streams ALL monitored logs simultaneously over ONE multiplexed SSE connection (`GET /api/logs/stream-all`),
 *     regardless of which log or tab the user is currently viewing.
 *  2. Separates `syncedTail` (rolling ~120 KB context already confirmed saved on remote server) from
 *     `unsyncedText` (every single byte received AFTER the last confirmed remote push — e.g. the final 1-29s
 *     containing teardown `kill` / `persist` mount checks!).
 *  3. When backend emits `event: ack` (remote server `flyjp` / HTTP push succeeded), automatically prunes
 *     already-synced chunks so memory stays lean during multi-hour sessions.
 *  4. Persists rolling state in IndexedDB (`wb_log_blackbox_v1`) so even browser refresh or sandbox death
 *     preserves all captured logs.
 *  5. Built-in zero-dependency pure-JS PKZIP exporter (`downloadAllAsZip`) and cross-log search (`searchAll`)
 *     that work 100% OFFLINE after the sandbox is gone!
 */

import { subscribeMultiLogStream } from "./transport.js";

const DB_NAME = "wb_log_blackbox_v1";
const DB_STORE = "entries";
const AUTO_RECORD_KEY = "wb_blackbox_autorecord_v1";
const MAX_SYNCED_TAIL_CHARS = 140000; // ~140 KB rolling context per log after remote ack
const MAX_UNSYNCED_CHARS = 3500000; // 3.5 MB safety cap per log for unsynced real-time tail

// ── Pure-JS IEEE CRC32 + PKZIP (STORE) Offline Archive Builder ──────────

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimeDate(date) {
  const d = date || new Date();
  const yr = Math.max(1980, d.getFullYear()) - 1980;
  const dosDate = ((yr & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build a standard PKZIP Blob entirely in browser memory (zero dependencies, 100% offline).
 * @param {Array<{name: string, text?: string, bytes?: Uint8Array}>} files
 * @returns {Blob}
 */
export function buildZipBlob(files) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = dosTimeDate(new Date());

  for (const f of files) {
    const nameBytes = enc.encode(String(f.name || "file.txt").replace(/\\/g, "/").replace(/^\/+/, ""));
    const dataBytes = f.bytes instanceof Uint8Array ? f.bytes : enc.encode(String(f.text || ""));
    const crc = crc32(dataBytes);
    const sz = dataBytes.length;

    // Local File Header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression: STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, sz, true);
    lv.setUint32(22, sz, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, dataBytes);

    // Central Directory Header (46 bytes + name)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, sz, true);
    cv.setUint32(24, sz, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.length + sz;
  }

  let cdSize = 0;
  for (const p of centralParts) cdSize += p.length;

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: "application/zip" });
}

function triggerBrowserDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

function safeSlug(str, fallback = "log") {
  return (
    String(str || "")
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^[._-]+|[._-]+$/g, "")
      .slice(0, 64) || fallback
  );
}

// ── IndexedDB Persistence Helpers ────────────────────────────────────────

function openBlackBoxDb() {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

async function loadAllFromIdb() {
  const db = await openBlackBoxDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DB_STORE, "readonly");
      const req = tx.objectStore(DB_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    } catch (_) {
      resolve([]);
    }
  });
}

async function saveEntriesToIdb(entriesList) {
  const db = await openBlackBoxDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DB_STORE, "readwrite");
      const store = tx.objectStore(DB_STORE);
      for (const item of entriesList) {
        store.put(item);
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch (_) {
      resolve(false);
    }
  });
}

async function clearAllIdb() {
  const db = await openBlackBoxDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DB_STORE, "readwrite");
      tx.objectStore(DB_STORE).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch (_) {
      resolve(false);
    }
  });
}

// ── Main LogBlackBox Controller ──────────────────────────────────────────

export function createLogBlackBox() {
  const entries = new Map(); // id -> entry
  const listeners = new Set();
  const dirtyIds = new Set();

  let status = "idle"; // idle | connecting | recording | disconnected
  let hostName = "";
  let connectedBaseUrl = "";
  let connectedToken = "";
  let lastAck = null;
  let lastDisconnectReason = "";
  let lastEventAt = 0;
  let streamHandle = null;
  let reconnectTimer = null;
  let persistTimer = null;
  let hydrated = false;

  let autoRecord = true;
  try {
    const saved = localStorage.getItem(AUTO_RECORD_KEY);
    if (saved === "0") autoRecord = false;
  } catch (_) {}

  function notify(evt = { type: "change" }) {
    for (const fn of listeners) {
      try {
        fn(evt);
      } catch (_) {}
    }
  }

  function schedulePersist(immediate = false) {
    if (!dirtyIds.size) return;
    if (immediate) {
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      const batch = [];
      for (const id of dirtyIds) {
        const e = entries.get(id);
        if (e) batch.push({ ...e });
      }
      dirtyIds.clear();
      if (batch.length) saveEntriesToIdb(batch);
      return;
    }
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      const batch = [];
      for (const id of dirtyIds) {
        const e = entries.get(id);
        if (e) batch.push({ ...e });
      }
      dirtyIds.clear();
      if (batch.length) saveEntriesToIdb(batch);
    }, 1400);
  }

  if (typeof window !== "undefined") {
    const flushNow = () => schedulePersist(true);
    window.addEventListener("pagehide", flushNow);
    window.addEventListener("beforeunload", flushNow);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushNow();
    });
  }

  async function hydrate() {
    if (hydrated) return;
    hydrated = true;
    const saved = await loadAllFromIdb();
    for (const item of saved) {
      if (item && item.id && !entries.has(item.id)) {
        entries.set(item.id, item);
        if (!hostName && item.host) hostName = item.host;
      }
    }
    if (saved.length) notify({ type: "hydrated", count: saved.length });
  }

  function getCombinedText(entry) {
    if (!entry) return "";
    const a = entry.syncedTail || "";
    const b = entry.unsyncedText || "";
    if (!a) return b;
    if (!b) return a;
    return a.endsWith("\n") ? a + b : a + "\n" + b;
  }

  function handleInit(payload) {
    status = "recording";
    lastDisconnectReason = "";
    lastEventAt = Date.now();
    if (payload.hostname) hostName = payload.hostname;
    if (payload.ack) lastAck = payload.ack;

    const nowTs = Date.now();
    for (const it of payload.items || []) {
      const id = String(it.id || "");
      if (!id) continue;
      const prev = entries.get(id);
      const incOffset = Number(it.offset || 0);
      const incAck = Number(it.ackedOffset || 0);
      const incText = String(it.text || "");

      if (!prev) {
        // First time seeing this log: if backend has never pushed it remotely yet (ackedOffset === 0),
        // treat initial tail as unsyncedText so offline download captures it too!
        const alreadyBackedUp = incAck > 0 && incOffset <= incAck;
        entries.set(id, {
          id,
          name: it.name || id,
          category: it.category || "custom",
          kind: it.kind || "file",
          eventChannel: it.eventChannel || "",
          path: it.path || "",
          host: hostName,
          size: Number(it.size || 0),
          lastOffset: incOffset,
          ackedOffset: incAck,
          updatedAt: nowTs,
          syncedTail: alreadyBackedUp ? incText.slice(-MAX_SYNCED_TAIL_CHARS) : "",
          unsyncedText: alreadyBackedUp ? "" : incText.slice(-MAX_UNSYNCED_CHARS)
        });
      } else {
        // Reconnecting or new sandbox instance: NEVER silently discard existing unsyncedText!
        prev.name = it.name || prev.name;
        prev.category = it.category || prev.category;
        prev.path = it.path || prev.path;
        prev.host = hostName || prev.host;
        prev.size = Number(it.size || prev.size || 0);
        prev.updatedAt = nowTs;
        if (incAck > prev.ackedOffset) prev.ackedOffset = incAck;

        const isNewSessionOrRotated = incOffset < prev.lastOffset;
        if (isNewSessionOrRotated && incText) {
          const stamp = new Date().toLocaleTimeString();
          const sep = `\n=== [重连/新会话 ${hostName || ""} @ ${stamp}] ===\n`;
          prev.unsyncedText = ((prev.unsyncedText || "") + sep + incText).slice(-MAX_UNSYNCED_CHARS);
        } else if (!prev.syncedTail && !prev.unsyncedText && incText) {
          prev.syncedTail = incText.slice(-MAX_SYNCED_TAIL_CHARS);
        }
        prev.lastOffset = incOffset;
      }
      dirtyIds.add(id);
    }
    schedulePersist(false);
    notify({ type: "init" });
  }

  function handleDelta(d) {
    if (!d || !d.id) return;
    status = "recording";
    lastEventAt = Date.now();
    const id = String(d.id);
    let e = entries.get(id);
    if (!e) {
      e = {
        id,
        name: d.name || id,
        category: d.category || "custom",
        kind: d.kind || "file",
        eventChannel: "",
        path: d.path || "",
        host: hostName,
        size: Number(d.size || 0),
        lastOffset: Number(d.offset || 0),
        ackedOffset: 0,
        updatedAt: Date.now(),
        syncedTail: "",
        unsyncedText: ""
      };
      entries.set(id, e);
    }
    e.size = Number(d.size || e.size || 0);
    e.lastOffset = Number(d.offset || e.lastOffset || 0);
    e.updatedAt = Date.now();
    if (d.name) e.name = d.name;
    if (d.path) e.path = d.path;

    const chunk = String(d.text || "");
    if (chunk) {
      if (d.replace) {
        // Windows Event Log refreshed full snapshot
        e.syncedTail = "";
        e.unsyncedText = chunk.slice(-MAX_UNSYNCED_CHARS);
      } else {
        const cur = e.unsyncedText || "";
        let next = cur ? (cur.endsWith("\n") ? cur + chunk : cur + "\n" + chunk) : chunk;
        if (next.length > MAX_UNSYNCED_CHARS) {
          next = next.slice(-Math.floor(MAX_UNSYNCED_CHARS * 0.85));
        }
        e.unsyncedText = next;
      }
      dirtyIds.add(id);
      schedulePersist(false);
    }
    notify({ type: "delta", id, entry: e });
  }

  function handleAck(ack) {
    if (!ack || !ack.offsets) return;
    lastAck = ack;
    lastEventAt = Date.now();
    let prunedCount = 0;

    for (const [id, ackOffRaw] of Object.entries(ack.offsets)) {
      const e = entries.get(id);
      if (!e) continue;
      const ackOff = Number(ackOffRaw || 0);
      if (ackOff <= 0) continue;
      e.ackedOffset = Math.max(e.ackedOffset || 0, ackOff);

      // Once remote server confirms up to (or beyond) our buffered offset,
      // safely prune old unsynced backlog (keeping a rolling context tail for live display)!
      if (e.unsyncedText && e.lastOffset <= e.ackedOffset) {
        const combined = getCombinedText(e);
        e.syncedTail = combined.slice(-MAX_SYNCED_TAIL_CHARS);
        e.unsyncedText = "";
        prunedCount += 1;
        dirtyIds.add(id);
      }
    }
    schedulePersist(true);
    notify({ type: "ack", ack, prunedCount });
  }

  function handleInfo(info) {
    if (!info || !info.id || !info.message) return;
    const e = entries.get(String(info.id));
    if (!e) return;
    e.unsyncedText = ((e.unsyncedText || "") + `\n--- ${info.message} ---\n`).slice(-MAX_UNSYNCED_CHARS);
    e.updatedAt = Date.now();
    dirtyIds.add(e.id);
    notify({ type: "delta", id: e.id, entry: e });
  }

  function disconnect({ clearTarget = false } = {}) {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (streamHandle) {
      streamHandle.close();
      streamHandle = null;
    }
    if (clearTarget) {
      connectedBaseUrl = "";
      connectedToken = "";
    }
    schedulePersist(true);
    if (status === "recording" || status === "connecting") {
      status = "idle";
      notify({ type: "status", status });
    }
  }

  function connect(baseUrl, token = "", { force = false } = {}) {
    if (!baseUrl) return;
    if (!autoRecord && !force) return;
    const norm = String(baseUrl).replace(/\/+$/, "");
    if (streamHandle && connectedBaseUrl === norm && connectedToken === token) {
      return;
    }
    disconnect({ clearTarget: false });
    connectedBaseUrl = norm;
    connectedToken = token || "";
    status = "connecting";
    lastDisconnectReason = "";
    notify({ type: "status", status });

    streamHandle = subscribeMultiLogStream({
      baseUrl: norm,
      token: connectedToken,
      initLines: 80,
      pollMs: 400,
      onInit: handleInit,
      onDelta: handleDelta,
      onAck: handleAck,
      onInfo: handleInfo,
      onError: (err) => {
        streamHandle = null;
        status = "disconnected";
        lastDisconnectReason = (err && err.message) || "连接中断";
        // Immediately persist EVERY buffered byte to IndexedDB the instant connection drops!
        for (const id of entries.keys()) dirtyIds.add(id);
        schedulePersist(true);
        notify({ type: "disconnected", reason: lastDisconnectReason });

        // Gentle auto-reconnect attempt if autoRecord is on (won't wipe any cached logs!)
        if (autoRecord && connectedBaseUrl && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (autoRecord && connectedBaseUrl && !streamHandle) {
              connect(connectedBaseUrl, connectedToken);
            }
          }, 6000);
        }
      }
    });
  }

  function getStats() {
    let totalBytes = 0;
    let unsyncedBytes = 0;
    let unsyncedCount = 0;
    for (const e of entries.values()) {
      const sLen = (e.syncedTail || "").length;
      const uLen = (e.unsyncedText || "").length;
      totalBytes += sLen + uLen;
      unsyncedBytes += uLen;
      if (uLen > 0) unsyncedCount += 1;
    }
    return {
      status,
      autoRecord,
      hostName,
      entryCount: entries.size,
      totalBytes,
      unsyncedBytes,
      unsyncedCount,
      lastAck,
      lastEventAt,
      lastDisconnectReason
    };
  }

  function listEntries() {
    return Array.from(entries.values()).map((e) => {
      const uLen = (e.unsyncedText || "").length;
      const tLen = (e.syncedTail || "").length + uLen;
      return {
        ...e,
        cachedBytes: tLen,
        unsyncedBytes: uLen
      };
    });
  }

  function searchAll(rawQuery) {
    const raw = String(rawQuery || "").trim();
    if (!raw) return [];
    // Support pipe OR syntax like `kill|persist|unmount`
    const terms = raw
      .split("|")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (!terms.length) return [];

    const results = [];
    for (const e of entries.values()) {
      const syncedLines = e.syncedTail ? e.syncedTail.split(/\r?\n/) : [];
      const unsyncedLines = e.unsyncedText ? e.unsyncedText.split(/\r?\n/) : [];
      const matches = [];
      for (let i = 0; i < syncedLines.length; i++) {
        const low = syncedLines[i].toLowerCase();
        if (terms.some((t) => low.includes(t))) {
          matches.push({ text: syncedLines[i], unsynced: false });
        }
      }
      for (let i = 0; i < unsyncedLines.length; i++) {
        const low = unsyncedLines[i].toLowerCase();
        if (terms.some((t) => low.includes(t))) {
          matches.push({ text: unsyncedLines[i], unsynced: true });
        }
      }
      if (matches.length) {
        results.push({
          id: e.id,
          name: e.name,
          category: e.category,
          path: e.path,
          totalHits: matches.length,
          unsyncedHits: matches.filter((m) => m.unsynced).length,
          // Keep latest 120 matching lines per log
          lines: matches.slice(-120)
        });
      }
    }
    results.sort((a, b) => b.unsyncedHits - a.unsyncedHits || b.totalHits - a.totalHits);
    return results;
  }

  function downloadSingleLog(id) {
    const e = entries.get(id);
    if (!e) return false;
    const text = getCombinedText(e);
    if (!text) return false;
    const fname = `${safeSlug(e.host || hostName || "sandbox")}_${safeSlug(e.id)}.log`;
    triggerBrowserDownload(new Blob([text], { type: "text/plain;charset=utf-8" }), fname);
    return true;
  }

  function downloadAllAsZip() {
    if (!entries.size) return false;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const tsTag = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const host = safeSlug(hostName || "sandbox");
    const zipFiles = [];
    const manifestItems = [];

    for (const e of entries.values()) {
      const fullText = getCombinedText(e);
      const cat = safeSlug(e.category || "custom");
      const baseFile = safeSlug((e.path || "").split(/[\\/]/).pop() || `${e.id}.log`);
      const arcName = `logs/${cat}/${safeSlug(e.id)}__${baseFile}`;
      if (fullText) {
        zipFiles.push({ name: arcName, text: fullText });
      }
      if (e.unsyncedText && e.unsyncedText.length > 0) {
        zipFiles.push({
          name: `unsynced-tail/${cat}/${safeSlug(e.id)}__unsynced.log`,
          text: e.unsyncedText
        });
      }
      manifestItems.push({
        id: e.id,
        name: e.name,
        category: e.category,
        path: e.path,
        size: e.size,
        lastOffset: e.lastOffset,
        ackedOffset: e.ackedOffset,
        syncedTailBytes: (e.syncedTail || "").length,
        unsyncedBytes: (e.unsyncedText || "").length,
        updatedAt: e.updatedAt ? new Date(e.updatedAt).toISOString() : ""
      });
    }

    const manifest = {
      version: "5.4.0",
      source: "WebBridge-Frontend-BlackBox",
      hostname: hostName || "unknown",
      exportedAt: now.toISOString(),
      lastRemoteAck: lastAck,
      stats: getStats(),
      items: manifestItems
    };
    zipFiles.unshift({ name: "blackbox-manifest.json", text: JSON.stringify(manifest, null, 2) });

    const blob = buildZipBlob(zipFiles);
    triggerBrowserDownload(blob, `wb-blackbox_${host}_${tsTag}.zip`);
    return true;
  }

  async function clearSyncedOnly() {
    for (const e of entries.values()) {
      e.syncedTail = "";
      dirtyIds.add(e.id);
    }
    schedulePersist(true);
    notify({ type: "cleared_synced" });
  }

  async function clearAll() {
    entries.clear();
    dirtyIds.clear();
    lastAck = null;
    await clearAllIdb();
    notify({ type: "cleared_all" });
  }

  function setAutoRecord(val) {
    autoRecord = Boolean(val);
    try {
      localStorage.setItem(AUTO_RECORD_KEY, autoRecord ? "1" : "0");
    } catch (_) {}
    if (!autoRecord) {
      disconnect({ clearTarget: false });
    } else if (connectedBaseUrl) {
      connect(connectedBaseUrl, connectedToken, { force: true });
    }
    notify({ type: "autorecord", autoRecord });
  }

  return {
    hydrate,
    connect,
    disconnect,
    setAutoRecord,
    getStats,
    listEntries,
    getEntry: (id) => entries.get(id) || null,
    getCombinedText: (id) => getCombinedText(entries.get(id)),
    searchAll,
    downloadSingleLog,
    downloadAllAsZip,
    clearSyncedOnly,
    clearAll,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
}
