import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { runDesktopHandoff, runOrcaHandoff, normalizeOrcaHandoffRequest, normalizeDesktopHandoffRequest, openCodexDesktopThread, continuationThreadNameFromTitle, buildContinuationThreadName, matchingProjectId, readDesktopThreadProjectId, readDesktopThreadProject, resolveDesktopProjectAssignment, resolveDesktopProjectAssignmentInfo, resolveDesktopLegacyProjectId, writeDesktopThreadProjectAssignment, computeMaxNudgeRequests } from "../src/auto-handoff-worker.mjs";
import { HANDOFF_WRITE_MESSAGE, HANDOFF_RESUME_MESSAGE } from "../src/auto-handoff.mjs";

const OLD_THREAD_ID = "11111111-1111-4111-8111-111111111111";
const NEW_THREAD_ID = "22222222-2222-4222-8222-222222222222";
const FRESH_HANDOFF = "# 当前总目标与验收标准\n完成两段式交接。\n# 已完成改动清单\n修改 src/demo.mjs。\n# 已运行验证与真实结果\nnpm test 通过。\n# 未完成事项与下一步第一条指令\n继续下一步。\n# 关键约束与已排雷结论\n不得泄露密钥。\n";
const FAKE_SERVER = String.raw`
import fs from "node:fs";
import path from "node:path";
let buffer = "";
const logFile = process.argv[2];
const project = process.argv[3];
const scenario = process.argv[4] || "write-handoff";
const freshHandoff = process.argv[5] || "";
const records = [];
function save() { fs.writeFileSync(logFile, JSON.stringify(records, null, 2)); }
function send(value) { process.stdout.write(JSON.stringify(value) + "\n"); }
process.stdin.on("data", chunk => {
  buffer += chunk.toString("utf8");
  while (true) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (!message.id || !message.method) continue;
    records.push({ method: message.method, params: message.params });
    save();
    if (message.method === "initialize") {
      send({ jsonrpc: "2.0", id: message.id, result: { userAgent: "fake" } });
    } else if (message.method === "thread/resume") {
      if (scenario === "active-writer") {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "thread already has an active writer" } });
      } else {
        send({ jsonrpc: "2.0", id: message.id, result: { threadId: "${OLD_THREAD_ID}", thread: { id: "${OLD_THREAD_ID}", turns: [{ id: "turn-busy", status: "inProgress" }] } } });
      }
    } else if (message.method === "turn/interrupt") {
      fs.appendFileSync(logFile + ".interrupts", JSON.stringify(message.params) + "\n");
      send({ jsonrpc: "2.0", id: message.id, result: {} });
    } else if (message.method === "project/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { data: [
        { id: "project-1", roots: [{ path: project }] },
        { id: "project-2", roots: [{ path: "Z:\\\\other" }] }
      ], nextCursor: null } });
    } else if (message.method === "thread/start") {
      send({ jsonrpc: "2.0", id: message.id, result: { thread: { id: "${NEW_THREAD_ID}" } } });
    } else if (message.method === "turn/start") {
      const isNudge = message.params.threadId === "${OLD_THREAD_ID}";
      if (isNudge && scenario === "fail-nudge") {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "synthetic nudge failure" } });
      } else if (!isNudge && scenario === "fail-resume") {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "synthetic resume failure" } });
      } else {
        const turnId = isNudge ? "turn-1" : "turn-2";
        send({ jsonrpc: "2.0", id: message.id, result: { turn: { id: turnId, status: "inProgress" } } });
        setTimeout(() => {
          if (isNudge) {
            if (scenario === "write-handoff" || scenario === "fail-resume") fs.writeFileSync(path.join(project, "HANDOFF.md"), freshHandoff);
            else if (scenario === "missing-sections") fs.writeFileSync(path.join(project, "HANDOFF.md"), "# 当前总目标与验收标准\n只有一节。\n");
            else if (scenario === "secret") fs.writeFileSync(path.join(project, "HANDOFF.md"), freshHandoff + "\npassword=real-secret-value\n");
            else if (scenario === "interrupted") {
              send({ jsonrpc: "2.0", method: "turn/completed", params: {
                threadId: "${OLD_THREAD_ID}", turn: { id: turnId, status: "interrupted" }
              } });
              return;
            }
          }
          send({ jsonrpc: "2.0", method: "turn/completed", params: {
            threadId: isNudge ? "${OLD_THREAD_ID}" : "${NEW_THREAD_ID}", turn: { id: turnId, status: "completed" }
          } });
        }, 20);
      }
    }
  }
});
`;

function fixture(t, scenario = "write-handoff", initialHandoff = "# 当前总目标与验收标准\n旧命令。\n# 已完成改动清单\n旧清单。\n# 已运行验证与真实结果\n旧验证。\n# 未完成事项与下一步第一条指令\n旧下一步。\n# 关键约束与已排雷结论\n旧约束。\n") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-app-server-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  if (initialHandoff !== null) fs.writeFileSync(path.join(project, "HANDOFF.md"), initialHandoff);
  const fakeServer = path.join(root, "fake-server.mjs");
  const requestLog = path.join(root, "requests.json");
  const statusFile = path.join(root, "status.json");
  fs.writeFileSync(fakeServer, FAKE_SERVER);
  const request = {
    codexPath: process.execPath,
    project,
    oldThreadId: OLD_THREAD_ID,
    statusFile,
    model: "pirten/gpt-6.3-astra",
    modelProvider: "magpie",
    sandbox: "danger-full-access",
    approval: "never",
    effort: "ultra",
    nudgePrompt: HANDOFF_WRITE_MESSAGE,
    prompt: HANDOFF_RESUME_MESSAGE,
    nudgeFirst: true,
    openDesktop: true
  };
  const spawnImpl = (_file, _args, options) => spawn(process.execPath,
    [fakeServer, requestLog, project, scenario, FRESH_HANDOFF], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
      cwd: options.cwd || process.cwd()
    });
  return { root, project, request, requestLog, statusFile, spawnImpl };
}

// 模拟通过桌面原生输入框把催写真实发送到原会话后的模型行为（纯内存/临时目录 mock，绝不触碰真实桌面）
function makeNudgeDeps(f, scenario, overrides = {}) {
  const handoffPath = path.join(f.project, "HANDOFF.md");
  const nudgeViaDesktopUi = overrides.nudgeViaDesktopUi || (async (tid, prompt) => {
    assert.equal(tid, OLD_THREAD_ID, "催写必须发往原会话 threadId");
    assert.equal(prompt, HANDOFF_WRITE_MESSAGE, "催写原文必须为默认 85/85/212.5K 版本 HANDOFF_WRITE_MESSAGE");
    if (["fail-nudge", "draft-occupied", "send-unconfirmed"].includes(scenario)) {
      return { ok: false, code: scenario, reason: "模拟催写未确认发送进原会话" };
    }
    if (["write-handoff", "fail-resume", "active-writer"].includes(scenario)) {
      fs.writeFileSync(handoffPath, FRESH_HANDOFF);
    } else if (scenario === "missing-sections") {
      fs.writeFileSync(handoffPath, "# 当前总目标与验收标准\n只有一节。\n");
    } else if (scenario === "secret") {
      fs.writeFileSync(handoffPath, FRESH_HANDOFF + "\npassword=real-secret-value\n");
    }
    // no-change / interrupted / idle-no-write：催写消息已进原会话，但模型未改 HANDOFF.md
    return { ok: true, method: "mock-desktop-uia-input" };
  });
  return {
    spawnImpl: f.spawnImpl,
    openThread: () => true,
    pollIntervalMs: 20,
    probeDesktopIdle: async () => ({ state: "idle" }),
    countSessionRequests: () => 0,
    nudgeViaDesktopUi,
    ...overrides
  };
}

