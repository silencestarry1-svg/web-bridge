/**
 * Legacy Entry Compatibility Shim (`bridge-mini.js`)
 *
 * China-resilient bootstrapper for fixed Web Maker / shortlink loaders (`.../web_bridge@main/bridge-mini.js`):
 * Races GitHub SHA API in parallel with China-accessible `data.jsdelivr.com` tag metadata (1.8s timeout),
 * then loads `src/boot.js` across `testingcf` / `fastly` / `gcore` / `cdn.jsdelivr.net`.
 */
(function () {
  "use strict";

  var OWNER = "silencestarry1-svg";
  var REPO = "web-bridge";
  var BRANCH = "main";
  var MIRRORS = [
    "https://testingcf.jsdelivr.net",
    "https://fastly.jsdelivr.net",
    "https://gcore.jsdelivr.net",
    "https://cdn.jsdelivr.net"
  ];

  function fetchTimeout(url, opts, ms) {
    var c = new AbortController();
    var t = setTimeout(function () {
      c.abort();
    }, ms);
    return fetch(url, Object.assign({}, opts || {}, { signal: c.signal })).finally(function () {
      clearTimeout(t);
    });
  }

  function loadBootFromRef(ref, mirrorIdx) {
    var idx = mirrorIdx || 0;
    if (idx >= MIRRORS.length) {
      if (ref !== BRANCH) {
        loadBootFromRef(BRANCH, 0);
        return;
      }
      var el = document.getElementById("app") || document.body;
      el.textContent = "加载失败：国内 CDN 镜像连接异常，请刷新重试。";
      return;
    }
    var s = document.createElement("script");
    s.src = MIRRORS[idx] + "/gh/" + OWNER + "/" + REPO + "@" + ref + "/src/boot.js";
    s.onerror = function () {
      loadBootFromRef(ref, idx + 1);
    };
    document.head.appendChild(s);
  }

  var ghTask = fetchTimeout(
    "https://api.github.com/repos/" + OWNER + "/" + REPO + "/commits/" + BRANCH,
    { headers: { Accept: "application/vnd.github.sha" }, cache: "no-store" },
    1800
  )
    .then(function (r) {
      if (!r.ok) throw new Error();
      return r.text();
    })
    .then(function (s) {
      var clean = (s || "").trim();
      if (!/^[0-9a-f]{40}$/i.test(clean)) throw new Error();
      return clean;
    });

  var jsdTask = fetchTimeout(
    "https://data.jsdelivr.com/v1/package/gh/" + OWNER + "/" + REPO,
    { cache: "no-store" },
    2000
  )
    .then(function (r) {
      if (!r.ok) throw new Error();
      return r.json();
    })
    .then(function (d) {
      var v = (d && d.tags && d.tags.latest) || (d && d.versions && d.versions[0]);
      if (!v) throw new Error();
      return v.indexOf("v") === 0 ? v : "v" + v;
    });

  var race = typeof Promise.any === "function"
    ? Promise.any([ghTask, jsdTask])
    : ghTask.catch(function () { return jsdTask; });

  race
    .then(function (ref) {
      loadBootFromRef(ref, 0);
    })
    .catch(function () {
      loadBootFromRef(BRANCH, 0);
    });
})();
