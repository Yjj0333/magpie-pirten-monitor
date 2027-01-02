import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  createInitialState, recordGatewayRequest, recordGatewayResponse, normalizeOptions
} from "../src/analyzer.mjs";
import {
  createAutoHandoffManager, findCodexExecutable, findOrcaExecutable, buildWindowsTerminalHandoffCommand,
  buildCodexDesktopHandoffCommand, buildOrcaHandoffCommand, buildAutoHandoffCommand,
  launchCodexDesktopHandoff, launchAutoHandoff,
  normalizeAutoHandoffMode, normalizeAutoHandoffBackend, isAutoRetryableHandoffFailure,
  HANDOFF_RESUME_MESSAGE, HANDOFF_WRITE_MESSAGE, buildHandoffWriteMessage
} from "../src/auto-handoff.mjs";
import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";

const HANDOFF = `# 当前总目标与验收标准\n完成交接测试。\n# 已完成改动清单\n已修改测试文件。\n# 已运行验证与真实结果\n测试通过。\n# 未完成事项与下一步第一条指令\n继续下一步。\n# 关键约束与已排雷结论\n不得执行真实终端。\n`;
const SESSION_ID = "11111111-1111-4111-8111-111111111111";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-auto-handoff-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  const localAppData = path.join(root, "Local");
  const bin = path.join(root, "bin");
  const codexPath = path.join(bin, "codex.exe");
  const wtPath = path.join(localAppData, "Microsoft", "WindowsApps", "wt.exe");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  fs.writeFileSync(codexPath, "synthetic");
  fs.writeFileSync(wtPath, "synthetic");
  fs.writeFileSync(path.join(project, "HANDOFF.md"), HANDOFF);

  const now = new Date(2027, 0, 1, 12, 0, 0).getTime();
  const state = createInitialState(now);
  const request = recordGatewayRequest(state,
    { model: "pirten/gpt-6.3-astra", input: "完成自动交接隔离测试" },
    { session: SESSION_ID, provider: "pirten" }, {}, now);
  recordGatewayResponse(state, { output: [{ type: "message", role: "assistant", content: "已写好交接文件" }] },
    { session: SESSION_ID, provider: "pirten", status: 200 }, {}, now + 1000, request.requestId);
  const session = state.sessions[SESSION_ID];
  session.totalCalls = 67;
  session.strictTurns = 56;
  session.countSource = "client_history";
  const day = path.join(codexHome, "sessions", "2027", "01", "01");
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-test-${SESSION_ID}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id: SESSION_ID, cwd: project } }),
    JSON.stringify({ type: "turn_context", payload: { cwd: project, model: "pirten/gpt-6.3-astra", sandbox_policy: { type: "workspace-write" }, approval_policy: "never", effort: "high" } })
  ].join("\n"));
  const options = normalizeOptions({
    autoHandoffMode: "preview", autoHandoffProjects: [project], autoHandoffCodexPath: codexPath,
    monitorProviders: ["pirten"], warnCalls: 67, warnTurns: 58
  });
  return { root, project, home, codexHome, localAppData, codexPath, wtPath, now, state, session, options };
}

function managerFor(f, calls) {
  return createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async command => { calls.push(command); return { accepted: true }; }
  });
}

test("自动发现覆盖 Codex 桌面版 .sandbox-bin 副本，模式始终回退到仅预演", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-codex-detect-"));
  const home = path.join(root, "home");
  const cli = path.join(home, ".codex", ".sandbox-bin", "codex.exe");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "synthetic");
  assert.equal(findCodexExecutable({ home, env: { PATH: "" } }), cli);
  assert.equal(normalizeAutoHandoffMode("semi"), "semi");
  assert.equal(normalizeAutoHandoffMode("full-send-everything"), "preview");
  fs.rmSync(root, { recursive: true, force: true });
});

test("未达红线的旧会话不干扰最近活跃会话；旧会话上下文达 220K 则必须交接", async t => {
  const f = fixture(t);
  f.session.totalCalls = 10;
  f.session.strictTurns = 58;
  const newerId = "22222222-2222-4222-8222-222222222222";
  const request = recordGatewayRequest(f.state,
    { model: "pirten/gpt-6.3-astra", input: "新会话继续执行" },
    { session: newerId, provider: "pirten" }, {}, f.now + 4000);
  recordGatewayResponse(f.state, { output: [{ type: "message", role: "assistant", content: "继续处理中" }] },
    { session: newerId, provider: "pirten", status: 200 }, {}, f.now + 4500, request.requestId);
  const newer = f.state.sessions[newerId];
  newer.totalCalls = 20;
  newer.strictTurns = 10;
  newer.countSource = "client_history";
  const day = path.join(f.codexHome, "sessions", "2027", "01", "01");
  fs.writeFileSync(path.join(day, `rollout-test-${newerId}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id: newerId, cwd: f.project } }),
    JSON.stringify({ type: "turn_context", payload: { cwd: f.project, model: "pirten/gpt-6.3-astra", sandbox_policy: { type: "workspace-write" }, approval_policy: "never", effort: "high" } })
  ].join("\n"));

  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.sessionShortId, "222222…2222", "应选中最近的会话而不是更早达到预警的旧会话");
  assert.equal(candidate.status, "waiting");
  assert.equal(candidate.waitingKind, "threshold");
  assert.match(candidate.reason, /尚未达到交接预警线/);
  assert.equal(calls.length, 0, "旧会话仅工具条目多但未达请求/上下文红线时，不干扰最新会话");

  f.session.inputTokens = 220000;
  f.session.tokenSource = "estimated";
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "旧会话上下文达到 220K 时必须自动交接，不因非最新/估算值被跳过");

  newer.totalCalls = 67;
  newer.strictTurns = 56;
  manager.tick(f.state);
  await manager.drain();
  assert.equal(manager.getView().projects[0].candidate.status, "waiting");
  assert.equal(calls.length, 1, "同项目刚完成一次交接进入冷却，不并发新建第二个会话");
  assert.equal(calls[0].oldThreadId, SESSION_ID, "先交接的是上下文达 220K 的旧会话");
});

test("同项目多个并行会话分别跟踪、可备注区分，并按项目串行交接加冷却", async t => {
  const f = fixture(t);
  f.session.totalCalls = 20;
  f.session.strictTurns = 10;
  const secondId = "22222222-2222-4222-8222-222222222222";
  const reqA = recordGatewayRequest(f.state,
    { model: "pirten/gpt-6.3-astra", input: "继续重构登录页" },
    { session: SESSION_ID, provider: "pirten" }, {}, f.now + 2000);
  const reqB = recordGatewayRequest(f.state,
    { model: "pirten/gpt-6.3-astra", input: "修复支付回调" },
    { session: secondId, provider: "pirten" }, {}, f.now + 3000);
  const second = f.state.sessions[secondId];
  assert.ok(second, "第二个同项目会话应已建立");
  const day = path.join(f.codexHome, "sessions", "2027", "01", "01");
  fs.writeFileSync(path.join(day, `rollout-test-${secondId}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id: secondId, cwd: f.project } }),
    JSON.stringify({ type: "turn_context", payload: { cwd: f.project, model: "pirten/gpt-6.3-astra", sandbox_policy: { type: "workspace-write" }, approval_policy: "never", effort: "high" } })
  ].join("\n"));

  let clock = f.now + 4500;
  const calls = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => clock, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async command => { calls.push(command); return { accepted: true }; }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "preview" }, f.state);
  await manager.drain();
  let view = manager.getView();
  assert.equal(view.projects[0].candidates.length, 2, "两个同时运行的会话都应被跟踪");
  const shortIds = view.projects[0].candidates.map(c => c.sessionShortId).sort();
  assert.deepEqual(shortIds, ["111111…1111", "222222…2222"]);
  assert.ok(view.projects[0].candidates.every(c => c.status === "waiting" && c.waitingKind === "running"));

  recordGatewayResponse(f.state, { output: [{ type: "message", role: "assistant", content: "登录页已整理" }] },
    { session: SESSION_ID, provider: "pirten", status: 200 }, {}, f.now + 5000, reqA.requestId);
  recordGatewayResponse(f.state, { output: [{ type: "message", role: "assistant", content: "支付回调已修复" }] },
    { session: secondId, provider: "pirten", status: 200 }, {}, f.now + 5100, reqB.requestId);
  for (const session of [f.session, second]) {
    session.totalCalls = 67;
    session.strictTurns = 56;
    session.countSource = "client_history";
  }
  f.session.title = "重构登录页";
  second.title = "修复支付回调";
  clock = f.now + 9000;
  manager.tick(f.state);
  await manager.drain();
  view = manager.getView();
  const candidates = view.projects[0].candidates;
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every(c => c.status === "ready"), "两个达标会话都应显示可以交接");
  const newer = candidates.find(c => c.sessionShortId === "222222…2222");
  const older = candidates.find(c => c.sessionShortId === "111111…1111");
  assert.equal(newer.sessionTitle, "修复支付回调");
  assert.equal(newer.totalCalls, 67);
  assert.equal(newer.strictTurns, 56);
  assert.equal(newer.lastActivityAt, f.now + 5100);
  assert.equal(older.sessionTitle, "重构登录页");

  manager.configure(normalizeOptions({
    ...f.options, autoHandoffMode: "semi",
    autoHandoffSessionLabels: { [newer.id]: "  支付修复  ", [older.id]: "登录重构" }
  }), f.state);
  view = manager.getView();
  const labeled = view.projects[0].candidates;
  assert.equal(labeled.find(c => c.id === newer.id).alias, "支付修复");
  assert.equal(labeled.find(c => c.id === older.id).alias, "登录重构");
  assert.ok(labeled.every(c => c.canApprove === true));

  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "同一项目一次只执行一个交接");
  assert.equal(calls[0].oldThreadId, secondId, "优先最近活跃的达标会话");
  view = manager.getView();
  assert.equal(view.projects[0].candidates.find(c => c.id === newer.id).status, "launched");
  const busy = view.projects[0].candidates.find(c => c.id === older.id);
  assert.equal(busy.status, "waiting");
  assert.equal(busy.waitingKind, "project-busy");
  assert.equal(busy.canApprove, false);

  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "冷却期内第二个会话不会立刻覆盖 HANDOFF.md");
  const cooling = manager.getView().projects[0].candidates.find(c => c.id === older.id);
  assert.equal(cooling.waitingKind, "project-busy");
  assert.match(cooling.reason, /刚完成一次交接|等待 \d+ 秒/);

  clock += 61_000;
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 2, "冷却结束后第二个达标会话可以继续交接");
  assert.equal(calls[1].oldThreadId, SESSION_ID);
  assert.equal(manager.getView().projects[0].candidates.find(c => c.id === older.id).status, "launched");
});

