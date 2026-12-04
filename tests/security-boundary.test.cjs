"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const security = require("../core/security.js");

test("isCallUrl strictly validates HTTPS scheme, empty port, exact Messenger/Facebook host, and call path", () => {
  assert.equal(security.isCallUrl("https://www.messenger.com/groupcall/12345"), true);
  assert.equal(security.isCallUrl("https://www.facebook.com/groupcall/abc"), true);
  assert.equal(security.isCallUrl("https://www.messenger.com/call/99", false), false);
  assert.equal(security.isCallUrl("https://www.messenger.com/call/99", true), true);

  const rejected = [
    "http://www.messenger.com/groupcall/123",
    "https://www.messenger.com:8443/groupcall/123",
    "https://www.facebook.com.evil.example/groupcall/123",
    "https://evil.example/https://www.messenger.com/groupcall/123",
    "https://www.facebook.com/?redirect=groupcall",
    "https://www.facebook.com/notgroupcall/1",
    "javascript:alert(1)",
    ""
  ];
  for (const url of rejected) {
    assert.equal(security.isCallUrl(url, true), false, `Should reject: ${url}`);
  }
});

test("isTabIdList rejects duplicates, negative numbers, floats, non-integers, and oversized arrays", () => {
  assert.equal(security.isTabIdList([0, 1, 5, 99]), true);
  assert.equal(security.isTabIdList([]), true);
  for (const bad of [[1, 1], [-1], [1.5], ["2"], [NaN], null, {}, Array.from({ length: 129 }, (_, i) => i)]) {
    assert.equal(security.isTabIdList(bad), false);
  }
});

test("sanitizeSignal strips unexpected properties and enforces strict byte/value bounds", () => {
  const cleanOffer = security.sanitizeSignal({
    type: "offer",
    sdp: "v=0\r\n",
    expectedTracks: 2,
    leakedToken: "secret"
  });
  assert.deepEqual(cleanOffer, { type: "offer", sdp: "v=0\r\n", expectedTracks: 2 });
  assert.equal("leakedToken" in cleanOffer, false);

  assert.equal(security.sanitizeSignal({ type: "offer", sdp: "" }), null);
  assert.equal(security.sanitizeSignal({ type: "offer", sdp: "x".repeat(131073) }), null);
  assert.equal(security.sanitizeSignal({ type: "candidate", candidate: { candidate: "x".repeat(8193) } }), null);
  assert.equal(security.sanitizeSignal({ type: "candidate", candidate: { candidate: "a=candidate", sdpMLineIndex: -1 } }), null);
});

test("sanitizeText redacts URLs, emails, GitHub/Bearer/JWT tokens, and control characters", () => {
  const fakePat = "ghp_" + "a".repeat(36);
  const raw =
    `Failed at https://www.messenger.com/groupcall/secret123 user@example.com ${fakePat} Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig\n\r\t`;
  const redacted = security.sanitizeText(raw);
  assert.equal(redacted.includes("secret123"), false);
  assert.equal(redacted.includes("user@example.com"), false);
  assert.equal(redacted.includes("ghp_"), false);
  assert.equal(redacted.includes("eyJhbGci"), false);
  assert.match(redacted, /\[url\]/);
  assert.match(redacted, /\[email\]/);
  assert.match(redacted, /\[token\]/);
});

test("extractHttpOrigin and isExcludedOriginsList enforce strict canonical HTTP(S) origins", () => {
  assert.equal(security.extractHttpOrigin("https://voice.example.com:8443/room/1?a=b"), "https://voice.example.com:8443");
  assert.equal(security.extractHttpOrigin("chrome://extensions"), null);
  assert.equal(security.extractHttpOrigin("file:///C:/test.html"), null);

  assert.equal(security.isExcludedOriginsList(["https://a.example.com", "http://localhost:3000"]), true);
  assert.equal(security.isExcludedOriginsList(["https://a.example.com/path"]), false);
  assert.equal(security.isExcludedOriginsList(["https://a.example.com", "https://a.example.com"]), false);
});
