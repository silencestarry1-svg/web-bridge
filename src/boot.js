/**
 * Web Bridge v3 — MuMu-Safe & China-Resilient Bootstrapper
 *
 * Key guarantees:
 * 1. Zero `Promise.any` dependency (works in older Android/MuMu Chromium WebViews < Chrome 85).
 * 2. When served directly by our own `wb_server.py` (127.0.0.1 / 10.0.2.2 / LAN / Tailscale 100.x),
 *    loads all assets same-origin from disk with zero external CDN requests and zero CORS/Mixed-Content issues.
 * 3. When opened from GitHub Pages or Web Maker shortlink, resolves latest tag/commit across China mirrors.
 */
(function () {
  "use strict";

  var DEFAULT_REPO = {
    owner: "silencestarry1-svg",
    repo: "web-bridge",
    branch: "main"
  };

  var CDN_MIRRORS = [
    "https://fastly.jsdelivr.net",
    "https://gcore.jsdelivr.net",
    "https://testingcf.jsdelivr.net",
    "https://cdn.jsdelivr.net"
  ];

  var RAW_CHINA_MIRRORS = [
    "https://gh-proxy.com/https://raw.githubusercontent.com",
    "https://ghproxy.net/https://raw.githubusercontent.com"
  ];

  var REF_CACHE_KEY = "web_bridge_latest_ref_cache_v3";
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

  function isLocalOrSelfHosted() {
    var proto = location.protocol;
    var host = (location.hostname || "").toLowerCase();
    if (proto === "file:") return true;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.slice(-7) === ".ts.net" ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^100\./.test(host) ||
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
      (isError ? "⚠️ Web Bridge 启动异常" : "⚡ 正在启动 Web Bridge 桌面与终端...") +
      "</div>" +
      '<div style="font-size:13px;word-break:break-all">' +
      text +
      "</div></div>";
  }

  function fetchWithTimeout(url, options, timeoutMs) {
    if (typeof AbortController === "undefined") {
      return fetch(url, options || {});
    }
    var ctrl = new AbortController();
    var t = setTimeout(function () {
      ctrl.abort();
    }, timeoutMs || 2500);
    var opts = Object.assign({}, options || {}, { signal: ctrl.signal });
    return fetch(url, opts).then(
      function (res) { clearTimeout(t); return res; },
      function (err) { clearTimeout(t); throw err; }
    );
  }

  // ES6-only Promise.any polyfill (critical for older Android / MuMu WebViews)
  function raceFirst(promises) {
    return new Promise(function (resolve, reject) {
      var remaining = promises.length;
      var lastErr = new Error("All probes failed");
      if (!remaining) return reject(lastErr);
      var settled = false;
      for (var i = 0; i < promises.length; i++) {
        Promise.resolve(promises[i]).then(
          function (val) {
            if (!settled) {
              settled = true;
              resolve(val);
            }
          },
          function (err) {
            lastErr = err;
            remaining -= 1;
            if (!settled && remaining === 0) {
              reject(lastErr);
            }
          }
        );
      }
    });
  }

  function resolveLatestRef(coords, forceFresh) {
    if (!forceFresh) {
      try {
        var cached = JSON.parse(sessionStorage.getItem(REF_CACHE_KEY) || "null");
        if (cached && cached.ref && Date.now() - cached.ts < REF_TTL_MS) {
          return Promise.resolve(cached.ref);
        }
      } catch (_) {}
    }

    var ghShaTask = fetchWithTimeout(
      "https://api.github.com/repos/" +
        encodeURIComponent(coords.owner) +
        "/" +
        encodeURIComponent(coords.repo) +
        "/commits/" +
        encodeURIComponent(coords.branch || "main"),
      { headers: { Accept: "application/vnd.github.sha" }, cache: "no-store" },
      2200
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

    var ghFastVerTask = fetchWithTimeout(
      "https://gh-proxy.com/https://raw.githubusercontent.com/" +
        encodeURIComponent(coords.owner) +
        "/" +
        encodeURIComponent(coords.repo) +
        "/" +
        encodeURIComponent(coords.branch || "main") +
        "/templates/manifest.json?_t=" +
        Date.now(),
      { cache: "no-store" },
      2400
    )
      .then(function (r) {
        if (!r.ok) throw new Error("GHPROXY " + r.status);
        return r.json();
      })
      .then(function (mf) {
        var ver = mf && mf.version ? String(mf.version).trim() : "";
        if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(ver)) throw new Error("Bad manifest ver");
        return "v" + ver;
      });

    function fetchJsdTagTask() {
      return fetchWithTimeout(
        "https://data.jsdelivr.com/v1/package/gh/" +
          encodeURIComponent(coords.owner) +
          "/" +
          encodeURIComponent(coords.repo),
        { cache: "no-store" },
        2400
      )
        .then(function (r) {
          if (!r.ok) throw new Error("JSD " + r.status);
          return r.json();
        })
        .then(function (data) {
          var ver = (data && data.tags && data.tags.latest) || (data && Array.isArray(data.versions) && data.versions[0]);
          if (!ver) throw new Error("No tags");
          return ver.indexOf("v") === 0 ? ver : "v" + ver;
        });
    }

    // Prefer zero-lag GitHub SHA or ghfast live manifest version first; fall back to jsDelivr tag cache lazily only if both fail!
    return raceFirst([ghShaTask, ghFastVerTask])
      .catch(function () {
        return fetchJsdTagTask();
      })
      .then(function (resolved) {
        try {
          sessionStorage.setItem(REF_CACHE_KEY, JSON.stringify({ ref: resolved, ts: Date.now() }));
        } catch (_) {}
        return resolved;
      });
  }

  function pickFastestCdnRoot(coords, ref) {
    var suffix = "/gh/" + coords.owner + "/" + coords.repo + "@" + ref + "/";
    // Never query testingcf.jsdelivr.net with mutable @main (often frozen for hours/days!)
    var origins = ref === "main"
      ? CDN_MIRRORS.filter(function (o) { return o.indexOf("testingcf") === -1; })
      : CDN_MIRRORS;
    var probes = origins.map(function (origin) {
      var base = origin + suffix;
      return fetchWithTimeout(base + "styles/workbench.css", { method: "HEAD", mode: "cors" }, 3200).then(
        function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return { base: base, mirror: origin.replace("https://", "") };
        }
      );
    });
    return raceFirst(probes);
  }

  function pickFastestChinaRawRoot(coords) {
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
    return raceFirst(probes);
  }

  function injectStylesAndEntry(baseRoot, cacheQuery) {
    var q = cacheQuery ? "?" + cacheQuery : "";
    var miniScript = document.getElementById("wb-mini-entry");
    if (miniScript) miniScript.remove();

    var existingLink = document.getElementById("wb-v3-style");
    if (existingLink) existingLink.remove();

    var link = document.createElement("link");
    link.id = "wb-v3-style";
    link.rel = "stylesheet";
    link.href = baseRoot + "styles/workbench.css" + q;
    // Remove Stage 0 inline style once full workbench.css finishes loading (zero FOUC)
    link.onload = function () {
      var ms = document.getElementById("wb-mini-style");
      if (ms) ms.remove();
    };
    document.head.appendChild(link);

    var existingEntry = document.getElementById("wb-full-entry");
    if (existingEntry) existingEntry.remove();

    window.__WEB_BRIDGE_FULL_MOUNTED__ = false;
    var script = document.createElement("script");
    script.id = "wb-full-entry";
    script.type = "module";
    script.crossOrigin = "anonymous";
    script.src = baseRoot + "src/main.js" + q;
    script.onerror = function () {
      renderBootStatus(
        "主模块加载失败: " + script.src +
        '<br><a href="http://127.0.0.1:18999/" style="color:#2563eb">↗ 直接打开本地同源 http://127.0.0.1:18999/</a>',
        true
      );
    };
    document.head.appendChild(script);

    // Watchdog: if main.js or any ES sub-module stalls on CDN, surface a clear recovery link
    setTimeout(function () {
      if (window.__WEB_BRIDGE_FULL_MOUNTED__) return;
      var app = document.getElementById("app");
      if (app && app.querySelector(".wbd-app")) return;
      renderBootStatus(
        "完整 WebOS 模块加载耗时过长（可能是 CDN 节点抖动）：" + script.src +
        '<br><div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">' +
        '<a href="http://127.0.0.1:18999/" style="padding:6px 12px;border-radius:6px;background:#059669;color:#fff;text-decoration:none;font-weight:600">💻 直接打开本地 http://127.0.0.1:18999/</a>' +
        '<a href="?refresh=1&mode=full" style="padding:6px 12px;border-radius:6px;background:#2563eb;color:#fff;text-decoration:none;font-weight:600">🔄 强制刷新重试</a>' +
        "</div>",
        true
      );
    }, 18000);
  }

  function injectMiniEntry(baseRoot, cacheQuery) {
    var q = cacheQuery ? "?" + cacheQuery : "";
    var existing = document.getElementById("wb-mini-entry");
    if (existing) existing.remove();

    var script = document.createElement("script");
    script.id = "wb-mini-entry";
    script.type = "module";
    script.crossOrigin = "anonymous";
    script.src = baseRoot + "src/mini-app.js" + q;
    script.onerror = function () {
      renderBootStatus("Stage 0 Mini 模块加载失败: " + script.src, true);
    };
    document.head.appendChild(script);
  }

  function attachUpgradeHelper(rt, baseRoot, cacheQuery) {
    rt.upgradeToFull = function (opts) {
      if (rt._upgrading) return;
      rt._upgrading = true;
      opts = opts || {};
      rt.stage = "full";
      // Immediately tear down Stage 0 Mini timers, in-flight probes, and render rights BEFORE swapping DOM
      if (typeof rt._unmountMini === "function") {
        try { rt._unmountMini(); } catch (_) {}
      }
      if (opts.agentBaseUrl) {
        try {
          var prev = JSON.parse(localStorage.getItem("web_bridge_v3_state") || "{}");
          prev.agentBaseUrl = String(opts.agentBaseUrl).replace(/\/+$/, "");
          prev.backendMode = "agent";
          if (opts.token !== undefined) prev.agentToken = opts.token;
          localStorage.setItem("web_bridge_v3_state", JSON.stringify(prev));
        } catch (_) {}
      }
      renderBootStatus("🚀 已检测到可用后端，正在按需加载完整 WebOS 工作台...", false);
      var q = cacheQuery || ("_up=" + Date.now());
      injectStylesAndEntry(baseRoot, q);
    };
  }

  function launchStageForRoot(rt, baseRoot, cacheQuery, modeParam) {
    attachUpgradeHelper(rt, baseRoot, cacheQuery);
    // Strict Multi-Stage Rocket Rule:
    // - Self-hosted (:18999 local/LAN/Tailscale) -> already Stage 2+, load Full WebOS directly (unless ?mode=mini)
    // - Remote fixed URL (GitHub Pages / shortlink) -> ALWAYS enter Stage 0 Mini first (unless ?mode=full);
    //   Stage 0 itself detects :18999 / :18998 / :59997, runs Stage 1 ignition if needed, and upgrades to Full WebOS!
    // - ?mode=mini forces Stage 0 on ANY host (including GitHub Pages), so the pure-browser entry
    //   (recon / bootstrap / files / offline tools / protocol trigger lab) is always reachable without a backend.
    var shouldLoadMini = modeParam === "mini" || (!rt.isSelfHosted && modeParam !== "full");
    rt.explicitMini = modeParam === "mini";
    if (shouldLoadMini) {
      rt.stage = "mini";
      injectMiniEntry(baseRoot, cacheQuery);
    } else {
      rt.stage = "full";
      injectStylesAndEntry(baseRoot, cacheQuery);
    }
  }

  function startBoot() {
    var coords = detectRepoCoords();
    var params = new URLSearchParams(location.search);
    var forceFresh = params.get("refresh") === "1";
    var modeParam = (params.get("mode") || "").toLowerCase();

    // 1. Self-hosted wb_server.py (127.0.0.1 / 10.0.2.2 / LAN / Tailscale / MagicDNS) or local dev
    if (isLocalOrSelfHosted() && params.get("source") !== "cdn") {
      var currentScript = document.currentScript;
      var localRoot = "./";
      if (currentScript && currentScript.src) {
        localRoot = new URL("../", currentScript.src).href;
      }
      var ts = "_t=" + Date.now();
      var localRt = {
        mode: "local",
        isSelfHosted: location.protocol === "http:" || location.protocol === "https:",
        sha: "local",
        shortSha: "LOCAL",
        sourceLabel: "本地同源 (" + location.host + ")",
        baseRoot: localRoot,
        coords: coords,
        forceUpdateApp: function () {
          location.reload();
        }
      };
      window.__WEB_BRIDGE_RUNTIME__ = localRt;
      launchStageForRoot(localRt, localRoot, ts, modeParam);
      return;
    }

    renderBootStatus("正在快速加载 Stage 0 极轻引导壳...", false);

    var rootPromise = resolveLatestRef(coords, forceFresh)
      .catch(function () {
        return "main";
      })
      .then(function (ref) {
        return pickFastestCdnRoot(coords, ref).then(function (picked) {
          var shortRef = /^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 7) : ref;
          var cacheQ = ref === "main" ? "_v=" + Date.now() : "";
          return {
            base: picked.base,
            cacheQ: cacheQ,
            rt: {
              mode: "cdn-ref",
              isSelfHosted: false,
              sha: ref,
              shortSha: shortRef,
              sourceLabel: picked.mirror + " · " + shortRef,
              baseRoot: picked.base,
              coords: coords,
              resolveHotTemplateRoot: function () {
                return resolveLatestRef(coords, true)
                  .then(function (nextRef) {
                    return pickFastestCdnRoot(coords, nextRef).then(function (nextCdn) {
                      var lbl = /^[0-9a-f]{40}$/i.test(nextRef) ? nextRef.slice(0, 7) : nextRef;
                      return { root: nextCdn.base, label: nextCdn.mirror + " · " + lbl };
                    });
                  })
                  .catch(function () {
                    return pickFastestChinaRawRoot(coords).then(function (rawPicked) {
                      return { root: rawPicked.base, label: rawPicked.label + " · 实时镜像" };
                    });
                  });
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
            }
          };
        });
      })
      .catch(function () {
        return pickFastestChinaRawRoot(coords).then(function (rawPicked) {
          return {
            base: rawPicked.base,
            cacheQ: "_v=" + Date.now(),
            rt: {
              mode: "raw-mirror",
              isSelfHosted: false,
              sha: "main",
              shortSha: "MAIN",
              sourceLabel: rawPicked.label + " · 实时镜像",
              baseRoot: rawPicked.base,
              coords: coords,
              forceUpdateApp: function () {
                var u = new URL(location.href);
                u.searchParams.set("refresh", "1");
                u.searchParams.set("_v", String(Date.now()).slice(-6));
                location.replace(u.toString());
              }
            }
          };
        });
      })
      .catch(function (err) {
        if ((location.hostname || "").toLowerCase().endsWith(".github.io")) {
          var ghPagesRoot = new URL("./", location.href).href;
          return {
            base: ghPagesRoot,
            cacheQ: "_v=" + Date.now(),
            rt: {
              mode: "gh-pages",
              isSelfHosted: false,
              sha: "gh-pages",
              shortSha: "PAGES",
              sourceLabel: "GitHub Pages 同源",
              baseRoot: ghPagesRoot,
              coords: coords,
              forceUpdateApp: function () { location.reload(); }
            }
          };
        }
        throw err;
      });

    rootPromise
      .then(function (resolved) {
        window.__WEB_BRIDGE_RUNTIME__ = resolved.rt;
        launchStageForRoot(resolved.rt, resolved.base, resolved.cacheQ, modeParam);
      })
      .catch(function (err) {
        renderBootStatus(
          "CDN 加载失败：" + (err && err.message ? err.message : String(err)) +
          "<br>如果你已在云机运行了 wb_server.py，建议在浏览器直接打开 http://127.0.0.1:18999/ 或 MuMu 中打开 http://10.0.2.2:18999/",
          true
        );
      });
  }

  startBoot();
})();
