import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectHandoffFile, validateHandoffText } from "./handoff-file.mjs";
import { stopDesktopThreadTurn, sendDesktopNudgePrompt, probeDesktopThreadIdle, preflightDesktopNudge } from "./desktop-stop.mjs";

const CLIENT_NAME = "magpie-pirten-monitor";
const DESKTOP_ORIGINATOR = "codex_work_desktop";
const CLIENT_VERSION = "1.0.0";
const REQUEST_TIMEOUT_MS = 45_000;
const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDOFF_WRITE_PROMPT = "当前会话已达到建议交接条件（70 轮 / 70 次调用预警线或 220K tokens 上下文阈值，满足任一即可）。请立即停止开启新的重构或扩展任务，将手头正在进行的最小改动收尾到可编译/可定位状态，并在项目根目录创建或覆盖写入 `HANDOFF.md`，必须完整包含以下 5 节（严禁写入任何真实 API Key、Token 或私钥）：\n\n" +
  "1. **当前总目标与验收标准**（一句话说明最终要做成什么、怎么算通过）\n" +
  "2. **已完成改动清单**（精确列出改过的文件路径、关键函数/符号与改动要点）\n" +
  "3. **已运行验证与真实结果**（已执行的命令、通过项、当前仍存在的失败点与原样报错摘要）\n" +
  "4. **未完成事项与下一步第一条指令**（按顺序写明新会话接手后立刻要做的 1~3 步）\n" +
  "5. **关键约束与已排雷结论**（明确不能碰的边界、已经试过但行不通的方案）\n\n" +
  "写完 `HANDOFF.md` 后请立即停下并告知我开新会话续接，不要再继续执行后续步骤。";
const HANDOFF_RESUME_PROMPT = "请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后，直接从「下一步」继续完成剩余任务。仅执行原任务授权范围内的工作，遇到需要用户确认的操作请停下说明。";
const MAX_HANDOFF_TURN_MS = 8 * 60_000;
// 催写只用于让原会话把当前进展写进 HANDOFF.md 并停下：
// 连续 180 秒没有任何进展（没有新请求且 HANDOFF.md 未更新）才判定卡死并停止；
// 只要模型仍在持续进展就允许继续等待，但总时长不超过 8 分钟，且催写增量请求数受预算封顶。
const MAX_NUDGE_IDLE_MS = 180_000;
const MAX_NUDGE_ACTIVE_MS = 8 * 60_000;
// 催写期间允许新增的最大模型请求次数：防止模型收到催写后继续干杂活，把已到预警线（70 次）的会话一路烧到 100 次硬上限。
// 默认在 12 次以内按「100 次硬上限 - 当前已用次数 - 2 次余量」动态收紧。
const MAX_NUDGE_REQUESTS = 12;

export function computeMaxNudgeRequests(totalCalls, maxCalls = 100, cap = MAX_NUDGE_REQUESTS) {
  const remaining = Math.max(0, (Number(maxCalls) || 100) - (Number(totalCalls) || 0));
  return Math.max(2, Math.min(Number(cap) || MAX_NUDGE_REQUESTS, remaining - 2));
}

function isHandoffCancelRequested(request) {
  try { return fs.existsSync(path.join(path.dirname(request.statusFile), "cancel.flag")); } catch { return false; }
}

function createHandoffCanceledError() {
  const error = new Error("用户已终止交接");
  error.code = "AUTO_HANDOFF_CANCELED";
  return error;
}

// 只读统计某个会话自 sinceMs 以来在 Magpie 网关留下的请求条数（用于催写请求增量封顶，绝不修改任何文件）。
export function countSessionUsageRequests(threadId, sinceMs, usageFile = "") {
  try {
    const file = usageFile || path.join(process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), ".config", "magpie"), "usage.jsonl");
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size === 0) return 0;
    const readBytes = Math.min(st.size, 1_200_000);
    const fd = fs.openSync(file, "r");
    let text = "";
    try {
      const buf = Buffer.alloc(readBytes);
      const n = fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
      text = buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    let count = 0;
    for (const line of text.split("\n")) {
      if (!line.includes(threadId)) continue;
      try {
        const obj = JSON.parse(line);
        const sid = String(obj.session || "");
        if (sid !== threadId && !(threadId.length >= 32 && sid.startsWith(threadId))) continue;
        const t = Date.parse(obj.t || "");
        if (Number.isFinite(t) && t >= sinceMs - 2000) count += 1;
      } catch { /* 半行或非 JSON 忽略 */ }
    }
    return count;
  } catch {
    return 0;
  }
}

// 带请求增量封顶的催写等待：超时或新增模型请求超预算时立即打断催写 turn，不让它继续烧请求。
async function waitNudgeWithBudget(client, threadId, turnId, timeoutMs, budgetCheck, onBudgetExceeded) {
  const deadline = Date.now() + timeoutMs;
  const waitPromise = client.waitForTurn(threadId, turnId).then(v => ({ done: true, v }), e => ({ done: true, err: e }));
  while (Date.now() < deadline) {
    const slice = await Promise.race([
      waitPromise,
      new Promise(resolve => setTimeout(() => resolve({ done: false }), 1500))
    ]);
    if (slice.done) {
      if (slice.err) throw slice.err;
      return slice.v;
    }
    let exceeded = false;
    try { exceeded = Boolean(budgetCheck?.()); } catch { exceeded = false; }
    if (exceeded) {
      try { await client.request("turn/interrupt", { threadId, turnId }, 8_000); } catch { /* 尽力打断 */ }
      try { await Promise.race([waitPromise, new Promise(r => setTimeout(r, 2500))]); } catch { /* 忽略 */ }
      if (onBudgetExceeded) onBudgetExceeded();
      throw new Error("催写期间新增模型请求超过安全上限仍未写好 HANDOFF.md，已中断催写");
    }
  }
  try { await client.request("turn/interrupt", { threadId, turnId }, 8_000); } catch { /* 尽力打断 */ }
  await Promise.race([waitPromise, new Promise(r => setTimeout(r, 2000))]);
  throw new Error("原会话催写超时");
}
const ORCA_BUSY_RE = /^(?:working|running|busy|starting|thinking|responding|generating|streaming)$/i;

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temp, file);
}

function cleanError(error) {
  return String(error?.message || error || "unknown").replace(/[\r\n]+/g, " ").slice(0, 300);
}

