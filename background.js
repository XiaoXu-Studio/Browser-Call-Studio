// byUS小序 · 全能通话与拉线助手 (Browser Call Studio)
// MV3 统一后台调度中心：
// 1. 网页麦克风拉线动态注册引擎（支持 3 种音频预设 + 单网站暂停例外 + 零冗余状态缓存）
// 2. 多群屏幕共享与摄像头调度引擎（storage.session 防休眠持久化 + 全并行流水线 + 按需无感窗口自适应）
"use strict";

importScripts("core/security.js", "core/audio-presets.js");

const security = globalThis.BCSecurity;
const audioPresets = globalThis.BCAudioPresets;

const AUDIO_SCRIPT_ID = "bcs-audio-compat-main";
const LOG_LIMIT = 500;

// ---- 音频拉线配置内存缓存 ----
let audioConfig = {
  enabled: true,
  presetId: "line-in",
  excludedOrigins: []
};
let audioInitialized = false;
let audioQueue = Promise.resolve();

// ---- 多群屏幕共享状态机（实时镜像至 chrome.storage.session，防止 SW 30s 休眠丢失状态） ----
let sessionHydrated = false;
let hydratePromise = null;

let activeSession = null;
let sourceReadyHandled = false;
let sharing = false;
let stopping = false;
let starting = false;
let sourceTabId = null;
const receiverTabs = new Set();
let selectedTabIds = null; // null 代表尚未手动筛选（默认全选），数组代表显式勾选
let preferredSourceTabId = null;

// windowId -> { width, height, left, top, state, refCount }
const savedWindowSizes = new Map();
const signalCounts = new Map();

const receiverReadyWaiters = new Map();
const receiverConsumedWaiters = new Map();
const receiverReadyState = new Set();
const receiverConsumedState = new Set();

const eventLog = [];
const tabDiagnostics = new Map();
let lastStartAt = null;
let lastStopAt = null;

// ============================================================================
// 日志与诊断辅助
// ============================================================================

function formatLogArg(arg) {
  if (typeof arg === "string") return security.sanitizeText(arg);
  if (arg instanceof Error) return security.sanitizeText(arg.message);
  try {
    return security.sanitizeText(JSON.stringify(arg));
  } catch {
    return security.sanitizeText(String(arg));
  }
}

function log(...args) {
  const entry = {
    time: new Date().toISOString(),
    args: args.map(formatLogArg)
  };
  eventLog.push(entry);
  if (eventLog.length > LOG_LIMIT) eventLog.shift();
}

function markTab(tabId, patch) {
  if (!security.isTabId(tabId)) return;
  const prev = tabDiagnostics.get(tabId) || {};
  tabDiagnostics.set(tabId, {
    ...prev,
    ...patch,
    tabId,
    updatedAt: new Date().toISOString()
  });
  if (tabDiagnostics.size > 128) {
    tabDiagnostics.delete(tabDiagnostics.keys().next().value);
  }
}

// ============================================================================
// Session 持久化与水合（彻底修复 MV3 Service Worker 休眠重启失忆漏洞）
// ============================================================================

async function persistSessionState() {
  if (!chrome.storage?.session) return;
  try {
    const winEntries = [];
    for (const [winId, info] of savedWindowSizes.entries()) {
      winEntries.push([winId, info]);
    }
    await chrome.storage.session.set({
      bcsSessionState: {
        activeSession,
        sourceReadyHandled,
        sharing,
        sourceTabId,
        receiverTabs: [...receiverTabs],
        selectedTabIds,
        preferredSourceTabId,
        savedWindowSizes: winEntries,
        lastStartAt,
        lastStopAt
      }
    });
  } catch { /* ignore storage quota or transient errors */ }
}

async function ensureStateReady() {
  if (sessionHydrated && audioInitialized) return;
  if (!hydratePromise) {
    hydratePromise = (async () => {
      try {
        if (chrome.storage?.local?.setAccessLevel) {
          await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});
        }
        if (chrome.storage?.session?.setAccessLevel) {
          await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});
        }
      } catch {}

      // 1. 恢复音频配置
      try {
        const stored = await chrome.storage.local.get(["audioEnabled", "audioPreset", "excludedOrigins", "enabled"]);
        // 兼容旧版 enabled 字段平滑迁移
        const enabled = typeof stored.audioEnabled === "boolean"
          ? stored.audioEnabled
          : (stored.enabled !== false);
        const presetId = audioPresets.isValidPresetId(stored.audioPreset) ? stored.audioPreset : "line-in";
        const excludedOrigins = security.isExcludedOriginsList(stored.excludedOrigins) ? stored.excludedOrigins : [];

        audioConfig = { enabled, presetId, excludedOrigins };
        await syncAudioContentScripts(audioConfig);
        if (typeof stored.audioEnabled !== "boolean" || stored.audioPreset !== presetId) {
          await chrome.storage.local.set({
            audioEnabled: enabled,
            audioPreset: presetId,
            excludedOrigins
          }).catch(() => {});
        }
        audioInitialized = true;
      } catch {
        audioInitialized = true;
      }

      // 2. 恢复多群共享会话状态
      if (!sessionHydrated && chrome.storage?.session) {
        try {
          const data = await chrome.storage.session.get("bcsSessionState");
          const s = data && data.bcsSessionState;
          if (s && typeof s === "object") {
            activeSession = typeof s.activeSession === "string" ? s.activeSession : null;
            sourceReadyHandled = Boolean(s.sourceReadyHandled);
            sharing = Boolean(s.sharing && activeSession);
            sourceTabId = security.isTabId(s.sourceTabId) ? s.sourceTabId : null;
            receiverTabs.clear();
            if (security.isTabIdList(s.receiverTabs)) {
              for (const id of s.receiverTabs) receiverTabs.add(id);
            }
            selectedTabIds = security.isTabIdList(s.selectedTabIds) ? s.selectedTabIds : null;
            preferredSourceTabId = security.isTabId(s.preferredSourceTabId) ? s.preferredSourceTabId : null;
            savedWindowSizes.clear();
            if (Array.isArray(s.savedWindowSizes)) {
              for (const pair of s.savedWindowSizes) {
                if (Array.isArray(pair) && Number.isSafeInteger(pair[0]) && pair[1] && typeof pair[1] === "object") {
                  savedWindowSizes.set(pair[0], pair[1]);
                }
              }
            }
            lastStartAt = typeof s.lastStartAt === "string" ? s.lastStartAt : null;
            lastStopAt = typeof s.lastStopAt === "string" ? s.lastStopAt : null;
          }
        } catch {}
      }
      sessionHydrated = true;
      await syncActionBadge();
    })().finally(() => {
      hydratePromise = null;
    });
  }
  await hydratePromise;
}

