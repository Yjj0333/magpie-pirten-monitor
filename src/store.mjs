/**
 * 脱敏状态原子持久化与同源沙箱前端快照生成器
 *
 * - data/state.json: 仅持久化脱敏统计数字、短标题、不可逆短指纹与告警枚举，重启 Magpie 不丢进度
 * - ui/live-state.js: 生成同源 JS 快照供 Magpie 严格 CSP 沙箱页面（connect-src 'none'）动态加载刷新
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInitialState, buildDashboardViewModel, classifySessionKind, normalizeRedactionState } from "./analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

export function resolveStorePaths(customRoot = PLUGIN_ROOT) {
  return {
    stateFile: path.join(customRoot, "data", "state.json"),
    snapshotFile: path.join(customRoot, "ui", "live-state.js")
  };
}

function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch {
    // Windows 下偶发目标文件正被读取时 rename 可能报 EPERM，降级为直接覆盖并清理临时文件
    fs.writeFileSync(targetPath, content, "utf8");
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

export function loadPersistedState(customRoot = PLUGIN_ROOT, now = Date.now()) {
  const { stateFile } = resolveStorePaths(customRoot);
  let raw;
  try {
    raw = fs.readFileSync(stateFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return createInitialState(now);
    throw new Error("无法读取本地监控统计，已保留原文件。", { cause: error });
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    throw new Error("本地监控统计不是有效 JSON，已保留原文件。");
  }
  if (!parsed || typeof parsed !== "object" || !parsed.sessions || typeof parsed.sessions !== "object" || Array.isArray(parsed.sessions)) {
    throw new Error("本地监控统计结构无效，已保留原文件。");
  }
  parsed.inFlightRequests = {};
  for (const session of Object.values(parsed.sessions)) {
    session.inFlightCount = 0;
    // 旧版本把 Codex 内部的 brief catch-up 摘要请求当作普通会话保存；加载时按标题重新归类，
    // 已判定为 background_memory 的历史记录保持原样。
    if (!session.kind || session.kind === "conversation") {
      session.kind = classifySessionKind(session.title);
    }
    session.countSource = session.countSource || "unverified";
    session.alerts = (session.alerts || []).filter(alert => alert.code !== "COMPACTION_SUSPECTED");
  }
  parsed.globalAlerts = Array.isArray(parsed.globalAlerts) ? parsed.globalAlerts : [];
  parsed.rawToRoot = parsed.rawToRoot && typeof parsed.rawToRoot === "object" ? parsed.rawToRoot : {};
  parsed.redaction = normalizeRedactionState(parsed.redaction);
  return parsed;
}

export function persistStateAndSnapshot(state, options = {}, customRoot = PLUGIN_ROOT, now = Date.now(), extras = {}) {
  const { stateFile, snapshotFile } = resolveStorePaths(customRoot);
  const viewModel = buildDashboardViewModel(state, options, now);
  viewModel.autoHandoff = extras.autoHandoff || {
    mode: "preview",
    dependencies: { codexFound: false, terminalFound: false, codexPath: "", terminalPath: "" },
    projects: [],
    lastAction: null,
    locksCorrupt: false
  };

  // 1. 写入后端持久化状态（不包含临时 inFlightRequests 明细以减小体积）
  const persistPayload = {
    version: state.version ?? 1,
    createdAt: state.createdAt ?? now,
    updatedAt: now,
    globalAlerts: state.globalAlerts ?? [],
    sessions: Object.fromEntries(Object.entries(state.sessions ?? {}).map(([key, session]) => {
      const copy = { ...session };
      // 会话识别摘要与项目路径仅在内存与已脱敏前端快照中使用，不落盘 state.json；重启后自动从本地 rollout 重读。
      delete copy.originPrompt;
      delete copy.lastUserPrompt;
      delete copy.lastProgress;
      delete copy.projectPath;
      return [key, copy];
    })),
    rawToRoot: state.rawToRoot ?? {},
    redaction: normalizeRedactionState(state.redaction)
  };
  atomicWriteFileSync(stateFile, JSON.stringify(persistPayload, null, 2));

  // 2. 写入同源前端快照脚本（兼容 Magpie 沙箱 iframe connect-src 'none'）
  const safeJson = JSON.stringify(viewModel)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const jsContent =
    `/* Local monitor snapshot */\n` +
    `window.__PIRTEN_LIVE_STATE__ = ${safeJson};\n` +
    `if (typeof window.__onPirtenLiveStateLoaded === "function") { window.__onPirtenLiveStateLoaded(window.__PIRTEN_LIVE_STATE__); }\n`;

  atomicWriteFileSync(snapshotFile, jsContent);
  return viewModel;
}
