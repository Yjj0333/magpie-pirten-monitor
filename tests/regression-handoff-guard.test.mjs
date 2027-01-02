import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixCompactReasoningEffort, isCompactTriggerRequest } from "../src/compact-guard.mjs";
import { stopDesktopThreadTurn, buildPowerShellEncodedCommand } from "../src/desktop-stop.mjs";
import { runDesktopHandoff } from "../src/auto-handoff-worker.mjs";
import { createAutoHandoffManager } from "../src/auto-handoff.mjs";
import { createInitialState, recordGatewayRequest, recordGatewayResponse, normalizeOptions } from "../src/analyzer.mjs";

const OLD_ID = "11111111-1111-4111-8111-111111111111";
const NEW_ID = "22222222-2222-4222-8222-222222222222";
const HANDOFF = "# 当前总目标与验收标准\n完成测试。\n# 已完成改动清单\n改了 a。\n# 已运行验证与真实结果\n通过。\n# 未完成事项与下一步第一条指令\n继续。\n# 关键约束与已排雷结论\n无。\n";

// ---------- 1. compact effort 保护 ----------

test("compact 保护：仅把 Pirten compact 请求的 effort=disabled 改为 high，普通 Persistent 请求不动", () => {
  const compactBody = {
    model: "pirten/gpt-6.3-astra",
    reasoning: { effort: "disabled" },
    input: [{ type: "message", role: "user", content: "旧对话" }, { type: "compaction_trigger" }]
  };
  const ctx = { providerId: "pirten", path: "/v1/responses" };
  const fixed = fixCompactReasoningEffort(compactBody, ctx);
  assert.ok(fixed, "Magpie 把 compact 转为 /v1/responses + compaction_trigger 时必须识别并修正 effort");
  assert.equal(fixed.reasoning.effort, "high");
  assert.equal(compactBody.reasoning.effort, "disabled", "不得原地修改调用方对象");

  // 普通对话请求（即使客户端默认 reasoning.effort=disabled，Magpie 会映射为 persistent）绝不能改！
  const normalBody = { model: "pirten/gpt-6.3-astra", reasoning: { effort: "disabled" }, input: "正常写代码请求" };
  assert.equal(fixCompactReasoningEffort(normalBody, { providerId: "pirten", path: "/v1/responses" }), undefined);

  // 仅含历史 compaction 块（压缩已完成后的后续普通对话）绝不能误判为正在 compact
  const historyBody = { model: "gpt-6.3-astra", reasoning: { effort: "disabled" }, input: [{ type: "compaction", encrypted_content: "xxx" }] };
  assert.equal(isCompactTriggerRequest(historyBody, { path: "/v1/responses" }), false);
  assert.equal(fixCompactReasoningEffort(historyBody, { providerId: "pirten", path: "/v1/responses" }), undefined);

  // 非 Pirten 供应商不改写
  assert.equal(fixCompactReasoningEffort(compactBody, { providerId: "openai" }), undefined);

  // 路径 /v1/responses/compact 与扁平 reasoning_effort 也支持
  const flat = fixCompactReasoningEffort(
    { model: "gpt-6.3-astra", reasoning_effort: "disabled", input: "compact" },
    { providerId: "pirten", path: "https://magpie.local/v1/responses/compact" }
  );
  assert.equal(flat.reasoning_effort, "high");
});

// ---------- 2. 桌面原生停止状态机（mock UIA，绝不触真实桌面） ----------