// 启动时自动预热
ensureStateReady().catch(() => {});
chrome.runtime.onInstalled?.addListener(() => { ensureStateReady().catch(() => {}); });
chrome.runtime.onStartup?.addListener(() => { ensureStateReady().catch(() => {}); });

// ============================================================================
// 统一图标徽章 (Badge)
// ============================================================================

async function syncActionBadge() {
  try {
    if (sharing) {
      const count = 1 + receiverTabs.size;
      await chrome.action.setBadgeText({ text: count > 9 ? "LIVE" : `${count}群` });
      await chrome.action.setBadgeBackgroundColor({ color: "#2563EB" });
      await chrome.action.setTitle({
        title: `全能通话与拉线助手 · 正在同步共享 ${count} 个通话`
      });
    } else if (audioConfig.enabled) {
      const preset = audioPresets.getPreset(audioConfig.presetId);
      await chrome.action.setBadgeText({ text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#059669" });
      await chrome.action.setTitle({
        title: `全能通话与拉线助手 · ${preset.label}已开启`
      });
    } else {
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setTitle({
        title: "全能通话与拉线助手 · 待命中"
      });
    }
  } catch {}
}

// ============================================================================
// 模块 A：网页音频拉线动态注册与页面实时诊断
// ============================================================================

function buildAudioScriptSpec(cfg) {
  const preset = audioPresets.getPreset(cfg.presetId);
  const spec = {
    id: AUDIO_SCRIPT_ID,
    matches: ["http://*/*", "https://*/*"],
    js: [`content/audio-config-${preset.id}.js`, "content/audio-hook.js"],
    allFrames: true,
    matchOriginAsFallback: true,
    runAt: "document_start",
    world: "MAIN",
    persistAcrossSessions: true
  };
  if (Array.isArray(cfg.excludedOrigins) && cfg.excludedOrigins.length > 0) {
    spec.excludeMatches = cfg.excludedOrigins.map(origin => `${origin}/*`);
  }
  return spec;
}

async function syncAudioContentScripts(cfg) {
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [AUDIO_SCRIPT_ID] });
  const hasExisting = existing.length > 0;
  if (!cfg.enabled) {
    if (hasExisting) {
      await chrome.scripting.unregisterContentScripts({ ids: [AUDIO_SCRIPT_ID] });
    }
    return;
  }
  const spec = buildAudioScriptSpec(cfg);
  if (hasExisting) {
    await chrome.scripting.unregisterContentScripts({ ids: [AUDIO_SCRIPT_ID] });
  }
  await chrome.scripting.registerContentScripts([spec]);
}

async function inspectAudioTab(tab) {
  const tabId = tab && tab.id;
  const tabUrl = tab && tab.url;
  const origin = security.extractHttpOrigin(tabUrl);
  const siteExcluded = Boolean(origin && audioConfig.excludedOrigins.includes(origin));

  if (!security.isTabId(tabId) || !origin) {
    return {
      origin: null,
      siteExcluded: false,
      summary: {
        code: "restricted",
        tone: "neutral",
        needsReload: false,
        text: "当前为浏览器系统页",
        hint: "请切换到通话网页（如 Messenger、网页语音房等）查看麦克风拉线状态。"
      }
    };
  }

  let timer = null;
  try {
    const inspection = chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: () => {
        const inspect = globalThis[Symbol.for("byUSXiaoxu.callStudio.audioDiagnostic")];
        if (typeof inspect !== "function") return null;
        const result = inspect();
        if (!result || typeof result !== "object") return null;
        const keys = ["version", "preset", "available", "hooked", "live", "processing", "unknown", "muted", "pending", "error"];
        const safe = {};
        for (const k of keys) {
          const v = result[k];
          safe[k] =
            v === null ||
            typeof v === "boolean" ||
            (typeof v === "number" && Number.isFinite(v)) ||
            (typeof v === "string" && v.length <= 64)
              ? v
              : null;
        }
        return safe;
      }
    });

    const results = await Promise.race([
      inspection,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Audio inspection timeout")), 2500);
      })
    ]);

    const summary = audioPresets.summarizeFrames(results, {
      enabled: audioConfig.enabled,
      presetId: audioConfig.presetId,
      siteExcluded,
      version: chrome.runtime.getManifest().version
    });
    return { origin, siteExcluded, summary };
  } catch {
    return {
      origin,
      siteExcluded,
      summary: {
        code: "restricted",
        tone: "neutral",
        needsReload: false,
        text: "此页面受浏览器保护无法检测",
        hint: "扩展商店或受限页面不支持脚本检测；普通通话网页不受影响。"
      }
    };
  } finally {
    clearTimeout(timer);
  }
}

