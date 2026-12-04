// byUS小序 · 防目录穿越、防符号链接/硬链接逃逸与严格文件白名单校验模块
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const allowlist = require("./files.cjs");

const ALLOWED_SET = new Set(allowlist);
const ALLOWED_DIRS = new Set(["core/", "content/", "popup/", "icons/"]);

function assertNoSymlinkChain(rootDir, relativeTarget) {
  const rootResolved = path.resolve(rootDir);
  const rootStat = fs.lstatSync(rootResolved);
  assert.ok(rootStat.isDirectory() && !rootStat.isSymbolicLink(), `Root is symbolic link: ${rootResolved}`);

  const parts = relativeTarget.split("/").filter(Boolean);
  let cursor = rootResolved;
  for (const part of parts) {
    assert.ok(part !== "." && part !== "..", `Invalid relative segment: ${relativeTarget}`);
    cursor = path.join(cursor, part);
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (st) {
      assert.ok(!st.isSymbolicLink(), `Refusing symbolic link or junction: ${cursor}`);
    }
  }
}

function assertCleanRegularFile(filePath) {
  const st = fs.lstatSync(filePath);
  assert.ok(st.isFile() && !st.isSymbolicLink(), `Not a regular non-symlink file: ${filePath}`);
  assert.equal(st.nlink, 1, `Refusing hardlinked file (nlink=${st.nlink}): ${filePath}`);
}

function validateArchiveEntries(entryNames) {
  assert.ok(Array.isArray(entryNames) && entryNames.length > 0, "Empty archive");
  const seen = new Set();
  const filesSeen = new Set();

  for (const name of entryNames) {
    assert.equal(typeof name, "string");
    assert.ok(!name.includes("\\"), `Backslash in ZIP entry: ${name}`);
    assert.ok(!name.startsWith("/") && !name.includes(".."), `Unsafe ZIP entry path: ${name}`);
    assert.ok(!seen.has(name), `Duplicate ZIP entry: ${name}`);
    seen.add(name);

    if (name.endsWith("/")) {
      assert.ok(ALLOWED_DIRS.has(name), `Unexpected directory in ZIP: ${name}`);
    } else {
      assert.ok(ALLOWED_SET.has(name), `Unreviewed file in ZIP: ${name}`);
      filesSeen.add(name);
    }
  }

  for (const required of ALLOWED_SET) {
    assert.ok(filesSeen.has(required), `Missing required runtime file in ZIP: ${required}`);
  }
}

module.exports = {
  assertNoSymlinkChain,
  assertCleanRegularFile,
  validateArchiveEntries
};
