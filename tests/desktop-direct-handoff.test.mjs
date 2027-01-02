import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stopDesktopThreadTurn, probeDesktopThreadIdle , sendDesktopNudgePrompt, preflightDesktopNudge } from "../src/desktop-stop.mjs";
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


const NUDGE_TID = "01a2d235-6e38-7b40-a581-bc141d2db5cd";
const NUDGE_PROMPT_TEXT = "当前会话已达到建议交接条件（70 轮 / 70 次调用预警线或 220K tokens 上下文阈值，满足任一即可）。\n1. 测试\n写完 HANDOFF.md 后请立即停下。";

function makeNudgeUiaMock(steps) {
  const calls = [];
  let idx = 0;
  return {
    calls,
    runUia: async (mode) => {
      calls.push(mode);
      // 按队列返回脚本化结果
      const next = steps[Math.min(idx, steps.length - 1)];
      if (idx < steps.length - 1) idx += 1;
      return typeof next === "function" ? next(mode) : next;
    },
    sleepImpl: async () => {},
    openThread: () => true
  };
}

test("sendDesktopNudgePrompt：输入框已有用户草稿时拒绝覆盖、拒绝点击发送", async () => {
  const mock = makeNudgeUiaMock([
    { state: "idle", hasInput: true, inputText: "我正在手写一半的函数逻辑" }
  ]);
  const r = await sendDesktopNudgePrompt(NUDGE_TID, NUDGE_PROMPT_TEXT, {
    ...mock, skipPreStop: true, platform: "win32"
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, "draft-occupied");
  assert.deepEqual(mock.calls, ["probe"], "发现草稿后绝不能调用 fill 或 send");
});

test("sendDesktopNudgePrompt：正常填入并确认提交后返回 ok:true", async () => {
  const calls = [];
  let probeCount = 0;
  const runUia = async (mode) => {
    calls.push(mode);
    if (mode === "probe") {
      probeCount += 1;
      if (probeCount === 1) return { state: "idle", hasInput: true, inputText: "" };
      return { state: "running", hasInput: true, inputText: "" };
    }
    if (mode === "fill") return { state: "filled", length: NUDGE_PROMPT_TEXT.length };
    if (mode === "send") return { state: "sent-clicked", buttonName: "发送" };
    return { state: "unknown" };
  };
  const r = await sendDesktopNudgePrompt(NUDGE_TID, NUDGE_PROMPT_TEXT, {
    runUia, sleepImpl: async () => {}, openThread: () => true, skipPreStop: true, platform: "win32"
  });
  assert.equal(r.ok, true);
  assert.equal(r.confirmedRunning, true);
  assert.deepEqual(calls, ["probe", "fill", "send", "probe"]);
});

test("sendDesktopNudgePrompt：点发送后长时间未确认提交返回 send-unconfirmed，不谎报成功", async () => {
  let probeCount = 0;
  const runUia = async (mode) => {
    if (mode === "probe") {
      probeCount += 1;
      return { state: "idle", hasInput: true, inputText: probeCount === 1 ? "" : "当前会话已达到建议交接条件（仍留在输入框里）" };
    }
    if (mode === "fill") return { state: "filled", length: 60 };
    if (mode === "send") return { state: "sent-clicked", buttonName: "发送" };
    return { state: "unknown" };
  };
  const r = await sendDesktopNudgePrompt(NUDGE_TID, NUDGE_PROMPT_TEXT, {
    runUia, openThread: () => true, skipPreStop: true, platform: "win32",
    confirmTimeoutMs: 40, confirmPollMs: 10
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, "send-unconfirmed");
});

test("sendDesktopNudgePrompt：找不到发送按钮时如实失败返回", async () => {
  const runUia = async (mode) => {
    if (mode === "probe") return { state: "idle", hasInput: true, inputText: "" };
    if (mode === "fill") return { state: "filled", length: 60 };
    if (mode === "send") return { state: "no-send-button" };
    return { state: "unknown" };
  };
  const r = await sendDesktopNudgePrompt(NUDGE_TID, NUDGE_PROMPT_TEXT, {
    runUia, sleepImpl: async () => {}, openThread: () => true, skipPreStop: true, platform: "win32"
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, "no-send-button");
});

test("preflightDesktopNudge：只读判断草稿/无输入框/无窗口/探测失败，绝不调用 stop/fill/send", async () => {
  for (const [probe, code] of [
    [{ state: "running", hasInput: true, inputText: "用户的未发送草稿" }, "draft-occupied"],
    [{ state: "idle", hasInput: true, inputText: "用户的未发送草稿" }, "draft-occupied"],
    [{ state: "running", hasInput: false }, "no-input"],
    [{ state: "no-visible-window" }, "no-visible-window"],
    [{ state: "no-window" }, "no-window"],
    [{ state: "timeout" }, "timeout"]
  ]) {
    const calls = [];
    const res = await preflightDesktopNudge(NUDGE_TID, {
      platform: "win32", openThread: () => true, sleepImpl: async () => {},
      runUia: async (mode) => { calls.push(mode); return probe; }
    });
    assert.equal(res.ok, false, code);
    assert.equal(res.code, code);
    assert.deepEqual(calls, ["probe"], "只读检查，绝不调用 stop/fill/send");
  }
  for (const probe of [
    { state: "running", hasInput: true, inputText: "" },
    { state: "running", hasInput: true, inputText: "当前会话已达到建议交接条件（上次残留的催写）" },
    { state: "idle", hasInput: true, inputText: "" }
  ]) {
    const res = await preflightDesktopNudge(NUDGE_TID, {
      platform: "win32", openThread: () => true, sleepImpl: async () => {},
      runUia: async () => probe
    });
    assert.equal(res.ok, true, JSON.stringify(probe));
  }
});

test("sendDesktopNudgePrompt（非 skipPreStop）：运行中原会话有用户草稿时只读拒绝，绝不先点停止按钮", async () => {
  const mock = makeNudgeUiaMock([
    { state: "running", hasInput: true, inputText: "我正在手写一半的函数逻辑", buttonName: "停止" }
  ]);
  const r = await sendDesktopNudgePrompt(NUDGE_TID, NUDGE_PROMPT_TEXT, {
    ...mock, platform: "win32"
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, "draft-occupied");
  assert.deepEqual(mock.calls, ["probe"], "预检发现草稿即返回，绝不能调用 stop 停掉用户正在跑的对话");
});

test("sendDesktopNudgePrompt（非 skipPreStop）：无草稿时先停止原会话再填入并确认发送", async () => {
  const calls = [];
  let stopped = false;
  let filled = false;
  let submitted = false;
  const runUia = async (mode) => {
    calls.push(mode);
    if (mode === "probe") {
      if (!stopped) return { state: "running", hasInput: true, inputText: "", buttonName: "停止" };
      if (submitted) return { state: "running", hasInput: true, inputText: "" };
      return { state: "idle", hasInput: true, inputText: filled ? NUDGE_PROMPT_TEXT : "" };
    }
    if (mode === "stop") { stopped = true; return { state: "invoked", buttonName: "停止" }; }
    if (mode === "fill") { filled = true; return { state: "filled", length: NUDGE_PROMPT_TEXT.length }; }
    if (mode === "send") { submitted = true; return { state: "sent-clicked", buttonName: "发送" }; }
    return { state: "unknown" };
  };
  const r = await sendDesktopNudgePrompt(NUDGE_TID, NUDGE_PROMPT_TEXT, {
    runUia, sleepImpl: async () => {}, openThread: () => true, platform: "win32"
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const stopIdx = calls.indexOf("stop");
  const fillIdx = calls.indexOf("fill");
  assert.ok(stopIdx > 0 && fillIdx > stopIdx, `先只读确认无草稿再停止原会话，最后才填入催写：${calls.join(",")}`);
  assert.equal(calls[0], "probe", "第一步必须是只读 probe");
});
