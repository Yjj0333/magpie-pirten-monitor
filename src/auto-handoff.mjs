import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { evaluateSessionStatus } from "./analyzer.mjs";
import { findRollout } from "./reconcile.mjs";
import { inspectHandoffFile, sensitiveCredentialCount, validateHandoffText } from "./handoff-file.mjs";

export const AUTO_HANDOFF_MODES = Object.freeze(["preview", "semi", "auto"]);
export const AUTO_HANDOFF_BACKENDS = Object.freeze(["desktop", "orca", "terminal"]);
export function formatHandoffThresholdTokens(value) {
  const n = Math.max(1, Math.round(Number(value) || 212500));
  if (n < 1000) return String(n);
  const k = n / 1000;
  return (Number.isInteger(k) ? String(k) : String(Number(k.toFixed(1)))) + "K";
}

export function handoffThresholdInfo(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const read = (value, fallback, minimum) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= minimum ? Math.round(n) : fallback;
  };
  const turns = read(opts.warnTurns, 85, 1);
  const calls = read(opts.warnCalls, 85, 1);
  const tokens = read(opts.warnTokens, 212500, 1000);
  const tokensLabel = formatHandoffThresholdTokens(tokens);
  return { turns, calls, tokens, tokensLabel, triplet: `${turns}/${calls}/${tokensLabel}`, spaced: `${turns} 轮/${calls} 次/${tokensLabel}` };
}

export function buildHandoffWriteMessage(options = {}) {
  const info = handoffThresholdInfo(options);
  return "当前会话已达到建议交接条件（" + info.turns + " 轮 / " + info.calls + " 次调用预警线或 " + info.tokensLabel + " tokens 上下文阈值，满足任一即可）。请立即停止开启新的重构或扩展任务，将手头正在进行的最小改动收尾到可编译/可定位状态，并在项目根目录创建或覆盖写入 `HANDOFF.md`，必须完整包含以下 5 节（严禁写入任何真实 API Key、Token 或私钥）：\n\n" +
    "1. **当前总目标与验收标准**（一句话说明最终要做成什么、怎么算通过）\n" +
    "2. **已完成改动清单**（精确列出改过的文件路径、关键函数/符号与改动要点）\n" +
    "3. **已运行验证与真实结果**（已执行的命令、通过项、当前仍存在的失败点与原样报错摘要）\n" +
    "4. **未完成事项与下一步第一条指令**（按顺序写明新会话接手后立刻要做的 1~3 步）\n" +
    "5. **关键约束与已排雷结论**（明确不能碰的边界、已经试过但行不通的方案）\n\n" +
    "写完 `HANDOFF.md` 后请立即停下并告知我开新会话续接，不要再继续执行后续步骤。";
}

export const HANDOFF_WRITE_MESSAGE = buildHandoffWriteMessage();
export const HANDOFF_RESUME_MESSAGE = "请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后，直接从「下一步」继续完成剩余任务。仅执行原任务授权范围内的工作，遇到需要用户确认的操作请停下说明。";
const DEFAULT_WORKER_PATH = fileURLToPath(new URL("./auto-handoff-worker.mjs", import.meta.url));
const MAX_PROFILE_BYTES = 256_000;
const PROJECT_HANDOFF_COOLDOWN_MS = 60_000;
const HANDOFF_RECOVERY_NUDGE_WAIT_MS = 8 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDOFF_PROGRESS = Object.freeze({
  "starting": "正在准备交接（先让原会话执行催写并写好 HANDOFF.md）",
  "interrupt-before-nudge": "原会话本轮仍在运行，已先打断当前回合，准备发送催写 HANDOFF.md 指令",
  "nudge-started": "已向原会话发送催写 HANDOFF.md 指令，等待本轮完成（写完 HANDOFF.md 后停下）",
  "nudge-completed": "原会话已完成催写，正在校验新的 HANDOFF.md",
  "handoff-validated": "交接上下文已就绪，正在创建新会话",
  "thread-created": "新会话已创建，正在发送续接任务"
});

// 只有「还没接触原会话」的早夭失败才允许全自动模式冷却后重试。
// 一旦 worker 进入停止/催写/续接阶段后失败，或报错来自发送未确认 / HANDOFF 校验 / 禁用兜底提示词，
// 都可能已经在原会话里留下动作，自动重试会重复催写；必须停下来等用户点击“允许重试”。
export function isAutoRetryableHandoffFailure(lock = {}) {
  if (!lock || typeof lock !== "object") return true;
  if (lock.newThreadId) return false;
  if (lock.retryable === false) return false;
  const stage = String(lock.stage || "").trim().toLowerCase();
  if (stage && stage !== "init") return false;
  if (lock.nudgeSent === true) return false;
  const message = String(lock.error || "");
  if (/已禁用插件兜底续接提示词|未完整产出 HANDOFF\.md|未写出更新的 HANDOFF\.md|send-unconfirmed|未能真实发送进桌面原会话|未确认消息已提交|按配置直接以本地最新记录续接|催写/.test(message)) {
    return false;
  }
  return true;
}

// 催写次数只统计「确认已真实发进原会话」的催写。
// 旧版（v0.1.28 及以前）的锁在启动 worker 前就预加 1 次，导致草稿占用等未发出的失败也被计入。
// 读取旧锁时扣掉那次预加，并按 nudgeSent 是否确认发出补回真实次数；新锁带 nudgeCountVersion:2，直接采信。
export function effectiveNudgeAttempts(lock = {}, extraSent = false) {
  const raw = Math.max(0, Number(lock?.nudgeAttempts || 0));
  const sent = extraSent === true || lock?.nudgeSent === true;
  if (Number(lock?.nudgeCountVersion || 0) >= 2) return raw + (extraSent === true ? 1 : 0);
  if (lock?.status === "starting" || lock?.status === "failed") {
    return Math.max(0, raw - 1) + (sent ? 1 : 0);
  }
  return raw + (extraSent === true ? 1 : 0);
}

export function normalizeAutoHandoffMode(value) {
  const mode = String(value || "preview").trim().toLowerCase();
  return AUTO_HANDOFF_MODES.includes(mode) ? mode : "preview";
}

export function normalizeAutoHandoffBackend(value) {
  const backend = String(value || "desktop").trim().toLowerCase();
  if (["orca", "orca-chat"].includes(backend)) return "orca";
  if (["terminal", "cli", "windows-terminal"].includes(backend)) return "terminal";
  return "desktop";
}

export function normalizeAutoHandoffBackends(raw = {}) {
  if (Array.isArray(raw.autoHandoffBackends)) {
    const out = [];
    for (const item of raw.autoHandoffBackends) {
      const b = normalizeAutoHandoffBackend(item);
      if (!out.includes(b)) out.push(b);
    }
    if (out.length > 0) return out;
  }
  return [normalizeAutoHandoffBackend(raw.autoHandoffBackend)];
}

/** 桌面端 App 自己打开的会话（含它续聊时写入的新 turn_context）。 */
export function isDesktopAppSession(profile) {
  const origin = String(profile?.originator || "");
  const sourceKind = String(profile?.source || "");
  return origin === "codex_work_desktop" || origin === "Codex Desktop" ||
    (sourceKind === "vscode" && origin !== "codex-tui");
}