test("desktop-stop：本来就空闲时不点击任何按钮；运行中才 Invoke 停止并复查空闲", async () => {
  const modes = [];
  const idleRes = await stopDesktopThreadTurn(OLD_ID, {
    platform: "win32",
    openThread: () => true,
    sleepImpl: async () => {},
    runUia: async (mode) => { modes.push(mode); return { state: "idle" }; }
  });
  assert.equal(idleRes.stopped, true);
  assert.equal(idleRes.attempts, 0);
  assert.ok(modes.length >= 2 && modes.every(m => m === "probe"), "空闲会话双检两次且绝不发送 stop 点击命令");

  modes.length = 0;
  let probes = 0;
  const runningRes = await stopDesktopThreadTurn(OLD_ID, {
    platform: "win32",
    openThread: () => true,
    sleepImpl: async () => {},
    runUia: async (mode) => {
      modes.push(mode);
      if (mode === "stop") return { state: "invoked", buttonName: "停止" };
      probes += 1;
      return probes < 2 ? { state: "running", buttonName: "停止" } : { state: "idle" };
    }
  });
  assert.equal(runningRes.stopped, true);
  assert.equal(runningRes.attempts, 1);
  assert.deepEqual(modes, ["probe", "stop", "probe", "probe"]);

  // 永远卡在 running 时返回 stopped:false，由上层阻止双写
  const stuck = await stopDesktopThreadTurn(OLD_ID, {
    platform: "win32",
    openThread: () => true,
    sleepImpl: async () => {},
    maxClicks: 2, maxChecks: 5, afterInvokeMs: 1,
    runUia: async (mode) => mode === "stop" ? { state: "invoked" } : { state: "running" }
  });
  assert.equal(stuck.stopped, false);

  // 桌面 App 未运行（no-window）视为不可能在跑，可直接安全新建且不点按钮
  const noWin = await stopDesktopThreadTurn(OLD_ID, {
    platform: "win32",
    openThread: () => true,
    sleepImpl: async () => {},
    runUia: async () => ({ state: "no-window" })
  });
  assert.equal(noWin.stopped, true);

  assert.ok(typeof buildPowerShellEncodedCommand("Write-Output 停止") === "string");
});

// ---------- 3. 桌面交接安全门禁（mock app-server） ----------

