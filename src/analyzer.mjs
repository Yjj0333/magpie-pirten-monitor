/**
 * Pirten 开发者计划监控核心纯函数分析引擎
 *
 * 设计准则：
 * 1. 100% 旁路只读：只读取请求/响应结构提取统计量，绝不修改原对象，绝不落盘原始代码或密钥。
 * 2. 本地进度：用户消息与已完成模型回合分别统计，不替代服务端质量判定。
 * 3. 上限从紧：交接预警按「总调用次数(含503重试/中断/子代理) ≥ 78」、「助手+工具明细轮次 ≥ 78」、「输入上下文 ≥ 180K」三线谁先撞线谁先报警。
 */

import crypto from "node:crypto";
import { previewPirtenRedaction, normalizeRedactProviders } from "../pirten.redaction.middleware.mjs";

export const SESSION_LIMITS = Object.freeze({
  warnCalls: 70,
  maxCalls: 100,
  warnTurns: 70,
  maxTurns: 100
});

export const DEFAULT_OPTIONS = Object.freeze({
  providerId: "pirten",
  monitorProviders: ["pirten"],
  targetModel: "gpt-6.3-astra",
  warnCalls: SESSION_LIMITS.warnCalls,
  dangerCalls: 95,
  maxCalls: SESSION_LIMITS.maxCalls,
  warnTurns: SESSION_LIMITS.warnTurns,
  dangerTurns: 95,
  maxTurns: SESSION_LIMITS.maxTurns,
  minUserTurns: 2,
  minQualifyRounds: 15,
  warnTokens: 220000,
  dangerTokens: 240000,
  maxTokens: 250000,
  idleRescueMinutes: 15,
  desktopNotifications: true,
  notificationSound: true,
  autoMergeSubagents: true,
  autoHandoffMode: "preview",
  autoHandoffBackend: "desktop",
  autoHandoffProjects: [],
  autoHandoffCodexPath: "",
  autoHandoffOrcaPath: "",
  autoHandoffOrcaSurface: "auto",
  autoHandoffApproveId: "",
  autoHandoffResetId: "",
  autoHandoffStopId: "",
  autoHandoffDisabledSessions: [],
  autoHandoffSessionLabels: {},
  pirtenRedactionEnabled: true,
  redactProviders: ["pirten"]
});

export function normalizeMonitorProviders(value, fallbackProvider = "pirten") {
  const fallback = String(fallbackProvider || "pirten").trim().toLowerCase() || "pirten";
  const source = Array.isArray(value) ? value : [fallback];
  const seen = new Set();
  const out = [];
  for (const item of source) {
    const id = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  // 监控范围至少保留一个供应商；与允许显式空数组的脱敏范围不同。
  return out.length > 0 ? out : [fallback];
}

function normalizeSessionLabels(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [key, label] of Object.entries(value).slice(0, 64)) {
    const cleanKey = String(key || "").trim().slice(0, 64);
    const cleanLabel = String(label || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 40);
    if (cleanKey && cleanLabel) out[cleanKey] = cleanLabel;
  }
  return out;
}

export function normalizeOptions(raw = {}) {
  const num = (val, fallback, min = 1) => {
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
  };
  const autoHandoffMode = String(raw.autoHandoffMode || "preview").trim().toLowerCase();
  const autoHandoffBackend = String(raw.autoHandoffBackend || "desktop").trim().toLowerCase();
  const singleBackend = ["orca", "orca-chat"].includes(autoHandoffBackend)
    ? "orca"
    : ["terminal", "cli", "windows-terminal"].includes(autoHandoffBackend) ? "terminal" : "desktop";
  let autoHandoffBackends = [];
  if (Array.isArray(raw.autoHandoffBackends)) {
    for (const item of raw.autoHandoffBackends) {
      const s = String(item || "").trim().toLowerCase();
      const b = ["orca", "orca-chat"].includes(s) ? "orca" : ["terminal", "cli", "windows-terminal"].includes(s) ? "terminal" : "desktop";
      if (!autoHandoffBackends.includes(b)) autoHandoffBackends.push(b);
    }
  }
  // 兼容只 patch 单值 autoHandoffBackend 的旧调用：若显式单值与数组首项不一致，说明改的是单值，以单值为准。
  if (autoHandoffBackends.length > 0 && typeof raw.autoHandoffBackend === "string" && raw.autoHandoffBackend.trim() && singleBackend !== autoHandoffBackends[0]) {
    autoHandoffBackends = [singleBackend];
  }
  if (autoHandoffBackends.length === 0) autoHandoffBackends = [singleBackend];
  const autoHandoffProjects = Array.isArray(raw.autoHandoffProjects)
    ? raw.autoHandoffProjects
    : typeof raw.autoHandoffProjects === "string" ? raw.autoHandoffProjects.split(/\r?\n/) : [];
  const opts = {
    providerId: String(raw.providerId ?? DEFAULT_OPTIONS.providerId).trim().toLowerCase() || "pirten",
    monitorProviders: normalizeMonitorProviders(raw.monitorProviders, raw.providerId ?? DEFAULT_OPTIONS.providerId),
    targetModel: String(raw.targetModel ?? DEFAULT_OPTIONS.targetModel).trim().toLowerCase() || "gpt-6.3-astra",
    // 迁移旧公告默认预警线（78/75 次、78/56 轮）到现行 70% 预警线（70 次/70 轮）；其它自定义阈值保持原样。
    warnCalls: (Number(raw.warnCalls) === 78 || Number(raw.warnCalls) === 75) ? DEFAULT_OPTIONS.warnCalls : num(raw.warnCalls, DEFAULT_OPTIONS.warnCalls),
    dangerCalls: num(raw.dangerCalls, DEFAULT_OPTIONS.dangerCalls),
    maxCalls: num(raw.maxCalls, DEFAULT_OPTIONS.maxCalls),
    warnTurns: (Number(raw.warnTurns) === 78 || Number(raw.warnTurns) === 56) ? DEFAULT_OPTIONS.warnTurns : num(raw.warnTurns, DEFAULT_OPTIONS.warnTurns),
    dangerTurns: (Number(raw.dangerTurns) === 85 || Number(raw.dangerTurns) === 80) ? DEFAULT_OPTIONS.dangerTurns : num(raw.dangerTurns, DEFAULT_OPTIONS.dangerTurns),
    maxTurns: num(raw.maxTurns, DEFAULT_OPTIONS.maxTurns),
    minUserTurns: num(raw.minUserTurns, DEFAULT_OPTIONS.minUserTurns),
    minQualifyRounds: num(raw.minQualifyRounds, DEFAULT_OPTIONS.minQualifyRounds),
    warnTokens: num(raw.warnTokens, DEFAULT_OPTIONS.warnTokens, 1000),
    dangerTokens: num(raw.dangerTokens, DEFAULT_OPTIONS.dangerTokens, 1000),
    maxTokens: num(raw.maxTokens, DEFAULT_OPTIONS.maxTokens, 1000),
    idleRescueMinutes: num(raw.idleRescueMinutes, DEFAULT_OPTIONS.idleRescueMinutes, 1),
    desktopNotifications: raw.desktopNotifications !== false,
    notificationSound: raw.notificationSound !== false,
    autoMergeSubagents: raw.autoMergeSubagents !== false,
    autoHandoffMode: ["preview", "semi", "auto"].includes(autoHandoffMode) ? autoHandoffMode : "preview",
    autoHandoffBackend: autoHandoffBackends[0],
    autoHandoffBackends,
    autoHandoffTriggerCalls: raw.autoHandoffTriggerCalls !== false,
    autoHandoffTriggerTokens: raw.autoHandoffTriggerTokens !== false,
    autoHandoffProjects: autoHandoffProjects.map(item => String(item).trim()).filter(Boolean).slice(0, 16),
    autoHandoffCodexPath: typeof raw.autoHandoffCodexPath === "string" ? raw.autoHandoffCodexPath.trim() : "",
    autoHandoffOrcaPath: typeof raw.autoHandoffOrcaPath === "string" ? raw.autoHandoffOrcaPath.trim() : "",
    autoHandoffOrcaSurface: ["auto", "chat", "terminal"].includes(String(raw.autoHandoffOrcaSurface || "auto").trim().toLowerCase())
      ? String(raw.autoHandoffOrcaSurface || "auto").trim().toLowerCase() : "auto",
    autoHandoffApproveId: typeof raw.autoHandoffApproveId === "string" ? raw.autoHandoffApproveId.trim() : "",
    autoHandoffResetId: typeof raw.autoHandoffResetId === "string" ? raw.autoHandoffResetId.trim() : "",
    autoHandoffStopId: typeof raw.autoHandoffStopId === "string" ? raw.autoHandoffStopId.trim() : "",
    autoHandoffDisabledSessions: Array.isArray(raw.autoHandoffDisabledSessions)
      ? [...new Set(raw.autoHandoffDisabledSessions.map(item => String(item || "").trim()).filter(Boolean))].slice(0, 256)
      : [],
    autoHandoffSessionLabels: normalizeSessionLabels(raw.autoHandoffSessionLabels),
    pirtenRedactionEnabled: raw.pirtenRedactionEnabled !== false,
    redactProviders: normalizeRedactProviders(raw.redactProviders),
    archivedSessions: Array.isArray(raw.archivedSessions) ? raw.archivedSessions.map(String) : [],
    splitSessionIds: Array.isArray(raw.splitSessionIds) ? raw.splitSessionIds.map(String) : [],
    mergeSessionMap:
      raw.mergeSessionMap && typeof raw.mergeSessionMap === "object" && !Array.isArray(raw.mergeSessionMap)
        ? { ...raw.mergeSessionMap }
        : {},
    clearBeforeTimestamp: Number.isFinite(Number(raw.clearBeforeTimestamp)) ? Number(raw.clearBeforeTimestamp) : 0
  };
  opts.maxCalls = Math.min(opts.maxCalls, SESSION_LIMITS.maxCalls);
  opts.warnCalls = Math.min(opts.warnCalls, opts.maxCalls);
  opts.dangerCalls = Math.min(opts.maxCalls, Math.max(opts.dangerCalls, opts.warnCalls));
  opts.maxTurns = Math.min(opts.maxTurns, SESSION_LIMITS.maxTurns);
  opts.warnTurns = Math.min(opts.warnTurns, opts.maxTurns);
  opts.dangerTurns = Math.min(opts.maxTurns, Math.max(opts.dangerTurns, opts.warnTurns));
  opts.warnTokens = Math.min(opts.warnTokens, opts.maxTokens);
  opts.dangerTokens = Math.min(opts.maxTokens, Math.max(opts.dangerTokens, opts.warnTokens + 20000));
  return opts;
}

export function createInitialRedactionState() {
  return {
    checkedRequests: 0,
    redactedRequests: 0,
    redactedEntries: 0,
    todayKey: "",
    todayCheckedRequests: 0,
    todayRedactedRequests: 0,
    lastCheckedAt: 0,
    lastRedactedAt: 0,
    lastTotal: 0,
    lastCounts: {},
    lastProvider: ""
  };
}