test("桌面两段式真催写：先通过桌面原生输入框向原会话发送 85/85/212.5K 催写，写好 HANDOFF.md 停下后才新建会话续接", async t => {
  const f = fixture(t);
  let opened = "";
  const events = [];
  const baseSpawn = f.spawnImpl;
  const deps = makeNudgeDeps(f, "write-handoff", {
    spawnImpl: (...args) => { events.push("spawn-app-server"); return baseSpawn(...args); },
    openThread: id => { opened = id; return true; },
    stopDesktopThread: async (tid) => { events.push("pre-stop:" + tid); return { stopped: true, lastState: "idle" }; },
    now: () => 123456
  });
  const result = await runDesktopHandoff(f.request, deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.oldThreadId, OLD_THREAD_ID);
  assert.equal(result.threadId, NEW_THREAD_ID);
  assert.equal(result.handoffMode, "nudged");
  assert.equal(opened, NEW_THREAD_ID);

  const stopIdx = events.findIndex(e => e.startsWith("pre-stop:"));
  const spawnIdx = events.indexOf("spawn-app-server");
  assert.ok(stopIdx !== -1 && spawnIdx > stopIdx, "必须先确认原会话停止、完成桌面催写后，才启动临时 app-server 创建新会话");

  const requests = JSON.parse(fs.readFileSync(f.requestLog, "utf8"));
  assert.deepEqual(requests.map(item => item.method),
    ["initialize", "project/list", "thread/start", "turn/start"],
    "外部临时 app-server 只创建并驱动新会话，绝不 thread/resume 或 turn/start 原会话");
  const thread = requests[2].params;
  assert.equal(thread.cwd, f.project);
  assert.equal(thread.projectId, "project-1");
  assert.equal(thread.model, "pirten/gpt-6.3-astra");
  assert.equal(thread.modelProvider, undefined);
  assert.equal(thread.originator, "codex_work_desktop", "新建会话必须以桌面端 originator 写入，才能在桌面 App 列表可见");
  assert.equal(thread.sandbox, "danger-full-access");
  assert.equal(thread.approvalPolicy, "never");
  const resumeTurn = requests[3].params;
  assert.equal(resumeTurn.threadId, NEW_THREAD_ID);
  assert.equal(resumeTurn.effort, "ultra");
  assert.equal(resumeTurn.input[0].text, HANDOFF_RESUME_MESSAGE);
  assert.match(fs.readFileSync(path.join(f.project, "HANDOFF.md"), "utf8"), /完成两段式交接。/, "新会话接手前原会话已写好新 HANDOFF.md");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "completed");
  assert.equal(status.threadCreated, true);
  assert.equal(status.oldThreadId, OLD_THREAD_ID);
  assert.equal(status.threadId, NEW_THREAD_ID);
  assert.equal(status.handoffMode, "nudged");
  assert.equal(status.nudgeSent, true);
  assert.equal(status.nudgeMethod, "desktop-uia-input");
});

test("催写已发进原会话但 HANDOFF.md 未变化时，禁止插件兜底续接提示词，不新建会话", async t => {
  const f = fixture(t, "no-change");
  const deps = makeNudgeDeps(f, "no-change");
  const result = await runDesktopHandoff(f.request, deps);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.threadId, "");
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  assert.equal(fs.existsSync(f.requestLog), false, "禁止兜底提示词后绝不启动 app-server 新建会话");
  const fallbackFiles = fs.readdirSync(f.project).filter(name => name.startsWith("HANDOFF-FALLBACK-"));
  assert.equal(fallbackFiles.length, 0, "不再生成兜底上下文文件");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "failed");
  assert.equal(status.threadCreated, false);
  assert.equal(status.nudgeSent, true, "必须如实记录催写已发进原会话");
});

test("催写后缺小节不再兜底新建会话；含敏感凭据时仍严格阻止新建会话", async t => {
  const missing = fixture(t, "missing-sections");
  const missingResult = await runDesktopHandoff(missing.request, makeNudgeDeps(missing, "missing-sections"));
  assert.equal(missingResult.ok, false, "缺小节不再本地兜底新建会话");
  assert.equal(missingResult.threadId, "");
  assert.match(missingResult.error, /已禁用插件兜底续接提示词/);
  assert.equal(fs.existsSync(missing.requestLog), false);

  const secret = fixture(t, "secret");
  const secretResult = await runDesktopHandoff(secret.request, makeNudgeDeps(secret, "secret"));
  assert.equal(secretResult.ok, false);
  assert.equal(secretResult.threadId, "");
  assert.match(secretResult.error, /敏感凭据/);
  assert.equal(fs.existsSync(secret.requestLog), false, "含敏感凭据绝不启动 app-server 或新建会话");
});

test("核心安全红线：催写未能真实发送进桌面原会话（草稿占用/未确认提交）时，绝不创建新会话", async t => {
  for (const scenario of ["draft-occupied", "send-unconfirmed", "fail-nudge"]) {
    const f = fixture(t, scenario);
    const beforeText = fs.readFileSync(path.join(f.project, "HANDOFF.md"), "utf8");
    const result = await runDesktopHandoff(f.request, makeNudgeDeps(f, scenario));
    assert.equal(result.ok, false, scenario);
    assert.equal(result.threadId, "", scenario);
    assert.equal(result.uncertain, false, scenario);
    assert.match(result.error, /催写未能真实发送进桌面原会话/);
    assert.match(result.error, /未创建新会话/);
    assert.equal(fs.readFileSync(path.join(f.project, "HANDOFF.md"), "utf8"), beforeText, "不得篡改原 HANDOFF.md");
    assert.equal(fs.existsSync(f.requestLog), false, scenario + "：催写都没发进原会话，外部 app-server 根本不应启动");
    const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
    assert.equal(status.status, "failed", scenario);
    assert.equal(status.threadCreated, false, scenario);
    assert.equal(status.nudgeSent, false, scenario);
  }
});

test("催写已真实发送进原会话但模型中断未完成时，禁止兜底提示词，不新建会话", async t => {
  const f = fixture(t, "interrupted");
  const result = await runDesktopHandoff(f.request, makeNudgeDeps(f, "interrupted"));
  assert.equal(result.ok, false);
  assert.equal(result.threadId, "");
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  assert.equal(fs.existsSync(f.requestLog), false);
});

test("桌面显式指定 nudgeFirst:false 时：不打断原会话、不发送任何指令，直接失败且不新建会话", async t => {
  const f = fixture(t);
  const request = { ...f.request, nudgeFirst: false };
  const stoppedIds = [];
  let nudgeCalls = 0;
  const deps = makeNudgeDeps(f, "write-handoff", {
    stopDesktopThread: async (tid) => { stoppedIds.push(tid); return { stopped: true, lastState: "idle" }; },
    nudgeViaDesktopUi: async () => { nudgeCalls += 1; throw new Error("nudgeFirst:false 绝不应调用催写"); }
  });
  const result = await runDesktopHandoff(request, deps);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.threadId, "");
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  assert.match(result.error, /未打断原会话、未发送任何指令/);
  assert.equal(stoppedIds.length, 0, "没有任何可发送的指令时绝不能先停止原会话（否则停了却什么都没发）");
  assert.equal(nudgeCalls, 0);
  assert.equal(fs.existsSync(f.requestLog), false, "不得启动 app-server 新建会话");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "failed");
  assert.equal(status.stage, "preflight");
  assert.equal(status.nudgeSent, false);
});

