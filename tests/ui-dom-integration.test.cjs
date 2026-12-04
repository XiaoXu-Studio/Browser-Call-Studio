"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

test("popup.html contains every DOM element ID referenced by popup.js", () => {
  const html = fs.readFileSync(path.join(ROOT, "popup/popup.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "popup/popup.js"), "utf8");

  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const jsIds = [...js.matchAll(/getElementById\("([^"]+)"\)/g)].map(m => m[1]);

  assert.ok(jsIds.length >= 25, "Expected at least 25 bound DOM IDs in popup.js");
  for (const id of jsIds) {
    assert.ok(htmlIds.has(id), `popup.js references missing HTML id="${id}"`);
  }
});

test("all runtime JS files pass strict syntax compilation without warnings or errors", () => {
  const vm = require("node:vm");
  const allowlist = require("../scripts/files.cjs");
  for (const rel of allowlist) {
    if (!rel.endsWith(".js")) continue;
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.doesNotThrow(() => new vm.Script(code, { filename: rel }), `Syntax error in ${rel}`);
  }
});

test("popup.html script and stylesheet relative paths resolve to allowlisted files", () => {
  const html = fs.readFileSync(path.join(ROOT, "popup/popup.html"), "utf8");
  const allowSet = new Set(require("../scripts/files.cjs"));
  const refs = [
    ...[...html.matchAll(/\bsrc="([^"]+)"/g)].map(m => m[1]),
    ...[...html.matchAll(/\bhref="([^"]+)"/g)].map(m => m[1])
  ];
  assert.ok(refs.length >= 4);
  for (const ref of refs) {
    const resolved = path.posix.normalize(path.posix.join("popup", ref));
    assert.ok(allowSet.has(resolved), `popup.html references unlisted asset: ${ref} -> ${resolved}`);
  }
});