function makeMockAppServer(t, { activeWriter = false, hangNudge = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-regress-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const project = path.join(tmp, "proj");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "HANDOFF.md"), HANDOFF);
  const scriptPath = path.join(tmp, "fake-app-server.mjs");
  const script = `
import fs from "node:fs";
import path from "node:path";
let buf = "";
const logFile = ${JSON.stringify(path.join(tmp, "reqs.json"))};
const project = ${JSON.stringify(project)};
const recs = [];
const send = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const save = () => fs.writeFileSync(logFile, JSON.stringify(recs));
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (!m.id || !m.method) continue;
    recs.push({ method: m.method, params: m.params });
    save();
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "thread/resume") {
      if (${activeWriter ? "true" : "false"}) send({ jsonrpc: "2.0", id: m.id, error: { code: -32001, message: "thread already has an active writer" } });
      else send({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "${OLD_ID}", turns: [] } } });
    } else if (m.method === "turn/interrupt") {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "${OLD_ID}", turn: { id: m.params.turnId, status: "interrupted" } } });
    } else if (m.method === "project/list") {
      send({ jsonrpc: "2.0", id: m.id, result: { data: [{ id: "p1", roots: [{ path: project }] }] } });
    } else if (m.method === "thread/start") {
      send({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "${NEW_ID}" } } });
    } else if (m.method === "turn/start") {
      const tid = m.params.threadId === "${OLD_ID}" ? "t-nudge" : "t-resume";
      send({ jsonrpc: "2.0", id: m.id, result: { turn: { id: tid, status: "inProgress" } } });
      if (!(tid === "t-nudge" && ${hangNudge ? "true" : "false"})) {
        setTimeout(() => send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: m.params.threadId, turn: { id: tid, status: "completed" } } }), 120);
      }
    }
  }
});
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  return { tmp, project, scriptPath, statusFile: path.join(tmp, "status.json"), logFile: path.join(tmp, "reqs.json") };
}

import { spawn as nodeSpawn } from "node:child_process";

test("桌面安全门禁：原会话未确认停止（active writer 且 UIA 未空闲）时绝不新建会话", async t => {
  const f = makeMockAppServer(t, { activeWriter: true });
  const result = await runDesktopHandoff({
    project: f.project, codexPath: process.execPath, statusFile: f.statusFile,
    oldThreadId: OLD_ID, model: "gpt-6.3-astra", sandbox: "workspace-write", approval: "never",
    prompt: "续接", nudgeFirst: true
  }, {
    spawnImpl: (c, a, o) => nodeSpawn(process.execPath, [f.scriptPath], { ...o }),
    stopDesktopThread: async () => ({ stopped: false, lastState: "running" }),
    openThread: () => true
  });
  assert.equal(result.ok, false);
  assert.equal(result.threadId, "");
  const reqs = fs.existsSync(f.logFile) ? JSON.parse(fs.readFileSync(f.logFile, "utf8")) : [];
  assert.equal(reqs.some(r => r.method === "thread/start"), false, "原会话没停就 thread/start 会导致新旧会话并发写同一项目");
});

test("桌面催写请求增量超预算：立即打断催写，且禁止兜底续接提示词不新建会话", async t => {
  const f = makeMockAppServer(t, { hangNudge: true });
  let stopCallsAfterNudge = 0;
  let nudgeSent = false;
  const result = await runDesktopHandoff({
    project: f.project, codexPath: process.execPath, statusFile: f.statusFile,
    oldThreadId: OLD_ID, model: "gpt-6.3-astra", sandbox: "workspace-write", approval: "never",
    prompt: "续接", nudgeFirst: true
  }, {
    spawnImpl: (c, a, o) => nodeSpawn(process.execPath, [f.scriptPath], { ...o }),
    stopDesktopThread: async () => { if (nudgeSent) stopCallsAfterNudge += 1; return { stopped: true, lastState: "idle" }; },
    nudgeViaDesktopUi: async () => { nudgeSent = true; return { ok: true, method: "mock-ui" }; },
    probeDesktopIdle: async () => ({ state: "running" }),
    countSessionRequests: () => 9,
    maxNudgeRequests: 4,
    pollIntervalMs: 20,
    nudgeMaxTurnMs: 30_000,
    openThread: () => true
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.threadId, "");
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  assert.ok(stopCallsAfterNudge >= 1, "超预算后必须先通过桌面原生停止按钮停住原会话催写");
  const reqs = fs.existsSync(f.logFile) ? JSON.parse(fs.readFileSync(f.logFile, "utf8")) : [];
  assert.equal(reqs.some(r => r.method === "thread/resume"), false, "外部 app-server 绝不 resume 原会话");
  assert.equal(reqs.some(r => r.method === "turn/start" && r.params.threadId === OLD_ID), false, "外部 app-server 绝不向原会话发 turn/start");
  assert.equal(reqs.some(r => r.method === "thread/start"), false, "禁止兜底提示词后绝不新建会话");
});

// ---------- 4. 多实例防重复催写与 nudgeAttempts 封顶 ----------

function managerFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-multi-inst-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "proj");
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  const now = Date.now();
  const today = new Date(now);
  const dayDir = path.join(codexHome, "sessions", String(today.getFullYear()), String(today.getMonth() + 1).padStart(2, "0"), String(today.getDate()).padStart(2, "0"));
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(dayDir, { recursive: true });
  fs.writeFileSync(path.join(project, "HANDOFF.md"), HANDOFF);
  fs.writeFileSync(path.join(dayDir, `r-${OLD_ID}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id: OLD_ID, cwd: project } }),
    JSON.stringify({ type: "turn_context", payload: { cwd: project, model: "pirten/gpt-6.3-astra", sandbox_policy: { type: "workspace-write" }, approval_policy: "never", effort: "high" } })
  ].join("\n"));
  const codexExe = path.join(root, "codex.exe");
  fs.writeFileSync(codexExe, "x");
  const state = createInitialState(now);
  const req = recordGatewayRequest(state, { model: "pirten/gpt-6.3-astra", input: "任务" }, { session: OLD_ID, provider: "pirten" }, {}, now - 2000);
  recordGatewayResponse(state, { output: [{ type: "message", role: "assistant", content: "好" }] }, { session: OLD_ID, provider: "pirten", status: 200 }, {}, now - 1000, req.requestId);
  state.sessions[OLD_ID].totalCalls = 86;
  state.sessions[OLD_ID].countSource = "client_history";
  state.sessions[OLD_ID].title = "任务会话";
  return { root, project, home, codexHome, codexExe, now, state };
}

