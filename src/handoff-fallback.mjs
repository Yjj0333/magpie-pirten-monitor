import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { previewPirtenRedaction } from "../pirten.redaction.middleware.mjs";
import { inspectHandoffFile, sensitiveCredentialCount } from "./handoff-file.mjs";

export const UPSTREAM_HARD_LIMIT_CALLS = 100;
const HARD_LIMIT_BUFFER = 2;
const MAX_ROLLOUT_TAIL_BYTES = 4 * 1024 * 1024;

export function isUpstreamHardLimit(totalCalls) {
  return Number(totalCalls || 0) >= UPSTREAM_HARD_LIMIT_CALLS - HARD_LIMIT_BUFFER;
}

function redactText(text) {
  let value = String(text || "");
  for (let round = 0; round < 3; round += 1) {
    const result = previewPirtenRedaction({ input: value }, { includeBodies: true });
    const next = typeof result?.afterBody?.input === "string" ? result.afterBody.input : value;
    if (next === value) break;
    value = next;
  }
  return value;
}

function truncate(text, maxLength) {
  const value = String(text || "").replace(/\r\n?/g, "\n").trim();
  if (value.length <= maxLength) return value;
  return value.slice(0, maxLength) + "\n…（已截断）";
}

function stripSystemWrappers(text) {
  let value = String(text || "");
  const blocks = [
    "environment_context", "user_instructions", "current_time_reminder", "command_sessions",
    "skills_instructions", "permissions_instructions", "collaboration_mode", "developer_instructions",
    "INSTRUCTIONS", "instructions", "app-context", "persistent_instructions"
  ];
  for (const tag of blocks) {
    value = value.replace(new RegExp(`<${tag}[^>]*>[\\s\\S]*?</${tag}>`, "gi"), "\n");
  }
  value = value.replace(/# AGENTS\.md instructions[^\n]*\n?/gi, "\n");
  value = value.trim();
  if (!value) return "";
  if (/^<[^>]+>[\s\S]*<\/[^>]+>$/.test(value) && !/[\u4e00-\u9fa5]/.test(value)) return "";
  if (value.startsWith("当前会话已达到建议交接条件") && value.includes("HANDOFF.md") && value.includes("5 节")) return "";
  return value;
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => {
    if (typeof part === "string") return part;
    if (part && typeof part.text === "string") return part.text;
    return "";
  }).filter(Boolean).join("\n");
}

function summarizeToolCall(payload) {
  const name = String(payload.name || payload.type || "tool");
  const rawArgs = typeof payload.arguments === "string"
    ? payload.arguments
    : typeof payload.input === "string"
      ? payload.input
      : JSON.stringify(payload.arguments || payload.input || "");
  let detail = rawArgs;
  try {
    const parsed = typeof payload.arguments === "string" ? JSON.parse(payload.arguments) : payload.arguments;
    if (parsed && typeof parsed === "object") {
      const cmd = Array.isArray(parsed.command) ? parsed.command.join(" ")
        : typeof parsed.command === "string" ? parsed.command
          : typeof parsed.cmd === "string" ? parsed.cmd : "";
      const target = parsed.file_path || parsed.path || parsed.workdir || parsed.cwd || "";
      if (cmd || target) detail = [target, cmd].filter(Boolean).join(" · ");
    }
  } catch { /* 保留原始参数摘要 */ }

  const changedFiles = [];
  const patchText = `${rawArgs}`;
  const patchRe = /\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*([^\r\n]+)/g;
  let match;
  while ((match = patchRe.exec(patchText)) && changedFiles.length < 10) {
    const file = match[1].trim();
    if (file) changedFiles.push(file);
  }
  try {
    const parsed = JSON.parse(rawArgs);
    const candidatePath = parsed?.file_path || parsed?.path || "";
    if (candidatePath && /patch|write|edit|apply/i.test(name)) changedFiles.push(String(candidatePath));
  } catch { /* 非 JSON 参数 */ }

  return { summary: `${name}: ${detail.replace(/\s+/g, " ").trim()}`, changedFiles };
}

function findRolloutInDir(dir, threadId, depth, out) {
  if (depth < 0) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findRolloutInDir(full, threadId, depth - 1, out);
    else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.includes(threadId)) {
      try { out.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs }); } catch { /* 忽略 */ }
    }
  }
}

export function findRolloutFile(codexHome, threadId) {
  if (!threadId) return "";
  const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const matches = [];
  findRolloutInDir(path.join(home, "sessions"), threadId, 4, matches);
  findRolloutInDir(path.join(home, "archived_sessions"), threadId, 2, matches);
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches[0]?.file || "";
}

function readTailText(file, maxBytes = MAX_ROLLOUT_TAIL_BYTES) {
  const stat = fs.statSync(file);
  const length = Math.min(stat.size, maxBytes);
  const start = Math.max(0, stat.size - length);
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    const text = buffer.toString("utf8");
    const newline = text.indexOf("\n");
    return start > 0 && newline >= 0 ? text.slice(newline + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function extractRolloutSummary(codexHome, threadId) {
  const file = findRolloutFile(codexHome, threadId);
  const result = {
    rolloutFile: file, firstUserMessage: "", userMessages: [], assistantMessages: [],
    changedFiles: [], toolSummaries: [], lastTimestamp: ""
  };
  if (!file) return result;
  let text = "";
  try { text = readTailText(file); } catch { return result; }
  const users = [];
  const assistants = [];
  const tools = [];
  const fileSet = new Set();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.timestamp) result.lastTimestamp = String(record.timestamp);
    const payload = record?.payload;
    if (!payload || typeof payload !== "object") continue;
    if (payload.type === "message") {
      if (payload.role === "user") {
        const clean = stripSystemWrappers(messageText(payload.content));
        if (clean) users.push(clean);
      } else if (payload.role === "assistant") {
        const clean = messageText(payload.content).trim();
        if (clean && !clean.startsWith("<")) assistants.push(clean);
      }
    } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const item = summarizeToolCall(payload);
      tools.push(item.summary);
      for (const f of item.changedFiles) fileSet.add(f);
    }
  }
  result.firstUserMessage = users[0] || "";
  result.userMessages = users.slice(-6);
  result.assistantMessages = assistants.slice(-5);
  result.toolSummaries = tools.slice(-30);
  result.changedFiles = [...fileSet].slice(0, 40);
  return result;
}