async function getAudioStatusForPopup() {
  await ensureStateReady();
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabInfo = await inspectAudioTab(activeTab);
  return {
    ok: true,
    enabled: audioConfig.enabled,
    presetId: audioConfig.presetId,
    excludedOrigins: [...audioConfig.excludedOrigins],
    activeTabId: activeTab?.id ?? null,
    origin: tabInfo.origin,
    siteExcluded: tabInfo.siteExcluded,
    page: tabInfo.summary
  };
}

function updateAudioSettings(patch) {
  const op = audioQueue.catch(() => {}).then(async () => {
    await ensureStateReady();
    const prev = {
      enabled: audioConfig.enabled,
      presetId: audioConfig.presetId,
      excludedOrigins: [...audioConfig.excludedOrigins]
    };

    const next = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
      presetId: audioPresets.isValidPresetId(patch.presetId) ? patch.presetId : prev.presetId,
      excludedOrigins: prev.excludedOrigins
    };

    if (typeof patch.toggleOrigin === "string") {
      const cleanOrigin = security.extractHttpOrigin(patch.toggleOrigin);
      if (cleanOrigin) {
        const set = new Set(next.excludedOrigins);
        if (patch.exclude === true) set.add(cleanOrigin);
        else if (patch.exclude === false) set.delete(cleanOrigin);
        next.excludedOrigins = [...set].slice(0, 500);
      }
    } else if (security.isExcludedOriginsList(patch.excludedOrigins)) {
      next.excludedOrigins = [...patch.excludedOrigins];
    }

    await syncAudioContentScripts(next);
    try {
      await chrome.storage.local.set({
        audioEnabled: next.enabled,
        audioPreset: next.presetId,
        excludedOrigins: next.excludedOrigins
      });
    } catch (err) {
      await syncAudioContentScripts(prev).catch(() => {});
      throw err;
    }

    audioConfig = next;
    await syncActionBadge();
    return getAudioStatusForPopup();
  });
  audioQueue = op.catch(() => {});
  return op;
}

// ============================================================================
// 模块 B：Messenger / Facebook 多群屏幕共享与摄像头控制引擎
// ============================================================================

function getShareState() {
  return {
    sharing,
    stopping,
    sourceTabId,
    receiverTabs: [...receiverTabs],
    selectedTabIds: selectedTabIds ? [...selectedTabIds] : null,
    preferredSourceTabId
  };
}

async function refreshCallTabs() {
  const tabs = await chrome.tabs.query({
    url: ["https://www.messenger.com/*", "https://www.facebook.com/*"]
  });
  return tabs
    .filter(t => security.isCallUrl(t.url, false))
    .map(t => ({
      id: t.id,
      windowId: t.windowId,
      title: t.title || "(群组通话)",
      url: t.url,
      inCall: true
    }));
}

async function safeSendToCallTab(tabId, msg, allowDirectCall = false) {
  try {
    if (!security.isTabId(tabId)) return null;
    const tab = await chrome.tabs.get(tabId);
    if (!security.isCallUrl(tab.url, allowDirectCall)) return null;
    if (msg.session && msg.session !== activeSession) return null;
    return await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
  } catch (err) {
    markTab(tabId, {
      error: err.message || "send failed",
      lastEvent: `send-${msg?.type || "msg"}-failed`
    });
    return null;
  }
}

async function ensureCallScripts(tabId) {
  const pong = await safeSendToCallTab(tabId, { type: "PING" }, true);
  if (pong && pong.ok) {
    markTab(tabId, { injected: true, lastEvent: "script-ping-ok", error: null });
    return true;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/call-inject.js"],
      world: "MAIN"
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["core/security.js", "content/call-content.js"]
    });
    markTab(tabId, { injected: true, lastEvent: "script-injected", error: null });
    return true;
  } catch (err) {
    log(`注入脚本失败 tab ${tabId}:`, err.message);
    markTab(tabId, { injected: false, lastEvent: "script-inject-failed", error: err.message });
    return false;
  }
}

