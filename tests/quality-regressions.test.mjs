import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  createInitialState, parseRequestPayload, parseResponsePayload, recordGatewayRequest,
  recordGatewayResponse, evaluateSessionStatus, buildDashboardViewModel
} from "../src/analyzer.mjs";
import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";
import { reconcileCodexSessions } from "../src/reconcile.mjs";
import { loadPersistedState, persistStateAndSnapshot } from "../src/store.mjs";

const model = "pirten/gpt-6.3-astra";
const user = content => ({ role: "user", content });
const message = { output: [{ type: "message", role: "assistant", content: "检查完成" }] };
const envelope = "# AGENTS.md instructions for D:\\repo\n<INSTRUCTIONS>项目规则</INSTRUCTIONS>\n<environment_context><cwd>D:\\repo</cwd></environment_context>";

function history(rounds) {
  const input = [user("修复分页错误并执行测试")];
  for (let i = 0; i < rounds; i++) input.push(
    { type: "function_call", name: "run_test", call_id: String(i), arguments: "{}" },
    { type: "function_call_output", call_id: String(i), output: "pass" }
  );
  input.push(user("第二页仍然缺少一条记录，请修复边界条件"));
  return input;
}

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-quality-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("分离与合并的 AGENTS 包装均保留真实任务，中断通知不计为用户消息", () => {
  for (const input of [
    [user(envelope), user("修复分页错误")],
    [user(`${envelope}\n\n修复分页错误`)],
    [user("修复分页错误"), user("<turn_aborted>The previous turn was interrupted.</turn_aborted>")]
  ]) {
    const parsed = parseRequestPayload({ input });
    assert.equal(parsed.humanUserTurns, 1);
    assert.equal(parsed.firstHumanPrompt, "修复分页错误");
  }
  const desktop = parseRequestPayload({ input: [user("# Files mentioned by the user:\n\n## image.png\nImage attachment: true\n\n## My request:\n修复按钮布局")] });
  assert.equal(desktop.firstHumanPrompt, "修复按钮布局");
});

test("图片反馈计为用户消息；普通非空确认仅计消息，不宣称有效交流", () => {
  const parsed = parseRequestPayload({ input: [user([{ type: "input_image", image_url: "data:image/png;base64,AA==" }]), user("嗯")] });
  assert.equal(parsed.humanUserTurns, 2);
  assert.equal(parsed.firstHumanPrompt, "图片或附件反馈");
});

test("失败、未完成、空输出与仅 usage 的响应均不补足第十五回合", () => {
  const replies = [
    [message, { success: false }],
    [{ ...message, status: "incomplete" }, { success: true }],
    [{ ...message, status: "failed" }, {}],
    [{ output: [{ type: "message", role: "assistant", content: [] }] }, {}],
    [{ usage: { input_tokens: 1000, output_tokens: 30 } }, {}],
    [{ choices: [{ message: { content: "未完成" }, finish_reason: "length" }] }, {}]
  ];
  for (const [reply, flags] of replies) {
    const state = createInitialState(1000);
    const req = recordGatewayRequest(state, { model, input: history(14) }, { session: "main" }, {}, 1000);
    recordGatewayResponse(state, reply, { session: "main", ...flags }, {}, 2000, req.requestId);
    assert.equal(state.sessions.main.conservativeRounds, 14);
    assert.equal(evaluateSessionStatus(state.sessions.main).meetsLocalThreshold, false);
  }
  assert.equal(parseResponsePayload(message, { success: true }).emittedConservativeRound, 1);
});

test("重读完整上下文可降低历史虚高值，工具条目与回合分别保留", () => {
  const state = createInitialState(1000);
  recordGatewayRequest(state, { model, input: history(14) }, { session: "main" }, {}, 1000);
  state.sessions.main.userTurns = 36;
  recordGatewayRequest(state, { model, input: history(2) }, { session: "main" }, {}, 2000);
  assert.equal(state.sessions.main.userTurns, 2);
  assert.equal(state.sessions.main.conservativeRounds, 2);
  assert.equal(state.sessions.main.strictTurns, 2);
});

test("previous_response_id 增量请求保留前序回合，不触发上下文缩水提醒", () => {
  const state = createInitialState(1000);
  const req1 = recordGatewayRequest(state, { model, input: history(4) }, { session: "main" }, {}, 1000);
  recordGatewayResponse(state, message, { session: "main" }, {}, 1500, req1.requestId);
  const req2 = recordGatewayRequest(state, { model, previous_response_id: "previous", input: [user("测试已通过，请补充使用说明")] }, { session: "main" }, {}, 2000);
  recordGatewayResponse(state, message, { session: "main" }, {}, 2500, req2.requestId);
  assert.equal(state.sessions.main.userTurns, 3);
  assert.equal(state.sessions.main.conservativeRounds, 6);
  assert.equal(state.sessions.main.alerts.some(a => a.code.startsWith("COMPACTION_")), false);
});

