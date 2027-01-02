import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import {
  createInitialState, recordGatewayRequest, recordGatewayResponse,
  applyUserOptionMutations, buildDashboardViewModel, evaluateSessionStatus, normalizeOptions
} from "../src/analyzer.mjs";
import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";
import { reconcileProviderScope } from "../src/reconcile.mjs";

const model = "gpt-6.3-astra";
const reply = { output: [{ type: "message", role: "assistant", content: "任务完成" }] };

function request(state, id, now = 1000, extra = {}, options = {}) {
  return recordGatewayRequest(state, { model: `pirten/${model}`, input: "检查并修复测试问题", ...extra }, { session: id }, options, now);
}

function uiModel(raw, options = {}) {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL("../ui/shared-ui.js", import.meta.url), "utf8"), context);
  return JSON.parse(JSON.stringify(context.window.PirtenSharedUI.projectViewModelWithOptions(raw, options)));
}

test("提供商证据优先于同名模型，裸模型名不足以启动采集", () => {
  for (const [body, ctx] of [
    [{ model, input: "其他提供商任务" }, { provider: "keyruo-codex" }],
    [{ model: `pirten/${model}`, input: "已被路由到其他提供商" }, { provider: "keyruo-codex" }],
    [{ model, input: "路由未知" }, {}],
    [{ model, input: "相似的账号名称" }, { account: "pirten-other" }],
    [{ model: "codex-auto-review", input: "其他提供商的审批" }, { provider: "other" }]
  ]) {
    const state = createInitialState();
    assert.equal(recordGatewayRequest(state, body, { session: "other", ...ctx }).tracked, false);
    assert.deepEqual(state.sessions, {});
    assert.deepEqual(state.globalAlerts, []);
  }
  const state = createInitialState();
  assert.equal(recordGatewayRequest(state, { model, input: "正常任务" }, { session: "main", provider: "pirten" }).tracked, true);
});

test("已误收的其他提供商历史不构成已知 Pirten 会话", () => {
  const state = createInitialState();
  recordGatewayRequest(state, { model: `keyruo-codex/${model}`, input: "其他提供商任务" }, { session: "other" }, { providerId: "keyruo-codex" }, 1000);
  const before = JSON.stringify(state);
  const result = recordGatewayRequest(state, { model, input: "新的其他提供商任务" }, { provider: "keyruo-codex", session: "other" }, {}, 2000);
  assert.equal(result.tracked, false);
  assert.equal(JSON.stringify(state), before);
});

test("同一会话切换提供商只记路由提醒，不增加原提供商计数或活动时间", () => {
  const state = createInitialState();
  const first = request(state, "main");
  recordGatewayResponse(state, reply, { session: "main" }, {}, 1500, first.requestId);
  const result = recordGatewayRequest(state, { model, input: "这条内容不属于 Pirten" }, { session: "main", provider: "other" }, {}, 2000);
  assert.equal(result.requestId, null);
  assert.equal(state.sessions.main.totalCalls, 1);
  assert.equal(state.sessions.main.lastActivityAt, 1500);
  assert.equal(state.sessions.main.alerts[0].code, "MODEL_SWITCH");
  assert.equal(state.sessions.main.countSource, "unverified");
  assert.equal(JSON.stringify(state).includes("这条内容不属于 Pirten"), false);
});

test("后端、前端和设置切换按提供商隔离普通、后台与归档记录", () => {
  const now = Date.now();
  const state = createInitialState(now);
  request(state, "main", now);
  recordGatewayRequest(state, { model: `other/${model}`, input: "其他提供商任务" }, { session: "other" }, { providerId: "other" }, now);
  recordGatewayRequest(state, { model: `other/${model}`, input: "Consolidate the supplied rollouts" }, { session: "other-memory" }, { providerId: "other" }, now);
  state.sessions.other.archived = true;
  state.globalAlerts = [
    { code: "AUTO_REVIEW_DETECTED", provider: "pirten", timestamp: now },
    { code: "AUTO_REVIEW_DETECTED", provider: "other", timestamp: now }
  ];
  const raw = buildDashboardViewModel(state, {}, now);
  assert.equal(raw.summary.todayTotal, 1);
  assert.equal(raw.backgroundSessions.length, 0);
  assert.equal(raw.archivedSessions.length, 0);
  assert.equal(raw.globalAlerts.length, 1);
  const projected = uiModel(raw);
  assert.equal(projected.activeSessions.length, 1);
  assert.equal(projected.activeSessions[0].id, "main");
  const other = uiModel(raw, { providerId: "other" });
  assert.equal(other.activeSessions.length, 0);
  assert.equal(other.archivedSessions[0].id, "other");
  assert.equal(other.backgroundSessions[0].id, "other-memory");
  assert.equal(other.globalAlerts[0].provider, "other");
});

