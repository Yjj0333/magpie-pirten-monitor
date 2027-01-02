import test from "node:test";
import assert from "node:assert/strict";

import {
  createInitialState,
  recordGatewayRequest,
  recordGatewayResponse,
  evaluateSessionStatus,
  applyUserOptionMutations,
  buildDashboardViewModel,
  normalizeOptions,
  sanitizeWindowTitle,
  isHandoffContinuationPrompt,
  isTaskUserPrompt,
  stripCodexSyntheticEnvelopes,
  extractQuestionReplyText
} from "../src/analyzer.mjs";
import { extractRolloutIdentity } from "../src/reconcile.mjs";
import vm from "node:vm";
import fs from "node:fs";
import {
  HANDOFF_WRITE_PROMPT,
  HANDOFF_RESUME_PROMPT,
  AGENTS_MD_TEMPLATE
} from "../src/templates.mjs";

test("交接模板库包含官方要求的 5 小节 HANDOFF.md 结构与标准续接首句", () => {
  assert.equal(HANDOFF_RESUME_PROMPT, "阅读 HANDOFF.md 继续执行");
  assert.match(HANDOFF_WRITE_PROMPT, /当前总目标与验收标准/);
  assert.match(HANDOFF_WRITE_PROMPT, /已完成改动清单/);
  assert.match(HANDOFF_WRITE_PROMPT, /已运行验证与真实结果/);
  assert.match(HANDOFF_WRITE_PROMPT, /未完成事项与下一步第一条指令/);
  assert.match(HANDOFF_WRITE_PROMPT, /关键约束与已排雷结论/);
  assert.match(AGENTS_MD_TEMPLATE, /approvals_reviewer = "user"/);
  assert.match(HANDOFF_WRITE_PROMPT, /85 轮 \/ 85 次调用预警线或 212\.5K tokens/);
  assert.match(AGENTS_MD_TEMPLATE, /会话自动交接硬规则/);
  assert.match(AGENTS_MD_TEMPLATE, /单次失败即停止/);
  assert.match(AGENTS_MD_TEMPLATE, /GPT 100 次调用/);
});

test("新规阈值：85 轮 / 85 次 / 212.5K 预警，100 轮 / 100 次硬上限，旧默认配置自动迁移", () => {
  const defaults = normalizeOptions({});
  assert.equal(defaults.warnCalls, 85);
  assert.equal(defaults.maxCalls, 100);
  assert.equal(defaults.warnTurns, 85);
  assert.equal(defaults.warnTokens, 212500);
  assert.equal(defaults.dangerTurns, 95);
  assert.equal(defaults.minQualifyRounds, 15);
  assert.equal(defaults.maxTokens, 250000);

  const legacy = normalizeOptions({ warnCalls: 78, warnTurns: 78, dangerTurns: 85, maxCalls: 100 });
  assert.equal(legacy.warnCalls, 85);
  assert.equal(legacy.warnTurns, 85);
  assert.equal(legacy.dangerTurns, 95);
  assert.equal(legacy.maxCalls, 100);
  const legacy2 = normalizeOptions({ warnCalls: 75, warnTurns: 56, dangerTurns: 80 });
  assert.equal(legacy2.warnCalls, 85);
  assert.equal(legacy2.warnTurns, 85);
  assert.equal(legacy2.dangerTurns, 95);
  const legacy3 = normalizeOptions({ warnCalls: 70, warnTurns: 70, warnTokens: 220000 });
  assert.equal(legacy3.warnCalls, 85);
  assert.equal(legacy3.warnTurns, 85);
  assert.equal(legacy3.warnTokens, 212500);

  const custom = normalizeOptions({ warnCalls: 55, warnTurns: 54, dangerTurns: 70, maxCalls: 90 });
  assert.equal(custom.warnCalls, 55);
  assert.equal(custom.warnTurns, 54);
  assert.equal(custom.dangerTurns, 70);
  assert.equal(custom.maxCalls, 90);
});