// 智能窗口尺寸保护：支持记录还原 maximized/fullscreen/minimized，且绝不把本来够大的窗口缩窄
async function ensureWindowReadyForButton(tabId, minWidth, minHeight, focusWindow = false) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(tab.windowId);

    // 激活该窗口内的对应通话标签页（防止多标签页同窗口时按钮不在当前活动页）
    if (!tab.active) {
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    }

    // 最大化或全屏窗口本身已有充足宽度，只需按需置顶，绝不破坏最大化状态！
    if (win.state === "maximized" || win.state === "fullscreen") {
      if (focusWindow) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return false;
    }

    const curW = win.width || 800;
    const curH = win.height || 600;
    const needW = minWidth ? Math.max(curW, minWidth) : curW;
    const needH = minHeight ? Math.max(curH, minHeight) : curH;
    const wasMinimized = win.state === "minimized";

    if (!wasMinimized && needW === curW && needH === curH) {
      if (focusWindow) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return false;
    }

    if (!savedWindowSizes.has(tab.windowId)) {
      savedWindowSizes.set(tab.windowId, {
        width: win.width,
        height: win.height,
        left: win.left,
        top: win.top,
        state: win.state || "normal",
        refCount: 1
      });
    } else {
      savedWindowSizes.get(tab.windowId).refCount++;
    }

    if (wasMinimized) {
      await chrome.windows.update(tab.windowId, { state: "normal" }).catch(() => {});
    }

    let screenLeft = 0;
    let screenRight = 1920;
    try {
      const displays = await chrome.system.display.getInfo();
      const winLeft = typeof win.left === "number" ? win.left : 0;
      const winCenter = winLeft + curW / 2;
      for (const d of displays) {
        const dl = d.bounds.left;
        const dr = dl + d.bounds.width;
        if (winCenter >= dl && winCenter < dr) {
          screenLeft = dl;
          screenRight = dr;
          break;
        }
      }
    } catch {}

    let newLeft = typeof win.left === "number" ? win.left : screenLeft;
    if (newLeft + needW > screenRight) {
      newLeft = Math.max(screenLeft, newLeft + curW - needW);
    }

    const updateSpec = { width: needW, left: newLeft };
    if (minHeight !== null) updateSpec.height = needH;
    if (focusWindow) updateSpec.focused = true;

    await chrome.windows.update(tab.windowId, updateSpec);
    await persistSessionState();
    return true;
  } catch (err) {
    log("调整窗口失败:", err.message);
    return false;
  }
}

async function restoreWindowForTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const entry = savedWindowSizes.get(tab.windowId);
    if (!entry) return;
    entry.refCount--;
    if (entry.refCount <= 0) {
      savedWindowSizes.delete(tab.windowId);
      if (entry.state === "maximized" || entry.state === "fullscreen" || entry.state === "minimized") {
        await chrome.windows.update(tab.windowId, { state: entry.state }).catch(() => {});
      } else {
        const spec = {};
        if (typeof entry.width === "number") spec.width = entry.width;
        if (typeof entry.height === "number") spec.height = entry.height;
        if (typeof entry.left === "number") spec.left = entry.left;
        if (typeof entry.top === "number") spec.top = entry.top;
        await chrome.windows.update(tab.windowId, spec).catch(() => {});
      }
      await persistSessionState();
    }
  } catch {}
}

async function restoreAllSavedWindows() {
  for (const [windowId, entry] of savedWindowSizes.entries()) {
    try {
      if (entry.state === "maximized" || entry.state === "fullscreen" || entry.state === "minimized") {
        await chrome.windows.update(windowId, { state: entry.state });
      } else {
        const spec = {};
        if (typeof entry.width === "number") spec.width = entry.width;
        if (typeof entry.height === "number") spec.height = entry.height;
        if (typeof entry.left === "number") spec.left = entry.left;
        if (typeof entry.top === "number") spec.top = entry.top;
        await chrome.windows.update(windowId, spec);
      }
    } catch {}
  }
  savedWindowSizes.clear();
  await persistSessionState();
}

function waitForReceiverEvent(waiters, stateSet, tabId, timeoutMs, label) {
  if (stateSet.has(tabId)) {
    stateSet.delete(tabId);
    return Promise.resolve(true);
  }
  clearReceiverWaiter(waiters, tabId);
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      waiters.delete(tabId);
      reject(new Error(`${label}: ${tabId}`));
    }, timeoutMs);
    waiters.set(tabId, { resolve, reject, timeoutId });
  });
}

function resolveReceiverEvent(waiters, stateSet, tabId, value) {
  const waiter = waiters.get(tabId);
  if (!waiter) {
    stateSet.add(tabId);
    return;
  }
  clearTimeout(waiter.timeoutId);
  waiters.delete(tabId);
  stateSet.delete(tabId);
  waiter.resolve(value);
}

function rejectReceiverWaiter(waiters, stateSet, tabId, message) {
  stateSet.delete(tabId);
  const waiter = waiters.get(tabId);
  if (!waiter) return;
  clearTimeout(waiter.timeoutId);
  waiters.delete(tabId);
  waiter.reject(new Error(message));
}

function clearReceiverWaiter(waiters, tabId) {
  const waiter = waiters.get(tabId);
  if (!waiter) return;
  clearTimeout(waiter.timeoutId);
  waiters.delete(tabId);
  waiter.resolve(false);
}