test("清空当前提供商记录不会删除其他提供商记录", () => {
  const state = createInitialState();
  request(state, "main");
  recordGatewayRequest(state, { model: `other/${model}`, input: "其他任务" }, { session: "other" }, { providerId: "other" }, 1000);
  for (const session of Object.values(state.sessions)) session.inFlightCount = 0;
  applyUserOptionMutations(state, { clearBeforeTimestamp: 2000 }, 3000);
  assert.equal(state.sessions.main, undefined);
  assert.ok(state.sessions.other);
});

test("增量请求重试和同一父响应的替换不会重复累计用户或回合", () => {
  const state = createInitialState();
  const first = request(state, "main");
  recordGatewayResponse(state, reply, { session: "main" }, {}, 1100, first.requestId);
  const delta = { previous_response_id: "response-1", input: "测试仍失败，请修复" };
  const failed = request(state, "main", 2000, delta);
  recordGatewayResponse(state, { error: { message: "unavailable" } }, { session: "main", status: 503 }, {}, 2100, failed.requestId);
  const retry = request(state, "main", 3000, delta);
  recordGatewayResponse(state, reply, { session: "main" }, {}, 3100, retry.requestId);
  assert.equal(state.sessions.main.userTurns, 2);
  assert.equal(state.sessions.main.conservativeRounds, 2);
  const replacement = request(state, "main", 4000, delta);
  recordGatewayResponse(state, reply, { session: "main" }, {}, 4100, replacement.requestId);
  assert.equal(state.sessions.main.userTurns, 2);
  assert.equal(state.sessions.main.conservativeRounds, 2);
});

test("首条增量请求不会把一个用户消息算成两个，也不假设缺失历史已知", () => {
  const state = createInitialState();
  const first = request(state, "main", 1000, { previous_response_id: "unknown-parent" });
  recordGatewayResponse(state, reply, { session: "main" }, {}, 1100, first.requestId);
  assert.equal(state.sessions.main.userTurns, 1);
  assert.equal(state.sessions.main.countSource, "unverified");
  assert.equal(evaluateSessionStatus(state.sessions.main).meetsLocalThreshold, false);
});

test("归档选择在后续请求和响应中保持一致", () => {
  const state = createInitialState();
  const options = { archivedSessions: ["main"] };
  request(state, "main");
  applyUserOptionMutations(state, options);
  const next = request(state, "main", 2000, {}, options);
  recordGatewayResponse(state, reply, { session: "main" }, options, 2100, next.requestId);
  assert.equal(state.sessions.main.archived, true);
  assert.equal(buildDashboardViewModel(state, options).archivedSessions.length, 1);
});

test("嵌套子代理按父 ID 归入同一个主会话", () => {
  const state = createInitialState();
  request(state, "parent");
  recordGatewayRequest(state, { model: `pirten/${model}`, input: "子任务" }, { session: "child", parentSession: "parent" }, {}, 2000);
  const grand = recordGatewayRequest(state, { model: `pirten/${model}`, input: "下级任务" }, { session: "grand", parentSession: "child" }, {}, 3000);
  assert.equal(grand.rootSessionId, "parent");
  assert.equal(state.sessions.parent.totalCalls, 3);
  assert.equal(state.sessions.parent.subagents.grand.parentId, "child");
});