test("仅预演不执行；半自动确认后执行一次且重复确认不重复启动", async t => {
  const f = fixture(t);
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure(f.options, f.state);
  await manager.drain();
  let candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "ready");
  assert.equal(candidate.canApprove, false);
  assert.equal(calls.length, 0, "仅预演绝不启动进程");

  manager.configure({ ...f.options, autoHandoffMode: "semi" }, f.state);
  candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.canApprove, true);
  const runId = manager.getView().runId;
  assert.ok(runId);
  manager.configure({ ...f.options, autoHandoffMode: "semi", autoHandoffApproveId: `${runId}:${candidate.id}` }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1, JSON.stringify(manager.getView()));
  assert.equal(manager.getView().projects[0].candidate.status, "launched");
  manager.configure({ ...f.options, autoHandoffMode: "semi", autoHandoffApproveId: `${runId}:${candidate.id}` }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1, JSON.stringify(manager.getView()));
  assert.ok(fs.existsSync(path.join(f.root, "data", "auto-handoff-locks.json")));
});

test("重启后遗留的半自动确认自动失效，必须在新运行中重新确认", async t => {
  const f = fixture(t);
  const firstCalls = [];
  const first = managerFor(f, firstCalls);
  first.configure({ ...f.options, autoHandoffMode: "semi" }, f.state);
  const candidate = first.getView().projects[0].candidate;
  const staleApproval = `${first.getView().runId}:${candidate.id}`;
  first.dispose();

  const calls = [];
  const second = managerFor(f, calls);
  t.after(() => second.dispose());
  second.configure({ ...f.options, autoHandoffMode: "semi", autoHandoffApproveId: staleApproval }, f.state);
  await second.drain();
  assert.equal(calls.length, 0, "旧运行确认不能触发执行");
  assert.equal(second.getView().projects[0].candidate.status, "ready");
  assert.notEqual(second.getView().runId, first.getView().runId);

  const freshApproval = `${second.getView().runId}:${candidate.id}`;
  second.configure({ ...f.options, autoHandoffMode: "semi", autoHandoffApproveId: freshApproval }, f.state);
  await second.drain();
  assert.equal(calls.length, 1, "当前运行中确认后只执行一次");
});

test("带点击时间的确认在有效期内不受 runId 上下文差异影响，过期确认被忽略", async t => {
  const f = fixture(t);
  const calls = [];
  let clockNow = f.now + 5000;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => clockNow, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async command => { calls.push(command); return { accepted: true }; }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "semi" }, f.state);
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "ready");
  manager.configure({ ...f.options, autoHandoffMode: "semi",
    autoHandoffApproveId: `other-runtime:${candidate.id}:${f.now + 4500}` }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "有效期内的确认不应因 runId 来源不同被丢弃");

  const f2 = fixture(t);
  const calls2 = [];
  const expired = createAutoHandoffManager({
    rootDir: f2.root, now: () => f2.now + 5000, home: f2.home, codexHome: f2.codexHome,
    env: { LOCALAPPDATA: f2.localAppData, PATH: "" },
    executor: async command => { calls2.push(command); return { accepted: true }; }
  });
  t.after(() => expired.dispose());
  expired.configure({ ...f2.options, autoHandoffMode: "semi" }, f2.state);
  const c2 = expired.getView().projects[0].candidate;
  expired.configure({ ...f2.options, autoHandoffMode: "semi",
    autoHandoffApproveId: `${expired.getView().runId}:${c2.id}:${f2.now - 120_000}` }, f2.state);
  await expired.drain();
  assert.equal(calls2.length, 0, "过期确认不得执行");
  assert.match(expired.getView().lastAction.message, /已过期/);
});

test("全自动对已达到预警的空闲会话自动发起两段式交接，同一旧会话只执行一次", async t => {
  const f = fixture(t);
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1, JSON.stringify(manager.getView()));
  const command = calls[0];
  assert.equal(command.backend, "desktop");
  assert.equal(command.codexPath, f.codexPath);
  assert.equal(command.project, f.project);
  assert.equal(command.oldThreadId, SESSION_ID);
  assert.equal(command.nudgePrompt, buildHandoffWriteMessage(f.options));
  assert.match(command.nudgePrompt, /当前会话已达到建议交接条件（58 轮 \/ 67 次调用预警线或 212\.5K tokens/);
  assert.match(command.nudgePrompt, /写完 `HANDOFF\.md` 后请立即停下/);
  assert.equal(command.prompt, HANDOFF_RESUME_MESSAGE);
  assert.equal(command.sandbox, "workspace-write");
  assert.equal(command.approval, "never");
  assert.equal(command.effort, "high");
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "同一旧会话不得重复发送催写或重复创建新会话");
});

test("文件不变也会随原会话达到预警而更新候选，执行前状态变化会取消", async t => {
  const f = fixture(t);
  f.session.totalCalls = 1;
  f.session.strictTurns = 1;
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "semi" }, f.state);
  assert.equal(manager.getView().projects[0].candidate.status, "waiting");
  f.session.totalCalls = 67;
  f.session.strictTurns = 56;
  manager.tick(f.state);
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "ready");
  assert.ok(candidate.profile);
  f.session.totalCalls = 10;
  f.session.strictTurns = 10;
  manager.configure({ ...f.options, autoHandoffMode: "semi", autoHandoffApproveId: `${manager.getView().runId}:${candidate.id}` }, f.state);
  await manager.drain();
  assert.equal(calls.length, 0);
  assert.equal(manager.getView().projects[0].candidate.status, "waiting");
});

test("未达红线的运行中会话显示运行中，一旦变红即使仍在运行也立即交接", async t => {
  const f = fixture(t);
  f.session.totalCalls = 20;
  f.session.strictTurns = 10;
  f.session.inFlightCount = 1;
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  let candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "waiting");
  assert.equal(candidate.waitingKind, "running");
  assert.equal(candidate.sessionShortId, "111111…1111");
  assert.ok(candidate.profile);
  assert.match(candidate.reason, /运行/);
  assert.equal(calls.length, 0, "未达红线且运行中不交接");

  f.session.totalCalls = 67;
  f.session.strictTurns = 56;
  manager.tick(f.state);
  await manager.drain();
  candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "launched");
  assert.equal(candidate.waitingKind, "");
  assert.equal(calls.length, 1, "达到红线后无需等本轮响应结束，立即交接");
});

test("只有已归档会话时不冒充未达预警，并清除残留的旧会话信息", t => {
  const f = fixture(t);
  f.session.archived = true;
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "semi" }, f.state);
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "waiting");
  assert.equal(candidate.waitingKind, "unmatched");
  assert.equal(candidate.sessionShortId, "");
  assert.equal(candidate.profile, null);
  assert.match(candidate.reason, /已归档/);
});

test("请求进入与响应结束都会立即触发自动交接重新评估", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-handoff-tick-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let ticks = 0;
  const manager = {
    configure() {},
    tick() { ticks += 1; },
    getView() { return { mode: "preview", backend: "desktop", projects: [], dependencies: {}, lastAction: null, locksCorrupt: false }; },
    dispose() {}
  };
  const runtime = createPirtenHooksRuntime({
    rootDir: root, home: path.join(root, "home"), autoHandoffManager: manager,
    disableBackgroundTick: true, notifyLogFile: false, rearmThresholdNotifications: false
  });
  t.after(() => runtime.dispose());
  const ctx = { session: "tick-session", provider: "pirten" };
  await runtime.onRequest({ model: "pirten/gpt-6.3-astra", input: "hello tick" }, ctx);
  assert.equal(ticks, 1, "请求一进入就刷新自动交接，不应等服务结束后才识别");
  await runtime.onResponse({ output: [{ type: "message", role: "assistant", content: "done" }] },
    Object.assign(ctx, { status: 200 }));
  assert.equal(ticks, 2, "响应结束应再次触发自动交接评估");
});

test("从预演切到全自动时，空闲预警会话立即发起一次两段式交接", async t => {
  const f = fixture(t);
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure(f.options, f.state);
  const previewCandidate = manager.getView().projects[0].candidate;
  assert.equal(previewCandidate.status, "ready");
  assert.match(previewCandidate.reason, /先向桌面原会话发送催写/);
  assert.equal(calls.length, 0, "仅预演绝不发送催写指令或新建会话");
  fs.writeFileSync(path.join(f.project, "HANDOFF.md"), HANDOFF + "预演期间新增。\n");
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 0);
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "切换全自动后应立即为该空闲预警会话发起两段式交接");
  assert.equal(calls[0].oldThreadId, SESSION_ID);
  assert.equal(calls[0].nudgePrompt, buildHandoffWriteMessage(f.options));
  assert.equal(calls[0].prompt, HANDOFF_RESUME_MESSAGE);
});