test("仅第 85 次调用或 212.5K 上下文触发交接预警，工具条目多仅参考不亮交接黄灯/红灯", () => {
  const state = createInitialState(1000);
  recordGatewayRequest(state, { model: "pirten/gpt-6.3-astra", input: "验证新交接阈值" }, { session: "new-limits" }, {}, 1000);
  const session = state.sessions["new-limits"];
  session.countSource = "client_history";
  session.inputTokens = 0;

  session.strictTurns = 56;
  session.totalCalls = 56;
  session.inputTokens = 137600;
  let status = evaluateSessionStatus(session, {}, 2000);
  assert.equal(status.isWarnHandoff, false, "请求 56 次、上下文 137K 时仅工具条目多不能亮交接预警黄灯");
  assert.equal(status.isDangerLimit, false);
  assert.deepEqual(status.handoffReasons, []);

  session.strictTurns = 90;
  session.totalCalls = 20;
  session.inputTokens = 50000;
  status = evaluateSessionStatus(session, {}, 2000);
  assert.equal(status.isDangerLimit, false, "工具条目多也不触发硬上限红标");

  session.strictTurns = 10;
  session.totalCalls = 84;
  status = evaluateSessionStatus(session, {}, 2000);
  assert.equal(status.isWarnHandoff, false);
  session.totalCalls = 85;
  status = evaluateSessionStatus(session, {}, 2000);
  assert.equal(status.isWarnHandoff, true);
  assert.match(status.handoffReasons.join("；"), /请求尝试 85\/100/);

  session.totalCalls = 20;
  session.inputTokens = 212500;
  status = evaluateSessionStatus(session, {}, 2000);
  assert.equal(status.isWarnHandoff, true, "上下文 212.5K 必须亮交接预警");
  assert.match(status.handoffReasons.join("；"), /上下文 213K/);

  session.inputTokens = 240000;
  status = evaluateSessionStatus(session, {}, 2000);
  assert.equal(status.isDangerLimit, true);
});

test("带环境信封或历史遗留的本地兜底续接会话豁免重复题目黄条，并在快照输出时清理旧误报", () => {
  assert.equal(isHandoffContinuationPrompt("<environment_context><cwd>F:/proj</cwd></environment_context>\n\n请立即接手原会话未完成的任务。原会话已中断且无法继续执行催写。"), true);
  const state = createInitialState(1000);
  recordGatewayRequest(state, { model: "pirten/gpt-6.3-astra", input: "普通起始任务" }, { session: "legacy-handoff" }, {}, 1000);
  const s = state.sessions["legacy-handoff"];
  s.title = "请立即接手原会话未完成的任务。原会话已中断且无法继续执行催写…";
  s.isHandoffContinuation = false;
  s.alerts = [{ code: "DUPLICATE_PROMPT", level: "warn", title: "疑似重复派发相同题目", message: "误报", timestamp: 1000 }];
  s.countSource = "client_history";
  s.totalCalls = 56;
  s.strictTurns = 58;
  s.inputTokens = 196100;
  const vm = buildDashboardViewModel(state, {}, 2000);
  const card = vm.activeSessions.find(x => x.id === "legacy-handoff");
  assert.equal(card.isHandoffContinuation, true);
  assert.equal(card.alerts.length, 0, "快照中不应再出现续接窗口的重复题目黄条");
  assert.equal(card.status.hasRisk, false, "清理误报后不应再显示存在风险提醒");
  assert.equal(card.status.isWarnHandoff, false, "196K 上下文且 56 次请求未达 212.5K/85 次红线，不应亮交接黄灯");
});

test("剥离 Codex 自动注入的 environment_context 与 AGENTS.md 块，不虚增真人用户轮数", () => {
  const state = createInitialState(1000);
  const body = {
    model: "pirten/gpt-6.3-astra",
    input: [
      {
        role: "user",
        content: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>\n遵守规则\n</INSTRUCTIONS>"
      },
      {
        role: "user",
        content: "<environment_context>\n  <cwd>d:\\repo</cwd>\n</environment_context>"
      },
      {
        role: "user",
        content: "帮我实现订单导出 CSV 接口并补齐单元测试"
      }
    ]
  };

  recordGatewayRequest(state, body, { session: "sess_1" }, {}, 1000);
  const s = state.sessions["sess_1"];
  assert.equal(s.userTurns, 1, "系统注入块不应算作真人用户对话轮数");
  assert.equal(s.title, "帮我实现订单导出 CSV 接口并补齐单元测试");
});

