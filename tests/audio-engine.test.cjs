"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");
const hookSource = fs.readFileSync(path.join(ROOT, "content/audio-hook.js"), "utf8");
const presetsModule = require("../core/audio-presets.js");

function createAudioWorld(presetScriptName = "audio-config-line-in.js") {
  const capturedCalls = [];
  let nextError = null;

  class MockTrack {
    constructor(kind = "audio", settings = { echoCancellation: "remote-only", autoGainControl: false, noiseSuppression: false }) {
      this.kind = kind;
      this.readyState = "live";
      this.muted = false;
      this.enabled = true;
      this._settings = { ...settings };
      this._listeners = new Map();
      this.appliedConstraints = [];
    }
    getSettings() {
      return { ...this._settings };
    }
    async applyConstraints(c) {
      this.appliedConstraints.push(c);
      return undefined;
    }
    clone() {
      return new MockTrack(this.kind, this._settings);
    }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    end() {
      this.readyState = "ended";
      for (const fn of this._listeners.get("ended") || []) fn();
    }
  }

  class MockStream {
    constructor(tracks = []) {
      this._tracks = [...tracks];
    }
    getAudioTracks() {
      return this._tracks.filter(t => t.kind === "audio");
    }
    getVideoTracks() {
      return this._tracks.filter(t => t.kind === "video");
    }
    clone() {
      return new MockStream(this._tracks.map(t => t.clone()));
    }
  }

  let defaultTrackSettings = {
    echoCancellation: "remote-only",
    autoGainControl: false,
    noiseSuppression: false
  };

  class MediaDevices {
    async getUserMedia(constraints) {
      capturedCalls.push(constraints);
      if (nextError) {
        const err = nextError;
        nextError = null;
        throw err;
      }
      const tracks = [];
      if (constraints && constraints.audio) {
        tracks.push(new MockTrack("audio", defaultTrackSettings));
      }
      if (constraints && constraints.video) {
        tracks.push(new MockTrack("video", {}));
      }
      return new MockStream(tracks);
    }
  }

  const mediaDevices = new MediaDevices();
  const navigator = {
    mediaDevices,
    getUserMedia(constraints, ok, fail) {
      mediaDevices.getUserMedia(constraints).then(ok, fail);
    }
  };

  const ctx = vm.createContext({
    Symbol,
    WeakSet,
    WeakRef,
    Set,
    Object,
    Array,
    Reflect,
    Number,
    Boolean,
    MediaStreamTrack: MockTrack,
    MediaStream: MockStream,
    MediaDevices,
    navigator
  });
  ctx.globalThis = ctx;

  if (presetScriptName) {
    const presetCode = fs.readFileSync(path.join(ROOT, "content", presetScriptName), "utf8");
    vm.runInContext(presetCode, ctx);
  }
  vm.runInContext(hookSource, ctx);

  const diagFn = ctx[Symbol.for("byUSXiaoxu.callStudio.audioDiagnostic")];
  return {
    ctx,
    navigator,
    mediaDevices,
    MockTrack,
    MockStream,
    capturedCalls,
    setNextError(err) { nextError = err; },
    setDefaultSettings(s) { defaultTrackSettings = s; },
    diag: () => diagFn()
  };
}

const plain = v => JSON.parse(JSON.stringify(v));

test("default line-in preset enforces remote-only echoCancellation and disables AGC/NS", async () => {
  const world = createAudioWorld("audio-config-line-in.js");
  const stream = await world.mediaDevices.getUserMedia({ audio: true, video: true });
  assert.equal(world.capturedCalls.length, 1);
  assert.deepEqual(plain(world.capturedCalls[0].audio), {
    echoCancellation: { exact: "remote-only" },
    autoGainControl: { exact: false },
    noiseSuppression: { exact: false }
  });
  assert.equal(world.capturedCalls[0].video, true);

  const snap = world.diag();
  assert.equal(snap.preset, "line-in");
  assert.equal(snap.hooked, true);
  assert.equal(snap.live, 1);
  assert.equal(snap.processing, 0);
  assert.ok(stream);
});