test("交接说明里的 pass=false 布尔标记不会被误判为敏感凭据", async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.project, "HANDOFF.md"), HANDOFF + "预检 pass=false，隔离目录整组 audit-upload 未通过。\n");
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "semi" }, f.state);
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "ready", JSON.stringify(candidate));
  assert.equal(candidate.canApprove, true);
  assert.doesNotMatch(candidate.reason, /敏感凭据/);
  assert.equal(calls.length, 0);
});

test("需要人工审批的会话不会自动发送催写指令", async t => {
  const f = fixture(t);
  const rollout = path.join(f.codexHome, "sessions", "2027", "01", "01", `rollout-test-${SESSION_ID}.jsonl`);
  fs.appendFileSync(rollout, "\n" + JSON.stringify({ type: "turn_context", payload: {
    cwd: f.project, model: "pirten/gpt-6.3-astra", sandbox_policy: { type: "workspace-write" }, approval_policy: "on-request", effort: "high"
  } }));
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "blocked");
  assert.match(candidate.reason, /人工审批/);
  assert.equal(calls.length, 0);
});

test("敏感交接文件、缺少五节或无项目白名单均不会执行", async t => {
  const f = fixture(t);
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffProjects: [], autoHandoffMode: "auto" }, f.state);
  assert.equal(manager.getView().projects.length, 0);
  fs.writeFileSync(path.join(f.project, "HANDOFF.md"), HANDOFF + "password=do-not-send-this\n");
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  assert.equal(manager.getView().projects[0].candidate.status, "blocked");
  assert.match(manager.getView().projects[0].candidate.reason, /敏感凭据/);
  assert.equal(calls.length, 0);
});

test("命令构建拒绝缺失权限上下文，且参数不经过 shell", t => {
  const f = fixture(t);
  const base = { project: f.project, provider: "pirten", model: "gpt-6.3-astra", profile: {
    model: "pirten/gpt-6.3-astra", cwd: f.project, sandbox: "workspace-write", approval: "never", effort: "high"
  } };
  const command = buildWindowsTerminalHandoffCommand(base, { codexPath: f.codexPath, wtPath: f.wtPath });
  assert.equal(command.args.includes(";"), false);
  assert.throws(() => buildWindowsTerminalHandoffCommand({ ...base, profile: { ...base.profile, approval: "unknown" } },
    { codexPath: f.codexPath, wtPath: f.wtPath }), /unsupported-profile/);
});

test("桌面接口为默认后端，完整继承权限；非桌面端会话的交互审批回退终端，新建会话固定 approval=never", t => {
  const f = fixture(t);
  const base = { id: "candidate-1", project: f.project, provider: "pirten", model: "gpt-6.3-astra", clientSessionId: SESSION_ID, profile: {
    model: "pirten/gpt-6.3-astra", cwd: f.project, sandbox: "danger-full-access", approval: "never", effort: "ultra"
  } };
  const deps = { backend: "desktop", codexPath: f.codexPath, wtPath: f.wtPath, rootDir: f.root, nodePath: process.execPath };
  const desktop = buildCodexDesktopHandoffCommand(base, deps);
  assert.equal(desktop.backend, "desktop");
  assert.equal(desktop.oldThreadId, SESSION_ID);
  assert.equal(desktop.nudgePrompt, HANDOFF_WRITE_MESSAGE);
  assert.equal(desktop.sandbox, "danger-full-access");
  assert.equal(desktop.approval, "never");
  assert.equal(desktop.effort, "ultra");
  assert.equal(desktop.prompt, HANDOFF_RESUME_MESSAGE);
  assert.equal(desktop.args, undefined, "提示词不进入命令行");
  assert.equal(normalizeAutoHandoffBackend("invalid"), "desktop");
  // 非桌面端会话（没有桌面 App 来源）需要人工审批时，单选桌面后端仍回退可见终端，不在后台硬驱动。
  const interactive = { ...base, profile: { ...base.profile, approval: "on-request" } };
  const fallback = buildAutoHandoffCommand(interactive, deps);
  assert.equal(fallback.backend, "terminal");
  assert.equal(fallback.executable, f.wtPath);
  assert.ok(fallback.args.includes("on-request"));
  // 桌面接口构建器不再拒绝 on-request：原会话走桌面 App 原生 UI 催写，但新会话由无头 app-server 创建，必须强制 never。
  const forcedNever = buildCodexDesktopHandoffCommand(interactive, deps);
  assert.equal(forcedNever.backend, "desktop");
  assert.equal(forcedNever.approval, "never");
  assert.equal(forcedNever.sandbox, "danger-full-access");
});