export function selectAutoHandoffBackend(profile, configured = "desktop") {
  const backend = normalizeAutoHandoffBackend(configured);
  if (backend === "orca") return "orca";
  if (backend !== "desktop") return "terminal";
  // v0.1.19 起桌面接口通过桌面 App 原生输入框（UIA）向原会话催写，审批由桌面 App 自己的弹窗处理；
  // 桌面端会话在 App 里续聊后会被记成 on-request + workspace-write，不能再拿 approval=never 把它挡掉。
  // 非桌面端会话不在桌面 App 里，仍需 never 才可被后台驱动，否则回退可见终端。
  if (profile?.approval === "never") return "desktop";
  if (profile?.approval === "on-request" && isDesktopAppSession(profile)) return "desktop";
  return "terminal";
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

export function normalizeAutoHandoffDisabledSessions(value) {
  const source = Array.isArray(value) ? value : (typeof value === "string" ? [value] : []);
  const seen = new Set();
  const out = [];
  for (const item of source) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(0, 256);
}

function autoHandoffDisabledSet(opts) {
  return new Set(normalizeAutoHandoffDisabledSessions(opts && opts.autoHandoffDisabledSessions));
}

function isCandidateAutoHandoffDisabled(candidate, disabledSet) {
  if (!candidate) return false;
  const ids = [candidate.sessionId, candidate.clientSessionId, candidate.threadId].filter(Boolean).map(String);
  return ids.some(id => disabledSet.has(id));
}

const AUTO_HANDOFF_DISABLED_REASON = "已终止该对话的自动交接（不会自动催写、重试或新建会话；可点“恢复自动交接”重新启用）";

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

function envPathValue(env) {
  return env.PATH || env.Path || env.path || "";
}

function systemToolPath(relativePath, fallbackName) {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const full = path.join(root, relativePath);
  return fs.statSync(full, { throwIfNoEntry: false })?.isFile() ? full : fallbackName;
}

// Bun 在 Windows 下只继承 "Path" 时 execFileSync 找不到命令；补齐大写 PATH 兼容。
if (process.platform === "win32" && !process.env.PATH && process.env.Path) {
  try { process.env.PATH = process.env.Path; } catch { /* 环境只读时由调用点显式处理 */ }
}

/** 原生 Codex CLI 自动发现：显式配置 > PATH > Codex 桌面版随附副本。 */
export function findCodexExecutable(options = {}) {
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const candidates = [];
  if (options.explicitPath) candidates.push(options.explicitPath);
  if (env.CODEX_CLI_PATH) candidates.push(env.CODEX_CLI_PATH);
  for (const directory of String(envPathValue(env)).split(path.delimiter)) {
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

let orcaRegistryCache = { key: "", at: 0, value: "" };
let orcaResolvedCache = { key: "", at: 0, value: "" };

function findWindowsOrcaViaProcess() {
  if (process.platform !== "win32") return "";
  let output = "";
  try {
    output = execFileSync(systemToolPath("System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell.exe"), [
      "-NoProfile", "-NonInteractive", "-Command",
      "(Get-Process Orca -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)"
    ], { encoding: "utf8", timeout: 4000, windowsHide: true, env: { ...process.env, PATH: envPathValue(process.env) } });
  } catch (error) {
    output = typeof error?.stdout === "string" ? error.stdout : "";
  }
  const exePath = String(output || "").trim().split(/\r?\n/)[0]?.trim();
  if (!exePath || !/^Orca\.exe$/i.test(path.basename(exePath))) return "";
  return existingFile(path.join(path.dirname(exePath), "resources", "bin", "orca.exe"));
}

function findWindowsOrcaViaRegistry(env) {
  // 测试与隔离环境通常不提供 APPDATA；没有真实注册表上下文时不做系统级探测。
  if (process.platform !== "win32" || !env?.APPDATA) return "";
  const key = [env.APPDATA, env.LOCALAPPDATA || "", env.ProgramFiles || ""].join("|");
  const now = Date.now();
  if (orcaRegistryCache.key === key && now - orcaRegistryCache.at < (orcaRegistryCache.value ? 10 * 60_000 : 15_000)) {
    return orcaRegistryCache.value;
  }
  let value = "";
  const roots = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
  ];
  const regExe = systemToolPath("System32\\reg.exe", "reg.exe");
  for (const root of roots) {
    let output = "";
    try {
      output = execFileSync(regExe, ["query", root, "/s", "/f", "Orca.exe", "/d"], {
        encoding: "utf8", timeout: 5000, windowsHide: true,
        env: { ...process.env, ...env, PATH: envPathValue(env) || envPathValue(process.env) }
      });
    } catch (error) {
      output = typeof error?.stdout === "string" ? error.stdout : "";
    }
    if (!output) continue;
    const directories = new Set();
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(/\b(?:DisplayIcon|UninstallString|QuietUninstallString)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i);
      if (!match) continue;
      const raw = match[1].trim().replace(/^"|"$/g, "").replace(/,\s*-?\d+\s*$/, "").trim();
      if (!raw || !/Orca(?:\.exe|\s+Uninstall[^\\/]*\.exe)$/i.test(raw)) continue;
      const installDir = path.dirname(path.resolve(raw));
      if (installDir) directories.add(installDir);
    }
    for (const dir of directories) {
      const cli = existingFile(path.join(dir, "resources", "bin", "orca.exe"));
      if (cli) { value = cli; break; }
    }
    if (value) break;
  }
  orcaRegistryCache = { key, at: now, value };
  return value;
}

/** Orca CLI 自动发现：显式配置 > 环境变量 > PATH > 系统安装位置 > 运行中进程 > Windows 注册表卸载项。 */
export function findOrcaExecutable(options = {}) {
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const cacheKey = [options.explicitPath || "", env.ORCA_CLI_PATH || "", envPathValue(env), env.LOCALAPPDATA || "", options.allowRegistry].join("|");
  const now = Date.now();
  if (orcaResolvedCache.key === cacheKey && now - orcaResolvedCache.at < (orcaResolvedCache.value ? 10 * 60_000 : 15_000)) {
    return orcaResolvedCache.value;
  }
  const candidates = [];
  if (options.explicitPath) candidates.push(options.explicitPath);
  if (env.ORCA_CLI_PATH) candidates.push(env.ORCA_CLI_PATH);
  const exeName = process.platform === "win32" ? "orca.exe" : "orca";
  for (const directory of String(envPathValue(env)).split(path.delimiter)) {
    const clean = directory.replaceAll('"', "").trim();
    if (!clean || !path.isAbsolute(clean)) continue;
    candidates.push(path.join(clean, exeName));
    if (process.platform === "win32") candidates.push(path.join(clean, "resources", "bin", "orca.exe"));
  }
  if (process.platform === "win32") {
    const local = env.LOCALAPPDATA || "";
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    candidates.push(
      path.join(local, "Programs", "Orca", "resources", "bin", "orca.exe"),
      path.join(local, "Programs", "orca", "resources", "bin", "orca.exe"),
      path.join(programFiles, "Orca", "resources", "bin", "orca.exe")
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Orca.app/Contents/Resources/bin/orca",
      path.join(home, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca")
    );
  } else {
    candidates.push(
      "/opt/Orca/resources/bin/orca",
      "/opt/orca/resources/bin/orca",
      "/usr/local/bin/orca",
      "/usr/bin/orca"
    );
  }
  for (const candidate of candidates) {
    const resolved = existingFile(candidate);
    if (resolved) {
      orcaResolvedCache = { key: cacheKey, at: now, value: resolved };
      return resolved;
    }
  }
  if (options.allowRegistry !== false) {
    const viaProcess = findWindowsOrcaViaProcess();
    if (viaProcess) {
      orcaResolvedCache = { key: cacheKey, at: now, value: viaProcess };
      return viaProcess;
    }
    const viaRegistry = findWindowsOrcaViaRegistry(env);
    if (viaRegistry) {
      orcaResolvedCache = { key: cacheKey, at: now, value: viaRegistry };
      return viaRegistry;
    }
  }
  orcaResolvedCache = { key: cacheKey, at: now, value: "" };
  return "";
}

function orcaDataDirectories(options = {}) {
  if (Array.isArray(options.dataDirs) && options.dataDirs.length > 0) return options.dataDirs;
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  if (process.platform === "win32") {
    const appData = env.APPDATA || "";
    return appData ? [path.join(appData, "Orca"), path.join(appData, "orca")] : [];
  }
  if (process.platform === "darwin") return [path.join(home, "Library", "Application Support", "Orca")];
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [path.join(configHome, "Orca"), path.join(configHome, "orca")];
}

let bunDatabaseClass;
let bunSqliteChecked = false;

function loadBunDatabaseClass() {
  if (bunSqliteChecked) return bunDatabaseClass;
  bunSqliteChecked = true;
  try {
    const require = createRequire(import.meta.url);
    bunDatabaseClass = require("bun:sqlite").Database || null;
  } catch {
    bunDatabaseClass = null;
  }
  return bunDatabaseClass;
}

/** 只读查询本机 Orca 的会话映射：Codex thread id ↔ Orca 会话，并区分聊天/终端代理。 */
export function findOrcaSessionLookupForThread(threadId, options = {}) {
  const id = String(threadId || "").trim();
  if (!UUID_RE.test(id)) return { orcaSessionId: "", modality: "" };
  const Database = loadBunDatabaseClass();
  if (!Database) return { orcaSessionId: "", modality: "" };
  for (const dir of orcaDataDirectories(options)) {
    const domainDb = path.join(dir, "agent-session-domain.db");
    if (existingFile(domainDb)) {
      let db;
      try {
        db = new Database(domainDb, { readonly: true });
        const row = db.query("SELECT session_id FROM agent_session_records WHERE adopted_native_id = ? LIMIT 1").get(id);
        if (row && typeof row.session_id === "string" && UUID_RE.test(row.session_id)) {
          return { orcaSessionId: row.session_id, modality: "chat" };
        }
      } catch {
        // 数据库迁移或暂时不可读时继续尝试终端代理身份库。
      } finally {
        try { db?.close(); } catch { /* 已关闭 */ }
      }
    }
    const identitiesDb = path.join(dir, "agent-hooks", "agent-identities.db");
    if (existingFile(identitiesDb)) {
      let db;
      try {
        db = new Database(identitiesDb, { readonly: true });
        const row = db.query("SELECT orca_session_id FROM provider_links WHERE provider_session_id = ? AND lower(agent) = 'codex' ORDER BY rowid DESC LIMIT 1").get(id);
        if (row && typeof row.orca_session_id === "string" && UUID_RE.test(row.orca_session_id)) {
          return { orcaSessionId: row.orca_session_id, modality: "terminal" };
        }
      } catch {
        // 终端的身份钩子库不存在或尚未生成时视为未匹配。
      } finally {
        try { db?.close(); } catch { /* 已关闭 */ }
      }
    }
  }
  return { orcaSessionId: "", modality: "" };
}

export function findOrcaSessionIdForThread(threadId, options = {}) {
  return findOrcaSessionLookupForThread(threadId, options).orcaSessionId;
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
      originator: typeof metadata?.originator === "string" ? metadata.originator : "",
      source: typeof metadata?.source === "string" ? metadata.source : "",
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
  // 原会话的审批策略不限制桌面接口：催写走桌面 App 原生输入框，on-request 由 App 自己弹窗确认。
  // 但新会话由临时 app-server 无头创建、没有任何审批入口，必须固定以 approval=never 创建。
  const oldThreadId = String(candidate.clientSessionId || candidate.sessionId || "").trim();
  if (!UUID_RE.test(oldThreadId)) throw new Error("原会话 ID 无效，无法发送催写指令");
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
    oldThreadId,
    model,
    modelProvider: "magpie",
    sandbox: candidate.profile.sandbox,
    approval: "never",
    effort,
    nudgePrompt: buildHandoffWriteMessage(dependencies),
    prompt: HANDOFF_RESUME_MESSAGE,
    codexHome: dependencies.codexHome || "",
    sessionTitle: String(candidate.sessionTitle || ""),
    totalCalls: Number(candidate.totalCalls) || 0,
    maxCalls: Math.min(100, Math.max(1, Number(dependencies.maxCalls) || 100)),
    candidateId: String(candidate.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64)
  };
}

export function buildOrcaHandoffCommand(candidate, dependencies = {}) {
  const project = safeProject(candidate.project);
  const orcaPath = existingFile(dependencies.orcaPath);
  const workerPath = existingFile(dependencies.workerPath || DEFAULT_WORKER_PATH);
  const rootDir = path.isAbsolute(dependencies.rootDir || "") ? path.resolve(dependencies.rootDir) : "";
  if (!project || !orcaPath || !workerPath || !rootDir) throw new Error("orca-cli-missing");
  const profileError = validateProfile(candidate.profile);
  if (profileError) throw new Error(profileError);
  if (candidate.profile.approval !== "never") throw new Error("interactive-approval-requires-terminal");
  const oldThreadId = String(candidate.clientSessionId || candidate.sessionId || "").trim();
  if (!UUID_RE.test(oldThreadId)) throw new Error("原会话 ID 无效，无法发送催写指令");
  const orcaSessionId = String(candidate.orcaSessionId || "").trim();
  if (!candidate.resumeFromExistingHandoff && !UUID_RE.test(orcaSessionId)) throw new Error("未找到该 Codex 会话对应的 Orca 会话");
  const modality = candidate.orcaModality === "terminal" ? "terminal" : candidate.orcaModality === "chat" ? "chat" : (candidate.resumeFromExistingHandoff ? "terminal" : "chat");
  const orcaTargetSurface = ["chat", "terminal"].includes(candidate.orcaTargetSurface)
    ? candidate.orcaTargetSurface : modality;
  return {
    backend: "orca",
    orcaPath,
    workerPath,
    rootDir,
    nodePath: existingFile(dependencies.nodePath || process.execPath) || process.execPath,
    project,
    oldThreadId,
    orcaSessionId,
    modality,
    orcaTargetSurface,
    nudgePrompt: buildHandoffWriteMessage(dependencies),
    prompt: HANDOFF_RESUME_MESSAGE,
    codexHome: dependencies.codexHome || "",
    sessionTitle: String(candidate.sessionTitle || ""),
    totalCalls: Number(candidate.totalCalls) || 0,
    maxCalls: Math.min(100, Math.max(1, Number(dependencies.maxCalls) || 100)),
    candidateId: String(candidate.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64)
  };
}

export function buildAutoHandoffCommand(candidate, dependencies = {}) {
  // 优先使用 validateCandidate 已分配的后端（多选时按会话归属分配给 orca/desktop，单值字段只是兜底默认）。
  const backend = ["desktop", "orca", "terminal"].includes(candidate?.backend)
    ? candidate.backend
    : selectAutoHandoffBackend(candidate.profile, dependencies.backend);
  if (backend === "orca") return buildOrcaHandoffCommand(candidate, dependencies);
  return backend === "desktop"
    ? buildCodexDesktopHandoffCommand(candidate, dependencies)
    : buildWindowsTerminalHandoffCommand(candidate, dependencies);
}

async function wait(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

const DESKTOP_HANDOFF_TIMEOUT_MS = 25 * 60_000;

export async function launchCodexDesktopHandoff(command, spawnImpl = spawn, onProgress = null) {
  return launchHandoffWorker(command, spawnImpl, onProgress);
}

async function launchHandoffWorker(command, spawnImpl = spawn, onProgress = null) {
  if (command.signal?.aborted) throw createHandoffCanceledError();
  const runId = crypto.randomUUID();
  const runDir = path.join(command.rootDir, "data", "auto-handoff-runs", runId);
  const requestFile = path.join(runDir, "request.json");
  const statusFile = path.join(runDir, "status.json");
  fs.mkdirSync(runDir, { recursive: true });
  const request = command.backend === "orca" ? {
    backend: "orca",
    orcaPath: command.orcaPath,
    project: command.project,
    oldThreadId: command.oldThreadId,
    orcaSessionId: command.orcaSessionId,
    modality: command.modality || "chat",
    orcaTargetSurface: command.orcaTargetSurface || command.modality || "chat",
    nudgePrompt: command.nudgePrompt,
    prompt: command.prompt,
    nudgeFirst: command.nudgeFirst !== false,
    resumeFromExistingHandoff: command.resumeFromExistingHandoff === true,
    codexHome: command.codexHome || "",
    sessionTitle: command.sessionTitle || "",
    totalCalls: Number(command.totalCalls) || 0,
    maxCalls: Math.min(100, Math.max(1, Number(command.maxCalls) || 100)),
    statusFile
  } : {
    codexPath: command.codexPath,
    project: command.project,
    oldThreadId: command.oldThreadId,
    model: command.model,
    modelProvider: command.modelProvider,
    sandbox: command.sandbox,
    approval: command.approval,
    effort: command.effort,
    nudgePrompt: command.nudgePrompt,
    prompt: command.prompt,
    nudgeFirst: command.nudgeFirst !== false,
    resumeFromExistingHandoff: command.resumeFromExistingHandoff === true,
    codexHome: command.codexHome || "",
    sessionTitle: command.sessionTitle || "",
    totalCalls: Number(command.totalCalls) || 0,
    maxCalls: Math.min(100, Math.max(1, Number(command.maxCalls) || 100)),
    openDesktop: command.openDesktop === true,
    statusFile
  };
  fs.writeFileSync(requestFile, JSON.stringify(request, null, 2), { encoding: "utf8", mode: 0o600 });

  let child;
  let spawnError = null;
  let exited = false;
  let startedAtMs = 0;
  let lastPidCheckAt = 0;
  try {
    child = spawnImpl(command.nodePath, [command.workerPath, requestFile], {
      stdio: "ignore", windowsHide: true, shell: false, detached: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
    });
    child.once("error", error => { spawnError = error; });
    child.once("exit", () => { exited = true; });
    startedAtMs = Date.now();
    child.unref?.();
    if (child?.pid) {
      try {
        fs.writeFileSync(path.join(runDir, "worker.json"), JSON.stringify({ pid: child.pid, runId, startedAt: Date.now() }), { encoding: "utf8" });
      } catch { /* 写 pid 元数据失败不影响交接 */ }
    }
  } catch (error) {
    spawnError = error;
  }

  let lastProgress = "";
  const deadline = Date.now() + DESKTOP_HANDOFF_TIMEOUT_MS;
  const backend = command.backend === "orca" ? "orca" : "desktop";
  const workerPid = Number(child?.pid || 0);
  const signal = command.signal || null;
  let canceledByUser = false;
  const onAbort = () => {
    canceledByUser = true;
    if (workerPid > 0) terminateProcessTree(workerPid);
    try { child?.kill?.(); } catch { /* 已退出 */ }
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const cleanupSignal = () => signal?.removeEventListener?.("abort", onAbort);
  let latestStatus = null;
  try {
  while (Date.now() < deadline) {
    if (signal?.aborted || canceledByUser) throw createHandoffCanceledError();
    // 主动探活真实子进程 PID（Bun detached+unref 下 exit 回调可能不触发，不能只靠内存 exited 变量空等 25 分钟）。
    const nowMs = Date.now();
    if (!exited && workerPid > 0 && nowMs - startedAtMs > 5000 && nowMs - lastPidCheckAt >= 2000) {
      lastPidCheckAt = nowMs;
      if (!isPidAlive(workerPid)) exited = true;
    }
    let status = null;
    try { status = JSON.parse(fs.readFileSync(statusFile, "utf8")); } catch { /* 等待工作进程写入 */ }
    if (status) latestStatus = status;
    if (status?.status && HANDOFF_PROGRESS[status.status] && status.status !== lastProgress) {
      lastProgress = status.status;
      try { onProgress?.(status.status, status); } catch { /* 进度回调失败不影响执行 */ }
    }
    if (status?.status === "canceled") {
      throw createHandoffCanceledError();
    }
    if (status?.status === "started" || status?.status === "completed" || status?.status === "turn-ended") {
      return { accepted: true, backend, threadId: status.threadId || "", statusFile, handoffMode: status.handoffMode || "", turnStatus: status.turnStatus || "", originalStopped: status.originalStopped !== false, nudgeSent: status.nudgeSent === true };
    }
    if (status?.status === "uncertain" || (exited && status?.threadCreated)) {
      return { accepted: true, backend, uncertain: true, threadId: status.threadId || "", statusFile, nudgeSent: status.nudgeSent === true };
    }
    if (status?.status === "failed") {
      const failure = new Error(String(status.error || (backend === "orca" ? "orca-handoff-failed" : "desktop-handoff-failed")).slice(0, 240));
      failure.handoffStage = String(status.stage || "");
      failure.handoffNudgeSent = status.nudgeSent === true;
      throw failure;
    }
    if (spawnError) throw spawnError;
    if (exited) {
      if (status?.threadCreated) {
        return { accepted: true, backend, uncertain: true, threadId: status?.threadId || "", statusFile };
      }
      // 真实子进程已退出且明确未创建新会话（worker 早夭）：立即抛错让外层释放锁并进入可恢复流程，不再空等到超时。
      if (workerPid > 0) {
        const exitError = new Error("交接工作进程未完成续接即提前退出（未创建新会话）");
        exitError.handoffStage = String(latestStatus?.stage || "");
        exitError.handoffNudgeSent = latestStatus?.nudgeSent === true;
        throw exitError;
      }
      return { accepted: true, backend, uncertain: true, threadId: status?.threadId || "", statusFile };
    }
    await wait(100);
  }
  if (latestStatus?.threadCreated) {
    return { accepted: true, backend, uncertain: true, statusFile, nudgeSent: latestStatus.nudgeSent === true };
  }
  const timeoutError = new Error("交接等待超时且未确认创建新会话");
  timeoutError.handoffStage = String(latestStatus?.stage || "");
  timeoutError.handoffNudgeSent = latestStatus?.nudgeSent === true;
  throw timeoutError;
  } finally {
    cleanupSignal();
  }
}

export function launchAutoHandoff(command, onProgress = null, spawnImpl = spawn) {
  if (command.backend === "desktop" || command.backend === "orca") {
    return launchHandoffWorker(command, spawnImpl, onProgress);
  }
  return launchWindowsTerminal(command, spawnImpl);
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

function isPidAlive(pid) {
  const n = Number(pid || 0);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function createHandoffCanceledError() {
  const error = new Error("用户已终止交接");
  error.code = "AUTO_HANDOFF_CANCELED";
  return error;
}

function terminateProcessTree(pid) {
  const n = Number(pid || 0);
  if (!Number.isInteger(n) || n <= 0) return;
  try { process.kill(n, "SIGTERM"); } catch { /* 已退出 */ }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(n), "/T", "/F"], { stdio: "ignore", windowsHide: true, shell: false });
      killer.once("error", () => {});
      killer.unref?.();
    } catch { /* 忽略 */ }
  }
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
  const consumedResets = new Set();
  const consumedStops = new Set();
  const pending = new Set();
  // 当前实例内存里正在真实执行的任务集合：锁上的 ownerToken 匹配但集合里没有它，说明执行链已断（僵尸锁），不能豁免恢复。
  const activeLocalRuns = new Set();
  const activeRunControllers = new Map();
  const canceledSessions = new Set();
  // 每次插件运行生成新标识；半自动确认必须带本次 runId，重启后遗留的旧确认自动失效。
  const runId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const instanceToken = crypto.randomUUID();
  const recoveringSessions = new Set();
  // 催写已真实发出、但交接 worker 在等待期间因插件重载/退出而中断时，Orca/桌面原会话里的模型仍在继续干活。
  // 给这段在途催写一个等待窗口（不重复催写、不打断原会话），等原会话把 HANDOFF.md 写出来后再直接复用续接。
  const nudgeRecoveryWaits = new Map();
  const runLookupCache = new Map();
  let options = {};
  let state = { sessions: {}, rawToRoot: {} };
  let lastAction = null;
  let locksCorrupt = false;
  let locks = emptyLocks();
  let lastWatcherSignature = "";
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

  // 每次写锁前从磁盘重读合并，避免多个并存 manager 实例用各自过期的内存副本互相覆盖锁。
  function reloadLocksFromDisk() {
    try {
      if (!fs.existsSync(lockFile)) return;
      const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      if (!parsed || typeof parsed.sessions !== "object" || Array.isArray(parsed.sessions)) return;
      const merged = { ...locks.sessions };
      for (const [key, value] of Object.entries(parsed.sessions)) {
        const local = merged[key];
        if (!local || Number(value?.at || 0) >= Number(local.at || 0) || value?.status === "starting") merged[key] = value;
      }
      locks.sessions = merged;
      locksCorrupt = false;
    } catch { /* 磁盘暂不可读时保留内存状态 */ }
  }

  // 跨进程/跨实例文件级原子执行锁：只有拿到该锁的实例才允许真正启动催写与新建会话。
  function acquireSessionExecLock(sessionId) {
    if (!sessionId) return null;
    const dir = path.join(rootDir, "data", "exec-locks");
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return null; }
    const file = path.join(dir, `${sessionId.replace(/[^a-zA-Z0-9_-]/g, "")}.lock`);
    const token = crypto.randomUUID();
    const payload = JSON.stringify({ pid: process.pid, token, at: clock() });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(file, "wx");
        try { fs.writeSync(fd, payload); } finally { fs.closeSync(fd); }
        return { file, token };
      } catch (error) {
        if (error?.code !== "EEXIST") return null;
        try {
          const existing = JSON.parse(fs.readFileSync(file, "utf8"));
          const age = clock() - Number(existing?.at || 0);
          const pid = Number(existing?.pid || 0);
          if (age < 180_000 && pid > 0 && isPidAlive(pid)) return null;
        } catch {
          // 锁文件损坏且刚创建不久时保守视为占用，避免并发抢入
          try {
            const st = fs.statSync(file);
            if (clock() - st.mtimeMs < 180_000) return null;
          } catch { return null; }
        }
        try { fs.unlinkSync(file); } catch { return null; }
      }
    }
    return null;
  }

  function releaseSessionExecLock(lockInfo) {
    if (!lockInfo?.file) return;
    try {
      const existing = JSON.parse(fs.readFileSync(lockInfo.file, "utf8"));
      if (existing?.token === lockInfo.token) fs.unlinkSync(lockInfo.file);
    } catch { /* 已释放或不可读 */ }
  }

  // 查找某个原会话最近一次交接 run 目录的 request/status/worker 元数据（2 秒短缓存避免频繁扫盘）。
  function findLatestRunForSession(sessionId, lockAt = 0, bypassCache = false) {
    const cached = runLookupCache.get(sessionId);
    const now = clock();
    if (!bypassCache && cached && now - cached.at < 2000) return cached.value;
    let best = null;
    const runsDir = path.join(rootDir, "data", "auto-handoff-runs");
    try {
      const dirs = fs.readdirSync(runsDir).map(name => {
        const full = path.join(runsDir, name);
        try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
      }).filter(Boolean).sort((a, b) => b.mtime - a.mtime).slice(0, 30);
      for (const item of dirs) {
        if (item.mtime < Number(lockAt || 0) - 300_000) continue;
        let req = null;
        try { req = JSON.parse(fs.readFileSync(path.join(item.full, "request.json"), "utf8")); } catch { continue; }
        if (req?.oldThreadId !== sessionId) continue;
        let status = null;
        let statusMtimeMs = 0;
        try {
          const sf = path.join(item.full, "status.json");
          status = JSON.parse(fs.readFileSync(sf, "utf8"));
          statusMtimeMs = fs.statSync(sf).mtimeMs;
        } catch { /* 状态文件可能尚未写出 */ }
        let worker = null;
        try { worker = JSON.parse(fs.readFileSync(path.join(item.full, "worker.json"), "utf8")); } catch { /* 旧版无 worker.json */ }
        best = { dir: item.full, status, statusMtimeMs, worker };
        break;
      }
    } catch { /* 目录不存在 */ }
    runLookupCache.set(sessionId, { at: now, value: best });
    return best;
  }

  // 处理非本实例（上次 Magpie 运行/插件热重载遗留）的 starting 锁。
  // 返回 "handled"（已同步锁或已发起断点接管）、"foreign-alive"（孤儿 worker 仍在正常推进）、"self"（本实例锁）。
  function recoverForeignStartingLock(entry, candidate, previousLock) {
    const sessionId = candidate.sessionId;
    if (!sessionId) return "self";
    if (previousLock.ownerToken && previousLock.ownerToken === instanceToken && activeLocalRuns.has(sessionId)) return "self";
    if (recoveringSessions.has(sessionId)) return "handled";

    const runInfo = findLatestRunForSession(sessionId, previousLock.at);
    const status = runInfo?.status || null;
    const statusAt = Number(status?.at || 0);
    const statusMtime = Number(runInfo?.statusMtimeMs || 0);
    const lastSignalAt = Math.max(statusAt, statusMtime, Number(previousLock.at || 0));
    const now = clock();

    // 1) 重启前其实已经新建好了续接会话，只是父进程重启没来得及把锁更新成 launched → 只同步锁，绝不重复新建
    const alreadyCreated = status && (
      ["started", "completed", "turn-ended", "uncertain"].includes(status.status) || (status.threadCreated && status.threadId)
    ) && statusAt >= Number(previousLock.at || 0) - 120_000;
    if (alreadyCreated) {
      locks.sessions[sessionId] = {
        candidateId: previousLock.candidateId || candidate.id,
        status: "launched",
        at: previousLock.at || now,
        backend: previousLock.backend || status.backend || "",
        oldThreadId: sessionId,
        orcaSessionId: previousLock.orcaSessionId || status.orcaSessionId || "",
        orcaModality: previousLock.orcaModality || status.orcaModality || "",
        newThreadId: status.threadId || "",
        nudgeCountVersion: 2,
        nudgeAttempts: effectiveNudgeAttempts(previousLock, status.nudgeSent === true),
        recovered: true
      };
      try { saveLocks(); } catch { /* 保留内存状态 */ }
      entry.cooldownUntil = Math.max(Number(entry.cooldownUntil || 0), now + 30_000);
      candidate.status = "launched";
      candidate.canApprove = false;
      candidate.reason = "检测到上次重启前实际已创建续接会话，已同步完成状态（不会重复新建）";
      setAction("launched", candidate.reason);
      notify();
      return "handled";
    }

    // 2) 判断旧 worker 进程是否还在运行：只要 worker 还活着就绝不强杀、绝不并发接管。
    // （worker 的催写等待按进展感知：连续 180 秒无新请求且 HANDOFF 未更新才判无进展超时，总等待封顶 8 分钟，且催写增量请求有动态封顶，worker 会自行收尾；强杀活着的 worker 曾导致连环重复催写。）
    const workerPid = Number(runInfo?.worker?.pid || 0);
    const lockAgeMs = now - Number(previousLock.at || 0);
    if (workerPid > 0 && isPidAlive(workerPid)) {
      return "foreign-alive";
    }
    // worker 已退出或从未记录 PID：必须等锁足够冷却才接管，避免父进程刚写锁还没写出 worker.json 时误接管
    const deadConfirmed = workerPid > 0 ? lockAgeMs > 20_000 : lockAgeMs > 60_000;
    if (!deadConfirmed) return "foreign-alive";

    // 3) 安全接管：先释放孤儿锁并走一遍正常 validateCandidate 补齐 orcaSessionId/backend 映射，再执行续接
    const handoffFile = path.join(entry.project, "HANDOFF.md");
    const info = inspectHandoffFile(handoffFile);
    const handoffReady = Boolean(info.readable && info.mtimeMs >= Number(previousLock.at || 0) - 10_000 && validateHandoffText(info.text).ok);
    const mode = normalizeAutoHandoffMode(options.autoHandoffMode);

    // 2.5) 原会话已收到催写（status.nudgeSent=true），交接 worker 却死在等待 HANDOFF 的过程中：
    // 模型仍在原会话/终端里继续执行，此时立刻按「已用一次催写」重试会重复打断/重复催写，达到上限还会直接报失败。
    // 先按最后状态时间给 8 分钟等待窗口（重启也不重置锚点）；期间 HANDOFF.md 写好后由下方正常接管复用。
    if (status?.nudgeSent === true && !handoffReady && !["failed", "canceled"].includes(String(status?.status || ""))) {
      const waitAnchor = Math.max(Number(status?.at || 0), Number(previousLock.at || 0), 0);
      const waitUntil = Math.max(now, waitAnchor) + HANDOFF_RECOVERY_NUDGE_WAIT_MS;
      const existing = nudgeRecoveryWaits.get(sessionId);
      const until = existing ? Math.min(existing.until, waitUntil) : waitUntil;
      if (existing) existing.until = until;
      else nudgeRecoveryWaits.set(sessionId, { until });
      if (now < until) {
        const remain = Math.max(1, Math.ceil((until - now) / 1000));
        candidate.status = "starting";
        candidate.canApprove = false;
        candidate.reason = `原会话已收到催写，交接进程在等待期间中断；正在等待原会话写出 HANDOFF.md（不会重复催写或打断原会话，剩余约 ${remain} 秒）`;
        notify();
        return "handled";
      }
      nudgeRecoveryWaits.delete(sessionId);
    } else if (handoffReady) {
      nudgeRecoveryWaits.delete(sessionId);
    }

    recoveringSessions.add(sessionId);
    // 催写次数只统计「已真实发进原会话」的催写：新锁只在状态文件确认 nudgeSent===true 时补记一次，
    // 旧锁则扣回旧版在启动前预加的那一次；避免未发出的催写也耗光 2 次上限。
    candidate.nudgeAttempts = effectiveNudgeAttempts(previousLock, status?.nudgeSent === true);
    reloadLocksFromDisk();
    if (locks.sessions[sessionId] && Number(locks.sessions[sessionId].at || 0) > Number(previousLock.at || 0)) {
      recoveringSessions.delete(sessionId);
      return "handled";
    }
    delete locks.sessions[sessionId];
    try { saveLocks(); } catch { /* 忽略 */ }
    entry.cooldownUntil = 0;
    candidate.resumeFromExistingHandoff = handoffReady;

    const match = findProjectMatches(entry.project).active.find(item => item.session.id === sessionId) || null;
    validateCandidate(entry, candidate, match, info);

    // 若 HANDOFF.md 已写好，但原窗口不在 Orca / 标签已关闭导致或目标被 block，只要权限配置可用，
    // 断点恢复可直接在 Orca 新建干净续接会话读取 HANDOFF.md（不需要原会话在线或映射存在）。
    if (handoffReady && candidate.status === "blocked" && match && !validateProfile(candidate.profile)) {
      const prefSurface = String(options.autoHandoffOrcaSurface || "auto");
      candidate.backend = "orca";
      candidate.orcaSessionId = "";
      candidate.orcaModality = "terminal";
      candidate.orcaTargetSurface = ["chat", "terminal"].includes(prefSurface) ? prefSurface : "terminal";
      candidate.status = "ready";
      candidate.canApprove = mode === "semi";
    }

    const handoffNote = handoffReady
      ? "原会话 HANDOFF.md 已写好，断点接管直接复用新建续接（不重复催写、不重复打断）"
      : "正在重新催写原会话并续接（未写出合规 HANDOFF.md 时停止并报错，不生成兜底续接提示词）";
    candidate.reason = `断点恢复：${handoffNote}`;

    if (candidate.status !== "ready" || (mode === "preview" || mode === "semi")) {
      recoveringSessions.delete(sessionId);
      if (candidate.status === "ready") {
        candidate.canApprove = mode === "semi";
        candidate.reason = `断点恢复：${handoffNote}` + (mode === "semi" ? "（半自动模式，请点击开始交接确认执行）" : "（当前仅预演，不会自动执行）");
      } else {
        candidate.reason = `检测到上次重启中断的交接，当前暂无法自动接管：${candidate.reason || "不满足交接条件"}`;
      }
      notify();
      return "handled";
    }

    notify();
    track(
      executeCandidate(entry, candidate, true, {
        resumeFromExistingHandoff: handoffReady
      }).finally(() => { recoveringSessions.delete(sessionId); })
    );
    return "handled";
  }

  function dependencies() {
    const env = config.env || process.env;
    const orcaSessionLookup = typeof config.orcaSessionLookup === "function"
      ? config.orcaSessionLookup
      : threadId => findOrcaSessionLookupForThread(threadId, { env, home: config.home, dataDirs: config.orcaDataDirs });
    return {
      codexPath: findCodexExecutable({ explicitPath: options.autoHandoffCodexPath, home: config.home, env }),
      wtPath: findWindowsTerminalExecutable(env),
      orcaPath: findOrcaExecutable({ explicitPath: options.autoHandoffOrcaPath, home: config.home, env }),
      orcaSessionLookup,
      backend: normalizeAutoHandoffBackend(options.autoHandoffBackend),
      maxCalls: Math.min(100, Math.max(1, Number(options.maxCalls) || 100)),
      warnCalls: Math.min(100, Math.max(1, Number(options.warnCalls) || 85)),
      warnTurns: Math.min(100, Math.max(1, Number(options.warnTurns) || 85)),
      warnTokens: Math.min(250000, Math.max(1000, Number(options.warnTokens) || 212500)),
      rootDir,
      workerPath: DEFAULT_WORKER_PATH,
      nodePath: process.execPath,
      codexHome: config.codexHome || env.CODEX_HOME || (config.home ? path.join(config.home, ".codex") : "")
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

  function findProjectMatches(project) {
    const active = [];
    const archived = [];
    for (const session of Object.values(state.sessions || {})) {
      try {
        if (!session || session.kind === "background_memory") continue;
        if (!options.monitorProviders?.includes(session.provider)) continue;
        const rollout = findRollout(session, config.codexHome || path.join(config.home || os.homedir(), ".codex"));
        const profile = readCodexSessionProfile(rollout);
        if (!profile || profile.id !== (session.clientSessionId || session.id) || !samePath(profile.cwd, project)) continue;
        const status = evaluateSessionStatus(session, options, clock());
        const item = { session, profile, rollout, status, running: Number(session.inFlightCount || 0) > 0 };
        if (session.archived) archived.push(item);
        else active.push(item);
      } catch {
        // 单个客户端记录损坏时跳过，不影响其他会话。
      }
    }
    const newestFirst = (a, b) => (b.session.lastActivityAt || 0) - (a.session.lastActivityAt || 0);
    active.sort(newestFirst);
    archived.sort(newestFirst);
    return { active, archived };
  }

  function isHandoffRedline(match, opts) {
    if (!match) return false;
    const s = match.session || match;
    const totalCalls = Number(s.totalCalls || 0);
    const warnCalls = Math.max(1, Number(opts.warnCalls || 85));
    const inputTokens = Number(s.inputTokens || 0);
    const warnTokens = Number(opts.warnTokens || 212500);
    // 自动交接只按两项硬指标触发（可在设置中分别开关）：真实请求尝试次数（默认 85）或上下文占用（默认 212.5K，达到就必须交接）。
    // strictTurns（助手+工具条目数）绝不单独触发打断新建。
    const triggerCalls = opts.autoHandoffTriggerCalls !== false;
    const triggerTokens = opts.autoHandoffTriggerTokens !== false;
    if (triggerCalls && totalCalls >= warnCalls) return true;
    if (triggerTokens && inputTokens >= warnTokens) return true;
    return false;
  }

  // 多选启动方式时按会话实际归属分配后端：在 Orca 中打开的会话归 Orca；
  // 不在 Orca 的桌面端会话归 Codex 桌面接口（催写走桌面 App 原生 UI，任审批策略均可）；
  // 其余已勾选终端兜底归 Windows Terminal。
  function resolveBackendForMultiSelect(match, candidate, deps, selectedBackends) {
    const threadId = candidate.clientSessionId || candidate.sessionId || "";
    const origin = String(match.profile?.originator || "");
    // 桌面端 App 会话（originator 为 codex_work_desktop 等，或 source=vscode 且非 CLI）：
    // 勾选了桌面接口时优先归桌面接口，不被 Orca 映射库里的历史/残留记录抢走。
    // 桌面端会话在 App 里续聊后审批策略会变成 on-request，由桌面 App 自己的审批弹窗处理，不再要求 never。
    const isDesktopOrigin = isDesktopAppSession(match.profile);
    if (isDesktopOrigin && selectedBackends.includes("desktop")) {
      if (deps.codexPath) {
        return { backend: "desktop", orcaSessionId: "", orcaModality: "" };
      }
      return {
        backend: "desktop", orcaSessionId: "", orcaModality: "",
        unassignedReason: "这是桌面端会话，但未找到 Codex 可执行文件（codex.exe）"
      };
    }
    if (selectedBackends.includes("orca")) {
      try {
        const lookup = deps.orcaSessionLookup(threadId);
        const mapped = typeof lookup === "string" ? lookup : lookup?.orcaSessionId || "";
        if (mapped) {
          const modality = (typeof lookup === "object" && lookup && lookup.modality) ||
            (origin === "orca_desktop" ? "chat" : "terminal");
          return { backend: "orca", orcaSessionId: mapped, orcaModality: modality === "terminal" ? "terminal" : "chat" };
        }
      } catch { /* 查询失败继续尝试其它已勾选后端 */ }
    }
    if (selectedBackends.includes("desktop") && deps.codexPath && match.profile?.approval === "never") {
      return { backend: "desktop", orcaSessionId: "", orcaModality: "" };
    }
    if (selectedBackends.includes("terminal")) {
      return { backend: "terminal", orcaSessionId: "", orcaModality: "" };
    }
    // 已勾选后端均无法安全承接该会话：保留一个最有针对性的候选，交由下方给出明确原因而不是硬塞执行。
    if (selectedBackends.includes("desktop") && match.profile?.approval !== "never") {
      return { backend: "desktop", orcaSessionId: "", orcaModality: "", unassignedReason: `该会话不是桌面端 App 会话（无法在桌面端打开催写），且审批策略为 ${match.profile?.approval || "未知"}，桌面后台接口无法代为确认人工审批，也未勾选 Windows Terminal 兜底` };
    }
    return { backend: selectedBackends[0], orcaSessionId: "", orcaModality: "", unassignedReason: "未匹配到可安全交接的已勾选启动方式（例如该会话不在 Orca 中打开）" };
  }

  function attachSession(candidate, match) {
    const session = match.session;
    candidate.sessionId = session.id;
    candidate.clientSessionId = session.clientSessionId || session.id;
    candidate.provider = session.provider;
    candidate.model = session.primaryModel;
    candidate.profile = match.profile;
    const selectedBackends = normalizeAutoHandoffBackends(options);
    candidate.backend = selectAutoHandoffBackend(match.profile, selectedBackends[0]);
    // 未达红线（waiting）时也立即按多选归属规则解析后端，不能统一显示 selectedBackends[0]
    // （否则勾选了 ["orca","desktop"] 时，纯桌面会话在 waiting 阶段会被误标成 Orca）。
    if (selectedBackends.length >= 2) {
      const pick = resolveBackendForMultiSelect(match, candidate, dependencies(), selectedBackends);
      if (pick?.backend) {
        candidate.backend = pick.backend;
        candidate.orcaSessionId = pick.orcaSessionId || "";
        candidate.orcaModality = pick.orcaModality || "";
      }
    }
    candidate.sessionTitle = typeof session.title === "string" ? session.title.slice(0, 160) : "";
    candidate.sessionCreatedAt = Number(session.createdAt) || 0;
    candidate.lastActivityAt = Number(session.lastActivityAt) || 0;
    candidate.totalCalls = Number(session.totalCalls) || 0;
    candidate.strictTurns = Number(session.strictTurns) || 0;
    candidate.inputTokens = Number(session.inputTokens) || 0;
    candidate.userTurns = Number(session.userTurns) || 0;
  }

  function clearSession(candidate) {
    delete candidate.sessionId;
    delete candidate.clientSessionId;
    candidate.provider = "";
    candidate.model = "";
    candidate.profile = null;
    candidate.backend = "";
    candidate.orcaSessionId = "";
    candidate.orcaModality = "";
    candidate.orcaTargetSurface = "";
  }

  function validateCandidate(entry, candidate, match, fileInfo) {
    candidate.canApprove = false;
    candidate.waitingKind = "";
    if (!match) {
      clearSession(candidate);
      candidate.status = "waiting";
      candidate.waitingKind = "unmatched";
      candidate.reason = "未找到同项目、属于监控范围的 Codex 会话";
      return;
    }
    attachSession(candidate, match);
    candidate.autoHandoffDisabled = false;
    if (isCandidateAutoHandoffDisabled(candidate, autoHandoffDisabledSet(options))) {
      candidate.autoHandoffDisabled = true;
      candidate.status = "disabled";
      candidate.waitingKind = "user-disabled";
      candidate.canApprove = false;
      candidate.reason = AUTO_HANDOFF_DISABLED_REASON;
      return;
    }
    const previousLock = locks.sessions[candidate.sessionId];
    if (previousLock) {
      // 锁里记录了真实执行/尝试的后端，必须用它覆盖单值配置初值，避免实际走了 desktop 却显示 orca。
      if (["desktop", "orca", "terminal"].includes(previousLock.backend)) {
        candidate.backend = previousLock.backend;
      }
      if (previousLock.orcaSessionId) candidate.orcaSessionId = previousLock.orcaSessionId;
      if (previousLock.status === "starting") {
        const recovery = recoverForeignStartingLock(entry, candidate, previousLock);
        if (recovery === "handled") return;
        candidate.status = "starting";
        candidate.canApprove = false;
        if (recovery === "foreign-alive") {
          candidate.reason = "上次启动的交接进程仍在后台运行，继续等待其完成（催写超时或中断后会自动断点接管）";
        } else if (!candidate.reason || /尚未达到|未找到|可以交接|上次交接未完成/.test(candidate.reason)) {
          candidate.reason = "该原会话正在交接中（先催写 HANDOFF.md，再创建新会话），不会重复启动";
        }
        return;
      } else if (previousLock.status === "launched") {
        nudgeRecoveryWaits.delete(candidate.sessionId);
        candidate.status = "launched";
        candidate.canApprove = false;
        const newShort = previousLock.newThreadId ? String(previousLock.newThreadId).slice(0, 8) : "";
        if (previousLock.backend === "desktop") {
          const base = previousLock.originalStopped === false
            ? "原会话停止状态未确认，新会话已创建（请核对原会话未在跑）"
            : (previousLock.handoffMode === "nudged"
              ? `已在原会话发送 ${handoffThresholdInfo(options).triplet} 催写并确认 HANDOFF.md 写好且停下后，通过桌面接口新建会话续接`
              : (previousLock.handoffMode === "reused-handoff"
                ? "已确认原会话停止并复用 HANDOFF.md，通过桌面接口新建会话续接"
                : "原会话已确认停止，已用最新本地上下文通过桌面接口新建会话续接"));
          const turnNote = previousLock.turnStatus && previousLock.turnStatus !== "completed"
            ? `；首轮响应未完整结束（${previousLock.turnStatus}），如未自动推进可在新会话发「继续」` : "";
          candidate.reason = base + (newShort ? `（新会话 #${newShort}）` : "") + turnNote;
        } else {
          candidate.reason = ("该原会话已发起交接，不会重复启动") + (newShort ? `（新会话 #${newShort}）` : "");
        }
        return;
      } else {
        // 未创建新会话的失败仅在「完全没接触原会话」时允许冷却后有限重试（最多 3 次）；
        // 已创建过新会话、或已进入停止/催写阶段（包括发送未确认、HANDOFF 未更新、兜底提示词被禁用）绝不自动重试，避免重复催写。
        const retryCount = Number(previousLock.retryCount || 0);
        const canAutoRetry = options.autoHandoffMode === "auto" &&
          isAutoRetryableHandoffFailure(previousLock) &&
          retryCount < 3 &&
          clock() - Number(previousLock.at || 0) >= 60_000;
        if (canAutoRetry) {
          delete locks.sessions[candidate.sessionId];
          try { saveLocks(); } catch { /* 忽略落盘失败，内存锁已释放 */ }
          candidate.retryCount = retryCount + 1;
          candidate.nudgeAttempts = effectiveNudgeAttempts(previousLock);
          // 不 return，继续走下方红线与后端检查
        } else {
          // 保留已发生的催写次数，避免用户稍后手动点“允许重试”时丢失封顶计数、又重复催写。
          candidate.nudgeAttempts = effectiveNudgeAttempts(previousLock);
          candidate.status = "failed";
          candidate.reason = "该原会话上次交接未完成，不会自动重试" + (previousLock.error ? `：${previousLock.error}` : "");
          return;
        }
      }
      if (candidate.status === "failed") return;
    }
    if (!isHandoffRedline(match, options)) {
      candidate.status = "waiting";
      candidate.waitingKind = match.running ? "running" : "threshold";
      if (match.running) {
        candidate.reason = `本轮运行中（当前请求尝试 ${candidate.totalCalls}/${options.warnCalls} 次），尚未达到交接预警线；仅工具条目多不会触发打断`;
      } else {
        const tokensK = Math.round(Number(candidate.inputTokens || 0) / 1000);
        const turnsNote = candidate.strictTurns >= options.warnTurns
          ? `；工具条目虽到 ${candidate.strictTurns}，但请求次数/真实上下文未达线，不自动打断`
          : "";
        candidate.reason = `尚未达到交接预警线（当前请求尝试 ${candidate.totalCalls}/${options.warnCalls} 次、上下文约 ${tokensK}K/${formatHandoffThresholdTokens(options.warnTokens)}${turnsNote}）`;
      }
      return;
    }

    const profileError = validateProfile(candidate.profile);
    const deps = dependencies();
    const selectedBackends = normalizeAutoHandoffBackends(options);
    const multiPick = selectedBackends.length >= 2
      ? resolveBackendForMultiSelect(match, candidate, deps, selectedBackends)
      : null;
    if (multiPick) {
      candidate.backend = multiPick.backend;
      if (multiPick.orcaSessionId) {
        candidate.orcaSessionId = multiPick.orcaSessionId;
        candidate.orcaModality = multiPick.orcaModality;
      }
    }
    const backend = candidate.backend;
    const blockedByCredentials = () => {
      candidate.status = "blocked";
      candidate.reason = "当前 HANDOFF.md 疑似含敏感凭据，请先清理后再交接";
      setAction("blocked", "当前 HANDOFF.md 疑似含敏感凭据，未启动任何进程");
    };
    if (locksCorrupt) {
      candidate.status = "blocked";
      candidate.reason = "交接锁文件损坏，为避免重复启动已停止执行";
    } else if (multiPick?.unassignedReason) {
      candidate.status = "blocked";
      candidate.reason = multiPick.unassignedReason;
    } else if (profileError) {
      candidate.status = "blocked";
      candidate.reason = "无法确认原 Codex 会话的沙箱与审批权限";
    } else if (backend === "orca") {
      if (!candidate.orcaSessionId) candidate.orcaModality = "";
      if (candidate.profile?.approval !== "never") {
        candidate.status = "blocked";
        candidate.reason = "当前会话需要人工审批，无法自动发送催写指令；请在 Orca 中手动发送催写并生成 HANDOFF.md";
      } else if (!deps.orcaPath) {
        candidate.status = "blocked";
        candidate.reason = "未找到 Orca CLI，请在设置中指定 Orca 安装目录下的 resources\\bin\\orca.exe";
      } else {
        const lookup = candidate.orcaSessionId
          ? { orcaSessionId: candidate.orcaSessionId, modality: candidate.orcaModality }
          : deps.orcaSessionLookup(candidate.clientSessionId || candidate.sessionId || "");
        const mapped = typeof lookup === "string" ? lookup : lookup?.orcaSessionId || "";
        const modality = typeof lookup === "object" && lookup ? lookup.modality || "" : "chat";
        if (!mapped) {
          candidate.status = "blocked";
          candidate.reason = "未在 Orca 中找到这个原会话；请确认该会话由本机 Orca 打开，且 Orca 数据目录可读";
        } else if (fileInfo?.readable && sensitiveCredentialCount(fileInfo.text) > 0) {
          blockedByCredentials();
        } else {
          candidate.orcaSessionId = mapped;
          candidate.orcaModality = modality === "terminal" ? "terminal" : "chat";
          const prefSurface = String(options.autoHandoffOrcaSurface || "auto");
          candidate.orcaTargetSurface = ["chat", "terminal"].includes(prefSurface) ? prefSurface : candidate.orcaModality;
          const targetLabel = candidate.orcaTargetSurface === "terminal" ? "终端代理（CLI）" : "聊天（Chat）";
          const actionPhrase = candidate.orcaModality === "terminal" ? "一旦变红打断原终端代理当前回合（空闲则直接）并发送" : "一旦变红立即接管原会话并发送";
          candidate.status = "ready";
          candidate.canApprove = options.autoHandoffMode === "semi";
          candidate.reason = `校验通过：${actionPhrase}催写指令，让它写好并校验 5 节 HANDOFF.md 后在 Orca 新建${targetLabel}续接（未写出合规 HANDOFF.md 时不会生成兜底续接提示词）`;
        }
      }
    } else if (backend !== "desktop") {
      candidate.status = "blocked";
      candidate.reason = candidate.profile?.approval !== "never"
        ? "当前会话需要人工审批，无法自动发送催写指令；请手动复制催写指令并生成 HANDOFF.md"
        : "当前启动方式为 Windows Terminal，无法自动发送催写指令；请改回桌面接口或 Orca 代理（聊天 Chat / 终端 CLI），或手动复制催写指令";
    } else if (!deps.codexPath) {
      candidate.status = "blocked";
      candidate.reason = "未找到 Codex，请在设置中指定桌面版随附的 codex.exe";
    } else if (fileInfo?.readable && sensitiveCredentialCount(fileInfo.text) > 0) {
      blockedByCredentials();
    } else {
      candidate.status = "ready";
      candidate.canApprove = options.autoHandoffMode === "semi";
      candidate.reason = "校验通过：达到交接红线后先向桌面原会话发送催写并校验 5 节 HANDOFF.md，再新建桌面会话续接（未写出合规 HANDOFF.md 时不会生成兜底续接提示词）";
    }
  }

  function candidateIdFor(project, sessionId) {
    return crypto.createHash("sha256").update(project + "\0" + (sessionId || "no-session")).digest("hex").slice(0, 24);
  }

  function scanProject(entry, initial = false) {
    const file = path.join(entry.project, "HANDOFF.md");
    const fileInfo = inspectHandoffFile(file);
    const { active, archived } = findProjectMatches(entry.project);
    if (active.length === 0) {
      entry.observedActive.clear();
      const id = candidateIdFor(entry.project, "");
      const placeholder = {
        id, project: entry.project, file, observedAt: clock(), isNew: false,
        status: "waiting", waitingKind: "unmatched", canApprove: false,
        hash: fileInfo.readable ? fileInfo.hash : "", mtime: fileInfo.mtimeMs || 0,
        reason: archived.length > 0
          ? `同项目有 ${archived.length} 个会话已归档，不参与自动交接；请保留未归档的当前会话`
          : "未找到同项目、属于监控范围的 Codex 会话"
      };
      entry.candidates = new Map([[id, placeholder]]);
      notify();
      return;
    }
    const activeById = new Map(active.map(item => [item.session.id, item]));
    for (const sessionId of [...entry.observedActive]) {
      if (!activeById.has(sessionId)) entry.observedActive.delete(sessionId);
    }
    const newestId = active[0].session.id;
    const tracked = [];
    for (const item of active) {
      const sessionId = item.session.id;
      if (item.running) entry.observedActive.add(sessionId);
      const hasLock = Boolean(locks.sessions[sessionId]);
      const hitRedline = isHandoffRedline(item, options);
      // 同一项目可同时跟踪：最近活跃会话、本轮观察到的运行中/曾运行会话、已有交接锁的会话，
      // 以及“已达请求次数或上下文红线”的会话（上下文超线绝不因空闲/非最新而漏记）。
      // 其余更早的空闲历史会话不参与，避免把旧会话误当并行任务。
      if (item.running || sessionId === newestId || entry.observedActive.has(sessionId) || hasLock || hitRedline) tracked.push(item);
    }
    const nextCandidates = new Map();
    for (const item of tracked) {
      const id = candidateIdFor(entry.project, item.session.id);
      const previous = entry.candidates.get(id);
      const candidate = previous || {
        id, project: entry.project, file, observedAt: clock(), isNew: false,
        status: "checking", reason: "正在检查原会话与交接条件", canApprove: false
      };
      candidate.observedAt = clock();
      candidate.hash = fileInfo.readable ? fileInfo.hash : "";
      candidate.mtime = fileInfo.mtimeMs || 0;
      nextCandidates.set(id, candidate);
    }
    entry.candidates = nextCandidates;
    for (const item of tracked) {
      const candidate = nextCandidates.get(candidateIdFor(entry.project, item.session.id));
      validateCandidate(entry, candidate, item, fileInfo);
    }
    const now = clock();
    const starting = [...entry.candidates.values()].some(candidate =>
      candidate.status === "starting" || (candidate.sessionId && locks.sessions[candidate.sessionId]?.status === "starting"));
    const cooling = Number(entry.cooldownUntil || 0) > now;
    if (starting || cooling) {
      for (const candidate of entry.candidates.values()) {
        if (candidate.status !== "ready") continue;
        candidate.status = "waiting";
        candidate.waitingKind = "project-busy";
        candidate.canApprove = false;
        candidate.reason = starting
          ? "同项目另一会话正在交接，完成后会重新评估"
          : `同项目刚完成一次交接，等待 ${Math.max(1, Math.ceil((entry.cooldownUntil - now) / 1000))} 秒后再处理，避免覆盖 HANDOFF.md`;
      }
    }
    notify();
    if (options.autoHandoffMode === "auto" && !locksCorrupt && !starting && !cooling) {
      const ready = [...entry.candidates.values()]
        .filter(candidate => candidate.status === "ready" && candidate.sessionId)
        .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
      if (ready.length > 0) {
        const chosen = ready[0];
        for (const candidate of entry.candidates.values()) {
          if (candidate === chosen || candidate.status !== "ready") continue;
          candidate.status = "waiting";
          candidate.waitingKind = "project-busy";
          candidate.canApprove = false;
          candidate.reason = "同项目另一会话正在交接，完成后会重新评估";
        }
        track(executeCandidate(entry, chosen, true));
      }
    }
  }

  async function executeCandidate(entry, candidate, automatic, overrides = {}) {
    if (!candidate?.sessionId) return false;
    reloadLocksFromDisk();
    if (activeLocalRuns.has(candidate.sessionId)) return false;
    if (locks.sessions[candidate.sessionId] && !overrides.resumeFromExistingHandoff) return false;
    const execLock = acquireSessionExecLock(candidate.sessionId);
    if (!execLock) {
      candidate.status = "waiting";
      candidate.canApprove = false;
      candidate.reason = "另一交接执行实例正在处理该会话，本次跳过以防重复催写";
      notify();
      return false;
    }
    activeLocalRuns.add(candidate.sessionId);
    try {
      reloadLocksFromDisk();
      return await executeCandidateInner(entry, candidate, automatic, overrides);
    } finally {
      activeLocalRuns.delete(candidate.sessionId);
      activeRunControllers.delete(candidate.sessionId);
      canceledSessions.delete(candidate.sessionId);
      releaseSessionExecLock(execLock);
    }
  }

  async function executeCandidateInner(entry, candidate, automatic = false, overrides = {}) {
    const mode = normalizeAutoHandoffMode(options.autoHandoffMode);
    if (mode === "preview" || (automatic && mode !== "auto")) return false;
    if (candidate.autoHandoffDisabled || isCandidateAutoHandoffDisabled(candidate, autoHandoffDisabledSet(options))) {
      candidate.autoHandoffDisabled = true;
      candidate.status = "disabled";
      candidate.waitingKind = "user-disabled";
      candidate.canApprove = false;
      candidate.reason = AUTO_HANDOFF_DISABLED_REASON;
      notify();
      return false;
    }
    if (candidate.status !== "ready") return false;
    const previousLock = locks.sessions[candidate.sessionId];
    if (previousLock) return false;
    if (locksCorrupt) return false;
    const siblingStarting = [...(entry.candidates?.values() || [])].some(other =>
      other !== candidate && (other.status === "starting" || (other.sessionId && locks.sessions[other.sessionId]?.status === "starting")));
    if (siblingStarting || Number(entry.cooldownUntil || 0) > clock()) {
      candidate.status = "waiting";
      candidate.waitingKind = "project-busy";
      candidate.canApprove = false;
      candidate.reason = siblingStarting
        ? "同项目另一会话正在交接，本次未执行；完成后会重新评估"
        : "同项目刚完成一次交接，冷却期内本次未执行；稍后会重新评估";
      notify();
      return false;
    }
    const priorNudgeAttempts = Number(candidate.nudgeAttempts || previousLock?.nudgeAttempts || 0);
    try {
      const { active } = findProjectMatches(entry.project);
      const match = active.find(item => item.session.id === candidate.sessionId);
      const stillWarned = match && isHandoffRedline(match, options);
      if (!stillWarned || !match) {
        candidate.status = "waiting";
        candidate.canApprove = false;
        if (match) attachSession(candidate, match);
        else clearSession(candidate);
        candidate.waitingKind = match ? "threshold" : "unmatched";
        candidate.reason = "执行前原会话状态已变化（未达交接红线或会话消失），已取消本次交接";
        notify();
        return false;
      }
      candidate.profile = match.profile;
      const command = buildAutoHandoffCommand(candidate, dependencies());
      // 默认两段式真催写：桌面端通过原生输入框把当前预警线对应的催写原文发进原会话，Orca 通过 Orca CLI 发进原终端/聊天；
      // 等模型写好 5 节 HANDOFF.md 并停下后再创建新会话。催写未真实发送成功绝不新建聊天，也绝不先停掉原会话。
      command.nudgeFirst = options.autoHandoffNudgeFirst === false ? false : true;
      command.openDesktop = options.autoHandoffOpenDesktop === true;
      // 催写次数硬上限：累计已真实发出 >= 2 次催写仍未成功交接的会话，不再自动催写。
      const nudgeCapReached = priorNudgeAttempts >= 2;
      if (nudgeCapReached) command.nudgeFirst = false;
      if (overrides.resumeFromExistingHandoff || candidate.resumeFromExistingHandoff) {
        command.resumeFromExistingHandoff = true;
      }
      if (!["desktop", "orca"].includes(command.backend)) {
        throw new Error("当前会话需要人工审批或启动方式为终端，无法自动发送催写指令");
      }
      // 兜底续接提示词已禁用：命令里既没有催写、也没有可复用的 HANDOFF.md 时，没有任何可安全执行的动作。
      // 绝不启动 worker 先停止原会话再报错（那会变成「对话被停掉却什么指令都没发」且无法恢复）。
      if (command.nudgeFirst === false && !command.resumeFromExistingHandoff) {
        const preflightError = new Error(nudgeCapReached
          ? "已禁用插件兜底续接提示词，未自动新建会话（该会话已累计发送 2 次催写仍未完成交接，本次未再催写：未打断原会话、未发送任何指令；请手动处理该会话）"
          : "已禁用插件兜底续接提示词，未自动新建会话（已关闭先催写模式，本次未打断原会话、未发送任何指令；请手动处理该会话）");
        preflightError.handoffStage = "preflight";
        throw preflightError;
      }
      candidate.backend = command.backend;
      // 催写次数只在 worker 确认「催写已真实发进原会话」（nudgeSent）或失败状态明确记录已发送后累加；
      // 启动前不预加，避免草稿占用等根本没发出去的失败把 2 次上限耗光。
      candidate.nudgeAttempts = priorNudgeAttempts;
      reloadLocksFromDisk();
      if (locks.sessions[candidate.sessionId] && locks.sessions[candidate.sessionId].status !== "failed") return false;
      locks.sessions[candidate.sessionId] = {
        candidateId: candidate.id, status: "starting", at: clock(), backend: command.backend,
        oldThreadId: command.oldThreadId,
        orcaSessionId: command.orcaSessionId || "",
        orcaModality: command.modality || "",
        nudgeAttempts: candidate.nudgeAttempts,
        nudgeCountVersion: 2,
        retryCount: Number(candidate.retryCount || previousLock?.retryCount || 0),
        ownerToken: instanceToken,
        ownerPid: process.pid
      };
      saveLocks();
      candidate.status = "starting";
      candidate.canApprove = false;
      candidate.reason = HANDOFF_PROGRESS.starting;
      for (const other of entry.candidates?.values() || []) {
        if (other === candidate || other.status !== "ready") continue;
        other.status = "waiting";
        other.waitingKind = "project-busy";
        other.canApprove = false;
        other.reason = "同项目另一会话正在交接，完成后会重新评估";
      }
      setAction("starting", command.resumeFromExistingHandoff
        ? "正在断点恢复：复用已写好的 HANDOFF.md 直接新建续接会话（不重复催写）"
        : (command.nudgeFirst === false
          ? "正在确认原会话停止并尝试交接（插件不生成兜底续接提示词，未写出合规 HANDOFF.md 会直接报错）"
          : (command.backend === "desktop"
            ? `正在通过桌面输入框向原会话真实发送 ${handoffThresholdInfo(options).triplet} 催写，等待模型写好 HANDOFF.md 并停下后再新建会话`
            : "正在向原会话发送催写并等待生成 HANDOFF.md（未写出合规文件时不会用兜底续接提示词新建会话）")));
      notify();
      const onProgress = (stage) => {
        const message = HANDOFF_PROGRESS[stage];
        if (!message) return;
        candidate.reason = message;
        setAction("starting", message);
        notify();
      };
      const controller = new AbortController();
      activeRunControllers.set(candidate.sessionId, controller);
      command.signal = controller.signal;
      let launchResult;
      try {
        launchResult = await new Promise((resolve, reject) => {
          const onCancel = () => reject(createHandoffCanceledError());
          controller.signal.addEventListener("abort", onCancel, { once: true });
          Promise.resolve(executor(command, onProgress)).then(
            value => {
              controller.signal.removeEventListener("abort", onCancel);
              resolve(value);
            },
            error => {
              controller.signal.removeEventListener("abort", onCancel);
              reject(error);
            }
          );
        });
      } finally {
        if (activeRunControllers.get(candidate.sessionId) === controller) {
          activeRunControllers.delete(candidate.sessionId);
        }
      }
      const nudgeSentNow = launchResult?.nudgeSent === true;
      candidate.nudgeAttempts = priorNudgeAttempts + (nudgeSentNow ? 1 : 0);
      locks.sessions[candidate.sessionId] = {
        candidateId: candidate.id, status: "launched", at: clock(), backend: command.backend,
        oldThreadId: command.oldThreadId, orcaSessionId: command.orcaSessionId || "",
        orcaModality: command.modality || "",
        newThreadId: launchResult?.threadId || "",
        originalStopped: launchResult?.originalStopped !== false,
        handoffMode: launchResult?.handoffMode || (command.nudgeFirst === false ? "fallback" : ""),
        turnStatus: launchResult?.turnStatus || "completed",
        nudgeSent: nudgeSentNow,
        nudgeAttempts: candidate.nudgeAttempts,
        nudgeCountVersion: 2,
        retryCount: Number(candidate.retryCount || previousLock?.retryCount || 0)
      };
      saveLocks();
      entry.cooldownUntil = clock() + PROJECT_HANDOFF_COOLDOWN_MS;
      if (isCandidateAutoHandoffDisabled(candidate, autoHandoffDisabledSet(options))) {
        candidate.autoHandoffDisabled = true;
        candidate.status = "disabled";
        candidate.waitingKind = "user-disabled";
        candidate.canApprove = false;
        candidate.isNew = false;
        candidate.reason = "该对话已关闭自动交接；但此前启动的交接已创建续接会话，无法撤回，请到桌面端核对新会话";
        setAction("canceled", candidate.reason);
        notify();
        return true;
      }
      candidate.status = "launched";
      candidate.isNew = false;
      if (launchResult?.uncertain) {
        candidate.reason = command.backend === "orca"
          ? "交接过程结果不完全明确，已按可能已创建处理并阻止重试；请到 Orca 核对新会话"
          : "交接过程结果不完全明确，已按可能已创建处理并阻止重试；请到 Codex 桌面端核对";
      } else {
        const directLocal = command.nudgeFirst !== true || launchResult?.handoffMode === "fallback";
        const newSuffix = launchResult?.threadId ? `（新会话 #${String(launchResult.threadId).slice(-8)}）` : "";
        const turnNote = launchResult?.turnStatus && launchResult.turnStatus !== "completed"
          ? `（首轮状态 ${launchResult.turnStatus}，未完整结束可在新会话发「继续」）` : "";
        if (directLocal) {
          candidate.reason = (command.backend === "orca"
            ? `已确认原会话停止（插件不生成兜底续接提示词，未自动创建 Orca ${(command.orcaTargetSurface || command.modality) === "terminal" ? "终端代理（CLI）" : "聊天（Chat）"}会话）`
            : "已确认原会话停止（插件不生成兜底续接提示词，未自动创建桌面会话）") + newSuffix + turnNote;
        } else if (command.backend === "orca") {
          candidate.reason = ((command.orcaTargetSurface || command.modality) === "terminal"
            ? "已通过 Orca 先向原会话发送催写并校验新的 HANDOFF.md，再在 Orca 新建终端代理（CLI）会话发送续接任务"
            : "已通过 Orca 先向原会话发送催写并校验新的 HANDOFF.md，再在 Orca 新建聊天（Chat）会话发送续接任务") + newSuffix;
        } else {
          candidate.reason = `已在原会话发送催写（${handoffThresholdInfo(options).spaced}），确认写好 HANDOFF.md 并停下后新建桌面会话续接` + newSuffix + turnNote;
        }
      }
      const usedDirectLocal = command.nudgeFirst !== true || launchResult?.handoffMode === "fallback";
      setAction("launched", launchResult?.uncertain
        ? "交接结果不完全明确，已阻止重复发送，请人工核对"
        : usedDirectLocal
          ? "已确认原会话停止并用本地上下文新建会话续接，待核对；不会自动重复发送"
          : command.backend === "orca"
            ? `已通过 Orca 先催写 HANDOFF.md 再新建${(command.orcaTargetSurface || command.modality) === "terminal" ? "终端代理（CLI）" : "聊天（Chat）"}续接，待核对；不会自动重复发送`
            : "已先催写 HANDOFF.md 再创建新会话续接，待核对；不会自动重复发送");
      notify();
      return true;
    } catch (error) {
      const wasCanceled = error?.code === "AUTO_HANDOFF_CANCELED" || canceledSessions.has(candidate.sessionId);
      if (wasCanceled) {
        canceledSessions.delete(candidate.sessionId);
        if (candidate.sessionId) {
          delete locks.sessions[candidate.sessionId];
          try { saveLocks(); } catch { /* 保留内存清理状态 */ }
        }
        candidate.autoHandoffDisabled = isCandidateAutoHandoffDisabled(candidate, autoHandoffDisabledSet(options));
        candidate.status = "disabled";
        candidate.waitingKind = "user-disabled";
        candidate.canApprove = false;
        candidate.reason = "已终止该对话的交接；不会自动催写、重试或新建会话";
        setAction("canceled", "已按你的操作终止该对话的交接并停止后台交接进程");
        notify();
        return false;
      }
      const message = String(error?.message || "unknown").replace(/[\r\n]+/g, " ").slice(0, 180);
      const failureStage = String(error?.handoffStage || "");
      const failureNudgeSent = error?.handoffNudgeSent === true;
      candidate.nudgeAttempts = priorNudgeAttempts + (failureNudgeSent ? 1 : 0);
      const retryable = isAutoRetryableHandoffFailure({
        error: message, stage: failureStage, nudgeSent: failureNudgeSent, newThreadId: ""
      });
      if (candidate.sessionId) {
        const failHandoff = inspectHandoffFile(path.join(entry.project, "HANDOFF.md"));
        locks.sessions[candidate.sessionId] = {
          candidateId: candidate.id, status: "failed", at: clock(), backend: candidate.backend,
          oldThreadId: candidate.clientSessionId || candidate.sessionId || "", orcaSessionId: candidate.orcaSessionId || "",
          error: message,
          stage: failureStage,
          nudgeSent: failureNudgeSent,
          nudgeAttempts: Number(candidate.nudgeAttempts || 0),
          nudgeCountVersion: 2,
          handoffHash: failHandoff.readable ? failHandoff.hash : "",
          handoffMtime: Number(failHandoff.mtimeMs || 0),
          retryable,
          retryCount: Number(candidate.retryCount || 0)
        };
        try { saveLocks(); } catch { /* 保留内存失败状态 */ }
      }
      candidate.resumeFromExistingHandoff = false;
      candidate.status = "failed";
      candidate.canApprove = false;
      candidate.reason = (retryable ? "交接失败：" : "交接失败，不会自动重试：") + message;
      setAction("failed", (retryable ? "交接失败：" : "交接失败，不会自动重试：") + message.slice(0, 120));
      notify();
      return false;
    }
  }

  function findCandidateForAction(actionId) {
    const key = String(actionId || "").trim();
    if (!key) return null;
    for (const entry of watchers.values()) {
      for (const candidate of entry.candidates?.values() || []) {
        if (candidate.id === key || candidate.sessionId === key || candidate.clientSessionId === key) {
          return { entry, candidate };
        }
      }
    }
    return null;
  }

  function terminateCandidateHandoff(entry, candidate) {
    const sessionId = candidate?.sessionId || "";
    if (!entry || !candidate || !sessionId) {
      setAction("cancel-skipped", "没有找到可终止的交接对话");
      return false;
    }
    reloadLocksFromDisk();
    const previousLock = locks.sessions[sessionId] || null;
    const runInfo = findLatestRunForSession(sessionId, previousLock?.at || 0, true);
    const runStatus = runInfo?.status || null;
    const createdByRun = Boolean(runStatus && (
      runStatus.threadCreated ||
      ["thread-created", "started", "completed", "turn-ended", "uncertain"].includes(String(runStatus.status || ""))
    ));
    const alreadyCreated = previousLock?.status === "launched" || createdByRun;
    const now = clock();
    const disabled = isCandidateAutoHandoffDisabled(candidate, autoHandoffDisabledSet(options));
    if (alreadyCreated) {
      if (!previousLock || previousLock.status === "starting") {
        locks.sessions[sessionId] = {
          ...(previousLock || {}),
          candidateId: previousLock?.candidateId || candidate.id,
          status: "launched",
          at: previousLock?.at || now,
          backend: previousLock?.backend || runStatus?.backend || candidate.backend || "",
          oldThreadId: previousLock?.oldThreadId || sessionId,
          orcaSessionId: previousLock?.orcaSessionId || runStatus?.orcaSessionId || "",
          orcaModality: previousLock?.orcaModality || runStatus?.orcaModality || "",
          newThreadId: runStatus?.threadId || previousLock?.newThreadId || "",
          recovered: true
        };
        try { saveLocks(); } catch { /* 保留内存同步状态 */ }
      }
      candidate.autoHandoffDisabled = disabled;
      candidate.status = "disabled";
      candidate.waitingKind = "user-disabled";
      candidate.canApprove = false;
      candidate.reason = "该对话已创建续接会话，无法撤回新会话；已关闭后续自动交接";
      setAction("canceled", "该对话已创建续接会话，无法撤回；已关闭后续自动交接");
      notify();
      return false;
    }
    const controller = activeRunControllers.get(sessionId) || null;
    const workerPid = Number(runInfo?.worker?.pid || 0);
    let stoppedWorker = false;
    if (runInfo?.dir) {
      try {
        fs.writeFileSync(path.join(runInfo.dir, "cancel.flag"), JSON.stringify({ at: now, candidateId: candidate.id, sessionId }), { encoding: "utf8" });
      } catch { /* 新 worker 会读取取消标记；读不到时仍会走进程终止 */ }
    }
    if (controller) {
      canceledSessions.add(sessionId);
      activeRunControllers.delete(sessionId);
      try { controller.abort(); } catch { /* 已终止 */ }
      stoppedWorker = true;
    } else if (previousLock?.status === "starting" && workerPid > 0 && isPidAlive(workerPid)) {
      // 仅终止锁文件关联的本次交接 worker 进程树，避免遗留进程继续催写或新建会话。
      terminateProcessTree(workerPid);
      stoppedWorker = true;
    }
    if (previousLock && previousLock.status !== "launched") {
      delete locks.sessions[sessionId];
      try { saveLocks(); } catch { /* 内存中已删除 */ }
    }
    runLookupCache.delete(sessionId);
    candidate.autoHandoffDisabled = disabled;
    candidate.status = "disabled";
    candidate.waitingKind = "user-disabled";
    candidate.canApprove = false;
    candidate.reason = "已终止该对话的交接；不会自动催写、重试或新建会话";
    setAction("canceled", stoppedWorker
      ? "已终止该对话的交接，并停止后台交接进程"
      : "已终止该对话的自动交接；后续不会自动催写、重试或新建会话");
    notify();
    return true;
  }

  function configure(rawOptions = {}, nextState = state) {
    options = rawOptions || {};
    const nextMode = normalizeAutoHandoffMode(options.autoHandoffMode);
    state = nextState || { sessions: {}, rawToRoot: {} };
    const selected = new Map();
    for (const rawProject of normalizeAutoHandoffProjects(options.autoHandoffProjects)) {
      const project = safeProject(rawProject);
      if (project) selected.set(project, true);
    }
    const hadWatchers = watchers.size > 0;
    const signature = JSON.stringify({
      mode: nextMode,
      backend: normalizeAutoHandoffBackends(options).join(","),
      projects: [...selected.keys()],
      codexPath: options.autoHandoffCodexPath || "",
      orcaPath: options.autoHandoffOrcaPath || "",
      orcaSurface: options.autoHandoffOrcaSurface || "auto",
      warnCalls: Number(options.warnCalls) || 85,
      warnTurns: Number(options.warnTurns) || 85,
      warnTokens: Number(options.warnTokens) || 212500,
      triggerCalls: options.autoHandoffTriggerCalls !== false,
      triggerTokens: options.autoHandoffTriggerTokens !== false,
      disabledSessions: normalizeAutoHandoffDisabledSessions(options.autoHandoffDisabledSessions).sort().join(",")
    });
    for (const [project, entry] of watchers) {
      if (selected.has(project)) continue;
      clearTimeout(entry.timer);
      entry.watch?.close();
      watchers.delete(project);
    }
    for (const project of selected.keys()) {
      if (watchers.has(project)) continue;
      const entry = { project, watch: null, timer: null, candidates: new Map(), observedActive: new Set(), cooldownUntil: 0 };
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
    if (hadWatchers && signature !== lastWatcherSignature) {
      // 模式、启动方式或白名单发生变化时立即重新评估，不等 30 秒定时器。
      for (const entry of watchers.values()) scanProject(entry, false);
    }
    lastWatcherSignature = signature;
    const stopRequest = typeof options.autoHandoffStopId === "string" ? options.autoHandoffStopId.trim() : "";
    if (stopRequest && !consumedStops.has(stopRequest)) {
      consumedStops.add(stopRequest);
      const stopKey = stopRequest.split(":")[0] || "";
      const target = findCandidateForAction(stopKey);
      if (target) terminateCandidateHandoff(target.entry, target.candidate);
      else setAction("cancel-skipped", "没有找到可终止的交接对话");
    }
    const resetRequest = typeof options.autoHandoffResetId === "string" ? options.autoHandoffResetId.trim() : "";
    if (resetRequest && !consumedResets.has(resetRequest)) {
      consumedResets.add(resetRequest);
      const resetCandidateId = resetRequest.split(":")[0] || "";
      const resetEntry = [...watchers.values()].find(item => [...(item.candidates?.values() || [])].some(candidate => candidate.id === resetCandidateId));
      const resetCandidate = resetEntry ? [...resetEntry.candidates.values()].find(candidate => candidate.id === resetCandidateId) : null;
      const resetLock = resetCandidate?.sessionId ? locks.sessions[resetCandidate.sessionId] : null;
      if (resetEntry && resetCandidate && resetLock && resetLock.status === "failed") {
        const sessionId = resetCandidate.sessionId;
        delete locks.sessions[sessionId];
        try {
          saveLocks();
          resetEntry.cooldownUntil = 0;
          if (options.autoHandoffMode === "preview") {
            scanProject(resetEntry, false);
            setAction("lock-cleared", "已清除该会话的失败记录（当前为仅预演，不会执行交接）");
          } else if (options.autoHandoffMode === "auto") {
            const { active } = findProjectMatches(resetEntry.project);
            const match = active.find(item => item.session.id === sessionId) || null;
            const fileInfo = inspectHandoffFile(resetCandidate.file || path.join(resetEntry.project, "HANDOFF.md"));
            // 失败之后原会话可能仍把 HANDOFF.md 写好了（例如 worker 在插件重载时退出、模型继续完成收尾）：
            // 只要 HANDOFF.md 合规且相对失败时快照有更新，就无需再催写/消耗催写次数，直接走复用续接（即使已达 2 次封顶）。
            const validHandoff = Boolean(fileInfo?.readable && validateHandoffText(fileInfo.text).ok);
            const lockHash = typeof resetLock.handoffHash === "string" ? resetLock.handoffHash : "";
            const lockHandoffMtime = Number(resetLock.handoffMtime || 0);
            const handoffUpdated = validHandoff && (lockHash
              ? fileInfo.hash !== lockHash
              : (lockHandoffMtime > 0
                ? Number(fileInfo.mtimeMs || 0) > lockHandoffMtime
                : Number(fileInfo.mtimeMs || 0) > Number(resetLock.at || 0)));
            resetCandidate.resumeFromExistingHandoff = handoffUpdated;
            nudgeRecoveryWaits.delete(sessionId);
            validateCandidate(resetEntry, resetCandidate, match, fileInfo);
            if (resetCandidate.status === "ready") {
              setAction("reset-running", handoffUpdated
                ? "已手动触发该会话重试：检测到新的合规 HANDOFF.md，直接复用续接（不再催写）"
                : "已手动触发该会话重试（仅本次，其他失败会话不会自动重试）");
              track(executeCandidate(resetEntry, resetCandidate, false));
            } else {
              notify();
              setAction("reset-skipped", `已清除失败记录，但当前不满足交接条件：${resetCandidate.reason || "未知"}`);
            }
          } else {
            scanProject(resetEntry, false);
            setAction("lock-cleared", "已清除该会话的失败记录；半自动下请再次点击“开始交接”并确认");
          }
        } catch (error) {
          locks.sessions[sessionId] = resetLock;
          setAction("reset-failed", "清除失败记录失败：" + String(error?.message || "unknown").slice(0, 120));
        }
      } else {
        setAction("reset-skipped", "没有找到可清除的失败交接记录");
      }
    }
    const approval = typeof options.autoHandoffApproveId === "string" ? options.autoHandoffApproveId.trim() : "";
    if (approval && !consumedApprovals.has(approval)) {
      consumedApprovals.add(approval);
      const parts = approval.split(":");
      const approvalRunId = parts[0] || "";
      const candidateId = parts[1] || "";
      const issuedAt = Number(parts[2]) || 0;
      // 新版确认携带点击时间：即使插件入口与钩子处于不同运行上下文、runId 不一致，
      // 只要确认足够新且候选仍有效就执行。旧两段式格式保留 runId 校验。
      const timestamped = parts.length >= 3 && issuedAt > 0;
      const fresh = timestamped ? Math.abs(clock() - issuedAt) <= 60_000 : false;
      const valid = timestamped ? fresh : approvalRunId === runId && Boolean(candidateId);
      const entry = valid ? [...watchers.values()].find(item => [...(item.candidates?.values() || [])].some(candidate => candidate.id === candidateId)) : null;
      const approved = entry ? [...entry.candidates.values()].find(candidate => candidate.id === candidateId) : null;
      if (valid && approved && options.autoHandoffMode === "semi") track(executeCandidate(entry, approved, false));
      else if (timestamped && !fresh) setAction("approval-skipped", "交接确认已过期（超过 60 秒），请重新点击开始交接并二次确认");
      else if (!valid) setAction("approval-skipped", "旧运行的确认已失效并被忽略，请在当前面板重新确认");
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
    const backend = normalizeAutoHandoffBackend(options.autoHandoffBackend);
    return {
      mode: normalizeAutoHandoffMode(options.autoHandoffMode),
      backend,
      backends: normalizeAutoHandoffBackends(options),
      runId,
      dependencies: {
        codexFound: Boolean(deps.codexPath),
        desktopProtocolFound: Boolean(deps.codexPath && existingFile(DEFAULT_WORKER_PATH)),
        terminalFound: Boolean(deps.wtPath),
        terminalRequired: backend === "terminal",
        orcaFound: Boolean(deps.orcaPath),
        orcaRequired: backend === "orca",
        codexPath: deps.codexPath,
        terminalPath: deps.wtPath,
        orcaPath: deps.orcaPath
      },
      projects: [...watchers.values()].map(entry => {
        const labels = options.autoHandoffSessionLabels && typeof options.autoHandoffSessionLabels === "object"
          ? options.autoHandoffSessionLabels : {};
        const candidates = [...(entry.candidates?.values() || [])].map(candidate => {
          const live = candidate.sessionId && state?.sessions ? (state.sessions[candidate.sessionId] || null) : null;
          const threadId = live ? (live.clientSessionId || live.id || candidate.sessionId) : (candidate.sessionId || "");
          const labelByThread = threadId && typeof labels[threadId] === "string" ? labels[threadId] : "";
          return {
          id: candidate.id,
          threadId,
          sessionId: candidate.sessionId || "",
          clientSessionId: candidate.clientSessionId || "",
          session: shortId(candidate.sessionId),
          sessionShortId: shortId(candidate.sessionId),
          sessionTitle: candidate.sessionTitle || "",
          originPrompt: (live && live.originPrompt) || "",
          lastUserPrompt: (live && live.lastUserPrompt) || "",
          lastProgress: (live && live.lastProgress) || "",
          alias: labelByThread || (typeof labels[candidate.id] === "string" ? labels[candidate.id] : ""),
          createdAt: candidate.sessionCreatedAt || 0,
          lastActivityAt: candidate.lastActivityAt || 0,
          totalCalls: candidate.totalCalls || 0,
          strictTurns: candidate.strictTurns || 0,
          inputTokens: candidate.inputTokens || 0,
          userTurns: candidate.userTurns || 0,
          provider: candidate.provider || "",
          model: candidate.model || "",
          backend: candidate.backend || "",
          orcaModality: candidate.orcaModality || "",
          orcaTargetSurface: candidate.orcaTargetSurface || "",
          profile: candidate.profile ? {
            model: candidate.profile.model || "",
            sandbox: candidate.profile.sandbox || "",
            approval: candidate.profile.approval || "",
            effort: candidate.profile.effort || "",
            originator: candidate.profile.originator || "",
            source: candidate.profile.source || ""
          } : null,
          status: candidate.status,
          waitingKind: candidate.waitingKind || "",
          autoHandoffDisabled: candidate.autoHandoffDisabled === true,
          reason: candidate.reason,
          canApprove: candidate.canApprove === true,
          isNew: candidate.isNew === true,
          mtime: candidate.mtime,
          updatedAt: candidate.observedAt
          };
        });
        return {
          project: entry.project,
          watching: Boolean(entry.watch),
          // 兼容旧调用方：candidate 始终是排在最前的主候选（通常为最近活跃会话）。
          candidate: candidates[0] || null,
          candidates
        };
      }),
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