test("桌面催写前检查失败（草稿占用）时不停止原会话、不发送任何指令，也不创建新会话", async t => {
  const f = fixture(t);
  const stoppedIds = [];
  let nudgeCalls = 0;
  let preflightThread = "";
  const deps = makeNudgeDeps(f, "write-handoff", {
    preflightDesktopNudge: async (tid) => {
      preflightThread = tid;
      return { ok: false, code: "draft-occupied", reason: "原会话输入框已有未发送的用户草稿，为避免覆盖草稿未发送催写" };
    },
    stopDesktopThread: async (tid) => { stoppedIds.push(tid); return { stopped: true, lastState: "idle" }; },
    nudgeViaDesktopUi: async () => { nudgeCalls += 1; return { ok: true }; }
  });
  const result = await runDesktopHandoff(f.request, deps);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(preflightThread, OLD_THREAD_ID);
  assert.equal(result.threadId, "");
  assert.equal(result.nudgeSent, false);
  assert.match(result.error, /催写前检查未通过（draft-occupied）/);
  assert.match(result.error, /未打断原会话、未发送任何指令/);
  assert.equal(stoppedIds.length, 0, "草稿占用导致催写发不出去时，绝不能先停止原会话");
  assert.equal(nudgeCalls, 0, "预检失败后绝不再尝试填写/发送");
  assert.equal(fs.existsSync(f.requestLog), false, "不得启动 app-server 新建会话");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "failed");
  assert.equal(status.stage, "preflight");
  assert.equal(status.nudgeSent, false);
});

test("断点恢复时 HANDOFF.md 不合规：不打断原会话、不发送指令直接失败，不创建新会话", async t => {
  const f = fixture(t, "write-handoff", "# 当前总目标与验收标准\n只有一节旧草稿。\n");
  const stoppedIds = [];
  const deps = makeNudgeDeps(f, "write-handoff", {
    stopDesktopThread: async (tid) => { stoppedIds.push(tid); return { stopped: true, lastState: "idle" }; },
    nudgeViaDesktopUi: async () => { throw new Error("断点恢复不合规时不应发送催写"); }
  });
  const result = await runDesktopHandoff({ ...f.request, resumeFromExistingHandoff: true, handoffHash: "stale-hash" }, deps);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.threadId, "");
  assert.match(result.error, /断点恢复时未找到合规的 HANDOFF\.md/);
  assert.match(result.error, /未打断原会话/);
  assert.equal(stoppedIds.length, 0, "HANDOFF 不合规时绝不先停止原会话");
  assert.equal(fs.existsSync(f.requestLog), false);
});

test("桌面 App 占用原会话 active writer 时不再走外部 thread/resume，直接通过桌面原生输入框催写成功并交接", async t => {
  const f = fixture(t, "active-writer");
  const result = await runDesktopHandoff(f.request, makeNudgeDeps(f, "active-writer"));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.handoffMode, "nudged", "外部不碰 writer 锁，桌面输入框催写真实写好 HANDOFF 后按 nudged 完成");
  assert.match(fs.readFileSync(path.join(f.project, "HANDOFF.md"), "utf8"), /完成两段式交接/);
  const requests = JSON.parse(fs.readFileSync(f.requestLog, "utf8"));
  assert.equal(requests.some(r => r.method === "thread/resume"), false, "绝不向原会话发 thread/resume 触发 active writer");
  assert.equal(requests.some(r => r.method === "turn/start" && r.params.threadId === OLD_THREAD_ID), false, "绝不通过外部 app-server 向原会话 turn/start");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.handoffMode, "nudged");
  assert.equal(status.status, "completed");
  assert.equal(status.turnStatus, "completed");
});

test("旧 HANDOFF.md 只有一节不完整草稿时，桌面原生输入框催写会重写完整 5 节并等新会话首轮跑完", async t => {
  const f = fixture(t, "write-handoff", "# 当前总目标与验收标准\n只有一节旧草稿。\n");
  const result = await runDesktopHandoff(f.request, makeNudgeDeps(f, "write-handoff"));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.handoffMode, "nudged");
  assert.equal(result.status, "completed", "必须等新会话首轮 turn/completed 再结束，绝不提前杀 app-server");
  assert.equal(result.turnStatus, "completed");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "completed");
  assert.equal(status.turnStatus, "completed");
});

test("openCodexDesktopThread 使用 explorer.exe 激活 UWP codex:// 协议", () => {
  if (process.platform !== "win32") return;
  const calls = [];
  const ok = openCodexDesktopThread(NEW_THREAD_ID, (file, args, options) => {
    calls.push({ file, args, options });
    return { once: () => {}, unref: () => {} };
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "explorer.exe");
  assert.deepEqual(calls[0].args, [`codex://threads/${NEW_THREAD_ID}`]);
  assert.equal(openCodexDesktopThread("not-a-uuid", () => { throw new Error("不应启动"); }), false);
});

test("新线程创建后首条续接任务失败会标记不确定，绝不伪装成可安全重试", async t => {
  const f = fixture(t, "fail-resume");
  let openCalls = 0;
  const result = await runDesktopHandoff(f.request, makeNudgeDeps(f, "fail-resume", { openThread: () => { openCalls += 1; return true; } }));
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, true);
  assert.equal(result.threadId, NEW_THREAD_ID);
  assert.equal(openCalls, 0);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "uncertain");
  assert.equal(status.threadCreated, true);
  assert.match(status.error, /synthetic resume failure/);
});

test("需要人工审批或缺少原会话 ID 的请求在启动任何进程前拒绝", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-app-server-validation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = {
    codexPath: process.execPath,
    project: root,
    oldThreadId: OLD_THREAD_ID,
    statusFile: path.join(root, "status.json"),
    model: "pirten/gpt-6.3-astra",
    sandbox: "workspace-write",
    approval: "on-request",
    prompt: HANDOFF_RESUME_MESSAGE,
    nudgePrompt: HANDOFF_WRITE_MESSAGE
  };
  assert.throws(() => normalizeDesktopHandoffRequest(base), /interactive-approval-requires-terminal/);
  assert.throws(() => normalizeDesktopHandoffRequest({ ...base, approval: "never", oldThreadId: "not-a-thread" }), /原会话 ID 无效/);
});