test("桌面端会话在 App 里续聊后变成 on-request 仍可走桌面接口自动交接（新会话固定 never）", async t => {
  const f = fixture(t);
  const day = path.join(f.codexHome, "sessions", "2027", "01", "01");
  fs.writeFileSync(path.join(day, `rollout-test-${SESSION_ID}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id: SESSION_ID, cwd: f.project, originator: "codex_work_desktop", source: "vscode" } }),
    JSON.stringify({ type: "turn_context", payload: { cwd: f.project, model: "pirten/gpt-6.3-astra", sandbox_policy: { type: "workspace-write" }, approval_policy: "on-request", effort: "high" } })
  ].join("\n"));
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({
    ...f.options, autoHandoffMode: "auto", autoHandoffBackend: "desktop"
  }), f.state);
  await manager.drain();
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "launched", candidate.reason);
  assert.equal(candidate.backend, "desktop");
  assert.equal(calls.length, 1, "on-request 桌面端会话不应再被 blocked");
  assert.equal(calls[0].backend, "desktop");
  assert.equal(calls[0].oldThreadId, SESSION_ID);
  assert.equal(calls[0].sandbox, "workspace-write");
  assert.equal(calls[0].approval, "never", "临时 app-server 创建的新会话必须 approval=never，不能继承 on-request");
  assert.equal(calls[0].nudgeFirst, true, "原会话催写由桌面 App 原生输入框完成，仍走两段式");
});

test("Orca 聊天后端：发现 CLI、校验 Codex→Orca 会话映射、构建命令且不进终端", t => {
  const f = fixture(t);
  const orcaPath = path.join(f.root, "bin", "orca.exe");
  fs.writeFileSync(orcaPath, "synthetic");
  assert.equal(findOrcaExecutable({ explicitPath: orcaPath, env: { PATH: "" }, home: f.home, allowRegistry: false }), orcaPath);
  assert.equal(findOrcaExecutable({ env: { Path: path.dirname(orcaPath) }, home: f.home, allowRegistry: false }), orcaPath, "兼容 Bun 下只有大驼峰 Path 的环境");
  const orcaSessionId = "33333333-3333-4333-8333-333333333333";
  const base = { id: "candidate-orca", project: f.project, provider: "pirten", model: "gpt-6.3-astra", clientSessionId: SESSION_ID, orcaSessionId, profile: {
    model: "pirten/gpt-6.3-astra", cwd: f.project, sandbox: "workspace-write", approval: "never", effort: "high"
  } };
  const deps = { backend: "orca", orcaPath, rootDir: f.root, nodePath: process.execPath };
  const command = buildOrcaHandoffCommand(base, deps);
  assert.equal(command.backend, "orca");
  assert.equal(command.orcaSessionId, orcaSessionId);
  assert.equal(command.oldThreadId, SESSION_ID);
  assert.equal(command.nudgePrompt, HANDOFF_WRITE_MESSAGE);
  assert.equal(command.prompt, HANDOFF_RESUME_MESSAGE);
  assert.equal(command.args, undefined, "提示词不进入命令行");
  assert.equal(command.modality, "chat");
  const terminalCommand = buildOrcaHandoffCommand({ ...base, orcaModality: "terminal" }, deps);
  assert.equal(terminalCommand.modality, "terminal");
  assert.throws(() => buildOrcaHandoffCommand({ ...base, orcaSessionId: "" }, deps), /未找到该 Codex 会话对应的 Orca 会话/);
  assert.throws(() => buildOrcaHandoffCommand({ ...base, profile: { ...base.profile, approval: "on-request" } }, deps), /interactive-approval-requires-terminal/);
  assert.equal(normalizeAutoHandoffBackend("orca"), "orca");
});

test("Orca 聊天按半自动确认只执行一次，并记录 Orca 原会话 ID", async t => {
  const f = fixture(t);
  const orcaPath = path.join(f.root, "bin", "orca.exe");
  fs.writeFileSync(orcaPath, "synthetic");
  const orcaSessionId = "33333333-3333-4333-8333-333333333333";
  const calls = [];
  const makeManager = () => createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    orcaSessionLookup: id => id === SESSION_ID ? orcaSessionId : "",
    executor: async (command, onProgress) => {
      calls.push(command);
      onProgress?.("nudge-started");
      return { accepted: true, backend: "orca", threadId: "44444444-4444-4444-8444-444444444444" };
    }
  });
  let manager = makeManager();
  t.after(() => manager.dispose());
  const previewOptions = normalizeOptions({
    ...f.options, autoHandoffMode: "preview", autoHandoffBackend: "orca", autoHandoffOrcaPath: orcaPath
  });
  manager.configure(previewOptions, f.state);
  await manager.drain();
  let view = manager.getView();
  assert.equal(view.backend, "orca");
  assert.equal(view.dependencies.orcaFound, true);
  assert.equal(view.dependencies.orcaPath, orcaPath);
  let candidate = view.projects[0].candidate;
  assert.equal(candidate.status, "ready");
  assert.equal(candidate.backend, "orca");
  assert.equal(candidate.canApprove, false);
  assert.match(candidate.reason, /一旦变红立即接管/);
  assert.equal(calls.length, 0, "仅预演不执行");

  manager.configure({ ...previewOptions, autoHandoffMode: "semi" }, f.state);
  view = manager.getView();
  candidate = view.projects[0].candidate;
  assert.equal(candidate.canApprove, true);
  const approveId = `${view.runId}:${candidate.id}:${f.now + 5000}`;
  manager.configure({ ...previewOptions, autoHandoffMode: "semi", autoHandoffApproveId: approveId }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].backend, "orca");
  assert.equal(calls[0].orcaSessionId, orcaSessionId);
  view = manager.getView();
  assert.equal(view.projects[0].candidate.status, "launched");
  assert.match(view.projects[0].candidate.reason, /Orca/);
  await manager.drain();
  assert.equal(calls.length, 1, "同一原会话不会重复执行");
});

test("Orca 后端找不到原会话映射时明确阻止，不误用桌面接口", async t => {
  const f = fixture(t);
  const orcaPath = path.join(f.root, "bin", "orca.exe");
  fs.writeFileSync(orcaPath, "synthetic");
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    orcaSessionLookup: () => "",
    executor: async () => { throw new Error("不应执行"); }
  });
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({
    ...f.options, autoHandoffMode: "preview", autoHandoffBackend: "orca", autoHandoffOrcaPath: orcaPath
  }), f.state);
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "blocked");
  assert.match(candidate.reason, /未在 Orca 中找到这个原会话/);
});

test("Orca 终端代理（CLI 模式）可预览并透传 terminal 模式执行，不误走聊天接口", async t => {
  const f = fixture(t);
  const orcaPath = path.join(f.root, "bin", "orca.exe");
  fs.writeFileSync(orcaPath, "synthetic");
  const calls = [];
  const makeManager = () => createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    orcaSessionLookup: () => ({ orcaSessionId: "33333333-3333-4333-8333-333333333333", modality: "terminal" }),
    executor: async command => {
      calls.push(command);
      return { accepted: true, backend: "orca", threadId: "term_55555555-5555-4555-8555-555555555555" };
    }
  });
  let manager = makeManager();
  t.after(() => manager.dispose());
  const previewOptions = normalizeOptions({
    ...f.options, autoHandoffMode: "preview", autoHandoffBackend: "orca", autoHandoffOrcaPath: orcaPath
  });
  manager.configure(previewOptions, f.state);
  await manager.drain();
  let view = manager.getView();
  let candidate = view.projects[0].candidate;
  assert.equal(candidate.status, "ready");
  assert.equal(candidate.backend, "orca");
  assert.match(candidate.reason, /打断原终端代理/);
  assert.equal(calls.length, 0, "仅预演不执行");

  manager.configure({ ...previewOptions, autoHandoffMode: "semi" }, f.state);
  view = manager.getView();
  candidate = view.projects[0].candidate;
  assert.equal(candidate.canApprove, true);
  const approveId = `${view.runId}:${candidate.id}:${f.now + 5000}`;
  manager.configure({ ...previewOptions, autoHandoffMode: "semi", autoHandoffApproveId: approveId }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].backend, "orca");
  assert.equal(calls[0].modality, "terminal");
  assert.equal(calls[0].orcaSessionId, "33333333-3333-4333-8333-333333333333");
  view = manager.getView();
  assert.equal(view.projects[0].candidate.status, "launched");
  assert.match(view.projects[0].candidate.reason, /新建终端代理/);
});

test("桌面启动握手：明确启动才报成功，未知退出按可能创建处理，明确失败才抛错", async t => {
  const f = fixture(t);
  const candidate = { id: "candidate-launch", project: f.project, provider: "pirten", model: "gpt-6.3-astra", clientSessionId: SESSION_ID, profile: {
    model: "pirten/gpt-6.3-astra", cwd: f.project, sandbox: "workspace-write", approval: "never", effort: "high"
  } };
  const command = buildCodexDesktopHandoffCommand(candidate, {
    backend: "desktop", codexPath: f.codexPath, rootDir: f.root, nodePath: process.execPath
  });
  const started = await launchCodexDesktopHandoff(command, (_file, args) => {
    const request = JSON.parse(fs.readFileSync(args[1], "utf8"));
    fs.writeFileSync(request.statusFile, JSON.stringify({ status: "started", threadId: "123e4567-e89b-42d3-a456-426614174000" }));
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  });
  assert.equal(started.accepted, true);
  assert.equal(started.uncertain, undefined);

  const uncertain = await launchCodexDesktopHandoff(command, () => {
    const child = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => child.emit("exit", 1));
    return child;
  });
  assert.equal(uncertain.accepted, true);
  assert.equal(uncertain.uncertain, true);

  await assert.rejects(launchCodexDesktopHandoff(command, (_file, args) => {
    const request = JSON.parse(fs.readFileSync(args[1], "utf8"));
    fs.writeFileSync(request.statusFile, JSON.stringify({ status: "failed", error: "synthetic-launch-failure" }));
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  }), /synthetic-launch-failure/);
});

test("默认执行器只把进度回调当进度处理，不会误当 spawn 实现", async t => {
  const f = fixture(t);
  const candidate = { id: "candidate-default-executor", project: f.project, provider: "pirten", model: "gpt-6.3-astra", clientSessionId: SESSION_ID, profile: {
    model: "pirten/gpt-6.3-astra", cwd: f.project, sandbox: "workspace-write", approval: "never", effort: "high"
  } };
  const command = buildCodexDesktopHandoffCommand(candidate, {
    backend: "desktop", codexPath: f.codexPath, rootDir: f.root, nodePath: process.execPath
  });
  let spawned = 0;
  const progress = [];
  const result = await launchAutoHandoff(command, stage => progress.push(stage), (_file, args) => {
    spawned += 1;
    const request = JSON.parse(fs.readFileSync(args[1], "utf8"));
    fs.writeFileSync(request.statusFile, JSON.stringify({ status: "started", threadId: "123e4567-e89b-42d3-a456-426614174099" }));
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  });
  assert.equal(spawned, 1, "必须调用真正的 spawn 实现");
  assert.equal(result.accepted, true);
  assert.equal(result.threadId, "123e4567-e89b-42d3-a456-426614174099");
  assert.deepEqual(progress, []);
});

test("失败锁不会自动重试，但半自动下可手动清除失败记录后再次确认", async t => {
  const f = fixture(t);
  const calls = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async () => { calls.push("called"); throw new Error("synthetic-dispatch-failure"); }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  let view = manager.getView();
  const candidate = view.projects[0].candidate;
  assert.equal(candidate.status, "failed");
  assert.match(candidate.reason, /synthetic-dispatch-failure/);
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "失败后不会自动重试");

  const resetId = candidate.id + ":" + (f.now + 6000);
  manager.configure(normalizeOptions({ ...f.options, autoHandoffMode: "semi", autoHandoffResetId: resetId }), f.state);
  view = manager.getView();
  const revived = view.projects[0].candidates.find(item => item.id === candidate.id);
  assert.equal(revived.status, "ready");
  assert.equal(revived.canApprove, true);
  assert.match(manager.getView().lastAction.message, /已清除该会话的失败记录/);
  const locks = JSON.parse(fs.readFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), "utf8"));
  assert.equal(locks.sessions[SESSION_ID], undefined);
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "清除失败记录本身不会自动执行");

  manager.configure(normalizeOptions({ ...f.options, autoHandoffMode: "semi", autoHandoffApproveId: `${manager.getView().runId}:${candidate.id}:${f.now + 7000}` }), f.state);
  await manager.drain();
  assert.equal(calls.length, 2, "手动清除后需再次点击开始交接并确认才会重试");
});

test("全自动下失败会话可手动单次重试，其他失败锁不受影响", async t => {
  const f = fixture(t);
  let calls = 0;
  let shouldFail = true;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async () => {
      calls += 1;
      if (shouldFail) throw new Error("synthetic-orca-failure");
      return { accepted: true, backend: "desktop", threadId: NEW_THREAD_ID_FOR_TEST, handoffMode: "fallback" };
    }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  assert.equal(calls, 1);
  assert.equal(manager.getView().projects[0].candidate.status, "failed");

  shouldFail = false;
  manager.configure(normalizeOptions({
    ...f.options, autoHandoffMode: "auto", autoHandoffResetId: `${manager.getView().projects[0].candidate.id}:${f.now + 8000}`
  }), f.state);
  await manager.drain();
  assert.equal(calls, 2, "手动确认重试后立即对该会话再执行一次");
  assert.equal(manager.getView().projects[0].candidate.status, "launched");
  assert.match(manager.getView().projects[0].candidate.reason, /不生成兜底续接提示词/);
  await manager.drain();
  assert.equal(calls, 2, "重试后不会继续自动重试");
});
const NEW_THREAD_ID_FOR_TEST = "22222222-2222-4222-8222-222222222222";

test("可单独关闭某个对话的自动交接，其他对话不受影响，恢复后才重新参与", async t => {
  const f = fixture(t);
  const secondId = NEW_THREAD_ID_FOR_TEST;
  const secondProject = path.join(f.root, "project2");
  fs.mkdirSync(secondProject, { recursive: true });
  fs.writeFileSync(path.join(secondProject, "HANDOFF.md"), HANDOFF);
  const req = recordGatewayRequest(f.state,
    { model: "pirten/gpt-6.3-astra", input: "第二个项目继续执行" },
    { session: secondId, provider: "pirten" }, {}, f.now + 2000);
  recordGatewayResponse(f.state, { output: [{ type: "message", role: "assistant", content: "继续处理" }] },
    { session: secondId, provider: "pirten", status: 200 }, {}, f.now + 2500, req.requestId);
  const second = f.state.sessions[secondId];
  second.totalCalls = 67;
  second.strictTurns = 56;
  second.countSource = "client_history";
  const day = path.join(f.codexHome, "sessions", "2027", "01", "01");
  fs.writeFileSync(path.join(day, `rollout-test-${secondId}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id: secondId, cwd: secondProject } }),
    JSON.stringify({ type: "turn_context", payload: { cwd: secondProject, model: "pirten/gpt-6.3-astra", sandbox_policy: { type: "workspace-write" }, approval_policy: "never", effort: "high" } })
  ].join("\n"));

  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({
    ...f.options,
    autoHandoffMode: "auto",
    autoHandoffProjects: [f.project, secondProject],
    autoHandoffDisabledSessions: [SESSION_ID]
  }), f.state);
  await manager.drain();
  const view = manager.getView();
  const firstProject = view.projects.find(p => p.project === f.project);
  const otherProject = view.projects.find(p => p.project === secondProject);
  assert.equal(firstProject.candidate.status, "disabled");
  assert.equal(firstProject.candidate.waitingKind, "user-disabled");
  assert.equal(firstProject.candidate.autoHandoffDisabled, true);
  assert.equal(firstProject.candidate.canApprove, false);
  assert.match(firstProject.candidate.reason, /已终止该对话的自动交接/);
  assert.equal(otherProject.candidate.status, "launched", "已有会话被关闭自动交接时，另一个对话仍可正常自动交接");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].oldThreadId, secondId);

  manager.configure(normalizeOptions({
    ...f.options,
    autoHandoffMode: "auto",
    autoHandoffProjects: [f.project, secondProject],
    autoHandoffDisabledSessions: []
  }), f.state);
  await manager.drain();
  const reenabled = manager.getView().projects.find(p => p.project === f.project).candidate;
  assert.equal(reenabled.status, "launched", "恢复后该对话重新参与自动交接");
  assert.equal(reenabled.autoHandoffDisabled, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].oldThreadId, SESSION_ID);
});