test("多实例并存防并发：两个 manager 实例同时 tick 同一达线会话只执行一次交接", async t => {
  const f = managerFixture(t);
  const allCalls = [];
  const sharedExecutor = async (command) => {
    allCalls.push(command);
    await new Promise(r => setTimeout(r, 120));
    return { accepted: true, threadId: NEW_ID };
  };
  const common = {
    rootDir: f.root, now: () => f.now, home: f.home, codexHome: f.codexHome,
    executor: sharedExecutor
  };
  const m1 = createAutoHandoffManager({ ...common, configEnv: {}, env: { LOCALAPPDATA: "", PATH: "" } });
  const m2 = createAutoHandoffManager({ ...common, env: { LOCALAPPDATA: "", PATH: "" } });
  t.after(() => { m1.dispose(); m2.dispose(); });
  const opts = normalizeOptions({
    autoHandoffMode: "auto", autoHandoffBackend: "desktop", autoHandoffProjects: [f.project],
    autoHandoffCodexPath: f.codexExe, monitorProviders: ["pirten"], warnCalls: 85
  });
  m1.configure(opts, f.state);
  m2.configure(opts, f.state);
  m1.tick(f.state);
  m2.tick(f.state);
  m1.tick(f.state);
  await Promise.all([m1.drain(), m2.drain()]);
  assert.equal(allCalls.length, 1, `多实例并发只能执行一次交接，实际执行了 ${allCalls.length} 次`);
});

test("催写次数封顶：累计真实催写 nudgeAttempts >= 2 的失败不再自动重试，手动允许重试也绝不先停原会话", async t => {
  const f = managerFixture(t);
  const lockAt = f.now - 180_000;
  // 模拟失败时项目里已有的旧 HANDOFF.md（mtime 早于失败前），失败后原会话并未再写出新的合规 HANDOFF
  const old = new Date(lockAt - 60_000);
  fs.utimesSync(path.join(f.project, "HANDOFF.md"), old, old);
  fs.mkdirSync(path.join(f.root, "data"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), JSON.stringify({
    version: 1,
    sessions: {
      [OLD_ID]: {
        candidateId: "c1", status: "failed", at: lockAt, backend: "desktop",
        oldThreadId: OLD_ID, error: "上次催写超时", stage: "nudge", nudgeSent: true,
        nudgeAttempts: 2, nudgeCountVersion: 2, retryCount: 1
      }
    }
  }));
  const seen = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now, home: f.home, codexHome: f.codexHome,
    executor: async (command) => { seen.push(command); return { accepted: true, threadId: NEW_ID }; }
  });
  t.after(() => manager.dispose());
  const opts = normalizeOptions({
    autoHandoffMode: "auto", autoHandoffBackend: "desktop", autoHandoffProjects: [f.project],
    autoHandoffCodexPath: f.codexExe, monitorProviders: ["pirten"], warnCalls: 85
  });
  manager.configure(opts, f.state);
  await manager.drain();
  assert.equal(seen.length, 0, "已进入催写的失败绝不再自动重试");
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "failed");
  assert.match(candidate.reason, /不会自动重试/);

  manager.configure({ ...opts, autoHandoffResetId: `${candidate.id}:${f.now + 1}` }, f.state);
  await manager.drain();
  assert.equal(seen.length, 0, "累计催写 >= 2 次且兜底已禁用：手动重试也绝不启动 worker，更不能先停原会话");
  const afterReset = manager.getView().projects[0].candidate;
  assert.equal(afterReset.status, "failed");
  assert.match(afterReset.reason, /已禁用插件兜底续接提示词/);
  assert.match(afterReset.reason, /未打断原会话、未发送任何指令/);
  const lock = JSON.parse(fs.readFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), "utf8")).sessions[OLD_ID];
  assert.equal(lock.status, "failed");
  assert.equal(lock.nudgeAttempts, 2, "被拦截的重试不得增加催写次数");
  assert.equal(lock.nudgeSent, false);
});