function orcaFixture(t, initialHandoff = "# 当前总目标与验收标准\n旧命令。\n# 已完成改动清单\n旧清单。\n# 已运行验证与真实结果\n旧验证。\n# 未完成事项与下一步第一条指令\n旧下一步。\n# 关键约束与已排雷结论\n旧约束。\n") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-orca-worker-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "HANDOFF.md"), initialHandoff);
  const orcaPath = path.join(root, "orca.exe");
  fs.writeFileSync(orcaPath, "synthetic");
  const statusFile = path.join(root, "status.json");
  const orcaSessionId = "33333333-3333-4333-8333-333333333333";
  const codexHome = path.join(root, ".codex");
  const rolloutDir = path.join(codexHome, "sessions", "2027", "01", "01");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(path.join(rolloutDir, `rollout-2027-01-01T10-00-00-${OLD_THREAD_ID}.jsonl`), [
    JSON.stringify({ timestamp: "2027-01-01T10:00:00Z", type: "session_meta", payload: { id: OLD_THREAD_ID, cwd: project } }),
    JSON.stringify({ timestamp: "2027-01-01T10:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd: test</environment_context>" }] } }),
    JSON.stringify({ timestamp: "2027-01-01T10:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "修复剩余两个 P0 问题并补齐回归测试" }] } }),
    JSON.stringify({ timestamp: "2027-01-01T10:01:00Z", type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/client.rs\n*** End Patch" } }),
    JSON.stringify({ timestamp: "2027-01-01T10:02:00Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "已完成两个 P0 修复，Rust 223 项测试通过，下一步补集成测试。密码 password=supersecretvalue 不应外泄" }] } })
  ].join("\n"), "utf8");
  const request = {
    backend: "orca",
    orcaPath,
    project,
    oldThreadId: OLD_THREAD_ID,
    orcaSessionId,
    codexHome,
    statusFile,
    nudgePrompt: HANDOFF_WRITE_MESSAGE,
    prompt: HANDOFF_RESUME_MESSAGE,
    nudgeFirst: true
  };
  return { root, project, orcaPath, statusFile, orcaSessionId, codexHome, request };
}

test("Orca 两段式交接：agent show/send/wait 催写并校验 HANDOFF 后 agent launch 新建聊天", async t => {
  const f = orcaFixture(t);
  const calls = [];
  const runOrcaCli = async (exe, args) => {
    calls.push({ exe, args });
    const command = `${args[0]} ${args[1]}`;
    if (command === "agent show") {
      return { code: 0, json: { ok: true, result: { places: [{ orcaSessionId: f.orcaSessionId, kind: "chat", state: "done" }] } } };
    }
    if (command === "agent send") {
      return { code: 0, json: { ok: true, result: { accepted: true, requestId: "orca-request-1" } } };
    }
    if (command === "agent wait") {
      fs.writeFileSync(path.join(f.project, "HANDOFF.md"), FRESH_HANDOFF);
      return { code: 0, json: { ok: true, result: { outcome: "success" } } };
    }
    if (command === "agent launch") {
      return {
        code: 0,
        json: {
          ok: true,
          result: {
            launch: {
              outcome: { kind: "structured", handle: `orca_session_id:${NEW_THREAD_ID}` },
              prompt: { outcome: "journaled" }
            }
          }
        }
      };
    }
    throw new Error("unexpected command " + command);
  };
  const result = await runOrcaHandoff(f.request, { runOrcaCli, now: () => 123456 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.backend, "orca");
  assert.equal(result.oldThreadId, OLD_THREAD_ID);
  assert.equal(result.threadId, NEW_THREAD_ID);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "started");
  assert.equal(status.threadId, NEW_THREAD_ID);
  assert.equal(status.orcaRequestId, "orca-request-1");
  const sendCalls = calls.filter(item => item.args[0] === "agent" && item.args[1] === "send");
  assert.equal(sendCalls.length, 1, "催写只发送一次");
  assert.equal(sendCalls[0].args[2], f.orcaSessionId);
  assert.equal(sendCalls[0].args[3], HANDOFF_WRITE_MESSAGE);
  const launchCalls = calls.filter(item => item.args[0] === "agent" && item.args[1] === "launch");
  assert.equal(launchCalls.length, 1);
  const launchArgs = launchCalls[0].args;
  assert.ok(launchArgs.includes("--surface") && launchArgs[launchArgs.indexOf("--surface") + 1] === "chat");
  assert.equal(launchArgs[launchArgs.indexOf("--worktree") + 1], `path:${f.project}`);
  assert.equal(launchArgs[launchArgs.indexOf("--prompt") + 1], HANDOFF_RESUME_MESSAGE);
});

test("Orca 原会话触发上游 100 次 HTTP 400 时催写失败不自动兜底新建会话（插件提示词已禁用）", async t => {
  const f = orcaFixture(t);
  const calls = [];
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    if (args[0] === "agent" && args[1] === "show") {
      return { code: 0, json: { ok: true, result: { places: [{ kind: "chat" }] } } };
    }
    if (args[0] === "agent" && args[1] === "send") {
      return { code: 1, json: { ok: false, error: { code: "http_400", message: "本会话累计调用已达 100 次上限（HTTP 400）" } } };
    }
    if (args[0] === "agent" && args[1] === "launch") {
      return {
        code: 0,
        json: { ok: true, result: { launch: { outcome: { kind: "structured", handle: `orca_session_id:${NEW_THREAD_ID}` }, prompt: { outcome: "journaled" } } } }
      };
    }
    throw new Error("不应调用：" + args.join(" "));
  };
  const result = await runOrcaHandoff(f.request, { runOrcaCli });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.threadId, "");
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  const sends = calls.filter(args => args[0] === "agent" && args[1] === "send");
  assert.equal(sends.length, 1, "催写失败后绝不重发给已 400 的原会话");
  const launches = calls.filter(args => args[0] === "agent" && args[1] === "launch");
  assert.equal(launches.length, 0, "禁止兜底提示词后绝不新建续接会话");
});

test("Orca 新建聊天失败时保留已催写事实，不伪装成无副作用", async t => {
  const f = orcaFixture(t);
  const runOrcaCli = async (_exe, args) => {
    if (args[0] === "agent" && args[1] === "show") {
      return { code: 0, json: { ok: true, result: { places: [{ kind: "chat" }] } } };
    }
    if (args[0] === "agent" && args[1] === "send") {
      return { code: 0, json: { ok: true, result: { requestId: "orca-request-3" } } };
    }
    if (args[0] === "agent" && args[1] === "wait") {
      fs.writeFileSync(path.join(f.project, "HANDOFF.md"), FRESH_HANDOFF);
      return { code: 0, json: { ok: true, result: { outcome: "success" } } };
    }
    if (args[0] === "agent" && args[1] === "launch") {
      return { code: 1, json: { ok: false, error: { code: "selector_not_found", message: "synthetic launch failure" } } };
    }
    throw new Error("unexpected");
  };
  const result = await runOrcaHandoff(f.request, { runOrcaCli });
  assert.equal(result.ok, false);
  assert.equal(result.threadId, "");
  assert.equal(result.uncertain, false);
  assert.match(result.error, /在 Orca 新建聊天失败：synthetic launch failure/);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "failed");
});