async function toggleSharingFromContent(fromTabId) {
  await ensureStateReady();
  if (sharing) {
    await stopSharing();
    return { ok: true, sharing: false };
  }

  const callTabs = await refreshCallTabs();
  if (callTabs.length < 1) {
    return { ok: false, error: "未检测到正在进行的群组通话窗口", sharing: false };
  }

  let orderedIds;
  if (selectedTabIds !== null) {
    const validIds = selectedTabIds.filter(id => callTabs.some(t => t.id === id));
    if (validIds.length > 0 && validIds.includes(fromTabId)) {
      orderedIds = [fromTabId, ...validIds.filter(id => id !== fromTabId)];
    } else {
      return {
        ok: false,
        sharing: false,
        error: "请先在右上角插件面板勾选此通话及要同步的通话"
      };
    }
  } else {
    orderedIds = [fromTabId, ...callTabs.filter(t => t.id !== fromTabId).map(t => t.id)];
  }

  await startSharing(orderedIds);
  return { ok: true, sharing: true };
}

async function startSharing(tabIds) {
  await ensureStateReady();
  if (!security.isTabIdList(tabIds) || tabIds.length < 1) {
    throw new Error("请至少勾选 1 个有效的群组通话");
  }
  if (sharing || stopping || starting) {
    throw new Error("共享正在启动或停止中，请稍候");
  }

  const session = crypto.randomUUID();
  activeSession = session;
  starting = true;
  sharing = true;

  try {
    const tabs = await Promise.all(tabIds.map(id => chrome.tabs.get(id)));
    if (!tabs.every(t => security.isCallUrl(t.url, false))) {
      throw new Error("有已勾选标签页已离开群组通话，请点击刷新后再试");
    }
    if (activeSession !== session || stopping) {
      throw new Error("共享已取消");
    }
  } catch (err) {
    if (activeSession === session) {
      sharing = false;
      starting = false;
      activeSession = null;
    }
    throw err;
  }

  try {
    sourceReadyHandled = false;
    signalCounts.clear();
    receiverReadyState.clear();
    receiverConsumedState.clear();

    lastStartAt = new Date().toISOString();
    sourceTabId = tabIds[0];
    receiverTabs.clear();
    for (const id of tabIds.slice(1)) receiverTabs.add(id);

    for (const id of tabIds) {
      markTab(id, {
        role: id === sourceTabId ? "source" : "receiver",
        injected: false,
        shareButtonFound: null,
        streamReady: false,
        consumed: false,
        error: null,
        lastEvent: "start-sharing"
      });
    }

    await persistSessionState();
    await syncActionBadge();

    // 100x 提速：全并行检测并补注入所有通话页脚本（消除原版串行 N * 500ms 死等）
    await Promise.all(tabIds.map(id => ensureCallScripts(id)));
    if (activeSession !== session) throw new Error("共享已取消");

    // 置顶源窗口（仅当源窗口过窄/过矮时才临时放大，最大化窗口保持原状不闪烁）
    await ensureWindowReadyForButton(sourceTabId, 960, 760, true);
    if (activeSession !== session) {
      await restoreAllSavedWindows();
      throw new Error("共享已取消");
    }

    // 全并行下发角色与授权对等表
    await Promise.all([
      safeSendToCallTab(sourceTabId, {
        type: "SET_ROLE",
        role: "source",
        session,
        peers: [...receiverTabs]
      }),
      ...[...receiverTabs].map(rxId =>
        safeSendToCallTab(rxId, {
          type: "SET_ROLE",
          role: "receiver",
          session,
          peers: [sourceTabId]
        })
      )
    ]);

    if (activeSession !== session) throw new Error("共享已取消");

    // 触发源窗口点击“共享屏幕”（最多等待 650ms 应对刚刚拉宽后的布局展开）
    const clicked = await safeSendToCallTab(sourceTabId, {
      type: "CLICK_SHARE",
      session,
      waitMs: 650
    });

    if (!clicked || !clicked.found) {
      await stopSharing();
      throw new Error("未能在主通话窗口找到「共享屏幕」按钮，请确认通话未挂断");
    }

    await broadcastShareState();
    return { ok: true, sharing: true, session };
  } finally {
    starting = false;
  }
}