test("旧版失败锁兼容：v0.1.28 把未发出的失败也预加了次数，升级后手动允许重试可继续真实催写一次", async t => {
  const f = managerFixture(t);
  fs.mkdirSync(path.join(f.root, "data"), { recursive: true });
  // 复现用户现场：旧版 worker 先停原会话、预加 1 次，草稿占用/禁用兜底连续两次失败把 nudgeAttempts 耗到 2，但 nudgeSent 始终为 false
  fs.writeFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), JSON.stringify({
    version: 1,
    sessions: {
      [OLD_ID]: {
        candidateId: "c1", status: "failed", at: f.now - 180_000, backend: "desktop",
        oldThreadId: OLD_ID, stage: "interrupt", nudgeSent: false, nudgeAttempts: 2, retryCount: 0,
        error: "已禁用插件兜底续接提示词，未自动新建会话（已确认原会话停止，按配置直接以本地最新记录续接）"
      }
    }
  }));
  const seen = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now, home: f.home, codexHome: f.codexHome,
    executor: async (command) => {
      seen.push(command);
      return { accepted: true, threadId: NEW_ID, handoffMode: "nudged", nudgeSent: true };
    }
  });
  t.after(() => manager.dispose());
  const opts = normalizeOptions({
    autoHandoffMode: "auto", autoHandoffBackend: "desktop", autoHandoffProjects: [f.project],
    autoHandoffCodexPath: f.codexExe, monitorProviders: ["pirten"], warnCalls: 85
  });
  manager.configure(opts, f.state);
  await manager.drain();
  assert.equal(seen.length, 0, "旧失败锁本身不会自动重试");
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "failed");

  manager.configure({ ...opts, autoHandoffResetId: `${candidate.id}:${f.now + 1}` }, f.state);
  await manager.drain();
  assert.equal(seen.length, 1, "旧锁未真实发出过催写：不应因虚假的 2 次计数被永久拦截");
  assert.equal(seen[0].nudgeFirst, true, "旧锁里的未发出失败不消耗真实催写次数，升级后可再催写");
  const lock = JSON.parse(fs.readFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), "utf8")).sessions[OLD_ID];
  assert.equal(lock.status, "launched");
  assert.equal(lock.nudgeAttempts, 2, "旧锁扣回 1 次虚假预加（2→1），本次真实发出后再 +1");
  assert.equal(lock.nudgeCountVersion, 2);
});

