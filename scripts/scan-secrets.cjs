// byUS小序 · 源码凭据与敏感信息静态扫描脚本
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "..");
const IGNORE_DIRS = new Set([".git", "node_modules", "dist", "release"]);

const SECRET_PATTERNS = [
  { name: "GitHub Token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "Private Key Block", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: "AWS Access Key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack Token", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: "Google API Key", re: /\bAIza[0-9A-Za-z\-_]{35}\b/ }
];

function scanDir(dir, findings = []) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(item.name)) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      scanDir(full, findings);
    } else if (/\.(?:js|cjs|mjs|json|html|css|yml|yaml|md|txt)$/i.test(item.name)) {
      const content = fs.readFileSync(full, "utf8");
      for (const { name, re } of SECRET_PATTERNS) {
        if (re.test(content)) {
          findings.push({ file: path.relative(ROOT, full), pattern: name });
        }
      }
    }
  }
  return findings;
}

if (require.main === module) {
  const findings = scanDir(ROOT);
  assert.equal(findings.length, 0, `Detected potential secrets: ${JSON.stringify(findings)}`);
  console.log("Secret scan passed: 0 findings across repository.");
}

module.exports = { scanDir };