async function handleSourceReady(session) {
  if (!session || activeSession !== session || !sharing) return;
  if (receiverTabs.size === 0) {
    await restoreAllSavedWindows();
    await broadcastShareState();
    return;
  }

  const keepAlive = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 4000);

  try {
    const receivers = [...receiverTabs];
    log(`主源画面已就绪，开始同步分发至 ${receivers.length} 个接收群组`);

    // 1. 立即并行通知源窗口向所有接收端发起 WebRTC Offer
    await Promise.all(
      receivers.map(rxId =>
        activeSession === session && sharing
          ? safeSendToCallTab(sourceTabId, {
              type: "CREATE_OFFER",
              session,
              targetTabId: rxId
            })
          : null
      )
    );

    // 2. 依次触发接收端消费媒体流（无感优先：先直接点按钮；仅当窗口过窄折叠按钮时才临时拉宽）
    for (const rxId of receivers) {
      if (activeSession !== session || !sharing) return;
      if (!receiverTabs.has(rxId)) continue;

      try {
        const ready = await waitForReceiverEvent(
          receiverReadyWaiters,
          receiverReadyState,
          rxId,
          12000,
          "receiver ready timeout"
        );
        if (activeSession !== session || !sharing || !ready || !receiverTabs.has(rxId)) continue;

        // 先尝试不改窗口尺寸直接点击
        let clickRes = await safeSendToCallTab(rxId, {
          type: "CLICK_SHARE",
          session,
          waitMs: 0
        });
        let resized = false;

        // 如果没找到共享按钮，说明接收端是窄窗口折叠了底栏按钮 -> 按需拉宽到 820px 再点
        if (!clickRes || !clickRes.found) {
          resized = await ensureWindowReadyForButton(rxId, 820, null, false);
          if (activeSession !== session || !sharing) return;
          clickRes = await safeSendToCallTab(rxId, {
            type: "CLICK_SHARE",
            session,
            waitMs: 650
          });
        }

        const found = Boolean(clickRes && clickRes.found);
        markTab(rxId, {
          shareButtonFound: found,
          lastEvent: found ? "click-share-found" : "click-share-not-found",
          error: found ? null : "未找到共享按钮"
        });

        if (found) {
          await waitForReceiverEvent(
            receiverConsumedWaiters,
            receiverConsumedState,
            rxId,
            12000,
            "receiver consume timeout"
          );
        }

        if (resized) {
          await restoreWindowForTab(rxId);
        }
      } catch (err) {
        log(`接收端 tab ${rxId} 同步异常:`, err.message);
        await restoreWindowForTab(rxId);
      }
    }

    await broadcastShareState();
  } finally {
    clearInterval(keepAlive);
  }
}

function isAuthorizedPair(fromTabId, targetTabId) {
  return (
    sharing &&
    security.isTabId(fromTabId) &&
    security.isTabId(targetTabId) &&
    fromTabId !== targetTabId &&
    ((fromTabId === sourceTabId && receiverTabs.has(targetTabId)) ||
      (targetTabId === sourceTabId && receiverTabs.has(fromTabId)))
  );
}

function relaySignal(fromTabId, targetTabId, rawSignal) {
  const clean = security.sanitizeSignal(rawSignal);
  if (!clean || !isAuthorizedPair(fromTabId, targetTabId)) return;
  if (clean.type === "offer" && fromTabId !== sourceTabId) return;
  if (clean.type === "answer" && targetTabId !== sourceTabId) return;

  const key = `${fromTabId}:${targetTabId}`;
  const count = (signalCounts.get(key) || 0) + 1;
  if (count > 512) return;
  signalCounts.set(key, count);

  safeSendToCallTab(targetTabId, {
    type: "SIGNAL",
    fromTabId,
    signal: clean,
    session: activeSession
  });
}

async function stopSharing() {
  await ensureStateReady();
  if (stopping) return { ok: true, sharing: false };
  stopping = true;
  sharing = false;
  starting = false;
  activeSession = null;
  sourceReadyHandled = false;
  signalCounts.clear();
  lastStopAt = new Date().toISOString();

  const tracked = [sourceTabId, ...receiverTabs].filter(id => security.isTabId(id));
  for (const id of tracked) {
    clearReceiverWaiter(receiverReadyWaiters, id);
    clearReceiverWaiter(receiverConsumedWaiters, id);
    receiverReadyState.delete(id);
    receiverConsumedState.delete(id);
  }
  sourceTabId = null;
  receiverTabs.clear();

  await persistSessionState();
  await syncActionBadge();

  let discoveredIds = [];
  try {
    discoveredIds = (await refreshCallTabs()).map(t => t.id);
  } catch {}

  const allTabIds = [...new Set([...tracked, ...discoveredIds])];
  for (const id of allTabIds) {
    markTab(id, { lastEvent: "stop-sharing", role: "idle" });
  }

  await Promise.all(allTabIds.map(id => safeSendToCallTab(id, { type: "STOP_SHARING" }, true)));
  await restoreAllSavedWindows();
  await Promise.all(allTabIds.map(id => safeSendToCallTab(id, { type: "NUDGE_LAYOUT" }, true)));
  await broadcastShareState();

  stopping = false;
  return { ok: true, sharing: false };
}

async function broadcastShareState() {
  const state = getShareState();
  chrome.runtime.sendMessage({ type: "STATE_UPDATE", state }).catch(() => {});

  try {
    const activeIds = new Set([sourceTabId, ...receiverTabs].filter(id => security.isTabId(id)));
    const tabs = await chrome.tabs.query({
      url: ["https://www.messenger.com/*", "https://www.facebook.com/*"]
    });
    await Promise.all(
      tabs
        .filter(t => security.isCallUrl(t.url, false))
        .map(t =>
          safeSendToCallTab(t.id, {
            type: "UPDATE_BUTTON",
            sharing: Boolean(state.sharing && activeIds.has(t.id))
          })
        )
    );
  } catch {}
}

// 全并行高速摄像头切换（支持全部通话或仅已勾选通话）
async function toggleAllCameras(senderTabId, enable, onlySelected = false) {
  const tabs = await chrome.tabs.query({
    url: ["https://www.messenger.com/*", "https://www.facebook.com/*"]
  });
  let targetTabs = tabs.filter(t => security.isCallUrl(t.url, true) && t.id !== senderTabId);
  if (onlySelected && Array.isArray(selectedTabIds) && selectedTabIds.length > 0) {
    const allowSet = new Set(selectedTabIds);
    targetTabs = targetTabs.filter(t => allowSet.has(t.id));
  }

  const results = await Promise.all(
    targetTabs.map(async tab => {
      await ensureCallScripts(tab.id);
      const res = await safeSendToCallTab(tab.id, { type: "SET_CAMERA", enable }, true);
      return res && res.ok ? 1 : 0;
    })
  );

  const succeeded = results.reduce((a, b) => a + b, 0);
  log(`批量${enable ? "开启" : "关闭"}摄像头完成: ${succeeded}/${targetTabs.length}`);
  return { ok: true, total: targetTabs.length, succeeded };
}