test("催写次数只统计真正发进原会话的催写：预检失败不扣次数，真实发送才累加，满 2 次后不再执行", async t => {
  const f = managerFixture(t);
  const seen = [];
  let call = 0;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now, home: f.home, codexHome: f.codexHome,
    executor: async (command) => {
      seen.push(command);
      call += 1;
      if (call === 1) {
        const error = new Error("催写前检查未通过（draft-occupied），未打断原会话、未发送任何指令，也未创建新会话：原会话输入框已有未发送的用户草稿");
        error.handoffStage = "preflight";
        error.handoffNudgeSent = false;
        throw error;
      }
      const error = new Error("催写已发进原会话但未完成交接（HANDOFF.md 没有更新），已禁用插件兜底续接提示词，未自动新建会话");
      error.handoffStage = "nudge";
      error.handoffNudgeSent = true;
      throw error;
    }
  });
  t.after(() => manager.dispose());
  const opts = normalizeOptions({
    autoHandoffMode: "auto", autoHandoffBackend: "desktop", autoHandoffProjects: [f.project],
    autoHandoffCodexPath: f.codexExe, monitorProviders: ["pirten"], warnCalls: 85
  });
  const readLock = () => JSON.parse(fs.readFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), "utf8")).sessions[OLD_ID];
  const resetAndDrain = async (id, step) => {
    manager.configure({ ...opts, autoHandoffResetId: `${id}:${f.now + step}` }, f.state);
    await manager.drain();
  };

  manager.configure(opts, f.state);
  await manager.drain();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].nudgeFirst, true);
  assert.equal(readLock().nudgeAttempts, 0, "草稿占用导致催写未发出，不应消耗 2 次封顶额度");
  assert.equal(readLock().nudgeSent, false);
  assert.equal(readLock().stage, "preflight");
  let candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "failed");
  assert.match(candidate.reason, /不会自动重试/);

  await resetAndDrain(candidate.id, 1);
  assert.equal(seen.length, 2, "未发出的失败后仍允许手动重试并继续尝试催写");
  assert.equal(seen[1].nudgeFirst, true);
  assert.equal(readLock().nudgeAttempts, 1, "第 1 次真实发进原会话的催写计入次数");
  assert.equal(readLock().nudgeSent, true);
  candidate = manager.getView().projects[0].candidate;

  await resetAndDrain(candidate.id, 2);
  assert.equal(seen.length, 3);
  assert.equal(seen[2].nudgeFirst, true, "累计 1 次催写时仍允许第 2 次催写");
  assert.equal(readLock().nudgeAttempts, 2, "第 2 次真实发出的催写把累计次数推到 2");
  candidate = manager.getView().projects[0].candidate;

  await resetAndDrain(candidate.id, 3);
  assert.equal(seen.length, 3, "累计 2 次后不再启动 worker（不打断原会话、不发指令）");
  candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "failed");
  assert.match(candidate.reason, /已累计发送 2 次催写/);
  assert.match(candidate.reason, /未打断原会话、未发送任何指令/);
  assert.equal(readLock().nudgeAttempts, 2);
});