test("下限从严：单回合并行调用 5 个工具只算 1 个保守回合，满 2 轮用户 + 15 个保守回合才达到本地计数条件", () => {
  const state = createInitialState(1000);
  // 构造 3 个回合，每个回合模型并行调用了 5 个 function_call（共 15 个工具调用，但只有 3 个保守回合）
  const input = [
    { role: "user", content: "第一句：排查支付模块超时问题" }
  ];
  for (let r = 0; r < 3; r++) {
    for (let t = 0; t < 5; t++) {
      input.push({
        type: "function_call",
        call_id: `c_${r}_${t}`,
        name: "read_file",
        arguments: "{\"path\":\"a.js\"}"
      });
    }
    for (let t = 0; t < 5; t++) {
      input.push({
        type: "function_call_output",
        call_id: `c_${r}_${t}`,
        output: "ok"
      });
    }
  }
  input.push({ role: "user", content: "第二句：继续修复并跑单测" });

  const req = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input },
    { session: "sess_strict" },
    {},
    2000
  );
  recordGatewayResponse(
    state,
    { output: [{ type: "message", role: "assistant", content: "好的" }], usage: { input_tokens: 4500, output_tokens: 120 } },
    { session: "sess_strict", status: 200 },
    {},
    2500,
    req.requestId
  );

  const session = state.sessions["sess_strict"];
  assert.equal(session.userTurns, 2);
  assert.equal(session.toolCallCount, 15);
  assert.equal(session.conservativeRounds, 4, "3个历史回合 + 1个刚完成回合 = 4个保守回合");

  let evalStatus = evaluateSessionStatus(session, {}, 2600);
  assert.equal(evalStatus.meetsLocalThreshold, false, "虽然工具调用明细已达 15，但保守回合仅 4，不应满足本地计数条件");

  // 继续补足到 15 个保守回合
  const fullInput = [...input];
  for (let r = 3; r < 15; r++) {
    fullInput.push({
      type: "function_call",
      call_id: `c_more_${r}`,
      name: "run_test",
      arguments: "{}"
    });
    fullInput.push({
      type: "function_call_output",
      call_id: `c_more_${r}`,
      output: "pass"
    });
  }
  const req2 = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: fullInput },
    { session: "sess_strict" },
    {},
    3000
  );
  recordGatewayResponse(
    state,
    { output: [{ type: "message", role: "assistant", content: "全部测试通过" }] },
    { session: "sess_strict", status: 200 },
    {},
    3500,
    req2.requestId
  );

  evalStatus = evaluateSessionStatus(session, {}, 3600);
  assert.equal(session.conservativeRounds >= 15, true);
  assert.equal(evalStatus.meetsLocalThreshold, true);
  assert.equal(evalStatus.level, "qualified");
});

test("上限从紧：503 报错重试、流中断、内部并发子代理全部计入主会话 95 次总额度", () => {
  const state = createInitialState(1000);

  // 1. 主会话发起第 1 次请求，返回 503
  const r1 = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "重构鉴权中间件逻辑并验证" },
    { session: "sess_main" },
    {},
    1000
  );
  recordGatewayResponse(
    state,
    { error: { message: "Service Unavailable" } },
    { session: "sess_main", status: 503 },
    {},
    1200,
    r1.requestId
  );

  // 2. 主会话发起第 2 次请求（未等 onResponse 就中断，直接发第 3 次请求）
  recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "重构鉴权中间件逻辑并验证" },
    { session: "sess_main" },
    {},
    1500
  );
  // 第 3 次请求（此时第 2 次请求仍在途，应标记为中断，主会话保持活跃 inFlight）
  const r3 = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "重构鉴权中间件逻辑并验证" },
    { session: "sess_main" },
    {},
    2000
  );

  // 3. 在主会话活跃期间，Codex 内部派出子代理 sess_sub_1 并发发了 2 次请求
  const sub1 = recordGatewayRequest(
    state,
    {
      model: "pirten/gpt-6.3-astra",
      instructions: "You are a subagent tasked with searching auth references.",
      input: "查找所有鉴权引用"
    },
    { session: "sess_sub_1", parentSession: "sess_main" },
    {},
    2100
  );
  recordGatewayResponse(state, { output: [{ type: "message", role: "assistant", content: "找到3处" }] }, { session: "sess_sub_1", status: 200 }, {}, 2200, sub1.requestId);

  const sub2 = recordGatewayRequest(
    state,
    {
      model: "pirten/gpt-6.3-astra",
      instructions: "You are a subagent tasked with searching auth references.",
      input: "继续查找测试引用"
    },
    { session: "sess_sub_1", parentSession: "sess_main" },
    {},
    2300
  );
  recordGatewayResponse(state, { output: [{ type: "message", role: "assistant", content: "完成" }] }, { session: "sess_sub_1", status: 200 }, {}, 2400, sub2.requestId);
  recordGatewayResponse(state, { output: [{ type: "message", role: "assistant", content: "主会话完成" }] }, { session: "sess_main", status: 200 }, {}, 2500, r3.requestId);

  const mainSession = state.sessions["sess_main"];
  assert.ok(mainSession);
  assert.equal(state.sessions["sess_sub_1"], undefined, "内部子代理不应单独拆成顶层独立会话");
  assert.equal(mainSession.retryOrErrorCalls, 1, "503 请求应被记录");
  assert.equal(mainSession.interruptedCalls, 1, "中断未完成请求应被记录");
  assert.equal(mainSession.mainCalls, 3);
  assert.equal(mainSession.subagentCalls, 2);
  assert.equal(mainSession.totalCalls, 5, "正常 + 503 + 中断 + 子代理合计 5 次调用");

  // 支持用户在面板上手动把子代理拆分为独立窗口
  applyUserOptionMutations(state, { splitSessionIds: ["sess_sub_1"] }, 3000);
  assert.equal(state.sessions["sess_main"].totalCalls, 3);
  assert.equal(state.sessions["sess_sub_1"].totalCalls, 2);
});