async function collectFullDiagnostics() {
  await ensureStateReady();
  const [callTabs, audioStatus] = await Promise.all([
    refreshCallTabs().catch(() => []),
    getAudioStatusForPopup().catch(() => null)
  ]);

  const tabRows = await Promise.all(
    callTabs.map(async tab => {
      const ping = await safeSendToCallTab(tab.id, { type: "PING" }, true);
      const injected = Boolean(ping && ping.ok);
      const prev = tabDiagnostics.get(tab.id) || {};
      markTab(tab.id, {
        injected,
        inCall: true,
        lastEvent: injected ? (prev.lastEvent || "diagnostic-ping-ok") : "diagnostic-ping-failed"
      });
      const next = tabDiagnostics.get(tab.id) || {};
      return {
        tabId: tab.id,
        role: tab.id === sourceTabId ? "source" : receiverTabs.has(tab.id) ? "receiver" : (next.role || "idle"),
        injected: next.injected === true,
        cameraOn: Boolean(ping && ping.cameraOn),
        hasShareButton: Boolean(ping && ping.hasShareButton),
        shareButtonFound: next.shareButtonFound ?? null,
        streamReady: next.streamReady === true,
        consumed: next.consumed === true,
        error: security.sanitizeText(next.error || ""),
        lastEvent: next.lastEvent || "",
        updatedAt: next.updatedAt || ""
      };
    })
  );

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    version: chrome.runtime.getManifest().version,
    audio: {
      enabled: audioConfig.enabled,
      presetId: audioConfig.presetId,
      excludedCount: audioConfig.excludedOrigins.length,
      currentPage: audioStatus ? audioStatus.page : null
    },
    sharing: {
      active: sharing,
      stopping,
      sourceTabId,
      receiverTabs: [...receiverTabs],
      selectedCount: selectedTabIds ? selectedTabIds.length : callTabs.length,
      callTabCount: callTabs.length,
      lastStartAt,
      lastStopAt
    },
    tabs: tabRows,
    logs: eventLog.slice()
  };
}

// ============================================================================
// 标签页关闭清理
// ============================================================================

chrome.tabs.onRemoved.addListener(tabId => {
  tabDiagnostics.delete(tabId);
  clearReceiverWaiter(receiverReadyWaiters, tabId);
  clearReceiverWaiter(receiverConsumedWaiters, tabId);
  receiverReadyState.delete(tabId);
  receiverConsumedState.delete(tabId);

  ensureStateReady().then(async () => {
    const wasReceiver = receiverTabs.delete(tabId);
    if (tabId === sourceTabId && sharing) {
      log("主源通话窗口已关闭，自动结束共享");
      await stopSharing();
    } else if (wasReceiver) {
      await persistSessionState();
      await syncActionBadge();
      await broadcastShareState();
    }
  }).catch(() => {});
});

// ============================================================================
// 严格权限隔离消息网关
// ============================================================================

const POPUP_ONLY_TYPES = new Set([
  "GET_DASHBOARD",
  "AUDIO_GET_STATUS",
  "AUDIO_UPDATE",
  "RELOAD_ACTIVE_TAB",
  "REFRESH_TABS",
  "START_SHARING",
  "UPDATE_SELECTION",
  "SET_PREFERRED_SOURCE",
  "TOGGLE_ALL_CAMERAS_FROM_POPUP",
  "GET_DIAGNOSTICS",
  "CLEAR_LOGS"
]);

const CONTENT_ONLY_TYPES = new Set([
  "TOGGLE_SHARING",
  "SOURCE_READY",
  "SOURCE_ENDED",
  "RECEIVER_READY",
  "RECEIVER_SHARE_CONSUMED",
  "RECEIVER_SHARE_TIMEOUT",
  "SIGNAL",
  "CONNECTION_FAILED",
  "TOGGLE_ALL_CAMERAS"
]);

