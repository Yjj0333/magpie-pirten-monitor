import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluateSessionStatus } from "./analyzer.mjs";
import { findRollout } from "./reconcile.mjs";
import { previewPirtenRedaction } from "../pirten.redaction.middleware.mjs";

export const AUTO_HANDOFF_MODES = Object.freeze(["preview", "semi", "auto"]);
export const AUTO_HANDOFF_BACKENDS = Object.freeze(["desktop", "terminal"]);
export const HANDOFF_RESUME_MESSAGE = "请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后，直接从「下一步」继续完成剩余任务。仅执行原任务授权范围内的工作，遇到需要用户确认的操作请停下说明。";
const DEFAULT_WORKER_PATH = fileURLToPath(new URL("./auto-handoff-worker.mjs", import.meta.url));
const REQUIRED_SECTIONS = ["当前总目标与验收标准", "已完成改动清单", "已运行验证与真实结果", "未完成事项与下一步第一条指令", "关键约束与已排雷结论"];
const MAX_HANDOFF_BYTES = 200_000;
const MAX_PROFILE_BYTES = 256_000;

export function normalizeAutoHandoffMode(value) {
  const mode = String(value || "preview").trim().toLowerCase();
  return AUTO_HANDOFF_MODES.includes(mode) ? mode : "preview";
}

export function normalizeAutoHandoffBackend(value) {
  const backend = String(value || "desktop").trim().toLowerCase();
  if (["terminal", "cli", "windows-terminal"].includes(backend)) return "terminal";
  return "desktop";
}

export function selectAutoHandoffBackend(profile, configured = "desktop") {
  // app-server 后台没有人工审批入口；保持原权限不变，需要交互时回退可见终端。
  return normalizeAutoHandoffBackend(configured) === "desktop" && profile?.approval === "never"
    ? "desktop" : "terminal";
}

export function normalizeAutoHandoffProjects(value) {
  const source = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\r?\n/) : [];
  const seen = new Set();
  const out = [];
  for (const item of source) {
    const project = typeof item === "string" ? item.trim() : "";
    if (!project) continue;
    const key = process.platform === "win32" ? project.toLowerCase() : project;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(project);
  }
  return out.slice(0, 16);
}

function existingFile(candidate) {
  if (!candidate || !path.isAbsolute(candidate)) return "";
  try {
    return fs.statSync(candidate).isFile() ? path.resolve(candidate) : "";
  } catch (error) {
    // Windows Store 应用执行别名（如 wt.exe）在 Node 下 stat 可能报 EACCES，
    // 但 lstat 与访问检查可用；仅对可访问的非空条目做回退。
    if (!error || (error.code !== "EACCES" && error.code !== "EPERM")) return "";
    try {
      const entry = fs.lstatSync(candidate);
      if (entry.size <= 0 && !entry.isSymbolicLink()) return "";
      fs.accessSync(candidate, fs.constants.F_OK);
      return path.resolve(candidate);
    } catch {
      return "";
    }
  }
}

/** 原生 Codex CLI 自动发现：显式配置 > PATH > Codex 桌面版随附副本。 */
export function findCodexExecutable(options = {}) {
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const candidates = [];
  if (options.explicitPath) candidates.push(options.explicitPath);
  if (env.CODEX_CLI_PATH) candidates.push(env.CODEX_CLI_PATH);
  for (const directory of String(env.PATH || "").split(path.delimiter)) {
    const clean = directory.replaceAll('"', "").trim();
    if (!clean || !path.isAbsolute(clean)) continue;
    candidates.push(path.join(clean, process.platform === "win32" ? "codex.exe" : "codex"));
  }
  if (process.platform === "win32") {
    candidates.push(
      path.join(home, ".codex", ".sandbox-bin", "codex.exe"),
      path.join(home, ".codex", "plugins", ".plugin-appserver", "codex.exe"),
      path.join(env.LOCALAPPDATA || "", "Programs", "Codex", "resources", "codex.exe"),
      path.join(env.ProgramFiles || "C:\\Program Files", "Codex", "resources", "codex.exe")
    );
  }
  for (const candidate of candidates) {
    const resolved = existingFile(candidate);
    if (resolved) return resolved;
  }
  return "";
}

