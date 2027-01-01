import fs from "node:fs";
import path from "node:path";
import {
  parseRequestPayload,
  sanitizeWindowTitle,
  classifySessionKind,
  isHandoffContinuationPrompt,
  buildPromptFingerprint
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
    session.title = sanitizeWindowTitle(parsed.firstHumanPrompt);
    session.kind = classifySessionKind(parsed.firstHumanPrompt);
    session.isHandoffContinuation = isHandoffContinuationPrompt(parsed.firstHumanPrompt);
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