test("三线联动预警：总调用达 warnCalls、条目达 56 或上下文达 220K tokens 时触发交接预警并防重复刷屏", () => {
  const state = createInitialState(1000);
  const req = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "长上下文大仓库重构任务分析" },
    { session: "sess_tok" },
    {},
    1000
  );
  const res = recordGatewayResponse(
    state,
    {
      output: [{ type: "message", role: "assistant", content: "分析完毕" }],
      usage: { input_tokens: 224_500, output_tokens: 800 }
    },
    { session: "sess_tok", status: 200 },
    {},
    1500,
    req.requestId
  );

  assert.equal(res.notifications.length, 1);
  assert.match(res.notifications[0].key, /HANDOFF_WARN/);

  // 下一轮仍在 225K（未到更高 danger 线），不应重复弹同一级别通知
  const req2 = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "继续小步收尾" },
    { session: "sess_tok" },
    {},
    2000
  );
  const res2 = recordGatewayResponse(
    state,
    {
      output: [{ type: "message", role: "assistant", content: "已收尾" }],
      usage: { input_tokens: 225_500, output_tokens: 400 }
    },
    { session: "sess_tok", status: 200 },
    {},
    2500,
    req2.requestId
  );
  assert.equal(req2.notifications.length, 0);
  assert.equal(res2.notifications.length, 0);

  // 继续冲高超过当前 danger 线时升级弹出紧急停手警告
  const res3Req = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "再查一次日志" },
    { session: "sess_tok" },
    {},
    3000
  );
  const res3 = recordGatewayResponse(
    state,
    {
      output: [{ type: "message", role: "assistant", content: "日志如下" }],
      usage: { input_tokens: 240_000, output_tokens: 400 }
    },
    { session: "sess_tok", status: 200 },
    {},
    3500,
    res3Req.requestId
  );
  assert.equal(res3.notifications.some((n) => n.key.includes("LIMIT_DANGER")), true);
});

