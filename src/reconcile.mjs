import fs from "node:fs";
import path from "node:path";
import {
  parseRequestPayload,
  sanitizeWindowTitle,
  classifySessionKind,
  isHandoffContinuationPrompt,
  isTaskUserPrompt,
  stripCodexSyntheticEnvelopes,
  extractContentText,
  buildPromptFingerprint,
  buildRedactedSummary
} from "./analyzer.mjs";

export function findRollout(session, codexHome) {
  const days = new Set();
  for (const timestamp of [session.createdAt, session.lastActivityAt]) {
    const date = new Date(timestamp);
    for (const utc of [false, true]) {
      const year = utc ? date.getUTCFullYear() : date.getFullYear();
      const month = (utc ? date.getUTCMonth() : date.getMonth()) + 1;
      const day = utc ? date.getUTCDate() : date.getDate();
      days.add(path.join(codexHome, "sessions", String(year), String(month).padStart(2, "0"), String(day).padStart(2, "0")));
    }
  }
  days.add(path.join(codexHome, "archived_sessions"));
  for (const directory of days) {
    if (!fs.existsSync(directory)) continue;
    const name = fs.readdirSync(directory).find(name => name.endsWith(`-${session.clientSessionId || session.id}.jsonl`));
    if (name) return path.join(directory, name);
  }
  return null;
}

/** 用已有客户端记录校正计数；请求尝试、token、归档和关联关系保持原值。 */
export function reconcileCodexSessions(state, codexHome, providerId = "pirten") {
  const corrected = [];
  for (const session of Object.values(state.sessions)) {
    if (session.provider !== providerId || session.mixedProviderHistory) continue;
    session.kind = session.kind || classifySessionKind(session.title);
    if (session.kind === "background_memory") continue;
    const file = findRollout(session, codexHome);
    if (!file) continue;
    const records = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const metadata = records.find(record => record.type === "session_meta")?.payload;
    if (metadata?.id !== (session.clientSessionId || session.id)) continue;
    const input = records.filter(record => record.type === "response_item" &&
      Date.parse(record.timestamp) <= session.lastActivityAt + 1000).map(record => record.payload);
    const parsed = parseRequestPayload({ input });
    if (!parsed.firstHumanPrompt) continue;
    const identity = extractRolloutIdentity(records);
    session.title = sanitizeWindowTitle(parsed.firstHumanPrompt);
    session.kind = classifySessionKind(parsed.firstHumanPrompt);
    session.isHandoffContinuation = isHandoffContinuationPrompt(parsed.firstHumanPrompt);
    if (identity.projectPath) session.projectPath = identity.projectPath;
    if (identity.originPrompt) session.originPrompt = identity.originPrompt;
    if (identity.lastUserPrompt) session.lastUserPrompt = identity.lastUserPrompt;
    session.promptFingerprint = session.isHandoffContinuation
      ? { exactHash: "", shingles: [] } : buildPromptFingerprint(parsed.firstHumanPrompt);
    session.userTurns = parsed.humanUserTurns;
    session.conservativeRounds = parsed.historyConservativeRounds;
    session.strictTurns = parsed.historyStrictTurns;
    session.toolCallCount = parsed.toolCallItems;
    session.countSource = "client_history";
    session.incrementalBase = null;
    corrected.push(session.id);
  }
  return corrected;
}

/**
 * 从 Codex rollout JSONL 记录中提取“用于区分会话”的身份信息（只读、不改任何计数）：
 * - projectPath: 项目工作目录
 * - originPrompt: 本窗口第一条真实用户指令（跳过 HANDOFF 续接句与催写模板）
 * - lastUserPrompt: 本窗口最近一条真实用户指令
 */
export function extractRolloutIdentity(records = []) {
  let projectPath = "";
  let originPrompt = "";
  let lastUserPrompt = "";
  let lastProgress = "";
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    const payload = record.payload;
    if (!payload || typeof payload !== "object") continue;
    if (!projectPath && typeof payload.cwd === "string" && payload.cwd.trim() &&
        (record.type === "session_meta" || record.type === "turn_context" || payload.cwd.includes(":"))) {
      projectPath = payload.cwd.trim().replace(/[\\/]+$/, "");
    }
    if (record.type !== "response_item") continue;
    const role = String(payload.role || "").toLowerCase();
    const type = String(payload.type || "").toLowerCase();
    if (role === "assistant") {
      const progressText = buildRedactedSummary(extractContentText(payload.content), 140);
      if (progressText) lastProgress = progressText;
      continue;
    }
    if (role !== "user" && !(type === "message" && role === "user")) continue;
    const cleaned = stripCodexSyntheticEnvelopes(extractContentText(payload.content));
    if (!isTaskUserPrompt(cleaned)) continue;
    if (!originPrompt) originPrompt = buildRedactedSummary(cleaned, 120);
    lastUserPrompt = buildRedactedSummary(cleaned, 120);
  }
  return { projectPath, originPrompt, lastUserPrompt, lastProgress };
}

/**
 * 定时（默认 20 秒节流）扫描未归档会话的本地 rollout，补齐项目目录/最初任务/最近指令。
 * 缓存挂在 state 的非持久化字段上（store.mjs 落盘时只挑固定字段，不会写进 state.json）。
 */
