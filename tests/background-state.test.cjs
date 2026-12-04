"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");

const ROOT = path.resolve(__dirname, "..");

function createBackgroundHarness(sharedStorage = { local: {}, session: {} }) {
  let messageListener = null;
  let tabRemovedListener = null;
  const sentTabMessages = [];
  const windowUpdates = [];
  const registeredScripts = new Map();

  const tabs = [
    { id: 1, windowId: 101, active: true, url: "https://www.messenger.com/groupcall/room1", title: "(2) Messenger - 研发一群" },
    { id: 2, windowId: 102, active: true, url: "https://www.messenger.com/groupcall/room2", title: "产品二群" },
    { id: 3, windowId: 103, active: true, url: "https://www.facebook.com/groupcall/room3", title: "设计三群" }
  ];

  const windows = new Map([
    [101, { id: 101, width: 1280, height: 860, left: 100, top: 60, state: "maximized" }],
    [102, { id: 102, width: 1100, height: 800, left: 120, top: 80, state: "normal" }],
    [103, { id: 103, width: 420, height: 600, left: 200, top: 90, state: "normal" }]
  ]);

  let tabResponder = (id, msg) => {
    if (msg.type === "PING") return { ok: true, inCall: true, cameraOn: false, hasShareButton: id !== 3 };
    if (msg.type === "CLICK_SHARE") {
      // 模拟窗口 103 在窄宽度 (<800) 时找不到按钮，拉宽到 >=800 后找到按钮
      const tab = tabs.find(t => t.id === id);
      const win = windows.get(tab.windowId);
      return { ok: true, found: win.state === "maximized" || win.width >= 800 };
    }
    return { ok: true, changed: 1 };
  };

  const chrome = {
    runtime: {
      id: "bcs-test-ext",
      getURL: p => `chrome-extension://bcs-test-ext/${p}`,
      getManifest: () => ({ version: "3.0.1" }),
      getPlatformInfo: cb => cb && cb({}),
      sendMessage: async () => ({}),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener: fn => { messageListener = fn; } }
    },
    action: {
      badgeText: "",
      setBadgeText: async ({ text }) => { chrome.action.badgeText = text; },
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {}
    },
    storage: {
      local: {
        setAccessLevel: async () => {},
        get: async keys => {
          if (typeof keys === "string") return { [keys]: sharedStorage.local[keys] };
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) if (k in sharedStorage.local) out[k] = sharedStorage.local[k];
            return out;
          }
          return { ...sharedStorage.local };
        },
        set: async patch => { Object.assign(sharedStorage.local, patch); }
      },
      session: {
        setAccessLevel: async () => {},
        get: async key => ({ [key]: sharedStorage.session[key] }),
        set: async patch => { Object.assign(sharedStorage.session, JSON.parse(JSON.stringify(patch))); }
      }
    },
    scripting: {
      getRegisteredContentScripts: async ({ ids }) =>
        ids.filter(id => registeredScripts.has(id)).map(id => registeredScripts.get(id)),
      registerContentScripts: async list => {
        for (const s of list) registeredScripts.set(s.id, s);
      },
      unregisterContentScripts: async ({ ids }) => {
        for (const id of ids) registeredScripts.delete(id);
      },
      executeScript: async () => [{ result: null }]
    },
    tabs: {
      onRemoved: { addListener: fn => { tabRemovedListener = fn; } },
      query: async q => {
        if (q && q.active) return [tabs[0]];
        return [...tabs];
      },
      get: async id => {
        const found = tabs.find(t => t.id === id);
        if (!found) throw new Error("No tab " + id);
        return found;
      },
      update: async (id, patch) => {
        const found = tabs.find(t => t.id === id);
        if (found) Object.assign(found, patch);
        return found;
      },
      reload: async () => {},
      sendMessage: async (id, msg, opts) => {
        sentTabMessages.push({ id, msg, opts });
        return tabResponder(id, msg);
      }
    },
    windows: {
      get: async id => ({ ...windows.get(id) }),
      update: async (id, patch) => {
        windowUpdates.push({ id, patch });
        const w = windows.get(id);
        if (w) Object.assign(w, patch);
        return w;
      }
    },
    system: {
      display: {
        getInfo: async () => [{ bounds: { left: 0, top: 0, width: 1920, height: 1080 } }]
      }
    }
  };

  const ctx = vm.createContext({
    chrome,
    URL,
    crypto: { randomUUID },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Object,
    Array,
    Set,
    Map,
    Number,
    Boolean,
    String,
    Date,
    JSON,
    Math,
    Error
  });
  ctx.globalThis = ctx;
  ctx.importScripts = (...files) => {
    for (const f of files) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx);
    }
  };

  vm.runInContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), ctx);

  const popupSender = { id: chrome.runtime.id, url: chrome.runtime.getURL("popup/popup.html") };
  const tabSender = id => ({
    id: chrome.runtime.id,
    tab: { id },
    frameId: 0,
    url: tabs.find(t => t.id === id)?.url
  });

  function sendMessage(msg, sender = popupSender) {
    return new Promise(resolve => {
      const handled = messageListener(msg, sender, reply => resolve(reply));
      if (!handled) resolve(undefined);
    });
  }

  return {
    ctx,
    chrome,
    tabs,
    windows,
    sentTabMessages,
    windowUpdates,
    registeredScripts,
    sharedStorage,
    popupSender,
    tabSender,
    sendMessage,
    removeTab: id => tabRemovedListener(id),
    setTabResponder: fn => { tabResponder = fn; }
  };
}

