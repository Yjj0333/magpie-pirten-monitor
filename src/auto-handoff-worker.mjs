import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLIENT_NAME = "magpie-pirten-monitor";
const CLIENT_VERSION = "1.0.0";
const REQUEST_TIMEOUT_MS = 45_000;
const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);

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
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
  const sandbox = typeof raw.sandbox === "string" ? raw.sandbox : "";
  const effort = typeof raw.effort === "string" ? raw.effort : "";
  if (!project || !codexPath || !statusFile) throw new Error("invalid-desktop-request-path");
  if (!fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) throw new Error("invalid-project");
  if (!fs.statSync(codexPath, { throwIfNoEntry: false })?.isFile()) throw new Error("cli-missing");
  if (!/^[A-Za-z0-9_.:/-]+$/.test(model)) throw new Error("unsupported-model");
  if (!VALID_SANDBOXES.has(sandbox) || raw.approval !== "never") throw new Error("interactive-approval-requires-terminal");
  if (!prompt || prompt.length > 4000 || /[\0]/.test(prompt)) throw new Error("invalid-prompt");
  if (effort && !/^[a-z-]+$/.test(effort)) throw new Error("unsupported-effort");
  return {
    project, codexPath, statusFile, model, prompt, sandbox, effort,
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
    const existing = completedTurns.get(turnKey(threadId, turnId));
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
    // 项目分组不是启动前置条件；无法确认时保留 cwd，不猜测 projectId。
    return "";
  }
}

export function openCodexDesktopThread(threadId, spawnImpl = spawn) {
  if (process.platform !== "win32" || !/^[0-9a-f-]{36}$/i.test(String(threadId || ""))) return false;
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

export async function runDesktopHandoff(rawRequest, dependencies = {}) {
  const request = normalizeDesktopHandoffRequest(rawRequest);
  const spawnImpl = dependencies.spawnImpl || spawn;
  const openThread = dependencies.openThread || openCodexDesktopThread;
  const now = dependencies.now || (() => Date.now());
  let threadId = "";
  let turnId = "";
  let child;
  const writeStatus = (status, extra = {}) => {
    atomicWriteJson(request.statusFile, {
      status, threadCreated: Boolean(threadId), threadId: threadId || "", turnId: turnId || "",
      at: now(), ...extra
    });
  };

  try {
    writeStatus("starting");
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
      threadId = typeof started?.thread?.id === "string" ? started.thread.id : "";
      if (!threadId) throw new Error("thread-start-returned-no-id");
      writeStatus("thread-created");

      const turnParams = {
        threadId,
        input: [{ type: "text", text: request.prompt, text_elements: [] }]
      };
      if (request.effort) turnParams.effort = request.effort;
      const turnStarted = await client.request("turn/start", turnParams);
      turnId = typeof turnStarted?.turn?.id === "string" ? turnStarted.turn.id : "";
      writeStatus("started", { desktopOpenRequested: request.openDesktop ? openThread(threadId) : false });
      const completed = await client.waitForTurn(threadId, turnId);
      const turnStatus = completed?.turn?.status || "completed";
      writeStatus(turnStatus === "completed" ? "completed" : "turn-ended", { turnStatus });
      return { ok: turnStatus === "completed", threadId, turnId, status: turnStatus };
    } finally {
      try { child.stdin.end(); } catch { /* 已关闭 */ }
    }
  } catch (error) {
    // 已创建 thread 后，任何失败都不能让父进程误判成“绝对无副作用”并重试。
    writeStatus(threadId ? "uncertain" : "failed", { error: cleanError(error) });
    return { ok: false, threadId, turnId, uncertain: Boolean(threadId), error: cleanError(error) };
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