test("四项避坑雷达：压缩检测、换模型与 codex-auto-review 检测、重复题目检测（豁免 HANDOFF.md）、密钥检测且零原文落盘", () => {
  const state = createInitialState(1000);

  // 1. 窗口 A 正常启动（包含 8 条历史消息）
  const longHistory = [
    { role: "user", content: "实现分布式任务调度器的死信队列重试机制与持久化单元测试" },
    { role: "assistant", content: "A".repeat(4000) },
    { type: "function_call", call_id: "1", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "1", output: "B".repeat(5000) },
    { role: "assistant", content: "C".repeat(4000) },
    { type: "function_call", call_id: "2", name: "edit", arguments: "{}" },
    { type: "function_call_output", call_id: "2", output: "D".repeat(4000) },
    { role: "user", content: "跑一下测试看看" }
  ];
  const rA1 = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: longHistory },
    { session: "win_A" },
    {},
    1000
  );
  recordGatewayResponse(state, { output: [{ type: "message", role: "assistant", content: "ok" }] }, { session: "win_A", status: 200 }, {}, 1200, rA1.requestId);

  // 2. 窗口 A 提交结构化压缩条目
  const compactRes = recordGatewayRequest(
    state,
    {
      model: "pirten/gpt-6.3-astra",
      input: [
        { type: "compaction", encrypted_content: "summary" },
        { role: "user", content: "继续写文档" }
      ]
    },
    { session: "win_A" },
    {},
    2000
  );
  assert.equal(
    state.sessions["win_A"].alerts.some((a) => a.code === "COMPACTION_OBSERVED"),
    true,
    "应识别结构化压缩证据"
  );
  assert.equal(compactRes.notifications.some((n) => n.key.includes("COMPACTION_OBSERVED")), true);

  // 3. 窗口 A 中途误切到 deepseek 模型
  recordGatewayRequest(
    state,
    { model: "deepseek/deepseek-chat", input: "顺便问个问题" },
    { session: "win_A" },
    {},
    2500
  );
  assert.equal(
    state.sessions["win_A"].alerts.some((a) => a.code === "MODEL_SWITCH"),
    true,
    "应捕获同一会话中途切换模型"
  );

  // 4. 客户端误发 codex-auto-review
  const autoRev = recordGatewayRequest(
    state,
    { model: "codex-auto-review", input: "approve rm -rf dist?" },
    { session: "win_review", provider: "pirten" },
    {},
    3000
  );
  assert.equal(state.globalAlerts.some((a) => a.code === "AUTO_REVIEW_DETECTED"), true);
  assert.equal(autoRev.notifications.some((n) => n.key.includes("AUTO_REVIEW_DETECTED")), true);

  // 5. 新开独立窗口 B，发了与窗口 A 几乎一模一样的首句题目 -> 应告警重复题目
  recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "实现分布式任务调度器的死信队列重试机制与持久化单元测试！" },
    { session: "win_B" },
    {},
    4000
  );
  assert.equal(
    state.sessions["win_B"].alerts.some((a) => a.code === "DUPLICATE_PROMPT"),
    true,
    "相同题目多开窗口应触发重复派发提醒"
  );

  // 6. 新开交接窗口 C 和 D，首句都是「阅读 HANDOFF.md 继续执行」 -> 必须豁免，不报重复题目！
  recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "阅读 HANDOFF.md 继续执行" },
    { session: "win_C" },
    {},
    5000
  );
  recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "阅读 HANDOFF.md 继续执行" },
    { session: "win_D" },
    {},
    6000
  );
  assert.equal(
    state.sessions["win_D"].alerts.some((a) => a.code === "DUPLICATE_PROMPT"),
    false,
    "标准 HANDOFF.md 交接首句必须豁免重复告警"
  );

  // 7. 明文密钥检测与零原文落盘检验（运行时拼接合成测试串，避免触发仓库静态密钥扫描误报）
  const fakeRealisticKey = ["sk", "proj", "Ab9Cd8Ef7Gh6Ij5Kl4Mn3Op2Qr1St0UvWxYz9876"].join("-");
  recordGatewayRequest(
    state,
    {
      model: "pirten/gpt-6.3-astra",
      input: `帮我调试配置，我的环境变量里写着 OPENAI_API_KEY=${fakeRealisticKey} 以及占位符 sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxx`
    },
    { session: "win_secret" },
    {},
    7000
  );
  assert.equal(
    state.sessions["win_secret"].alerts.some((a) => a.code === "SECRET_DETECTED"),
    true,
    "应识别出疑似真实明文 API Key"
  );
  const serializedState = JSON.stringify(state);
  assert.equal(
    serializedState.includes(fakeRealisticKey),
    false,
    "序列化后的本地状态中绝不能包含任何密钥明文"
  );
});