function samePath(left, right) {
  const a = path.resolve(String(left || ""));
  const b = path.resolve(String(right || ""));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function normalizeDesktopHandoffRequest(raw = {}) {
  const project = typeof raw.project === "string" && path.isAbsolute(raw.project) ? path.resolve(raw.project) : "";
  const codexPath = typeof raw.codexPath === "string" && path.isAbsolute(raw.codexPath) ? path.resolve(raw.codexPath) : "";
  const statusFile = typeof raw.statusFile === "string" && path.isAbsolute(raw.statusFile) ? path.resolve(raw.statusFile) : "";
  const oldThreadId = typeof raw.oldThreadId === "string" ? raw.oldThreadId.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
  const nudgePrompt = typeof raw.nudgePrompt === "string" ? raw.nudgePrompt : HANDOFF_WRITE_PROMPT;
  const sandbox = typeof raw.sandbox === "string" ? raw.sandbox : "";
  const effort = typeof raw.effort === "string" ? raw.effort : "";
  if (!project || !codexPath || !statusFile) throw new Error("invalid-desktop-request-path");
  if (!UUID_RE.test(oldThreadId)) throw new Error("原会话 ID 无效，无法发送催写指令");
  if (!fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) throw new Error("invalid-project");
  if (!fs.statSync(codexPath, { throwIfNoEntry: false })?.isFile()) throw new Error("cli-missing");
  if (!/^[A-Za-z0-9_.:/-]+$/.test(model)) throw new Error("unsupported-model");
  if (!VALID_SANDBOXES.has(sandbox) || raw.approval !== "never") throw new Error("interactive-approval-requires-terminal");
  if (!prompt || prompt.length > 4000 || /[\0]/.test(prompt)) throw new Error("invalid-prompt");
  if (!nudgePrompt || nudgePrompt.length > 4000 || /[\0]/.test(nudgePrompt)) throw new Error("invalid-nudge-prompt");
  if (effort && !/^[a-z-]+$/.test(effort)) throw new Error("unsupported-effort");
  return {
    project, codexPath, statusFile, oldThreadId, model, prompt, nudgePrompt, sandbox, effort,
    approval: "never",
    modelProvider: typeof raw.modelProvider === "string" && /^[A-Za-z0-9_.-]+$/.test(raw.modelProvider)
      ? raw.modelProvider : "magpie",
    openDesktop: raw.openDesktop === true,
    nudgeFirst: raw.nudgeFirst !== false,
    resumeFromExistingHandoff: Boolean(raw.resumeFromExistingHandoff),
    codexHome: typeof raw.codexHome === "string" ? raw.codexHome.trim() : "",
    sessionTitle: typeof raw.sessionTitle === "string" ? raw.sessionTitle.slice(0, 160) : "",
    totalCalls: Number(raw.totalCalls) || 0,
    maxCalls: Math.min(100, Math.max(1, Number(raw.maxCalls) || 100))
  };
}

function prepareLocalFallback(request, reason) {
  const fallbackReason = String(reason || "会话变红直接打断交接").replace(/\s+/g, " ").slice(0, 200);
  // 用户明确禁止插件自造“兜底续接提示词”（如“继续处理…优先响应我最后提出的要求…”/“请立即接手…”）去自动开新会话。
  // 未产出合规 HANDOFF.md 时宁可明确失败停在原会话，也不注入插件模板污染新会话（旧兜底上下文实现已停用）。
  throw new Error(`已禁用插件兜底续接提示词，未自动新建会话（${fallbackReason}）`);
}

function createAppServerClient(child) {
  let buffer = "";
  let nextId = 1;
  let closed = false;
  let stderr = "";
  const pending = new Map();
  const completedTurns = new Map();
  const waiters = new Set();

  function rejectAll(error) {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    for (const waiter of waiters) waiter.reject(error);
    waiters.clear();
  }

  function turnKey(threadId, turnId) {
    return `${threadId || "*"}\0${turnId || "*"}`;
  }

  function onMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.method) {
      if (message.id !== undefined) {
        // 自动后端不支持隐藏的交互确认；明确返回错误，不让服务端永久等待。
        if (!closed && child.stdin.writable) {
          child.stdin.write(`${JSON.stringify({
            jsonrpc: "2.0", id: message.id,
            error: { code: -32601, message: "Interactive app-server requests require the terminal backend" }
          })}\n`, () => {});
        }
        return;
      }
      if (message.method === "turn/completed") {
        const params = message.params || {};
        const threadId = typeof params.threadId === "string" ? params.threadId : "";
        const turnId = typeof params.turn?.id === "string" ? params.turn.id : "";
        completedTurns.set(turnKey(threadId, turnId), params);
        for (const waiter of [...waiters]) {
          if ((waiter.threadId === threadId || !waiter.threadId) && (waiter.turnId === turnId || !waiter.turnId)) {
            waiters.delete(waiter);
            waiter.resolve(params);
          }
        }
      }
      return;
    }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.error) item.reject(new Error(message.error.message || "app-server-request-failed"));
    else item.resolve(message.result);
  }

  child.stdout.on("data", chunk => {
    buffer += chunk.toString("utf8");
    if (buffer.length > 16 * 1024 * 1024) {
      const error = new Error("app-server-response-buffer-exceeded");
      closed = true;
      rejectAll(error);
      child.kill();
      return;
    }
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try { onMessage(JSON.parse(line)); } catch { /* 忽略非 JSON 日志行 */ }
    }
  });
  child.stderr.on("data", chunk => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4000);
  });
  child.once("error", error => {
    closed = true;
    rejectAll(error);
  });
  child.once("close", code => {
    closed = true;
    rejectAll(new Error(code === 0 ? "app-server-closed" : `app-server-exited-${code}:${stderr.slice(-300)}`));
  });

  function request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (closed) return Promise.reject(new Error("app-server-closed"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`app-server-timeout:${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, error => {
        if (!error) return;
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      });
    });
  }

  function notify(method, params) {
    if (!closed) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  function waitForTurn(threadId, turnId) {
    const target = turnKey(threadId, turnId);
    const existing = completedTurns.get(target);
    if (existing) return Promise.resolve(existing);
    for (const [key, value] of completedTurns) {
      const separator = key.indexOf("\0");
      const savedThreadId = key.slice(0, separator);
      const savedTurnId = key.slice(separator + 1);
      if ((!threadId || savedThreadId === threadId) && (!turnId || savedTurnId === turnId)) {
        return Promise.resolve(value);
      }
    }
    if (closed) return Promise.reject(new Error("app-server-closed"));
    return new Promise((resolve, reject) => waiters.add({ threadId, turnId, resolve, reject }));
  }

  return { request, notify, waitForTurn };
}

export function buildContinuationThreadName(oldThreadId, project, now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const proj = path.basename(String(project || "")).replace(/[^\w\u4e00-\u9fa5-]/g, "").slice(0, 14) || "项目";
  const tail = String(oldThreadId || "").replace(/[^a-zA-Z0-9]/g, "").slice(-4);
  return `续接·${proj}·${hm}·接${tail}`.slice(0, 60);
}

/**
 * 从原会话标题里提炼续接会话名：剥掉 Markdown/前导标点后再判断是否只是 HANDOFF 续接模板句，
 * 模板标题（如 "`阅读 HANDOFF.md 继续执行`"、"：`阅读 HANDOFF.md 继续执行`"）返回空串，交给 buildContinuationThreadName。
 */
export function continuationThreadNameFromTitle(sessionTitle = "") {
  let cleaned = String(sessionTitle || "").trim();
  for (let i = 0; i < 3; i++) {
    const before = cleaned;
    cleaned = cleaned
      .replace(/^(?:\*\*|\*|__|`|#+\s*)+/, "")
      .replace(/^[\s:：,，。、;；·|]+/, "")
      .replace(/(?:\*\*|\*|__|`)+$/, "")
      .trim();
    if (cleaned === before) break;
  }
  if (!cleaned || cleaned === "未命名会话") return "";
  if (/^(?:请)?(?:先)?(?:完整)?(?:阅读|读一下|读取|查看|参考)[^\n。]{0,24}?HANDOFF\.md/i.test(cleaned)) return "";
  if (/^当前会话已达到建议交接条件/.test(cleaned)) return "";
  if (/^请立即接手原会话未完成的任务/.test(cleaned)) return "";
  return cleaned.slice(0, 30);
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(String(text || ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/**
 * Codex 桌面端把用户的项目归属存在本地状态里（thread-project-assignments），
 * 其 projectId 可能是旧版 legacy id，需要再通过 app-server-project-id-by-legacy-project-id-by-host 映射到 app-server 的 project id。
 */
export function resolveDesktopProjectAssignmentInfo(threadId, assignments, legacyToAppByHost) {
  const empty = { legacyProjectId: "", serverProjectId: "" };
  if (!threadId || !assignments || typeof assignments !== "object") return empty;
  const entry = assignments[threadId];
  const raw = typeof entry === "string" ? entry : entry?.projectId;
  if (typeof raw !== "string" || !raw.trim()) return empty;
  const candidate = raw.trim();
  const mappings = legacyToAppByHost && typeof legacyToAppByHost === "object" ? Object.values(legacyToAppByHost) : [];
  // 桌面端归属里存的通常是 legacy（本地项目）ID，需要映射成 app-server 的 projectId。
  for (const mapping of mappings) {
    if (mapping && typeof mapping === "object" && typeof mapping[candidate] === "string" && mapping[candidate].trim()) {
      return { legacyProjectId: candidate, serverProjectId: mapping[candidate].trim() };
    }
  }
  // 少数版本可能已经直接把 app-server projectId 写进归属，这里反向映射回桌面侧边栏用的 legacy ID。
  for (const mapping of mappings) {
    if (!mapping || typeof mapping !== "object") continue;
    for (const [legacy, server] of Object.entries(mapping)) {
      if (typeof server === "string" && server.trim() === candidate && legacy.trim()) {
        return { legacyProjectId: legacy.trim(), serverProjectId: candidate };
      }
    }
  }
  return { legacyProjectId: candidate, serverProjectId: candidate };
}

export function resolveDesktopProjectAssignment(threadId, assignments, legacyToAppByHost) {
  return resolveDesktopProjectAssignmentInfo(threadId, assignments, legacyToAppByHost).serverProjectId;
}

function resolveCodexHomeDir(codexHome = "") {
  return typeof codexHome === "string" && path.isAbsolute(codexHome)
    ? codexHome
    : (process.env.CODEX_HOME && path.isAbsolute(process.env.CODEX_HOME) ? process.env.CODEX_HOME : path.join(os.homedir(), ".codex"));
}

async function readDesktopSettingsRows(codexHome) {
  const sqliteFile = path.join(codexHome, ".codex-global-state.sqlite");
  if (!fs.statSync(sqliteFile, { throwIfNoEntry: false })?.isFile()) return null;
  const sql = "SELECT key, value FROM settings WHERE scope = 'global' AND key IN ('thread-project-assignments', 'app-server-project-id-by-legacy-project-id-by-host')";
  let db = null;
  try {
    let rows;
    if (typeof Bun !== "undefined") {
      const { Database } = await import("bun:sqlite");
      db = new Database(sqliteFile, { readonly: true });
      rows = db.prepare(sql).all();
    } else {
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(sqliteFile, { readOnly: true });
      rows = db.prepare(sql).all();
    }
    const result = {};
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row && typeof row.key === "string") result[row.key] = row.value;
    }
    return result;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* 忽略关闭失败 */ }
  }
}

async function readDesktopProjectSettings(codexHome) {
  const home = resolveCodexHomeDir(codexHome);
  try {
    const rows = await readDesktopSettingsRows(home);
    if (rows) {
      return {
        assignments: parseJsonObject(rows["thread-project-assignments"]) || {},
        legacyMap: parseJsonObject(rows["app-server-project-id-by-legacy-project-id-by-host"]) || {}
      };
    }
  } catch { /* SQLite 不可用或正被占用时继续尝试旧版 JSON */ }
  try {
    const jsonFile = path.join(home, ".codex-global-state.json");
    if (fs.statSync(jsonFile, { throwIfNoEntry: false })?.isFile()) {
      const state = parseJsonObject(fs.readFileSync(jsonFile, "utf8")) || {};
      return {
        assignments: parseJsonObject(state["thread-project-assignments"]) || {},
        legacyMap: parseJsonObject(state["app-server-project-id-by-legacy-project-id-by-host"]) || {}
      };
    }
  } catch { /* 忽略旧版 JSON 读取失败 */ }
  return { assignments: {}, legacyMap: {} };
}

// 只读解析原会话在 Codex 桌面里的项目归属（同时返回桌面本地 legacy ID 与 app-server projectId）；不修改任何桌面状态文件。
export async function readDesktopThreadProject(threadId, codexHome = "") {
  if (!threadId) return { legacyProjectId: "", serverProjectId: "" };
  try {
    const state = await readDesktopProjectSettings(codexHome);
    return resolveDesktopProjectAssignmentInfo(threadId, state.assignments, state.legacyMap);
  } catch {
    return { legacyProjectId: "", serverProjectId: "" };
  }
}

export async function readDesktopThreadProjectId(threadId, codexHome = "") {
  return (await readDesktopThreadProject(threadId, codexHome)).serverProjectId;
}

// 依据原会话归属或 legacy→app-server 映射，找出要写回桌面端归属表的本地 legacy 项目 ID。
export async function resolveDesktopLegacyProjectId(threadId, serverProjectId, codexHome = "") {
  const pid = typeof serverProjectId === "string" ? serverProjectId.trim() : "";
  if (!pid) return "";
  try {
    const state = await readDesktopProjectSettings(codexHome);
    const info = resolveDesktopProjectAssignmentInfo(threadId, state.assignments, state.legacyMap);
    if (info.legacyProjectId && info.serverProjectId === pid) return info.legacyProjectId;
    for (const mapping of Object.values(state.legacyMap || {})) {
      if (!mapping || typeof mapping !== "object") continue;
      for (const [legacy, server] of Object.entries(mapping)) {
        if (typeof server === "string" && server.trim() === pid && legacy.trim()) return legacy.trim();
      }
    }
  } catch { /* 归属解析失败时返回空，不阻断交接 */ }
  return "";
}

/**
 * Codex 桌面端侧边栏按 .codex-global-state.sqlite 里的 thread-project-assignments 分组，而不是只看 thread/start 的 projectId。
 * 外部临时 app-server 新建的续接会话若不写这条归属，会出现在「未分组」而不是原会话所在项目（同目录多项目时尤其明显）。
 * 这里在保留其它字段的前提下，原子地补充新会话的本地项目归属，并把它从 projectless 列表移除。
 */
export async function writeDesktopThreadProjectAssignment(threadId, legacyProjectId, codexHome = "") {
  const tid = typeof threadId === "string" ? threadId.trim() : "";
  const legacy = typeof legacyProjectId === "string" ? legacyProjectId.trim() : "";
  if (!tid || !legacy) return false;
  const home = resolveCodexHomeDir(codexHome);
  const sqliteFile = path.join(home, ".codex-global-state.sqlite");
  if (!fs.statSync(sqliteFile, { throwIfNoEntry: false })?.isFile()) return false;
  let db = null;
  let inTransaction = false;
  try {
    const getValue = (key) => {
      const row = typeof Bun !== "undefined"
        ? db.query("SELECT value FROM settings WHERE scope = 'global' AND key = ?").get(key)
        : db.prepare("SELECT value FROM settings WHERE scope = 'global' AND key = ?").get(key);
      return row?.value;
    };
    const setValue = (key, value) => {
      const text = JSON.stringify(value);
      if (typeof Bun !== "undefined") {
        db.query("INSERT INTO settings (scope, key, value) VALUES ('global', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value").run(key, text);
      } else {
        db.prepare("INSERT INTO settings (scope, key, value) VALUES ('global', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value").run(key, text);
      }
    };
    const readJson = (key, fallback) => {
      const raw = getValue(key);
      if (raw === undefined || raw === null) return fallback;
      const parsed = JSON.parse(String(raw));
      return parsed === null || parsed === undefined ? fallback : parsed;
    };
    if (typeof Bun !== "undefined") {
      const { Database } = await import("bun:sqlite");
      db = new Database(sqliteFile);
      db.exec("PRAGMA busy_timeout = 5000");
    } else {
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(sqliteFile);
      db.exec("PRAGMA busy_timeout = 5000");
    }
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    const assignments = readJson("thread-project-assignments", {});
    if (!assignments || typeof assignments !== "object" || Array.isArray(assignments)) throw new Error("invalid-thread-project-assignments");
    assignments[tid] = { projectKind: "local", projectId: legacy };
    setValue("thread-project-assignments", assignments);

    const hostIds = readJson("thread-project-membership-host-ids", {});
    if (hostIds && typeof hostIds === "object" && !Array.isArray(hostIds)) {
      hostIds[tid] = "local";
      setValue("thread-project-membership-host-ids", hostIds);
    }

    const projectless = readJson("projectless-thread-ids", null);
    if (Array.isArray(projectless) && projectless.includes(tid)) {
      setValue("projectless-thread-ids", projectless.filter(id => id !== tid));
    }
    db.exec("COMMIT");
    inTransaction = false;
    return true;
  } catch {
    if (db && inTransaction) { try { db.exec("ROLLBACK"); } catch { /* 忽略回滚失败 */ } }
    return false;
  } finally {
    try { db?.close(); } catch { /* 忽略关闭失败 */ }
  }
}

export async function matchingProjectId(client, project, oldThreadId, dependencies = {}) {
  if (!project) return "";
  let projectsCache = null;
  const loadProjects = async () => {
    if (projectsCache) return projectsCache;
    try {
      const result = await client.request("project/list", { limit: 100 });
      projectsCache = Array.isArray(result?.data) ? result.data : [];
    } catch {
      projectsCache = [];
    }
    return projectsCache;
  };
  if (oldThreadId && !dependencies.spawnImpl) {
    // 优先继承原会话在 Codex 桌面端侧边栏里的真实项目归属：同根目录可能挂着多个项目（例如 F:\Noval 下多本小说），
    // 此时 thread/read.projectId 往往为空且 project/list 有多个同根匹配，必须查桌面本地状态找到原会话所属项目。
    try {
      const readDesktop = typeof dependencies.readDesktopProjectId === "function"
        ? dependencies.readDesktopProjectId
        : readDesktopThreadProjectId;
      const desktopId = await readDesktop(oldThreadId, dependencies.codexHome || "");
      if (typeof desktopId === "string" && desktopId.trim()) {
        const pid = desktopId.trim();
        const projects = await loadProjects();
        if (projects.length === 0 || projects.some(item => item?.id === pid)) return pid;
      }
    } catch { /* 桌面状态不可读则继续走协议字段与同根目录匹配 */ }
    // 其次继承原会话自身的 app-server projectId（新版本 Codex 可能直接返回）。
    try {
      const readRes = await client.request("thread/read", { threadId: oldThreadId, includeTurns: false }, 8000);
      const pid = readRes?.thread?.projectId || readRes?.projectId || "";
      if (typeof pid === "string" && pid.trim()) return pid.trim();
    } catch { /* 原会话读取失败则回退 project/list 匹配 */ }
  }
  const matches = (await loadProjects()).filter(item =>
    Array.isArray(item?.roots) && item.roots.some(root => samePath(root?.path, project))
  );
  return matches.length === 1 && typeof matches[0].id === "string" ? matches[0].id : "";
}

export function openCodexDesktopThread(threadId, spawnImpl = spawn) {
  if (process.platform !== "win32" || !UUID_RE.test(String(threadId || ""))) return false;
  try {
    // UWP AppX 包（OpenAI.Codex）通过系统 Shell 激活器打开 codex:// 协议最可靠（rundll32 在 HKCU 无 command 键时易静默失败）。
    const child = spawnImpl("explorer.exe", [`codex://threads/${threadId}`], {
      stdio: "ignore", windowsHide: true, shell: false, detached: false
    });
    child.once("error", () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function turnStatusOf(completed) {
  return completed?.turn?.status || "completed";
}

async function waitWithTimeout(promise, ms, message) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runDesktopHandoff(rawRequest, dependencies = {}) {
  const request = normalizeDesktopHandoffRequest(rawRequest);
  const spawnImpl = dependencies.spawnImpl || spawn;
  const openThread = dependencies.openThread || openCodexDesktopThread;
  const now = dependencies.now || (() => Date.now());
  const handoffFile = path.join(request.project, "HANDOFF.md");
  const maxTurnMs = dependencies.maxTurnMs || MAX_HANDOFF_TURN_MS;
  const nudgeIdleTimeoutMs = dependencies.nudgeIdleTimeoutMs || dependencies.nudgeMaxTurnMs || MAX_NUDGE_IDLE_MS;
  const nudgeTotalMs = dependencies.nudgeMaxActiveMs || Math.max(Number(nudgeIdleTimeoutMs) || MAX_NUDGE_IDLE_MS, MAX_NUDGE_ACTIVE_MS);
  const maxNudgeRequests = Number(dependencies.maxNudgeRequests || 0) > 0 ? Number(dependencies.maxNudgeRequests) : computeMaxNudgeRequests(request.totalCalls, request.maxCalls);
  const waitNow = dependencies.waitNow || (() => Date.now());
  const waitSleep = dependencies.waitSleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
  const pollIntervalMs = Math.max(10, Number(dependencies.pollIntervalMs ?? 2_000));
  const countRequests = dependencies.countSessionRequests || ((tid, since) => countSessionUsageRequests(tid, since));
  // 线上通过桌面 App 原生「停止」按钮真正打断当前回合；单测注入 mock spawnImpl 时绝不触碰真实桌面。
  const stopViaUia = dependencies.stopDesktopThread || ((tid) => {
    if (dependencies.spawnImpl) return Promise.resolve({ stopped: true, lastState: "test-skip-uia", attempts: 0 });
    return stopDesktopThreadTurn(tid, { openThread: (t) => openCodexDesktopThread(t, spawnImpl) });
  });
  // 线上通过桌面 App 原生输入框把 70/70/220K 催写原文真实发送到原会话（用户在原会话聊天里可见）；
  // 单测必须显式注入 nudgeViaDesktopUi mock，绝不触碰真实桌面 App。
  const sendNudgeViaUi = dependencies.nudgeViaDesktopUi || ((tid, prompt) => {
    if (dependencies.spawnImpl) {
      return Promise.resolve({ ok: false, code: "missing-test-nudge-mock", reason: "单测需显式注入 nudgeViaDesktopUi" });
    }
    return sendDesktopNudgePrompt(tid, prompt, { openThread: (t) => openCodexDesktopThread(t, spawnImpl), skipPreStop: true });
  });
  const probeIdle = async () => {
    if (dependencies.probeDesktopIdle) return dependencies.probeDesktopIdle();
    if (dependencies.spawnImpl) return { state: "running" };
    return probeDesktopThreadIdle();
  };
  const preflightViaUi = dependencies.preflightDesktopNudge || ((tid) => {
    if (dependencies.spawnImpl) return Promise.resolve({ ok: true, state: "test-skip-preflight" });
    return preflightDesktopNudge(tid, { openThread: (t) => openCodexDesktopThread(t, spawnImpl) });
  });

  let newThreadId = "";
  let nudgeTurnId = "";
  let resumeTurnId = "";
  let nudgeSent = false;
  let child;
  let usedFallback = false;
  let reusedExistingHandoff = false;
  let desktopProjectAssigned = false;
  let nudgeFailureNote = "";
  let contextFile = "";
  let resumePrompt = request.prompt;
  let stage = "init";
  const currentHandoffMode = () => usedFallback ? "fallback" : reusedExistingHandoff ? "reused-handoff" : "nudged";
  const writeStatus = (status, extra = {}) => {
    atomicWriteJson(request.statusFile, {
      status, stage, oldThreadId: request.oldThreadId, nudgeSent, nudgeMethod: nudgeSent ? "desktop-uia-input" : "",
      threadCreated: Boolean(newThreadId), threadId: newThreadId || "", nudgeTurnId, resumeTurnId,
      at: now(), ...extra
    });
  };

  const throwIfCanceled = () => {
    if (isHandoffCancelRequested(request)) throw createHandoffCanceledError();
  };

  try {
    writeStatus("starting");
    throwIfCanceled();
    const baseline = inspectHandoffFile(handoffFile);

    // 停止原会话的副作用极大且不可撤销：只有在确认「后续确实有指令要发/要新建会话」时才允许执行。
    const stopOriginalOrThrow = async () => {
      // 第零阶段：确保原会话当前没有正在运行的回合（UIA 原生停止按钮；本来就空闲则不点击任何按钮直接确认）。
      // 若未能确认停止，绝不继续催写、绝不新建聊天，直接失败退出。
      stage = "interrupt";
      throwIfCanceled();
      let uiaRes = null;
      try { uiaRes = await stopViaUia(request.oldThreadId); } catch (e) { uiaRes = { stopped: false, reason: cleanError(e) }; }
      if (!uiaRes?.stopped) {
        throw new Error(`原会话未能通过桌面原生停止按钮确认停止（${uiaRes?.lastState || uiaRes?.reason || "未知状态"}），已拒绝新建聊天`);
      }
      throwIfCanceled();
      writeStatus("starting", { originalStopped: true, lastState: uiaRes.lastState || "idle" });
    };

    // 第一阶段：优先向原会话真实发送 70/70/220K 催写提示词，等模型在原会话写好 5 节 HANDOFF.md 并停下。
    if (request.resumeFromExistingHandoff) {
      stage = "resume-check";
      const after = inspectHandoffFile(handoffFile);
      const check = after.readable ? validateHandoffText(after.text) : { ok: false };
      if (check.ok && (!request.handoffHash || after.hash === request.handoffHash)) {
        // 复用已写好的 HANDOFF.md 的情况下才停止原会话并继续新建续接会话
        await stopOriginalOrThrow();
        reusedExistingHandoff = true;
        contextFile = handoffFile;
        resumePrompt = request.prompt;
        writeStatus("handoff-validated", { handoffHash: after.hash, handoffMode: "reused-handoff", originalStopped: true });
      } else {
        // 兜底续接提示词已禁用，且 HANDOFF.md 不合规：没有任何可续接内容。
        // 在动原会话之前直接失败，绝不先停掉用户正在跑的对话。
        throw new Error("断点恢复时未找到合规的 HANDOFF.md，已禁用插件兜底续接提示词，未自动新建会话（未打断原会话、未发送任何指令）");
      }
    } else if (request.nudgeFirst !== false) {
      // 催写前置检查（只读）：确认桌面窗口/输入框可用且没有被用户草稿占用，再决定是否停止原会话。
      // 草稿占用等发不出去的情况必须在这里失败退出，绝不先停掉用户的对话。
      stage = "preflight";
      throwIfCanceled();
      let preflight = null;
      try { preflight = await preflightViaUi(request.oldThreadId); }
      catch (e) { preflight = { ok: false, code: "preflight-exception", reason: cleanError(e) }; }
      if (!preflight?.ok) {
        const hint = preflight?.code === "draft-occupied" ? "；清空原会话输入框草稿后可点「允许重试」" : "";
        throw new Error(`催写前检查未通过（${preflight?.code || "preflight-failed"}），未打断原会话、未发送任何指令，也未创建新会话${preflight?.reason ? "：" + preflight.reason : ""}${hint}`);
      }
      await stopOriginalOrThrow();

      stage = "nudge";
      throwIfCanceled();
      writeStatus("starting", { stage: "nudge-sending", originalStopped: true });
      let nudgeRes = null;
      try { nudgeRes = await sendNudgeViaUi(request.oldThreadId, request.nudgePrompt); }
      catch (e) { nudgeRes = { ok: false, code: "exception", reason: cleanError(e) }; }

      if (isHandoffCancelRequested(request)) {
        if (nudgeRes?.ok) {
          try { await stopViaUia(request.oldThreadId); } catch { /* 尽力停止原会话 */ }
        }
        throw createHandoffCanceledError();
      }
      if (!nudgeRes?.ok) {
        // 催写消息根本没有真实发进原会话（如用户输入框有草稿、发送未确认）——绝不新建聊天！
        throw new Error(`催写未能真实发送进桌面原会话（${nudgeRes?.code || "send-failed"}），未创建新会话${nudgeRes?.reason ? "：" + nudgeRes.reason : ""}`);
      }
      nudgeSent = true;
      const nudgeStartMs = waitNow();
      nudgeTurnId = `ui-${nudgeStartMs}`;
      writeStatus("starting", { stage: "nudge-waiting", handoffMode: "nudge-sent", originalStopped: true });

      let handoffOk = false;
      let lastReason = `催写等待超时（${Math.round(Number(nudgeTotalMs) / 1000)} 秒内未写出完整 HANDOFF.md）`;
      let idleWithoutFileStreak = 0;
      let handoffReadySince = 0;
      // 进展感知：只要模型还在产生新请求或更新 HANDOFF.md 就续期；连续 nudgeIdleTimeoutMs 无进展才判卡死；
      // 总等待不超过 nudgeTotalMs，并始终受催写增量请求预算封顶。
      let lastProgressAt = nudgeStartMs;
      let lastRequestCount = 0;
      let lastHandoffSig = baseline.readable ? `${baseline.hash}:${baseline.mtimeMs}` : "";
      const nudgeCutoff = nudgeStartMs + Number(nudgeTotalMs);
      while (true) {
        const loopNow = waitNow();
        if (loopNow >= nudgeCutoff) {
          lastReason = `催写等待超时（超过 ${Math.round(Number(nudgeTotalMs) / 1000)} 秒仍未写出完整 HANDOFF.md）`;
          break;
        }
        if (loopNow - lastProgressAt >= Number(nudgeIdleTimeoutMs)) {
          lastReason = `催写等待无进展超时（连续 ${Math.round(Number(nudgeIdleTimeoutMs) / 1000)} 秒没有新请求且未更新 HANDOFF.md）`;
          break;
        }
        await waitSleep(pollIntervalMs);
        if (isHandoffCancelRequested(request)) {
          try { await stopViaUia(request.oldThreadId); } catch { /* 尽力停止原会话 */ }
          throw createHandoffCanceledError();
        }
        const after = inspectHandoffFile(handoffFile);
        const changed = after.readable && (!baseline.readable || after.hash !== baseline.hash || after.mtimeMs > baseline.mtimeMs + 1);
        if (after.readable) {
          const sig = `${after.hash}:${after.mtimeMs}`;
          if (sig !== lastHandoffSig) { lastHandoffSig = sig; lastProgressAt = waitNow(); }
        }
        const p = await probeIdle();
        const idleState = p?.state || "unknown";
        const isIdle = idleState === "idle" || idleState === "no-window";
        if (changed) {
          const check = validateHandoffText(after.text);
          if (!check.ok && check.reason === "sensitive-credentials") {
            throw new Error("新生成的 HANDOFF.md 疑似含敏感凭据，已拒绝新建会话");
          }
          if (check.ok) {
            if (isIdle) {
              handoffOk = true;
              break;
            }
            // 文件已写好但模型还在输出收尾语：最多再给 20 秒自然停下，仍未停则点原生停止确认
            if (!handoffReadySince) handoffReadySince = waitNow();
            if (waitNow() - handoffReadySince >= 20_000) {
              const s = await stopViaUia(request.oldThreadId);
              if (!s?.stopped) throw new Error("HANDOFF.md 已写好但原会话未能确认停止，拒绝新建聊天");
              handoffOk = true;
              break;
            }
            continue;
          }
          lastReason = `新生成的 HANDOFF.md 缺少 ${check.missing?.length || 0} 个必需小节`;
        } else {
          lastReason = "原会话已停止但未写出更新的 HANDOFF.md（可能触发上游报错或直接回复了文字）";
        }
        // 模型已经停下（说明催写回合已结束），但 HANDOFF 未写好或缺小节：连续 2 次确认空闲后收敛，不干等超时
        if (isIdle && waitNow() - nudgeStartMs >= Math.min(5_000, pollIntervalMs * 3)) {
          idleWithoutFileStreak += 1;
          if (idleWithoutFileStreak >= 2) break;
        } else {
          idleWithoutFileStreak = 0;
        }
        const delta = countRequests(request.oldThreadId, nudgeStartMs);
        if (delta > lastRequestCount) {
          lastRequestCount = delta;
          lastProgressAt = waitNow();
        }
        if (delta > maxNudgeRequests) {
          lastReason = `催写新增请求次数超过安全上限（${delta} > ${maxNudgeRequests}）`;
          break;
        }
      }

      if (handoffOk) {
        throwIfCanceled();
        // 交接新会话前再次确认原会话确实停住（铁律：不能新旧会话同时改同一项目）
        const finalStop = await stopViaUia(request.oldThreadId);
        if (!finalStop?.stopped) throw new Error("催写完成后原会话未确认停止，拒绝新建聊天");
        throwIfCanceled();
        const after = inspectHandoffFile(handoffFile);
        contextFile = handoffFile;
        resumePrompt = request.prompt;
        writeStatus("starting", { stage: "handoff-validated", handoffMode: "nudged", handoffHash: after.hash, originalStopped: true });
      } else {
        // 注意：走到这里催写消息【已经确认真实发进原会话】（nudgeSent === true），只是模型没写全 HANDOFF。
        // 必须先确认原会话已停，再用本地最新记录兜底续接，并如实标记 fallback（绝不冒充 nudged 成功）。
        if (isHandoffCancelRequested(request)) {
          try { await stopViaUia(request.oldThreadId); } catch { /* 尽力停止原会话 */ }
          throw createHandoffCanceledError();
        }
        const stopAfter = await stopViaUia(request.oldThreadId);
        if (!stopAfter?.stopped) throw new Error(`催写未完成且原会话未能确认停止（${lastReason}），拒绝新建聊天`);
        throwIfCanceled();
        nudgeFailureNote = lastReason;
        usedFallback = true;
        const fallback = prepareLocalFallback(request, `已向原会话发送交接催写但未完整产出 HANDOFF.md（${lastReason}），已停住原会话并用最新对话记录续接`);
        contextFile = fallback.contextFile;
        resumePrompt = fallback.prompt;
        writeStatus("starting", { stage: "handoff-fallback", handoffMode: "fallback", contextFile, nudgeError: lastReason, originalStopped: true });
      }
    } else {
      // 显式关闭催写（仅限手动/配置指定）或累计催写达到上限：
      // 兜底续接提示词已禁用，没有任何可发送/可续接的内容 —— 绝不先停止原会话，直接明确失败。
      stage = "preflight";
      throw new Error("已禁用插件兜底续接提示词，未自动新建会话（本次未启用催写，未打断原会话、未发送任何指令；请手动处理该会话）");
    }

    // 第二阶段：此时原会话已停、交接上下文已就绪，才启动临时 app-server 创建新会话。
    // 临时 app-server 只操作新会话（绝不 thread/resume 原会话，从根上避免 active writer 冲突）。
    throwIfCanceled();
    stage = "resume";
    child = spawnImpl(request.codexPath, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false, detached: false
    });
    const client = createAppServerClient(child);
    await client.request("initialize", {
      clientInfo: { name: DESKTOP_ORIGINATOR, title: "Codex Desktop", version: CLIENT_VERSION },
      capabilities: { experimentalApi: true }
    });
    client.notify("initialized", {});

    const projectId = await matchingProjectId(client, request.project, request.oldThreadId, {
      ...dependencies,
      codexHome: request.codexHome || dependencies.codexHome || ""
    });
    const threadParams = {
      cwd: request.project,
      model: request.model,
      approvalPolicy: request.approval,
      sandbox: request.sandbox,
      originator: DESKTOP_ORIGINATOR
    };
    if (projectId) threadParams.projectId = projectId;
    throwIfCanceled();
    const started = await client.request("thread/start", threadParams);
    newThreadId = typeof started?.thread?.id === "string" ? started.thread.id : "";
    if (!newThreadId) throw new Error("新会话创建后未返回会话 ID");
    // thread/start 的 projectId 只写进会话库 threads.project_id；Codex 桌面侧边栏按本地 global-state 的 thread-project-assignments 分组。
    // 外部临时 app-server 创建的新会话必须同步写回这个本地归属，否则同目录多项目时会被显示在「未分组」而不是原会话所在项目。
    if (projectId && newThreadId) {
      const home = request.codexHome || dependencies.codexHome || "";
      try {
        const resolveLegacy = dependencies.resolveDesktopLegacyId || (dependencies.spawnImpl ? null : resolveDesktopLegacyProjectId);
        const legacyProjectId = resolveLegacy ? await resolveLegacy(request.oldThreadId, projectId, home) : "";
        const writeAssignment = dependencies.writeDesktopProjectAssignment || (dependencies.spawnImpl ? null : writeDesktopThreadProjectAssignment);
        if (legacyProjectId && writeAssignment) {
          desktopProjectAssigned = Boolean(await writeAssignment(newThreadId, legacyProjectId, home));
        }
      } catch { /* 本地归属写入失败不阻断新会话，thread/start 已带 app-server projectId */ }
    }
    writeStatus("thread-created", { handoffMode: currentHandoffMode(), originalStopped: true, desktopProjectAssigned, ...(nudgeFailureNote ? { nudgeError: nudgeFailureNote } : {}) });

    const resumeParams = {
      threadId: newThreadId,
      input: [{ type: "text", text: resumePrompt, text_elements: [] }]
    };
    if (request.effort) resumeParams.effort = request.effort;
    const resumeStarted = await client.request("turn/start", resumeParams);
    resumeTurnId = typeof resumeStarted?.turn?.id === "string" ? resumeStarted.turn.id : "";
    writeStatus("started", { handoffMode: currentHandoffMode(), turnStatus: "inProgress", contextFile, originalStopped: true });

    // 必须等新会话首轮真正执行完再关闭临时 app-server，避免掐死首轮留空会话
    let turnStatus = "completed";
    try {
      const completed = await waitWithTimeout(
        client.waitForTurn(newThreadId, resumeTurnId), maxTurnMs, "新会话首轮响应超时"
      );
      turnStatus = turnStatusOf(completed);
    } catch (waitError) {
      if (!/新会话首轮响应超时/.test(String(waitError?.message || ""))) throw waitError;
      turnStatus = "timeout";
    }
    const finalStatus = turnStatus === "completed" ? "completed" : "turn-ended";
    if (!dependencies.spawnImpl && newThreadId) {
      try {
        const customTitle = continuationThreadNameFromTitle(request.sessionTitle);
        const name = customTitle || buildContinuationThreadName(request.oldThreadId, request.project);
        await client.request("thread/name/set", { threadId: newThreadId, name }, 5000).catch(() => null);
      } catch { /* 命名失败不影响交接 */ }
    }
    try { child.stdin.end(); } catch { /* 已关闭 */ }
    await new Promise(r => setTimeout(r, 200));
    try { child.kill(); } catch { /* 已退出 */ }
    writeStatus(finalStatus, {
      originalStopped: true,
      desktopOpenRequested: request.openDesktop ? openThread(newThreadId) : false,
      handoffMode: currentHandoffMode(),
      turnStatus,
      contextFile,
      desktopProjectAssigned,
      ...(nudgeFailureNote ? { nudgeError: nudgeFailureNote } : {})
    });
    return {
      ok: true,
      oldThreadId: request.oldThreadId, threadId: newThreadId,
      turnId: resumeTurnId, status: finalStatus, turnStatus,
      handoffMode: currentHandoffMode(), originalStopped: true, nudgeSent: nudgeSent === true,
      desktopProjectAssigned,
      ...(nudgeFailureNote ? { nudgeError: nudgeFailureNote } : {})
    };
  } catch (error) {
    const canceled = error?.code === "AUTO_HANDOFF_CANCELED" || (!newThreadId && isHandoffCancelRequested(request));
    writeStatus(canceled ? "canceled" : (newThreadId ? "uncertain" : "failed"), {
      error: canceled ? "用户已终止交接" : cleanError(error),
      ...(canceled ? { canceled: true } : {})
    });
    return {
      ok: false, oldThreadId: request.oldThreadId, threadId: newThreadId, turnId: resumeTurnId,
      uncertain: Boolean(newThreadId), canceled, error: canceled ? "用户已终止交接" : cleanError(error),
      nudgeSent, handoffMode: currentHandoffMode()
    };
  } finally {
    try { child?.stdin?.end(); } catch { /* 已关闭 */ }
    try { child?.kill(); } catch { /* 已退出 */ }
  }
}

export function normalizeOrcaHandoffRequest(raw = {}) {
  const project = typeof raw.project === "string" && path.isAbsolute(raw.project) ? path.resolve(raw.project) : "";
  const orcaPath = typeof raw.orcaPath === "string" && path.isAbsolute(raw.orcaPath) ? path.resolve(raw.orcaPath) : "";
  const statusFile = typeof raw.statusFile === "string" && path.isAbsolute(raw.statusFile) ? path.resolve(raw.statusFile) : "";
  const oldThreadId = typeof raw.oldThreadId === "string" ? raw.oldThreadId.trim() : "";
  const orcaSessionId = typeof raw.orcaSessionId === "string" ? raw.orcaSessionId.trim() : "";
  const modality = raw.modality === "terminal" ? "terminal" : "chat";
  const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
  const nudgePrompt = typeof raw.nudgePrompt === "string" ? raw.nudgePrompt : HANDOFF_WRITE_PROMPT;
  if (!project || !orcaPath || !statusFile) throw new Error("invalid-orca-request-path");
  if (!UUID_RE.test(oldThreadId)) throw new Error("原会话 ID 无效，无法发送催写指令");
  if (!raw.resumeFromExistingHandoff && !UUID_RE.test(orcaSessionId)) throw new Error("Orca 原会话 ID 无效，无法发送催写指令");
  if (!fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) throw new Error("invalid-project");
  if (!fs.statSync(orcaPath, { throwIfNoEntry: false })?.isFile()) throw new Error("orca-cli-missing");
  if (!prompt || prompt.length > 4000 || /[\0]/.test(prompt)) throw new Error("invalid-prompt");
  if (!nudgePrompt || nudgePrompt.length > 4000 || /[\0]/.test(nudgePrompt)) throw new Error("invalid-nudge-prompt");
  return {
    backend: "orca", modality, project, orcaPath, statusFile, oldThreadId, orcaSessionId, prompt, nudgePrompt,
    orcaTargetSurface: raw.orcaTargetSurface === "chat" || raw.orcaTargetSurface === "terminal" ? raw.orcaTargetSurface : "",
    nudgeFirst: raw.nudgeFirst !== false,
    resumeFromExistingHandoff: Boolean(raw.resumeFromExistingHandoff),
    codexHome: typeof raw.codexHome === "string" ? raw.codexHome.trim() : "",
    sessionTitle: typeof raw.sessionTitle === "string" ? raw.sessionTitle.slice(0, 160) : "",
    totalCalls: Number(raw.totalCalls) || 0,
    maxCalls: Math.min(100, Math.max(1, Number(raw.maxCalls) || 100))
  };
}

function parseOrcaJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { /* 尝试截取首个完整 JSON 块 */ }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try { return JSON.parse(trimmed.slice(first, last + 1)); } catch { /* 非法输出 */ }
  }
  return null;
}

