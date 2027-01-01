import fs from "node:fs";
import crypto from "node:crypto";
import { previewPirtenRedaction } from "../pirten.redaction.middleware.mjs";

export const REQUIRED_HANDOFF_SECTIONS = Object.freeze([
  "当前总目标与验收标准",
  "已完成改动清单",
  "已运行验证与真实结果",
  "未完成事项与下一步第一条指令",
  "关键约束与已排雷结论"
]);
export const MAX_HANDOFF_BYTES = 200_000;

export function inspectHandoffFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { exists: false, readable: false, reason: "missing" };
    if (stat.size < 40 || stat.size > MAX_HANDOFF_BYTES) {
      return { exists: true, readable: false, reason: "size", size: stat.size, mtimeMs: stat.mtimeMs };
    }
    const text = fs.readFileSync(file, "utf8");
    return {
      exists: true,
      readable: true,
      text,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      hash: crypto.createHash("sha256").update(text).digest("hex")
    };
  } catch {
    return { exists: false, readable: false, reason: "missing" };
  }
}

export function sensitiveCredentialCount(text) {
  try {
    return previewPirtenRedaction({ input: String(text || "") }).total;
  } catch {
    return 1;
  }
}

export function validateHandoffText(text) {
  const missing = REQUIRED_HANDOFF_SECTIONS.filter(section => !String(text || "").includes(section));
  if (missing.length > 0) return { ok: false, reason: "missing-sections", missing };
  const secretCount = sensitiveCredentialCount(text);
  if (secretCount > 0) return { ok: false, reason: "sensitive-credentials", secretCount };
  return { ok: true };
}
