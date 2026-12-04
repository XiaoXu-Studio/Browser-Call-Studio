// byUS小序 · 纯 Node.js 原生 4x 超采样抗锯齿高清 PNG 图标生成器 (零第三方依赖)
// 融合「多屏共享视窗」与「音频拉线声波」双元素现代流光渐变设计
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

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

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0))
  ]);
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCapsuleY(px, py, x, y1, y2, radius) {
  const cy = clamp(py, Math.min(y1, y2), Math.max(y1, y2));
  return Math.hypot(px - x, py - cy) - radius;
}

// 在归一化坐标系 [0, 1] x [0, 1] 采样颜色
function sampleIcon(u, v) {
  // 1. 圆角正方形底座 (深海科技蓝 -> 电光青翡翠渐变)
  const dBg = sdRoundedBox(u, v, 0.5, 0.5, 0.44, 0.44, 0.21);
  if (dBg > 0.004) return [0, 0, 0, 0];

  // 主渐变：左上 #1D4ED8 (皇家蓝) -> 中间 #0EA5E9 (天际蓝) -> 右下 #10B981 (翡翠青)
  const t = clamp((u * 0.62 + v * 0.68 - 0.08) / 1.1, 0, 1);
  let r, g, b;
  if (t < 0.55) {
    const k = t / 0.55;
    r = 29 + (14 - 29) * k;
    g = 78 + (165 - 78) * k;
    b = 216 + (233 - 216) * k;
  } else {
    const k = (t - 0.55) / 0.45;
    r = 14 + (16 - 14) * k;
    g = 165 + (185 - 165) * k;
    b = 233 + (129 - 233) * k;
  }

  // 顶部柔和高光玻璃质感
  const glow = Math.max(0, 1 - Math.hypot((u - 0.32) * 1.1, (v - 0.18) * 1.4) * 1.6);
  r = clamp(r + glow * 42, 0, 255);
  g = clamp(g + glow * 46, 0, 255);
  b = clamp(b + glow * 38, 0, 255);

  // 内描边微光
  const innerRim = Math.abs(dBg + 0.015);
  if (innerRim < 0.008) {
    const rimAlpha = (1 - innerRim / 0.008) * 0.22;
    r = r * (1 - rimAlpha) + 255 * rimAlpha;
    g = g * (1 - rimAlpha) + 255 * rimAlpha;
    b = b * (1 - rimAlpha) + 255 * rimAlpha;
  }

  // 2. 后层多群共享级联卡片 (半透明白色毛玻璃投影层，体现“一屏同步多群”)
  const dBackCard = sdRoundedBox(u, v, 0.555, 0.415, 0.245, 0.185, 0.055);
  if (dBackCard < 0) {
    const mix = 0.32;
    r = r * (1 - mix) + 255 * mix;
    g = g * (1 - mix) + 255 * mix;
    b = b * (1 - mix) + 255 * mix;
  }

  // 3. 前层主屏幕外框 (纯净亮白圆角屏幕框)
  const dFrontOuter = sdRoundedBox(u, v, 0.455, 0.525, 0.275, 0.21, 0.062);
  const dFrontInner = sdRoundedBox(u, v, 0.455, 0.525, 0.222, 0.157, 0.032);
  const isScreenFrame = dFrontOuter < 0 && dFrontInner > 0;

  // 屏幕内部深色高对比底板，衬托音频拉线声波
  if (dFrontInner <= 0) {
    const darkMix = 0.38;
    r = r * (1 - darkMix) + 12 * darkMix;
    g = g * (1 - darkMix) + 34 * darkMix;
    b = b * (1 - darkMix) + 68 * darkMix;
  }

  // 4. 屏幕中央「音频拉线」五柱律动声波 (纯白高光胶囊柱)
  const bars = [
    [0.335, 0.485, 0.565],
    [0.395, 0.435, 0.615],
    [0.455, 0.395, 0.655],
    [0.515, 0.445, 0.605],
    [0.575, 0.490, 0.560]
  ];
  let dWave = 1;
  for (const [bx, y1, y2] of bars) {
    dWave = Math.min(dWave, sdCapsuleY(u, v, bx, y1, y2, 0.019));
  }

  // 5. 右上角「无线广播/拉线同步」信号圆点徽章
  const dDot = Math.hypot(u - 0.73, v - 0.27) - 0.052;

  if (isScreenFrame || dWave < 0) {
    r = 255;
    g = 255;
    b = 255;
  } else if (dDot < 0) {
    // 亮薄荷金绿在线指示点
    r = 167;
    g = 243;
    b = 208;
  }

  const edgeAlpha = dBg < 0 ? 1 : clamp(1 - dBg / 0.004, 0, 1);
  return [Math.round(r), Math.round(g), Math.round(b), Math.round(edgeAlpha * 255)];
}

function renderIcon(size) {
  const ss = 4; // 4x4 超采样抗锯齿
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sr = 0, sg = 0, sb = 0, sa = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (x + (sx + 0.5) / ss) / size;
          const v = (y + (sy + 0.5) / ss) / size;
          const [r, g, b, a] = sampleIcon(u, v);
          const alphaNorm = a / 255;
          sr += r * alphaNorm;
          sg += g * alphaNorm;
          sb += b * alphaNorm;
          sa += alphaNorm;
        }
      }
      const totalSamples = ss * ss;
      const outA = sa / totalSamples;
      const idx = (y * size + x) * 4;
      if (outA > 0.001) {
        buf[idx] = clamp(Math.round(sr / sa), 0, 255);
        buf[idx + 1] = clamp(Math.round(sg / sa), 0, 255);
        buf[idx + 2] = clamp(Math.round(sb / sa), 0, 255);
        buf[idx + 3] = clamp(Math.round(outA * 255), 0, 255);
      }
    }
  }
  return encodePng(size, size, buf);
}

function generateAllIcons(outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const png = renderIcon(size);
    fs.writeFileSync(path.join(outputDir, `icon${size}.png`), png);
  }
}

if (require.main === module) {
  const out = path.resolve(__dirname, "..", "icons");
  generateAllIcons(out);
  console.log("Generated icons (16, 32, 48, 128) in", out);
}

module.exports = { renderIcon, generateAllIcons };