test("studio-raw and voice-clear presets enforce their respective exact constraints", async () => {
  const studio = createAudioWorld("audio-config-studio-raw.js");
  studio.setDefaultSettings({ echoCancellation: false, autoGainControl: false, noiseSuppression: false });
  await studio.mediaDevices.getUserMedia({ audio: { echoCancellation: true } });
  assert.deepEqual(plain(studio.capturedCalls[0].audio), {
    echoCancellation: { exact: false },
    autoGainControl: { exact: false },
    noiseSuppression: { exact: false }
  });
  assert.equal(studio.diag().processing, 0);

  const clear = createAudioWorld("audio-config-voice-clear.js");
  clear.setDefaultSettings({ echoCancellation: true, autoGainControl: true, noiseSuppression: true });
  await clear.mediaDevices.getUserMedia({ audio: true });
  assert.deepEqual(plain(clear.capturedCalls[0].audio), {
    echoCancellation: { exact: true },
    autoGainControl: { exact: true },
    noiseSuppression: { exact: true }
  });
  assert.equal(clear.diag().processing, 0);
});

test("[BugFix A1] mixed MediaStream.clone preserves mic track lineage without tainting system audio track", async () => {
  const world = createAudioWorld("audio-config-line-in.js");
  const micStream = await world.mediaDevices.getUserMedia({ audio: true });
  const micTrack = micStream.getAudioTracks()[0];
  const systemAudioTrack = new world.MockTrack("audio", { echoCancellation: false });

  const mixed = new world.MockStream([micTrack, systemAudioTrack]);
  const clonedMixed = mixed.clone();
  const [clonedMic, clonedSys] = clonedMixed.getAudioTracks();

  await clonedMic.applyConstraints({ echoCancellation: true, noiseSuppression: true });
  await clonedSys.applyConstraints({ echoCancellation: false });

  // 克隆的麦克风轨必须继续受到拉线约束保护
  assert.deepEqual(plain(clonedMic.appliedConstraints[0]), {
    echoCancellation: { exact: "remote-only" },
    autoGainControl: { exact: false },
    noiseSuppression: { exact: false }
  });
  // 系统共享音轨不应被篡改
  assert.deepEqual(plain(clonedSys.appliedConstraints[0]), { echoCancellation: false });
});

test("[BugFix A2] legacy mandatory/optional constraints are normalized without conflict", async () => {
  const world = createAudioWorld("audio-config-line-in.js");
  await world.mediaDevices.getUserMedia({
    audio: {
      mandatory: { sourceId: "voicemeeter-vaio", googAutoGainControl: true },
      optional: [{ googNoiseSuppression: true }]
    }
  });
  const rewritten = world.capturedCalls[0].audio;
  assert.equal("mandatory" in rewritten, false);
  assert.equal("optional" in rewritten, false);
  assert.equal(rewritten.deviceId, "voicemeeter-vaio");
  assert.deepEqual(plain(rewritten.echoCancellation), { exact: "remote-only" });
});

test("[BugFix A4] ended cloned tracks are automatically pruned without leaking records", async () => {
  const world = createAudioWorld("audio-config-line-in.js");
  const stream = await world.mediaDevices.getUserMedia({ audio: true });
  const baseTrack = stream.getAudioTracks()[0];

  for (let i = 0; i < 80; i++) {
    const c = baseTrack.clone();
    c.end();
  }
  const snap = world.diag();
  assert.equal(snap.live, 1);
});

test("summarizeFrames accurately distinguishes verified, excluded, reload-needed, and error states", () => {
  const okFrame = {
    result: {
      version: "3.0.0",
      preset: "line-in",
      available: true,
      hooked: true,
      live: 1,
      processing: 0,
      unknown: 0,
      muted: 0,
      pending: 0,
      error: null
    }
  };
  assert.equal(
    presetsModule.summarizeFrames([okFrame], { enabled: true, presetId: "line-in", siteExcluded: false, version: "3.0.0" }).code,
    "verified"
  );
  assert.equal(
    presetsModule.summarizeFrames([okFrame], { enabled: true, presetId: "studio-raw", siteExcluded: false, version: "3.0.0" }).code,
    "reload-needed"
  );
  assert.equal(
    presetsModule.summarizeFrames([okFrame], { enabled: true, presetId: "line-in", siteExcluded: true, version: "3.0.0" }).code,
    "reload-excluded"
  );
  assert.equal(
    presetsModule.summarizeFrames([], { enabled: true, presetId: "line-in", siteExcluded: true, version: "3.0.0" }).code,
    "site-excluded"
  );
});