function runOrcaProcess(executable, args, options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = options.timeoutMs || 60_000;
  return new Promise(resolve => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    let child;
    const finish = payload => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, ...payload });
    };
    try {
      child = spawnImpl(executable, args, {
        stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false, detached: false
      });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: "", error, timedOut: false });
      return;
    }
    // 强制终止整个进程树（orca.exe 只是壳，真正阻塞的是子进程 orca-runtime.exe；仅 child.kill() 杀不掉它，管道不关闭会导致 close 永不触发）。
    const killTree = () => {
      const pid = Number(child?.pid || 0);
      try { child?.kill?.(); } catch { /* 已退出 */ }
      if (pid > 0 && process.platform === "win32") {
        try {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, shell: false });
          killer.once("error", () => {});
          killer.unref?.();
        } catch { /* 忽略 */ }
      }
    };
    // 不调用 timer.unref()：在 Bun 运行时下 unref 定时器与挂起的子进程组合可能导致超时回调不触发、worker 无限挂起。
    timer = setTimeout(() => {
      killTree();
      finish({ code: -1, timedOut: true, error: new Error("orca-cli-timeout") });
    }, timeoutMs);
    // exit 后若孙进程仍持有 stdout/stderr 句柄，close 事件会一直不来：exit 后 1500ms 兜底结束本次读取。
    child.once("exit", code => {
      setTimeout(() => {
        finish({ code: typeof code === "number" ? code : -1, timedOut: false });
      }, 1500).unref?.();
    });
    child.stdout?.on("data", chunk => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 4 * 1024 * 1024) {
        try { child.kill(); } catch { /* 已退出 */ }
        finish({ code: -1, timedOut: false, error: new Error("orca-output-too-large") });
      }
    });
    child.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString("utf8")).slice(-8000); });
    child.once("error", error => finish({ code: -1, timedOut: false, error }));
    child.once("close", code => finish({ code: typeof code === "number" ? code : -1, timedOut: false }));
  });
}

