/**
 * Legacy Entry Compatibility Shim (`bridge-mini.js`)
 * MuMu-safe: zero Promise.any dependency, falls back across four China-friendly jsDelivr mirrors.
 */
(function () {
  "use strict";

  var OWNER = "silencestarry1-svg";
  var REPO = "web-bridge";
  var MIRRORS = [
    "https://testingcf.jsdelivr.net",
    "https://fastly.jsdelivr.net",
    "https://gcore.jsdelivr.net",
    "https://cdn.jsdelivr.net"
  ];

  function loadBootFromRef(ref, idx) {
    var i = idx || 0;
    if (i >= MIRRORS.length) {
      if (ref !== "main") {
        loadBootFromRef("main", 0);
        return;
      }
      var el = document.getElementById("app") || document.body;
      el.textContent = "加载失败：国内 CDN 节点暂不可达，请刷新或直接访问 http://10.0.2.2:18999/ (MuMu) / http://127.0.0.1:18999/ (本机)";
      return;
    }
    var s = document.createElement("script");
    s.src = MIRRORS[i] + "/gh/" + OWNER + "/" + REPO + "@" + ref + "/src/boot.js";
    s.onerror = function () {
      loadBootFromRef(ref, i + 1);
    };
    document.head.appendChild(s);
  }

  loadBootFromRef("latest", 0);
})();
