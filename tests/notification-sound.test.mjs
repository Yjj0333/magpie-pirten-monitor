import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";
import {
  dispatchDesktopNotifications,
  resetNotificationCooldowns,
  buildWindowsNotifyPowerShell
} from "../src/notifier.mjs";
import { createInitialState, normalizeOptions, buildDashboardViewModel } from "../src/analyzer.mjs";

const ctx = { session: "sess_notify", provider: "pirten", model: "pirten/gpt-6.3-astra" };
const body = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "继续处理当前任务" }] };
// 18.5 万输入 tokens：超过 18 万预警线、但没到 20 万危险线，只触发一条 HANDOFF_WARN
const reply = {
  output: [{ type: "message", role: "assistant", content: "已处理" }],
  usage: { input_tokens: 185_000, output_tokens: 120 }
};

test("提示音选项：默认开启，可显式关闭，并进入前端视图模型", () => {
  assert.equal(normalizeOptions({}).notificationSound, true);
  assert.equal(normalizeOptions({ notificationSound: false }).notificationSound, false);
  assert.equal(normalizeOptions({ notificationSound: "off" }).notificationSound, true);

  const vm = buildDashboardViewModel(createInitialState(1000), {}, 1000);
  assert.equal(vm.options.notificationSound, true);

  const sharedUi = fs.readFileSync(new URL("../ui/shared-ui.js", import.meta.url), "utf8");
  assert.match(sharedUi, /notificationSound:\s*true/);
});

test("通知器：自定义通道照常派发，关闭提示音不影响派发，同 key 冷却去重", () => {
  resetNotificationCooldowns();
  const seen = [];
  const items = [{ key: "k1", level: "warn", title: "标题", body: "正文" }];

  const first = dispatchDesktopNotifications(items, {
    customTransport: (item) => seen.push(item),
    notificationSound: false
  });
  assert.equal(first.length, 1);
  assert.equal(seen.length, 1);

  const second = dispatchDesktopNotifications(items, {
    customTransport: (item) => seen.push(item),
    notificationSound: true
  });
  assert.equal(second.length, 0, "同 key 在冷却期内不重复派发");
  assert.equal(seen.length, 1);

  // 关闭桌面提醒时完全不派发
  const third = dispatchDesktopNotifications(items, {
    customTransport: (item) => seen.push(item),
    desktopNotifications: false
  });
  assert.equal(third.length, 0);
  assert.equal(seen.length, 1);
  resetNotificationCooldowns();
});

test("Windows 通知脚本：先响提示音、优先已注册 AUMID、托盘气泡兜底，且绝不以 detached 方式启动", () => {
  const src = fs.readFileSync(new URL("../src/notifier.mjs", import.meta.url), "utf8");
  // 回归防线：detached（DETACHED_PROCESS）会让 powershell.exe 立刻以退出码 0 结束、脚本不执行，
  // 表现就是「勾选了桌面提醒却从来没响过」。
  assert.equal(/detached\s*:/.test(src), false, "通知器不得使用 detached 启动子进程");
  assert.match(src, /-EncodedCommand/);
  assert.match(src, /windowsHide:\s*true/);

  const script = buildWindowsNotifyPowerShell("标题 <安全>", "正文 & 内容");
  // 提示音先于弹窗播放
  assert.ok(script.indexOf("SystemSounds") < script.indexOf("ToastNotificationManager"));
  assert.match(script, /\[System\.Media\.SystemSounds\]::Exclamation\.Play\(\)/);
  assert.match(script, /MAGPIE_PIRTEN_NOTIFY_SOUND/);
  // 已注册的 PowerShell AUMID 排在未注册的自定义 AppId 之前（未注册 AppId 在 Win11 上会静默丢弃）
  assert.ok(script.indexOf("1AC14E77-02E7-4E5D-B744-2EB1AE5198B7") < script.indexOf("Magpie Pirten Monitor"));
  // 托盘气泡兜底
  assert.match(script, /ShowBalloonTip/);
  // 标题与正文做 XML 转义
  assert.match(script, /<text>标题 &lt;安全&gt;<\/text>/);
  assert.match(script, /<text>正文 &amp; 内容<\/text>/);
  // 诊断日志
  assert.match(script, /MAGPIE_PIRTEN_NOTIFY_LOG/);
});

test("插件宿主重启后，仍超线的会话会再提醒一次；同一运行内不重复提醒", async (t) => {
  resetNotificationCooldowns();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-rearm-"));
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    resetNotificationCooldowns();
  });

  const captured = [];
  const makeRuntime = () =>
    createPirtenHooksRuntime({
      rootDir: tempRoot,
      now: () => 1_700_000_000_000,
      disableBackgroundTick: true,
      notifyTransport: (item) => captured.push(item)
    });

  const rt1 = makeRuntime();
  t.after(() => rt1.dispose());
  await rt1.onRequest(body, ctx);
  await rt1.onResponse(reply, ctx);
  assert.equal(captured.length, 1, "首次越过预警线应提醒一次");
  assert.match(captured[0].title, /交接预警/);

  const stateOnDisk = JSON.parse(fs.readFileSync(path.join(tempRoot, "data", "state.json"), "utf8"));
  const sessionIds = Object.keys(stateOnDisk.sessions);
  assert.equal(sessionIds.length, 1);
  assert.ok(stateOnDisk.sessions[sessionIds[0]].notifiedKeys.includes("HANDOFF_WARN"));
  rt1.dispose();

  // 模拟插件宿主重启：进程内冷却表同样重置
  resetNotificationCooldowns();
  const rt2 = makeRuntime();
  t.after(() => rt2.dispose());
  await rt2.onRequest(body, ctx);
  await rt2.onResponse(reply, ctx);
  assert.equal(captured.length, 2, "重启后仍超线的会话应再提醒一次（否则勾选开关后永远不会再响）");

  // 同一运行内：提醒键已重新消耗，不再重复
  await rt2.onRequest(body, ctx);
  await rt2.onResponse(reply, ctx);
  assert.equal(captured.length, 2, "同一运行内同一会话只提醒一次");
});

test("归档会话不会被重新武装提醒键", async (t) => {
  resetNotificationCooldowns();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-rearm-archived-"));
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    resetNotificationCooldowns();
  });

  const captured = [];
  const rt1 = createPirtenHooksRuntime({
    rootDir: tempRoot,
    now: () => 1_700_000_000_000,
    disableBackgroundTick: true,
    notifyTransport: (item) => captured.push(item)
  });
  t.after(() => rt1.dispose());
  await rt1.onRequest(body, ctx);
  await rt1.onResponse(reply, ctx);
  assert.equal(captured.length, 1);
  rt1.dispose();

  resetNotificationCooldowns();
  const rt2 = createPirtenHooksRuntime({
    rootDir: tempRoot,
    now: () => 1_700_000_000_000,
    disableBackgroundTick: true,
    notifyTransport: (item) => captured.push(item),
    initialOptions: { archivedSessions: ["sess_notify"] }
  });
  t.after(() => rt2.dispose());
  await rt2.onRequest(body, ctx);
  await rt2.onResponse(reply, ctx);
  assert.equal(captured.length, 1, "已归档会话不再提醒");
});