test("进行中的会话归并和分支拆分保留响应绑定及完整请求总数", () => {
  const state = createInitialState();
  const parent = request(state, "parent", 1000);
  const child = request(state, "child", 2000);
  const grand = recordGatewayRequest(state, { model: `pirten/${model}`, input: "下级任务" }, { session: "grand", parentSession: "child" }, {}, 3000);
  applyUserOptionMutations(state, { mergeSessionMap: { child: "parent" } }, 4000);
  assert.equal(state.sessions.parent.totalCalls, 3);
  assert.equal(state.sessions.parent.inFlightCount, 3);
  assert.equal(state.sessions.parent.subagents.child.calls, 1);
  assert.equal(state.inFlightRequests[child.requestId].rootSessionId, "parent");
  applyUserOptionMutations(state, { splitSessionIds: ["child"] }, 5000);
  assert.equal(state.sessions.parent.totalCalls, 1);
  assert.equal(state.sessions.child.totalCalls, 2);
  assert.equal(state.sessions.child.inFlightCount, 2);
  assert.equal(state.rawToRoot.grand, "child");
  for (const requestInfo of [parent, child, grand]) {
    assert.equal(recordGatewayResponse(state, reply, {}, {}, 6000, requestInfo.requestId).tracked, true);
  }
  assert.equal(state.sessions.parent.inFlightCount, 0);
  assert.equal(state.sessions.child.inFlightCount, 0);
  assert.equal(state.sessions.child.conservativeRounds, 1);
});

test("不同提供商之间的手动归并不会发生", () => {
  const state = createInitialState();
  request(state, "main");
  recordGatewayRequest(state, { model: `other/${model}`, input: "其他任务" }, { session: "other" }, { providerId: "other" }, 1000);
  applyUserOptionMutations(state, { mergeSessionMap: { other: "main" } });
  assert.ok(state.sessions.other);
  assert.equal(state.sessions.main.totalCalls, 1);
});

test("损坏的统计文件不会被启动过程覆盖成空历史", t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-invalid-state-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(rootDir)), path.resolve(os.tmpdir()));
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(rootDir, "data"));
  const file = path.join(rootDir, "data", "state.json");
  fs.writeFileSync(file, '{"sessions":');
  assert.throws(() => createPirtenHooksRuntime({ rootDir, disableBackgroundTick: true }), /有效 JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), '{"sessions":');
});

test("网关日志可以确认并移除误收的其他提供商历史", () => {
  const state = createInitialState();
  request(state, "main");
  request(state, "misclassified");
  const result = reconcileProviderScope(state, [
    { session: "main", provider: "pirten" },
    { session: "misclassified", provider: "keyruo-codex" }
  ]);
  assert.equal(state.sessions.misclassified, undefined);
  assert.equal(state.rawToRoot.misclassified, undefined);
  assert.equal(state.sessions.main.totalCalls, 1);
  assert.equal(state.sessions.main.routeSource, "gateway_log");
  assert.deepEqual(result.removed.map(item => item.id), ["misclassified"]);
});

test("超过 100 次硬上限的高预警值会被钳制，上下文紧急线自动高于预警线避免吞掉 212.5K 交接预警", () => {
  const options = normalizeOptions({ warnCalls: 120, dangerCalls: 95, warnTokens: 220000, dangerTokens: 200000 });
  assert.equal(options.warnCalls, 100);
  assert.equal(options.dangerCalls, 100);
  assert.equal(options.dangerTokens, 232500);
  const state = createInitialState();
  request(state, "main");
  state.sessions.main.totalCalls = 88;
  const raw = buildDashboardViewModel(state, options);
  assert.equal(raw.activeSessions[0].status.isDangerLimit, false);
  state.sessions.main.totalCalls = 10;
  state.sessions.main.inputTokens = 220000;
  const warnRaw = buildDashboardViewModel(state, options);
  assert.equal(warnRaw.activeSessions[0].status.isWarnHandoff, true, "212.5K 到线亮交接预警");
  assert.equal(warnRaw.activeSessions[0].status.isDangerLimit, false, "220K 不应被重叠的 dangerTokens 直接顶成红色危险态");
  const projected = uiModel(raw, { warnCalls: 120, dangerCalls: 95, warnTokens: 220000, dangerTokens: 200000 });
  assert.equal(projected.options.dangerCalls, 100);
  assert.equal(projected.activeSessions[0].status.isDangerLimit, false);

  const legacyProjection = uiModel(raw, { warnCalls: 78, warnTurns: 78, dangerTurns: 85, maxCalls: 100 });
  assert.equal(legacyProjection.options.warnCalls, 85);
  assert.equal(legacyProjection.options.warnTurns, 85);
  assert.equal(legacyProjection.options.dangerTurns, 95);
  assert.equal(legacyProjection.options.maxCalls, 100);
});