test("防废卷提醒与标题脱敏：未满 15 轮闲置超 15 分钟自动标记 rescue，标题自动抹除本地用户路径与邮箱", () => {
  const title = sanitizeWindowTitle(
    "读取 C:\\Users\\Alice\\secret\\app.ts 并把结果发到 dev@company.com 排查报错原因和堆栈细节",
    30
  );
  assert.equal(title.includes("Alice"), false);
  assert.equal(title.includes("dev@company.com"), false);
  assert.match(title, /\[本地路径\]/);

  const state = createInitialState(1000);
  const r = recordGatewayRequest(
    state,
    { model: "pirten/gpt-6.3-astra", input: "帮我改一下按钮颜色" },
    { session: "win_short" },
    {},
    1000
  );
  recordGatewayResponse(
    state,
    { output: [{ type: "message", role: "assistant", content: "已修改" }] },
    { session: "win_short", status: 200 },
    {},
    2000,
    r.requestId
  );

  // 20 分钟后查看看板
  const vm = buildDashboardViewModel(state, { idleRescueMinutes: 15 }, 2000 + 20 * 60_000);
  assert.equal(vm.summary.rescueCount, 1);
  assert.equal(vm.activeSessions[0].status.needsFollowUp, true);
  assert.equal(vm.activeSessions[0].status.level, "rescue");
});

test("桌面端 ask-user 回答包装只显示 answer 正文；脏标点标题与裸 JSON 不再冒充任务名", () => {
  const wrapper = "<send_user_message_question_reply>\n" + JSON.stringify([
    { questionItemId: "[\"request_user_input_async\",\"call_x\",0]", question: "是否一并特批？", answer: "一并允许，只修这两处并重新验收" }
  ]) + "\n</send_user_message_question_reply>\n";
  assert.equal(extractQuestionReplyText(JSON.stringify([
    { questionItemId: "[\"request_user_input_async\",\"call_x\",0]", question: "是否一并特批？", answer: "一并允许，只修这两处并重新验收" }
  ])), "一并允许，只修这两处并重新验收");
  assert.equal(stripCodexSyntheticEnvelopes(wrapper), "一并允许，只修这两处并重新验收");
  assert.equal(isTaskUserPrompt(stripCodexSyntheticEnvelopes(wrapper)), true, "用户回答提问仍是真实人类指令");

  const identity = extractRolloutIdentity([
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "：`阅读 HANDOFF.md 继续执行`  \n" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: wrapper }] } }
  ]);
  assert.equal(identity.lastUserPrompt, "一并允许，只修这两处并重新验收");
  assert.doesNotMatch(identity.lastUserPrompt, /send_user_message_question_reply/, "最近指令里不得残留原始包装标签");
  assert.equal(identity.originPrompt, "一并允许，只修这两处并重新验收", "续接模板句不应挤占真实任务摘要");

  assert.equal(isHandoffContinuationPrompt("：`阅读 HANDOFF.md 继续执行`  "), true);
  assert.equal(isTaskUserPrompt("：`阅读 HANDOFF.md 继续执行`  "), false);
  assert.equal(sanitizeWindowTitle("：`阅读 HANDOFF.md 继续执行`  "), "阅读 HANDOFF.md 继续执行");
  assert.equal(isTaskUserPrompt("[{\"answer\":\"ok\"}]"), false, "裸 JSON 不是可读指令");
  assert.equal(isTaskUserPrompt("<send_user_message_question_reply>[{\"answer\":\"ok\"}]</send_user_message_question_reply>"), false, "无中文回答的裸包装不算任务名");

  const fallbackPrompt = "继续处理「Noval」项目：优先响应我最后提出的要求——<send_user_message_question_reply> [{\"questionItemId\":\"x（原会话已中断：已确认原会话停止，按配置直接以本地最新记录续接）";
  assert.equal(isHandoffContinuationPrompt(fallbackPrompt), true, "插件兜底续接模板不是真人任务指令");
  assert.equal(isTaskUserPrompt(fallbackPrompt), false);
  assert.equal(isTaskUserPrompt("继续处理「Noval」项目：优先响应我最后提出的要求——一并允许，只修这两处并重新验收（原会话已中断：原会话已中断）"), false);
});

