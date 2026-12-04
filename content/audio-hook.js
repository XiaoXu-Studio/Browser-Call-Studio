// byUS小序 · 全能通话与拉线助手 (Browser Call Studio)
// 页面级 MAIN-world 麦克风音频采集拦截引擎 (document_start 同步零延迟挂载)
// 修复原版漏洞：
// 1. 混合流 MediaStream.prototype.clone 单轨血统追踪（不再因混有系统音轨而漏追踪麦克风轨）
// 2. 旧版 mandatory/optional 约束规范化（避免新旧约束并存触发 TypeError 导致无法打开麦克风）
// 3. 音轨 ended 事件自动回收 WeakRef（消除循环 track.clone 导致的内存泄漏）
// 4. 跨 Realm getSettings 安全回退与非布尔/非对象真值约束标准化
(() => {
  "use strict";
  const VERSION = "3.0.2";
  const WRAPPED_KEY = Symbol.for("byUSXiaoxu.callStudio.audioWrapped.v3");
  const DIAG_KEY = Symbol.for("byUSXiaoxu.callStudio.audioDiagnostic");
  const PRESET_KEY = Symbol.for("byUSXiaoxu.callStudio.audioPreset");

  if (typeof globalThis[DIAG_KEY] === "function") return;

  const PRESET_MAP = {
    "line-in": { echoCancellation: "remote-only", autoGainControl: false, noiseSuppression: false },
    "studio-raw": { echoCancellation: false, autoGainControl: false, noiseSuppression: false },
    "voice-clear": { echoCancellation: true, autoGainControl: true, noiseSuppression: true }
  };

  const rawPreset = globalThis[PRESET_KEY];
  const presetId = typeof rawPreset === "string" && Object.hasOwn(PRESET_MAP, rawPreset) ? rawPreset : "line-in";
  const desired = PRESET_MAP[presetId];
  const fields = ["echoCancellation", "autoGainControl", "noiseSuppression"];

  const micTracks = new WeakSet();
  const trackRefs = new Set();
  const bindings = [];
  const trackProto = globalThis.MediaStreamTrack && MediaStreamTrack.prototype;
  const nativeGetSettings = trackProto && trackProto.getSettings;

  let lastError = null;
  let pending = 0;

  const ALLOWED_ERRORS = new Set([
    "NotAllowedError",
    "NotFoundError",
    "NotReadableError",
    "OverconstrainedError",
    "AbortError",
    "SecurityError",
    "InvalidStateError",
    "TypeError"
  ]);

  function recordError(error) {
    const name = error && typeof error.name === "string" ? error.name : "";
    lastError = ALLOWED_ERRORS.has(name) ? name : "UnknownError";
  }

  function prune() {
    for (const ref of trackRefs) {
      const track = ref.deref();
      if (!track || track.readyState === "ended") {
        trackRefs.delete(ref);
      }
    }
  }

  function trackMicAudio(track) {
    if (!track || typeof track !== "object" || track.kind !== "audio") return;
    if (micTracks.has(track)) return;
    micTracks.add(track);
    if (trackRefs.size >= 64) prune();
    const ref = new WeakRef(track);
    trackRefs.add(ref);
    if (typeof track.addEventListener === "function") {
      try {
        track.addEventListener("ended", () => { trackRefs.delete(ref); }, { once: true });
      } catch { /* ignore hostile track mocks */ }
    }
  }

  function readTrackSettings(track) {
    if (typeof nativeGetSettings === "function") {
      try {
        return Reflect.apply(nativeGetSettings, track, []);
      } catch { /* fallback for cross-frame realm tracks */ }
    }
    if (typeof track.getSettings === "function") {
      return track.getSettings();
    }
    return null;
  }

  function snapshot() {
    prune();
    let live = 0, processing = 0, unknown = 0, muted = 0;
    for (const ref of trackRefs) {
      const track = ref.deref();
      if (!track || track.readyState === "ended") continue;
      live++;
      if (track.muted || track.enabled === false) muted++;
      try {
        const settings = readTrackSettings(track);
        if (!settings || typeof settings !== "object") {
          unknown++;
        } else if (fields.some(key => settings[key] !== undefined && settings[key] !== desired[key])) {
          processing++;
        } else if (!fields.every(key => settings[key] === desired[key])) {
          unknown++;
        }
      } catch {
        unknown++;
      }
    }
    return {
      version: VERSION,
      preset: presetId,
      available: Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
      hooked: bindings.length > 0 && bindings.every(b =>
        b.owner[b.name] === b.replacement &&
        (b.name !== "getUserMedia" || b.owner === navigator ||
          (navigator.mediaDevices && navigator.mediaDevices.getUserMedia === b.replacement))
      ),
      live,
      processing,
      unknown,
      muted,
      pending,
      error: lastError
    };
  }

  function copyDictionary(input) {
    const copy = { ...input };
    const proto = Object.getPrototypeOf(input);
    if (proto && proto !== Object.prototype) {
      Object.setPrototypeOf(copy, proto);
    }
    return copy;
  }

  // 规范化旧式 mandatory/optional 音频约束，避免与标准 exact 约束冲突抛 TypeError
  function normalizeLegacyAudio(source) {
    const clean = copyDictionary(source);
    if ("mandatory" in clean || "optional" in clean) {
      const legacyDeviceId =
        (clean.mandatory && typeof clean.mandatory === "object" && (clean.mandatory.sourceId || clean.mandatory.deviceId)) ||
        null;
      delete clean.mandatory;
      delete clean.optional;
      if (legacyDeviceId && !("deviceId" in clean)) {
        clean.deviceId = legacyDeviceId;
      }
    }
    return clean;
  }

  function enforceAudioConstraints(audioInput) {
    const result = audioInput && typeof audioInput === "object" && !Array.isArray(audioInput)
      ? normalizeLegacyAudio(audioInput)
      : {};

    for (const field of fields) {
      Object.defineProperty(result, field, {
        value: { exact: desired[field] },
        enumerable: true,
        configurable: true,
        writable: true
      });
    }

    if (Array.isArray(result.advanced)) {
      const advanced = result.advanced.map(item => {
        if (!item || typeof item !== "object") return item;
        const cleanItem = copyDictionary(item);
        for (const field of fields) {
          if (field in cleanItem) {
            Object.defineProperty(cleanItem, field, {
              value: { exact: desired[field] },
              enumerable: true,
              configurable: true,
              writable: true
            });
          }
        }
        return cleanItem;
      });
      Object.defineProperty(result, "advanced", {
        value: advanced,
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
    return result;
  }

  function rewriteRequestConstraints(constraints) {
    if (!constraints || typeof constraints !== "object" || !constraints.audio) {
      return constraints;
    }
    const copy = copyDictionary(constraints);
    Object.defineProperty(copy, "audio", {
      value: enforceAudioConstraints(constraints.audio),
      enumerable: true,
      configurable: true,
      writable: true
    });
    return copy;
  }

  function rememberStream(stream) {
    if (stream && typeof stream.getAudioTracks === "function") {
      prune();
      for (const track of stream.getAudioTracks()) {
        trackMicAudio(track);
      }
    }
    return stream;
  }

  function patchMethod(owner, name, makeWrapper) {
    if (!owner) return;
    let original;
    try {
      original = owner[name];
    } catch {
      return;
    }
    if (typeof original !== "function" || original[WRAPPED_KEY]) return;
    const replacement = makeWrapper(original);
    Object.defineProperty(replacement, WRAPPED_KEY, { value: true });
    const descriptor = Object.getOwnPropertyDescriptor(owner, name);
    try {
      Object.defineProperty(owner, name, {
        configurable: descriptor ? descriptor.configurable : true,
        enumerable: descriptor ? descriptor.enumerable : true,
        writable: descriptor && "writable" in descriptor ? descriptor.writable : true,
        value: replacement
      });
      if (name === "getUserMedia" || name === "webkitGetUserMedia") {
        bindings.push({ owner, name, replacement });
      }
    } catch {
      // 只读或受保护属性保持原样，绝不阻塞网页加载
    }
  }

  const mediaOwner = globalThis.MediaDevices ? MediaDevices.prototype : navigator.mediaDevices;
  patchMethod(mediaOwner, "getUserMedia", original => function getUserMedia(...args) {
    const hasAudio = Boolean(args[0] && typeof args[0] === "object" && args[0].audio);
    if (hasAudio) {
      args[0] = rewriteRequestConstraints(args[0]);
    }
    if (!hasAudio) {
      return Reflect.apply(original, this, args);
    }
    pending++;
    lastError = null;
    try {
      return Reflect.apply(original, this, args).then(
        stream => {
          pending = Math.max(0, pending - 1);
          lastError = null;
          return rememberStream(stream);
        },
        error => {
          pending = Math.max(0, pending - 1);
          recordError(error);
          throw error;
        }
      );
    } catch (error) {
      pending = Math.max(0, pending - 1);
      recordError(error);
      throw error;
    }
  });

  for (const legacyName of ["getUserMedia", "webkitGetUserMedia"]) {
    patchMethod(navigator, legacyName, original => function legacyGetUserMedia(...args) {
      const hasAudio = Boolean(args[0] && typeof args[0] === "object" && args[0].audio);
      if (!hasAudio) return Reflect.apply(original, this, args);
      args[0] = rewriteRequestConstraints(args[0]);
      const onSuccess = args[1];
      const onFailure = args[2];
      lastError = null;
      pending++;
      if (typeof onSuccess === "function") {
        args[1] = function wrappedSuccess(stream) {
          pending = Math.max(0, pending - 1);
          lastError = null;
          return Reflect.apply(onSuccess, this, [rememberStream(stream)]);
        };
      }
      if (typeof onFailure === "function") {
        args[2] = function wrappedFailure(error) {
          pending = Math.max(0, pending - 1);
          recordError(error);
          return Reflect.apply(onFailure, this, [error]);
        };
      }
      try {
        return Reflect.apply(original, this, args);
      } catch (error) {
        pending = Math.max(0, pending - 1);
        recordError(error);
        throw error;
      }
    });
  }

  patchMethod(trackProto, "applyConstraints", original => function applyConstraints(...args) {
    if (micTracks.has(this) && this.kind === "audio" &&
        (!args.length || args[0] == null || typeof args[0] === "object")) {
      args[0] = enforceAudioConstraints(args[0]);
      return Reflect.apply(original, this, args).then(
        result => { lastError = null; return result; },
        error => { recordError(error); throw error; }
      );
    }
    return Reflect.apply(original, this, args);
  });

  patchMethod(trackProto, "clone", original => function clone(...args) {
    const clonedTrack = Reflect.apply(original, this, args);
    if (micTracks.has(this)) {
      trackMicAudio(clonedTrack);
    }
    return clonedTrack;
  });

  // 修复原版混合流克隆漏洞：按音轨位置逐一核对血统，不因流中混有屏幕共享音轨而丢失麦克风轨追踪
  const streamProto = globalThis.MediaStream && MediaStream.prototype;
  patchMethod(streamProto, "clone", original => function clone(...args) {
    const sourceAudio = typeof this.getAudioTracks === "function" ? this.getAudioTracks() : [];
    const clonedStream = Reflect.apply(original, this, args);
    if (sourceAudio.length > 0 && clonedStream && typeof clonedStream.getAudioTracks === "function") {
      const clonedAudio = clonedStream.getAudioTracks();
      const len = Math.min(sourceAudio.length, clonedAudio.length);
      for (let i = 0; i < len; i++) {
        if (micTracks.has(sourceAudio[i])) {
          trackMicAudio(clonedAudio[i]);
        }
      }
    }
    return clonedStream;
  });

  try {
    Object.defineProperty(globalThis, DIAG_KEY, { value: snapshot, configurable: true });
  } catch { /* ignore locked globalThis */ }
})();
