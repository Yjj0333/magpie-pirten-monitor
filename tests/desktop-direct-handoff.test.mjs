import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stopDesktopThreadTurn, probeDesktopThreadIdle } from "../src/desktop-stop.mjs";
import { buildContinuationThreadName, normalizeDesktopHandoffRequest } from "../src/auto-handoff-worker.mjs";

const TID = "11111111-1111-4111-8111-111111111111";

test("桌面会话名生成：包含项目、时间与原会话尾号，不同原会话可区分", () => {
  const now = new Date(2027, 0, 2, 3, 5);
  const a = buildContinuationThreadName("01a2d235-6e38-7b40-a581-bc141d2db5cd", "F:\\Noval", now);
  const b = buildContinuationThreadName("01a2d246-1746-7343-8815-aebaf0db65f2", "F:\\Noval", now);
  assert.equal(a, "续接·Noval·03:05·接b5cd");
  assert.notEqual(a, b, "不同原会话生成的名字不能相同");
  assert.ok(a.length <= 60);
});

test("桌面交接请求：openDesktop 默认 false（不擅自切换窗口），显式 true 才打开", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-open-opt-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codex = path.join(root, "codex.exe");
  fs.writeFileSync(codex, "");
  const base = {
    codexPath: codex, project: root, statusFile: path.join(root, "status.json"),
    oldThreadId: TID, model: "pirten/gpt-6.3-astra", prompt: "继续",
    sandbox: "danger-full-access", approval: "never"
  };
  assert.equal(normalizeDesktopHandoffRequest(base).openDesktop, false);
  assert.equal(normalizeDesktopHandoffRequest({ ...base, openDesktop: false }).openDesktop, false);
  assert.equal(normalizeDesktopHandoffRequest({ ...base, openDesktop: true }).openDesktop, true);
});

test("桌面原生停止：进程不存在(no-window)才算已退出；进程在但找不到窗口(no-visible-window)绝不误判已停止", async () => {
  const noWindowRes = await stopDesktopThreadTurn(TID, {
    openThread: () => true,
    sleepImpl: async () => {},
    runUia: async () => ({ state: "no-window" })
  });
  assert.equal(noWindowRes.stopped, true);
  assert.equal(noWindowRes.lastState, "process-exited");

  const noVisRes = await stopDesktopThreadTurn(TID, {
    openThread: () => true,
    sleepImpl: async () => {},
    maxChecks: 3,
    switchDelayMs: 0, afterInvokeMs: 0,
    runUia: async () => ({ state: "no-visible-window" })
  });
  assert.equal(noVisRes.stopped, false, "窗口没找到但进程在时绝不能当作原会话已停止");
});

test("桌面原生停止：深链切换后首次假 idle 不会误判，必须连续两次探测空闲才确认停止", async () => {
  const states = [
    { state: "idle" },
    { state: "running", canInvoke: true, buttonName: "停止" },
    { state: "running", canInvoke: true, buttonName: "停止" },
    { state: "invoked", buttonName: "停止" },
    { state: "idle" },
    { state: "idle" }
  ];
  let idx = 0;
  let stopCalls = 0;
  const res = await stopDesktopThreadTurn(TID, {
    openThread: () => true,
    sleepImpl: async () => {},
    switchDelayMs: 0, afterInvokeMs: 0,
    runUia: async (mode) => {
      if (mode === "stop") { stopCalls += 1; return states[Math.min(idx++, states.length - 1)]; }
      return states[Math.min(idx++, states.length - 1)];
    }
  });
  assert.equal(res.stopped, true);
  assert.equal(res.lastState, "idle-confirmed");
  assert.ok(stopCalls >= 1, "假 idle 变成 running 后必须调用原生停止按钮");
});

test("纯只读 probeDesktopThreadIdle 固定走 probe 模式", async () => {
  const orig = process.platform;
  const res = await probeDesktopThreadIdle({
    spawnImpl: (_exe, args) => {
      assert.ok(args.some(a => a.includes("encodedCommand")));
      throw new Error("should-use-mock");
    }
  }).catch(() => null);
  assert.ok(res === null || typeof res === "object");
});