const REDACTION_COUNT_KEYS = [
  "checkedRequests",
  "redactedRequests",
  "redactedEntries",
  "todayCheckedRequests",
  "todayRedactedRequests",
  "lastCheckedAt",
  "lastRedactedAt",
  "lastTotal"
];

export function normalizeRedactionState(raw) {
  const out = createInitialRedactionState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const key of REDACTION_COUNT_KEYS) {
    const n = Number(raw[key]);
    if (Number.isFinite(n) && n >= 0) out[key] = Math.floor(n);
  }
  out.todayKey = typeof raw.todayKey === "string" ? raw.todayKey : "";
  out.lastCounts =
    raw.lastCounts && typeof raw.lastCounts === "object" && !Array.isArray(raw.lastCounts) ? { ...raw.lastCounts } : {};
  out.lastProvider = typeof raw.lastProvider === "string" ? raw.lastProvider.trim().toLowerCase() : "";
  return out;
}

export function localDayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export const REQUEST_PREVIEW_LIMITS = {
  // 面板用于「完整查看一条请求」：不再按条数/字符截断；
  // 快照体积由 src/store.mjs 的字符串池去重 + 字符预算控制（超出预算时丢弃最旧请求）。
  maxItems: Infinity,
  maxItemChars: Infinity,
  maxTotalChars: Infinity
};

function previewText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function previewContentText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return previewText(content);
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") {
      parts.push(previewText(part));
      continue;
    }
    if (typeof part.text === "string") {
      parts.push(part.text);
      continue;
    }
    if (typeof part.refusal === "string") {
      parts.push(part.refusal);
      continue;
    }
    const ptype = String(part.type || "part");
    if (/image/i.test(ptype)) parts.push("[图片内容，未展示]");
    else if (/file/i.test(ptype)) parts.push("[文件内容" + (part.filename ? "：" + part.filename : "") + "，未展示]");
    else if (typeof part.content === "string") parts.push(part.content);
    else if (Array.isArray(part.content)) parts.push(previewContentText(part.content));
    else parts.push("[" + ptype + "]");
  }
  return parts.join("\n");
}

function collectRequestPreviewItems(body) {
  const items = [];
  if (!body || typeof body !== "object") return items;
  const push = (label, role, text) => {
    items.push({ label: String(label || "内容"), role: String(role || ""), text: typeof text === "string" ? text : previewText(text) });
  };

  if (typeof body.instructions === "string" && body.instructions) push("instructions", "system", body.instructions);
  if (body.system != null && body.system !== "") {
    if (typeof body.system === "string") push("system", "system", body.system);
    else if (Array.isArray(body.system)) {
      for (const s of body.system) push("system", "system", previewContentText(s));
    } else push("system", "system", previewText(body.system));
  }
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (!m || typeof m !== "object") {
        push("message", "", previewText(m));
        continue;
      }
      let txt = previewContentText(m.content);
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const calls = m.tool_calls.map((tc) => {
          const fn = (tc && tc.function) || {};
          return "[tool_call] " + (fn.name || tc?.name || "") + "\n" + (fn.arguments || tc?.arguments || "");
        });
        txt = (txt ? txt + "\n" : "") + calls.join("\n");
      }
      push(String(m.role || "message"), String(m.role || ""), txt);
    }
  }
  if (Array.isArray(body.input)) {
    for (const it of body.input) {
      if (typeof it === "string") {
        push("input", "", it);
        continue;
      }
      if (!it || typeof it !== "object") {
        push("input", "", previewText(it));
        continue;
      }
      const type = typeof it.type === "string" ? it.type : it.role ? "message" : "item";
      if (it.role || type === "message") {
        push(String(it.role || "message"), String(it.role || ""), previewContentText(it.content ?? it.text ?? ""));
      } else if (type === "function_call") {
        const label = "function_call" + (it.name ? " · " + it.name : "") + (it.call_id ? " · call_id " + it.call_id : "");
        push(label, "tool", previewText(it.arguments));
      } else if (type === "function_call_output") {
        const label = "function_call_output" + (it.call_id ? " · call_id " + it.call_id : "");
        push(label, "tool", previewText(it.output));
      } else if (type === "reasoning") {
        let txt = "";
        if (it.summary != null) txt = previewContentText(it.summary);
        if (!txt && it.content != null) txt = previewContentText(it.content);
        if (!txt) txt = "（推理内容已加密或为空，未展示）";
        push("reasoning", "assistant", txt);
      } else {
        push(type, "", previewText(it));
      }
    }
  }
  return items;
}

/**
 * 把一次 pirten 请求体整理成适合面板展示的紧凑结构：
 * - 每段内容同时给出 beforeText（敏感值已换成 [HIDDEN_*]）与 afterText（实际发往 pirten，敏感值换成 [REDACTED_*]）
 * - 两边的明文秘密都不会进入返回值；原始请求体不会被修改
 * - 按条数/单条字符/总字符三级上限截断，避免撑爆前端快照
 */
function buildPreviewRedactionExcerpt(text, contextChars = 110, maxRanges = 12) {
  const value = String(text || "");
  const re = /\[(?:REDACTED|HIDDEN)_[A-Z0-9_]+\]/g;
  const ranges = [];
  let match;
  while ((match = re.exec(value)) !== null) {
    const start = Math.max(0, match.index - contextChars);
    const end = Math.min(value.length, match.index + match[0].length + contextChars);
    const previous = ranges[ranges.length - 1];
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }
  if (ranges.length === 0) {
    return value.length <= 400 ? value : value.slice(0, 400) + "…";
  }
  const parts = [];
  for (const range of ranges.slice(0, maxRanges)) {
    parts.push((range.start > 0 ? "… " : "") + value.slice(range.start, range.end) + (range.end < value.length ? " …" : ""));
  }
  if (ranges.length > maxRanges) parts.push("… 另有 " + (ranges.length - maxRanges) + " 处脱敏位置未展示");
  return parts.join("\n\n⋯\n\n");
}

export function buildPirtenRequestPreview(body = {}, preview = {}, ctx = {}, now = Date.now()) {
  try {
    const safeBody = body && typeof body === "object" ? body : {};
    const safePreview = preview && typeof preview === "object" ? preview : {};
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    const afterBody = safePreview.afterBody ? safePreview.afterBody : safeBody;
    const beforeBody = safePreview.beforeBody ? safePreview.beforeBody : safeBody;
    const beforeItems = collectRequestPreviewItems(beforeBody);
    const afterItems = collectRequestPreviewItems(afterBody);
    const count = Math.max(beforeItems.length, afterItems.length);
    const items = [];
    for (let i = 0; i < count; i++) {
      const b = beforeItems[i] || { label: "", role: "", text: "" };
      const a = afterItems[i] || { label: b.label, role: b.role, text: "" };
      const beforeFull = b.text || "";
      const afterFull = a.text || "";
      // 只保留真正被脱敏改写的片段，未变化内容完全不进入快照。
      if (beforeFull === afterFull) continue;
      const beforeExcerpt = buildPreviewRedactionExcerpt(beforeFull);
      const afterExcerpt = buildPreviewRedactionExcerpt(afterFull);
      items.push({
        label: a.label || b.label || "内容",
        role: a.role || b.role || "",
        beforeText: beforeExcerpt,
        afterText: afterExcerpt,
        beforeLength: beforeFull.length,
        afterLength: afterFull.length,
        beforeTruncated: beforeExcerpt !== beforeFull,
        afterTruncated: afterExcerpt !== afterFull,
        redactedHits: (afterFull.match(/\[REDACTED_[A-Z0-9_]+\]/g) || []).length
      });
    }
    let bytes = 0;
    try {
      bytes = JSON.stringify(safeBody).length;
    } catch {
      bytes = 0;
    }
    const rawModel = String((safeCtx && safeCtx.model) || safeBody.model || "").trim();
    const provider = parseModelRoute(safeBody, safeCtx).provider;
    return {
      capturedAt: now,
      provider,
      path: safeCtx && typeof safeCtx.path === "string" ? safeCtx.path : "",
      model: rawModel,
      stream: Boolean(safeCtx && typeof safeCtx.stream === "boolean" ? safeCtx.stream : safeBody.stream),
      bytes,
      itemCount: count,
      changedItemCount: items.length,
      items,
      omittedItems: 0,
      changed: Boolean(safePreview.changed),
      redactedTotal: Number(safePreview.total) || 0,
      redactedCounts: safePreview.counts ? { ...safePreview.counts } : {}
    };
  } catch {
    return null;
  }
}

/**
 * 记录一次“发前脱敏预演”结果（钩子在网关中间件之前运行，看到的是原始请求体）。
 * 只有真正会发给 pirten 且会被中间件处理的请求才计入；与中间件同一套 gate 条件。
 * 返回值中的 requestPreview 仅用于前端快照（不写入 state.json）。
 */
export function recordRedactionPreview(state, body = {}, ctx = {}, rawOptions = {}, now = Date.now()) {
  try {
    const opts = normalizeOptions(rawOptions);
    if (opts.pirtenRedactionEnabled === false) return { recorded: false, changed: false, total: 0 };
    const route = parseModelRoute(body, ctx);
    // 与中间件同一套范围：只记录面板里勾选了脱敏的供应商（默认只有 pirten）。
    if (!route.provider || !opts.redactProviders.includes(route.provider)) return { recorded: false, changed: false, total: 0 };
    if (ctx && typeof ctx.path === "string" && /\/compact\/?$/.test(ctx.path)) return { recorded: false, changed: false, total: 0 };
    if (Array.isArray(body.input) && body.input.some((item) => item && item.type === "compaction")) {
      return { recorded: false, changed: false, total: 0 };
    }

    const preview = previewPirtenRedaction(body, { includeBodies: true });
    if (!state.redaction) state.redaction = createInitialRedactionState();
    const r = state.redaction;
    const dayKey = localDayKey(now);
    if (r.todayKey !== dayKey) {
      r.todayKey = dayKey;
      r.todayCheckedRequests = 0;
      r.todayRedactedRequests = 0;
    }
    r.checkedRequests += 1;
    r.todayCheckedRequests += 1;
    r.lastCheckedAt = now;
    r.lastProvider = route.provider;
    r.lastTotal = preview.total;
    r.lastCounts = { ...preview.counts };
    if (preview.changed) {
      r.redactedRequests += 1;
      r.todayRedactedRequests += 1;
      r.redactedEntries += preview.total;
      r.lastRedactedAt = now;
    }
    const requestPreview = buildPirtenRequestPreview(body, preview, ctx, now);
    return { recorded: true, changed: preview.changed, total: preview.total, requestPreview };
  } catch {
    return { recorded: false, changed: false, total: 0 };
  }
}