export function findWindowsTerminalExecutable(env = process.env) {
  if (process.platform !== "win32") return "";
  return existingFile(path.join(env.LOCALAPPDATA || "", "Microsoft", "WindowsApps", "wt.exe"));
}

function readChunk(fd, start, length, buffer = Buffer.alloc(length)) {
  const bytes = fs.readSync(fd, buffer, 0, length, start);
  return buffer.subarray(0, bytes).toString("utf8");
}

function parseJsonLines(text) {
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // 首尾块可能被截断，忽略不完整行。
    }
  }
  return records;
}

/** 只读取会话元信息和权限上下文，不读取或上传交接正文。 */
export function readCodexSessionProfile(file) {
  if (!file) return null;
  let fd;
  try {
    const size = fs.statSync(file).size;
    fd = fs.openSync(file, "r");
    const first = parseJsonLines(readChunk(fd, 0, Math.min(size, MAX_PROFILE_BYTES)));
    const last = size > MAX_PROFILE_BYTES
      ? parseJsonLines(readChunk(fd, size - MAX_PROFILE_BYTES, MAX_PROFILE_BYTES))
      : first;
    const metadata = first.find(record => record.type === "session_meta")?.payload;
    const contexts = [...first, ...last].filter(record => record.type === "turn_context").map(record => record.payload || {});
    const turn = contexts.at(-1) || {};
    return {
      id: typeof metadata?.id === "string" ? metadata.id : "",
      cwd: typeof metadata?.cwd === "string" ? metadata.cwd : typeof turn.cwd === "string" ? turn.cwd : "",
      model: typeof turn.model === "string" ? turn.model : "",
      sandbox: turn.sandbox_policy?.type || turn.sandboxPolicy?.type || "",
      approval: turn.approval_policy || turn.approvalPolicy || "",
      effort: turn.effort || turn.model_reasoning_effort || ""
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function safeProject(value) {
  try {
    if (!path.isAbsolute(value)) return "";
    const resolved = fs.realpathSync(value);
    if (!fs.statSync(resolved).isDirectory() || resolved === path.parse(resolved).root) return "";
    return resolved;
  } catch {
    return "";
  }
}

function samePath(left, right) {
  const a = path.resolve(String(left || ""));
  const b = path.resolve(String(right || ""));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function validateProfile(profile) {
  if (!profile || !profile.cwd) return "missing-profile";
  if (!["read-only", "workspace-write", "danger-full-access"].includes(profile.sandbox)) return "unsupported-profile";
  if (!["never", "on-request"].includes(profile.approval)) return "unsupported-profile";
  return "";
}

export function buildWindowsTerminalHandoffCommand(candidate, dependencies = {}) {
  const project = safeProject(candidate.project);
  const codexPath = existingFile(dependencies.codexPath);
  const wtPath = existingFile(dependencies.wtPath);
  if (!project || !codexPath || !wtPath) throw new Error("cli-missing");
  const profileError = validateProfile(candidate.profile);
  if (profileError) throw new Error(profileError);
  const model = String(candidate.profile.model || `${candidate.provider}/${candidate.model || "gpt-6.3-astra"}`).trim();
  if (!/^[A-Za-z0-9_.:/-]+$/.test(model)) throw new Error("unsupported-model");
  const args = [
    "-w", "0", "new-tab", "--title", "Pirten 自动交接", "-d", project,
    codexPath, "-C", project, "-m", model, "-c", "model_provider=magpie",
    "-s", candidate.profile.sandbox, "-a", candidate.profile.approval
  ];
  if (/^[a-z-]+$/.test(candidate.profile.effort || "")) {
    args.push("-c", `model_reasoning_effort=${candidate.profile.effort}`);
  }
  args.push(HANDOFF_RESUME_MESSAGE);
  // Windows Terminal 会把分号当作命令分隔符；路径和参数绝不经 shell 拼接。
  if (args.some(arg => /[;\r\n\0]/.test(arg))) throw new Error("unsupported-path");
  return { backend: "terminal", executable: wtPath, args };
}

export function buildCodexDesktopHandoffCommand(candidate, dependencies = {}) {
  const project = safeProject(candidate.project);
  const codexPath = existingFile(dependencies.codexPath);
  const workerPath = existingFile(dependencies.workerPath || DEFAULT_WORKER_PATH);
  const rootDir = path.isAbsolute(dependencies.rootDir || "") ? path.resolve(dependencies.rootDir) : "";
  if (!project || !codexPath || !workerPath || !rootDir) throw new Error("desktop-api-missing");
  const profileError = validateProfile(candidate.profile);
  if (profileError) throw new Error(profileError);
  if (candidate.profile.approval !== "never") throw new Error("interactive-approval-requires-terminal");
  const model = String(candidate.profile.model || `${candidate.provider}/${candidate.model || "gpt-6.3-astra"}`).trim();
  if (!/^[A-Za-z0-9_.:/-]+$/.test(model)) throw new Error("unsupported-model");
  const effort = String(candidate.profile.effort || "");
  if (effort && !/^[a-z-]+$/.test(effort)) throw new Error("unsupported-effort");
  return {
    backend: "desktop",
    codexPath,
    workerPath,
    rootDir,
    nodePath: existingFile(dependencies.nodePath || process.execPath) || process.execPath,
    project,
    model,
    modelProvider: "magpie",
    sandbox: candidate.profile.sandbox,
    approval: candidate.profile.approval,
    effort,
    prompt: HANDOFF_RESUME_MESSAGE,
    candidateId: String(candidate.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64)
  };
}

export function buildAutoHandoffCommand(candidate, dependencies = {}) {
  const backend = selectAutoHandoffBackend(candidate.profile, dependencies.backend);
  return backend === "desktop"
    ? buildCodexDesktopHandoffCommand(candidate, dependencies)
    : buildWindowsTerminalHandoffCommand(candidate, dependencies);
}

async function wait(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

export async function launchCodexDesktopHandoff(command, spawnImpl = spawn) {
  const runId = crypto.randomUUID();
  const runDir = path.join(command.rootDir, "data", "auto-handoff-runs", runId);
  const requestFile = path.join(runDir, "request.json");
  const statusFile = path.join(runDir, "status.json");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(requestFile, JSON.stringify({
    codexPath: command.codexPath,
    project: command.project,
    model: command.model,
    modelProvider: command.modelProvider,
    sandbox: command.sandbox,
    approval: command.approval,
    effort: command.effort,
    prompt: command.prompt,
    openDesktop: true,
    statusFile
  }, null, 2), { encoding: "utf8", mode: 0o600 });

  let child;
  let spawnError = null;
  let exited = false;
  try {
    child = spawnImpl(command.nodePath, [command.workerPath, requestFile], {
      stdio: "ignore", windowsHide: true, shell: false, detached: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
    });
    child.once("error", error => { spawnError = error; });
    child.once("exit", () => { exited = true; });
    child.unref?.();
  } catch (error) {
    spawnError = error;
  }

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    let status = null;
    try { status = JSON.parse(fs.readFileSync(statusFile, "utf8")); } catch { /* 等待工作进程写入 */ }
    if (status?.status === "started" || status?.status === "completed" || status?.status === "turn-ended") {
      return { accepted: true, backend: "desktop", threadId: status.threadId || "", statusFile };
    }
    if (status?.status === "uncertain" || (exited && status?.threadCreated)) {
      return { accepted: true, backend: "desktop", uncertain: true, threadId: status.threadId || "", statusFile };
    }
    if (status?.status === "failed") {
      throw new Error(String(status.error || "desktop-handoff-failed").slice(0, 240));
    }
    if (spawnError) throw spawnError;
    if (exited) {
      // 状态文件缺失不代表绝对无副作用；进程一旦启动过，未知退出也按可能创建处理。
      return { accepted: true, backend: "desktop", uncertain: true, threadId: status?.threadId || "", statusFile };
    }
    await wait(100);
  }
  // 超时不能证明没有创建会话；按不确定成功处理，锁死重试入口。
  return { accepted: true, backend: "desktop", uncertain: true, statusFile };
}

export function launchAutoHandoff(command, spawnImpl = spawn) {
  return command.backend === "desktop"
    ? launchCodexDesktopHandoff(command, spawnImpl)
    : launchWindowsTerminal(command, spawnImpl);
}

export function launchWindowsTerminal(command, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawnImpl(command.executable, command.args, {
      stdio: "ignore", windowsHide: true, shell: false, detached: false
    });
    child.once("error", error => {
      if (!settled) { settled = true; reject(error); }
    });
    child.once("spawn", () => {
      if (!settled) { settled = true; resolve({ accepted: true }); }
    });
  });
}

function emptyLocks() {
  return { version: 1, sessions: {} };
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, value, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temp, file);
}

function shortId(id) {
  const text = String(id || "");
  return text.length > 12 ? text.slice(0, 6) + "…" + text.slice(-4) : text;
}

export function createAutoHandoffManager(config = {}) {
  const rootDir = config.rootDir;
  const clock = typeof config.now === "function" ? config.now : () => Date.now();
  const onChange = typeof config.onChange === "function" ? config.onChange : () => {};
  const executor = config.executor || launchAutoHandoff;
  const lockFile = path.join(rootDir, "data", "auto-handoff-locks.json");
  const watchers = new Map();
  const consumedApprovals = new Set();
  const pending = new Set();
  // 每次插件运行生成新标识；半自动确认必须带本次 runId，重启后遗留的旧确认自动失效。
  const runId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  let options = {};
  let state = { sessions: {}, rawToRoot: {} };
  let lastAction = null;
  let locksCorrupt = false;
  let locks = emptyLocks();
  try {
    if (fs.existsSync(lockFile)) {
      const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      if (!parsed || typeof parsed.sessions !== "object" || Array.isArray(parsed.sessions)) throw new Error("invalid");
      locks = { version: 1, sessions: parsed.sessions };
    }
  } catch {
    locksCorrupt = true;
  }

  function saveLocks() {
    atomicWrite(lockFile, JSON.stringify(locks, null, 2));
  }

  function dependencies() {
    return {
      codexPath: findCodexExecutable({ explicitPath: options.autoHandoffCodexPath, home: config.home }),
      wtPath: findWindowsTerminalExecutable(config.env || process.env),
      backend: normalizeAutoHandoffBackend(options.autoHandoffBackend),
      rootDir,
      workerPath: DEFAULT_WORKER_PATH,
      nodePath: process.execPath
    };
  }

  function setAction(type, message) {
    lastAction = { type, message, at: clock() };
  }

  function notify() {
    try { onChange(); } catch { /* 自动交接不能影响网关主链路 */ }
  }

  function track(promise) {
    pending.add(promise);
    promise.finally(() => pending.delete(pending)).catch(() => {});
    return promise;
  }

  function matchingSession(project) {
    const matches = [];
    const running = [];
    const archived = [];
    for (const session of Object.values(state.sessions || {})) {
      try {
        if (!session || session.kind === "background_memory") continue;
        if (!options.monitorProviders?.includes(session.provider)) continue;
        const rollout = findRollout(session, config.codexHome || path.join(config.home || os.homedir(), ".codex"));
        const profile = readCodexSessionProfile(rollout);
        if (!profile || profile.id !== (session.clientSessionId || session.id) || !samePath(profile.cwd, project)) continue;
        const status = evaluateSessionStatus(session, options, clock());
        const item = { session, profile, rollout, status };
        if (session.archived) archived.push(item);
        else if (session.inFlightCount > 0) running.push(item);
        else matches.push(item);
      } catch {
        // 单个客户端记录损坏时跳过，不影响其他会话。
      }
    }
    // 同项目有会话正在运行时，它才是当前原会话；绝不能越过它去匹配更早的空闲会话。
    if (running.length > 0) {
      running.sort((a, b) => (b.session.lastActivityAt || 0) - (a.session.lastActivityAt || 0));
      return { ...running[0], running: true };
    }
    matches.sort((a, b) => (b.session.lastActivityAt || 0) - (a.session.lastActivityAt || 0));
    if (matches.length > 1 && (matches[0].session.lastActivityAt || 0) - (matches[1].session.lastActivityAt || 0) < 300_000) {
      return { ambiguous: true };
    }
    if (matches.length > 0) return matches[0];
    if (archived.length > 0) return { archivedOnly: true, count: archived.length };
    return null;
  }

  function attachSession(candidate, match) {
    candidate.sessionId = match.session.id;
    candidate.clientSessionId = match.session.clientSessionId || match.session.id;
    candidate.provider = match.session.provider;
    candidate.model = match.session.primaryModel;
    candidate.profile = match.profile;
    candidate.backend = selectAutoHandoffBackend(match.profile, options.autoHandoffBackend);
  }

  function clearSession(candidate) {
    delete candidate.sessionId;
    delete candidate.clientSessionId;
    candidate.provider = "";
    candidate.model = "";
    candidate.profile = null;
    candidate.backend = "";
  }

  function validateCandidate(entry, candidate, text, initial = false) {
    candidate.canApprove = false;
    candidate.waitingKind = "";
    const missing = REQUIRED_SECTIONS.filter(section => !text.includes(section));
    if (missing.length > 0) {
      candidate.status = "blocked";
      candidate.reason = `HANDOFF.md 缺少 ${missing.length} 个必需小节`;
      notify();
      return;
    }
    let secretCount = 0;
    try {
      secretCount = previewPirtenRedaction({ input: text }).total;
    } catch {
      secretCount = 1;
    }
    if (secretCount > 0) {
      candidate.status = "blocked";
      candidate.reason = "交接文件疑似含敏感凭据，已停止自动交接";
      setAction("blocked", "交接文件疑似含敏感凭据，未启动任何进程");
      notify();
      return;
    }
    const match = matchingSession(entry.project);
    if (match?.ambiguous) {
      clearSession(candidate);
      candidate.status = "blocked";
      candidate.reason = "同一项目存在多个近期会话，无法安全确定原会话";
    } else if (match?.running) {
      attachSession(candidate, match);
      candidate.status = "waiting";
      candidate.waitingKind = "running";
      candidate.reason = "已识别原会话，但本轮请求仍在运行；等响应结束后再评估交接";
    } else if (match?.archivedOnly) {
      clearSession(candidate);
      candidate.status = "waiting";
      candidate.waitingKind = "unmatched";
      candidate.reason = `同项目有 ${match.count} 个会话已归档，不参与自动交接；请保留未归档的当前会话`;
    } else if (!match) {
      clearSession(candidate);
      candidate.status = "waiting";
      candidate.waitingKind = "unmatched";
      candidate.reason = "未找到同项目、属于监控范围的 Codex 会话";
    } else if (!match.status.isWarnHandoff && !match.status.isDangerLimit) {
      attachSession(candidate, match);
      candidate.status = "waiting";
      candidate.waitingKind = "threshold";
      candidate.reason = "已识别原会话，但尚未达到交接预警线（56 条目 / 67 次调用 / 180K 上下文任一）";
    } else {
      attachSession(candidate, match);
      const previousLock = locks.sessions[candidate.sessionId];
      const profileError = validateProfile(candidate.profile);
      const deps = dependencies();
      const backend = candidate.backend;
      if (previousLock && ["starting", "launched"].includes(previousLock.status)) {
        candidate.status = previousLock.status === "starting" ? "starting" : "launched";
        candidate.reason = "该原会话已有交接执行锁，不会重复启动";
      } else if (locksCorrupt) {
        candidate.status = "blocked";
        candidate.reason = "交接锁文件损坏，为避免重复启动已停止执行";
      } else if (profileError) {
        candidate.status = "blocked";
        candidate.reason = "无法确认原 Codex 会话的沙箱与审批权限";
      } else if (!deps.codexPath || (backend === "terminal" && !deps.wtPath)) {
        candidate.status = "blocked";
        candidate.reason = !deps.codexPath ? "未找到 Codex，请在设置中指定桌面版随附的 codex.exe" : "该会话需要交互审批，但未找到 Windows Terminal 回退入口";
      } else {
        candidate.status = "ready";
        const route = backend === "desktop" ? "Codex 桌面同协议接口" : "Windows Terminal 新标签页";
        candidate.reason = candidate.isNew ? `校验通过，将通过${route}交接` : `已有交接文件可预演或手动确认（${route}）；全自动不会补跑旧文件`;
        candidate.canApprove = options.autoHandoffMode === "semi";
      }
    }
    notify();
    if (candidate.status === "ready" && options.autoHandoffMode === "auto" && candidate.isNew && !initial) {
      track(executeCandidate(entry, candidate, true));
    }
  }

  function scanProject(entry, initial = false) {
    const file = path.join(entry.project, "HANDOFF.md");
    let text;
    let stat;
    try {
      stat = fs.statSync(file);
      if (!stat.isFile() || stat.size < 40 || stat.size > MAX_HANDOFF_BYTES) throw new Error("size");
      text = fs.readFileSync(file, "utf8");
    } catch {
      if (entry.candidate) {
        entry.candidate.status = "waiting";
        entry.candidate.reason = "等待有效 HANDOFF.md（40～200000 字节）";
        entry.candidate.canApprove = false;
      }
      notify();
      return;
    }
    const hash = crypto.createHash("sha256").update(text).digest("hex");
    if (entry.candidate?.hash === hash) {
      if (!["starting", "launched", "failed"].includes(entry.candidate.status)) {
        validateCandidate(entry, entry.candidate, text, initial);
      } else {
        notify();
      }
      return;
    }
    const candidate = {
      id: crypto.createHash("sha256").update(entry.project + "\0" + hash).digest("hex").slice(0, 24),
      project: entry.project,
      file,
      hash,
      mtime: stat.mtimeMs,
      observedAt: clock(),
      isNew: !initial,
      status: "checking",
      reason: "正在校验交接文件",
      canApprove: false
    };
    entry.candidate = candidate;
    validateCandidate(entry, candidate, text, initial);
  }

  async function executeCandidate(entry, candidate, automatic) {
    const mode = normalizeAutoHandoffMode(options.autoHandoffMode);
    if (mode === "preview" || (automatic && (mode !== "auto" || !candidate.isNew)) || (!automatic && mode === "preview")) return false;
    if (candidate.status !== "ready") return false;
    const previousLock = locks.sessions[candidate.sessionId];
    if (previousLock && ["starting", "launched"].includes(previousLock.status)) return false;
    if (locksCorrupt) return false;
    try {
      const current = fs.readFileSync(candidate.file, "utf8");
      const currentHash = crypto.createHash("sha256").update(current).digest("hex");
      if (currentHash !== candidate.hash) {
        scanProject(entry, false);
        return false;
      }
      const match = matchingSession(entry.project);
      const stillWarned = match && !match.ambiguous && !match.running && (match.status.isWarnHandoff || match.status.isDangerLimit);
      if (!stillWarned || match.session.id !== candidate.sessionId) {
        candidate.status = match?.ambiguous ? "blocked" : "waiting";
        candidate.canApprove = false;
        if (match?.running) {
          attachSession(candidate, match);
          candidate.waitingKind = "running";
          candidate.reason = "原会话正在运行（有在途请求），已取消本次交接";
        } else if (match?.ambiguous) {
          clearSession(candidate);
          candidate.reason = "执行前出现多个近期会话，已取消本次交接";
        } else {
          if (match?.session) attachSession(candidate, match);
          else clearSession(candidate);
          candidate.reason = "执行前原会话状态已变化，已取消本次交接";
        }
        notify();
        return false;
      }
      candidate.profile = match.profile;
      const command = buildAutoHandoffCommand(candidate, dependencies());
      candidate.backend = command.backend;
      locks.sessions[candidate.sessionId] = { candidateId: candidate.id, status: "starting", at: clock(), backend: command.backend };
      saveLocks();
      candidate.status = "starting";
      candidate.canApprove = false;
      candidate.reason = command.backend === "desktop" ? "正在通过 Codex app-server 创建新会话并发送首条交接任务" : "正在请求 Windows Terminal 打开新标签页";
      setAction("starting", command.backend === "desktop" ? "正在连接 Codex 桌面同协议接口，尚未确认新会话已经运行" : "正在请求打开新标签页，尚未确认新会话已经运行");
      notify();
      const launchResult = await executor(command);
      locks.sessions[candidate.sessionId] = { candidateId: candidate.id, status: "launched", at: clock(), backend: command.backend };
      saveLocks();
      candidate.status = "launched";
      candidate.reason = launchResult?.uncertain
        ? "桌面接口结果不完全明确，已按可能创建处理并阻止重试；请到 Codex 桌面端核对"
        : command.backend === "desktop"
          ? "已创建新 Codex 会话并发送首条交接任务，已请求桌面端打开，待核对"
          : "已请求 Windows Terminal 打开新标签页，待核对新会话是否读取 HANDOFF.md";
      candidate.isNew = false;
      setAction("launched", launchResult?.uncertain
        ? "桌面接口结果不完全明确，已阻止重复发送，请人工核对"
        : command.backend === "desktop" ? "已通过 Codex 接口发送交接任务，待核对；不会自动重复发送" : "已请求打开新标签页，待核对；不会自动重复发送");
      notify();
      return true;
    } catch (error) {
      if (candidate.sessionId) {
        locks.sessions[candidate.sessionId] = { candidateId: candidate.id, status: "failed", at: clock() };
        try { saveLocks(); } catch { /* 保留内存失败状态 */ }
      }
      candidate.status = "failed";
      candidate.canApprove = false;
      candidate.reason = candidate.backend === "desktop"
        ? "桌面接口启动失败，未自动重试；请检查 Codex、项目目录与权限配置"
        : "终端交接启动失败，未自动重试；请检查 CLI、项目目录与权限配置";
      setAction("failed", "启动失败，未自动重试：" + String(error?.message || "unknown").slice(0, 120));
      notify();
      return false;
    }
  }

  function configure(rawOptions = {}, nextState = state) {
    const previousMode = normalizeAutoHandoffMode(options.autoHandoffMode);
    options = rawOptions || {};
    const nextMode = normalizeAutoHandoffMode(options.autoHandoffMode);
    state = nextState || { sessions: {}, rawToRoot: {} };
    const selected = new Map();
    for (const rawProject of normalizeAutoHandoffProjects(options.autoHandoffProjects)) {
      const project = safeProject(rawProject);
      if (project) selected.set(project, true);
    }
    for (const [project, entry] of watchers) {
      if (selected.has(project)) continue;
      clearTimeout(entry.timer);
      entry.watch?.close();
      watchers.delete(project);
    }
    for (const project of selected.keys()) {
      if (watchers.has(project)) continue;
      const entry = { project, watch: null, timer: null, candidate: null };
      watchers.set(project, entry);
      scanProject(entry, true);
      try {
        entry.watch = fs.watch(project, (_event, filename) => {
          if (filename && String(filename).toLowerCase() !== "handoff.md") return;
          clearTimeout(entry.timer);
          entry.timer = setTimeout(() => scanProject(entry, false), 400);
          entry.timer.unref?.();
        });
        entry.watch.on("error", () => {
          setAction("watch-error", "项目监听中断；请检查目录权限");
          notify();
        });
      } catch {
        setAction("watch-error", "无法监听项目目录；仅保留定时扫描");
      }
    }
    for (const entry of watchers.values()) {
      if (nextMode === "auto" && previousMode !== "auto" && entry.candidate) {
        // 切到全自动的那一刻建立新基线：此前在预演/半自动下出现的文件不补跑。
        entry.candidate.isNew = false;
      }
      if (!entry.candidate) continue;
      entry.candidate.canApprove = entry.candidate.status === "ready" && options.autoHandoffMode === "semi";
    }
    const approval = typeof options.autoHandoffApproveId === "string" ? options.autoHandoffApproveId.trim() : "";
    if (approval && !consumedApprovals.has(approval)) {
      consumedApprovals.add(approval);
      const separator = approval.indexOf(":");
      const approvalRunId = separator > 0 ? approval.slice(0, separator) : "";
      const candidateId = separator > 0 ? approval.slice(separator + 1) : "";
      const currentRun = approvalRunId === runId;
      const entry = currentRun ? [...watchers.values()].find(item => item.candidate?.id === candidateId) : null;
      if (currentRun && entry && options.autoHandoffMode === "semi") track(executeCandidate(entry, entry.candidate, false));
      else if (!currentRun) setAction("approval-skipped", "旧运行的确认已失效并被忽略，请在当前面板重新确认");
      else setAction("approval-skipped", "确认请求已消费，但候选已变化、无效或不处于半自动模式");
    }
    notify();
  }

  function tick(nextState = state) {
    state = nextState || state;
    for (const entry of watchers.values()) scanProject(entry, false);
  }

  function getView() {
    const deps = dependencies();
    return {
      mode: normalizeAutoHandoffMode(options.autoHandoffMode),
      backend: normalizeAutoHandoffBackend(options.autoHandoffBackend),
      runId,
      dependencies: {
        codexFound: Boolean(deps.codexPath),
        desktopProtocolFound: Boolean(deps.codexPath && existingFile(DEFAULT_WORKER_PATH)),
        terminalFound: Boolean(deps.wtPath),
        terminalRequired: normalizeAutoHandoffBackend(options.autoHandoffBackend) === "terminal",
        codexPath: deps.codexPath,
        terminalPath: deps.wtPath
      },
      projects: [...watchers.values()].map(entry => ({
        project: entry.project,
        watching: Boolean(entry.watch),
        candidate: entry.candidate ? {
          id: entry.candidate.id,
          session: shortId(entry.candidate.sessionId),
          sessionShortId: shortId(entry.candidate.sessionId),
          provider: entry.candidate.provider || "",
          model: entry.candidate.model || "",
          backend: entry.candidate.backend || "",
          profile: entry.candidate.profile ? {
            model: entry.candidate.profile.model || "",
            sandbox: entry.candidate.profile.sandbox || "",
            approval: entry.candidate.profile.approval || "",
            effort: entry.candidate.profile.effort || ""
          } : null,
          status: entry.candidate.status,
          waitingKind: entry.candidate.waitingKind || "",
          reason: entry.candidate.reason,
          canApprove: entry.candidate.canApprove === true,
          isNew: entry.candidate.isNew === true,
          mtime: entry.candidate.mtime,
          updatedAt: entry.candidate.observedAt
        } : null
      })),
      lastAction,
      locksCorrupt
    };
  }

  async function drain() {
    await Promise.all([...pending]);
  }

  function dispose() {
    for (const entry of watchers.values()) {
      clearTimeout(entry.timer);
      entry.watch?.close();
    }
    watchers.clear();
  }

  return { configure, tick, getView, drain, dispose };
}
