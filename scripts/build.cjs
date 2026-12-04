// byUS小序 · 全自动确定性构建与纯 Node.js 原生 ZIP 打包引擎 (零第三方依赖)
// 生成可直接加载的 dist/ 目录，以及根目录直接包含 manifest.json 的标准发布 ZIP 包
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const assert = require("node:assert/strict");
const allowlist = require("./files.cjs");
const {
  assertNoSymlinkChain,
  assertCleanRegularFile,
  validateArchiveEntries
} = require("./package-safety.cjs");

const ROOT = path.resolve(__dirname, "..");

// CRC32 计算表（用于标准 PKZIP 格式归档）
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// 确定性构建纯标准 ZIP 缓冲区（固定 DOS 时间戳保证可重现哈希）
function createDeterministicZip(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  // 固定 DOS 日期时间: 2026-01-01 00:00:00
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const uncompressedSize = rawBuf.length;
    const crc = crc32(rawBuf);

    const deflated = rawBuf.length > 0 ? zlib.deflateRawSync(rawBuf, { level: 9 }) : Buffer.alloc(0);
    const useDeflate = deflated.length < rawBuf.length;
    const payload = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);        // version needed 2.0
    localHeader.writeUInt16LE(0x0800, 6);    // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, payload);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

// 解析 ZIP 中央目录条目列表并验证数据完整性（含偏移越界与 Zip Bomb 解压炸弹上限保护）
const MAX_SINGLE_ENTRY_BYTES = 16 * 1024 * 1024; // 16 MB
const MAX_TOTAL_ARCHIVE_BYTES = 64 * 1024 * 1024; // 64 MB
const MAX_ZIP_ENTRIES = 256;

function parseAndVerifyZip(zipBuf) {
  assert.ok(Buffer.isBuffer(zipBuf) && zipBuf.length >= 22 && zipBuf.length <= MAX_TOTAL_ARCHIVE_BYTES, "Invalid ZIP buffer size");
  const eocdOffset = zipBuf.length - 22;
  assert.equal(zipBuf.readUInt32LE(eocdOffset), 0x06054b50, "Missing EOCD signature");
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  assert.ok(totalEntries <= MAX_ZIP_ENTRIES, `Too many ZIP entries: ${totalEntries}`);
  assert.ok(centralOffset <= eocdOffset && centralOffset + centralSize <= eocdOffset, "Central directory out of bounds");

  const names = [];
  const extracted = new Map();
  let ptr = centralOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    assert.ok(ptr + 46 <= eocdOffset, "Central header truncated");
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, "Invalid central header");
    const method = zipBuf.readUInt16LE(ptr + 10);
    const expectedCrc = zipBuf.readUInt32LE(ptr + 16);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);

    assert.ok(method === 0 || method === 8, `Unsupported compression method: ${method}`);
    assert.ok(uncompSize <= MAX_SINGLE_ENTRY_BYTES, `ZIP entry exceeds max size: ${uncompSize}`);
    totalUncompressed += uncompSize;
    assert.ok(totalUncompressed <= MAX_TOTAL_ARCHIVE_BYTES, "Total uncompressed archive size exceeds safety limit");
    assert.ok(ptr + 46 + nameLen + extraLen + commentLen <= eocdOffset, "Central directory entry out of bounds");

    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    names.push(name);

    assert.ok(localOffset + 30 <= centralOffset, "Local header offset out of bounds");
    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, "Invalid local header");
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    assert.ok(dataStart + compSize <= centralOffset, "Compressed payload out of bounds");

    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const rawData =
      method === 8
        ? zlib.inflateRawSync(compData, { maxOutputLength: MAX_SINGLE_ENTRY_BYTES })
        : Buffer.from(compData);
    assert.equal(rawData.length, uncompSize, `Size mismatch for ${name}`);
    assert.equal(crc32(rawData), expectedCrc, `CRC32 mismatch for ${name}`);
    extracted.set(name, rawData);

    ptr += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(ptr - centralOffset, centralSize, "Central directory size mismatch");
  return { names, extracted };
}