test("讨论压缩不触发告警，结构化压缩证据仅影响风险提醒", () => {
  const state = createInitialState(1000);
  const input = history(15);
  input[0] = user("排查插件为何显示 /compact 告警，修复误报并验证");
  recordGatewayRequest(state, { model, input }, { session: "main" }, {}, 1000);
  assert.equal(state.sessions.main.alerts.length, 0);
  input.push({ type: "compaction", encrypted_content: "summary" });
  recordGatewayRequest(state, { model, input }, { session: "main" }, {}, 2000);
  const view = buildDashboardViewModel(state, {}, 2000);
  assert.equal(view.activeSessions[0].status.hasRisk, true);
  assert.equal(view.activeSessions[0].status.meetsLocalThreshold, true);
  assert.equal(view.summary.todayReady, 1);
  assert.equal("complianceRate" in view.summary, false);
});

test("完整历史变短或工具输出被截短，不据此推断压缩", () => {
  const state = createInitialState(1000);
  const input = history(15);
  input.splice(1, 0, { role: "assistant", content: "A".repeat(50_000) });
  recordGatewayRequest(state, { model, input }, { session: "main" }, {}, 1000);
  const next = recordGatewayRequest(state, {
    model,
    input: [user("检查剩余问题"), { role: "assistant", content: "已定位" }, user("继续验证")]
  }, { session: "main" }, {}, 2000);
  assert.deepEqual(state.sessions.main.alerts, []);
  assert.equal(next.notifications.some(item => item.key.includes("COMPACTION")), false);
});

test("独立压缩命令和结构化压缩条目分别标记", () => {
  const state = createInitialState(1000);
  recordGatewayRequest(state, { model, input: "/compact" }, { session: "main" }, {}, 1000);
  assert.equal(state.sessions.main.alerts[0].code, "COMPACTION_REQUESTED");
  assert.equal(state.sessions.main.alerts[0].title, "检测到压缩指令");
  recordGatewayRequest(state, {
    model, input: [{ type: "compaction", encrypted_content: "summary" }, user("继续实际任务")]
  }, { session: "main" }, {}, 2000);
  assert.deepEqual(state.sessions.main.alerts.map(item => item.code), ["COMPACTION_REQUESTED", "COMPACTION_OBSERVED"]);
});

test("加载旧状态清除无证据的压缩推断，保留明确事件与其他提醒", t => {
  const root = temporaryRoot(t);
  const state = createInitialState(1000);
  recordGatewayRequest(state, { model, input: history(15) }, { session: "main" }, {}, 1000);
  state.sessions.main.alerts = [
    { code: "COMPACTION_SUSPECTED", level: "warn", title: "可见上下文变化", message: "观察到可见上下文变化", timestamp: 1000 },
    { code: "COMPACTION_OBSERVED", level: "warn", title: "检测到压缩条目", timestamp: 1001 },
    { code: "MODEL_SWITCH", level: "danger", title: "路由变化", timestamp: 1002 }
  ];
  persistStateAndSnapshot(state, {}, root, 2000);
  const restored = loadPersistedState(root, 3000);
  assert.deepEqual(restored.sessions.main.alerts.map(item => item.code), ["COMPACTION_OBSERVED", "MODEL_SWITCH"]);
  assert.equal(restored.sessions.main.userTurns, 2);
  assert.equal(restored.sessions.main.conservativeRounds, 15);
});

test("只有明确父 ID 才自动归并；通用代理工具说明不改变独立会话归属", () => {
  const state = createInitialState(1000);
  recordGatewayRequest(state, { model, input: "修复分页错误" }, { session: "parent" }, {}, 1000);
  const independent = recordGatewayRequest(state, { model, instructions: "You can use spawn_agent; you are a worker agent.", input: "调整另一个项目的页面布局" }, { session: "independent" }, {}, 2000);
  assert.equal(independent.rootSessionId, "independent");
  const child = recordGatewayRequest(state, { model, input: "测试分页模块" }, { session: "child", parentSession: "parent" }, {}, 3000);
  assert.equal(child.rootSessionId, "parent");
  assert.equal(state.sessions.parent.subagentCalls, 1);
});