test("Orca 终端代理两段式交接：terminal send/wait 催写并校验 HANDOFF 后 agent launch 新建终端代理", async t => {
  const f = orcaFixture(t);
  const terminalHandle = "term_55555555-5555-4555-8555-555555555555";
  const calls = [];
  let showCount = 0;
  let waitDone = false;
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    const command = `${args[0]} ${args[1]}`;
    if (command === "agent show") {
      showCount += 1;
      const state = waitDone ? "done" : showCount === 1 ? "done" : showCount === 2 ? "working" : "done";
      return {
        code: 0,
        json: { ok: true, result: { places: [{ orcaSessionId: f.orcaSessionId, kind: "terminal", state, terminalHandle }] } }
      };
    }
    if (command === "terminal send") {
      return { code: 0, json: { ok: true, result: { stage: "turn_started" } } };
    }
    if (command === "terminal wait") {
      waitDone = true;
      fs.writeFileSync(path.join(f.project, "HANDOFF.md"), FRESH_HANDOFF);
      return { code: 0, json: { ok: true, result: { status: "tui-idle" } } };
    }
    if (command === "agent launch") {
      return {
        code: 0,
        json: {
          ok: true,
          result: {
            launch: {
              outcome: { kind: "terminal", handle: terminalHandle },
              prompt: { outcome: "journaled" }
            }
          }
        }
      };
    }
    throw new Error("unexpected command " + command);
  };
  const result = await runOrcaHandoff({ ...f.request, modality: "terminal" }, { runOrcaCli, now: () => 123456 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.backend, "orca");
  assert.equal(result.threadId, "55555555-5555-4555-8555-555555555555");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "started");
  assert.equal(status.orcaModality, "terminal");
  const sendCalls = calls.filter(args => args[0] === "terminal" && args[1] === "send");
  assert.equal(sendCalls.length, 1, "终端催写只发送一次");
  const sendArgs = sendCalls[0];
  assert.equal(sendArgs[sendArgs.indexOf("--terminal") + 1], terminalHandle);
  assert.equal(sendArgs[sendArgs.indexOf("--text") + 1], HANDOFF_WRITE_MESSAGE);
  assert.ok(sendArgs.includes("--enter"));
  assert.equal(sendArgs[sendArgs.indexOf("--wait-submit") + 1], "30");
  const waitCalls = calls.filter(args => args[0] === "terminal" && args[1] === "wait");
  assert.equal(waitCalls.length, 1);
  assert.equal(waitCalls[0][waitCalls[0].indexOf("--for") + 1], "tui-idle");
  assert.equal(calls.some(args => args[0] === "agent" && args[1] === "send"), false, "终端模式不得误走聊天发送");
  const launchCalls = calls.filter(args => args[0] === "agent" && args[1] === "launch");
  assert.equal(launchCalls.length, 1);
  const launchArgs = launchCalls[0];
  assert.equal(launchArgs[launchArgs.indexOf("--surface") + 1], "terminal");
  assert.equal(launchArgs[launchArgs.indexOf("--worktree") + 1], `path:${f.project}`);
  assert.equal(launchArgs[launchArgs.indexOf("--prompt") + 1], HANDOFF_RESUME_MESSAGE);
});

test("Orca 默认模式（不传 nudgeFirst）：运行中先打断当前回合一次，再发送完整催写原文，校验 HANDOFF.md 后新建续接", async t => {
  const f = orcaFixture(t);
  const terminalHandle = "term_88888888-8888-4888-8888-888888888888";
  const calls = [];
  let interrupted = false;
  let nudgeSent = false;
  let handoffWritten = false;
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    const command = `${args[0]} ${args[1]}`;
    if (command === "agent show") {
      const state = handoffWritten ? "done" : (nudgeSent ? "working" : (interrupted ? "done" : "working"));
      return { code: 0, json: { ok: true, result: { places: [{ kind: "terminal", state, terminalHandle }] } } };
    }
    if (command === "terminal send") {
      if (args.includes("--interrupt")) {
        interrupted = true;
        return { code: 0, json: { ok: true, result: { stage: "interrupt_sent" } } };
      }
      assert.equal(nudgeSent, false, "催写只发一次");
      assert.ok(interrupted, "必须先打断正在运行的当前回合再发催写");
      nudgeSent = true;
      return { code: 0, json: { ok: true, result: { stage: "submitted" } } };
    }
    if (command === "terminal wait") {
      if (args.includes("tui-idle") && nudgeSent) {
        // 模拟原会话执行催写完成后覆盖写入 5 节 HANDOFF.md 并停下
        handoffWritten = true;
        fs.writeFileSync(path.join(f.project, "HANDOFF.md"), FRESH_HANDOFF);
        return { code: 0, json: { ok: true, result: { status: "tui-idle" } } };
      }
      return { code: 0, json: { ok: true, result: { status: "tui-idle" } } };
    }
    if (command === "agent launch") {
      return {
        code: 0,
        json: { ok: true, result: { launch: { outcome: { kind: "terminal", handle: "term_99999999-9999-4999-8999-999999999999" }, prompt: { outcome: "journaled" } } } }
      };
    }
    throw new Error("不应调用：" + command);
  };
  const raw = { ...f.request, modality: "terminal" };
  delete raw.nudgeFirst; // 不传 nudgeFirst，验证默认就是催写优先
  const result = await runOrcaHandoff(raw, { runOrcaCli });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.handoffMode, "nudged", "默认必须先走催写成功路径，而不是直接兜底");

  const sends = calls.filter(args => args[0] === "terminal" && args[1] === "send");
  assert.equal(sends.length, 2, "一次中断 + 一次催写");
  assert.ok(sends[0].includes("--interrupt") && !sends[0].includes("--text"), "先发中断停止旧回合，不发文字");
  assert.ok(sends[1].includes("--text") && !sends[1].includes("--interrupt"));
  const sentText = sends[1][sends[1].indexOf("--text") + 1];
  assert.ok(sentText.startsWith("当前会话已达到建议交接条件（85 轮 / 85 次调用预警线或 212.5K tokens 上下文阈值，满足任一即可）"), "催写原文完整发给 CLI");
  assert.ok(sentText.includes("1. **当前总目标与验收标准**") && sentText.includes("写完 `HANDOFF.md` 后请立即停下并告知我开新会话续接"));

  const launch = calls.find(args => args[0] === "agent" && args[1] === "launch");
  const launchPrompt = launch[launch.indexOf("--prompt") + 1];
  assert.equal(launchPrompt, f.request.prompt, "写好 HANDOFF.md 后新会话收到读 HANDOFF.md 续接指令");
  assert.equal(launch[launch.indexOf("--surface") + 1], "terminal");
});

test("Orca 显式指定 nudgeFirst:false：兜底已禁用，不打断原终端、不发送任何指令直接失败", async t => {
  const f = orcaFixture(t);
  const terminalHandle = "term_66666666-6666-4666-8666-666666666666";
  const calls = [];
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    throw new Error("不应调用：" + args.join(" "));
  };
  const result = await runOrcaHandoff({ ...f.request, nudgeFirst: false, modality: "terminal", totalCalls: 105 }, { runOrcaCli });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.threadId, "");
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  assert.match(result.error, /未打断原会话、未发送任何指令/);

  assert.equal(calls.length, 0, "没有任何可发送的指令时，不调用任何 Orca 命令、不发 --interrupt 打断原会话");
  assert.equal(fs.readdirSync(f.project).filter(name => name.startsWith("HANDOFF-FALLBACK-")).length, 0, "不再生成兜底上下文或提示词");
});

test("Orca 断点恢复时 HANDOFF.md 不合规：不打断原终端直接失败", async t => {
  const f = orcaFixture(t);
  fs.writeFileSync(path.join(f.project, "HANDOFF.md"), "# 当前总目标与验收标准\n只有一节的旧草稿。\n");
  const terminalHandle = "term_66666666-6666-4666-8666-666666666667";
  const calls = [];
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    return { code: 0, json: { ok: true, result: { places: [{ kind: "terminal", state: "working", terminalHandle }] } } };
  };
  const result = await runOrcaHandoff({ ...f.request, modality: "terminal", resumeFromExistingHandoff: true }, { runOrcaCli });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.error, /断点恢复时未找到合规的 HANDOFF\.md/);
  assert.match(result.error, /未打断原会话/);
  assert.equal(calls.length, 0, "HANDOFF 不合规时不调用 ensureOriginalTerminalStopped 发 --interrupt");
  assert.equal(result.nudgeSent, false);
});