export function createInitialState(now = Date.now()) {
  return {
    version: 1,
    createdAt: now,
    updatedAt: now,
    globalAlerts: [],
    sessions: {},
    rawToRoot: {},
    inFlightRequests: {},
    redaction: createInitialRedactionState()
  };
}

/**
 * 提取模型与供应商标识
 */
export function parseModelRoute(body = {}, ctx = {}) {
  const rawCtxModel = String(ctx?.model ?? "").trim();
  const rawBodyModel = String(body?.model ?? "").trim();
  const chosen = rawCtxModel || rawBodyModel;
  let providerFromModel = "";
  let bareModel = chosen;

  if (chosen.includes("/")) {
    const slashIdx = chosen.indexOf("/");
    providerFromModel = chosen.slice(0, slashIdx).trim().toLowerCase();
    bareModel = chosen.slice(slashIdx + 1).trim();
  } else if (rawBodyModel.includes("/")) {
    const slashIdx = rawBodyModel.indexOf("/");
    providerFromModel = rawBodyModel.slice(0, slashIdx).trim().toLowerCase();
  }

  const explicitProvider = String(ctx?.provider ?? ctx?.vendor ?? "").trim().toLowerCase();
  const accountId = String(ctx?.account ?? "").trim().toLowerCase();
  const accountProvider = accountId.split(/[/:]/, 1)[0];
  const provider = explicitProvider || providerFromModel || accountProvider;

  return {
    rawModel: chosen || rawBodyModel,
    bareModel: bareModel.toLowerCase(),
    provider,
    routeSource: explicitProvider ? "context" : providerFromModel ? "model_prefix" : accountProvider ? "account" : "unknown"
  };
}

function sessionRootForProvider(state, rawKey, provider) {
  if (!rawKey) return "";
  const scoped = `${provider}/${rawKey}`;
  for (const id of [state.rawToRoot?.[scoped], scoped, state.rawToRoot?.[rawKey], rawKey]) {
    if (id && state.sessions?.[id]?.provider === provider) return id;
  }
  return "";
}

function ownSessionId(state, rawKey, provider) {
  const scoped = `${provider}/${rawKey}`;
  if (state.sessions[scoped]) return scoped;
  return state.sessions[rawKey] && state.sessions[rawKey].provider !== provider ? scoped : rawKey;
}

function setSessionMapping(state, rawKey, root, provider) {
  state.rawToRoot[`${provider}/${rawKey}`] = root;
  const old = state.rawToRoot[rawKey];
  if (!old || state.sessions[old]?.provider === provider) state.rawToRoot[rawKey] = root;
}

/**
 * 判断请求是否需要纳入 Pirten 监控范围
 */
export function classifyTrafficRelevance(body = {}, ctx = {}, state, options) {
  const opts = normalizeOptions(options);
  const route = parseModelRoute(body, ctx);
  const explicitKey = extractExplicitSessionKey(body, ctx);
  const monitoredProviders = opts.monitorProviders;
  const isPirtenTraffic = monitoredProviders.includes(route.provider);
  let scopeProviderId = isPirtenTraffic ? route.provider : "";
  let knownRoot = isPirtenTraffic ? sessionRootForProvider(state || {}, explicitKey, route.provider) : "";

  // 未选中当前路由供应商时，只在它属于某个已监控会话的情况下记录“供应商切换”提醒。
  // 已选中时始终按真实路由供应商记录，保证同一 client ID 在不同供应商下彼此独立。
  if (!knownRoot) {
    for (const provider of monitoredProviders) {
      const candidate = sessionRootForProvider(state || {}, explicitKey, provider);
      if (!candidate) continue;
      knownRoot = candidate;
      if (!scopeProviderId) scopeProviderId = provider;
      break;
    }
  }
  const isKnownPirtenSession = Boolean(knownRoot);

  const isAutoReview =
    route.bareModel.includes("codex-auto-review") ||
    route.rawModel.toLowerCase().includes("codex-auto-review");

  return {
    relevant: isPirtenTraffic || isKnownPirtenSession,
    isPirtenTraffic,
    isAutoReview,
    isKnownPirtenSession,
    scopeProviderId: scopeProviderId || opts.providerId,
    route,
    explicitKey
  };
}

/**
 * 从 ctx 或 body 中提取客户端显式携带的会话 ID
 */
export function extractExplicitSessionKey(body = {}, ctx = {}) {
  const candidates = [
    ctx?.session,
    ctx?.headers?.["session-id"],
    ctx?.headers?.["session_id"],
    ctx?.headers?.["x-magpie-session"],
    ctx?.headers?.["x-session-id"],
    body?.session_id,
    body?.conversation_id,
    body?.prompt_cache_key,
    body?.metadata?.session_id,
    body?.metadata?.conversation_id
  ];

  for (const item of candidates) {
    if (typeof item === "string" && item.trim().length > 0) {
      return item.trim();
    }
  }
  return "";
}

/**
 * 识别并剥离 Codex CLI / Desktop 自动注入的环境、权限与 AGENTS.md 包装块，
 * 避免把系统注入块误算成真人用户对话轮次。
 */
const SYNTHETIC_XML_BLOCKS = [
  /<environment_context\b[\s\S]*?<\/environment_context>/gi,
  /<permissions\s+instructions\b[\s\S]*?<\/permissions\s+instructions>/gi,
  /<permissions_instructions\b[\s\S]*?<\/permissions_instructions>/gi,
  /<user_instructions\b[\s\S]*?<\/user_instructions>/gi,
  /<INSTRUCTIONS\b[\s\S]*?<\/INSTRUCTIONS>/g,
  /<system-reminder\b[\s\S]*?<\/system-reminder>/gi,
  /<collaboration_mode\b[\s\S]*?<\/collaboration_mode>/gi,
  /<app-context\b[\s\S]*?<\/app-context>/gi,
  /<subagent_notification\b[\s\S]*?<\/subagent_notification>/gi,
  /<turn_aborted\b[\s\S]*?<\/turn_aborted>/gi
];

// 桌面端 ask-user 工具把用户的回答包在 <send_user_message_question_reply> 里（正文是 JSON 数组）。
// 这是真实人类输入（必须计入用户轮次），但展示成标题/最近指令时只应取其中的 answer 文本，不能把整段 XML/JSON 糊到卡片上。
const QUESTION_REPLY_BLOCK = /<send_user_message_question_reply\b[^>]*>([\s\S]*?)<\/send_user_message_question_reply>/gi;

export function extractQuestionReplyText(inner = "") {
  const raw = String(inner || "").trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const answers = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const answer = typeof item.answer === "string" ? item.answer.trim() : "";
      if (answer) answers.push(answer);
    }
    if (answers.length) return answers.join("；");
  } catch { /* 非 JSON 时退回去掉标签的原文 */ }
  return raw;
}

export function stripCodexSyntheticEnvelopes(text = "") {
  if (typeof text !== "string" || !text) return "";
  let cleaned = text;
  cleaned = cleaned.replace(QUESTION_REPLY_BLOCK, (_, inner) => {
    const reply = extractQuestionReplyText(inner);
    return reply ? ` ${reply} ` : " ";
  });
  for (const pattern of SYNTHETIC_XML_BLOCKS) {
    cleaned = cleaned.replace(pattern, " ");
  }
  cleaned = cleaned.replace(/^\s*#\s*AGENTS\.md\s+instructions\b[^\r\n]*(?:\r?\n|$)/i, "");
  // 附件元数据与实际请求位于同一条 Desktop 消息中。
  if (/^\s*#\s*Files mentioned by the user:/i.test(cleaned)) {
    const request = /^##\s*My request:\s*$/im.exec(cleaned);
    if (request) cleaned = cleaned.slice(request.index + request[0].length);
  }
  cleaned = cleaned.replace(/^\s*User:\s*/i, "");
  return cleaned.trim();
}

/**
 * 从单条 content（字符串或数组）提取可读文本
 */
export function extractContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        if (typeof part.text === "string") parts.push(part.text);
        else if (typeof part.input_text === "string") parts.push(part.input_text);
        else if (typeof part.output_text === "string") parts.push(part.output_text);
        else if (typeof part.content === "string") parts.push(part.content);
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") {
    return content.text;
  }
  return "";
}

/**
 * 估算文本 Token 数量（ASCII/代码约 3.8 字符/token，中日韩字符约 1.5 字符/token，偏保守从紧估算）
 */
export function estimateTextTokens(text = "") {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) {
      cjkCount++;
    } else {
      otherCount++;
    }
  }
  return Math.ceil(cjkCount / 1.45 + otherCount / 3.75);
}

const TOOL_CALL_ITEM_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "web_search_call",
  "file_search_call",
  "computer_call",
  "mcp_call"
]);

const TOOL_OUTPUT_ITEM_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "local_shell_call_output",
  "computer_call_output",
  "mcp_call_output"
]);

/**
 * 解析 /v1/responses 或 /v1/chat/completions 请求体中的轮次、文本与上下文估算
 */
const UNFINISHED_STATUSES = new Set(["failed", "incomplete", "cancelled", "canceled", "in_progress", "queued"]);

function hasAttachment(content) {
  return Array.isArray(content) && content.some(part =>
    part && ["input_image", "image_url", "input_file"].includes(part.type)
  );
}

