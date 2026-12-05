/**
 * Web Bridge v2 — China-Resilient Zero-Cache Multi-CDN Bootstrapper
 *
 * Designed specifically for China cloud sandboxes & MuMu emulators where `github.com` / `api.github.com`
 * may be unreachable before a proxy/SD-WAN client is started:
 * 1. Races GitHub SHA API (`api.github.com`) IN PARALLEL with jsDelivr's China-accessible metadata API
 *    (`data.jsdelivr.com/v1/package/gh/...` returning the auto-tagged `v2.1.x` release) under a tight 2.2s timeout.
 * 2. Races four CDN mirrors (`testingcf`, `fastly`, `gcore`, `cdn.jsdelivr.net`) to pick the fastest reachable node.
 * 3. Supports China raw mirrors (`ghfast.top`, `gh-proxy.com`) for instant template hot-reloading without VPN.
 */
(function () {
  "use strict";

  var DEFAULT_REPO = {
    owner: "silencestarry1-svg",
    repo: "web-bridge",
    branch: "main"
  };

  var CDN_MIRRORS = [
    "https://testingcf.jsdelivr.net",
    "https://fastly.jsdelivr.net",
    "https://gcore.jsdelivr.net",
    "https://cdn.jsdelivr.net"
  ];

  var RAW_CHINA_MIRRORS = [
    "https://ghfast.top/https://raw.githubusercontent.com",
    "https://gh-proxy.com/https://raw.githubusercontent.com"
  ];

  var REF_CACHE_KEY = "web_bridge_latest_ref_cache";
  var REF_TTL_MS = 15000;

  function detectRepoCoords() {
    if (window.__WEB_BRIDGE_REPO__ && window.__WEB_BRIDGE_REPO__.owner) {
      return window.__WEB_BRIDGE_REPO__;
    }
    var host = (location.hostname || "").toLowerCase();
    if (host.endsWith(".github.io")) {
      var owner = host.slice(0, -".github.io".length);
      var segs = location.pathname.split("/").filter(Boolean);
      if (owner && segs.length > 0) {
        return { owner: owner, repo: segs[0], branch: "main" };
      }
    }
    return DEFAULT_REPO;
  }

  function isLocalDevHost() {
    var proto = location.protocol;
    var host = (location.hostname || "").toLowerCase();
    if (proto === "file:") return true;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      /^192\.168\./.test(host) ||
      /^10\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  }

  function renderBootStatus(text, isError) {
    var app = document.getElementById("app");
    if (!app) return;
    app.innerHTML =
      '<div style="font:14px/1.6 system-ui,\'Microsoft YaHei\',sans-serif;max-width:520px;margin:48px auto;padding:20px 24px;border-radius:12px;background:' +
      (isError ? "#fef2f2;border:1px solid #fecaca;color:#991b1b" : "#f8fafc;border:1px solid #e2e8f0;color:#334155") +
      '">' +
      '<div style="font-weight:600;margin-bottom:6px">' +
      (isError ? "⚠️ 工作台加载异常" : "⚡ 正在启动沙箱工作台...") +
      "</div>" +
      '<div style="font-size:13px;word-break:break-all">' +
      text +
      "</div></div>";
  }

  function fetchWithTimeout(url, options, timeoutMs) {
    var ctrl = new AbortController();
    var t = setTimeout(function () {
      ctrl.abort();
    }, timeoutMs || 2200);
    var opts = Object.assign({}, options || {}, { signal: ctrl.signal });
    return fetch(url, opts).finally(function () {
      clearTimeout(t);
    });
  }

  function raceAny(promises) {
    if (typeof Promise.any === "function") {
      return Promise.any(promises);
    }
    return new Promise(function (resolve, reject) {
      var pending = promises.length;
      if (!pending) return reject(new Error("Empty race"));
      promises.forEach(function (p) {
        Promise.resolve(p).then(resolve, function (err) {
          pending -= 1;
          if (pending === 0) reject(err);
        });
      });
    });
  }

  async function resolveLatestRef(coords, forceFresh) {
    if (!forceFresh) {
      try {
        var cached = JSON.parse(sessionStorage.getItem(REF_CACHE_KEY) || "null");
        if (cached && cached.ref && Date.now() - cached.ts < REF_TTL_MS) {
          return cached.ref;
        }
      } catch (_) {}
    }

    // Channel A: Direct GitHub SHA API (instant when GitHub is reachable)
    var ghShaTask = fetchWithTimeout(
      "https://api.github.com/repos/" +
        encodeURIComponent(coords.owner) +
        "/" +
        encodeURIComponent(coords.repo) +
        "/commits/" +
        encodeURIComponent(coords.branch || "main"),
      { headers: { Accept: "application/vnd.github.sha" }, cache: "no-store" },
      2000
    )
      .then(function (r) {
        if (!r.ok) throw new Error("GH " + r.status);
        return r.text();
      })
      .then(function (txt) {
        var sha = (txt || "").trim();
        if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error("Bad SHA");
        return sha;
      });

    // Channel B: jsDelivr Metadata API (works directly in China without proxy; returns auto-pushed v2.1.x tags)
    var jsdTagTask = fetchWithTimeout(
      "https://data.jsdelivr.com/v1/package/gh/" +
        encodeURIComponent(coords.owner) +
        "/" +
        encodeURIComponent(coords.repo),
      { cache: "no-store" },
      2200
    )
      .then(function (r) {
        if (!r.ok) throw new Error("JSD " + r.status);
        return r.json();
      })
      .then(function (data) {
        var latest = data && data.tags && data.tags.latest;
        var firstVer = data && Array.isArray(data.versions) && data.versions[0];
        var ver = latest || firstVer;
        if (!ver) throw new Error("No tags yet");
        return ver.startsWith("v") ? ver : "v" + ver;
      });

    // Prefer exact SHA if it arrives fast; otherwise immediately accept China-accessible tag metadata
    var resolved = await raceAny([ghShaTask, jsdTagTask]);
    try {
      sessionStorage.setItem(REF_CACHE_KEY, JSON.stringify({ ref: resolved, ts: Date.now() }));
    } catch (_) {}
    return resolved;
  }

  async function pickFastestCdnRoot(coords, ref) {
    var suffix = "/gh/" + coords.owner + "/" + coords.repo + "@" + ref + "/";
    var probes = CDN_MIRRORS.map(function (origin) {
      var base = origin + suffix;
      return fetchWithTimeout(base + "styles/workbench.css", { method: "HEAD", mode: "cors" }, 3200).then(
        function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return { base: base, mirror: origin.replace("https://", "") };
        }
      );
    });
    return raceAny(probes);
  }

  async function pickFastestChinaRawRoot(coords) {
    var suffix = "/" + coords.owner + "/" + coords.repo + "/" + (coords.branch || "main") + "/";
    var probes = RAW_CHINA_MIRRORS.map(function (prefix) {
      var base = prefix + suffix;
      return fetchWithTimeout(
        base + "templates/manifest.json?_t=" + Date.now(),
        { method: "GET", mode: "cors", cache: "no-store" },
        3000
      ).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return { base: base, label: new URL(prefix).hostname };
      });
    });
    return raceAny(probes);
  }

  function injectStylesAndEntry(baseRoot, cacheQuery) {
    var q = cacheQuery ? "?" + cacheQuery : "";
    var existingLink = document.getElementById("wb-v2-style");
    if (existingLink) existingLink.remove();

    var link = document.createElement("link");
    link.id = "wb-v2-style";
    link.rel = "stylesheet";
    link.href = baseRoot + "styles/workbench.css" + q;
    document.head.appendChild(link);

    var script = document.createElement("script");
    script.type = "module";
    script.crossOrigin = "anonymous";
    script.src = baseRoot + "src/main.js" + q;
    script.onerror = function () {
      renderBootStatus("主模块加载失败: " + script.src, true);
    };
    document.head.appendChild(script);
  }

  async function startBoot() {
    var coords = detectRepoCoords();
    var params = new URLSearchParams(location.search);
    var forceFresh = params.get("refresh") === "1";

    if (isLocalDevHost() && params.get("source") !== "cdn") {
      var currentScript = document.currentScript;
      var localRoot = "./";
      if (currentScript && currentScript.src) {
        localRoot = new URL("../", currentScript.src).href;
      }
      var ts = "_t=" + Date.now();
      window.__WEB_BRIDGE_RUNTIME__ = {
        mode: "local",
        sha: "local-dev",
        shortSha: "LOCAL",
        sourceLabel: "本地直连 (零缓存)",
        baseRoot: localRoot,
        coords: coords,
        forceUpdateApp: function () {
          location.reload();
        }
      };
      injectStylesAndEntry(localRoot, ts);
      return;
    }

    renderBootStatus("正在通过国内加速节点同步最新工作台...", false);

    var ref = null;
    try {
      ref = await resolveLatestRef(coords, forceFresh);
    } catch (_) {
      ref = null;
    }

    if (ref) {
      try {
        var picked = await pickFastestCdnRoot(coords, ref);
        var shortRef = /^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 7) : ref;
        window.__WEB_BRIDGE_RUNTIME__ = {
          mode: "cdn-ref",
          sha: ref,
          shortSha: shortRef,
          sourceLabel: picked.mirror + " · " + shortRef,
          baseRoot: picked.base,
          coords: coords,
          resolveHotTemplateRoot: async function () {
            // Try fresh GitHub SHA -> CDN first; in China without VPN, seamlessly fall back to ghfast/gh-proxy raw!
            try {
              var nextRef = await resolveLatestRef(coords, true);
              var nextCdn = await pickFastestCdnRoot(coords, nextRef);
              var tagLabel = /^[0-9a-f]{40}$/i.test(nextRef) ? nextRef.slice(0, 7) : nextRef;
              return { root: nextCdn.base, label: nextCdn.mirror + " · " + tagLabel };
            } catch (_) {
              var rawPicked = await pickFastestChinaRawRoot(coords);
              return { root: rawPicked.base, label: rawPicked.label + " · 实时镜像" };
            }
          },
          forceUpdateApp: function () {
            try {
              sessionStorage.removeItem(REF_CACHE_KEY);
            } catch (_) {}
            var u = new URL(location.href);
            u.searchParams.set("refresh", "1");
            u.searchParams.set("_v", String(Date.now()).slice(-6));
            location.replace(u.toString());
          }
        };
        injectStylesAndEntry(picked.base, "");
        return;
      } catch (_) {}
    }

    if ((location.hostname || "").toLowerCase().endsWith(".github.io")) {
      var ghPagesRoot = new URL("./", location.href).href;
      var vQuery = "_v=" + Date.now();
      window.__WEB_BRIDGE_RUNTIME__ = {
        mode: "gh-pages",
        sha: ref || "gh-pages",
        shortSha: "PAGES",
        sourceLabel: "GitHub Pages 同源",
        baseRoot: ghPagesRoot,
        coords: coords,
        forceUpdateApp: function () {
          var u = new URL(location.href);
          u.searchParams.set("_v", String(Date.now()).slice(-6));
          location.replace(u.toString());
        }
      };
      injectStylesAndEntry(ghPagesRoot, vQuery);
      return;
    }

    try {
      var fallbackPicked = await pickFastestCdnRoot(coords, coords.branch || "main");
      window.__WEB_BRIDGE_RUNTIME__ = {
        mode: "cdn-branch",
        sha: coords.branch || "main",
        shortSha: "@" + (coords.branch || "main"),
        sourceLabel: fallbackPicked.mirror + " · @" + (coords.branch || "main"),
        baseRoot: fallbackPicked.base,
        coords: coords,
        resolveHotTemplateRoot: async function () {
          var rawPicked = await pickFastestChinaRawRoot(coords);
          return { root: rawPicked.base, label: rawPicked.label + " · 实时镜像" };
        },
        forceUpdateApp: function () {
          location.reload();
        }
      };
      injectStylesAndEntry(fallbackPicked.base, "");
    } catch (err) {
      renderBootStatus(
        "所有国内加速镜像暂不可达，请检查沙箱网络连通性。详情: " +
          (err && err.message ? err.message : String(err)),
        true
      );
    }
  }

  startBoot();
})();