test("Orca 终端催写按进展等待：持续有新请求时超过 180 秒也不误打断，写完 HANDOFF 后正常续接", async t => {
  const f = orcaFixture(t);
  const terminalHandle = "term_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let fakeNow = 1_700_000_000_000;
  let requestCount = 0;
  let nudgeSent = false;
  let handoffWritten = false;
  let waitCalls = 0;
  const calls = [];
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    const command = `${args[0]} ${args[1]}`;
    if (command === "agent show") {
      const state = !nudgeSent ? "done" : (handoffWritten ? "done" : "working");
      return { code: 0, json: { ok: true, result: { places: [{ kind: "terminal", state, terminalHandle }] } } };
    }
    if (command === "terminal send") {
      assert.equal(args.includes("--interrupt"), false, "有进展的催写不得被 --interrupt 打断");
      nudgeSent = true;
      return { code: 0, json: { ok: true, result: { stage: "submitted" } } };
    }
    if (command === "terminal wait") {
      waitCalls += 1;
      fakeNow += 40_000;
      requestCount += 1;
      if (requestCount >= 6 && !handoffWritten) {
        handoffWritten = true;
        fs.writeFileSync(path.join(f.project, "HANDOFF.md"), FRESH_HANDOFF);
      }
      return { code: 0, json: { ok: true, result: { status: "timed_out" } } };
    }
    if (command === "agent launch") {
      return { code: 0, json: { ok: true, result: { launch: { outcome: { kind: "terminal", handle: "term_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }, prompt: { outcome: "journaled" } } } } };
    }
    throw new Error("unexpected " + command);
  };
  const startNow = fakeNow;
  const result = await runOrcaHandoff({ ...f.request, modality: "terminal", totalCalls: 70, maxCalls: 100 }, {
    runOrcaCli,
    now: () => 123456,
    waitNow: () => fakeNow,
    waitSleep: async (ms) => { fakeNow += ms; },
    countSessionRequests: () => requestCount,
    nudgeMaxTurnMs: 180_000,
    nudgeMaxActiveMs: 480_000
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.nudgeSent, true);
  assert.equal(result.handoffMode, "nudged");
  assert.ok(fakeNow - startNow > 180_000, `催写等待应超过旧版 180 秒硬超时（实际 ${fakeNow - startNow}ms）`);
  assert.ok(waitCalls >= 7);
  const interruptCalls = calls.filter(args => args[0] === "terminal" && args[1] === "send" && args.includes("--interrupt"));
  assert.equal(interruptCalls.length, 0, "模型持续有进展时全程不得打断原会话");
  const sends = calls.filter(args => args[0] === "terminal" && args[1] === "send");
  assert.equal(sends.length, 1, "只发送一次催写原文");
  assert.ok(sends[0].includes("--text"));
  assert.equal(calls.some(args => args[0] === "agent" && args[1] === "launch"), true);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "started");
  assert.equal(status.nudgeSent, true);
});

test("Orca 终端催写长时间无任何进展（无新请求且 HANDOFF 未更新）仍会打断并如实失败", async t => {
  const f = orcaFixture(t);
  const terminalHandle = "term_cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  let fakeNow = 1_700_000_000_000;
  let nudgeSent = false;
  let interrupted = false;
  const calls = [];
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    const command = `${args[0]} ${args[1]}`;
    if (command === "agent show") {
      const state = interrupted ? "done" : (nudgeSent ? "working" : "done");
      return { code: 0, json: { ok: true, result: { places: [{ kind: "terminal", state, terminalHandle }] } } };
    }
    if (command === "terminal send") {
      if (args.includes("--interrupt")) { interrupted = true; return { code: 0, json: { ok: true, result: { stage: "interrupt_sent" } } }; }
      nudgeSent = true;
      return { code: 0, json: { ok: true, result: { stage: "submitted" } } };
    }
    if (command === "terminal wait") {
      fakeNow += 30_000;
      return { code: 0, json: { ok: true, result: { status: "timed_out" } } };
    }
    if (command === "agent launch") throw new Error("不应新建会话");
    throw new Error("unexpected " + command);
  };
  const startNow = fakeNow;
  const result = await runOrcaHandoff({ ...f.request, modality: "terminal", totalCalls: 70, maxCalls: 100 }, {
    runOrcaCli, now: () => 123456,
    waitNow: () => fakeNow, waitSleep: async (ms) => { fakeNow += ms; },
    countSessionRequests: () => 0,
    nudgeMaxTurnMs: 180_000, nudgeMaxActiveMs: 480_000
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.error, /长时间无进展/);
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  assert.equal(result.nudgeSent, true);
  assert.ok(fakeNow - startNow >= 180_000 && fakeNow - startNow < 480_000, "无进展应在 180 秒无进展阈值处收尾，而不是等满总上限");
  assert.equal(interrupted, true, "确认无进展卡死后才打断原终端");
  assert.equal(calls.some(args => args[0] === "agent" && args[1] === "launch"), false);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "failed");
  assert.equal(status.nudgeSent, true);
});

test("Orca 终端催写持续有进展也受 8 分钟总上限保护", async t => {
  const f = orcaFixture(t);
  const terminalHandle = "term_dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  let fakeNow = 1_700_000_000_000;
  let requestCount = 0;
  let nudgeSent = false;
  let interrupted = false;
  const calls = [];
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    const command = `${args[0]} ${args[1]}`;
    if (command === "agent show") {
      const state = interrupted ? "done" : (nudgeSent ? "working" : "done");
      return { code: 0, json: { ok: true, result: { places: [{ kind: "terminal", state, terminalHandle }] } } };
    }
    if (command === "terminal send") {
      if (args.includes("--interrupt")) { interrupted = true; return { code: 0, json: { ok: true, result: { stage: "interrupt_sent" } } }; }
      nudgeSent = true;
      return { code: 0, json: { ok: true, result: { stage: "submitted" } } };
    }
    if (command === "terminal wait") {
      fakeNow += 30_000;
      requestCount += 1;
      return { code: 0, json: { ok: true, result: { status: "timed_out" } } };
    }
    throw new Error("不应调用 " + command);
  };
  const startNow = fakeNow;
  const result = await runOrcaHandoff({ ...f.request, modality: "terminal", totalCalls: 70, maxCalls: 100 }, {
    runOrcaCli, now: () => 123456,
    waitNow: () => fakeNow, waitSleep: async (ms) => { fakeNow += ms; },
    countSessionRequests: () => requestCount,
    maxNudgeRequests: 100,
    nudgeMaxTurnMs: 180_000, nudgeMaxActiveMs: 300_000
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.error, /原会话催写超时/);
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  assert.ok(fakeNow - startNow >= 300_000);
  assert.equal(interrupted, true);
  assert.equal(calls.some(args => args[0] === "agent" && args[1] === "launch"), false);
});

test("催写请求预算：默认最多 12 次并按 100 次硬上限动态收紧", () => {
  assert.equal(computeMaxNudgeRequests(70, 100), 12);
  assert.equal(computeMaxNudgeRequests(85, 100), 12);
  assert.equal(computeMaxNudgeRequests(90, 100), 8);
  assert.equal(computeMaxNudgeRequests(95, 100), 3);
  assert.equal(computeMaxNudgeRequests(99, 100), 2);
  assert.equal(computeMaxNudgeRequests(70, 80), 8);
});

test("Orca 请求在启动前校验请求 ID 与 Orca 会话 ID", t => {
  const f = orcaFixture(t);
  assert.throws(() => normalizeOrcaHandoffRequest({ ...f.request, orcaSessionId: "bad" }), /Orca 原会话 ID 无效/);
  assert.throws(() => normalizeOrcaHandoffRequest({ ...f.request, oldThreadId: "bad" }), /原会话 ID 无效/);
  const normalized = normalizeOrcaHandoffRequest({ ...f.request, orcaTargetSurface: "chat" });
  assert.equal(normalized.orcaTargetSurface, "chat", "orcaTargetSurface 必须透传不被白名单丢弃");
  assert.equal(normalized.backend, "orca");
  assert.equal(normalized.orcaSessionId, f.orcaSessionId);
  assert.equal(normalized.modality, "chat");
  assert.equal(normalizeOrcaHandoffRequest({ ...f.request, modality: "terminal" }).modality, "terminal");
});


test("Orca 禁用兜底续接提示词：即使旧记录里有历代交接提示词，也不再拼兜底提示词新建聊天", async t => {
  const f = orcaFixture(t);
  const rolloutDir = path.join(f.codexHome, "sessions", "2027", "01", "01");
  const rolloutFile = path.join(rolloutDir, `rollout-2027-01-01T10-00-00-${OLD_THREAD_ID}.jsonl`);
  const extra = [
    JSON.stringify({ timestamp: "2027-01-01T10:3:00Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `请立即接手原会话未完成的任务。原会话已中断且无法继续执行催写（原因：测试）。\n1. 先完整阅读交接上下文摘要文件：${f.project}\\HANDOFF-FALLBACK-prev.md（交接上下文摘要文件）。` }] } }),
    JSON.stringify({ timestamp: "2027-01-01T10:4:00Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "$plan:plan 我感觉现在的rust端操作感觉很重，并不便捷，我应该怎么优化调节" }] } })
  ].join("\n");
  fs.appendFileSync(rolloutFile, "\n" + extra + "\n", "utf8");

  const terminalHandle = "term_77777777-7777-4777-8777-777777777777";
  const calls = [];
  const runOrcaCli = async (_exe, args) => {
    calls.push(args);
    if (args[0] === "agent" && args[1] === "show") {
      return { code: 0, json: { ok: true, result: { places: [{ kind: "terminal", state: "working", terminalHandle }] } } };
    }
    if (args[0] === "terminal" && args[1] === "send") {
      return { code: 0, json: { ok: true, result: { stage: "interrupt_sent" } } };
    }
    if (args[0] === "agent" && args[1] === "launch") {
      return {
        code: 0,
        json: { ok: true, result: { launch: { outcome: { kind: "structured", handle: `orca_session_id:${NEW_THREAD_ID}` }, prompt: { outcome: "journaled" } } } }
      };
    }
    throw new Error("不应调用：" + args.join(" "));
  };
  const result = await runOrcaHandoff(
    { ...f.request, nudgeFirst: false, modality: "terminal", orcaTargetSurface: "chat", totalCalls: 61 },
    { runOrcaCli }
  );
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.threadId, "");
  assert.match(result.error, /已禁用插件兜底续接提示词/);
  assert.equal(calls.some(args => args[0] === "agent" && args[1] === "launch"), false, "不得新建聊天或注入兜底提示词");
  assert.equal(fs.readdirSync(f.project).filter(name => name.startsWith("HANDOFF-FALLBACK-")).length, 0, "不得再生成兜底上下文/提示词");
});

test("续接会话命名：只把真正有区分度的原会话标题带过去，脏标点的 HANDOFF 模板句走兜底名字", () => {
  assert.equal(continuationThreadNameFromTitle("登录页重写与回调修复"), "登录页重写与回调修复");
  assert.equal(continuationThreadNameFromTitle("：`阅读 HANDOFF.md 继续执行`  "), "");
  assert.equal(continuationThreadNameFromTitle("阅读 HANDOFF.md 继续执行"), "");
  assert.equal(continuationThreadNameFromTitle("未命名会话"), "");
  assert.equal(continuationThreadNameFromTitle("当前会话已达到建议交接条件（85 轮 / 85 次调用预警线或 212.5K tokens 上下文阈值，满足任一即可）"), "");
  assert.equal(continuationThreadNameFromTitle(""), "");
  const fallback = buildContinuationThreadName(OLD_THREAD_ID, "F:\\Noval\\");
  assert.match(fallback, /^续接·Noval·\d{2}:\d{2}·接1111$/);
});

test("工作进程在启动前检测到终止标记时以 canceled 结束，不催写也不新建会话", async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(path.dirname(f.statusFile), "cancel.flag"), JSON.stringify({ at: Date.now() }), "utf8");
  let spawned = 0;
  let stopped = 0;
  const deps = makeNudgeDeps(f, "write-handoff", {
    spawnImpl: (...args) => { spawned += 1; return f.spawnImpl(...args); },
    stopDesktopThread: async () => { stopped += 1; return { stopped: true, lastState: "idle" }; },
    nudgeViaDesktopUi: async () => { throw new Error("终止后不应再发送催写"); }
  });
  const result = await runDesktopHandoff(f.request, deps);
  assert.equal(result.ok, false);
  assert.equal(result.canceled, true);
  assert.equal(result.threadId, "");
  assert.equal(spawned, 0);
  assert.equal(stopped, 0);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "canceled");
  assert.equal(status.canceled, true);
  assert.equal(status.threadCreated, false);
});

test("催写发送后检测到终止标记会先停住原会话，再以 canceled 结束且不创建新会话", async t => {
  const f = fixture(t);
  const cancelFile = path.join(path.dirname(f.statusFile), "cancel.flag");
  let spawned = 0;
  let stopped = 0;
  const deps = makeNudgeDeps(f, "write-handoff", {
    spawnImpl: (...args) => { spawned += 1; return f.spawnImpl(...args); },
    stopDesktopThread: async () => { stopped += 1; return { stopped: true, lastState: "idle" }; },
    nudgeViaDesktopUi: async () => {
      fs.writeFileSync(cancelFile, JSON.stringify({ at: Date.now() }), "utf8");
      return { ok: true, method: "mock-desktop-uia-input" };
    }
  });
  const result = await runDesktopHandoff(f.request, deps);
  assert.equal(result.ok, false);
  assert.equal(result.canceled, true);
  assert.equal(result.threadId, "");
  assert.equal(spawned, 0, "终止后不得启动 app-server 或创建新会话");
  assert.ok(stopped >= 2, "应停住原会话（初始停止 + 取消时停止）");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "canceled");
  assert.equal(status.threadId, "");
});

async function writeDesktopStateSqlite(home, rows) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, ".codex-global-state.sqlite"));
  try {
    db.exec("CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key))");
    const insert = db.prepare("INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)");
    for (const row of rows) insert.run("global", row.key, JSON.stringify(row.value));
  } finally {
    db.close();
  }
}