test("后台记忆单列，不计入用户进度或待跟进；未归档不等于请求中", () => {
  const state = createInitialState(1000);
  for (const [id, input] of [["user", "修复分页错误"], ["memory", "Consolidate the supplied rollouts into durable memory."]]) {
    const req = recordGatewayRequest(state, { model, input }, { session: id }, {}, 1000);
    recordGatewayResponse(state, message, { session: id }, {}, 2000, req.requestId);
  }
  const view = buildDashboardViewModel(state, {}, 30 * 60_000);
  assert.equal(view.activeSessions.length, 1);
  assert.equal(view.backgroundSessions.length, 1);
  assert.equal(view.summary.todayTotal, 1);
  assert.equal(view.summary.runningCount, 0);
  assert.equal(view.summary.rescueCount, 1);
  assert.equal(view.backgroundSessions[0].status.needsFollowUp, false);
});

test("同名模型的其他供应商不计为 Pirten 新会话", () => {
  const state = createInitialState(1000);
  const result = recordGatewayRequest(state, { model: "other/gpt-6.3-astra", input: "独立任务" }, { session: "other" }, {}, 1000);
  assert.equal(result.tracked, false);
});

test("迟到的旧响应不能冒领新请求", () => {
  const state = createInitialState(1000);
  const old = recordGatewayRequest(state, { model, input: "排查" }, { session: "main" }, {}, 1000);
  const current = recordGatewayRequest(state, { model, input: "继续" }, { session: "main" }, {}, 2000);
  const response = recordGatewayResponse(state, message, { session: "main" }, {}, 3000, old.requestId);
  assert.equal(response.tracked, false);
  assert.ok(state.inFlightRequests[current.requestId]);
});

test("无关供应商的响应不会更新正在进行的 Pirten 请求", async t => {
  const rootDir = temporaryRoot(t);
  const runtime = createPirtenHooksRuntime({ rootDir, disableBackgroundTick: true, initialOptions: { desktopNotifications: false } });
  t.after(() => runtime.dispose());
  const ctx = { session: "main" };
  await runtime.onRequest({ model, input: history(14) }, ctx);
  const other = { session: "other" };
  await runtime.onRequest({ model: "other/another", input: "其他任务" }, other);
  await runtime.onResponse(message, other);
  assert.equal(runtime.state.sessions.main.conservativeRounds, 14);
  assert.equal(runtime.state.sessions.main.inFlightCount, 1);
  await runtime.onResponse(message, ctx);
  assert.equal(runtime.state.sessions.main.conservativeRounds, 15);
});

test("客户端记录可修复旧计数和标题，同时保留请求尝试数", t => {
  const root = temporaryRoot(t);
  const now = new Date(2026, 11, 28, 15).getTime();
  const state = createInitialState(now);
  recordGatewayRequest(state, { model, input: history(2) }, { session: "repair" }, {}, now);
  const session = state.sessions.repair;
  session.userTurns = 36;
  session.totalCalls = 85;
  session.title = "# AGENTS.md instructions";
  const directory = path.join(root, "sessions", "2026", "12", "28");
  fs.mkdirSync(directory, { recursive: true });
  const records = [{ type: "session_meta", payload: { id: "repair" } }, ...[user(envelope), ...history(2)].map(payload => ({ type: "response_item", timestamp: new Date(now).toISOString(), payload }))];
  fs.writeFileSync(path.join(directory, "rollout-example-repair.jsonl"), records.map(r => JSON.stringify(r)).join("\n"));
  assert.deepEqual(reconcileCodexSessions(state, root), ["repair"]);
  assert.equal(session.userTurns, 2);
  assert.equal(session.title, "修复分页错误并执行测试");
  assert.equal(session.totalCalls, 85);
  assert.equal(session.countSource, "client_history");
});

test("前端投影与后端状态一致，归档后台任务不会进入用户会话", () => {
  const now = Date.now();
  const state = createInitialState(now);
  recordGatewayRequest(state, { model, input: history(15) }, { session: "main" }, {}, now);
  recordGatewayRequest(state, { model, input: "Consolidate the supplied rollouts" }, { session: "memory" }, {}, now);
  const raw = buildDashboardViewModel(state, {}, now);
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL("../ui/shared-ui.js", import.meta.url), "utf8"), context);
  const projected = context.window.PirtenSharedUI.projectViewModelWithOptions(raw, {});
  assert.deepEqual(JSON.parse(JSON.stringify(projected.summary)), raw.summary);
  assert.deepEqual(JSON.parse(JSON.stringify(projected.activeSessions[0].status)), raw.activeSessions[0].status);
  const archived = context.window.PirtenSharedUI.projectViewModelWithOptions(raw, { archivedSessions: ["memory"] });
  assert.equal(archived.backgroundSessions.length, 0);
  assert.equal(archived.activeSessions.length, 1);
  assert.equal(archived.archivedSessions.length, 1);
});
