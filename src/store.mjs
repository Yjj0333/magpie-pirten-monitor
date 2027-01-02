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

// 快照里所有请求预览共享的字符串池字符预算（按 JS 字符数计）。
// 连续请求的绝大部分内容相同（同一份 developer 指令、同一段历史消息），字符串池只存一份；
// 若去重后仍超出预算，则丢弃最旧的请求预览，但始终保留最新一条完整内容。
export const REQUEST_PREVIEW_POOL_CHAR_BUDGET = 900_000;

export function packRequestPreviewsForSnapshot(previews, charBudget = REQUEST_PREVIEW_POOL_CHAR_BUDGET) {
  const source = Array.isArray(previews) ? previews.filter((item) => item && typeof item === "object") : [];
  const pool = [];
  const refCount = [];
  const index = new Map();
  function intern(text) {
    const s = typeof text === "string" ? text : "";
    let id = index.get(s);
    if (id === undefined) {
      id = pool.length;
      pool.push(s);
      refCount.push(0);
      index.set(s, id);
    }
    refCount[id] += 1;
    return id;
  }
  const wire = source.map((p) => {
    const items = Array.isArray(p.items) ? p.items : [];
    return {
      id: typeof p.id === "string" ? p.id : "",
      capturedAt: Number(p.capturedAt) || 0,
      provider: typeof p.provider === "string" ? p.provider : "",
      path: typeof p.path === "string" ? p.path : "",
      model: typeof p.model === "string" ? p.model : "",
      stream: Boolean(p.stream),
      bytes: Number(p.bytes) || 0,
      itemCount: Number(p.itemCount) || 0,
      changedItemCount: Number(p.changedItemCount ?? items.length) || 0,
      omittedItems: Number(p.omittedItems) || 0,
      changed: Boolean(p.changed),
      redactedTotal: Number(p.redactedTotal) || 0,
      redactedCounts: p.redactedCounts && typeof p.redactedCounts === "object" ? { ...p.redactedCounts } : {},
      items: items.map((it) => {
        const item = it && typeof it === "object" ? it : {};
        const beforeText = typeof item.beforeText === "string" ? item.beforeText : "";
        const afterText = typeof item.afterText === "string" ? item.afterText : "";
        return {
          label: typeof item.label === "string" ? item.label : "内容",
          role: typeof item.role === "string" ? item.role : "",
          beforeLength: typeof item.beforeLength === "number" ? item.beforeLength : beforeText.length,
          afterLength: typeof item.afterLength === "number" ? item.afterLength : afterText.length,
          beforeTruncated: Boolean(item.beforeTruncated),
          afterTruncated: Boolean(item.afterTruncated),
          redactedHits: Number(item.redactedHits) || 0,
          b: intern(beforeText),
          a: intern(afterText)
        };
      })
    };
  });
  let totalChars = 0;
  for (const s of pool) totalChars += s.length;
  while (wire.length > 1 && totalChars > charBudget) {
    const dropped = wire.pop();
    for (const it of dropped.items) {
      const refs = [it.b, it.a];
      for (const ref of refs) {
        refCount[ref] -= 1;
        if (refCount[ref] === 0) {
          totalChars -= pool[ref].length;
          pool[ref] = null;
        }
      }
    }
  }
  const remap = new Map();
  const strings = [];
  for (let i = 0; i < pool.length; i++) {
    if (pool[i] === null) continue;
    remap.set(i, strings.length);
    strings.push(pool[i]);
  }
  for (const req of wire) {
    for (const it of req.items) {
      it.b = remap.get(it.b);
      it.a = remap.get(it.a);
    }
  }
  return { requests: wire, strings };
}

export function persistStateAndSnapshot(state, options = {}, customRoot = PLUGIN_ROOT, now = Date.now(), extras = {}) {
  const { stateFile, snapshotFile } = resolveStorePaths(customRoot);
  const viewModel = buildDashboardViewModel(state, options, now);
  // 最近请求的完整预览只进前端快照（覆盖写），不进 data/state.json，重启即清空。
  // 快照里用共享字符串池压缩：每条预览的 items[].b / a 是 requestStrings 的下标。
  const sourcePreviews = extras && Array.isArray(extras.recentRequests) && extras.recentRequests.length > 0
    ? extras.recentRequests
    : (extras && extras.lastRequest && typeof extras.lastRequest === "object" ? [extras.lastRequest] : []);
  const packed = packRequestPreviewsForSnapshot(sourcePreviews);
  viewModel.lastRequest = packed.requests[0] || null;
  viewModel.recentRequests = packed.requests;
  viewModel.requestStrings = packed.strings;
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