test("桌面项目归属解析：旧版 legacy 项目 ID 映射到 app-server projectId，且只认原会话自己的归属", () => {
  const assignments = { [OLD_THREAD_ID]: { projectKind: "local", projectId: "legacy-project-1" } };
  const legacyMap = { "local:C:\\Users\\tester\\.codex": { "legacy-project-1": "app-project-target" } };
  assert.equal(resolveDesktopProjectAssignment(OLD_THREAD_ID, assignments, legacyMap), "app-project-target");
  assert.equal(resolveDesktopProjectAssignment("33333333-3333-4333-8333-333333333333", assignments, legacyMap), "");
  assert.equal(resolveDesktopProjectAssignment(OLD_THREAD_ID, { [OLD_THREAD_ID]: { projectId: "app-project-direct" } }, legacyMap), "app-project-direct");
});

test("自动交接项目继承：从桌面状态 SQLite 读取原会话归属并映射到 app-server 项目，解决同根目录多项目落到默认项目", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-desktop-state-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  await writeDesktopStateSqlite(home, [
    { key: "thread-project-assignments", value: { [OLD_THREAD_ID]: { projectKind: "local", projectId: "legacy-novel" } } },
    { key: "app-server-project-id-by-legacy-project-id-by-host", value: { "local:C:\\Users\\tester\\.codex": { "legacy-novel": "project-novel" } } }
  ]);
  // 旧 JSON 故意放一份过时的空归属，确认优先读取桌面正在使用的 SQLite 状态
  fs.writeFileSync(path.join(home, ".codex-global-state.json"), JSON.stringify({ "thread-project-assignments": {} }), "utf8");
  assert.equal(await readDesktopThreadProjectId(OLD_THREAD_ID, home), "project-novel");

  const project = path.join(home, "Noval");
  const calls = [];
  const fakeClient = {
    request: async (method, params) => {
      calls.push(method + ":" + JSON.stringify(params || {}));
      if (method === "project/list") {
        return { data: [
          { id: "project-other-1", roots: [{ path: project }] },
          { id: "project-other-2", roots: [{ path: project }] },
          { id: "project-novel", roots: [{ path: project }] },
          { id: "project-other-3", roots: [{ path: project }] },
          { id: "project-other-4", roots: [{ path: project }] }
        ] };
      }
      if (method === "thread/read") return { thread: { id: OLD_THREAD_ID, projectId: null } };
      throw new Error("unexpected " + method);
    }
  };
  const projectId = await matchingProjectId(fakeClient, project, OLD_THREAD_ID, { codexHome: home });
  assert.equal(projectId, "project-novel", "必须沿用原会话在桌面端所属项目，不能因为没有唯一同根匹配就留空");
  assert.ok(calls.some(call => call.startsWith("project/list")), "仍需校验目标项目在 app-server 项目列表中存在");

  // 没有归属记录且同根目录有多个项目时，不能擅自挑选第一个项目
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-desktop-state-empty-"));
  t.after(() => fs.rmSync(home2, { recursive: true, force: true }));
  const fallback = await matchingProjectId(fakeClient, project, OLD_THREAD_ID, { codexHome: home2 });
  assert.equal(fallback, "");
});

