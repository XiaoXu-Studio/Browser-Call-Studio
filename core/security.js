// byUS小序 · 全能通话与拉线助手 (Browser Call Studio)
// 零信任输入校验、WebRTC 信令净化与隐私日志脱敏模块
"use strict";

(() => {
  const ALLOWED_CALL_HOSTS = new Set(["www.messenger.com", "www.facebook.com"]);
  const GROUP_CALL_RE = /(?:^|\/)groupcall(?:\/|$)/i;
  const ANY_CALL_RE = /(?:^|\/)(?:groupcall|call|room)(?:\/|$)/i;

  function isTabId(value) {
    return Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
  }

  function isTabIdList(value, maxLen = 128) {
    if (!Array.isArray(value) || value.length > maxLen) return false;
    const seen = new Set();
    for (let i = 0; i < value.length; i++) {
      const id = value[i];
      if (!isTabId(id) || seen.has(id)) return false;
      seen.add(id);
    }
    return true;
  }

  function isCallUrl(value, includeDirect = false) {
    if (typeof value !== "string" || value.length > 2048) return false;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.port !== "") return false;
      if (!ALLOWED_CALL_HOSTS.has(url.hostname)) return false;
      return (includeDirect ? ANY_CALL_RE : GROUP_CALL_RE).test(url.pathname);
    } catch {
      return false;
    }
  }

  function isMessengerSiteUrl(value) {
    if (typeof value !== "string" || value.length > 2048) return false;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.port === "" && ALLOWED_CALL_HOSTS.has(url.hostname);
    } catch {
      return false;
    }
  }

  function extractHttpOrigin(value) {
    if (typeof value !== "string" || value.length > 2048) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      if (!url.hostname || url.hostname.length > 253) return null;
      return url.origin;
    } catch {
      return null;
    }
  }

  function isExcludedOriginsList(value) {
    if (!Array.isArray(value) || value.length > 500) return false;
    const seen = new Set();
    for (const item of value) {
      if (typeof item !== "string" || item.length > 260) return false;
      const origin = extractHttpOrigin(item);
      if (!origin || origin !== item || seen.has(origin)) return false;
      seen.add(origin);
    }
    return true;
  }

  function sanitizeSignal(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (value.type === "offer" || value.type === "answer") {
      if (typeof value.sdp !== "string" || value.sdp.length === 0 || value.sdp.length > 131072) {
        return null;
      }
      const out = { type: value.type, sdp: value.sdp };
      if (value.type === "offer" && Number.isSafeInteger(value.expectedTracks) &&
          value.expectedTracks >= 1 && value.expectedTracks <= 8) {
        out.expectedTracks = value.expectedTracks;
      }
      return out;
    }
    if (value.type === "candidate") {
      const c = value.candidate;
      if (!c || typeof c !== "object" || Array.isArray(c)) return null;
      if (typeof c.candidate !== "string" || c.candidate.length > 8192) return null;
      if (!(c.sdpMid == null || (typeof c.sdpMid === "string" && c.sdpMid.length <= 256))) return null;
      if (!(c.sdpMLineIndex == null || (Number.isSafeInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex <= 128))) return null;
      if (!(c.usernameFragment == null || (typeof c.usernameFragment === "string" && c.usernameFragment.length <= 256))) return null;
      return {
        type: "candidate",
        candidate: {
          candidate: c.candidate,
          sdpMid: c.sdpMid ?? null,
          sdpMLineIndex: c.sdpMLineIndex ?? null,
          usernameFragment: c.usernameFragment ?? null
        }
      };
    }
    return null;
  }

  function sanitizeText(value) {
    return String(value ?? "")
      .slice(0, 2048)
      .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, "[url]")
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
      .replace(/(?:gh[pousr]_[\w]+|github_pat_[\w]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|EAAC[\w]+|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{35}|Bearer\s+[\w.-]+)/gi, "[token]")
      .replace(/[\u0000-\u001f\u007f]/g, " ");
  }

  const api = Object.freeze({
    isTabId,
    isTabIdList,
    isCallUrl,
    isMessengerSiteUrl,
    extractHttpOrigin,
    isExcludedOriginsList,
    sanitizeSignal,
    sanitizeText
  });

  globalThis.BCSecurity = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
