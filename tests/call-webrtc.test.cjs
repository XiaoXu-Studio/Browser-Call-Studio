"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { performance } = require("node:perf_hooks");

const ROOT = path.resolve(__dirname, "..");
const injectSource = fs.readFileSync(path.join(ROOT, "content/call-inject.js"), "utf8");

function createInjectWorld() {
  const outMessages = [];
  const messageListeners = [];
  const createdPcs = [];
  let pickerCalls = 0;

  class MockTrack {
    constructor(kind = "video", id = `${kind}-${Math.random().toString(36).slice(2, 7)}`) {
      this.kind = kind;
      this.id = id;
      this.stopped = false;
      this.contentHint = "";
      this._endedListeners = [];
    }
    stop() {
      this.stopped = true;
    }
    clone() {
      return new MockTrack(this.kind, `${this.id}-clone`);
    }
    addEventListener(type, fn) {
      if (type === "ended") this._endedListeners.push(fn);
    }
    triggerEnded() {
      for (const fn of this._endedListeners) fn();
    }
  }

  class MockStream {
    constructor(tracks = []) {
      this._tracks = [...tracks];
    }
    get active() {
      return this._tracks.length > 0 && this._tracks.some(t => !t.stopped);
    }
    getTracks() {
      return [...this._tracks];
    }
    getVideoTracks() {
      return this._tracks.filter(t => t.kind === "video");
    }
    getAudioTracks() {
      return this._tracks.filter(t => t.kind === "audio");
    }
    addTrack(track) {
      this._tracks.push(track);
    }
    clone() {
      return new MockStream(this._tracks.map(t => t.clone()));
    }
    addEventListener() {}
  }

  class MockRTCPeerConnection {
    constructor() {
      this.closed = false;
      this.connectionState = "new";
      this.localDescription = null;
      this.remoteDescription = null;
      this.addedCandidates = [];
      this.senders = [];
      this.onicecandidate = null;
      this.ontrack = null;
      this.onconnectionstatechange = null;
      createdPcs.push(this);
    }
    addTrack(track) {
      const sender = {
        track,
        params: {},
        getParameters() { return this.params; },
        async setParameters(p) { this.params = p; }
      };
      this.senders.push(sender);
      return sender;
    }
    async createOffer() {
      return { type: "offer", sdp: "v=0\r\nm=video..." };
    }
    async createAnswer() {
      return { type: "answer", sdp: "v=0\r\nm=answer..." };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
    }
    async addIceCandidate(c) {
      this.addedCandidates.push(c);
    }
    close() {
      this.closed = true;
      this.connectionState = "closed";
    }
  }

  let nextCapturedTracks = () => [new MockTrack("video", "v1")];

  const navigator = {
    mediaDevices: {
      async getDisplayMedia() {
        pickerCalls++;
        return new MockStream(nextCapturedTracks());
      }
    }
  };

  const windowObj = {
    location: { origin: "https://www.messenger.com" },
    addEventListener(type, fn, capture) {
      if (type === "message") messageListeners.push({ fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture) {
      if (type !== "message") return;
      const idx = messageListeners.findIndex(x => x.fn === fn && x.capture === Boolean(capture));
      if (idx >= 0) messageListeners.splice(idx, 1);
    },
    postMessage(msg, targetOrigin) {
      outMessages.push({ msg, targetOrigin, channel: "window" });
    }
  };

  const ctx = vm.createContext({
    window: windowObj,
    location: windowObj.location,
    navigator,
    MediaStream: MockStream,
    RTCPeerConnection: MockRTCPeerConnection,
    RTCIceCandidate: class { constructor(c) { Object.assign(this, c); } },
    DOMException: class extends Error { constructor(m, name) { super(m); this.name = name; } },
    setTimeout,
    clearTimeout,
    Object,
    Array,
    Set,
    Map,
    Number,
    Boolean,
    Promise
  });
  ctx.globalThis = ctx;

  vm.runInContext(injectSource, ctx);

  // 执行一次性私有 MessageChannel 握手（模拟 call-content.js document_start 绑定）
  const { MessageChannel } = require("node:worker_threads");
  const channel = new MessageChannel();
  const contentPort = channel.port1;
  contentPort.on("message", data => {
    outMessages.push({ msg: data, channel: "port" });
  });
  let stoppedImmediate = false;
  const initEvent = {
    source: windowObj,
    origin: "https://www.messenger.com",
    data: { type: "BCS_INIT_PORT" },
    ports: [channel.port2],
    stopImmediatePropagation() { stoppedImmediate = true; }
  };
  for (const item of [...messageListeners]) {
    item.fn(initEvent);
    if (stoppedImmediate) break;
  }

  async function sendToPage(type, session, data = {}) {
    contentPort.postMessage({ type: "BCS_" + type, direction: "to-page", session, data });
    await new Promise(r => setTimeout(r, 5));
  }

  return {
    ctx,
    windowObj,
    messageListeners,
    contentPort,
    closePorts() {
      contentPort.close();
      channel.port2.close();
    },
    navigator,
    MockTrack,
    MockStream,
    outMessages,
    createdPcs,
    get pickerCalls() { return pickerCalls; },
    setCapturedTracks(factory) { nextCapturedTracks = factory; },
    sendToPage
  };
}

test("unconfigured adapter delegates directly to native getDisplayMedia", async t => {
  const w = createInjectWorld();
  t.after(() => w.closePorts());
  const s = await w.navigator.mediaDevices.getDisplayMedia({ video: true });
  assert.equal(w.pickerCalls, 1);
  assert.equal(s.active, true);
});

test("[100x Event-Driven] receiver resolves getDisplayMedia in <35ms upon ontrack without 200ms polling", async t => {
  const w = createInjectWorld();
  t.after(() => w.closePorts());
  await w.sendToPage("SET_ROLE", "sess-1", { role: "receiver", peers: [10] });

  const t0 = performance.now();
  const pendingDisplay = w.navigator.mediaDevices.getDisplayMedia({ video: true });

  await w.sendToPage("HANDLE_SIGNAL", "sess-1", {
    fromTabId: 10,
    signal: { type: "offer", sdp: "v=0...", expectedTracks: 1 }
  });

  const pc = w.createdPcs[0];
  const incomingVideo = new w.MockTrack("video", "rx-v1");
  pc.ontrack({ track: incomingVideo, streams: [] });

  const delivered = await pendingDisplay;
  const elapsed = performance.now() - t0;
  await new Promise(r => setTimeout(r, 5));

  assert.ok(elapsed < 35, `Expected sub-35ms event-driven delivery, got ${elapsed.toFixed(2)}ms`);
  assert.equal(delivered.getVideoTracks().length, 1);
  assert.equal(w.pickerCalls, 0);
  assert.ok(w.outMessages.some(m => m.msg.type === "BCS_RECEIVER_SHARE_CONSUMED"));
});

test("[BugFix M3] multi-track screen + system audio share preserves both video and audio tracks", async t => {
  const src = createInjectWorld();
  const rx = createInjectWorld();
  t.after(() => { src.closePorts(); rx.closePorts(); });
  src.setCapturedTracks(() => [
    new src.MockTrack("video", "src-v"),
    new src.MockTrack("audio", "src-a")
  ]);

  await src.sendToPage("SET_ROLE", "sess-av", { role: "source", peers: [22] });
  const localClone = await src.navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  assert.equal(localClone.getTracks().length, 2);

  await src.sendToPage("CREATE_OFFER", "sess-av", { targetTabId: 22 });
  const offerOut = src.outMessages.find(m => m.msg.type === "BCS_SIGNAL_OUT");
  assert.equal(offerOut.msg.data.signal.expectedTracks, 2);

  // 接收端接收双轨
  await rx.sendToPage("SET_ROLE", "sess-av", { role: "receiver", peers: [11] });
  await rx.sendToPage("HANDLE_SIGNAL", "sess-av", {
    fromTabId: 11,
    signal: offerOut.msg.data.signal
  });

  const rxPc = rx.createdPcs[0];
  rxPc.ontrack({ track: new rx.MockTrack("video", "v-in"), streams: [] });
  await new Promise(r => setTimeout(r, 5));
  // 此时只有 1 条轨，尚未达到 expectedTracks=2，不应提前标记就绪丢掉第 2 条音轨
  assert.equal(rx.outMessages.some(m => m.msg.type === "BCS_RECEIVER_STREAM_READY"), false);

  rxPc.ontrack({ track: new rx.MockTrack("audio", "a-in"), streams: [] });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(rx.outMessages.some(m => m.msg.type === "BCS_RECEIVER_STREAM_READY"), true);

  const rxDelivered = await rx.navigator.mediaDevices.getDisplayMedia({ video: true });
  assert.equal(rxDelivered.getVideoTracks().length, 1);
  assert.equal(rxDelivered.getAudioTracks().length, 1);
});

test("[BugFix M8 & AppSec Fix 1] private MessagePort isolates signaling and blocks forged window.postMessage attacks", async t => {
  const w = createInjectWorld();
  t.after(() => w.closePorts());

  // 握手完成后公开 window 上不再保留任何监听器
  assert.equal(w.messageListeners.length, 0);

  await w.sendToPage("SET_ROLE", "sess-live", { role: "source", peers: [2] });
  const delivered = await w.navigator.mediaDevices.getDisplayMedia({ video: true });
  await w.sendToPage("CREATE_OFFER", "sess-live", { targetTabId: 2 });

  // SDP/ICE 消息仅走私有 MessagePort，绝不流经公开 window.postMessage
  assert.equal(w.outMessages.some(m => m.channel === "window"), false);
  assert.equal(w.outMessages.some(m => m.channel === "port" && m.msg.type === "BCS_SIGNAL_OUT"), true);

  assert.equal(delivered.active, true);
  assert.equal(w.createdPcs[0].closed, false);

  // 通过合法隔离通道发送 force STOP_SHARING 可正常清理
  await w.sendToPage("STOP_SHARING", null, { force: true });

  assert.equal(delivered.active, false);
  assert.equal(w.createdPcs[0].closed, true);
});