export function syncSessionIdentityFromRollouts(state, codexHome, now = Date.now(), opts = {}) {
  if (!state || !state.sessions || !codexHome) return 0;
  if (!opts.force && state._identityLastSyncAt && now - state._identityLastSyncAt < 20_000) return 0;
  state._identityLastSyncAt = now;
  if (!state._identityFileCache || typeof state._identityFileCache !== "object") state._identityFileCache = {};
  const cache = state._identityFileCache;
  let updated = 0;

  for (const session of Object.values(state.sessions)) {
    if (!session || session.archived || session.kind === "background_memory") continue;
    const clientId = session.clientSessionId || session.id;
    if (!clientId) continue;
    let entry = cache[clientId] || { filePath: "", mtimeMs: 0, size: 0, lastLookupAt: 0 };
    if (!entry.filePath || !fs.existsSync(entry.filePath)) {
      if (!opts.force && entry.lastLookupAt && now - entry.lastLookupAt < 60_000 && entry.filePath === "") continue;
      entry.lastLookupAt = now;
      entry.filePath = findRollout(session, codexHome) || "";
    }
    if (entry.filePath) {
      try {
        const stat = fs.statSync(entry.filePath);
        if (!entry.identity || stat.mtimeMs !== entry.mtimeMs || stat.size !== entry.size) {
          const raw = fs.readFileSync(entry.filePath, "utf8");
          const lines = raw.split(/\r?\n/).filter(Boolean);
          const records = [];
          for (const line of lines) {
            try { records.push(JSON.parse(line)); } catch { /* 跳过半行 */ }
          }
          entry.identity = extractRolloutIdentity(records);
          entry.mtimeMs = stat.mtimeMs;
          entry.size = stat.size;
        }
        const identity = entry.identity;
        if (identity) {
          if (identity.projectPath) session.projectPath = identity.projectPath;
          if (identity.originPrompt) session.originPrompt = identity.originPrompt;
          if (identity.lastUserPrompt) session.lastUserPrompt = identity.lastUserPrompt;
          if (identity.lastProgress) session.lastProgress = identity.lastProgress;
          updated += 1;
        }
      } catch { /* 文件读取失败不影响快照 */ }
    }
    // 清理历史遗留的误报：交接续接会话不该因首句都是 HANDOFF.md 被判“重复派发相同题目”
    const isContinuation = Boolean(session.isHandoffContinuation) || isHandoffContinuationPrompt(session.title);
    if (isContinuation && Array.isArray(session.alerts) && session.alerts.some(a => a && a.code === "DUPLICATE_PROMPT")) {
      session.alerts = session.alerts.filter(a => !(a && a.code === "DUPLICATE_PROMPT"));
      updated += 1;
    }
    cache[clientId] = entry;
  }
  return updated;
}

/** 依据网关已记录的实际提供商，清理明确误收的其他提供商会话。 */
export function reconcileProviderScope(state, usageRows, providerId = "pirten") {
  const providers = new Map();
  for (const row of usageRows) {
    if (!row.session || !row.provider) continue;
    if (!providers.has(row.session)) providers.set(row.session, new Set());
    providers.get(row.session).add(String(row.provider).toLowerCase());
  }
  const removed = [];
  const verified = [];
  const mixed = [];
  for (const [id, session] of Object.entries(state.sessions)) {
    const clientId = session.clientSessionId || id;
    const observed = providers.get(clientId);
    if (!observed) continue;
    if (observed.size !== 1) {
      if (session.provider !== providerId) { mixed.push(id); continue; }
      const ownRows = usageRows.filter(row => row.session === clientId && row.provider === providerId);
      if (ownRows.length && Object.keys(session.subagents || {}).length === 0) {
        session.provider = providerId;
        session.routeSource = "gateway_log";
        session.mixedProviderHistory = true;
        session.countSource = "unverified";
        session.totalCalls = ownRows.length;
        session.mainCalls = ownRows.length;
        session.subagentCalls = 0;
        session.retryOrErrorCalls = ownRows.filter(row => Number(row.status) >= 400).length;
        session.interruptedCalls = ownRows.filter(row => Number(row.status) === 499).length;
        session.outputTokensTotal = ownRows.reduce((sum, row) => sum + (Number(row.out) || 0), 0);
        session.inputTokens = Math.max(...ownRows.map(row => Number(row.in) || 0));
        session.tokenSource = "actual";
        session.lastActualInputTokens = Number(ownRows.at(-1).in) || 0;
        session.lastCalibratedEstimate = 0;
      }
      mixed.push(id);
      continue;
    }
    const [provider] = observed;
    if (provider !== providerId) {
      removed.push({ id, provider, calls: state.sessions[id].totalCalls });
      delete state.sessions[id];
    } else {
      state.sessions[id].provider = provider;
      state.sessions[id].routeSource = "gateway_log";
      verified.push(id);
    }
  }
  for (const [id, root] of Object.entries(state.rawToRoot)) {
    if (!state.sessions[root]) delete state.rawToRoot[id];
  }
  return { removed, verified, mixed };
}