async function defaultRunOrcaCli(executable, args, options = {}) {
  const result = await runOrcaProcess(executable, args, options);
  return { ...result, json: parseOrcaJson(result.stdout) };
}

function orcaEnvelopeError(response) {
  const json = response?.json;
  if (json?.ok === false) {
    return cleanError(json.error?.message || json.error?.code || "orca-command-failed");
  }
  if (response?.error) return cleanError(response.error);
  if (response?.timedOut) return "orca-cli-timeout";
  if (!json) {
    const detail = String(response?.stderr || response?.stdout || "").trim();
    return response?.code === 0 ? "" : cleanError(detail.slice(-240) || `orca-cli-exited-${response?.code}`);
  }
  return "";
}

function findFirstString(value, keys, maxNodes = 20000) {
  const wanted = new Set(keys);
  const queue = [value];
  let seen = 0;
  while (queue.length > 0 && seen < maxNodes) {
    const current = queue.shift();
    seen++;
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (const item of current) queue.push(item);
      continue;
    }
    for (const key of Object.keys(current)) {
      const item = current[key];
      if (wanted.has(key) && typeof item === "string" && item.trim()) return item.trim();
      if (item && typeof item === "object") queue.push(item);
    }
  }
  return "";
}

async function waitForOrcaTurn(runCli, orcaPath, requestId, deadline, cancelCheck = null) {
  let lastOutcome = "";
  while (Date.now() < deadline) {
    if (cancelCheck?.()) throw createHandoffCanceledError();
    const seconds = Math.max(1, Math.min(600, Math.ceil((deadline - Date.now()) / 1000)));
    const response = await runCli(orcaPath, ["agent", "wait", requestId, "--timeout", String(seconds), "--json"], {
      timeoutMs: (seconds + 20) * 1000
    });
    const outcome = findFirstString(response?.json, ["outcome"]) || "";
    if (/^success$/i.test(outcome)) return;
    if (/^(?:timed_out|queued|shared)$/i.test(outcome)) {
      lastOutcome = outcome;
      await waitWithTimeout(new Promise(resolve => setTimeout(resolve, 1000)), 1500, "wait-delay").catch(() => {});
      continue;
    }
    if (!outcome && response?.code === 2) {
      lastOutcome = "timed_out";
      await waitWithTimeout(new Promise(resolve => setTimeout(resolve, 1000)), 1500, "wait-delay").catch(() => {});
      continue;
    }
    if (!outcome && response?.code === 0 && response?.json?.ok !== false) return;
    const envelopeError = orcaEnvelopeError(response);
    if (envelopeError) throw new Error(`Orca 等待原会话完成失败：${envelopeError}`);
    throw new Error(`Orca 原会话催写未正常完成（${outcome || lastOutcome || "unknown"}），未创建新会话`);
  }
  throw new Error("原会话催写超时，未创建新会话");
}