test("关闭单个对话自动交接后，失败锁冷却到期也不会自动重试", async t => {
  const f = fixture(t);
  let now = f.now + 5000;
  let calls = 0;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => now, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async () => { calls += 1; throw new Error("synthetic-dispatch-failure"); }
  });
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({ ...f.options, autoHandoffMode: "auto" }), f.state);
  await manager.drain();
  assert.equal(calls, 1);
  assert.equal(manager.getView().projects[0].candidate.status, "failed");

  now += 61_000;
  manager.configure(normalizeOptions({
    ...f.options,
    autoHandoffMode: "auto",
    autoHandoffDisabledSessions: [SESSION_ID]
  }), f.state);
  await manager.drain();
  manager.tick(f.state);
  await manager.drain();
  const candidate = manager.getView().projects[0].candidate;
  assert.equal(calls, 1, "关闭自动交接后，即使失败锁已超过 60 秒冷却期也不得自动重试");
  assert.equal(candidate.status, "disabled");
  assert.equal(candidate.autoHandoffDisabled, true);
  const locks = JSON.parse(fs.readFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), "utf8"));
  assert.equal(locks.sessions[SESSION_ID].status, "failed", "禁用时不应删除原有失败锁");
});

test("终止交接会立即中止正在运行的交接任务、清除锁，并关闭该对话的后续自动交接", async t => {
  const f = fixture(t);
  let calls = 0;
  let aborted = false;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: (command) => new Promise((resolve, reject) => {
      calls += 1;
      command.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(Object.assign(new Error("用户已终止交接"), { code: "AUTO_HANDOFF_CANCELED" }));
      }, { once: true });
    })
  });
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({ ...f.options, autoHandoffMode: "auto" }), f.state);
  await new Promise(resolve => setTimeout(resolve, 10));
  let candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "starting", "自动交接应处于运行中状态");
  assert.equal(calls, 1);

  manager.configure(normalizeOptions({
    ...f.options,
    autoHandoffMode: "auto",
    autoHandoffDisabledSessions: [SESSION_ID],
    autoHandoffStopId: `${candidate.id}:${f.now + 6000}`
  }), f.state);
  await manager.drain();
  candidate = manager.getView().projects[0].candidate;
  assert.equal(aborted, true, "终止交接必须中止正在等待的交接任务");
  assert.equal(calls, 1);
  assert.equal(candidate.status, "disabled");
  assert.equal(candidate.waitingKind, "user-disabled");
  assert.match(candidate.reason, /已终止该对话的交接/);
  const locks = JSON.parse(fs.readFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), "utf8"));
  assert.equal(locks.sessions[SESSION_ID], undefined, "终止交接后应清除该对话的进行中锁");
  assert.match(String(manager.getView().lastAction?.message || ""), /终止.*交接/);
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls, 1, "终止后不再自动催写、重试或新建会话");
});

test("终止交接会清除失败锁，即使后来恢复自动交接也不会拿旧失败锁自动重试", async t => {
  const f = fixture(t);
  let now = f.now + 5000;
  let calls = 0;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => now, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async () => { calls += 1; throw new Error("synthetic-dispatch-failure"); }
  });
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({ ...f.options, autoHandoffMode: "auto" }), f.state);
  await manager.drain();
  assert.equal(calls, 1);
  const failed = manager.getView().projects[0].candidate;
  assert.equal(failed.status, "failed");

  manager.configure(normalizeOptions({
    ...f.options,
    autoHandoffMode: "auto",
    autoHandoffDisabledSessions: [SESSION_ID],
    autoHandoffStopId: `${failed.id}:${now + 1000}`
  }), f.state);
  await manager.drain();
  const locksPath = path.join(f.root, "data", "auto-handoff-locks.json");
  assert.equal(JSON.parse(fs.readFileSync(locksPath, "utf8")).sessions[SESSION_ID], undefined);
  assert.equal(manager.getView().projects[0].candidate.status, "disabled");

  now += 120_000;
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls, 1, "原失败锁已清除，冷却时间再长也不会自动重试");
});

test("终止已发起续接的对话只关闭后续自动交接，不删除已创建新会话的锁", async t => {
  const f = fixture(t);
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({ ...f.options, autoHandoffMode: "auto" }), f.state);
  await manager.drain();
  assert.equal(calls.length, 1);
  let candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "launched");
  const locksPath = path.join(f.root, "data", "auto-handoff-locks.json");
  assert.equal(JSON.parse(fs.readFileSync(locksPath, "utf8")).sessions[SESSION_ID].status, "launched");

  manager.configure(normalizeOptions({
    ...f.options,
    autoHandoffMode: "auto",
    autoHandoffDisabledSessions: [SESSION_ID],
    autoHandoffStopId: `${candidate.id}:${f.now + 9000}`
  }), f.state);
  await manager.drain();
  candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.status, "disabled");
  assert.match(candidate.reason, /已创建续接会话.*无法撤回/);
  assert.equal(JSON.parse(fs.readFileSync(locksPath, "utf8")).sessions[SESSION_ID].status, "launched", "不得删除已创建新会话的 launched 锁，避免恢复后重复新建");
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "关闭后不得再次自动交接");
});

test("桌面后端不依赖 Windows Terminal，半自动仍只执行一次", async t => {
  const f = fixture(t);
  fs.rmSync(f.wtPath);
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffBackend: "desktop" }, f.state);
  let view = manager.getView();
  assert.equal(view.projects[0].candidate.status, "ready");
  assert.equal(view.projects[0].candidate.backend, "desktop");
  assert.equal(view.dependencies.terminalFound, false);
  manager.configure({ ...f.options, autoHandoffBackend: "desktop", autoHandoffMode: "semi" }, f.state);
  const candidate = manager.getView().projects[0].candidate;
  manager.configure({ ...f.options, autoHandoffBackend: "desktop", autoHandoffMode: "semi",
    autoHandoffApproveId: `${manager.getView().runId}:${candidate.id}` }, f.state);
  await manager.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].backend, "desktop");
});

test("两段式交接进度会实时反映在候选状态中，桌面端完成后标记已发起续接", async t => {
  const f = fixture(t);
  const calls = [];
  let progress = null;
  let finish = null;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: (command, onProgress) => {
      calls.push(command);
      progress = onProgress;
      return new Promise(resolve => { finish = () => resolve({ accepted: true, threadId: "22222222-2222-4222-8222-222222222222" }); });
    }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "semi" }, f.state);
  const candidate = manager.getView().projects[0].candidate;
  manager.configure({ ...f.options, autoHandoffMode: "semi",
    autoHandoffApproveId: `${manager.getView().runId}:${candidate.id}` }, f.state);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(typeof progress, "function");
  assert.equal(manager.getView().projects[0].candidate.status, "starting");
  assert.match(manager.getView().projects[0].candidate.reason, /正在准备交接/);
  progress("nudge-started");
  assert.match(manager.getView().projects[0].candidate.reason, /已向原会话发送催写 HANDOFF\.md 指令，等待本轮完成/);
  f.session.inFlightCount = 1;
  manager.tick(f.state);
  assert.equal(manager.getView().projects[0].candidate.status, "starting", "催写轮次进行中仍应显示交接进度");
  assert.match(manager.getView().projects[0].candidate.reason, /等待本轮完成/);
  progress("handoff-validated");
  assert.match(manager.getView().projects[0].candidate.reason, /交接上下文已就绪，正在创建新会话/);
  finish();
  await manager.drain();
  const done = manager.getView().projects[0].candidate;
  assert.equal(done.status, "launched");
  assert.match(done.reason, /已在原会话发送催写.*新建桌面会话续接/);
  assert.equal(calls[0].nudgePrompt, buildHandoffWriteMessage(f.options));
  assert.equal(calls[0].prompt, HANDOFF_RESUME_MESSAGE);
  assert.equal(calls[0].nudgeFirst, true, "桌面端默认先向原会话真实发送 70/70/220K 催写并写好 HANDOFF.md 后再新建会话");
  assert.equal(calls[0].openDesktop, false, "默认不擅自打开新聊天窗口切换当前视图");
});