test("催写已发出但交接 worker 被重启杀掉：等待窗口内不重复催写/打断，原会话写出 HANDOFF.md 后自动复用续接", async t => {
  const f = managerFixture(t);
  const dataDir = path.join(f.root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const lockAt = f.now - 30_000;
  const handoffPath = path.join(f.project, "HANDOFF.md");
  // 失败/催写之前项目里已有的旧 HANDOFF.md
  const oldTime = new Date(lockAt - 300_000);
  fs.utimesSync(handoffPath, oldTime, oldTime);
  fs.writeFileSync(path.join(dataDir, "auto-handoff-locks.json"), JSON.stringify({
    version: 1,
    sessions: {
      [OLD_ID]: {
        candidateId: "c-grace", status: "starting", at: lockAt, backend: "desktop", oldThreadId: OLD_ID,
        ownerToken: "dead-old-instance", ownerPid: 99999998, nudgeCountVersion: 2, nudgeAttempts: 0
      }
    }
  }));
  const runDir = path.join(dataDir, "auto-handoff-runs", "run-nudge-inflight");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "request.json"), JSON.stringify({ backend: "desktop", oldThreadId: OLD_ID }), "utf8");
  fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    status: "nudge-started", stage: "nudge", oldThreadId: OLD_ID, nudgeSent: true, threadCreated: false, at: lockAt + 3000
  }), "utf8");
  fs.writeFileSync(path.join(runDir, "worker.json"), JSON.stringify({ pid: 99999999, runId: "run-nudge-inflight", startedAt: lockAt }), "utf8");

  let nowMs = f.now;
  const calls = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => nowMs, home: f.home, codexHome: f.codexHome,
    executor: async command => { calls.push(command); return { accepted: true, threadId: NEW_ID, handoffMode: "reused-handoff", nudgeSent: false }; }
  });
  t.after(() => manager.dispose());
  const opts = normalizeOptions({
    autoHandoffMode: "auto", autoHandoffBackend: "desktop", autoHandoffProjects: [f.project],
    autoHandoffCodexPath: f.codexExe, monitorProviders: ["pirten"], warnCalls: 85
  });
  manager.configure(opts, f.state);
  await manager.drain();

  assert.equal(calls.length, 0, "催写已真实发出且模型可能仍在写 HANDOFF：等待窗口内不得重复启动催写/打断原会话");
  let candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "starting");
  assert.match(candidate.reason, /等待原会话写出 HANDOFF\.md/);
  assert.match(candidate.reason, /不会重复催写或打断原会话/);
  let lock = JSON.parse(fs.readFileSync(path.join(dataDir, "auto-handoff-locks.json"), "utf8")).sessions[OLD_ID];
  assert.equal(lock.status, "starting");
  assert.equal(lock.ownerToken, "dead-old-instance", "等待期间不得改写锁或消耗新的催写次数");

  // 模型随后在原会话里写完合规 HANDOFF.md（mtime 晚于锁创建时间）
  fs.writeFileSync(handoffPath, HANDOFF, "utf8");
  const writtenAt = new Date(f.now + 5000);
  fs.utimesSync(handoffPath, writtenAt, writtenAt);
  nowMs = f.now + 10_000;
  manager.tick(f.state);
  await manager.drain();

  assert.equal(calls.length, 1, "HANDOFF.md 写好后应自动接管续接一次");
  assert.equal(calls[0].resumeFromExistingHandoff, true, "直接复用已写好的 HANDOFF.md，不再催写原会话");
  lock = JSON.parse(fs.readFileSync(path.join(dataDir, "auto-handoff-locks.json"), "utf8")).sessions[OLD_ID];
  assert.equal(lock.status, "launched");
  assert.equal(lock.nudgeAttempts, 1, "只计入之前真实发出的那 1 次催写，本次复用不再增加次数");
  candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "launched");
});

test("等待窗口到期仍没有合规 HANDOFF.md：按 2 次封顶失败且不启动新的催写/不打断原会话", async t => {
  const f = managerFixture(t);
  const dataDir = path.join(f.root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const lockAt = f.now - 30_000;
  const handoffPath = path.join(f.project, "HANDOFF.md");
  const oldTime = new Date(lockAt - 300_000);
  fs.utimesSync(handoffPath, oldTime, oldTime);
  fs.writeFileSync(path.join(dataDir, "auto-handoff-locks.json"), JSON.stringify({
    version: 1,
    sessions: {
      [OLD_ID]: {
        candidateId: "c-expire", status: "starting", at: lockAt, backend: "desktop", oldThreadId: OLD_ID,
        ownerToken: "dead-old-instance", ownerPid: 99999998, nudgeCountVersion: 2, nudgeAttempts: 1
      }
    }
  }));
  const runDir = path.join(dataDir, "auto-handoff-runs", "run-nudge-inflight-expire");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "request.json"), JSON.stringify({ backend: "desktop", oldThreadId: OLD_ID }), "utf8");
  fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    status: "nudge-started", stage: "nudge", oldThreadId: OLD_ID, nudgeSent: true, threadCreated: false, at: lockAt + 3000
  }), "utf8");
  fs.writeFileSync(path.join(runDir, "worker.json"), JSON.stringify({ pid: 99999999, runId: "run-nudge-inflight-expire", startedAt: lockAt }), "utf8");

  let nowMs = f.now;
  const calls = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => nowMs, home: f.home, codexHome: f.codexHome,
    executor: async command => { calls.push(command); return { accepted: true, threadId: NEW_ID }; }
  });
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({
    autoHandoffMode: "auto", autoHandoffBackend: "desktop", autoHandoffProjects: [f.project],
    autoHandoffCodexPath: f.codexExe, monitorProviders: ["pirten"], warnCalls: 85
  }), f.state);
  await manager.drain();
  assert.equal(calls.length, 0);

  nowMs = f.now + 9 * 60_000;
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 0, "等待超时后已满 2 次催写：必须直接失败，不能再启动 worker 催写/打断原会话");
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "failed");
  assert.match(candidate.reason, /已累计发送 2 次催写/);
  const lock = JSON.parse(fs.readFileSync(path.join(dataDir, "auto-handoff-locks.json"), "utf8")).sessions[OLD_ID];
  assert.equal(lock.status, "failed");
  assert.equal(lock.nudgeAttempts, 2, "补记已真实发出的第 2 次催写");
});

