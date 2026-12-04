// byUS小序 · 全能通话与拉线助手 (Browser Call Studio)
// MAIN-world 多群屏幕共享媒体分发引擎 (零轮询事件驱动 + 音画多轨完整性保障)
(function () {
  "use strict";
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== "function") return;
  if (globalThis.__bcsMediaInstalled) return;
  Object.defineProperty(globalThis, "__bcsMediaInstalled", { value: true });

  const nativeGetDisplayMedia = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
  const PREFIX = "BCS_";
  const ICE_CONFIG = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

  let role = null;
  let session = null;
  let generation = 0;
  let peers = new Set();
  let expectedRemoteTracks = 1;

  let capturedStream = null;
  let receivedStream = null;
  let readyNotified = false;
  let readyDebounceTimer = null;

  const deliveredStreams = new Set();
  const peerConnections = new Map();
  const iceCandidateBuffers = new Map();
  const streamWaiters = new Set();

  const makeAbortError = () => new DOMException("共享已取消或会话已过期", "AbortError");
  const isLive = (s, g) => Boolean(s) && s === session && g === generation;
  const noop = () => {};

  function stopMediaStream(stream) {
    if (!stream || typeof stream.getTracks !== "function") return;
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch {}
    }
  }

  function rejectAllStreamWaiters(reason) {
    for (const waiter of streamWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(reason || makeAbortError());
    }
    streamWaiters.clear();
  }

  function resolveAllStreamWaiters() {
    if (!receivedStream || !receivedStream.active) return;
    for (const waiter of streamWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(receivedStream);
    }
    streamWaiters.clear();
  }

  function cleanup() {
    generation++;
    if (readyDebounceTimer) {
      clearTimeout(readyDebounceTimer);
      readyDebounceTimer = null;
    }
    role = null;
    session = null;
    peers.clear();
    expectedRemoteTracks = 1;
    readyNotified = false;

    rejectAllStreamWaiters(makeAbortError());

    stopMediaStream(capturedStream);
    stopMediaStream(receivedStream);
    for (const clone of deliveredStreams) {
      stopMediaStream(clone);
    }
    deliveredStreams.clear();

    for (const pc of peerConnections.values()) {
      try { pc.onicecandidate = null; pc.ontrack = null; pc.onconnectionstatechange = null; pc.close(); } catch {}
    }
    peerConnections.clear();
    iceCandidateBuffers.clear();
    capturedStream = null;
    receivedStream = null;
  }

  let bridgePort = null;

  function postToContent(type, data) {
    if (!bridgePort) return;
    bridgePort.postMessage({
      type: PREFIX + type,
      direction: "from-page",
      session,
      data: data || {}
    });
  }

  function cloneForDelivery(stream) {
    const clone = stream.clone();
    deliveredStreams.add(clone);
    if (typeof clone.addEventListener === "function") {
      clone.addEventListener("inactive", () => { deliveredStreams.delete(clone); }, { once: true });
    }
    return clone;
  }

  function waitForIncomingStream(s, g, timeoutMs) {
    if (receivedStream && receivedStream.active && receivedStream.getVideoTracks().length > 0) {
      return Promise.resolve(receivedStream);
    }
    return new Promise((resolve, reject) => {
      if (!isLive(s, g)) {
        reject(makeAbortError());
        return;
      }
      const waiter = {
        resolve: value => {
          streamWaiters.delete(waiter);
          resolve(value);
        },
        reject: err => {
          streamWaiters.delete(waiter);
          reject(err);
        },
        timer: setTimeout(() => {
          streamWaiters.delete(waiter);
          resolve(null); // 超时返回 null 以便回退原生选择器
        }, timeoutMs)
      };
      streamWaiters.add(waiter);
    });
  }

  function optimizeScreenTracks(stream) {
    if (!stream || typeof stream.getVideoTracks !== "function") return;
    for (const track of stream.getVideoTracks()) {
      try {
        if ("contentHint" in track && !track.contentHint) {
          track.contentHint = "detail";
        }
      } catch {}
    }
  }

  navigator.mediaDevices.getDisplayMedia = async function getDisplayMedia(constraints) {
    const s = session;
    const g = generation;
    const r = role;
    if (!s || !r) {
      return nativeGetDisplayMedia(constraints);
    }

    if (r === "receiver") {
      const readyStream = await waitForIncomingStream(s, g, 15000);
      if (!isLive(s, g)) throw makeAbortError();
      if (readyStream && readyStream.active) {
        postToContent("RECEIVER_SHARE_CONSUMED");
        return cloneForDelivery(readyStream);
      }
      postToContent("RECEIVER_SHARE_TIMEOUT");
      const fallbackStream = await nativeGetDisplayMedia(constraints);
      if (!isLive(s, g)) {
        stopMediaStream(fallbackStream);
        throw makeAbortError();
      }
      capturedStream = fallbackStream;
      return cloneForDelivery(fallbackStream);
    }

    // Source 角色：调用浏览器原生屏幕选择器获取用户授权画面
    try {
      const stream = await nativeGetDisplayMedia(constraints);
      if (!isLive(s, g)) {
        stopMediaStream(stream);
        throw makeAbortError();
      }
      stopMediaStream(capturedStream);
      capturedStream = stream;
      optimizeScreenTracks(stream);

      for (const track of stream.getVideoTracks()) {
        track.addEventListener(
          "ended",
          () => {
            if (isLive(s, g)) {
              postToContent("SOURCE_STREAM_ENDED");
              cleanup();
            }
          },
          { once: true }
        );
      }
      postToContent("SOURCE_STREAM_READY", {
        trackCount: stream.getTracks().length
      });
      postToContent("SOURCE_SHARE_CONSUMED");
      return cloneForDelivery(stream);
    } catch (error) {
      if (isLive(s, g)) {
        postToContent("SOURCE_STREAM_ENDED");
      }
      throw error;
    }
  };

  function markReceiverReadyIfComplete(s, g) {
    if (!isLive(s, g) || role !== "receiver" || !receivedStream || !receivedStream.active) return;
    const currentTracks = receivedStream.getTracks().length;
    const hasVideo = receivedStream.getVideoTracks().length > 0;
    if (!hasVideo) return;

    const finalize = () => {
      if (!isLive(s, g) || !receivedStream || !receivedStream.active) return;
      resolveAllStreamWaiters();
      if (!readyNotified) {
        readyNotified = true;
        postToContent("RECEIVER_STREAM_READY");
      }
    };

    if (currentTracks >= expectedRemoteTracks) {
      if (readyDebounceTimer) {
        clearTimeout(readyDebounceTimer);
        readyDebounceTimer = null;
      }
      finalize();
    } else if (!readyDebounceTimer) {
      // 给同批音轨最多 40ms 汇聚窗口，不丢伴奏音轨且几乎零延迟
      readyDebounceTimer = setTimeout(() => {
        readyDebounceTimer = null;
        finalize();
      }, 40);
    }
  }

  function createPeerConnection(remoteTabId) {
    if (!peers.has(remoteTabId)) throw new Error("Peer not authorized");
    const existing = peerConnections.get(remoteTabId);
    if (existing) {
      try { existing.close(); } catch {}
    }

    const s = session;
    const g = generation;
    const pc = new RTCPeerConnection(ICE_CONFIG);
    peerConnections.set(remoteTabId, pc);
    if (!iceCandidateBuffers.has(remoteTabId)) {
      iceCandidateBuffers.set(remoteTabId, []);
    }

    pc.onicecandidate = event => {
      if (isLive(s, g) && event.candidate) {
        postToContent("SIGNAL_OUT", {
          targetTabId: remoteTabId,
          signal: { type: "candidate", candidate: event.candidate.toJSON() }
        });
      }
    };

    pc.ontrack = event => {
      if (!isLive(s, g) || role !== "receiver") {
        try { event.track.stop(); } catch {}
        return;
      }
      if (!receivedStream || !receivedStream.active) {
        receivedStream = (event.streams && event.streams[0]) ? event.streams[0] : new MediaStream();
      }
      const existingIds = new Set(receivedStream.getTracks().map(t => t.id));
      if (!existingIds.has(event.track.id)) {
        receivedStream.addTrack(event.track);
      }
      markReceiverReadyIfComplete(s, g);
    };

    pc.onconnectionstatechange = () => {
      if (!isLive(s, g)) return;
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        postToContent("CONNECTION_FAILED", { remoteTabId });
        if (role === "receiver") {
          stopMediaStream(receivedStream);
          for (const clone of deliveredStreams) stopMediaStream(clone);
          deliveredStreams.clear();
        }
      }
    };

    return pc;
  }

  async function flushCandidates(remoteTabId, s, g) {
    const pc = peerConnections.get(remoteTabId);
    const queued = iceCandidateBuffers.get(remoteTabId) || [];
    iceCandidateBuffers.set(remoteTabId, []);
    if (!pc) return;
    for (const candidate of queued) {
      if (!isLive(s, g)) return;
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {}
    }
  }

  async function handleCommand(message) {
    const data = message.data || {};
    if (message.type === PREFIX + "SET_ROLE") {
      if (!["source", "receiver"].includes(data.role) ||
          typeof message.session !== "string" || !message.session || message.session.length > 64 ||
          !Array.isArray(data.peers) || data.peers.length > 128 ||
          !data.peers.every(id => Number.isSafeInteger(id) && id >= 0)) {
        return;
      }
      cleanup();
      session = message.session;
      role = data.role;
      peers = new Set(data.peers);
      return;
    }

    // 修复原版重大漏洞：当收到来自隔离内容脚本的 STOP_SHARING 时（支持 force 兜底或同会话匹配），立即销毁全部媒体流
    if (message.type === PREFIX + "STOP_SHARING") {
      if (data.force === true || !message.session || message.session === session) {
        cleanup();
      }
      return;
    }

    const s = session;
    const g = generation;
    if (!s || message.session !== s) return;

    if (message.type === PREFIX + "CREATE_OFFER") {
      if (role !== "source" || !peers.has(data.targetTabId) || !capturedStream || !capturedStream.active) return;
      const pc = createPeerConnection(data.targetTabId);
      const tracks = capturedStream.getTracks();
      for (const track of tracks) {
        const sender = pc.addTrack(track, capturedStream);
        if (track.kind === "video" && sender && typeof sender.getParameters === "function" && typeof sender.setParameters === "function") {
          try {
            const params = sender.getParameters();
            params.degradationPreference = "maintain-resolution";
            sender.setParameters(params).catch(noop);
          } catch {}
        }
      }
      const offer = await pc.createOffer();
      if (!isLive(s, g)) { pc.close(); return; }
      await pc.setLocalDescription(offer);
      if (isLive(s, g) && pc.localDescription) {
        postToContent("SIGNAL_OUT", {
          targetTabId: data.targetTabId,
          signal: {
            type: "offer",
            sdp: pc.localDescription.sdp,
            expectedTracks: Math.max(1, Math.min(8, tracks.length))
          }
        });
      }
      return;
    }

    if (message.type !== PREFIX + "HANDLE_SIGNAL" || !peers.has(data.fromTabId)) return;
    const { fromTabId, signal } = data;
    if (!signal || typeof signal !== "object") return;

    if (signal.type === "offer" || signal.type === "answer") {
      if (typeof signal.sdp !== "string" || signal.sdp.length === 0 || signal.sdp.length > 131072) return;
      if (signal.type === "offer") {
        if (role !== "receiver") return;
        if (Number.isSafeInteger(signal.expectedTracks) && signal.expectedTracks >= 1 && signal.expectedTracks <= 8) {
          expectedRemoteTracks = signal.expectedTracks;
        }
        const pc = createPeerConnection(fromTabId);
        await pc.setRemoteDescription({ type: "offer", sdp: signal.sdp });
        if (!isLive(s, g)) { pc.close(); return; }
        await flushCandidates(fromTabId, s, g);
        const answer = await pc.createAnswer();
        if (!isLive(s, g)) { pc.close(); return; }
        await pc.setLocalDescription(answer);
        if (isLive(s, g) && pc.localDescription) {
          postToContent("SIGNAL_OUT", {
            targetTabId: fromTabId,
            signal: { type: "answer", sdp: pc.localDescription.sdp }
          });
        }
      } else if (role === "source") {
        const pc = peerConnections.get(fromTabId);
        if (!pc) return;
        await pc.setRemoteDescription({ type: "answer", sdp: signal.sdp });
        if (isLive(s, g)) await flushCandidates(fromTabId, s, g);
      }
    } else if (
      signal.type === "candidate" &&
      signal.candidate &&
      typeof signal.candidate.candidate === "string" &&
      signal.candidate.candidate.length <= 8192
    ) {
      const pc = peerConnections.get(fromTabId);
      if (pc && pc.remoteDescription) {
        await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      } else {
        const buffer = iceCandidateBuffers.get(fromTabId) || [];
        if (buffer.length >= 256) return;
        buffer.push(signal.candidate);
        iceCandidateBuffers.set(fromTabId, buffer);
      }
    }
  }

  // 一次性捕获阶段握手：在 document_start 阶段接收 ISOLATED 脚本移交的私有 MessagePort 后立即永久注销 window 监听
  // 彻底杜绝页面脚本伪造 STOP_SHARING / SET_ROLE 指令，并防止 SDP/ICE 候选在公开 window.postMessage 上泄露
  function onInitPort(event) {
    if (bridgePort) return;
    if (event.source !== window || event.origin !== location.origin) return;
    const msg = event.data;
    if (!msg || msg.type !== PREFIX + "INIT_PORT" || !event.ports || !event.ports[0]) return;
    if (typeof event.stopImmediatePropagation === "function") {
      event.stopImmediatePropagation();
    }
    window.removeEventListener("message", onInitPort, true);
    bridgePort = event.ports[0];
    bridgePort.onmessage = portEvent => {
      const payload = portEvent.data;
      if (!payload || payload.direction !== "to-page" || typeof payload.type !== "string" || !payload.type.startsWith(PREFIX)) {
        return;
      }
      handleCommand(payload).catch(noop);
    };
    if (typeof bridgePort.start === "function") {
      bridgePort.start();
    }
  }

  window.addEventListener("message", onInitPort, true);
})();
