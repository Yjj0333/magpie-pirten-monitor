import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectHandoffFile, validateHandoffText } from "./handoff-file.mjs";

const CLIENT_NAME = "magpie-pirten-monitor";
const CLIENT_VERSION = "1.0.0";
const REQUEST_TIMEOUT_MS = 45_000;
const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDOFF_WRITE_PROMPT = "当前会话已达到建议交接条件（约 56 轮、67 次调用或 180K tokens，满足任一即可）。请立即停止开启新的重构或扩展任务，将手头正在进行的最小改动收尾到可编译/可定位状态，并在项目根目录创建或覆盖写入 `HANDOFF.md`，必须完整包含以下 5 节（严禁写入任何真实 API Key、Token 或私钥）：\n\n" +
  "1. **当前总目标与验收标准**（一句话说明最终要做成什么、怎么算通过）\n" +
  "2. **已完成改动清单**（精确列出改过的文件路径、关键函数/符号与改动要点）\n" +
  "3. **已运行验证与真实结果**（已执行的命令、通过项、当前仍存在的失败点与原样报错摘要）\n" +
  "4. **未完成事项与下一步第一条指令**（按顺序写明新会话接手后立刻要做的 1~3 步）\n" +
  "5. **关键约束与已排雷结论**（明确不能碰的边界、已经试过但行不通的方案）\n\n" +
  "写完 `HANDOFF.md` 后请立即停下并告知我开新会话续接，不要再继续执行后续步骤。";
const HANDOFF_RESUME_PROMPT = "请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后，直接从「下一步」继续完成剩余任务。仅执行原任务授权范围内的工作，遇到需要用户确认的操作请停下说明。";
const MAX_HANDOFF_TURN_MS = 20 * 60_000;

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
    openDesktop: raw.openDesktop !== false
  };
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

async function matchingProjectId(client, project) {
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
    const child = spawnImpl("rundll32.exe", ["url.dll,FileProtocolHandler", `codex://threads/${threadId}`], {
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
  let newThreadId = "";
  let nudgeTurnId = "";
  let resumeTurnId = "";
  let child;
  let stage = "init";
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
    const client = createAppServerClient(child);
    try {
      await client.request("initialize", {
        clientInfo: { name: CLIENT_NAME, title: "Magpie Pirten Monitor", version: CLIENT_VERSION },
        capabilities: { experimentalApi: true }
      });
      client.notify("initialized", {});

      // 第一阶段：恢复原会话并自动发送“催写 HANDOFF.md”指令。
      stage = "nudge";
      writeStatus("starting");
      await client.request("thread/resume", {
        threadId: request.oldThreadId,
        cwd: request.project,
        model: request.model,
        modelProvider: request.modelProvider,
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
      writeStatus("nudge-started");
      const nudgeCompleted = await waitWithTimeout(
        client.waitForTurn(request.oldThreadId, nudgeTurnId), maxTurnMs, "原会话催写超时，未创建新会话"
      );
      if (turnStatusOf(nudgeCompleted) !== "completed") {
        throw new Error(`原会话催写未正常完成（${turnStatusOf(nudgeCompleted)}），未创建新会话`);
      }
      writeStatus("nudge-completed");

      // 第二阶段前置条件：必须看到本轮催写产生的新 HANDOFF.md，并通过五节/敏感凭据校验。
      stage = "validate";
      const after = inspectHandoffFile(handoffFile);
      if (!after.readable) throw new Error("催写完成后未找到有效的 HANDOFF.md，未创建新会话");
      const changed = !baseline.readable || after.hash !== baseline.hash || after.mtimeMs > baseline.mtimeMs + 1;
      if (!changed) throw new Error("催写完成后 HANDOFF.md 没有更新，未创建新会话");
      const fileCheck = validateHandoffText(after.text);
      if (!fileCheck.ok) {
        if (fileCheck.reason === "missing-sections") {
          throw new Error(`新的 HANDOFF.md 缺少 ${fileCheck.missing.length} 个必需小节，未创建新会话`);
        }
        throw new Error("新的 HANDOFF.md 疑似含敏感凭据，未创建新会话");
      }
      writeStatus("handoff-validated", { handoffHash: after.hash });

      // 第三阶段：创建新会话并发送续接指令。
      stage = "resume";
      const projectId = await matchingProjectId(client, request.project);
      const threadParams = {
        cwd: request.project,
        model: request.model,
        modelProvider: request.modelProvider,
        approvalPolicy: request.approval,
        sandbox: request.sandbox,
        serviceName: CLIENT_NAME
      };
      if (projectId) threadParams.projectId = projectId;
      const started = await client.request("thread/start", threadParams);
      newThreadId = typeof started?.thread?.id === "string" ? started.thread.id : "";
      if (!newThreadId) throw new Error("新会话创建后未返回会话 ID");
      writeStatus("thread-created");

      const resumeParams = {
        threadId: newThreadId,
        input: [{ type: "text", text: request.prompt, text_elements: [] }]
      };
      if (request.effort) resumeParams.effort = request.effort;
      const resumeStarted = await client.request("turn/start", resumeParams);
      resumeTurnId = typeof resumeStarted?.turn?.id === "string" ? resumeStarted.turn.id : "";
      writeStatus("started", { desktopOpenRequested: request.openDesktop ? openThread(newThreadId) : false });
      const completed = await waitWithTimeout(
        client.waitForTurn(newThreadId, resumeTurnId), maxTurnMs, "新会话首轮响应超时"
      );
      const turnStatus = turnStatusOf(completed);
      writeStatus(turnStatus === "completed" ? "completed" : "turn-ended", { turnStatus });
      return { ok: turnStatus === "completed", oldThreadId: request.oldThreadId, threadId: newThreadId, turnId: resumeTurnId, status: turnStatus };
    } finally {
      try { child.stdin.end(); } catch { /* 已关闭 */ }
    }
  } catch (error) {
    // 已创建新线程后，任何失败都不能让父进程误判成“无副作用”并重试。
    writeStatus(newThreadId ? "uncertain" : "failed", { error: cleanError(error) });
    return { ok: false, oldThreadId: request.oldThreadId, threadId: newThreadId, turnId: resumeTurnId, uncertain: Boolean(newThreadId), error: cleanError(error) };
  } finally {
    try { child?.kill(); } catch { /* 已退出 */ }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const requestFile = process.argv[2];
    if (!requestFile || !path.isAbsolute(requestFile)) throw new Error("request-file-required");
    const rawRequest = JSON.parse(fs.readFileSync(requestFile, "utf8"));
    const result = await runDesktopHandoff(rawRequest);
    process.exitCode = result.ok || result.uncertain ? 0 : 1;
  } catch (error) {
    process.exitCode = 1;
  }
}