test("桌面项目归属解析：同时保留桌面本地 legacy ID 与 app-server projectId，支持正向/反向映射", () => {
  const assignments = { [OLD_THREAD_ID]: { projectKind: "local", projectId: "legacy-project-1" } };
  const legacyMap = { "local:C:\\Users\\tester\\.codex": { "legacy-project-1": "app-project-target" } };
  assert.deepEqual(resolveDesktopProjectAssignmentInfo(OLD_THREAD_ID, assignments, legacyMap), {
    legacyProjectId: "legacy-project-1", serverProjectId: "app-project-target"
  });
  // 少数版本归属里直接写 app-server projectId 时，反查回桌面侧边栏用的 legacy ID
  assert.deepEqual(resolveDesktopProjectAssignmentInfo("t2", { t2: { projectId: "app-project-target" } }, legacyMap), {
    legacyProjectId: "legacy-project-1", serverProjectId: "app-project-target"
  });
  assert.deepEqual(resolveDesktopProjectAssignmentInfo("missing", assignments, legacyMap), { legacyProjectId: "", serverProjectId: "" });
});

test("桌面交接写回本地项目归属：新会话加入原会话所在项目并移出未分组，保留其它会话归属", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-desktop-assign-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const otherThread = "44444444-4444-4444-8444-444444444444";
  const newThread = "55555555-5555-4555-8555-555555555555";
  await writeDesktopStateSqlite(home, [
    { key: "thread-project-assignments", value: {
      [OLD_THREAD_ID]: { projectKind: "local", projectId: "legacy-novel" },
      [otherThread]: { projectKind: "local", projectId: "legacy-other" }
    } },
    { key: "app-server-project-id-by-legacy-project-id-by-host", value: { "local:C:\\Users\\tester\\.codex": { "legacy-novel": "project-novel", "legacy-other": "project-other" } } },
    { key: "thread-project-membership-host-ids", value: { [OLD_THREAD_ID]: "local" } },
    { key: "projectless-thread-ids", value: [newThread, otherThread] }
  ]);
  assert.deepEqual(await readDesktopThreadProject(OLD_THREAD_ID, home), { legacyProjectId: "legacy-novel", serverProjectId: "project-novel" });
  assert.equal(await resolveDesktopLegacyProjectId(OLD_THREAD_ID, "project-novel", home), "legacy-novel");
  // 原会话没有归属记录时，也可靠 legacy→app-server 映射反查出目标项目对应的本地 ID
  assert.equal(await resolveDesktopLegacyProjectId("66666666-6666-4666-8666-666666666666", "project-other", home), "legacy-other");

  assert.equal(await writeDesktopThreadProjectAssignment(newThread, "legacy-novel", home), true);
  assert.deepEqual(await readDesktopThreadProject(newThread, home), { legacyProjectId: "legacy-novel", serverProjectId: "project-novel" });

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, ".codex-global-state.sqlite"), { readOnly: true });
  try {
    const rows = Object.fromEntries(db.prepare("SELECT key, value FROM settings WHERE scope = 'global'").all().map(r => [r.key, JSON.parse(r.value)]));
    assert.deepEqual(rows["thread-project-assignments"][newThread], { projectKind: "local", projectId: "legacy-novel" });
    assert.deepEqual(rows["thread-project-assignments"][otherThread], { projectKind: "local", projectId: "legacy-other" }, "不能覆盖其它会话的项目归属");
    assert.equal(rows["thread-project-membership-host-ids"][newThread], "local");
    assert.deepEqual(rows["projectless-thread-ids"], [otherThread], "只把新会话移出未分组，其它会话保持原样");
  } finally { db.close(); }
});

test("桌面交接：外部 app-server 新建会话后同步写回桌面端本地项目归属（同目录多项目时落在原会话所在项目）", async t => {
  const f = fixture(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-desktop-handoff-assign-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  await writeDesktopStateSqlite(home, [
    { key: "thread-project-assignments", value: { [OLD_THREAD_ID]: { projectKind: "local", projectId: "legacy-novel" } } },
    { key: "app-server-project-id-by-legacy-project-id-by-host", value: { "local:C:\\Users\\tester\\.codex": { "legacy-novel": "project-1" } } },
    { key: "thread-project-membership-host-ids", value: {} },
    { key: "projectless-thread-ids", value: [] }
  ]);
  const result = await runDesktopHandoff(f.request, makeNudgeDeps(f, "write-handoff", {
    codexHome: home,
    resolveDesktopLegacyId: resolveDesktopLegacyProjectId,
    writeDesktopProjectAssignment: writeDesktopThreadProjectAssignment
  }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.threadId, NEW_THREAD_ID);
  assert.equal(result.desktopProjectAssigned, true, "必须把 app-server projectId 对应的桌面本地项目归属写进新会话");
  assert.deepEqual(await readDesktopThreadProject(NEW_THREAD_ID, home), { legacyProjectId: "legacy-novel", serverProjectId: "project-1" });
});
