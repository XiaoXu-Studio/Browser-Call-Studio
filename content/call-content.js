// byUS小序 · 全能通话与拉线助手 (Browser Call Studio)
// ISOLATED-world 通话页面控制桥 + 零轮询路由/DOM 观察器 + 高颜值可拖拽毛玻璃悬浮舱
(function () {
  "use strict";
  if (globalThis.__bcsContentInstalled) return;
  Object.defineProperty(globalThis, "__bcsContentInstalled", { value: true });

  const security = globalThis.BCSecurity;
  const PREFIX = "BCS_";

  let activeSession = null;
  let currentRole = null;
  let peers = new Set();
  let commandGeneration = 0;

  // ---- 私有隔离通道：通过一次性 MessageChannel 与 MAIN-world 建立点对点管道，脱离公开 window.postMessage ----
  const bridgeChannel = new MessageChannel();
  const bridgePort = bridgeChannel.port1;

  function safeSendBg(msg) {
    try {
      if (!chrome.runtime?.id) return Promise.resolve(null);
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  function toInject(type, data, sessionOverride) {
    bridgePort.postMessage({
      type: PREFIX + type,
      direction: "to-page",
      session: sessionOverride !== undefined ? sessionOverride : activeSession,
      data: data || {}
    });
  }

  bridgePort.onmessage = event => {
    const payload = event.data;
    if (!payload || payload.direction !== "from-page" || typeof payload.type !== "string" || !payload.type.startsWith(PREFIX)) {
      return;
    }
    if (!activeSession || payload.session !== activeSession) return;
    const type = payload.type.slice(PREFIX.length);
    const data = payload.data || {};

    switch (type) {
      case "SOURCE_STREAM_READY":
        if (currentRole === "source") {
          safeSendBg({ type: "SOURCE_READY", session: activeSession });
        }
        break;
      case "SOURCE_STREAM_ENDED":
        if (currentRole === "source") {
          safeSendBg({ type: "SOURCE_ENDED", session: activeSession });
        }
        break;
      case "RECEIVER_STREAM_READY":
        if (currentRole === "receiver") {
          safeSendBg({ type: "RECEIVER_READY", session: activeSession });
        }
        break;
      case "RECEIVER_SHARE_CONSUMED":
        if (currentRole === "receiver") {
          safeSendBg({ type: "RECEIVER_SHARE_CONSUMED", session: activeSession });
        }
        break;
      case "RECEIVER_SHARE_TIMEOUT":
        if (currentRole === "receiver") {
          safeSendBg({ type: "RECEIVER_SHARE_TIMEOUT", session: activeSession });
        }
        break;
      case "SIGNAL_OUT":
        if (peers.has(data.targetTabId)) {
          const cleanSignal = security.sanitizeSignal(data.signal);
          if (cleanSignal) {
            safeSendBg({
              type: "SIGNAL",
              targetTabId: data.targetTabId,
              signal: cleanSignal,
              session: activeSession
            });
          }
        }
        break;
      case "CONNECTION_FAILED":
        if (peers.has(data.remoteTabId)) {
          safeSendBg({
            type: "CONNECTION_FAILED",
            remoteTabId: data.remoteTabId,
            session: activeSession
          });
        }
        break;
    }
  };
  if (typeof bridgePort.start === "function") {
    bridgePort.start();
  }
  window.postMessage({ type: PREFIX + "INIT_PORT" }, location.origin, [bridgeChannel.port2]);

  // ---- 高性能可见性检查（优先原生 C++ checkVisibility，避免频繁 offsetParent 强制重排） ----
  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
    }
    return el.offsetParent !== null;
  }

  // ---- Messenger / Facebook 按钮精准识别引擎 ----
  const CAM_OFF_SVG = "M4.366 29.135a1.25 1.25 0 0 1-.043-1.723";
  const CAM_ON_SVG = "M9 9.5a4 4 0 0 0-4 4v9a4 4 0 0 0 4 4h10a4";

  // 修复原版 M29.043 11./0 6 损坏路径，保留真实有效 SVG 前缀
  const SHARE_SCREEN_SVG_PREFIXES = [
    "M8.75 25.25C8.75 26.216 9.534 27",
    "M29.043 11.06a1.25 1.25",
    "M6 9.5a2.5 2.5 0 0 1 2.5-2.5h19a2.5",
    "M4.5 7.5A2.5 2.5 0 0 1 7 5h22a2.5",
    "M6.5 7A2.5 2.5 0 0 1 9 4.5h18",
    "M5 6a3 3 0 0 1 3-3h20"
  ];

  const KNOWN_NON_SHARE_SVG = [
    CAM_OFF_SVG,
    CAM_ON_SVG,
    "M26 16c0 4.079-2.46 7.586-5.981 9.128",
    "M4.366 29.135",
    "M16 5.2a10.8 10.8 0 1 0 0 21.6",
    "M15.9 1.2C7.8 1.2 1.2 7.8"
  ];

  const SHARE_KEYWORDS = [
    ["share", "screen"], ["present", "screen"],
    ["共享", "屏幕"], ["分享", "屏幕"],
    ["分享", "畫面"], ["共享", "螢幕"], ["分享", "螢幕"],
    ["compartir", "pantalla"], ["partager", "écran"], ["partager", "ecran"],
    ["bildschirm", "teilen"], ["compartilhar", "tela"],
    ["画面", "共有"], ["화면", "공유"], ["condividi", "schermo"],
    ["демонстрация", "экран"], ["поделиться", "экран"],
    ["chia", "hình"], ["แชร์", "หน้าจอ"],
    ["bagikan", "layar"], ["berbagi", "layar"],
    ["ekran", "paylaş"], ["scherm", "delen"],
    ["dela", "skärm"], ["udostępnij", "ekran"], ["مشاركة", "الشاشة"]
  ];

  const STOP_SHARE_KEYWORDS = [
    ["stop", "shar"], ["stop", "present"],
    ["停止", "共享"], ["停止", "分享"], ["停止", "畫面"], ["停止", "螢幕"],
    ["dejar", "compartir"], ["detener", "compartir"],
    ["arrêter", "partag"], ["freigabe", "beenden"], ["teilen", "beenden"],
    ["parar", "compartilh"], ["interromper", "compartilh"],
    ["共有", "停止"], ["共有", "終了"], ["공유", "중지"], ["공유", "중단"],
    ["interrompi", "condivisi"], ["остановить", "демонстрац"], ["прекратить", "демонстрац"],
    ["dừng", "chia"], ["หยุด", "แชร์"], ["berhenti", "berbagi"], ["hentikan", "berbagi"],
    ["paylaşım", "durdur"], ["delen", "stoppen"], ["sluta", "dela"],
    ["zatrzymaj", "udostępni"], ["إيقاف", "مشاركة"]
  ];

  const CAM_ENABLE_KEYWORDS = ["turn on video", "turn on camera", "start video", "开启视讯", "開啟視訊", "开启摄像头", "打开摄像头", "开启视频"];
  const CAM_DISABLE_KEYWORDS = ["turn off video", "turn off camera", "stop video", "关闭视讯", "關閉視訊", "关闭摄像头", "关闭视频"];

  function findShareButton() {
    const labeledButtons = document.querySelectorAll('[role="button"][aria-label], button[aria-label]');
    for (const btn of labeledButtons) {
      if (!isElementVisible(btn)) continue;
      const label = (btn.getAttribute("aria-label") || "").toLowerCase();
      for (const [a, b] of SHARE_KEYWORDS) {
        if (label.includes(a) && label.includes(b)) {
          // 排除“停止共享”按钮被当作“开始共享”误点
          const isStop = STOP_SHARE_KEYWORDS.some(([sa, sb]) => label.includes(sa) && label.includes(sb));
          if (!isStop) return btn;
        }
      }
    }

    const candidates = [];
    const roleButtons = document.querySelectorAll('[role="button"], button');
    for (const btn of roleButtons) {
      if (!isElementVisible(btn)) continue;
      const paths = btn.querySelectorAll("svg path");
      for (const p of paths) {
        const d = p.getAttribute("d") || "";
        if (KNOWN_NON_SHARE_SVG.some(prefix => d.startsWith(prefix))) break;
        if (SHARE_SCREEN_SVG_PREFIXES.some(prefix => d.startsWith(prefix))) {
          candidates.push(btn);
          break;
        }
      }
    }
    return candidates.length === 1 ? candidates[0] : null;
  }

  async function waitForShareButton(maxWaitMs = 650) {
    const immediate = findShareButton();
    if (immediate) return immediate;
    if (maxWaitMs <= 0) return null;

    return new Promise(resolve => {
      let settled = false;
      const done = btn => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve(btn);
      };
      const observer = new MutationObserver(() => {
        const found = findShareButton();
        if (found) done(found);
      });
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["aria-label", "style", "class", "hidden"]
      });
      const timer = setTimeout(() => done(findShareButton()), maxWaitMs);
    });
  }

  function findStopShareButton() {
    const allBtns = document.querySelectorAll('[role="button"][aria-label], button[aria-label]');
    for (const btn of allBtns) {
      if (!isElementVisible(btn)) continue;
      const label = (btn.getAttribute("aria-label") || "").toLowerCase();
      for (const [a, b] of STOP_SHARE_KEYWORDS) {
        if (label.includes(a) && label.includes(b)) return btn;
      }
    }
    return null;
  }

  function realClick(el) {
    if (!el) return false;
    try { el.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch {}
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      try {
        el.dispatchEvent(new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window
        }));
      } catch {}
    }
    try { el.click(); } catch {}
    return true;
  }

  function findButtonsBySvgPrefix(prefix) {
    const matches = [];
    const buttons = document.querySelectorAll('[role="button"], button');
    for (const btn of buttons) {
      if (!isElementVisible(btn)) continue;
      for (const p of btn.querySelectorAll("svg path")) {
        if ((p.getAttribute("d") || "").startsWith(prefix)) {
          matches.push(btn);
          break;
        }
      }
    }
    return matches;
  }

  let cachedCamState = false;

  function detectCameraOn() {
    if (findButtonsBySvgPrefix(CAM_ON_SVG).length > 0) return true;
    const labeled = document.querySelectorAll('[role="button"][aria-label], button[aria-label]');
    for (const btn of labeled) {
      if (!isElementVisible(btn)) continue;
      const label = (btn.getAttribute("aria-label") || "").toLowerCase();
      if (CAM_DISABLE_KEYWORDS.some(k => label.includes(k))) return true;
    }
    return false;
  }

  function setCameraState(enable) {
    let clicked = 0;
    const targetSvg = enable ? CAM_OFF_SVG : CAM_ON_SVG;
    const targetKeywords = enable ? CAM_ENABLE_KEYWORDS : CAM_DISABLE_KEYWORDS;

    for (const btn of findButtonsBySvgPrefix(targetSvg)) {
      realClick(btn);
      clicked++;
    }
    if (clicked === 0) {
      const labeled = document.querySelectorAll('[role="button"][aria-label], button[aria-label]');
      for (const btn of labeled) {
        if (!isElementVisible(btn)) continue;
        const label = (btn.getAttribute("aria-label") || "").toLowerCase();
        if (targetKeywords.some(k => label.includes(k))) {
          realClick(btn);
          clicked++;
        }
      }
    }
    scheduleUiSync();
    return clicked;
  }

  function nudgeMessengerLayout() {
    // 轻量单次重算通知，避免原版 12 次强制整页 style.transform 抖动
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event("resize"));
    });
  }

  // ---- background.js -> call-content.js 指令处理 ----
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !msg || typeof msg.type !== "string") return;

    if (["CREATE_OFFER", "SIGNAL", "CLICK_SHARE"].includes(msg.type) &&
        (!activeSession || msg.session !== activeSession)) {
      return;
    }

    switch (msg.type) {
      case "PING":
        sendResponse({
          ok: true,
          inCall: isGroupCallPage(),
          anyCall: isAnyCallPage(),
          cameraOn: detectCameraOn(),
          hasShareButton: Boolean(findShareButton())
        });
        return true;

      case "SET_ROLE":
        if (!["source", "receiver"].includes(msg.role) ||
            typeof msg.session !== "string" || !msg.session || msg.session.length > 64 ||
            !security.isTabIdList(msg.peers)) {
          return;
        }
        commandGeneration++;
        activeSession = msg.session;
        currentRole = msg.role;
        peers = new Set(msg.peers);
        toInject("SET_ROLE", { role: msg.role, peers: msg.peers }, msg.session);
        sendResponse({ ok: true });
        return true;

      case "CREATE_OFFER":
        if (currentRole !== "source" || !peers.has(msg.targetTabId)) return;
        toInject("CREATE_OFFER", { targetTabId: msg.targetTabId });
        sendResponse({ ok: true });
        return true;

      case "SIGNAL": {
        const cleanSignal = security.sanitizeSignal(msg.signal);
        if (!peers.has(msg.fromTabId) || !cleanSignal) return;
        toInject("HANDLE_SIGNAL", { fromTabId: msg.fromTabId, signal: cleanSignal });
        sendResponse({ ok: true });
        return true;
      }

      case "CLICK_SHARE": {
        const waitMs = Number.isSafeInteger(msg.waitMs) ? Math.min(2000, Math.max(0, msg.waitMs)) : 0;
        waitForShareButton(waitMs).then(btn => {
          if (btn && activeSession === msg.session) {
            realClick(btn);
            sendResponse({ ok: true, found: true });
          } else {
            sendResponse({ ok: true, found: false });
          }
        });
        return true;
      }

      case "STOP_SHARING": {
        const gen = ++commandGeneration;
        const prevSession = activeSession;
        activeSession = null;
        currentRole = null;
        peers.clear();
        // 强制清理：即使 Service Worker 重启导致 session 失步，也 100% 释放媒体流与连接
        toInject("STOP_SHARING", { force: true }, prevSession);
        updateDockSharing(false);
        const stopBtn = findStopShareButton();
        if (stopBtn) {
          realClick(stopBtn);
        } else {
          setTimeout(() => {
            if (gen !== commandGeneration) return;
            const retryBtn = findStopShareButton();
            if (retryBtn) realClick(retryBtn);
          }, 500);
        }
        setTimeout(() => {
          if (gen === commandGeneration) nudgeMessengerLayout();
        }, 800);
        sendResponse({ ok: true });
        return true;
      }

      case "SET_CAMERA": {
        if (typeof msg.enable !== "boolean") return;
        const changed = setCameraState(msg.enable);
        sendResponse({ ok: true, changed });
        return true;
      }

      case "UPDATE_BUTTON":
        updateDockSharing(Boolean(msg.sharing));
        sendResponse({ ok: true });
        return true;

      case "NUDGE_LAYOUT":
        nudgeMessengerLayout();
        sendResponse({ ok: true });
        return true;
    }
  });

  // ---- 通话页面判定与零轮询生命周期观察 ----
  function isGroupCallPage() {
    return security.isCallUrl(window.location.href, false);
  }

  function isAnyCallPage() {
    return security.isCallUrl(window.location.href, true);
  }

  // ---- 高颜值可拖拽 Shadow DOM 灵动悬浮舱 ----
  let hostEl = null;
  let shareBtnEl = null;
  let camBtnEl = null;
  let toastEl = null;
  let toastTimer = null;
  let isSharingUi = false;
  let domObserver = null;
  let rafScheduled = false;

  const SVG_SCREEN = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="19" height="13" rx="2.5"/><path d="M8 20h8M12 17v3"/><path d="M9.5 10.5L12 8l2.5 2.5M12 8v5"/></svg>';
  const SVG_STOP = '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>';
  const SVG_CAM_ON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6.5" width="13.5" height="11" rx="2.5"/><path d="M16 10.5l5-3v9l-5-3z"/></svg>';
  const SVG_CAM_OFF = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.5 6.5H13.5a2.5 2.5 0 0 1 2.5 2.5v2.5m0 4v.5a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 2 16V9a2.5 2.5 0 0 1 2.1-2.46"/><path d="M16 10.5l5-3v9l-2.5-1.5"/></svg>';

  function showDockToast(text, tone = "info") {
    if (!toastEl) return;
    clearTimeout(toastTimer);
    toastEl.textContent = text;
    toastEl.dataset.tone = tone;
    toastEl.classList.add("visible");
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.classList.remove("visible");
    }, 3200);
  }

  function mountCallDock() {
    if (hostEl || !isGroupCallPage()) return;

    hostEl = document.createElement("div");
    hostEl.id = "bcs-floating-dock";
    hostEl.style.cssText = "position:fixed;right:24px;bottom:108px;z-index:2147483640;touch-action:none;";
    const shadow = hostEl.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
      .dock {
        display: flex; flex-direction: column; align-items: center; gap: 8px;
        padding: 8px 7px; border-radius: 22px;
        background: rgba(15, 23, 42, 0.78);
        backdrop-filter: blur(14px) saturate(160%);
        -webkit-backdrop-filter: blur(14px) saturate(160%);
        border: 1px solid rgba(255, 255, 255, 0.16);
        box-shadow: 0 12px 28px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.14);
        user-select: none;
      }
      .grip {
        width: 20px; height: 5px; border-radius: 99px;
        background: rgba(255, 255, 255, 0.28);
        cursor: grab; margin: 1px 0 2px;
        transition: background 0.15s;
      }
      .grip:hover { background: rgba(255, 255, 255, 0.55); }
      .grip:active { cursor: grabbing; }
      .btn {
        position: relative;
        width: 38px; height: 38px; border-radius: 50%; border: none;
        display: flex; align-items: center; justify-content: center;
        color: #fff; cursor: pointer;
        transition: transform 0.16s cubic-bezier(0.2, 0.8, 0.2, 1), filter 0.16s, box-shadow 0.2s;
        outline: none;
      }
      .btn:hover:not(:disabled) { transform: scale(1.08); filter: brightness(1.08); }
      .btn:active:not(:disabled) { transform: scale(0.95); }
      .btn:disabled { opacity: 0.52; cursor: wait; }
      .btn-share {
        background: linear-gradient(135deg, #2563eb, #0ea5e9);
        box-shadow: 0 4px 12px rgba(14, 165, 233, 0.42);
      }
      .btn-share.active {
        background: linear-gradient(135deg, #ef4444, #dc2626);
        box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.28), 0 4px 12px rgba(239, 68, 68, 0.45);
      }
      .btn-cam {
        background: linear-gradient(135deg, #10b981, #059669);
        box-shadow: 0 4px 12px rgba(16, 185, 129, 0.36);
      }
      .btn-cam.cam-on {
        background: linear-gradient(135deg, #f59e0b, #ea580c);
        box-shadow: 0 4px 12px rgba(234, 88, 12, 0.38);
      }
      .btn[data-tip]::after {
        content: attr(data-tip);
        position: absolute; right: 48px; top: 50%; transform: translateY(-50%) translateX(4px);
        white-space: nowrap; pointer-events: none; opacity: 0;
        padding: 5px 10px; border-radius: 8px;
        font-size: 12px; font-weight: 600; color: #f8fafc;
        background: rgba(15, 23, 42, 0.94);
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 6px 16px rgba(0, 0, 0, 0.28);
        transition: opacity 0.15s, transform 0.15s;
      }
      .btn:hover::after { opacity: 1; transform: translateY(-50%) translateX(0); }
      .toast {
        position: absolute; right: 56px; top: 50%; transform: translateY(-50%) scale(0.95);
        min-width: 150px; max-width: 240px; padding: 8px 12px; border-radius: 10px;
        font-size: 12px; line-height: 1.45; font-weight: 600; color: #fff;
        background: rgba(15, 23, 42, 0.95);
        border: 1px solid rgba(255, 255, 255, 0.16);
        box-shadow: 0 10px 24px rgba(0, 0, 0, 0.35);
        opacity: 0; pointer-events: none;
        transition: opacity 0.18s, transform 0.18s;
      }
      .toast.visible { opacity: 1; transform: translateY(-50%) scale(1); }
      .toast[data-tone="error"] { border-color: rgba(248, 113, 113, 0.6); color: #fecaca; }
      .toast[data-tone="ok"] { border-color: rgba(52, 211, 153, 0.6); color: #d1fae5; }
    `;

    const dock = document.createElement("div");
    dock.className = "dock";

    const grip = document.createElement("div");
    grip.className = "grip";
    grip.title = "按住拖动位置";

    shareBtnEl = document.createElement("button");
    shareBtnEl.type = "button";
    shareBtnEl.className = "btn btn-share";
    shareBtnEl.innerHTML = SVG_SCREEN;
    shareBtnEl.dataset.tip = "一键多群共享屏幕";

    camBtnEl = document.createElement("button");
    camBtnEl.type = "button";
    camBtnEl.className = "btn btn-cam";
    camBtnEl.innerHTML = SVG_CAM_ON;
    camBtnEl.dataset.tip = "批量开启所有摄像头";

    toastEl = document.createElement("div");
    toastEl.className = "toast";

    // 拖拽移动逻辑
    let dragging = false;
    let startX = 0, startY = 0, origRight = 24, origBottom = 108;
    grip.addEventListener("pointerdown", e => {
      if (!e.isTrusted) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = hostEl.getBoundingClientRect();
      origRight = window.innerWidth - rect.right;
      origBottom = window.innerHeight - rect.bottom;
      grip.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    grip.addEventListener("pointermove", e => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const nextRight = Math.max(8, Math.min(window.innerWidth - 60, origRight - dx));
      const nextBottom = Math.max(8, Math.min(window.innerHeight - 120, origBottom - dy));
      hostEl.style.right = nextRight + "px";
      hostEl.style.bottom = nextBottom + "px";
    });
    grip.addEventListener("pointerup", () => { dragging = false; });
    grip.addEventListener("pointercancel", () => { dragging = false; });

    // 多群共享点击
    shareBtnEl.addEventListener("click", async event => {
      if (!event.isTrusted) return;
      if (!chrome.runtime?.id) {
        showDockToast("插件刚刚已更新，请刷新此网页后即可使用", "error");
        return;
      }
      shareBtnEl.disabled = true;
      try {
        if (isSharingUi) {
          await safeSendBg({ type: "STOP_SHARING" });
          updateDockSharing(false);
          showDockToast("已停止全部群组的屏幕共享", "ok");
        } else {
          const result = await safeSendBg({ type: "TOGGLE_SHARING" });
          if (result && result.ok) {
            updateDockSharing(Boolean(result.sharing));
          } else {
            showDockToast((result && result.error) || "共享未启动，请打开右上角插件面板检查勾选", "error");
          }
        }
      } finally {
        shareBtnEl.disabled = false;
      }
    });

    // 批量摄像头点击
    camBtnEl.addEventListener("click", async event => {
      if (!event.isTrusted) return;
      if (!chrome.runtime?.id) {
        showDockToast("插件已更新，请刷新此网页后重试", "error");
        return;
      }
      camBtnEl.disabled = true;
      try {
        const enable = !detectCameraOn();
        setCameraState(enable);
        const res = await safeSendBg({ type: "TOGGLE_ALL_CAMERAS", enable });
        const count = (res && typeof res.total === "number") ? res.total + 1 : 1;
        showDockToast(enable ? `已同步开启 ${count} 个通话摄像头` : `已同步关闭 ${count} 个通话摄像头`, "ok");
      } finally {
        camBtnEl.disabled = false;
        setTimeout(scheduleUiSync, 350);
      }
    });

    dock.append(grip, shareBtnEl, camBtnEl, toastEl);
    shadow.append(style, dock);
    document.documentElement.appendChild(hostEl);

    syncCameraButtonUi();
    safeSendBg({ type: "GET_STATE" }).then(state => {
      if (state) updateDockSharing(Boolean(state.sharing));
    });
    startLocalDomObserver();
  }

  function unmountCallDock() {
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
      shareBtnEl = null;
      camBtnEl = null;
      toastEl = null;
    }
  }

  function updateDockSharing(sharing) {
    isSharingUi = sharing;
    if (!shareBtnEl) return;
    if (sharing) {
      shareBtnEl.classList.add("active");
      shareBtnEl.innerHTML = SVG_STOP;
      shareBtnEl.dataset.tip = "一键停止所有群共享";
    } else {
      shareBtnEl.classList.remove("active");
      shareBtnEl.innerHTML = SVG_SCREEN;
      shareBtnEl.dataset.tip = "一键多群共享屏幕";
    }
  }

  function syncCameraButtonUi() {
    if (!camBtnEl) return;
    const isOn = detectCameraOn();
    cachedCamState = isOn;
    if (isOn) {
      camBtnEl.classList.add("cam-on");
      camBtnEl.innerHTML = SVG_CAM_OFF;
      camBtnEl.dataset.tip = "批量关闭所有摄像头";
    } else {
      camBtnEl.classList.remove("cam-on");
      camBtnEl.innerHTML = SVG_CAM_ON;
      camBtnEl.dataset.tip = "批量开启所有摄像头";
    }
  }

  function scheduleUiSync() {
    if (rafScheduled || !hostEl) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      if (!isGroupCallPage()) {
        unmountCallDock();
        return;
      }
      const nextCam = detectCameraOn();
      if (nextCam !== cachedCamState) {
        syncCameraButtonUi();
      }
    });
  }

  // 仅在处于通话页面时启动防抖 MutationObserver，普通 Messenger/Facebook 聊天页面 0 监听 0 开销
  function startLocalDomObserver() {
    if (domObserver) return;
    let debounceId = null;
    domObserver = new MutationObserver(() => {
      if (debounceId) return;
      debounceId = setTimeout(() => {
        debounceId = null;
        scheduleUiSync();
      }, 250);
    });
    domObserver.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-label"]
    });
  }

  function handleRouteChange() {
    if (isGroupCallPage()) {
      mountCallDock();
    } else {
      unmountCallDock();
    }
  }

  if (globalThis.navigation && typeof globalThis.navigation.addEventListener === "function") {
    globalThis.navigation.addEventListener("navigatesuccess", handleRouteChange);
  }
  window.addEventListener("popstate", handleRouteChange);
  window.addEventListener("hashchange", handleRouteChange);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", handleRouteChange, { once: true });
  } else {
    handleRouteChange();
  }
})();