test("候选卡片标题：优先取有区分度的来源，不把提到 HANDOFF.md 的任务名藏成‘未命名会话’", () => {
  const sandboxWindow = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL("../ui/shared-ui.js", import.meta.url), "utf8"), sandboxWindow);
  const resolve = sandboxWindow.window.PirtenSharedUI.resolveHandoffCandidateTitle;
  // 续聊里带任务目标的指令（句中有“请先阅读…HANDOFF.md”）仍是有效标题
  const resumeWithGoal = resolve({
    lastUserPrompt: "继续处理「Noval」项目：优先响应我最后提出的要求——请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续",
    sessionTitle: "继续处理「Noval」项目：优先响应我最后提出的要求——继续…",
    lastProgress: "已按要求覆盖写入项目根目录 HANDOFF.md"
  }, "");
  assert.notEqual(resumeWithGoal.displayTitle, "未命名会话");
  assert.match(resumeWithGoal.displayTitle, /^继续处理「Noval」项目/);
  // 最近指令是 ask-user 回答（上游已提取为纯 answer 文本）时直接显示该回答
  assert.equal(resolve({ lastUserPrompt: "一并允许，只修这两处并重新验收", sessionTitle: "阅读 HANDOFF.md 继续执行" }, "").displayTitle, "一并允许，只修这两处并重新验收");
  // 整句只是 HANDOFF 续接模板句时跳过，回退到会话标题 / 最后进展
  const fallback = resolve({ lastUserPrompt: "请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后，直接从「下一步」继续完成剩余任务", sessionTitle: "阅读 HANDOFF.md 继续执行", lastProgress: "已按要求覆盖写入项目根目录 HANDOFF.md，当前停在第134章" }, "");
  assert.match(fallback.displayTitle, /^已按要求覆盖写入项目根目录/);
  // 全空才显示未命名会话；备注名始终最优先
  assert.equal(resolve({ lastUserPrompt: "", sessionTitle: "", lastProgress: "" }, "").displayTitle, "未命名会话");
  assert.equal(resolve({ lastUserPrompt: "继续处理项目", sessionTitle: "标题" }, "登录修复").displayTitle, "登录修复");
  // 旧版兜底续接把 ask-user 原始 JSON 写进首句时，候选标题跳过脏文本改用最后进展
  const legacyJunk = resolve({
    lastUserPrompt: "继续处理「Noval」项目：优先响应我最后提出的要求—— [{\"questionItemId\":\"[\\\"request_user_input_async\\\",\\\"call_b3f3b58b\\\",0]\",\"question\":\"是否特批？\"",
    sessionTitle: "继续处理「Noval」项目：优先响应我最后提出的要求—— [{\"questionItemId\":\"x",
    lastProgress: "我先读取交接摘要和项目当前状态"
  }, "");
  assert.equal(legacyJunk.displayTitle, "我先读取交接摘要和项目当前状态");
});

test("安全交接工具条、复制指令与桌面弹窗标签随预警线实时同步", () => {
  const sandboxWindow = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL("../ui/shared-ui.js", import.meta.url), "utf8"), sandboxWindow);
  const UI = sandboxWindow.window.PirtenSharedUI;
  assert.equal(UI.buildHandoffWritePrompt(), UI.TEMPLATES.writeHandoff);
  assert.equal(UI.buildAgentsMdTemplate(), UI.TEMPLATES.agentsMd);
  assert.equal(UI.TEMPLATES.agentsMd, AGENTS_MD_TEMPLATE);
  const custom = { warnTurns: 56, warnCalls: 67, warnTokens: 180000 };
  assert.equal(UI.buildHandoffBarLabel(custom), "56 轮/67 次/180K 安全交接工具条");
  assert.equal(UI.buildDesktopNotificationLabel(custom), "开启 Windows 系统桌面弹窗提醒（56条目 / 67次调用 / 180K / 重要风险时触发）");
  assert.match(UI.buildHandoffWritePrompt(custom), /56 轮 \/ 67 次调用预警线或 180K tokens/);
  const customAgentsMd = UI.buildAgentsMdTemplate(custom);
  assert.match(customAgentsMd, /长任务接近当前预警线（56 轮 \/ 67 次调用 \/ 180K tokens）/);
  assert.match(customAgentsMd, /达到当前预警线（\*\*56 轮 \/ 67 次调用 \/ 180K tokens\*\*/);
  const html = fs.readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
  const app = fs.readFileSync(new URL("../ui/app.js", import.meta.url), "utf8");
  assert.match(html, /id="handoffBarLabel"/);
  assert.match(html, /id="desktopNotificationLabel"/);
  assert.match(app, /buildDesktopNotificationLabel/);
});