test("手动允许重试：失败后原会话补写出合规 HANDOFF.md，即使已达 2 次封顶也直接复用续接而不是再催写", async t => {
  const f = managerFixture(t);
  fs.mkdirSync(path.join(f.root, "data"), { recursive: true });
  const lockAt = f.now - 120_000;
  const handoffPath = path.join(f.project, "HANDOFF.md");
  // 失败时项目里是旧 HANDOFF；失败后模型补写出了新的合规 HANDOFF.md（mtime 晚于失败锁时刻）
  const oldTime = new Date(lockAt - 60_000);
  fs.utimesSync(handoffPath, oldTime, oldTime);
  fs.writeFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), JSON.stringify({
    version: 1,
    sessions: {
      [OLD_ID]: {
        candidateId: "c-manual", status: "failed", at: lockAt, backend: "desktop", oldThreadId: OLD_ID,
        stage: "preflight", nudgeSent: false, nudgeAttempts: 2, nudgeCountVersion: 2, retryable: false, retryCount: 0,
        error: "已禁用插件兜底续接提示词，未自动新建会话（该会话已累计发送 2 次催写仍未完成交接，本次未再催写：未打断原会话、未发送任何指令；请手动处理该会话）"
      }
    }
  }));
  const freshTime = new Date(lockAt + 60_000);
  fs.utimesSync(handoffPath, freshTime, freshTime);

  const seen = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now, home: f.home, codexHome: f.codexHome,
    executor: async command => { seen.push(command); return { accepted: true, threadId: NEW_ID, handoffMode: "reused-handoff", nudgeSent: false }; }
  });
  t.after(() => manager.dispose());
  const opts = normalizeOptions({
    autoHandoffMode: "auto", autoHandoffBackend: "desktop", autoHandoffProjects: [f.project],
    autoHandoffCodexPath: f.codexExe, monitorProviders: ["pirten"], warnCalls: 85
  });
  manager.configure(opts, f.state);
  await manager.drain();
  assert.equal(seen.length, 0, "失败锁本身不会自动重试");
  let candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "failed");

  manager.configure({ ...opts, autoHandoffResetId: `${candidate.id}:${f.now + 1}` }, f.state);
  await manager.drain();
  assert.equal(seen.length, 1, "检测到失败后新写出的合规 HANDOFF.md 应允许手动重试并直接复用续接");
  assert.equal(seen[0].resumeFromExistingHandoff, true, "复用现有 HANDOFF.md，不再发催写指令");
  assert.equal(seen[0].nudgeFirst, false, "已达 2 次封顶后也不得再催写");
  candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "launched");
  const lock = JSON.parse(fs.readFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), "utf8")).sessions[OLD_ID];
  assert.equal(lock.status, "launched");
  assert.equal(lock.nudgeAttempts, 2, "复用现有 HANDOFF 不得增加催写次数");
});

test("前端 normalizeUiOptions 与后端同步：上限 100，默认 85 轮/85 次/212.5K，旧默认自动迁移", async () => {
  const code = fs.readFileSync(new URL("../ui/shared-ui.js", import.meta.url), "utf8");
  assert.match(code, /warnCalls: 85/);
  assert.match(code, /maxCalls: 100/);
  assert.doesNotMatch(code, /Math\.min\(opts\.maxCalls, 95\)/);
  assert.doesNotMatch(code, /Math\.min\(opts\.warnTurns, 80\)/);
});