export function parseRequestPayload(body = {}) {
  const instructionsText = typeof body.instructions === "string" ? body.instructions : "";
  const items = typeof body.input === "string"
    ? [{ role: "user", content: body.input }]
    : Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : [];
  let humanUserTurns = 0;
  let rawUserItems = 0;
  let assistantMessages = 0;
  let toolCallItems = 0;
  let toolOutputItems = 0;
  let historyConservativeRounds = 0;
  let firstHumanPrompt = "";
  let latestHumanPrompt = "";
  let compactionEvidence = null;
  let inModelGenerationBlock = false;
  let lastItemKind = "none";
  const textAccumulator = [instructionsText];

  function observeGeneration() {
    if (!inModelGenerationBlock) historyConservativeRounds++;
    inModelGenerationBlock = true;
  }

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type ?? "").toLowerCase();
    const role = String(item.role ?? "").toLowerCase();
    const text = extractContentText(item.content ?? item);
    if (text) textAccumulator.push(text);

    if (type === "compaction") {
      compactionEvidence = "structured";
      inModelGenerationBlock = false;
    } else if (TOOL_CALL_ITEM_TYPES.has(type)) {
      textAccumulator.push(`${item.name ?? ""} ${typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? item.input ?? "")}`);
      if (UNFINISHED_STATUSES.has(item.status)) continue;
      toolCallItems++;
      observeGeneration();
      lastItemKind = "tool_call";
    } else if (TOOL_OUTPUT_ITEM_TYPES.has(type) || role === "tool" || role === "function") {
      toolOutputItems++;
      inModelGenerationBlock = false;
      if (item.output) textAccumulator.push(typeof item.output === "string" ? item.output : extractContentText(item.output));
      lastItemKind = "tool_output";
    } else if (type === "reasoning") {
      const summary = extractContentText(item.summary);
      if (summary) textAccumulator.push(summary);
    } else if (role === "assistant") {
      if (UNFINISHED_STATUSES.has(item.status)) continue;
      const calls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
      if (text.trim()) assistantMessages++;
      if (text.trim() || calls.length) observeGeneration();
      toolCallItems += calls.length;
      for (const call of calls) textAccumulator.push(`${call.function?.name ?? ""} ${call.function?.arguments ?? ""}`);
      lastItemKind = calls.length ? "tool_call" : "assistant";
    } else if (role === "system" || role === "developer") {
      inModelGenerationBlock = false;
    } else if (role === "user" || (!role && type === "input_text")) {
      rawUserItems++;
      inModelGenerationBlock = false;
      const cleaned = stripCodexSyntheticEnvelopes(text);
      if (cleaned || hasAttachment(item.content)) {
        humanUserTurns++;
        const prompt = cleaned || "图片或附件反馈";
        if (!firstHumanPrompt) firstHumanPrompt = prompt;
        latestHumanPrompt = prompt;
        if (/^\/compact(?:\s+[^\n]*)?$/i.test(cleaned) && !compactionEvidence) compactionEvidence = "command";
      }
      lastItemKind = "user";
    }
  }

  const toolsJson = Array.isArray(body.tools) ? JSON.stringify(body.tools) : "";
  const fullScannableText = textAccumulator.filter(Boolean).join("\n");
  return {
    instructionsText, humanUserTurns, rawUserItems, assistantMessages,
    toolCallItems, toolOutputItems, historyConservativeRounds,
    historyStrictTurns: assistantMessages + toolCallItems,
    totalItems: items.length, firstHumanPrompt, latestHumanPrompt,
    compactionEvidence, isIncremental: Boolean(body.previous_response_id),
    estimatedChars: fullScannableText.length + toolsJson.length,
    estimatedInputTokens: estimateTextTokens(fullScannableText) + Math.ceil(toolsJson.length / 4.2),
    lastItemKind, fullScannableText
  };
}

/** 成功完成且有可观察输出的响应才计入本地回合。 */
export function parseResponsePayload(reply = {}, ctx = {}) {
  const response = reply?.response ?? reply ?? {};
  const httpStatus = Number(ctx.status ?? reply?.status_code ?? (response.error ? 500 : 200));
  const finishReason = response.choices?.[0]?.finish_reason;
  const isError = ctx.success === false || Boolean(response.error) ||
    (Number.isFinite(httpStatus) && httpStatus >= 400) ||
    UNFINISHED_STATUSES.has(response.status) || ["length", "content_filter"].includes(finishReason);
  const usage = response.usage ?? reply?.usage;
  const input = Number(usage?.input_tokens ?? usage?.prompt_tokens ?? 0);
  const output = Number(usage?.output_tokens ?? usage?.completion_tokens ?? 0);
  let emittedAssistantMsg = 0;
  let emittedToolCalls = 0;
  if (!isError && Array.isArray(response.output)) {
    for (const item of response.output) {
      if (!item || UNFINISHED_STATUSES.has(item.status)) continue;
      if (TOOL_CALL_ITEM_TYPES.has(item.type)) emittedToolCalls++;
      else if ((item.type === "message" || item.role === "assistant") && extractContentText(item.content).trim()) emittedAssistantMsg++;
    }
  } else if (!isError && Array.isArray(response.choices)) {
    const message = response.choices[0]?.message;
    if (message) {
      emittedToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
      if (extractContentText(message.content).trim()) emittedAssistantMsg++;
    }
  }
  const emittedAny = !isError && (emittedAssistantMsg > 0 || emittedToolCalls > 0);
  return {
    httpStatus: Number.isFinite(httpStatus) ? httpStatus : 200,
    isError, is503: httpStatus === 503,
    actualInputTokens: Number.isFinite(input) && input > 0 ? input : 0,
    actualOutputTokens: Number.isFinite(output) && output > 0 ? output : 0,
    emittedAssistantMsg, emittedToolCalls,
    emittedConservativeRound: emittedAny ? 1 : 0,
    emittedStrictTurns: emittedAny ? emittedAssistantMsg + emittedToolCalls : 0,
    endedWithToolCall: emittedAny && emittedToolCalls > 0
  };
}

/**
 * 常见明文密钥与私钥内存扫描（绝不返回或记录匹配的明文值，只返回脱敏类别名称）
 */
const SECRET_PATTERNS = [
  {
    kind: "PEM 私钥",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/
  },
  {
    kind: "GitHub Token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{35,}\b/
  },
  {
    kind: "AWS Access Key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/
  },
  {
    kind: "API Key (sk-*)",
    regex: /\bsk-(?:proj-|live-|ant-[A-Za-z0-9-]+-)?[A-Za-z0-9_-]{24,}\b/,
    validate(match) {
      const tail = match.replace(/^sk-(?:proj-|live-|ant-[A-Za-z0-9-]+-)?/, "");
      // 排除 sk-xxxxxxxxxxxxxxxxxxxx / sk-1234567890... 等示例占位符
      if (/^([xX0*._-])\1{7,}/.test(tail)) return false;
      if (/^(?:your|test|demo|mock|fake|example|dummy|placeholder)/i.test(tail)) return false;
      const uniqueChars = new Set(tail).size;
      return uniqueChars >= 6;
    }
  },
  {
    kind: "Google API Key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/
  },
  {
    kind: "Slack Token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/
  }
];

export function scanForPlaintextSecrets(text = "") {
  if (typeof text !== "string" || !text) return [];
  const detectedKinds = [];
  for (const rule of SECRET_PATTERNS) {
    const match = rule.regex.exec(text);
    if (match) {
      if (typeof rule.validate === "function" && !rule.validate(match[0])) {
        continue;
      }
      detectedKinds.push(rule.kind);
    }
  }
  return detectedKinds;
}

/**
 * 窗口短标题脱敏与截断（默认前 30 个 Unicode 字符，绝不暴露路径用户名、邮箱或密钥）
 */