test("自定义请求预算和紧急线正确映射到航道位置", () => {
  const context = {
    window: {},
    document: { createElementNS() {
      return { attributes: {}, children: [], setAttribute(key, value) { this.attributes[key] = value; }, appendChild(child) { this.children.push(child); } };
    } }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL("../ui/shared-ui.js", import.meta.url), "utf8"), context);
  const svg = context.window.PirtenSharedUI.buildFlightEnvelopeSvg(60, 100, 140, 200, "normal");
  const warningZone = svg.children.find(child => child.attributes.class === "svg-zone-warn");
  const dangerZone = svg.children.find(child => child.attributes.class === "svg-zone-danger");
  assert.equal(warningZone.attributes.x, "50");
  assert.equal(warningZone.attributes.width, "20");
  assert.equal(dangerZone.attributes.x, "70");
});

test("归并后收到错误响应，拆分时错误计数随原会话转移", () => {
  const state = createInitialState();
  const parent = request(state, "parent");
  recordGatewayResponse(state, reply, {}, {}, 1100, parent.requestId);
  const first = request(state, "child", 2000);
  recordGatewayResponse(state, { error: {} }, { status: 503 }, {}, 2100, first.requestId);
  const second = request(state, "child", 3000);
  applyUserOptionMutations(state, { mergeSessionMap: { child: "parent" } }, 3100);
  recordGatewayResponse(state, { error: {} }, { status: 503 }, {}, 3200, second.requestId);
  assert.equal(state.sessions.parent.retryOrErrorCalls, 2);
  applyUserOptionMutations(state, { splitSessionIds: ["child"] }, 4000);
  assert.equal(state.sessions.parent.retryOrErrorCalls, 0);
  assert.equal(state.sessions.child.retryOrErrorCalls, 2);
  assert.equal(state.sessions.child.totalCalls, 2);
  assert.equal(state.sessions.child.inFlightCount, 0);
});

test("系统通知工具缺失时不使进程崩溃", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-no-notifier-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
  environment.PATH = root;
  const moduleUrl = new URL("../src/notifier.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { dispatchDesktopNotifications } from ${JSON.stringify(moduleUrl)};
    dispatchDesktopNotifications([{key:"missing-notifier",title:"测试",body:"工具缺失"}]);
    setTimeout(() => console.log("alive"), 80);
  `], { env: environment, encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /alive/);
});

test("同一客户端 ID 在两个监控提供商中保持独立请求与响应", () => {
  const state = createInitialState();
  const first = request(state, "shared", 1000);
  const other = recordGatewayRequest(state, { model: `other/${model}`, input: "另一个提供商的任务" }, { session: "shared" }, { providerId: "other" }, 2000);
  assert.notEqual(first.rootSessionId, other.rootSessionId);
  assert.equal(state.sessions[first.rootSessionId].inFlightCount, 1);
  assert.equal(state.sessions[other.rootSessionId].inFlightCount, 1);
  recordGatewayResponse(state, reply, {}, {}, 3000, first.requestId);
  recordGatewayResponse(state, reply, {}, { providerId: "other" }, 3100, other.requestId);
  assert.equal(buildDashboardViewModel(state).activeSessions.length, 1);
  assert.equal(buildDashboardViewModel(state, { providerId: "other" }).activeSessions.length, 1);
  assert.equal(state.sessions[first.rootSessionId].conservativeRounds, 1);
  assert.equal(state.sessions[other.rootSessionId].conservativeRounds, 1);
  reconcileProviderScope(state, [
    { session: "shared", provider: "pirten", status: 200 },
    { session: "shared", provider: "other", status: 200 }
  ]);
  assert.equal(state.sessions[other.rootSessionId].provider, "other");
});

test("混合来源历史只重建当前提供商请求数，不伪造按提供商拆分的回合", () => {
  const state = createInitialState();
  request(state, "mixed");
  state.sessions.mixed.totalCalls = 18;
  const rows = [
    { session: "mixed", provider: "pirten", status: 200, in: 1000, out: 10 },
    { session: "mixed", provider: "other", status: 200, in: 2000, out: 20 },
    { session: "mixed", provider: "pirten", status: 503, in: 1500, out: 0 }
  ];
  const result = reconcileProviderScope(state, rows);
  assert.deepEqual(result.mixed, ["mixed"]);
  assert.equal(state.sessions.mixed.totalCalls, 2);
  assert.equal(state.sessions.mixed.inputTokens, 1500);
  assert.equal(state.sessions.mixed.outputTokensTotal, 10);
  assert.equal(state.sessions.mixed.countSource, "unverified");
  assert.equal(state.sessions.mixed.retryOrErrorCalls, 1);
});
