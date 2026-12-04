"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const allowlist = require("../scripts/files.cjs");
const { build, createDeterministicZip, parseAndVerifyZip } = require("../scripts/build.cjs");
const { validateArchiveEntries } = require("../scripts/package-safety.cjs");

const ROOT = path.resolve(__dirname, "..");

test("manifest.json declares minimal justified permissions and matches package.json version", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual(manifest.permissions, ["scripting", "storage", "system.display"]);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  assert.equal(Object.keys(pkg.devDependencies || {}).length, 0);
});

test("all PNG icons have valid PNG signatures and exact pixel dimensions matching manifest", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  for (const [sizeStr, relPath] of Object.entries(manifest.icons)) {
    const buf = fs.readFileSync(path.join(ROOT, relPath));
    assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `Invalid PNG signature: ${relPath}`);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    assert.equal(width, Number(sizeStr));
    assert.equal(height, Number(sizeStr));
  }
});

test("build produces exact dist allowlist and deterministic root-manifest ZIP archive", () => {
  const info1 = build(ROOT);
  const info2 = build(ROOT);
  // 确定性可重现构建：两次打包 SHA-256 完全一致
  assert.equal(info1.sha256, info2.sha256);
  assert.equal(info1.fileCount, allowlist.length);

  const zipBytes = fs.readFileSync(info1.zipPath);
  const parsed = parseAndVerifyZip(zipBytes);
  assert.ok(parsed.names.includes("manifest.json"), "ZIP root must directly contain manifest.json");
  assert.equal(parsed.names.length, allowlist.length);
});

test("validateArchiveEntries rejects path traversal, backslashes, duplicates, and unreviewed files", () => {
  assert.doesNotThrow(() => validateArchiveEntries([...allowlist]));
  for (const malicious of [
    [...allowlist, "../secret.txt"],
    [...allowlist, "icons\\icon16.png"],
    [...allowlist, ".env"],
    [...allowlist, "manifest.json"],
    allowlist.slice(1)
  ]) {
    assert.throws(() => validateArchiveEntries(malicious));
  }
});

test("[AppSec Fix 3] parseAndVerifyZip rejects oversized decompression bombs and corrupted header offsets", () => {
  const validZip = createDeterministicZip([{ name: "manifest.json", data: Buffer.from("{}") }]);
  // 篡改中央目录声明的未压缩大小为 32MB（超过 16MB 单文件安全阈值）
  const tamperedSize = Buffer.from(validZip);
  const eocdOffset = tamperedSize.length - 22;
  const centralOffset = tamperedSize.readUInt32LE(eocdOffset + 16);
  tamperedSize.writeUInt32LE(32 * 1024 * 1024, centralOffset + 24);
  assert.throws(() => parseAndVerifyZip(tamperedSize), /exceeds max size/i);

  // 篡改本地文件头偏移越界
  const tamperedOffset = Buffer.from(validZip);
  tamperedOffset.writeUInt32LE(999999, centralOffset + 42);
  assert.throws(() => parseAndVerifyZip(tamperedOffset), /out of bounds/i);
});

test("build refuses symlinked output directory and unexpected foreign files in dist", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bcs-pkg-test-"));
  const repoCopy = path.join(tmp, "repo");
  for (const file of [...allowlist, "package.json"]) {
    const target = path.join(repoCopy, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), target);
  }

  t.after(() => {
    const maybeLink = path.join(repoCopy, "dist");
    if (fs.lstatSync(maybeLink, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fs.unlinkSync(maybeLink);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. 拒绝 dist 中存在未审查文件 (.env)
  fs.mkdirSync(path.join(repoCopy, "dist"), { recursive: true });
  fs.writeFileSync(path.join(repoCopy, "dist", ".env"), "TEST=1");
  assert.throws(() => build(repoCopy), /unexpected existing file/i);
  fs.rmSync(path.join(repoCopy, "dist"), { recursive: true, force: true });

  // 2. 拒绝 dist 为外部目录 Junction 链接，保护外部文件不被误删
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "safe");
  fs.symlinkSync(outside, path.join(repoCopy, "dist"), "junction");
  assert.throws(() => build(repoCopy), /symbolic link|junction/i);
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "safe");
});
