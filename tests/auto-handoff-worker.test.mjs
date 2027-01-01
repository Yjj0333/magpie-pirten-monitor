import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { runDesktopHandoff, normalizeDesktopHandoffRequest } from "../src/auto-handoff-worker.mjs";

const THREAD_ID = "123e4567-e89b-42d3-a456-426614174000";
const FAKE_SERVER = String.raw`
import fs from "node:fs";
let buffer = "";
const logFile = process.argv[2];
const project = process.argv[3];
const failTurn = process.argv[4] === "fail-turn";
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
    } else if (message.method === "project/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { data: [
        { id: "project-1", roots: [{ path: project }] },
        { id: "project-2", roots: [{ path: "Z:\\\\other" }] }
      ], nextCursor: null } });
    } else if (message.method === "thread/start") {
      send({ jsonrpc: "2.0", id: message.id, result: { thread: { id: "${THREAD_ID}" } } });
    } else if (message.method === "turn/start") {
      if (failTurn) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "synthetic turn failure" } });
      } else {
        send({ jsonrpc: "2.0", id: message.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
        setTimeout(() => send({ jsonrpc: "2.0", method: "turn/completed", params: {
          threadId: "${THREAD_ID}", turn: { id: "turn-1", status: "completed" }
        } }), 20);
      }
    }
  }
});
`;

function fixture(t, failTurn = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-app-server-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const fakeServer = path.join(root, "fake-server.mjs");
  const requestLog = path.join(root, "requests.json");
  const statusFile = path.join(root, "status.json");
  fs.writeFileSync(fakeServer, FAKE_SERVER);
  const request = {
    codexPath: process.execPath,
    project,
    statusFile,
    model: "pirten/gpt-6.3-astra",
    modelProvider: "magpie",
    sandbox: "danger-full-access",
    approval: "never",
    effort: "ultra",
    prompt: "阅读 HANDOFF.md 继续执行",
    openDesktop: true
  };
  const spawnImpl = (_file, _args, options) => spawn(process.execPath,
    [fakeServer, requestLog, project, failTurn ? "fail-turn" : ""], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
      cwd: options.cwd || process.cwd()
    });
  return { root, project, request, requestLog, statusFile, spawnImpl };
}

test("app-server 后端创建线程、发送首条任务并等待完成，权限与项目完整继承", async t => {
  const f = fixture(t);
  let opened = "";
  const result = await runDesktopHandoff(f.request, {
    spawnImpl: f.spawnImpl,
    openThread: id => { opened = id; return true; },
    now: () => 123456
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.threadId, THREAD_ID);
  assert.equal(opened, THREAD_ID);
  const requests = JSON.parse(fs.readFileSync(f.requestLog, "utf8"));
  assert.deepEqual(requests.map(item => item.method), ["initialize", "project/list", "thread/start", "turn/start"]);
  const thread = requests[2].params;
  assert.equal(thread.cwd, f.project);
  assert.equal(thread.projectId, "project-1");
  assert.equal(thread.model, "pirten/gpt-6.3-astra");
  assert.equal(thread.modelProvider, "magpie");
  assert.equal(thread.sandbox, "danger-full-access");
  assert.equal(thread.approvalPolicy, "never");
  const turn = requests[3].params;
  assert.equal(turn.threadId, THREAD_ID);
  assert.equal(turn.effort, "ultra");
  assert.equal(turn.input[0].text, "阅读 HANDOFF.md 继续执行");
  assert.equal(JSON.stringify(turn).includes("max_output_tokens"), false);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "completed");
  assert.equal(status.threadCreated, true);
});

test("线程已创建后首条任务失败会标记不确定，绝不伪装成可安全重试", async t => {
  const f = fixture(t, true);
  let openCalls = 0;
  const result = await runDesktopHandoff(f.request, {
    spawnImpl: f.spawnImpl,
    openThread: () => { openCalls += 1; return true; }
  });
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, true);
  assert.equal(result.threadId, THREAD_ID);
  assert.equal(openCalls, 0);
  const status = JSON.parse(fs.readFileSync(f.statusFile, "utf8"));
  assert.equal(status.status, "uncertain");
  assert.equal(status.threadCreated, true);
  assert.match(status.error, /synthetic turn failure/);
});

test("需要人工审批的请求在启动任何进程前拒绝", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-app-server-validation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => normalizeDesktopHandoffRequest({
    codexPath: process.execPath,
    project: root,
    statusFile: path.join(root, "status.json"),
    model: "pirten/gpt-6.3-astra",
    sandbox: "workspace-write",
    approval: "on-request",
    prompt: "阅读 HANDOFF.md 继续执行"
  }), /interactive-approval-requires-terminal/);
});