test("运行时 options 通道即时写快照，持久化统计不包含 HANDOFF 正文", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-handoff-runtime-"));
  const home = path.join(root, "home");
  const runtime = createPirtenHooksRuntime({ rootDir: root, home, clock: () => Date.now() });
  t.after(() => {
    runtime.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  runtime.updateOptions({ autoHandoffMode: "preview", autoHandoffProjects: [], autoHandoffCodexPath: "" });
  const snapshotSource = fs.readFileSync(path.join(root, "ui", "live-state.js"), "utf8");
  const snapshot = JSON.parse(snapshotSource.slice(snapshotSource.indexOf("=") + 1).split(";\n")[0]);
  assert.equal(snapshot.autoHandoff.mode, "preview");
  assert.equal(snapshot.autoHandoff.backend, "desktop");
  assert.deepEqual(snapshot.autoHandoff.projects, []);
  assert.ok(snapshot.autoHandoff.dependencies);
  const persisted = fs.readFileSync(path.join(root, "data", "state.json"), "utf8");
  assert.equal(persisted.includes("autoHandoff"), false);
  assert.equal(persisted.includes(HANDOFF), false);
});

test("面板仅有一组三档控件，默认预演且危险动作需要二次确认", () => {
  const root = path.resolve(".");
  const html = fs.readFileSync(path.join(root, "ui", "index.html"), "utf8");
  const app = fs.readFileSync(path.join(root, "ui", "app.js"), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal((html.match(/data-handoff-mode=/g) || []).length, 3);
  assert.ok(html.includes("optAutoHandoffProjects"));
  assert.ok(html.includes("optAutoHandoffBackend"));
  assert.ok(html.includes("optAutoHandoffCodexPath"));
  assert.ok(html.includes("optAutoHandoffOrcaPath"));
  assert.ok(html.includes('data-handoff-backend="orca"') && html.includes('data-handoff-backend="desktop"') && html.includes('id="autoHandoffBackendList"'), "设置中应提供可多选的启动方式（含 Orca / 桌面 / Windows Terminal）");
  assert.ok(app.includes("Orca CLI 已就绪"));
  assert.ok(app.includes("autoHandoffOrcaPath"));
  assert.ok(app.includes("requireSecondHandoffClick"));
  assert.ok(app.includes("autoHandoffApproveId"));
  assert.ok(app.includes('+ ":" + candidateId + ":" + Date.now()'), "半自动确认应带点击时间以避免跨运行上下文误判旧确认");
  assert.ok(app.includes("autoHandoffSessionLabels"), "应支持给同项目并行会话设置备注名");
  assert.ok(app.includes("handoff-candidate-alias"), "面板应提供备注名输入框");
  assert.ok(app.includes("autoHandoffDisabledSessions"), "应支持按单个对话关闭自动交接");
  assert.ok(app.includes("autoHandoffStopId"), "应支持终止进行中的交接任务");
  assert.ok(app.includes("data-toggle-handoff-session"), "已终止的对话应可恢复自动交接");
  assert.ok(app.includes("data-terminate-handoff"), "自动交接候选行应提供终止交接按钮");
  assert.ok(app.includes("\"终止交接\"") && app.includes("\"恢复自动交接\""), "会话卡片与候选行应可终止/恢复自动交接");
  assert.ok(app.includes("HANDOFF_PROJECT_FOLD_STORAGE_KEY") && app.includes("handoffProjectFold"), "自动交接项目分组应支持折叠并记住每个项目的展开/折叠状态");
  assert.ok(app.includes("aria-expanded") && app.includes("auto-handoff-project-chevron"), "项目分组标题应可点击展开/折叠且带有无障碍展开状态");
  assert.ok(app.includes("auto-handoff-project-badge"), "项目折叠标题应汇总展示可交接、交接中、失败、已续接等会话数量");
  assert.equal(pkg.magpie.options.autoHandoffStopId, "");
  assert.equal(pkg.magpie.options.autoHandoffDisabledSessions && typeof pkg.magpie.options.autoHandoffDisabledSessions, "object");
  assert.equal(pkg.magpie.options.autoHandoffSessionLabels && typeof pkg.magpie.options.autoHandoffSessionLabels, "object");
  assert.deepEqual(pkg.magpie.options.autoHandoffDisabledSessions, []);
  assert.deepEqual(normalizeOptions({ autoHandoffDisabledSessions: ["  a  ", "a", "", 3] }).autoHandoffDisabledSessions, ["a", "3"]);
  assert.equal(pkg.main, "./server.js");
  assert.equal(pkg.magpie.options.autoHandoffMode, "preview");
  assert.equal(pkg.magpie.options.autoHandoffBackend, "desktop");
  assert.equal(pkg.magpie.options.warnCalls, 85);
  assert.equal(pkg.magpie.options.warnTurns, 85);
  assert.equal(pkg.magpie.options.warnTokens, 212500);
  assert.equal(pkg.magpie.options.maxCalls, 100);
});


test("仅工具条目达预警但请求尝试很少时不判红不打断（防热重载计数丢失误伤会话）", async t => {
  const f = fixture(t);
  f.session.totalCalls = 1;
  f.session.strictTurns = 61;
  f.session.inFlightCount = 1;
  f.session.tokenSource = "usage";
  f.session.inputTokens = 48000;
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  assert.equal(calls.length, 0, "请求尝试只有 1 次时即使工具条目 61 也绝不打断");
  assert.equal(manager.getView().projects[0].candidate.status, "waiting");

  f.session.inputTokens = 211000;
  f.session.tokenSource = "estimated";
  f.session.inFlightCount = 0;
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 0, "上下文 211K 未达 212.5K 红线不触发自动打断");

  f.session.inputTokens = 212500;
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "上下文达到 212.5K 即达红线必须立即触发交接");

  const g = fixture(t);
  g.session.totalCalls = 55;
  g.session.strictTurns = 61;
  g.session.inputTokens = 78000;
  g.session.tokenSource = "estimated";
  const calls2 = [];
  const manager2 = managerFor(g, calls2);
  t.after(() => manager2.dispose());
  manager2.configure({ ...g.options, autoHandoffMode: "auto" }, g.state);
  await manager2.drain();
  assert.equal(calls2.length, 0, "请求尝试 55/67 且工具条目 61/56 超线时也不触发（复现 #014f5497 54/95 被误交接场景）");
  assert.equal(manager2.getView().projects[0].candidate.status, "waiting");
  g.session.totalCalls = 67;
  manager2.tick(g.state);
  await manager2.drain();
  assert.equal(calls2.length, 1, "真实请求尝试达到 warnCalls（67）时才触发交接");
});

test("启动方式多选：Orca 内会话与桌面端会话同时达到红线时按各自来源分配后端", async t => {
  const f = fixture(t);
  // 桌面端第二个会话：不同 id，同项目同 cwd，originator 为 codex_work_desktop 且不在 Orca 里
  const desktopThreadId = "01a2d999-1111-7222-8333-444444444444";
  const rolloutDir = path.join(f.codexHome, "sessions", "2027", "01", "01");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const templateRollout = fs.readFileSync(findRolloutForFixture(f), "utf8").split("\n").filter(Boolean);
  const firstMeta = JSON.parse(templateRollout[0]);
  firstMeta.payload = { ...firstMeta.payload, id: desktopThreadId, originator: "codex_work_desktop", source: "vscode" };
  fs.writeFileSync(path.join(rolloutDir, `rollout-desk-${desktopThreadId}.jsonl`), templateRollout.map((line, i) => i === 0 ? JSON.stringify(firstMeta) : line).join("\n") + "\n");

  f.session.totalCalls = 70;
  f.session.strictTurns = 62;
  f.state.sessions[desktopThreadId] = {
    ...f.session, id: desktopThreadId, clientSessionId: desktopThreadId, totalCalls: 72, strictTurns: 65, inFlightCount: 1
  };
  const codexExe = path.join(f.root, "bin", "codex.exe");
  fs.mkdirSync(path.dirname(codexExe), { recursive: true });
  fs.writeFileSync(codexExe, "synthetic");
  const fakeOrca = path.join(f.root, "bin", "orca.exe");
  fs.writeFileSync(fakeOrca, "synthetic");
  const orcaThreadId = f.session.id;
  const calls = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    codexPath: codexExe,
    orcaSessionLookup: id => id === orcaThreadId
      ? { orcaSessionId: "33333333-3333-4333-8333-333333333333", modality: "chat" }
      : id === desktopThreadId
        ? { orcaSessionId: "55555555-5555-4555-8555-555555555555", modality: "terminal" }
        : { orcaSessionId: "", modality: "" },
    executor: async (command) => { calls.push(command); return { accepted: true, handoffMode: "nudged", threadId: "44444444-4444-4444-8444-444444444444" }; }
  });
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({
    ...f.options, autoHandoffMode: "semi", autoHandoffBackends: ["orca", "desktop"], autoHandoffBackend: "orca",
    autoHandoffOrcaPath: fakeOrca
  }), f.state);
  await manager.drain();

  const view = manager.getView();
  assert.deepEqual(view.backends, ["orca", "desktop"], "快照输出多选数组供前端按多选展示依赖说明");
  const candidates = view.projects[0].candidates;
  assert.equal(candidates.length, 2, "两个同项目会话各自独立成为候选");
  const orcaCand = candidates.find(c => c.backend === "orca");
  const deskCand = candidates.find(c => c.backend === "desktop");
  assert.ok(orcaCand && deskCand, JSON.stringify(candidates));
  assert.equal(orcaCand.status, "ready");
  assert.equal(orcaCand.orcaTargetSurface, "chat", "在 Orca 里的会话分配 Orca 后端且跟随聊天类型");
  assert.equal(deskCand.status, "ready", "桌面端会话即使 Orca 库有残留映射，勾选了桌面接口时也优先归 desktop 后端");
  assert.equal(deskCand.orcaSessionId || "", "", "桌面接口候选不携带 Orca sessionId");
  assert.equal(deskCand.profile.originator, "codex_work_desktop", "快照 profile 携带 originator 供前端展示来源");
});