export function sanitizeWindowTitle(rawPrompt = "", maxChars = 30) {
  if (typeof rawPrompt !== "string" || !rawPrompt.trim()) {
    return "未命名会话";
  }
  let text = rawPrompt.trim().replace(/(?:\*\*|\*|__|`)+$/, "");
  // 标题开头的 Markdown 强调符、反引号、全角冒号/引号等排版残留反复剥离，避免出现 "：`阅读 …`" 这类脏标题
  for (let i = 0; i < 3; i++) {
    const before = text;
    text = text
      .replace(/^(?:\*\*|\*|__|`|#+\s*)+/, "")
      .replace(/^[\s:：,，。、;；·|]+/, "");
    if (text === before) break;
  }
  text = text
    .replace(/(?:\*\*|\*|__|`)+$/, "")
    // 抹除 PEM 块
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[私钥已脱敏]")
    // 抹除常见 Key / Token
    .replace(/\b(?:sk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/g, "***")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "***")
    // 抹除邮箱
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[邮箱]")
    // 抹除 Bearer Token 与常见键值凭证
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "[凭证已脱敏]")
    .replace(/\b(?:Authorization|api[_-]?key|access[_-]?token|token|password|passwd|secret)\s*[:=]\s*[^\s,;"'）)]+/gi, "[凭证已脱敏]")
    // 抹除带用户名的本地绝对路径 (Windows & Unix)
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+(?:\\[^\\\s"']*)+/gi, "[本地路径]")
    .replace(/\/(?:Users|home)\/[^/\s"']+(?:\/[^/\s"']*)+/g, "[本地路径]")
    // 压缩空白符
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "未命名会话";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join("")}…`;
}

/**
 * 判断首句是否为标准 HANDOFF.md 交接续接指令（豁免重复题目告警）
 */
export function isHandoffContinuationPrompt(prompt = "") {
  if (typeof prompt !== "string" || !prompt.trim()) return false;
  const cleaned = typeof stripCodexSyntheticEnvelopes === "function" ? stripCodexSyntheticEnvelopes(prompt) : prompt;
  const trimmed = String(cleaned || prompt).trim().replace(/^[\s:：,，。、;；·|*_`#]+/, "");
  return (
    /^(?:请)?(?:先)?(?:完整)?(?:阅读|读一下|读取|查看|参考)[^\n。]{0,24}?HANDOFF\.md/i.test(trimmed) ||
    /^read\s+(?:the\s+)?`?HANDOFF\.md`?\b/i.test(trimmed) ||
    /^`?HANDOFF\.md`?\s*继续/.test(trimmed) ||
    /^请立即接手原会话未完成的任务/.test(trimmed) ||
    // 插件兜底续接（handoff-fallback）自动生成的首句模板，不是真人输入的任务指令
    /^继续处理「[^」\n]{1,80}」项目：优先响应我最后提出的要求——/.test(trimmed) ||
    /^继续推进「[^」\n]{1,80}」项目的(?:既定任务（|既定任务\(|尚未完成的工作（|尚未完成的工作\()/.test(trimmed)
  );
}

/**
 * 判断一条用户消息是否是“真实任务指令”（排除交接续接句、催写指令、compact 命令等模板句）。
 * 用于给每张会话卡提取可区分的人话摘要，避免所有续接窗口标题都一模一样。
 */
export function isTaskUserPrompt(prompt = "") {
  if (typeof prompt !== "string" || !prompt.trim()) return false;
  const trimmed = prompt.trim();
  if (isHandoffContinuationPrompt(trimmed)) return false;
  if (/^当前会话已达到建议交接条件/.test(trimmed) && trimmed.includes("HANDOFF.md")) return false;
  if (/^\/compact(?:\s|$)/i.test(trimmed)) return false;
  // 裸 JSON / XML 包装残片不是可读的人话指令，不拿来做卡片标题或最近指令
  if (/^[[{][\s\S]*[\]}]$/.test(trimmed)) return false;
  if (/^<[^>]+>[\s\S]*<\/[^>]+>$/.test(trimmed) && !/[一-龥]/.test(trimmed)) return false;
  return trimmed.length >= 2;
}

/**
 * 用户指令摘要专用脱敏：先走与请求预览完全一致的 previewPirtenRedaction 规则，再截断并做二次兜底。
 * 任何写入 state.json 或前端快照的用户文本片段都必须经过此函数，绝不落盘原始凭证。
 */
export function buildRedactedSummary(rawText = "", maxChars = 120) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  let value = stripCodexSyntheticEnvelopes(rawText);
  for (let round = 0; round < 3; round++) {
    try {
      const result = previewPirtenRedaction({ input: value }, { includeBodies: true });
      const next = typeof result?.afterBody?.input === "string" ? result.afterBody.input : value;
      if (next === value) break;
      value = next;
    } catch {
      break;
    }
  }
  return sanitizeWindowTitle(value, maxChars);
}

/**
 * 生成不可逆脱敏二元分词哈希桶（用于跨窗口重复题目相似度比对，不存储原句）
 */
export function buildPromptFingerprint(prompt = "") {
  const normalized = String(prompt ?? "")
    .toLowerCase()
    .replace(/[`*_~>#\-.,!?;:()[\]{}"'，。！？；：（）【】《》“”‘’\s]+/g, "");
  if (normalized.length < 8) {
    return { exactHash: "", shingles: [] };
  }
  const exactHash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  const chars = Array.from(normalized).slice(0, 240);
  const shingleSet = new Set();
  for (let i = 0; i < chars.length - 1; i++) {
    const bigram = chars[i] + chars[i + 1];
    // 使用短哈希映射为 16-bit 整数桶，无法反推原文
    const h = crypto.createHash("md5").update(bigram).digest();
    shingleSet.add(h.readUInt16BE(0));
    if (shingleSet.size >= 64) break;
  }
  return {
    exactHash,
    shingles: Array.from(shingleSet)
  };
}

export function computeFingerprintSimilarity(fpA, fpB) {
  if (!fpA?.exactHash || !fpB?.exactHash) return 0;
  if (fpA.exactHash === fpB.exactHash) return 1;
  const a = new Set(fpA.shingles ?? []);
  const b = new Set(fpB.shingles ?? []);
  if (a.size < 5 || b.size < 5) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * 判断新出现的会话特征是否为 Codex 内部派出的子代理
 */
export function detectSubagentCharacteristics(parsedPayload, body = {}, ctx = {}) {
  return {
    explicitParentId: String(ctx.parentSession ?? ctx.headers?.["x-parent-session-id"] ??
      body.metadata?.parent_session_id ?? body.metadata?.parent_thread_id ?? "").trim()
  };
}

export function classifySessionKind(prompt = "") {
  const text = String(prompt ?? "").trim();
  // Codex 桌面端的内部后台调用（记忆归并、返回会话时的 brief catch-up 摘要）不是用户会话，
  // 不参与用户进度、短会话判定或待跟进提醒。catch-up 文案在旧状态里可能只留下截断标题，
  // 因此同时匹配前缀，store.mjs 加载时也会按同一规则迁移旧记录。
  if (/^Consolidate the supplied rollo/i.test(text)) return "background_memory";
  if (/^Write a brief catch-up for a\b/i.test(text)) return "background_memory";
  return "conversation";
}

/**
 * 为无显式 session-id 的主会话生成基于首句指纹的稳定兜底会话键
 */
function buildFallbackSessionKey(parsedPayload, now) {
  if (parsedPayload.firstHumanPrompt) {
    const hash = crypto
      .createHash("sha256")
      .update(parsedPayload.firstHumanPrompt)
      .digest("hex")
      .slice(0, 12);
    return `anon_${hash}`;
  }
  return `anon_${now}`;
}

function addAlertOnce(session, alert) {
  const exists = session.alerts.some(
    (a) => a.code === alert.code && (alert.dedupeKey ? a.dedupeKey === alert.dedupeKey : true)
  );
  if (!exists) {
    session.alerts.push(alert);
    return true;
  }
  return false;
}

function createSessionRecord(id, parsed, route, now, isHandoff) {
  return {
    id,
    shortId: id.slice(-8),
    title: sanitizeWindowTitle(parsed.firstHumanPrompt),
    kind: classifySessionKind(parsed.firstHumanPrompt),
    countSource: parsed.isIncremental ? "unverified" : "request_history",
    createdAt: now,
    lastActivityAt: now,
    provider: route.provider || "pirten",
    routeSource: route.routeSource || "unknown",
    primaryModel: route.bareModel || "gpt-6.3-astra",
    isHandoffContinuation: isHandoff,
    originPrompt: isTaskUserPrompt(parsed.firstHumanPrompt) ? buildRedactedSummary(parsed.firstHumanPrompt, 120) : "",
    lastUserPrompt: isTaskUserPrompt(parsed.latestHumanPrompt || parsed.firstHumanPrompt) ? buildRedactedSummary(parsed.latestHumanPrompt || parsed.firstHumanPrompt, 120) : "",
    projectPath: "",
    promptFingerprint: isHandoff ? { exactHash: "", shingles: [] } : buildPromptFingerprint(parsed.firstHumanPrompt),

    // 请求尝试预算：含正常请求、重试、中断与已关联子代理。
    mainCalls: 0,
    subagentCalls: 0,
    totalCalls: 0,
    retryOrErrorCalls: 0,
    interruptedCalls: 0,
    inFlightCount: 0,

    // 可见用户消息、保守完成回合与助手/工具条目。
    userTurns: parsed.isIncremental ? 0 : parsed.humanUserTurns,
    conservativeRounds: parsed.isIncremental ? 0 : parsed.historyConservativeRounds,
    strictTurns: parsed.isIncremental ? 0 : parsed.historyStrictTurns,
    toolCallCount: parsed.isIncremental ? 0 : parsed.toolCallItems,

    // 上下文 Token 指标
    inputTokens: parsed.estimatedInputTokens,
    tokenSource: "estimated",
    lastActualInputTokens: 0,
    lastCalibratedEstimate: 0,
    outputTokensTotal: 0,

    lastEndedWithToolCall: false,

    // 子代理明细表：{ [rawChildId]: { id, title, calls, firstSeenAt, lastSeenAt, autoDetected } }
    subagents: {},

    // 本地风险与预警事件。
    alerts: [],
    notifiedKeys: [],
    archived: false
  };
}

/**
 * 计算会话实时健康度与阶段状态（供面板与弹窗消费）
 */
export function evaluateSessionStatus(session, options = {}, now = Date.now()) {
  const opts = normalizeOptions(options);
  const isBackground = session.kind === "background_memory";
  const countsKnown = session.countSource !== "unverified" && !session.mixedProviderHistory;
  const meetsLocalThreshold = !isBackground && countsKnown && session.userTurns >= opts.minUserTurns &&
    session.conservativeRounds >= opts.minQualifyRounds;
  const missingUserTurns = Math.max(0, opts.minUserTurns - session.userTurns);
  const missingRounds = Math.max(0, opts.minQualifyRounds - session.conservativeRounds);
  const idleMs = Math.max(0, now - session.lastActivityAt);
  const isRunning = session.inFlightCount > 0;
  const needsFollowUp = !isBackground && countsKnown && !session.archived && !meetsLocalThreshold &&
    session.totalCalls > 0 && !isRunning && idleMs >= opts.idleRescueMinutes * 60_000;
  const hasRisk = session.alerts.some(a => a.level === "warn" || a.level === "danger");
  const hasCriticalRisk = session.alerts.some(a => a.level === "danger");
  const isDangerLimit = session.totalCalls >= opts.dangerCalls || session.inputTokens >= opts.dangerTokens;
  const isWarnHandoff = session.totalCalls >= opts.warnCalls || session.inputTokens >= opts.warnTokens;
  const handoffReasons = [];
  if (session.totalCalls >= opts.warnCalls) handoffReasons.push(`请求尝试 ${session.totalCalls}/${opts.maxCalls}`);
  if (session.inputTokens >= opts.warnTokens) handoffReasons.push(`上下文 ${Math.round(session.inputTokens / 1000)}K tokens`);
  let level = "normal";
  let badgeText = "尚未满足本地计数条件";
  if (isBackground) badgeText = "后台记忆任务（按任务特征识别）";
  else if (!countsKnown) badgeText = "历史计数待校正";
  else if (meetsLocalThreshold) { level = "qualified"; badgeText = "达到本地计数条件"; }
  if (!isBackground && needsFollowUp) { level = "rescue"; badgeText = `待跟进 · 缺 ${missingUserTurns} 条用户消息 / ${missingRounds} 个回合`; }
  if (hasRisk) { level = "warn"; badgeText = "存在风险提醒"; }
  if (isWarnHandoff) { level = "warn"; badgeText = "已到交接预警线"; }
  if (hasCriticalRisk || isDangerLimit) { level = "danger"; badgeText = isDangerLimit ? "请收尾并写 HANDOFF.md" : "存在重要风险提醒"; }
  return {
    level, badgeText, meetsLocalThreshold, missingUserTurns, missingRounds,
    needsFollowUp, isRunning, idleMinutes: Math.floor(idleMs / 60_000),
    isWarnHandoff, isDangerLimit, hasRisk, handoffReasons,
    callsPercent: Math.min(100, Math.round(session.totalCalls / opts.maxCalls * 100)),
    turnsPercent: Math.min(100, Math.round(session.strictTurns / opts.warnTurns * 100)),
    tokensPercent: Math.min(100, Math.round(session.inputTokens / opts.maxTokens * 100))
  };
}

/**
 * 处理网关 onRequest 事件（纯状态演进，返回新通知列表，绝不改动原请求 body）
 */
export function recordGatewayRequest(state, body = {}, ctx = {}, rawOptions = {}, now = Date.now()) {
  const opts = normalizeOptions(rawOptions);
  const relevance = classifyTrafficRelevance(body, ctx, state, opts);
  // 多选监控时，采集归属使用本次请求的真实路由供应商；供应商切换提醒则使用已知会话所属供应商。
  opts.providerId = relevance.scopeProviderId || opts.providerId;
  const notifications = [];

  if (!relevance.relevant) {
    return { tracked: false, requestId: null, notifications };
  }

  if (!relevance.isPirtenTraffic) {
    if (!relevance.route.provider) return { tracked: false, requestId: null, notifications };
    const id = sessionRootForProvider(state, relevance.explicitKey, opts.providerId);
    const session = state.sessions[id];
    session.mixedProviderHistory = true;
    session.countSource = "unverified";
    const alert = {
      code: "MODEL_SWITCH", level: "warn", title: "会话提供商发生变化",
      dedupeKey: relevance.route.provider,
      message: `当前请求提供商为 ${relevance.route.provider}，未计入 ${opts.providerId} 的请求统计。`,
      timestamp: now
    };
    if (addAlertOnce(session, alert)) notifications.push({ key: `${id}:PROVIDER_SWITCH:${relevance.route.provider}`, level: "warn", title: alert.title, body: alert.message });
    state.updatedAt = now;
    return { tracked: true, requestId: null, notifications };
  }

  state.updatedAt = now;
  const parsed = parseRequestPayload(body);
  const explicitKey = relevance.explicitKey;
  const rawKey = explicitKey || buildFallbackSessionKey(parsed, now);

  // 1. 检测全局/会话级 codex-auto-review 暗坑
  if (relevance.isAutoReview) {
    const alertObj = {
      code: "AUTO_REVIEW_DETECTED",
      provider: opts.providerId,
      level: "danger",
      title: "检测到禁用模型 codex-auto-review",
      message: "请在 ~/.codex/config.toml 顶层配置 approvals_reviewer = \"user\"，停用自动审批模型。",
      timestamp: now
    };
    const alreadyGlobal = state.globalAlerts.some((a) => a.code === "AUTO_REVIEW_DETECTED");
    if (!alreadyGlobal) {
      state.globalAlerts.push(alertObj);
      notifications.push({
        key: "global:AUTO_REVIEW_DETECTED",
        level: "danger",
        title: "Pirten 模型提醒：codex-auto-review",
        body: alertObj.message
      });
    }
    // 若关联了已知会话，也计入该会话调用与告警
    const mappedRoot = sessionRootForProvider(state, rawKey, opts.providerId);
    if (!mappedRoot) {
      return { tracked: true, requestId: null, notifications };
    }
  }

  // 2. 决定该请求归属于独立主会话还是某个活跃主会话的子代理
  const ownId = ownSessionId(state, rawKey, opts.providerId);
  let rootSessionId = ownId;
  let isSubagentRequest = false;
  const isForcedSplit = opts.splitSessionIds.includes(rawKey) || opts.splitSessionIds.includes(ownId);
  const manualParentId = opts.mergeSessionMap[ownId] || opts.mergeSessionMap[rawKey];
  const mappedRoot = sessionRootForProvider(state, rawKey, opts.providerId);
  if (!isForcedSplit && manualParentId && state.sessions[manualParentId]?.provider === opts.providerId) {
    rootSessionId = manualParentId;
    isSubagentRequest = true;
  } else if (!isForcedSplit && mappedRoot && mappedRoot !== ownId) {
    rootSessionId = mappedRoot;
    isSubagentRequest = true;
  } else if (!isForcedSplit && !state.sessions[ownId] && opts.autoMergeSubagents) {
    const { explicitParentId } = detectSubagentCharacteristics(parsed, body, ctx);
    const parentRoot = sessionRootForProvider(state, explicitParentId, opts.providerId);
    if (explicitParentId && parentRoot && parentRoot !== ownId) {
      rootSessionId = parentRoot;
      isSubagentRequest = true;
    }
  }

  // 3. 获取或创建主会话记录
  if (!state.sessions[rootSessionId]) {
    const isHandoff = isHandoffContinuationPrompt(parsed.firstHumanPrompt);
    state.sessions[rootSessionId] = createSessionRecord(
      rootSessionId,
      parsed,
      relevance.route,
      now,
      isHandoff
    );
    state.sessions[rootSessionId].clientSessionId = rawKey;
    setSessionMapping(state, rootSessionId, rootSessionId, opts.providerId);

    // 检查多 Agent 重复题目派发（规则 2，自动豁免 HANDOFF.md 交接续接）
    if (!isHandoff && state.sessions[rootSessionId].kind === "conversation" && state.sessions[rootSessionId].promptFingerprint.exactHash) {
      for (const other of Object.values(state.sessions)) {
        if (other.id === rootSessionId) continue;
        if (now - other.createdAt > 24 * 3600_000) continue;
        const sim = computeFingerprintSimilarity(
          state.sessions[rootSessionId].promptFingerprint,
          other.promptFingerprint
        );
        if (sim >= 0.82) {
          addAlertOnce(state.sessions[rootSessionId], {
            code: "DUPLICATE_PROMPT",
            level: "warn",
            dedupeKey: other.id,
            title: "疑似重复派发相同题目",
            message: `首句任务与窗口「${other.title}」相似度 ${Math.round(sim * 100)}%，重复任务可能被判“不重复计奖”。`,
            timestamp: now
          });
          notifications.push({
            key: `${rootSessionId}:DUPLICATE_PROMPT`,
            level: "warn",
            title: "Pirten 重复派发提醒",
            body: `新窗口「${state.sessions[rootSessionId].title}」与已有窗口题目高度雷同。`
          });
          break;
        }
      }
    }
  }

  const session = state.sessions[rootSessionId];
  setSessionMapping(state, rawKey, rootSessionId, opts.providerId);
  session.lastActivityAt = now;
  // 4. 处理同一会话此前尚未收到 onResponse 就被客户端中断并发起新请求的情况
  for (const [reqId, flight] of Object.entries(state.inFlightRequests)) {
    if (flight.rawKey === rawKey && flight.provider === opts.providerId) {
      session.interruptedCalls += 1;
      if (session.subagents[rawKey]) session.subagents[rawKey].interruptedCalls = (session.subagents[rawKey].interruptedCalls || 0) + 1;
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
      delete state.inFlightRequests[reqId];
    }
  }

  // 请求开始时登记尝试，供交接预警使用。
  session.totalCalls += 1;
  session.inFlightCount += 1;

  if (isSubagentRequest) {
    session.subagentCalls += 1;
    const prevSub = session.subagents[rawKey];
    session.subagents[rawKey] = {
      id: rawKey,
      shortId: rawKey.slice(-8),
      title: prevSub?.title && prevSub.title !== "未命名会话"
        ? prevSub.title
        : sanitizeWindowTitle(parsed.firstHumanPrompt || "内部子代理任务"),
      calls: (prevSub?.calls ?? 0) + 1,
      firstSeenAt: prevSub?.firstSeenAt ?? now,
      lastSeenAt: now,
      manualMerged: Boolean(manualParentId),
      parentId: manualParentId || detectSubagentCharacteristics(parsed, body, ctx).explicitParentId || prevSub?.parentId || rootSessionId,
      retryOrErrorCalls: prevSub?.retryOrErrorCalls || 0,
      interruptedCalls: prevSub?.interruptedCalls || 0,
      userTurns: parsed.humanUserTurns, conservativeRounds: parsed.historyConservativeRounds,
      strictTurns: parsed.historyStrictTurns, toolCallCount: parsed.toolCallItems,
      inputTokens: Math.max(prevSub?.inputTokens || 0, parsed.estimatedInputTokens),
      outputTokensTotal: prevSub?.outputTokensTotal || 0
    };
  } else {
    session.mainCalls += 1;
    session.lastRequestShape = {
      protocol: Array.isArray(body.messages) ? "chat" : "responses",
      items: parsed.totalItems,
      rawUserItems: parsed.rawUserItems,
      userMessages: parsed.humanUserTurns,
      assistantItems: parsed.assistantMessages,
      toolCalls: parsed.toolCallItems,
      toolOutputs: parsed.toolOutputItems,
      incremental: parsed.isIncremental
    };
    if (!parsed.isIncremental && parsed.firstHumanPrompt) {
      session.title = sanitizeWindowTitle(parsed.firstHumanPrompt);
      session.kind = classifySessionKind(parsed.firstHumanPrompt);
      session.isHandoffContinuation = isHandoffContinuationPrompt(parsed.firstHumanPrompt);
    }
    // 提取真实任务与最近真实指令，供卡片区分同项目/多代 HANDOFF 会话
    if (isTaskUserPrompt(parsed.latestHumanPrompt)) {
      session.lastUserPrompt = buildRedactedSummary(parsed.latestHumanPrompt, 120);
    }
    if (!session.originPrompt && isTaskUserPrompt(parsed.firstHumanPrompt)) {
      session.originPrompt = buildRedactedSummary(parsed.firstHumanPrompt, 120);
    }
    if (!session.projectPath && parsed.fullScannableText) {
      const cwdMatch = /<cwd>([^<>\r\n]{3,300})<\/cwd>/i.exec(parsed.fullScannableText.slice(0, 20000));
      if (cwdMatch) session.projectPath = cwdMatch[1].trim().replace(/[\\/]+$/, "");
    }
    if (session.isHandoffContinuation && Array.isArray(session.alerts)) {
      const hasDup = session.alerts.some(a => a && a.code === "DUPLICATE_PROMPT");
      if (hasDup) session.alerts = session.alerts.filter(a => !(a && a.code === "DUPLICATE_PROMPT"));
    }

    if (parsed.compactionEvidence) {
      const structured = parsed.compactionEvidence === "structured";
      const alert = {
        code: structured ? "COMPACTION_OBSERVED" : "COMPACTION_REQUESTED",
        level: "warn",
        title: structured ? "检测到压缩条目" : "检测到压缩指令",
        message: structured
          ? "客户端提交了结构化 compaction 条目，请核对客户端的压缩操作。"
          : "用户输入包含独立的 /compact 指令，请核对客户端操作。",
        timestamp: now
      };
      if (addAlertOnce(session, alert)) {
        notifications.push({ key: `${rootSessionId}:${alert.code}`, level: "warn", title: alert.title, body: alert.message });
      }
    }

    // 完整请求重新校准当前可见历史，增量请求在已知历史上累计。
    if (!parsed.isIncremental) {
      session.incrementalBase = null;
      session.userTurns = parsed.humanUserTurns;
      session.conservativeRounds = parsed.historyConservativeRounds;
      session.strictTurns = parsed.historyStrictTurns;
      session.toolCallCount = parsed.toolCallItems;
      session.countSource = session.mixedProviderHistory ? "unverified" : "request_history";
    } else {
      if (session.incrementalBase?.responseId !== body.previous_response_id) {
        session.incrementalBase = {
          responseId: body.previous_response_id,
          userTurns: session.userTurns,
          conservativeRounds: session.conservativeRounds,
          strictTurns: session.strictTurns,
          toolCallCount: session.toolCallCount
        };
      }
      const base = session.incrementalBase;
      session.userTurns = base.userTurns + parsed.humanUserTurns;
      session.conservativeRounds = base.conservativeRounds + parsed.historyConservativeRounds;
      session.strictTurns = base.strictTurns + parsed.historyStrictTurns;
      session.toolCallCount = base.toolCallCount + parsed.toolCallItems;
    }

    // 校准或更新输入上下文 Token
    if (session.lastActualInputTokens > 0 && session.lastCalibratedEstimate > 0) {
      const delta = Math.max(0, parsed.estimatedInputTokens - session.lastCalibratedEstimate);
      session.inputTokens = Math.max(session.inputTokens, session.lastActualInputTokens + delta);
      session.tokenSource = "calibrated";
    } else {
      session.inputTokens = Math.max(session.inputTokens, parsed.estimatedInputTokens);
    }
  }

  // 6. 检测会话中途切换模型（规则 3）或混入 codex-auto-review（规则 4）
  if (relevance.isAutoReview) {
    addAlertOnce(session, {
      code: "AUTO_REVIEW_DETECTED",
      level: "danger",
      title: "会话混入 codex-auto-review 请求",
      message: "请在 ~/.codex/config.toml 顶层设置 approvals_reviewer = \"user\"。",
      timestamp: now
    });
  } else if (
    relevance.route.bareModel &&
    !relevance.route.bareModel.includes(opts.targetModel)
  ) {
    const added = addAlertOnce(session, {
      code: "MODEL_SWITCH",
      level: "danger",
      dedupeKey: relevance.route.rawModel,
      title: "会话中途切换了非目标模型",
      message: `检测到模型「${relevance.route.rawModel}」（目标模型为 ${opts.targetModel}），请核对会话路由。`,
      timestamp: now
    });
    if (added) {
      notifications.push({
        key: `${rootSessionId}:MODEL_SWITCH:${relevance.route.rawModel}`,
        level: "danger",
        title: "Pirten 路由变化提醒",
        body: `窗口「${session.title}」请求了模型 ${relevance.route.rawModel}！`
      });
    }
  }

  // 7. 内存扫描明文密钥格式（规则 5：只记脱敏告警类型，绝不存密钥原文）
  const secretKinds = scanForPlaintextSecrets(parsed.fullScannableText);
  for (const kind of secretKinds) {
    const added = addAlertOnce(session, {
      code: "SECRET_DETECTED",
      level: "danger",
      dedupeKey: kind,
      title: `疑似混入明文凭证：${kind}`,
      message: `在第 ${session.totalCalls} 次调用的上下文中检测到疑似真实「${kind}」格式特征（插件未保存原文），请核查 .env / 日志并及时轮换密钥。`,
      timestamp: now
    });
    if (added) {
      notifications.push({
        key: `${rootSessionId}:SECRET_DETECTED:${kind}`,
        level: "danger",
        title: `Pirten 安全告警：疑似泄露 ${kind}`,
        body: `窗口「${session.title}」第 ${session.totalCalls} 次请求疑似包含明文 ${kind}！`
      });
    }
  }

  // 8. 记录在途请求句柄，供 onResponse 关联
  const requestId = `req_${now}_${Math.random().toString(36).slice(2, 8)}`;
  state.inFlightRequests[requestId] = {
    requestId,
    rootSessionId,
    provider: opts.providerId,
    rawKey,
    isSubagent: isSubagentRequest,
    startedAt: now,
    estimatedInputTokens: parsed.estimatedInputTokens,
    mainSequence: session.mainCalls,
    historyConservativeRounds: parsed.isIncremental ? session.conservativeRounds : parsed.historyConservativeRounds,
    historyStrictTurns: parsed.isIncremental ? session.strictTurns : parsed.historyStrictTurns,
    historyToolCalls: parsed.isIncremental ? session.toolCallCount : parsed.toolCallItems
  };

  // 9. 检查是否触发 56 轮 / 67 次建议交接预警或 80 轮 / 88 次紧急红线通知
  collectThresholdNotifications(session, opts, now, notifications);

  return {
    tracked: true,
    requestId,
    rootSessionId,
    isSubagentRequest,
    notifications
  };
}

/**
 * 处理网关 onResponse 事件（校准真实 usage.input_tokens、完成当轮回复计数、识别 503 异常）
 */
export function recordGatewayResponse(
  state,
  reply = {},
  ctx = {},
  rawOptions = {},
  now = Date.now(),
  explicitRequestId = null
) {
  const opts = normalizeOptions(rawOptions);
  const notifications = [];

  // 匹配对应的在途请求
  let flight = explicitRequestId ? state.inFlightRequests[explicitRequestId] : null;
  if (explicitRequestId && !flight) return { tracked: false, notifications };
  if (!flight) {
    const explicitKey = extractExplicitSessionKey({}, ctx);
    if (!explicitKey) return { tracked: false, notifications };
    const matching = Object.values(state.inFlightRequests)
      .filter((f) => f.rawKey === explicitKey)
      .sort((a, b) => b.startedAt - a.startedAt);
    flight = matching[0] ?? null;
  }

  if (!flight) {
    return { tracked: false, notifications };
  }

  delete state.inFlightRequests[flight.requestId];
  const session = state.sessions[flight.rootSessionId];
  if (!session) {
    return { tracked: false, notifications };
  }

  state.updatedAt = now;
  session.lastActivityAt = now;
  session.inFlightCount = Math.max(0, session.inFlightCount - 1);

  const parsedReply = parseResponsePayload(reply, ctx);
  if (!parsedReply.isError) {
    const resObj = reply?.response ?? reply ?? {};
    let assistantRaw = "";
    if (Array.isArray(resObj.output)) {
      for (const item of resObj.output) {
        if (!item || UNFINISHED_STATUSES.has(item.status)) continue;
        if (item.type === "message" || item.role === "assistant") {
          const t = extractContentText(item.content).trim();
          if (t) assistantRaw = t;
        }
      }
    } else if (Array.isArray(resObj.choices) && resObj.choices[0]?.message) {
      assistantRaw = extractContentText(resObj.choices[0].message.content).trim();
    }
    if (assistantRaw) session.lastProgress = buildRedactedSummary(assistantRaw, 140);
  }

  if (parsedReply.isError) {
    session.retryOrErrorCalls += 1;
    if (flight.isSubagent && session.subagents[flight.rawKey]) session.subagents[flight.rawKey].retryOrErrorCalls = (session.subagents[flight.rawKey].retryOrErrorCalls || 0) + 1;
    if (parsedReply.is503) {
      addAlertOnce(session, {
        code: "UPSTREAM_503",
        level: "info",
        dedupeKey: `503_${session.retryOrErrorCalls}`,
        title: "上游返回 503（已计入请求尝试）",
        message: `已发生 ${session.retryOrErrorCalls} 次异常/503 调用，请注意预留收尾余量。`,
        timestamp: now
      });
    }
    collectThresholdNotifications(session, opts, now, notifications);
    return { tracked: true, rootSessionId: session.id, notifications };
  }

  session.outputTokensTotal += parsedReply.actualOutputTokens;

  if (!flight.isSubagent && flight.mainSequence === session.mainCalls) {
    // 主会话真实 Token 校准
    if (parsedReply.actualInputTokens > 0) {
      session.lastActualInputTokens = parsedReply.actualInputTokens;
      session.lastCalibratedEstimate = flight.estimatedInputTokens;
      session.inputTokens = Math.max(session.inputTokens, parsedReply.actualInputTokens);
      session.tokenSource = "actual";
    }

    // 加上刚刚成功完成的这一轮模型生成
    session.conservativeRounds = Math.max(
      session.conservativeRounds,
      flight.historyConservativeRounds + parsedReply.emittedConservativeRound
    );
    session.strictTurns = Math.max(
      session.strictTurns,
      flight.historyStrictTurns + parsedReply.emittedStrictTurns
    );
    session.toolCallCount = Math.max(
      session.toolCallCount,
      flight.historyToolCalls + parsedReply.emittedToolCalls
    );
    session.lastEndedWithToolCall = parsedReply.endedWithToolCall;
  }
  if (flight.isSubagent && session.subagents[flight.rawKey]) {
    const sub = session.subagents[flight.rawKey];
    sub.conservativeRounds = flight.historyConservativeRounds + parsedReply.emittedConservativeRound;
    sub.strictTurns = flight.historyStrictTurns + parsedReply.emittedStrictTurns;
    sub.toolCallCount = flight.historyToolCalls + parsedReply.emittedToolCalls;
    sub.outputTokensTotal = (sub.outputTokensTotal || 0) + parsedReply.actualOutputTokens;
    sub.inputTokens = Math.max(sub.inputTokens || 0, parsedReply.actualInputTokens);
  }

  collectThresholdNotifications(session, opts, now, notifications);

  return {
    tracked: true,
    rootSessionId: session.id,
    notifications
  };
}

function collectThresholdNotifications(session, opts, now, notifications) {
  const evalResult = evaluateSessionStatus(session, opts, now);

  if (evalResult.isDangerLimit && !session.notifiedKeys.includes("LIMIT_DANGER")) {
    session.notifiedKeys.push("LIMIT_DANGER");
    notifications.push({
      key: `${session.id}:LIMIT_DANGER`,
      level: "danger",
      title: `🔴 Pirten 交接提醒：接近 ${opts.maxCalls} 次/${Math.round(opts.maxTokens / 1000)}K 参考上限`,
      body: `窗口「${session.title}」当前 ${evalResult.handoffReasons.join("，")}，请立即停止新任务并写 HANDOFF.md！`
    });
  } else if (evalResult.isWarnHandoff && !session.notifiedKeys.includes("HANDOFF_WARN")) {
    session.notifiedKeys.push("HANDOFF_WARN");
    notifications.push({
      key: `${session.id}:HANDOFF_WARN`,
      level: "warn",
      title: "🟡 Pirten 交接预警：已达到配置的提醒线",
      body: `窗口「${session.title}」已达 ${evalResult.handoffReasons.join("，")}，可点击监控台一键复制 HANDOFF.md 收尾指令。`
    });
  }
}

function transferPendingRequests(state, from, to, shouldMove) {
  for (const flight of Object.values(state.inFlightRequests)) {
    if (flight.rootSessionId !== from.id || !shouldMove(flight)) continue;
    flight.rootSessionId = to.id;
    flight.isSubagent = flight.rawKey !== (to.clientSessionId || to.id);
    if (!flight.isSubagent) flight.mainSequence = to.mainCalls;
    from.inFlightCount = Math.max(0, from.inFlightCount - 1);
    to.inFlightCount++;
  }
}

/**
 * 应用来自前端 magpie.options 的用户管理操作（归档、清空历史、手动拆分/归并子代理）
 */
export function applyUserOptionMutations(state, rawOptions = {}, now = Date.now()) {
  const opts = normalizeOptions(rawOptions);
  const monitoredProviders = new Set(opts.monitorProviders);

  // 1. 按时间戳清空历史
  if (opts.clearBeforeTimestamp > 0) {
    for (const [id, session] of Object.entries(state.sessions)) {
      if (monitoredProviders.has(session.provider) && session.lastActivityAt <= opts.clearBeforeTimestamp && session.inFlightCount === 0) {
        delete state.sessions[id];
      }
    }
    for (const [rawId, rootId] of Object.entries(state.rawToRoot)) {
      if (!state.sessions[rootId]) {
        delete state.rawToRoot[rawId];
      }
    }
    state.globalAlerts = state.globalAlerts.filter((a) => !monitoredProviders.has(a.provider) || a.timestamp > opts.clearBeforeTimestamp);
  }

  // 2. 同步归档标记
  const archivedSet = new Set(opts.archivedSessions);
  for (const session of Object.values(state.sessions)) {
    if (monitoredProviders.has(session.provider)) session.archived = archivedSet.has(session.id);
  }

  // 拆分一个子代理时，其下级代理与在途请求一起转移。
  for (const childId of opts.splitSessionIds) {
    let parentId = "";
    let parent = null;
    let operationProvider = "";
    for (const provider of monitoredProviders) {
      const candidateId = sessionRootForProvider(state, childId, provider);
      const candidate = state.sessions[candidateId];
      if (!candidate || candidateId === childId || !candidate.subagents?.[childId]) continue;
      parentId = candidateId;
      parent = candidate;
      operationProvider = provider;
      break;
    }
    const childInfo = parent?.subagents?.[childId];
    if (!parent || !childInfo) continue;
    const branch = new Set([childId]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const sub of Object.values(parent.subagents)) {
        if (!branch.has(sub.id) && branch.has(sub.parentId)) { branch.add(sub.id); expanded = true; }
      }
    }
    const promotedId = ownSessionId(state, childId, operationProvider);
    const promoted = createSessionRecord(promotedId, {
      firstHumanPrompt: childInfo.title,
      humanUserTurns: childInfo.userTurns || 0,
      historyConservativeRounds: childInfo.conservativeRounds || 0,
      historyStrictTurns: childInfo.strictTurns || 0,
      toolCallItems: childInfo.toolCallCount || 0,
      estimatedInputTokens: childInfo.inputTokens || 0,
      totalItems: 0, estimatedChars: 0
    }, { provider: parent.provider, bareModel: parent.primaryModel }, childInfo.firstSeenAt || now, false);
    promoted.countSource = childInfo.conservativeRounds === undefined ? "unverified" : "request_history";
    promoted.clientSessionId = childId;
    promoted.mainCalls = childInfo.calls;
    promoted.archived = archivedSet.has(childId);
    promoted.lastActivityAt = childInfo.lastSeenAt;
    for (const id of branch) {
      const sub = parent.subagents[id];
      promoted.totalCalls += sub.calls;
      promoted.retryOrErrorCalls += sub.retryOrErrorCalls || 0;
      promoted.interruptedCalls += sub.interruptedCalls || 0;
      promoted.outputTokensTotal += sub.outputTokensTotal || 0;
      if (id !== childId) { promoted.subagents[id] = sub; promoted.subagentCalls += sub.calls; }
      setSessionMapping(state, id, promotedId, operationProvider);
      delete parent.subagents[id];
    }
    parent.totalCalls = Math.max(parent.mainCalls, parent.totalCalls - promoted.totalCalls);
    parent.subagentCalls = Math.max(0, parent.subagentCalls - promoted.totalCalls);
    parent.retryOrErrorCalls = Math.max(0, parent.retryOrErrorCalls - promoted.retryOrErrorCalls);
    parent.interruptedCalls = Math.max(0, parent.interruptedCalls - promoted.interruptedCalls);
    parent.outputTokensTotal = Math.max(0, parent.outputTokensTotal - promoted.outputTokensTotal);
    state.sessions[promotedId] = promoted;
    transferPendingRequests(state, parent, promoted, flight => branch.has(flight.rawKey));
  }

  for (const [childId, targetParentId] of Object.entries(opts.mergeSessionMap)) {
    const child = state.sessions[childId];
    const parent = state.sessions[targetParentId];
    if (!child || !parent || childId === targetParentId || opts.splitSessionIds.includes(childId) ||
      child.provider !== parent.provider || !monitoredProviders.has(parent.provider)) continue;
    parent.subagentCalls += child.totalCalls;
    parent.totalCalls += child.totalCalls;
    parent.retryOrErrorCalls += child.retryOrErrorCalls;
    parent.interruptedCalls += child.interruptedCalls;
    parent.outputTokensTotal += child.outputTokensTotal;
    const descendants = Object.values(child.subagents || {});
    const total = key => descendants.reduce((sum, sub) => sum + (sub[key] || 0), 0);
    const childKey = child.clientSessionId || childId;
    parent.subagents[childKey] = {
      id: childKey, shortId: child.shortId, title: child.title,
      parentId: targetParentId, calls: child.mainCalls,
      firstSeenAt: child.createdAt, lastSeenAt: child.lastActivityAt,
      manualMerged: true, userTurns: child.userTurns,
      conservativeRounds: child.conservativeRounds, strictTurns: child.strictTurns,
      toolCallCount: child.toolCallCount, inputTokens: child.inputTokens,
      retryOrErrorCalls: Math.max(0, child.retryOrErrorCalls - total("retryOrErrorCalls")),
      interruptedCalls: Math.max(0, child.interruptedCalls - total("interruptedCalls")),
      outputTokensTotal: Math.max(0, child.outputTokensTotal - total("outputTokensTotal"))
    };
    for (const sub of descendants) {
      parent.subagents[sub.id] = { ...sub, parentId: sub.parentId || childKey };
      setSessionMapping(state, sub.id, targetParentId, parent.provider);
    }
    setSessionMapping(state, childKey, targetParentId, parent.provider);
    transferPendingRequests(state, child, parent, () => true);
    delete state.sessions[childId];
  }

  state.updatedAt = now;
}

/**
 * 构建供前端 UI 面板（侧边栏主页面 + pirten 供应商卡片）渲染的只读视图模型
 */
export function buildDashboardViewModel(state, rawOptions = {}, now = Date.now()) {
  const opts = normalizeOptions(rawOptions);
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayStartMs = startOfToday.getTime();

  const allSessions = Object.values(state.sessions || {})
    .map((session) => {
      // 续接窗口（含兜底续接模板、剥信封后的首句或标题）统一豁免重复题目告警，并清掉历史遗留误报
      const effectiveHandoff = Boolean(session.isHandoffContinuation || isHandoffContinuationPrompt(session.title));
      if (effectiveHandoff) {
        session.isHandoffContinuation = true;
        if (Array.isArray(session.alerts) && session.alerts.some(a => a && a.code === "DUPLICATE_PROMPT")) {
          session.alerts = session.alerts.filter(a => !(a && a.code === "DUPLICATE_PROMPT"));
        }
      }
      const status = evaluateSessionStatus(session, opts, now);
      return {
        id: session.id,
        shortId: session.shortId,
        clientSessionId: session.clientSessionId || session.id,
        title: session.title,
        projectPath: session.projectPath || "",
        projectName: session.projectPath
          ? String(session.projectPath).split(/[\\/]+/).filter(Boolean).pop() || ""
          : "",
        originPrompt: session.originPrompt ? buildRedactedSummary(session.originPrompt, 120) : "",
        lastUserPrompt: session.lastUserPrompt ? buildRedactedSummary(session.lastUserPrompt, 120) : "",
        lastProgress: session.lastProgress ? buildRedactedSummary(session.lastProgress, 140) : "",
        kind: session.kind || classifySessionKind(session.title),
        countSource: session.countSource || "unverified",
        mixedProviderHistory: Boolean(session.mixedProviderHistory),
        createdAt: session.createdAt,
        lastActivityAt: session.lastActivityAt,
        provider: session.provider,
        routeSource: session.routeSource || "legacy",
        primaryModel: session.primaryModel,
        isHandoffContinuation: effectiveHandoff,
        mainCalls: session.mainCalls,
        subagentCalls: session.subagentCalls,
        totalCalls: session.totalCalls,
        retryOrErrorCalls: session.retryOrErrorCalls,
        interruptedCalls: session.interruptedCalls,
        inFlightCount: session.inFlightCount,
        userTurns: session.userTurns,
        conservativeRounds: session.conservativeRounds,
        strictTurns: session.strictTurns,
        toolCallCount: session.toolCallCount,
        inputTokens: session.inputTokens,
        tokenSource: session.tokenSource,
        outputTokensTotal: session.outputTokensTotal,
        subagents: Object.values(session.subagents || {}).sort((a, b) => b.lastSeenAt - a.lastSeenAt),
        alerts: session.alerts.slice().sort((a, b) => b.timestamp - a.timestamp),
        archived: Boolean(session.archived),
        status
      };
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const monitoredProviders = new Set(opts.monitorProviders);
  const scopedSessions = allSessions.filter(s => monitoredProviders.has(s.provider));
  const conversations = scopedSessions.filter(s => s.kind !== "background_memory");
  const todaySessions = conversations.filter(s => s.createdAt >= todayStartMs || s.lastActivityAt >= todayStartMs);
  const todayReady = todaySessions.filter(s => s.status.meetsLocalThreshold).length;
  const activeSessions = conversations.filter(s => !s.archived);
  const backgroundSessions = scopedSessions.filter(s => s.kind === "background_memory" && !s.archived);
  const archivedSessions = scopedSessions.filter(s => s.archived);
  const rescueSessions = activeSessions.filter(s => s.status.needsFollowUp);
  const alertSessionsCount = activeSessions.filter(s => s.status.isWarnHandoff || s.status.hasRisk).length;

  return {
    generatedAt: now,
    options: {
      providerId: opts.providerId,
      monitorProviders: opts.monitorProviders.slice(),
      targetModel: opts.targetModel,
      warnCalls: opts.warnCalls,
      dangerCalls: opts.dangerCalls,
      maxCalls: opts.maxCalls,
      warnTurns: opts.warnTurns,
      dangerTurns: opts.dangerTurns,
      maxTurns: opts.maxTurns,
      minUserTurns: opts.minUserTurns,
      minQualifyRounds: opts.minQualifyRounds,
      warnTokens: opts.warnTokens,
      dangerTokens: opts.dangerTokens,
      maxTokens: opts.maxTokens,
      idleRescueMinutes: opts.idleRescueMinutes,
      desktopNotifications: opts.desktopNotifications,
      notificationSound: opts.notificationSound,
      autoMergeSubagents: opts.autoMergeSubagents,
      autoHandoffMode: opts.autoHandoffMode,
      autoHandoffProjects: opts.autoHandoffProjects.slice(),
      autoHandoffDisabledSessions: opts.autoHandoffDisabledSessions.slice(),
      autoHandoffCodexPath: opts.autoHandoffCodexPath,
      autoHandoffOrcaPath: opts.autoHandoffOrcaPath,
      pirtenRedactionEnabled: opts.pirtenRedactionEnabled,
      redactProviders: opts.redactProviders.slice()
    },
    sessions: allSessions,
    allGlobalAlerts: state.globalAlerts || [],
    globalAlerts: (state.globalAlerts || []).filter(a => monitoredProviders.has(a.provider)).sort((a, b) => b.timestamp - a.timestamp),
    redaction: (() => {
      const r = normalizeRedactionState(state.redaction);
      const dayKey = localDayKey(now);
      if (r.todayKey !== dayKey) {
        r.todayCheckedRequests = 0;
        r.todayRedactedRequests = 0;
      }
      return {
        enabled: opts.pirtenRedactionEnabled !== false,
        providers: opts.redactProviders.slice(),
        checkedRequests: r.checkedRequests,
        redactedRequests: r.redactedRequests,
        redactedEntries: r.redactedEntries,
        todayCheckedRequests: r.todayCheckedRequests,
        todayRedactedRequests: r.todayRedactedRequests,
        lastCheckedAt: r.lastCheckedAt,
        lastRedactedAt: r.lastRedactedAt,
        lastTotal: r.lastTotal,
        lastCounts: r.lastCounts,
        lastProvider: r.lastProvider
      };
    })(),
    summary: {
      todayTotal: todaySessions.length,
      todayReady,
      runningCount: activeSessions.filter(s => s.status.isRunning).length,
      backgroundCount: backgroundSessions.length,
      rescueCount: rescueSessions.length,
      alertCount: alertSessionsCount,
      activeCount: activeSessions.length,
      archivedCount: archivedSessions.length
    },
    activeSessions,
    backgroundSessions,
    archivedSessions
  };
}