function atomicWriteText(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temp, file);
}

export function writeFallbackContext(options = {}) {
  const project = path.resolve(String(options.project || ""));
  const oldThreadId = String(options.oldThreadId || "").trim();
  if (!project || !fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("invalid-project");
  }
  const shortThread = oldThreadId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8) || "session";
  const contextFile = path.join(project, `HANDOFF-FALLBACK-${shortThread}.md`);
  const summary = extractRolloutSummary(options.codexHome, oldThreadId);
  const handoffFile = path.join(project, "HANDOFF.md");
  const existingHandoff = inspectHandoffFile(handoffFile);
  const reason = String(options.reason || "原会话未能完成催写").replace(/[\r\n]+/g, " ").slice(0, 240);

  const sections = [
    "# 原会话本地交接上下文（自动生成）",
    "",
    "> 原会话因达到上游调用上限或未能写入最新 HANDOFF.md 而中断。本文件由监控插件从本机 Codex 会话记录只读提取并脱敏，供新会话核对真实进度。",
    "",
    `- 项目目录：\`${project}\``,
    `- 原会话 ID：\`${oldThreadId}\``,
    options.title ? `- 会话标题：${String(options.title).slice(0, 120)}` : null,
    options.model ? `- 模型：${String(options.model).slice(0, 80)}` : null,
    Number(options.totalCalls) ? `- 原会话累计调用尝试：${Number(options.totalCalls)}` : null,
    `- 触发兜底原因：${reason}`,
    summary.rolloutFile ? `- 原会话完整本地记录（只读参考）：\`${summary.rolloutFile}\`` : null,
    summary.lastTimestamp ? `- 原会话最后记录时间：${summary.lastTimestamp}` : null,
    "",
    "## 一、最初任务目标（首条真实用户指令）",
    summary.firstUserMessage ? truncate(summary.firstUserMessage, 1500) : "（未在本地记录中提取到，请结合下方用户指令与 git 状态核对）",
    "",
    "## 二、最近真实用户指令（由早到晚）",
    summary.userMessages.length
      ? summary.userMessages.map((m, i) => `${i + 1}. ${truncate(m, 1000)}`).join("\n\n")
      : "（未提取到额外用户指令）",
    "",
    "## 三、最近助手回复与进展说明（由早到晚）",
    summary.assistantMessages.length
      ? summary.assistantMessages.map((m, i) => `${i + 1}. ${truncate(m, 1500)}`).join("\n\n")
      : "（未提取到助手文字回复，请直接检查代码与 git diff）",
    "",
    "## 四、近期涉及改动的文件（从补丁/写入工具中收集）",
    summary.changedFiles.length ? summary.changedFiles.map(f => `- \`${f}\``).join("\n") : "（未从工具参数中识别到明确文件列表，请运行 git status 查看）",
    "",
    "## 五、最近执行的工具/命令摘要（由早到晚，最多 30 条）",
    summary.toolSummaries.length ? summary.toolSummaries.map(s => `- ${truncate(s, 240)}`).join("\n") : "（无）",
    "",
    "## 六、项目旧 HANDOFF.md 状态",
    existingHandoff.readable
      ? `项目根目录存在 \`HANDOFF.md\`（最后修改时间 ${new Date(existingHandoff.mtimeMs).toISOString()}，可能早于上述最近进展，仅供参考）。`
      : "项目根目录暂无可读取的 HANDOFF.md，请以本文件和 git 状态为准。",
    ""
  ].filter(line => line !== null).join("\n");

  let safeText = redactText(sections);
  for (let i = 0; i < 2 && sensitiveCredentialCount(safeText) > 0; i += 1) safeText = redactText(safeText);
  if (sensitiveCredentialCount(safeText) > 0) {
    throw new Error("兜底上下文疑似含敏感凭据，已停止写入");
  }
  atomicWriteText(contextFile, safeText);
  return { contextFile, extracted: Boolean(summary.rolloutFile) };
}

export function buildFallbackResumePrompt(contextFile, reason = "") {
  const cleanReason = String(reason || "原会话达到上限或未能更新 HANDOFF.md").replace(/\s+/g, " ").slice(0, 160);
  return [
    `请立即接手原会话未完成的任务。原会话已中断且无法继续执行催写（原因：${cleanReason}），未能更新 HANDOFF.md。`,
    "请按顺序完成以下步骤，然后直接继续干活，不要只输出计划就停下：",
    `1. 先完整阅读交接上下文摘要文件：${contextFile}（包含原会话的任务目标、最近用户指令、助手最后进展、改动文件与工具命令记录，已脱敏）。`,
    "2. 如果项目根目录存在 HANDOFF.md，也读一遍作为背景参考（注意它可能早于最近进展，不要当最新进度）。",
    "3. 运行 git status 与 git diff --stat（非 git 仓库则直接检查相关文件），核对上下文摘要里提到的改动和验证结果，分清哪些已完成、哪些还没做完。",
    "4. 接着原会话中断的地方继续完成剩余任务，不要重复已经完成的修改，也不要重做已通过且代码未变的测试。仅执行原任务授权范围内的工作，遇到需要用户确认的操作再停下说明。"
  ].join("\n");
}