test("[BugFix M1] MV3 Service Worker restart seamlessly restores active sharing session & saved windows", async () => {
  const storage = { local: {}, session: {} };
  const sw1 = createBackgroundHarness(storage);

  // 在第一个 SW 实例中启动 3 群共享（选窄窗口 #3 作为主源以验证尺寸恢复）
  const startRes = await sw1.sendMessage({ type: "START_SHARING", tabIds: [3, 1, 2] });
  assert.equal(startRes.ok, true);
  assert.equal(sw1.windows.get(103).width, 960); // 窄源窗口自动放大到 960

  // 模拟 30 秒空闲后第一个 Service Worker 被浏览器销毁，冷启动全新 sw2 实例
  const sw2 = createBackgroundHarness(storage);
  const stateAfterRestart = await sw2.sendMessage({ type: "GET_STATE" });
  assert.equal(stateAfterRestart.sharing, true);
  assert.equal(stateAfterRestart.sourceTabId, 3);
  assert.deepEqual([...stateAfterRestart.receiverTabs], [1, 2]);

  // 源窗口用户点击浏览器原生“停止共享”发送 SOURCE_ENDED，重启后的 sw2 依然能识别并完整恢复窗口 103 原始宽度 420！
  await sw2.sendMessage({ type: "SOURCE_ENDED", session: startRes.session }, sw2.tabSender(3));
  const finalState = await sw2.sendMessage({ type: "GET_STATE" });
  assert.equal(finalState.sharing, false);
  assert.equal(sw2.windows.get(103).width, 420);
});

test("[BugFix M2] smart window manager preserves maximized windows, skips wide receivers, and widens narrow receivers on demand", async () => {
  const sw = createBackgroundHarness();

  // Tab 1 是 maximized，Tab 2 是 1100px 宽，Tab 3 是 420px 窄窗
  const res = await sw.sendMessage({ type: "START_SHARING", tabIds: [1, 2, 3] });
  assert.equal(res.ok, true);

  // 源窗口 101 是 maximized，只应聚焦，绝不强行修改 width/height 破坏最大化
  const win101Resize = sw.windowUpdates.find(u => u.id === 101 && ("width" in u.patch || "height" in u.patch));
  assert.equal(win101Resize, undefined);

  // 触发接收端就绪与消费事件
  const origResponder = sw.sendMessage;
  sw.setTabResponder((id, msg) => {
    if (msg.type === "CLICK_SHARE") {
      const win = sw.windows.get(sw.tabs.find(t => t.id === id).windowId);
      const found = win.state === "maximized" || win.width >= 800;
      if (found && (id === 2 || id === 3)) {
        setImmediate(() => {
          origResponder({ type: "RECEIVER_SHARE_CONSUMED", session: res.session }, sw.tabSender(id));
        });
      }
      return { ok: true, found };
    }
    return { ok: true };
  });

  await sw.sendMessage({ type: "RECEIVER_READY", session: res.session }, sw.tabSender(2));
  await sw.sendMessage({ type: "RECEIVER_READY", session: res.session }, sw.tabSender(3));
  await sw.sendMessage({ type: "SOURCE_READY", session: res.session }, sw.tabSender(1));

  await new Promise(r => setTimeout(r, 40));

  // 宽窗口 102 (1100px) 一次点击即成功，全程 0 次窗口尺寸缩放！
  assert.equal(sw.windowUpdates.some(u => u.id === 102), false);
  // 窄窗口 103 (420px) 自动临时拉宽至 820px 点击成功，并立即还原回 420px！
  assert.equal(sw.windowUpdates.some(u => u.id === 103 && u.patch.width === 820), true);
  assert.equal(sw.windows.get(103).width, 420);
});

test("audio settings dynamically register preset script and per-site excludeMatches", async () => {
  const sw = createBackgroundHarness();
  await sw.sendMessage({ type: "AUDIO_GET_STATUS" });

  let spec = sw.registeredScripts.get("bcs-audio-compat-main");
  assert.ok(spec);
  assert.deepEqual([...spec.js], ["content/audio-config-line-in.js", "content/audio-hook.js"]);
  assert.equal(spec.excludeMatches, undefined);

  // 切换为纯净原声模式并排除单个网站
  await sw.sendMessage({
    type: "AUDIO_UPDATE",
    presetId: "studio-raw",
    toggleOrigin: "https://example.com/room",
    exclude: true
  });

  spec = sw.registeredScripts.get("bcs-audio-compat-main");
  assert.deepEqual([...spec.js], ["content/audio-config-studio-raw.js", "content/audio-hook.js"]);
  assert.deepEqual([...spec.excludeMatches], ["https://example.com/*"]);

  // 关闭总开关后彻底注销动态脚本
  await sw.sendMessage({ type: "AUDIO_UPDATE", enabled: false });
  assert.equal(sw.registeredScripts.has("bcs-audio-compat-main"), false);
});