function collectDistFiles(distDir) {
  const found = [];
  function walk(current, prefix) {
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      assert.ok(!item.isSymbolicLink(), `Symlink inside dist: ${rel}`);
      if (item.isDirectory()) {
        walk(full, rel);
      } else {
        assertCleanRegularFile(full);
        found.push(rel);
      }
    }
  }
  walk(distDir, "");
  return found.sort();
}

function build(rootDir = ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "manifest.json"), "utf8"));
  assert.equal(manifest.version, pkg.version, "manifest.json version must match package.json");

  if (process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME) {
    assert.equal(
      process.env.GITHUB_REF_NAME,
      `v${manifest.version}`,
      `Release tag ${process.env.GITHUB_REF_NAME} does not match manifest v${manifest.version}`
    );
  }

  // 1. 校验所有白名单源文件不存在符号链接或硬链接
  for (const rel of allowlist) {
    assertNoSymlinkChain(rootDir, rel);
    assertCleanRegularFile(path.join(rootDir, rel));
  }

  // 2. 校验输出目录安全性
  assertNoSymlinkChain(rootDir, "dist");
  const distDir = path.join(rootDir, "dist");
  if (fs.existsSync(distDir)) {
    const existing = collectDistFiles(distDir);
    const allowedSet = new Set(allowlist);
    for (const f of existing) {
      assert.ok(allowedSet.has(f), `Refusing unexpected existing file in dist: ${f}`);
    }
    fs.rmSync(distDir, { recursive: true, force: true });
  }
  fs.mkdirSync(distDir, { recursive: true });

  // 3. 复制运行文件并收集打包条目
  const zipEntries = [];
  for (const rel of allowlist) {
    const srcPath = path.join(rootDir, rel);
    const dstPath = path.join(distDir, rel);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    const bytes = fs.readFileSync(srcPath);
    fs.writeFileSync(dstPath, bytes, { flag: "wx" });
    assertCleanRegularFile(dstPath);
    zipEntries.push({ name: rel, data: bytes });
  }

  // 二次核对 dist 内容严格等于白名单
  const finalDistFiles = collectDistFiles(distDir);
  assert.deepEqual(finalDistFiles, [...allowlist].sort(), "dist contents do not match allowlist");

  // 4. 构建标准 ZIP 发布包并双向自校验字节一致性
  assertNoSymlinkChain(rootDir, "release");
  const releaseDir = path.join(rootDir, "release");
  fs.mkdirSync(releaseDir, { recursive: true });

  const zipName = `Browser-Call-Studio-v${manifest.version}.zip`;
  const zipPath = path.join(releaseDir, zipName);
  const zipBuf = createDeterministicZip(zipEntries);

  const parsed = parseAndVerifyZip(zipBuf);
  validateArchiveEntries(parsed.names);
  for (const { name, data } of zipEntries) {
    assert.deepEqual(parsed.extracted.get(name), data, `ZIP byte verification failed: ${name}`);
  }

  fs.writeFileSync(zipPath, zipBuf);
  const sha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");
  fs.writeFileSync(
    path.join(releaseDir, `${zipName}.sha256`),
    `${sha256} *${zipName}\n`,
    "utf8"
  );

  return {
    version: manifest.version,
    fileCount: allowlist.length,
    distDir,
    zipPath,
    zipSize: zipBuf.length,
    sha256
  };
}

if (require.main === module) {
  const info = build();
  console.log(
    `Built Browser-Call-Studio v${info.version}: ${info.fileCount} files in dist/, ZIP=${path.basename(info.zipPath)} (${info.zipSize} bytes, sha256=${info.sha256})`
  );
}

module.exports = { build, createDeterministicZip, parseAndVerifyZip };