const SHARED_TYPES = new Set(["GET_STATE", "STOP_SHARING", "PING"]);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || sender.id !== chrome.runtime.id) return;

  const popupUrl = chrome.runtime.getURL("popup/popup.html");
  const isPopup = sender.url === popupUrl;
  const fromTabId = sender.tab?.id;
  const isCallContent =
    security.isTabId(fromTabId) &&
    sender.frameId === 0 &&
    security.isCallUrl(sender.url, true);

  if (POPUP_ONLY_TYPES.has(msg.type)) {
    if (!isPopup) return;
  } else if (CONTENT_ONLY_TYPES.has(msg.type)) {
    if (!isCallContent) return;
  } else if (SHARED_TYPES.has(msg.type)) {
    if (!isPopup && !isCallContent) return;
  } else {
    return;
  }

  // 参数预校验
  if ((msg.type === "START_SHARING" || msg.type === "UPDATE_SELECTION") && !security.isTabIdList(msg.tabIds)) {
    return;
  }
  if (msg.type.startsWith("TOGGLE_ALL_CAMERAS") && typeof msg.enable !== "boolean") {
    return;
  }

  const replyAsync = asyncFn => {
    Promise.resolve()
      .then(asyncFn)
      .then(
        res => sendResponse(res ?? { ok: true }),
        err => sendResponse({ ok: false, error: security.sanitizeText(err?.message || "操作失败") })
      );
    return true;
  };

  return replyAsync(async () => {
    await ensureStateReady();

    // 针对活跃共享会话事件的严格身份与会话令牌核验
    if ([
      "SOURCE_READY",
      "SOURCE_ENDED",
      "RECEIVER_READY",
      "RECEIVER_SHARE_CONSUMED",
      "RECEIVER_SHARE_TIMEOUT",
      "SIGNAL",
      "CONNECTION_FAILED"
    ].includes(msg.type)) {
      if (!sharing || !activeSession || msg.session !== activeSession) return { ok: false };
      if (fromTabId !== sourceTabId && !receiverTabs.has(fromTabId)) return { ok: false };
      if (msg.type.startsWith("SOURCE_") && fromTabId !== sourceTabId) return { ok: false };
      if (msg.type.startsWith("RECEIVER_") && !receiverTabs.has(fromTabId)) return { ok: false };
    }

    switch (msg.type) {
      case "PING":
        return { ok: true };

      case "GET_STATE":
        return getShareState();

      case "GET_DASHBOARD": {
        const [tabs, audio] = await Promise.all([refreshCallTabs(), getAudioStatusForPopup()]);
        return {
          ok: true,
          version: chrome.runtime.getManifest().version,
          shareState: getShareState(),
          tabs,
          audio
        };
      }

      case "AUDIO_GET_STATUS":
        return getAudioStatusForPopup();

      case "AUDIO_UPDATE":
        return updateAudioSettings(msg);

      case "RELOAD_ACTIVE_TAB": {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (activeTab && security.isTabId(activeTab.id) && security.extractHttpOrigin(activeTab.url)) {
          await chrome.tabs.reload(activeTab.id);
          return { ok: true, reloaded: true };
        }
        return { ok: false, error: "当前标签页无法刷新" };
      }

      case "REFRESH_TABS": {
        const tabs = await refreshCallTabs();
        return { ok: true, tabs, shareState: getShareState() };
      }

      case "UPDATE_SELECTION":
        selectedTabIds = [...msg.tabIds];
        await persistSessionState();
        return { ok: true };

      case "SET_PREFERRED_SOURCE":
        if (msg.tabId !== null && !security.isTabId(msg.tabId)) return { ok: false };
        preferredSourceTabId = msg.tabId;
        await persistSessionState();
        return { ok: true };

      case "START_SHARING":
        return startSharing(msg.tabIds);

      case "STOP_SHARING":
        return stopSharing();

      case "TOGGLE_SHARING":
        return toggleSharingFromContent(fromTabId);

      case "SOURCE_READY": {
        if (sourceReadyHandled) return { ok: true };
        sourceReadyHandled = true;
        await persistSessionState();
        await restoreWindowForTab(sourceTabId);
        const readySession = activeSession;
        handleSourceReady(readySession).catch(() => {
          if (activeSession === readySession) stopSharing().catch(() => {});
        });
        return { ok: true };
      }

      case "SOURCE_ENDED":
        if (!stopping) await stopSharing();
        return { ok: true };

      case "RECEIVER_READY":
        markTab(fromTabId, { streamReady: true, lastEvent: "receiver-ready" });
        resolveReceiverEvent(receiverReadyWaiters, receiverReadyState, fromTabId, "ready");
        return { ok: true };

      case "RECEIVER_SHARE_CONSUMED":
        markTab(fromTabId, { consumed: true, lastEvent: "receiver-consumed" });
        resolveReceiverEvent(receiverConsumedWaiters, receiverConsumedState, fromTabId, "consumed");
        return { ok: true };

      case "RECEIVER_SHARE_TIMEOUT":
        markTab(fromTabId, { error: "接收超时", lastEvent: "receiver-timeout" });
        rejectReceiverWaiter(receiverConsumedWaiters, receiverConsumedState, fromTabId, "receiver share timeout");
        return { ok: true };

      case "SIGNAL":
        relaySignal(fromTabId, msg.targetTabId, msg.signal);
        return { ok: true };

      case "CONNECTION_FAILED":
        if (isAuthorizedPair(fromTabId, msg.remoteTabId)) {
          markTab(msg.remoteTabId, { error: "连接中断", lastEvent: "connection-failed" });
        }
        return { ok: true };

      case "TOGGLE_ALL_CAMERAS":
        return toggleAllCameras(fromTabId, msg.enable, false);

      case "TOGGLE_ALL_CAMERAS_FROM_POPUP":
        return toggleAllCameras(null, msg.enable, Boolean(msg.onlySelected));

      case "GET_DIAGNOSTICS":
        return collectFullDiagnostics();

      case "CLEAR_LOGS":
        eventLog.length = 0;
        tabDiagnostics.clear();
        return { ok: true };
    }
  });
});