async function waitForOrcaTerminalTurn(runCli, orcaPath, orcaSessionId, terminalHandle, handoffFile, baseline, deadline, onHeartbeat = null, budgetCheck = null, cancelCheck = null, options = {}) {
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const sleep = typeof options.sleep === "function" ? options.sleep : (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const idleTimeoutMs = Math.max(1_000, Number(options.idleTimeoutMs ?? MAX_NUDGE_IDLE_MS));
  const requestCount = typeof options.requestCount === "function" ? options.requestCount : () => 0;
  const beat = () => { try { onHeartbeat?.(); } catch { /* 心跳失败不影响轮询 */ } };
  const handoffChanged = () => {
    const current = inspectHandoffFile(handoffFile);
    return current.readable && (!baseline.readable || current.hash !== baseline.hash || current.mtimeMs > baseline.mtimeMs + 1);
  };
  const currentHandoffSig = () => {
    const current = inspectHandoffFile(handoffFile);
    return current.readable ? `${current.hash}:${current.mtimeMs}` : "";
  };
  const showTerminalPlace = async () => {
    const response = await runCli(orcaPath, ["agent", "show", orcaSessionId, "--json"], { timeoutMs: 15_000 });
    const error = orcaEnvelopeError(response);
    if (error) throw new Error(`读取 Orca 终端代理状态失败：${error}`);
    const places = response.json?.result?.places;
    if (!Array.isArray(places)) return null;
    return places.find(item => item && item.kind === "terminal") || null;
  };
  const isWorking = place => ORCA_BUSY_RE.test(String(place?.state || ""));

  // 进展感知：只要模型还在持续发起新请求或更新 HANDOFF.md 就续期；
  // 连续 idleTimeoutMs 没有任何进展才判定卡死；总等待不超过 deadline（默认 8 分钟）。
  let lastProgressAt = now();
  let lastRequestCount = Math.max(0, Number(requestCount() || 0));
  let lastHandoffSig = currentHandoffSig();
  const noteProgress = () => {
    let progressed = false;
    const count = Math.max(0, Number(requestCount() || 0));
    if (count > lastRequestCount) { lastRequestCount = count; progressed = true; }
    const sig = currentHandoffSig();
    if (sig && sig !== lastHandoffSig) { lastHandoffSig = sig; progressed = true; }
    if (progressed) lastProgressAt = now();
    return progressed;
  };

  // terminal send 的 wait-submit 只负责确认输入已提交；先观察代理进入 working 或 HANDOFF 已开始更新，再等待空闲。
  const startDeadline = Math.min(deadline, now() + 30_000);
  let started = false;
  while (now() < startDeadline) {
    if (cancelCheck?.()) throw createHandoffCanceledError();
    beat();
    if (handoffChanged()) { started = true; break; }
    const place = await showTerminalPlace();
    if (isWorking(place)) { started = true; break; }
    await sleep(750);
  }
  if (!started && !handoffChanged()) {
    throw new Error("Orca 终端代理未开始处理催写指令，未创建新会话");
  }
  lastProgressAt = now();

  let idleUpdatedChecks = 0;
  while (true) {
    if (cancelCheck?.()) throw createHandoffCanceledError();
    beat();
    const loopNow = now();
    if (loopNow >= deadline) throw new Error("原会话催写超时，未创建新会话");
    if (loopNow - lastProgressAt >= idleTimeoutMs) {
      throw new Error(`原会话催写长时间无进展（连续 ${Math.round(idleTimeoutMs / 1000)} 秒没有新请求且未更新 HANDOFF.md），未创建新会话`);
    }
    noteProgress();
    let exceededBudget = false;
    try { exceededBudget = Boolean(budgetCheck?.()); } catch { exceededBudget = false; }
    if (exceededBudget) throw new Error("催写期间新增模型请求超过安全上限仍未写好 HANDOFF.md，已中断催写");
    // 单次 tui-idle 等待最多阻塞 4 秒，确保按时检查总超时、无进展超时并上报心跳。
    const remainingBudget = Math.max(1000, Math.min(4_000, deadline - now(), idleTimeoutMs - (now() - lastProgressAt)));
    const sliceMs = Math.max(1000, remainingBudget);
    const waitResponse = await runCli(orcaPath, [
      "terminal", "wait", "--terminal", terminalHandle, "--for", "tui-idle",
      "--timeout-ms", String(sliceMs), "--json"
    ], { timeoutMs: sliceMs + 8_000 });
    const waitOutcome = findFirstString(waitResponse?.json, ["outcome", "status"]) || "";
    const isWaitTimeout = /tim(?:e|ed)[_\s-]?out|timeout/i.test(waitOutcome) || Boolean(waitResponse?.timedOut) || waitResponse?.code === 2;
    if (!isWaitTimeout) {
      const error = orcaEnvelopeError(waitResponse);
      if (error && !/tim(?:e|ed)[_\s-]?out|timeout/i.test(error)) {
        throw new Error(`等待 Orca 终端代理结束失败：${error}`);
      }
    }
    await sleep(300);
    const place = await showTerminalPlace();
    noteProgress();
    if (!isWorking(place)) {
      if (!isWaitTimeout) return;
      if (handoffChanged()) {
        idleUpdatedChecks += 1;
        if (idleUpdatedChecks >= 2) return;
      } else {
        return;
      }
    } else {
      idleUpdatedChecks = 0;
    }
  }
}

export async function runOrcaHandoff(rawRequest, dependencies = {}) {
  const request = normalizeOrcaHandoffRequest(rawRequest);
  const spawnImpl = dependencies.spawnImpl || spawn;
  const runCli = dependencies.runOrcaCli || ((exe, args, options = {}) =>
    defaultRunOrcaCli(exe, args, { ...options, spawnImpl }));
  const now = dependencies.now || (() => Date.now());
  const handoffFile = path.join(request.project, "HANDOFF.md");
  const maxTurnMs = dependencies.maxTurnMs || MAX_HANDOFF_TURN_MS;
  const nudgeIdleTimeoutMs = dependencies.nudgeIdleTimeoutMs || dependencies.nudgeMaxTurnMs || MAX_NUDGE_IDLE_MS;
  const nudgeTotalMs = dependencies.nudgeMaxActiveMs || Math.max(Number(nudgeIdleTimeoutMs) || MAX_NUDGE_IDLE_MS, MAX_NUDGE_ACTIVE_MS);
  const maxNudgeRequests = Number(dependencies.maxNudgeRequests || 0) > 0 ? Number(dependencies.maxNudgeRequests) : computeMaxNudgeRequests(request.totalCalls, request.maxCalls);
  const waitNow = dependencies.waitNow || (() => Date.now());
  const waitSleep = dependencies.waitSleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
  const countRequests = dependencies.countSessionRequests || ((tid, since) => countSessionUsageRequests(tid, since));
  let nudgeStartedAtMs = 0;
  let newSessionId = "";
  let orcaRequestId = "";
  let stage = "init";
  let usedFallback = false;
  let nudgeSent = false;
  let contextFile = "";
  let resumePrompt = request.prompt;
  const writeStatus = (status, extra = {}) => {
    atomicWriteJson(request.statusFile, {
      status, stage, backend: "orca", oldThreadId: request.oldThreadId,
      orcaSessionId: request.orcaSessionId, orcaModality: request.modality, orcaRequestId,
      nudgeSent: nudgeSent === true,
      threadCreated: Boolean(newSessionId), threadId: newSessionId || "",
      at: now(), ...extra
    });
  };

  const useLocalFallback = reason => {
    usedFallback = true;
    const fallback = prepareLocalFallback(request, reason);
    contextFile = fallback.contextFile;
    resumePrompt = fallback.prompt;
    writeStatus("handoff-validated", { handoffMode: "fallback", contextFile });
  };
  // 确保原终端已停止干活（只在仍 busy 时发 --interrupt）：交接续接前调用，杜绝新旧会话同时写同一项目或继续烧请求。
  const ensureOriginalTerminalStopped = async (preferredHandle = "") => {
    if (request.modality !== "terminal") return;
    try {
      let handle = /^term_[A-Za-z0-9-]+$/i.test(preferredHandle) ? preferredHandle : "";
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const check = await runCli(request.orcaPath, ["agent", "show", request.orcaSessionId, "--json"], { timeoutMs: 10_000 }).catch(() => null);
        const places = Array.isArray(check?.json?.result?.places) ? check.json.result.places : [];
        const place = places.find(item => item && item.kind === "terminal");
        if (place?.terminalHandle) handle = String(place.terminalHandle).trim();
        if (!place || !ORCA_BUSY_RE.test(String(place.state || ""))) return;
        if (!/^term_[A-Za-z0-9-]+$/i.test(handle)) return;
        stage = "interrupt";
        await runCli(request.orcaPath, ["terminal", "send", "--terminal", handle, "--interrupt", "--json"], { timeoutMs: 12_000 }).catch(() => null);
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1200));
      }
    } catch { /* 原终端可能已关闭或退出，尽力而为不阻塞本地兜底 */ }
  };

  const throwIfCanceled = () => {
    if (isHandoffCancelRequested(request)) throw createHandoffCanceledError();
  };

  try {
    writeStatus("starting");
    throwIfCanceled();
    const baseline = inspectHandoffFile(handoffFile);

    if (request.nudgeFirst === false && !request.resumeFromExistingHandoff) {
      // 显式关闭催写：兜底续接提示词已禁用，没有任何可继续的内容。
      // 绝不先发 --interrupt 打断用户正在跑的原会话，直接明确失败。
      stage = "preflight";
      throw new Error("已禁用插件兜底续接提示词，未自动新建会话（本次未启用催写，未打断原会话、未发送任何指令；请手动处理该会话）");
    } else if (request.resumeFromExistingHandoff) {
      // 断点恢复：必须先纯读校验 HANDOFF.md 合规，才允许停止原会话；不合规则不打断、不发指令直接失败。
      stage = "validate";
      const existing = inspectHandoffFile(handoffFile);
      const check = existing.readable ? validateHandoffText(existing.text) : { ok: false };
      if (check.ok) {
        // 若原终端仍在跑，必须先打断，不能放任它继续写。
        await ensureOriginalTerminalStopped();
        stage = "validate";
        writeStatus("handoff-validated", { handoffMode: "nudged", handoffHash: existing.hash });
      } else if (check.reason === "sensitive-credentials") {
        throw new Error("已有 HANDOFF.md 疑似含敏感凭据");
      } else {
        // 兜底续接提示词已禁用：未找到合规 HANDOFF.md 时不能先打断原会话再报错。
        throw new Error("断点恢复时未找到合规的 HANDOFF.md，已禁用插件兜底续接提示词，未自动新建会话（未打断原会话、未发送任何指令）");
      }
    } else {
      try {
        // 默认催写模式：先让原会话执行“催写 HANDOFF.md”，写完校验后再新建续接（写不出才本地兜底）。
        stage = "nudge";
        throwIfCanceled();
        const show = await runCli(request.orcaPath, ["agent", "show", request.orcaSessionId, "--json"], { timeoutMs: 30_000 });
        throwIfCanceled();
        const showError = orcaEnvelopeError(show);
        if (showError) throw new Error(`未找到 Orca 原会话：${showError}`);
        const places = show.json?.result?.places;
        if (!Array.isArray(places) || places.length === 0) {
          throw new Error("Orca 原会话当前未在 Orca 中打开");
        }
        if (request.modality === "terminal") {
          const place = places.find(item => item && item.kind === "terminal");
          if (!place) throw new Error("Orca 原会话当前不是终端代理");
          const terminalHandle = String(place.terminalHandle || "").trim();
          if (!/^term_[A-Za-z0-9-]+$/i.test(terminalHandle)) {
            throw new Error("未找到 Orca 终端代理的终端句柄");
          }
          // 变红时若本轮还在跑：先打断一次当前回合让它回到提示符，再发送催写指令。
          const wasBusy = ORCA_BUSY_RE.test(String(place.state || ""));
          if (wasBusy) {
            stage = "interrupt-before-nudge";
            await runCli(request.orcaPath, [
              "terminal", "send", "--terminal", terminalHandle, "--interrupt", "--json"
            ], { timeoutMs: 15_000 }).catch(() => null);
            await runCli(request.orcaPath, [
              "terminal", "wait", "--terminal", terminalHandle, "--for", "tui-idle", "--timeout-ms", "15000", "--json"
            ], { timeoutMs: 20_000 }).catch(() => null);
            await new Promise(resolve => setTimeout(resolve, 800));
          }
          stage = "nudge";
          throwIfCanceled();
          nudgeStartedAtMs = waitNow();
          const nudgeRequestCount = () => countRequests(request.oldThreadId, nudgeStartedAtMs);
          const terminalSend = await runCli(request.orcaPath, [
            "terminal", "send", "--terminal", terminalHandle,
            "--text", request.nudgePrompt, "--enter", "--wait-submit", "30", "--json"
          ], { timeoutMs: 45_000 });
          if (isHandoffCancelRequested(request)) {
            await ensureOriginalTerminalStopped(terminalHandle);
            throw createHandoffCanceledError();
          }
          const sendError = orcaEnvelopeError(terminalSend);
          if (sendError) {
            throw new Error(`向 Orca 终端代理发送催写未确认完成：${sendError}`);
          }
          nudgeSent = true;
          writeStatus("nudge-started", { orcaTerminalHandle: terminalHandle });
          await waitForOrcaTerminalTurn(
            runCli, request.orcaPath, request.orcaSessionId, terminalHandle,
            handoffFile, baseline, waitNow() + Number(nudgeTotalMs),
            () => writeStatus("nudge-started", { orcaTerminalHandle: terminalHandle }),
            () => nudgeRequestCount() > maxNudgeRequests,
            () => isHandoffCancelRequested(request),
            { now: waitNow, sleep: waitSleep, idleTimeoutMs: Number(nudgeIdleTimeoutMs), requestCount: nudgeRequestCount }
          );
        } else {
          const place = places.find(item => item && item.kind === "chat");
          if (!place) throw new Error("Orca 原会话当前不是聊天代理");
          throwIfCanceled();
          const send = await runCli(request.orcaPath, ["agent", "send", request.orcaSessionId, request.nudgePrompt, "--json"], {
            timeoutMs: 60_000
          });
          if (isHandoffCancelRequested(request)) throw createHandoffCanceledError();
          const sendError = orcaEnvelopeError(send);
          if (sendError) throw new Error(`向 Orca 原会话发送催写失败：${sendError}`);
          orcaRequestId = findFirstString(send.json, ["requestId", "request_id"]) || "";
          if (!orcaRequestId) throw new Error("Orca 未返回发送请求 ID");
          nudgeSent = true;
          writeStatus("nudge-started", { orcaRequestId });
          await waitForOrcaTurn(runCli, request.orcaPath, orcaRequestId, waitNow() + Number(nudgeIdleTimeoutMs), () => isHandoffCancelRequested(request));
        }
        // 模型嘴上写完了 HANDOFF 也可能继续扩展干活：新会话启动前先确保原会话已停下。
        await ensureOriginalTerminalStopped();
        writeStatus("nudge-completed");

        stage = "validate";
        const after = inspectHandoffFile(handoffFile);
        if (!after.readable) throw new Error("催写完成后未找到有效的 HANDOFF.md");
        const changed = !baseline.readable || after.hash !== baseline.hash || after.mtimeMs > baseline.mtimeMs + 1;
        if (!changed) throw new Error("催写完成后 HANDOFF.md 没有更新");
        const fileCheck = validateHandoffText(after.text);
        if (!fileCheck.ok && fileCheck.reason === "sensitive-credentials") {
          throw new Error("新的 HANDOFF.md 疑似含敏感凭据");
        }
        if (!fileCheck.ok) throw new Error(`新的 HANDOFF.md 缺少 ${fileCheck.missing.length} 个必需小节`);
        writeStatus("handoff-validated", { handoffHash: after.hash });
      } catch (nudgeError) {
        if (nudgeError?.code === "AUTO_HANDOFF_CANCELED" || isHandoffCancelRequested(request)) {
          if (nudgeSent) await ensureOriginalTerminalStopped();
          throw nudgeError;
        }
        if (/敏感凭据/.test(String(nudgeError?.message || ""))) throw nudgeError;
        if (nudgeSent) {
          // 催写已真实发进原会话，超时/未写好 HANDOFF：不能放任原终端继续烧请求，再如实失败。
          await ensureOriginalTerminalStopped();
          throw new Error(`催写已发进原会话但未完成交接（${cleanError(nudgeError)}），已禁用插件兜底续接提示词，未自动新建会话`);
        }
        // 催写本身没有发出去：绝不能先打断原会话再报错（避免“停了却什么都没发”）。
        if (/已禁用插件兜底续接提示词/.test(String(nudgeError?.message || ""))) throw nudgeError;
        throw new Error(`催写未能发送（${cleanError(nudgeError)}），已禁用插件兜底续接提示词，未自动新建会话（未打断原会话、未发送任何指令）`);
      }
    }

    // 第三阶段：在 Orca 同项目按配置的目标模式新建代理并提交续接任务。
    throwIfCanceled();
    stage = "resume";
    const launchSurface = ["chat", "terminal"].includes(request.orcaTargetSurface)
      ? request.orcaTargetSurface
      : (request.modality === "terminal" ? "terminal" : "chat");
    const launch = await runCli(request.orcaPath, [
      "agent", "launch", "--agent", "codex",
      "--worktree", `path:${request.project}`,
      "--prompt", resumePrompt,
      "--surface", launchSurface, "--focus", "--json"
    ], { timeoutMs: 120_000 });
    const launchError = orcaEnvelopeError(launch);
    if (launchError) throw new Error(`在 Orca 新建${launchSurface === "terminal" ? "终端代理" : "聊天"}失败：${launchError}`);
    const result = launch.json?.result || {};
    const launchInfo = result.launch && typeof result.launch === "object" ? result.launch : result;
    const outcomeKind = String(launchInfo?.outcome?.kind || result.kind || "");
    const promptOutcome = String(launchInfo?.prompt?.outcome || result.prompt?.outcome || "");
    const handle = String(launchInfo?.outcome?.handle || result.agentTerminalHandle || "");
    const idCandidate = findFirstString(launch.json, ["orcaSessionId", "sessionId"]) || "";
    const uuidInText = value => String(value || "").match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] || "";
    const idUuid = uuidInText(idCandidate);
    const handleUuid = uuidInText(handle);
    newSessionId = idUuid || handleUuid || (idCandidate || handle).slice(0, 120);
    const launchLabel = launchSurface === "terminal" ? "终端代理" : "聊天";
    if (!newSessionId) throw new Error(`Orca 新建${launchLabel}后未返回会话标识`);
    if (/^(?:failed|refused|rejected)$/i.test(promptOutcome)) {
      throw new Error(`Orca 新${launchLabel}未接受续接任务（${promptOutcome}）`);
    }
    writeStatus("thread-created", { threadId: newSessionId, orcaOutcomeKind: outcomeKind, orcaHandle: handle, handoffMode: usedFallback ? "fallback" : "nudged" });
    // 新建会话及首轮任务已由 Orca 接受；不阻塞等待新会话完成，避免重复创建。
    writeStatus("started", {
      threadId: newSessionId, orcaOutcomeKind: outcomeKind, orcaHandle: handle, promptOutcome,
      handoffMode: usedFallback ? "fallback" : "nudged", contextFile
    });
    return {
      ok: true, backend: "orca", oldThreadId: request.oldThreadId,
      threadId: newSessionId, turnId: "", status: "started", handoffMode: usedFallback ? "fallback" : "nudged",
      nudgeSent: nudgeSent === true
    };
  } catch (error) {
    const canceled = error?.code === "AUTO_HANDOFF_CANCELED" || (!newSessionId && isHandoffCancelRequested(request));
    // 只有确实发过催写（或已通过 HANDOFF 校验进入续接阶段）才需要确保原终端停止；否则不打断原会话。
    if (canceled && (nudgeSent || request.resumeFromExistingHandoff)) await ensureOriginalTerminalStopped();
    writeStatus(canceled ? "canceled" : (newSessionId ? "uncertain" : "failed"), {
      error: canceled ? "用户已终止交接" : cleanError(error), ...(newSessionId ? { threadId: newSessionId } : {}),
      ...(canceled ? { canceled: true } : {})
    });
    return {
      ok: false, backend: "orca", oldThreadId: request.oldThreadId, threadId: newSessionId,
      turnId: "", uncertain: Boolean(newSessionId), canceled, error: canceled ? "用户已终止交接" : cleanError(error),
      nudgeSent: nudgeSent === true
    };
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const requestFile = process.argv[2];
    if (!requestFile || !path.isAbsolute(requestFile)) throw new Error("request-file-required");
    const rawRequest = JSON.parse(fs.readFileSync(requestFile, "utf8"));
    const result = rawRequest.backend === "orca"
      ? await runOrcaHandoff(rawRequest)
      : await runDesktopHandoff(rawRequest);
    process.exitCode = result.ok || result.uncertain ? 0 : 1;
  } catch (error) {
    process.exitCode = 1;
  }
}
