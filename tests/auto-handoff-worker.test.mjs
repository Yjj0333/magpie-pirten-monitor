import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { runDesktopHandoff, normalizeDesktopHandoffRequest } from "../src/auto-handoff-worker.mjs";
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
      send({ jsonrpc: "2.0", id: message.id, result: { threadId: "${OLD_THREAD_ID}" } });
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
    openDesktop: true
  };
  const spawnImpl = (_file, _args, options) => spawn(process.execPath,
    [fakeServer, requestLog, project, scenario, FRESH_HANDOFF], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
      cwd: options.cwd || process.cwd()
    });
  return { root, project, request, requestLog, statusFile, spawnImpl };
}

test("两段式桌面交接：先向原会话催写 HANDOFF，校验新文件后再创建新会话续接", async t => {
  const f = fixture(t);
  let opened = "";
  const result = await runDesktopHandoff(f.request, {
    spawnImpl: f.spawnImpl,
    openThread: id => { opened = id; return true; },
    now: () => 123456
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.oldThreadId, OLD_THREAD_ID);
  assert.equal(result.threadId, NEW_THREAD_ID);
  assert.equal(opened, NEW_THREAD_ID);
  const requests = JSON.parse(fs.readFileSync(f.requestLog, "utf8"));
  assert.deepEqual(requests.map(item => item.method),
    ["initialize", "thread/resume", "turn/start", "project/list", "thread/start", "turn/start"]);
  const resume = requests[1].params;
  assert.equal(resume.threadId, OLD_THREAD_ID);
  assert.equal(resume.cwd, f.project);
  assert.equal(resume.model, "pirten/gpt-6.3-astra");
  assert.equal(resume.modelProvider, "magpie");
  assert.equal(resume.sandbox, "danger-full-access");
  assert.equal(resume.approvalPolicy, "never");
  const nudgeTurn = requests[2].params;
  assert.equal(nudgeTurn.threadId, OLD_THREAD_ID);
  assert.equal(nudgeTurn.effort, "ultra");
  assert.equal(nudgeTurn.input[0].text, HANDOFF_WRITE_MESSAGE);
  assert.match(nudgeTurn.input[0].text, /写完 `HANDOFF\.md` 后请立即停下/);
  const thread = requests[4].params;
  assert.equal(thread.cwd, f.project);
  assert.equal(thread.projectId, "project-1");
  assert.equal(thread.model, "pirten/gpt-6.3-astra");
  assert.equal(thread.modelProvider, "magpie");
  assert.equal(thread.sandbox, "danger-full-access");
  assert.equal(thread.approvalPolicy, "never");
  const resumeTurn = requests[5].params;
  assert.equal(resumeTurn.threadId, NEW_THREAD_ID);
  assert.equal(resumeTurn.effort, "ultra");
  assert.equal(resumeTurn.input[0].text, HANDOFF_RESUME_MESSAGE);
  assert.equal(JSON.stringify(requests).includes("max_output_tokens"), false);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "completed");
  assert.equal(status.threadCreated, true);
  assert.equal(status.oldThreadId, OLD_THREAD_ID);
  assert.equal(status.threadId, NEW_THREAD_ID);
});

test("催写后 HANDOFF.md 未变化时不会创建新会话", async t => {
  const f = fixture(t, "no-change");
  let openCalls = 0;
  const result = await runDesktopHandoff(f.request, { spawnImpl: f.spawnImpl, openThread: () => { openCalls += 1; return true; } });
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, false);
  assert.equal(result.threadId, "");
  assert.equal(openCalls, 0);
  const methods = JSON.parse(fs.readFileSync(f.requestLog, "utf8")).map(item => item.method);
  assert.deepEqual(methods, ["initialize", "thread/resume", "turn/start"], "不得进入新建会话阶段");
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "failed");
  assert.match(status.error, /没有更新/);
});

test("催写后的 HANDOFF.md 缺少小节或含密钥时不会创建新会话", async t => {
  for (const [scenario, expected] of [["missing-sections", /缺少 4 个必需小节/], ["secret", /敏感凭据/]]) {
    const f = fixture(t, scenario);
    const result = await runDesktopHandoff(f.request, { spawnImpl: f.spawnImpl, openThread: () => true });
    assert.equal(result.ok, false);
    assert.equal(result.threadId, "");
    assert.match(result.error, expected);
    const methods = JSON.parse(fs.readFileSync(f.requestLog, "utf8")).map(item => item.method);
    assert.equal(methods.includes("thread/start"), false);
  }
});

test("原会话催写失败或未正常完成时不会创建新会话", async t => {
  for (const scenario of ["fail-nudge", "interrupted"]) {
    const f = fixture(t, scenario);
    const result = await runDesktopHandoff(f.request, { spawnImpl: f.spawnImpl, openThread: () => true });
    assert.equal(result.ok, false, scenario);
    assert.equal(result.threadId, "", scenario);
    const methods = JSON.parse(fs.readFileSync(f.requestLog, "utf8")).map(item => item.method);
    assert.equal(methods.includes("thread/start"), false, scenario);
  }
});

test("新线程创建后首条续接任务失败会标记不确定，绝不伪装成可安全重试", async t => {
  const f = fixture(t, "fail-resume");
  let openCalls = 0;
  const result = await runDesktopHandoff(f.request, { spawnImpl: f.spawnImpl, openThread: () => { openCalls += 1; return true; } });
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
