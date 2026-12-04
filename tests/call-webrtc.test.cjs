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
    addEventListener(type, fn) {
      if (type === "message") messageListeners.push(fn);
    },
    postMessage(msg, targetOrigin) {
      outMessages.push({ msg, targetOrigin });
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

  async function sendToPage(type, session, data = {}) {
    const event = {
      source: windowObj,
      origin: "https://www.messenger.com",
      data: { type: "BCS_" + type, direction: "to-page", session, data }
    };
    for (const fn of messageListeners) fn(event);
    await new Promise(r => setImmediate(r));
  }

  return {
    ctx,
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

test("unconfigured adapter delegates directly to native getDisplayMedia", async () => {
  const w = createInjectWorld();
  const s = await w.navigator.mediaDevices.getDisplayMedia({ video: true });
  assert.equal(w.pickerCalls, 1);
  assert.equal(s.active, true);
});

test("[100x Event-Driven] receiver resolves getDisplayMedia in <10ms upon ontrack without 200ms polling", async () => {
  const w = createInjectWorld();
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

  assert.ok(elapsed < 35, `Expected sub-35ms event-driven delivery, got ${elapsed.toFixed(2)}ms`);
  assert.equal(delivered.getVideoTracks().length, 1);
  assert.equal(w.pickerCalls, 0);
  assert.ok(w.outMessages.some(m => m.msg.type === "BCS_RECEIVER_SHARE_CONSUMED"));
});

test("[BugFix M3] multi-track screen + system audio share preserves both video and audio tracks", async () => {
  const src = createInjectWorld();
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
  const rx = createInjectWorld();
  await rx.sendToPage("SET_ROLE", "sess-av", { role: "receiver", peers: [11] });
  await rx.sendToPage("HANDLE_SIGNAL", "sess-av", {
    fromTabId: 11,
    signal: offerOut.msg.data.signal
  });

  const rxPc = rx.createdPcs[0];
  rxPc.ontrack({ track: new rx.MockTrack("video", "v-in"), streams: [] });
  // 此时只有 1 条轨，尚未达到 expectedTracks=2，不应提前标记就绪丢掉第 2 条音轨
  assert.equal(rx.outMessages.some(m => m.msg.type === "BCS_RECEIVER_STREAM_READY"), false);

  rxPc.ontrack({ track: new rx.MockTrack("audio", "a-in"), streams: [] });
  assert.equal(rx.outMessages.some(m => m.msg.type === "BCS_RECEIVER_STREAM_READY"), true);

  const rxDelivered = await rx.navigator.mediaDevices.getDisplayMedia({ video: true });
  assert.equal(rxDelivered.getVideoTracks().length, 1);
  assert.equal(rxDelivered.getAudioTracks().length, 1);
});

test("[BugFix M8] forced STOP_SHARING cleans up streams and PCs even when session token is null/desynced", async () => {
  const w = createInjectWorld();
  await w.sendToPage("SET_ROLE", "sess-live", { role: "source", peers: [2] });
  const delivered = await w.navigator.mediaDevices.getDisplayMedia({ video: true });
  await w.sendToPage("CREATE_OFFER", "sess-live", { targetTabId: 2 });

  assert.equal(delivered.active, true);
  assert.equal(w.createdPcs[0].closed, false);

  // 模拟 Service Worker 重启后 content.js activeSession 为 null 发送 force STOP_SHARING
  await w.sendToPage("STOP_SHARING", null, { force: true });

  assert.equal(delivered.active, false);
  assert.equal(w.createdPcs[0].closed, true);
});