test("启动方式多选：桌面端 on-request 会话仍优先归桌面接口并放行，不被 Orca 残留映射抢走", async t => {
  const f = fixture(t);
  const desktopThreadId = "01a2d998-1111-7222-8333-444444444444";
  const rolloutDir = path.join(f.codexHome, "sessions", "2027", "01", "01");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(path.join(rolloutDir, `rollout-desk-onreq-${desktopThreadId}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id: desktopThreadId, cwd: f.project, originator: "codex_work_desktop", source: "vscode" } }),
    JSON.stringify({ type: "turn_context", payload: { cwd: f.project, model: "pirten/gpt-6.3-astra", sandbox_policy: { type: "workspace-write" }, approval_policy: "on-request", effort: "high" } })
  ].join("\n") + "\n");
  f.state.sessions[desktopThreadId] = {
    ...f.session, id: desktopThreadId, clientSessionId: desktopThreadId, totalCalls: 85, strictTurns: 76, inputTokens: 193285, inFlightCount: 0
  };
  // 让夹具自带的旧会话保持未达线，只留下这一个 on-request 桌面端候选需要交接
  f.session.totalCalls = 5;
  f.session.strictTurns = 3;
  f.session.inputTokens = 1000;
  const calls = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    codexPath: f.codexPath,
    orcaSessionLookup: () => ({ orcaSessionId: "55555555-5555-4555-8555-555555555555", modality: "terminal" }),
    executor: async (command) => { calls.push(command); return { accepted: true, handoffMode: "nudged", threadId: "44444444-4444-4444-8444-444444444444" }; }
  });
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({
    ...f.options, autoHandoffMode: "auto", autoHandoffBackends: ["orca", "desktop"], autoHandoffBackend: "orca"
  }), f.state);
  await manager.drain();
  const cand = manager.getView().projects[0].candidates.find(c => c.threadId === desktopThreadId);
  assert.ok(cand, "应跟踪 on-request 桌面端会话");
  assert.equal(cand.backend, "desktop");
  assert.equal(cand.profile.approval, "on-request");
  assert.equal(calls.length, 1, "on-request 桌面端会话应自动执行而不是 blocked");
  assert.equal(calls[0].backend, "desktop");
  assert.equal(calls[0].approval, "never");
  assert.equal(calls[0].oldThreadId, desktopThreadId);
});

test("锁分支用锁内真实 backend 覆盖单值配置初值，已交接卡片显示桌面接口与新会话短号", async t => {
  const f = fixture(t);
  const codexExe = path.join(f.root, "bin", "codex.exe");
  fs.mkdirSync(path.dirname(codexExe), { recursive: true });
  fs.writeFileSync(codexExe, "synthetic");
  const locksFile = path.join(f.root, "data", "auto-handoff-locks.json");
  fs.mkdirSync(path.dirname(locksFile), { recursive: true });
  fs.writeFileSync(locksFile, JSON.stringify({
    version: 1,
    sessions: {
      [f.session.id]: {
        candidateId: "c1", status: "launched", at: f.now - 10_000, backend: "desktop",
        oldThreadId: f.session.id, newThreadId: "01a2d112-d2ae-77a0-a0eb-21af8e188fd6"
      }
    }
  }), "utf8");
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    codexPath: codexExe,
    orcaSessionLookup: () => ({ orcaSessionId: "", modality: "" }),
    executor: async () => { throw new Error("已有锁时不应重复执行"); }
  });
  t.after(() => manager.dispose());
  manager.configure(normalizeOptions({
    ...f.options, autoHandoffMode: "auto", autoHandoffBackend: "orca", autoHandoffBackends: ["orca", "desktop"]
  }), f.state);
  await manager.drain();
  const cand = manager.getView().projects[0].candidates[0];
  assert.equal(cand.backend, "desktop", "锁为 desktop 时不因单值 autoHandoffBackend=orca 显示成 orca");
  assert.equal(cand.status, "launched");
  assert.match(cand.reason, /桌面接口/);
  assert.match(cand.reason, /01a2d112/);
});

function findRolloutForFixture(f) {
  const sessionsDir = path.join(f.codexHome, "sessions");
  const walk = dir => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) { const r = walk(full); if (r) return r; }
      else if (name.endsWith(`${f.session.id}.jsonl`) || name.includes(f.session.id)) return full;
    }
    return "";
  };
  return walk(sessionsDir);
}

test("Orca 新会话类型支持跟随原会话或强制聊天 Chat", async t => {
  const f = fixture(t);
  const orcaPath = path.join(f.root, "bin", "orca.exe");
  fs.writeFileSync(orcaPath, "synthetic");
  const orcaSessionId = "33333333-3333-4333-8333-333333333333";
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    orcaSessionLookup: id => id === SESSION_ID ? { orcaSessionId, modality: "terminal" } : "",
    executor: async () => ({ accepted: true })
  });
  t.after(() => manager.dispose());
  const baseOpts = normalizeOptions({
    ...f.options, autoHandoffMode: "preview", autoHandoffBackend: "orca", autoHandoffOrcaPath: orcaPath
  });
  manager.configure({ ...baseOpts, autoHandoffOrcaSurface: "auto" }, f.state);
  await manager.drain();
  let candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.orcaModality, "terminal");
  assert.equal(candidate.orcaTargetSurface, "terminal", "auto 模式跟随原会话终端");
  assert.match(candidate.reason, /新建终端代理（CLI）/);

  manager.configure({ ...baseOpts, autoHandoffOrcaSurface: "chat" }, f.state);
  await manager.drain();
  candidate = manager.getView().projects[0].candidate;
  assert.equal(candidate.orcaModality, "terminal", "原会话模式记录保持终端");
  assert.equal(candidate.orcaTargetSurface, "chat", "强制配置后新会话目标改为聊天");
  assert.match(candidate.reason, /新建聊天（Chat）/);

  const command = buildOrcaHandoffCommand({
    id: candidate.id, project: f.project, clientSessionId: SESSION_ID, sessionId: SESSION_ID,
    orcaSessionId, orcaModality: candidate.orcaModality, orcaTargetSurface: candidate.orcaTargetSurface,
    sessionTitle: candidate.sessionTitle, totalCalls: candidate.totalCalls,
    profile: { model: "pirten/gpt-6.3-astra", cwd: f.project, sandbox: "workspace-write", approval: "never", effort: "high" }
  }, { backend: "orca", orcaPath, rootDir: f.root, nodePath: process.execPath });
  assert.equal(command.modality, "terminal");
  assert.equal(command.orcaTargetSurface, "chat");
});

test("Magpie 重启/热重载遗留 starting 死锁：worker 已死且 HANDOFF.md 已写好时自动断点接管复用续接，不重复催写不双跑", async t => {
  const f = fixture(t);
  const dataDir = path.join(f.root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const lockAt = Date.now() - 120_000;
  // 确保 HANDOFF.md mtime 晚于 lock.at（模拟催写后已经写好了 HANDOFF.md）
  const handoffPath = path.join(f.project, "HANDOFF.md");
  fs.writeFileSync(handoffPath, HANDOFF, "utf8");
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(handoffPath, future, future);

  fs.writeFileSync(path.join(dataDir, "auto-handoff-locks.json"), JSON.stringify({
    version: 1,
    sessions: {
      [SESSION_ID]: { candidateId: "old-cand", status: "starting", at: lockAt, backend: "desktop", oldThreadId: SESSION_ID, ownerToken: "dead-old-instance", ownerPid: 99999998 }
    }
  }), "utf8");

  const runDir = path.join(dataDir, "auto-handoff-runs", "run-dead-1");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "request.json"), JSON.stringify({ backend: "desktop", oldThreadId: SESSION_ID }), "utf8");
  fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({ status: "nudge-started", stage: "nudge", oldThreadId: SESSION_ID, threadCreated: false, at: lockAt + 3000 }), "utf8");
  fs.writeFileSync(path.join(runDir, "worker.json"), JSON.stringify({ pid: 99999999, runId: "run-dead-1", startedAt: lockAt }), "utf8");

  const calls = [];
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => Date.now(), home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async command => { calls.push(command); return { accepted: true }; }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();

  assert.equal(calls.length, 1, "重启后孤儿 starting 锁必须自动接管执行一次");
  assert.equal(calls[0].resumeFromExistingHandoff, true, "HANDOFF.md 已写好时直接复用续接，不重复催写原会话");
  const savedLock = JSON.parse(fs.readFileSync(path.join(dataDir, "auto-handoff-locks.json"), "utf8")).sessions[SESSION_ID];
  assert.equal(savedLock.status, "launched", "接管完成后锁更新为 launched");

  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls.length, 1, "已 launched 的会话绝不重复新建");
});

test("重启前 worker 实际已建好续接会话但锁停在 starting：只同步锁为 launched，绝不重复新建", async t => {
  const f = fixture(t);
  const dataDir = path.join(f.root, "data");
  const runDir = path.join(dataDir, "auto-handoff-runs", "run-already-started");
  fs.mkdirSync(runDir, { recursive: true });
  const lockAt = Date.now() - 90_000;
  const newThreadId = "99999999-9999-4999-8999-999999999999";
  fs.writeFileSync(path.join(dataDir, "auto-handoff-locks.json"), JSON.stringify({
    version: 1,
    sessions: {
      [SESSION_ID]: { candidateId: "old-cand", status: "starting", at: lockAt, backend: "desktop", oldThreadId: SESSION_ID, ownerToken: "dead-old-instance" }
    }
  }), "utf8");
  fs.writeFileSync(path.join(runDir, "request.json"), JSON.stringify({ backend: "desktop", oldThreadId: SESSION_ID }), "utf8");
  fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({ status: "started", stage: "resume", oldThreadId: SESSION_ID, threadCreated: true, threadId: newThreadId, at: lockAt + 45_000 }), "utf8");
  fs.writeFileSync(path.join(runDir, "worker.json"), JSON.stringify({ pid: 99999999 }), "utf8");

  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();

  assert.equal(calls.length, 0, "重启前已创建过续接会话时绝不能重复新建");
  const savedLock = JSON.parse(fs.readFileSync(path.join(dataDir, "auto-handoff-locks.json"), "utf8")).sessions[SESSION_ID];
  assert.equal(savedLock.status, "launched");
  assert.equal(savedLock.newThreadId, newThreadId);
});

test("本实例正在执行中的 starting 锁保持正常等待，不会被断点接管逻辑误当成孤儿锁重复触发", async t => {
  const f = fixture(t);
  const calls = [];
  let release;
  const pendingExec = new Promise(resolve => { release = () => resolve({ accepted: true }); });
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => f.now + 5000, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async command => { calls.push(command); await pendingExec; return { accepted: true }; }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls.length, 1);
  manager.tick(f.state);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls.length, 1, "本实例锁带 ownerToken，重复扫描不会并发发起第二次交接");
  release();
  await manager.drain();
  assert.equal(calls.length, 1);
});

test("多选后端时非 Orca 会话被分配给 desktop 后，构建执行命令不会被单值 autoHandoffBackend=orca 带偏", async t => {
  const f = fixture(t);
  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  // 单值 autoHandoffBackend 为 orca（排第一），多选包含 desktop；测试会话不在 Orca 映射库中且 approval=never，多选应分配给 desktop。
  const opts = normalizeOptions({
    ...f.options,
    autoHandoffMode: "auto",
    autoHandoffBackend: "orca",
    autoHandoffBackends: ["orca", "desktop"],
    autoHandoffCodexPath: f.codexPath
  });
  manager.configure(opts, f.state);
  await manager.drain();

  assert.equal(calls.length, 1, "分配给 desktop 的会话必须真正启动 desktop 交接，而不是错误报未找到 Orca 会话");
  assert.equal(calls[0].backend, "desktop", "buildAutoHandoffCommand 必须优先尊重 candidate.backend 的多选分配结果");
  assert.equal(calls[0].oldThreadId, SESSION_ID);
  const lock = JSON.parse(fs.readFileSync(path.join(f.root, "data", "auto-handoff-locks.json"), "utf8")).sessions[SESSION_ID];
  assert.equal(lock.status, "launched");
  assert.equal(lock.backend, "desktop");
});

test("断点接管时原会话不在 Orca 或标签已关闭，只要 HANDOFF.md 已写好也能直接在 Orca 新建干净会话续接", async t => {
  const f = fixture(t);
  const fakeOrca = path.join(f.root, "bin", "orca.exe");
  fs.writeFileSync(fakeOrca, "synthetic");
  const dataDir = path.join(f.root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const lockAt = f.now - 120_000;
  fs.writeFileSync(path.join(dataDir, "auto-handoff-locks.json"), JSON.stringify({
    version: 1,
    sessions: {
      [SESSION_ID]: { candidateId: "stale-orch", status: "starting", at: lockAt, backend: "orca", oldThreadId: SESSION_ID, ownerToken: "crashed-magpie" }
    }
  }), "utf8");
  // HANDOFF.md 在锁时间之后写入且五节齐全，断点恢复应直接复用而不催写、不要求原会话 orcaSessionId
  fs.writeFileSync(path.join(f.project, "HANDOFF.md"), HANDOFF, "utf8");
  const handoffMtime = f.now - 60_000;
  fs.utimesSync(path.join(f.project, "HANDOFF.md"), handoffMtime / 1000, handoffMtime / 1000);

  const calls = [];
  const manager = managerFor(f, calls);
  t.after(() => manager.dispose());
  manager.configure({
    ...f.options,
    autoHandoffMode: "auto",
    autoHandoffBackend: "orca",
    autoHandoffBackends: ["orca"],
    autoHandoffOrcaPath: fakeOrca,
    autoHandoffOrcaSurface: "terminal"
  }, f.state);
  await manager.drain();

  assert.equal(calls.length, 1, "原会话不在 Orca 但 HANDOFF 已写好的断点锁应被接管续接");
  assert.equal(calls[0].backend, "orca");
  assert.equal(calls[0].resumeFromExistingHandoff, true);
  assert.equal(calls[0].orcaTargetSurface, "terminal");
  const lock = JSON.parse(fs.readFileSync(path.join(dataDir, "auto-handoff-locks.json"), "utf8")).sessions[SESSION_ID];
  assert.equal(lock.status, "launched");
});

test("失败锁持久化 retryCount：auto 模式自动重试最多 3 次后彻底停止，绝不无限重试新建会话", async t => {
  const f = fixture(t);
  let nowMs = f.now + 5000;
  let calls = 0;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => nowMs, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async () => { calls += 1; throw new Error("原会话未能确认已停止"); }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  assert.equal(calls, 1, "首次自动执行失败应调用 1 次");
  assert.equal(manager.getView().projects[0].candidate.status, "failed");

  const locksFile = path.join(f.root, "data", "auto-handoff-locks.json");
  const firstLock = Object.values(JSON.parse(fs.readFileSync(locksFile, "utf8")).sessions)[0];
  assert.equal(firstLock.status, "failed");
  assert.equal(firstLock.retryCount, 0, "首次失败锁必须持久化 retryCount=0");

  for (let i = 0; i < 6; i++) {
    nowMs += 65_000;
    manager.tick(f.state);
    await manager.drain();
  }
  const finalLock = Object.values(JSON.parse(fs.readFileSync(locksFile, "utf8")).sessions)[0];
  assert.equal(finalLock.retryCount, 3, "最多自动重试 3 次后 retryCount 停在 3");
  assert.equal(calls, 4, `首次 1 次 + 自动重试最多 3 次 = 总共 4 次封顶（实际 ${calls} 次）`);
  nowMs += 600_000;
  manager.tick(f.state);
  await manager.drain();
  assert.equal(calls, 4, "超过重试上限后即使再过 10 分钟也绝不自动新建会话");
});

test("催写阶段失败/发送未确认/禁用兜底提示词绝不自动重试，避免同一会话被重复催写", async t => {
  assert.equal(isAutoRetryableHandoffFailure({
    error: "催写未能真实发送进桌面原会话（send-unconfirmed），未创建新会话", retryCount: 0
  }), false, "send-unconfirmed 可能已延迟提交，不能自动重发");
  assert.equal(isAutoRetryableHandoffFailure({
    error: "已禁用插件兜底续接提示词，未自动新建会话（已向原会话发送交接催写但未完整产出 HANDOFF.md）", retryCount: 0
  }), false, "旧失败锁即使没有 stage，禁用兜底/HANDOFF 未产出也不得自动重试");
  assert.equal(isAutoRetryableHandoffFailure({
    error: "synthetic-crash", stage: "nudge", retryCount: 0
  }), false, "进入催写阶段后的失败不得自动重试");
  assert.equal(isAutoRetryableHandoffFailure({
    error: "synthetic-crash", stage: "init", retryCount: 0
  }), true, "仅未接触原会话的初始失败允许有限重试");

  const f = fixture(t);
  let nowMs = f.now + 5000;
  let calls = 0;
  const manager = createAutoHandoffManager({
    rootDir: f.root, now: () => nowMs, home: f.home, codexHome: f.codexHome,
    env: { LOCALAPPDATA: f.localAppData, PATH: "" },
    executor: async () => {
      calls += 1;
      const err = new Error("催写未能真实发送进桌面原会话（send-unconfirmed），未创建新会话");
      err.handoffStage = "nudge";
      throw err;
    }
  });
  t.after(() => manager.dispose());
  manager.configure({ ...f.options, autoHandoffMode: "auto" }, f.state);
  await manager.drain();
  assert.equal(calls, 1);
  const locksFile = path.join(f.root, "data", "auto-handoff-locks.json");
  const lock = JSON.parse(fs.readFileSync(locksFile, "utf8")).sessions[SESSION_ID];
  assert.equal(lock.status, "failed");
  assert.equal(lock.stage, "nudge");
  assert.equal(lock.retryable, false);
  assert.match(manager.getView().projects[0].candidate.reason, /不会自动重试/);
  for (let i = 0; i < 4; i++) {
    nowMs += 65_000;
    manager.tick(f.state);
    await manager.drain();
  }
  assert.equal(calls, 1, "催写失败后冷却期再长也不得自动再次发送催写");
  assert.equal(JSON.parse(fs.readFileSync(locksFile, "utf8")).sessions[SESSION_ID].retryCount, 0);
});

test("自动催写原文跟随用户当前预警线，不再固定写死默认阈值", () => {
  const prompt = buildHandoffWriteMessage({ warnTurns: 56, warnCalls: 67, warnTokens: 180000 });
  assert.match(prompt, /56 轮 \/ 67 次调用预警线或 180K tokens/);
  assert.notEqual(prompt, HANDOFF_WRITE_MESSAGE);
  assert.match(HANDOFF_WRITE_MESSAGE, /85 轮 \/ 85 次调用预警线或 212\.5K tokens/);
});
