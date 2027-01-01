import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectHandoffFile, validateHandoffText } from "./handoff-file.mjs";
import { writeFallbackContext, buildFallbackResumePrompt, findRolloutFile } from "./handoff-fallback.mjs";
import { stopDesktopThreadTurn } from "./desktop-stop.mjs";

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
// 催写只用于让原会话把当前进展写进 HANDOFF.md：最长只等 90 秒。
// 原会话已达红线，若催写超过 90 秒仍未完成，说明模型在反复核对进度继续烧请求，必须立即打断原会话并走本地最新上下文续接。
const MAX_NUDGE_TURN_MS = 90_000;
// 催写期间允许新增的最大模型请求次数：防止模型收到催写后继续干杂活，把已到红线（如 70 次）的会话一路烧到 100 次硬上限。
const MAX_NUDGE_REQUESTS = 4;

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
    totalCalls: Number(raw.totalCalls) || 0
  };
}

function prepareLocalFallback(request, reason) {
  const fallbackReason = String(reason || "会话变红直接打断交接").replace(/\s+/g, " ").slice(0, 200);
  try {
    const written = writeFallbackContext({
      project: request.project,
      oldThreadId: request.oldThreadId,
      codexHome: request.codexHome,
      title: request.sessionTitle,
      totalCalls: request.totalCalls,
      reason: fallbackReason
    });
    return {
      contextFile: written.contextFile,
      prompt: buildFallbackResumePrompt(written.contextFile, fallbackReason, {
        project: request.project,
        oldThreadId: request.oldThreadId,
        latestUserMessage: written.latestUserMessage,
        firstUserMessage: written.firstUserMessage
      })
    };
  } catch (error) {
    const rolloutFile = findRolloutFile(request.codexHome, request.oldThreadId);
    const prompt = [
      `请立即接手原会话未完成的任务（原会话已按红色预警直接中断：${fallbackReason}）。`,
      "请依次执行：",
      `1. 阅读项目根目录的 HANDOFF.md（如存在，作为背景参考，注意可能不是最新进度）。${rolloutFile ? `并用只读方式查看原会话本地记录末尾（最后约 300 行）以了解最新指令、改动与卡点：${rolloutFile}` : "并运行 git log -5 与 git diff 了解最近进展。"}`,
      "2. 运行 git status 与 git diff --stat 核对当前工作区实际进度，分清已完成和未完成的改动。",
      "3. 直接从中断处继续完成剩余任务，不要重复已完成的修改；仅执行原任务授权范围内的工作，需要用户确认时再停下说明。"
    ].join("\n");
    return { contextFile: "", prompt, fallbackError: cleanError(error) };
  }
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

async function matchingProjectId(client, project, oldThreadId, dependencies = {}) {
  if (!project) return "";
  // 优先继承原会话自身的 projectId（若有）：保证桌面侧边栏项目归属与原会话一致
  if (oldThreadId && !dependencies.spawnImpl) {
    try {
      const readRes = await client.request("thread/read", { threadId: oldThreadId, includeTurns: false }, 8000);
      const pid = readRes?.thread?.projectId || readRes?.projectId || "";
      if (typeof pid === "string" && pid.trim()) return pid.trim();
    } catch { /* 原会话读取失败则回退 project/list 匹配 */ }
  }
  try {
    const result = await client.request("project/list", { limit: 100 });
    const matches = (Array.isArray(result?.data) ? result.data : []).filter(item =>
      Array.isArray(item?.roots) && item.roots.some(root => samePath(root?.path, project))
    );
    return matches.length === 1 && typeof matches[0].id === "string" ? matches[0].id : "";
  } catch {
    return "";
  }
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
  const nudgeMaxTurnMs = dependencies.nudgeMaxTurnMs || MAX_NUDGE_TURN_MS;
  const maxNudgeRequests = dependencies.maxNudgeRequests || MAX_NUDGE_REQUESTS;
  const countRequests = dependencies.countSessionRequests || ((tid, since) => countSessionUsageRequests(tid, since));
  // 线上通过桌面 App 原生「停止」按钮真正打断当前回合（桌面 App 私有 stdio app-server 持有 active writer，外部无法 resume 打断）。
  // 单测注入 mock spawnImpl 时自动跳过真实窗口操作，绝不触碰用户桌面 App。
  const stopViaUia = dependencies.stopDesktopThread || ((tid) => {
    if (dependencies.spawnImpl) return Promise.resolve({ stopped: true, lastState: "test-skip-uia", attempts: 0 });
    return stopDesktopThreadTurn(tid, { openThread: (t) => openCodexDesktopThread(t, spawnImpl) });
  });
  let newThreadId = "";
  let nudgeTurnId = "";
  let resumeTurnId = "";
  let child;
  let usedFallback = false;
  let reusedExistingHandoff = false;
  let nudgeFailureNote = "";
  let contextFile = "";
  let resumePrompt = request.prompt;
  let stage = "init";
  const currentHandoffMode = () => usedFallback ? "fallback" : reusedExistingHandoff ? "reused-handoff" : "nudged";
  const writeStatus = (status, extra = {}) => {
    atomicWriteJson(request.statusFile, {
      status, stage, oldThreadId: request.oldThreadId,
      threadCreated: Boolean(newThreadId), threadId: newThreadId || "", nudgeTurnId, resumeTurnId,
      at: now(), ...extra
    });
  };

  try {
    writeStatus("starting");
    const baseline = inspectHandoffFile(handoffFile);
    child = spawnImpl(request.codexPath, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false, detached: false
    });
    let client = createAppServerClient(child);

    // 第零阶段：先用桌面 App 原生停止按钮把原会话正在运行的 turn 停掉（等同用户手动点停止，原会话不会继续往下跑触发 compact）。
    stage = "interrupt";
    let uiaRes = null;
    try { uiaRes = await stopViaUia(request.oldThreadId); } catch (e) { uiaRes = { stopped: false, reason: cleanError(e) }; }
    if (!uiaRes?.stopped) {
      // UIA 未确认空闲时，尝试在当前 app-server 上检查/中断；若被桌面 App active writer 占用且 UIA 复查仍未空闲，则阻止新建以防双写。
      try {
        await client.request("initialize", {
          clientInfo: { name: DESKTOP_ORIGINATOR, title: "Codex Desktop", version: CLIENT_VERSION },
          capabilities: { experimentalApi: true }
        }, 15_000);
        client.notify("initialized", {});
        const resumed = await client.request("thread/resume", {
          threadId: request.oldThreadId, cwd: request.project,
          approvalPolicy: request.approval, sandbox: request.sandbox
        }, 10_000);
        const turns = Array.isArray(resumed?.thread?.turns) ? resumed.thread.turns : [];
        const activeTurn = [...turns].reverse().find(item => item && item.status === "inProgress");
        if (activeTurn?.id) {
          await client.request("turn/interrupt", { threadId: request.oldThreadId, turnId: activeTurn.id }, 8_000).catch(() => null);
          await waitWithTimeout(client.waitForTurn(request.oldThreadId, activeTurn.id), 8_000, "原会话中断确认超时").catch(() => null);
        }
        const afterRes = await client.request("thread/resume", {
          threadId: request.oldThreadId, cwd: request.project,
          approvalPolicy: request.approval, sandbox: request.sandbox
        }, 8_000).catch(() => null);
        const stillActive = (afterRes?.thread?.turns || []).some(item => item && item.status === "inProgress");
        if (stillActive) throw new Error("原会话仍有未结束回合");
      } catch (stopCheckError) {
        try { uiaRes = await stopViaUia(request.oldThreadId); } catch { /* 忽略 */ }
        if (!uiaRes?.stopped) {
          throw new Error(`原会话未能确认已停止（${uiaRes?.lastState || cleanError(stopCheckError)}），为避免新旧会话同时修改同一项目，本次未新建续接会话`);
        }
      }
    }
    writeStatus("starting", { originalStopped: true, stopMethod: uiaRes?.lastState || "confirmed" });

    if (request.resumeFromExistingHandoff) {
      // 断点恢复：原会话已写好 HANDOFF.md 且已确认停止，直接复用新建会话，不再重复催写。
      writeStatus("starting", { resumeFromExistingHandoff: true });
      await client.request("initialize", {
        clientInfo: { name: DESKTOP_ORIGINATOR, title: "Codex Desktop", version: CLIENT_VERSION },
        capabilities: { experimentalApi: true }
      });
      client.notify("initialized", {});
      stage = "validate";
      const existing = inspectHandoffFile(handoffFile);
      const check = existing.readable ? validateHandoffText(existing.text) : { ok: false };
      if (check.ok) {
        reusedExistingHandoff = true;
        resumePrompt = request.prompt;
        contextFile = handoffFile;
        writeStatus("handoff-validated", { handoffMode: "reused-handoff", handoffHash: existing.hash });
      } else if (check.reason === "sensitive-credentials") {
        throw new Error("已有 HANDOFF.md 疑似含敏感凭据");
      } else {
        usedFallback = true;
        const fallback = prepareLocalFallback(request, "断点恢复时 HANDOFF.md 不完整，改用本地最新记录续接");
        contextFile = fallback.contextFile;
        resumePrompt = fallback.prompt;
        writeStatus("handoff-validated", { handoffMode: "fallback", contextFile });
      }
    } else if (request.nudgeFirst === false) {
      // 显式关闭催写时：原会话已确认打断停止，用本地最新记录兜底续接。
      stage = "interrupt";
      try {
        await client.request("initialize", {
          clientInfo: { name: DESKTOP_ORIGINATOR, title: "Codex Desktop", version: CLIENT_VERSION },
          capabilities: { experimentalApi: true }
        });
        client.notify("initialized", {});
        const resumed = await client.request("thread/resume", {
          threadId: request.oldThreadId,
          cwd: request.project,
          approvalPolicy: request.approval,
          sandbox: request.sandbox
        }, 20_000);
        const turns = Array.isArray(resumed?.thread?.turns) ? resumed.thread.turns : [];
        const activeTurn = [...turns].reverse().find(item => item && item.status === "inProgress");
        if (activeTurn?.id) {
          await client.request("turn/interrupt", { threadId: request.oldThreadId, turnId: activeTurn.id }, 10_000);
        }
      } catch { /* 原会话可能已被桌面 App 独占或已停止 */ }
      try { child.stdin.end(); } catch { /* 忽略 */ }
      try { child.kill(); } catch { /* 忽略 */ }
      child = spawnImpl(request.codexPath, ["app-server", "--stdio"], {
        stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false, detached: false
      });
      client = createAppServerClient(child);
      await client.request("initialize", {
        clientInfo: { name: DESKTOP_ORIGINATOR, title: "Codex Desktop", version: CLIENT_VERSION },
        capabilities: { experimentalApi: true }
      });
      client.notify("initialized", {});
      usedFallback = true;
      const fallback = prepareLocalFallback(request, "会话达到交接红线，已直接打断原会话并使用本地最新记录续接");
      contextFile = fallback.contextFile;
      resumePrompt = fallback.prompt;
      writeStatus("handoff-validated", { handoffMode: "fallback", contextFile });
    } else {
      await client.request("initialize", {
        clientInfo: { name: DESKTOP_ORIGINATOR, title: "Codex Desktop", version: CLIENT_VERSION },
        capabilities: { experimentalApi: true }
      });
      client.notify("initialized", {});

      // 原会话已被原生停止按钮打断回到空闲：尝试一次短催写（90 秒 + 最多 4 次新增请求封顶）补写 HANDOFF.md；
      // 桌面 App 持有 writer（active writer）或催写超时/未更新时，一律用最新本地会话记录兜底，绝不复用陈旧旧 HANDOFF 造成进度重复。
      stage = "nudge";
      writeStatus("starting");
      let nudgeFinished = false;
      try {
        await client.request("thread/resume", {
          threadId: request.oldThreadId,
          cwd: request.project,
          approvalPolicy: request.approval,
          sandbox: request.sandbox
        });
        const nudgeParams = {
          threadId: request.oldThreadId,
          input: [{ type: "text", text: request.nudgePrompt, text_elements: [] }]
        };
        if (request.effort) nudgeParams.effort = request.effort;
        const nudgeStarted = await client.request("turn/start", nudgeParams);
        nudgeTurnId = typeof nudgeStarted?.turn?.id === "string" ? nudgeStarted.turn.id : "";
        const nudgeStartedAtMs = now();
        writeStatus("nudge-started");
        const nudgeCompleted = await waitNudgeWithBudget(
          client, request.oldThreadId, nudgeTurnId, nudgeMaxTurnMs,
          () => countRequests(request.oldThreadId, nudgeStartedAtMs) > maxNudgeRequests,
          () => writeStatus("nudge-budget-exceeded")
        );
        if (turnStatusOf(nudgeCompleted) !== "completed") {
          throw new Error(`原会话催写未正常完成（${turnStatusOf(nudgeCompleted)}）`);
        }
        nudgeFinished = true;
        writeStatus("nudge-completed");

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
        if (/敏感凭据/.test(String(nudgeError?.message || ""))) throw nudgeError;
        const nudgeMessage = cleanError(nudgeError);
        nudgeFailureNote = nudgeMessage;
        // 催写未完成（仍在运行/超时/超预算）时才向进行中的催写 turn 发 turn/interrupt；已正常结束的 turn 不重复发中断。
        if (nudgeTurnId && !nudgeFinished) {
          try { await client.request("turn/interrupt", { threadId: request.oldThreadId, turnId: nudgeTurnId }, 5_000); } catch { /* 忽略 */ }
        }
        let stopAfterNudge = { stopped: false };
        try { stopAfterNudge = await stopViaUia(request.oldThreadId); } catch { /* 尽力而为 */ }
        if (!stopAfterNudge?.stopped) {
          throw new Error("原会话未能确认停止，拒绝在未停原会话的情况下新建聊天");
        }
        writeStatus("starting", { originalStopped: true, lastState: stopAfterNudge.lastState || "idle" });
        usedFallback = true;
        const fallback = prepareLocalFallback(request, `原会话已打断；催写未完成（${nudgeMessage}），改用最新会话记录续接`);
        contextFile = fallback.contextFile;
        resumePrompt = fallback.prompt;
        writeStatus("handoff-validated", { handoffMode: "fallback", contextFile, nudgeError: nudgeMessage });
      }
    }

    // 第三阶段：创建新会话（originator 设为桌面端，确保出现在 Codex 桌面 App 列表中）并发送续接指令。
    stage = "resume";
    const projectId = await matchingProjectId(client, request.project, request.oldThreadId, dependencies);
    const threadParams = {
      cwd: request.project,
      model: request.model,
      approvalPolicy: request.approval,
      sandbox: request.sandbox,
      originator: DESKTOP_ORIGINATOR
    };
    if (projectId) threadParams.projectId = projectId;
    const started = await client.request("thread/start", threadParams);
    newThreadId = typeof started?.thread?.id === "string" ? started.thread.id : "";
    if (!newThreadId) throw new Error("新会话创建后未返回会话 ID");
    writeStatus("thread-created", { handoffMode: currentHandoffMode(), ...(nudgeFailureNote ? { nudgeError: nudgeFailureNote } : {}) });

    const resumeParams = {
      threadId: newThreadId,
      input: [{ type: "text", text: resumePrompt, text_elements: [] }]
    };
    if (request.effort) resumeParams.effort = request.effort;
    const resumeStarted = await client.request("turn/start", resumeParams);
    resumeTurnId = typeof resumeStarted?.turn?.id === "string" ? resumeStarted.turn.id : "";
    writeStatus("started", { handoffMode: currentHandoffMode(), turnStatus: "inProgress", contextFile });
    // 所有模式（含本地兜底）都必须等新会话首轮真正执行完再关闭临时 app-server：
    // 提前杀掉临时 app-server 会让它承载的首轮 turn 被掐死（空会话）。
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
    // 新会话设置可区分的会话名，避免一排「阅读 HANDOFF.md 继续执行」同名无法分辨
    if (!dependencies.spawnImpl && newThreadId) {
      try {
        const customTitle = request.sessionTitle && !/^(阅读|请先阅读)/.test(request.sessionTitle.trim())
          ? request.sessionTitle.trim().slice(0, 30) : "";
        const name = customTitle || buildContinuationThreadName(request.oldThreadId, request.project);
        await client.request("thread/name/set", { threadId: newThreadId, name }, 5000).catch(() => null);
      } catch { /* 命名失败不影响交接 */ }
    }
    // 先优雅关闭临时 app-server 释放新会话 writer 并刷盘状态，再按需唤起桌面 App 打开新会话
    try { child.stdin.end(); } catch { /* 已关闭 */ }
    await new Promise(r => setTimeout(r, 200));
    try { child.kill(); } catch { /* 已退出 */ }
    writeStatus(finalStatus, {
      originalStopped: true,
      desktopOpenRequested: request.openDesktop ? openThread(newThreadId) : false,
      handoffMode: currentHandoffMode(),
      turnStatus,
      contextFile,
      ...(nudgeFailureNote ? { nudgeError: nudgeFailureNote } : {})
    });
    return {
      ok: true,
      oldThreadId: request.oldThreadId, threadId: newThreadId,
      turnId: resumeTurnId, status: finalStatus, turnStatus,
      handoffMode: currentHandoffMode(), originalStopped: true, ...(nudgeFailureNote ? { nudgeError: nudgeFailureNote } : {})
    };
  } catch (error) {
    writeStatus(newThreadId ? "uncertain" : "failed", { error: cleanError(error) });
    return { ok: false, oldThreadId: request.oldThreadId, threadId: newThreadId, turnId: resumeTurnId, uncertain: Boolean(newThreadId), error: cleanError(error) };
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
    totalCalls: Number(raw.totalCalls) || 0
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

async function waitForOrcaTurn(runCli, orcaPath, requestId, deadline) {
  let lastOutcome = "";
  while (Date.now() < deadline) {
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

async function waitForOrcaTerminalTurn(runCli, orcaPath, orcaSessionId, terminalHandle, handoffFile, baseline, deadline, onHeartbeat = null, budgetCheck = null) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const beat = () => { try { onHeartbeat?.(); } catch { /* 心跳失败不影响轮询 */ } };
  const handoffChanged = () => {
    const current = inspectHandoffFile(handoffFile);
    return current.readable && (!baseline.readable || current.hash !== baseline.hash || current.mtimeMs > baseline.mtimeMs + 1);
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

  // terminal send 的 wait-submit 只负责确认输入已提交；先观察代理进入 working 或 HANDOFF 已开始更新，再等待空闲。
  const startDeadline = Math.min(deadline, Date.now() + 30_000);
  let started = false;
  while (Date.now() < startDeadline) {
    beat();
    if (handoffChanged()) { started = true; break; }
    const place = await showTerminalPlace();
    if (isWorking(place)) { started = true; break; }
    await sleep(750);
  }
  if (!started && !handoffChanged()) {
    throw new Error("Orca 终端代理未开始处理催写指令，未创建新会话");
  }

  let idleUpdatedChecks = 0;
  while (Date.now() < deadline) {
    beat();
    let exceededBudget = false;
    try { exceededBudget = Boolean(budgetCheck?.()); } catch { exceededBudget = false; }
    if (exceededBudget) throw new Error("催写期间新增模型请求超过安全上限仍未写好 HANDOFF.md，已中断催写");
    // 单次 tui-idle 等待最多阻塞 4 秒，确保按时检查总超时 deadline 并上报心跳。
    const remainingBudget = Math.max(1000, deadline - Date.now());
    const sliceMs = Math.min(4_000, remainingBudget);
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
  throw new Error("原会话催写超时，未创建新会话");
}

export async function runOrcaHandoff(rawRequest, dependencies = {}) {
  const request = normalizeOrcaHandoffRequest(rawRequest);
  const spawnImpl = dependencies.spawnImpl || spawn;
  const runCli = dependencies.runOrcaCli || ((exe, args, options = {}) =>
    defaultRunOrcaCli(exe, args, { ...options, spawnImpl }));
  const now = dependencies.now || (() => Date.now());
  const handoffFile = path.join(request.project, "HANDOFF.md");
  const maxTurnMs = dependencies.maxTurnMs || MAX_HANDOFF_TURN_MS;
  const nudgeMaxTurnMs = dependencies.nudgeMaxTurnMs || MAX_NUDGE_TURN_MS;
  const maxNudgeRequests = dependencies.maxNudgeRequests || MAX_NUDGE_REQUESTS;
  const countRequests = dependencies.countSessionRequests || ((tid, since) => countSessionUsageRequests(tid, since));
  let nudgeStartedAtMs = 0;
  let newSessionId = "";
  let orcaRequestId = "";
  let stage = "init";
  let usedFallback = false;
  let contextFile = "";
  let resumePrompt = request.prompt;
  const writeStatus = (status, extra = {}) => {
    atomicWriteJson(request.statusFile, {
      status, stage, backend: "orca", oldThreadId: request.oldThreadId,
      orcaSessionId: request.orcaSessionId, orcaModality: request.modality, orcaRequestId,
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

  try {
    writeStatus("starting");
    const baseline = inspectHandoffFile(handoffFile);

    if (request.nudgeFirst === false && !request.resumeFromExistingHandoff) {
      // 仅显式关闭催写时：直接打断原会话并用本地最新会话记录续接。
      stage = "interrupt";
      try {
        const show = await runCli(request.orcaPath, ["agent", "show", request.orcaSessionId, "--json"], { timeoutMs: 15_000 });
        const places = Array.isArray(show.json?.result?.places) ? show.json.result.places : [];
        const terminalPlace = places.find(item => item && item.kind === "terminal");
        const terminalHandle = String(terminalPlace?.terminalHandle || "").trim();
        if (request.modality === "terminal" && /^term_[A-Za-z0-9-]+$/i.test(terminalHandle)) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            await runCli(request.orcaPath, [
              "terminal", "send", "--terminal", terminalHandle, "--interrupt", "--json"
            ], { timeoutMs: 15_000 }).catch(() => null);
            await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 1200 : 0));
            const afterShow = await runCli(request.orcaPath, ["agent", "show", request.orcaSessionId, "--json"], { timeoutMs: 15_000 }).catch(() => null);
            const afterPlaces = Array.isArray(afterShow?.json?.result?.places) ? afterShow.json.result.places : [];
            const afterPlace = afterPlaces.find(item => item && item.kind === "terminal");
            if (!/^(?:working|running|busy|starting)$/i.test(String(afterPlace?.state || ""))) break;
          }
        }
      } catch { /* 原会话可能已关闭或报错退出，继续走本地兜底 */ }
      useLocalFallback("会话达到交接红线，已直接打断原会话并使用本地最新记录续接");
    } else if (request.resumeFromExistingHandoff) {
      // 断点恢复：复用原会话已写好的 HANDOFF.md 新建续接；若原终端仍在跑，必须先打断，不能放任它继续写。
      await ensureOriginalTerminalStopped();
      stage = "validate";
      const existing = inspectHandoffFile(handoffFile);
      const check = existing.readable ? validateHandoffText(existing.text) : { ok: false };
      if (check.ok) {
        writeStatus("handoff-validated", { handoffMode: "nudged", handoffHash: existing.hash });
      } else if (check.reason === "sensitive-credentials") {
        throw new Error("已有 HANDOFF.md 疑似含敏感凭据");
      } else {
        useLocalFallback("断点恢复时 HANDOFF.md 不完整，改用本地最新记录续接");
      }
    } else {
      try {
        // 默认催写模式：先让原会话执行“催写 HANDOFF.md”，写完校验后再新建续接（写不出才本地兜底）。
        stage = "nudge";
        const show = await runCli(request.orcaPath, ["agent", "show", request.orcaSessionId, "--json"], { timeoutMs: 30_000 });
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
          nudgeStartedAtMs = Date.now();
          const terminalSend = await runCli(request.orcaPath, [
            "terminal", "send", "--terminal", terminalHandle,
            "--text", request.nudgePrompt, "--enter", "--wait-submit", "30", "--json"
          ], { timeoutMs: 45_000 });
          const sendError = orcaEnvelopeError(terminalSend);
          if (sendError) {
            throw new Error(`向 Orca 终端代理发送催写未确认完成：${sendError}`);
          }
          writeStatus("nudge-started", { orcaTerminalHandle: terminalHandle });
          await waitForOrcaTerminalTurn(
            runCli, request.orcaPath, request.orcaSessionId, terminalHandle,
            handoffFile, baseline, Date.now() + nudgeMaxTurnMs,
            () => writeStatus("nudge-started", { orcaTerminalHandle: terminalHandle }),
            () => countRequests(request.oldThreadId, nudgeStartedAtMs) > maxNudgeRequests
          );
        } else {
          const place = places.find(item => item && item.kind === "chat");
          if (!place) throw new Error("Orca 原会话当前不是聊天代理");
          const send = await runCli(request.orcaPath, ["agent", "send", request.orcaSessionId, request.nudgePrompt, "--json"], {
            timeoutMs: 60_000
          });
          const sendError = orcaEnvelopeError(send);
          if (sendError) throw new Error(`向 Orca 原会话发送催写失败：${sendError}`);
          orcaRequestId = findFirstString(send.json, ["requestId", "request_id"]) || "";
          if (!orcaRequestId) throw new Error("Orca 未返回发送请求 ID");
          writeStatus("nudge-started", { orcaRequestId });
          await waitForOrcaTurn(runCli, request.orcaPath, orcaRequestId, Date.now() + nudgeMaxTurnMs);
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
        if (/敏感凭据/.test(String(nudgeError?.message || ""))) throw nudgeError;
        // 催写超时/失败改走本地兜底前，必须先尽力打断仍在运行的原终端，绝不让原会话继续烧请求或新旧并发。
        await ensureOriginalTerminalStopped();
        useLocalFallback(`催写未完成（${cleanError(nudgeError)}），已打断原会话并改用本地最新记录续接`);
      }
    }

    // 第三阶段：在 Orca 同项目按配置的目标模式新建代理并提交续接任务。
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
      threadId: newSessionId, turnId: "", status: "started", handoffMode: usedFallback ? "fallback" : "nudged"
    };
  } catch (error) {
    writeStatus(newSessionId ? "uncertain" : "failed", {
      error: cleanError(error), ...(newSessionId ? { threadId: newSessionId } : {})
    });
    return {
      ok: false, backend: "orca", oldThreadId: request.oldThreadId, threadId: newSessionId,
      turnId: "", uncertain: Boolean(newSessionId), error: cleanError(error)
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
