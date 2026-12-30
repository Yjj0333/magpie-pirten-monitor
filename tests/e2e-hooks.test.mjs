import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";
import { resetNotificationCooldowns } from "../src/notifier.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

test("端到端钩子链路：零请求篡改、重启恢复持久化、通知派发及前端快照沙箱投影", async (t) => {
  resetNotificationCooldowns();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-e2e-"));
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  let fakeNow = 1_700_000_000_000;
  const capturedToasts = [];

  const rt1 = createPirtenHooksRuntime({
    rootDir: tempRoot,
    now: () => fakeNow,
    disableBackgroundTick: true,
    notifyTransport: (item) => capturedToasts.push(item)
  });
  t.after(() => rt1.dispose());

  const originalBody = {
    model: "pirten/gpt-6.3-astra",
    input: [
      { role: "user", content: "重构订单导出接口并增加流式分页单测" },
      { type: "function_call", call_id: "c1", name: "read_file", arguments: "{\"path\":\"export.ts\"}" },
      { type: "function_call_output", call_id: "c1", output: "export function run() {}" },
      { role: "user", content: "执行测试并检查覆盖率" }
    ]
  };
  const deepCloneBefore = structuredClone(originalBody);
  const ctx = {
    session: "sess_e2e_01",
    provider: "pirten",
    model: "pirten/gpt-6.3-astra",
    status: 200
  };

  // 1. 验证 onRequest 严格返回 undefined 且对原始请求体 0 修改
  const reqReturn = await rt1.onRequest(originalBody, ctx);
  assert.equal(reqReturn, undefined, "onRequest 必须返回 undefined 保证网关原样透传");
  assert.deepEqual(originalBody, deepCloneBefore, "原始请求 payload 不得发生任何字段改动");

  // 2. 验证 onResponse 达到 182K tokens 时触发桌面弹窗通知并落盘快照
  fakeNow += 1500;
  const resReturn = await rt1.onResponse(
    {
      output: [{ type: "message", role: "assistant", content: "单测已跑通" }],
      usage: { input_tokens: 182_400, output_tokens: 520 }
    },
    ctx
  );
  assert.equal(resReturn, undefined, "onResponse 必须返回 undefined");
  assert.equal(capturedToasts.length, 1, "达到 180K 交接预警线应触发一次桌面通知");
  assert.match(capturedToasts[0].title, /交接预警/);

  const statePath = path.join(tempRoot, "data", "state.json");
  const snapPath = path.join(tempRoot, "ui", "live-state.js");
  assert.equal(fs.existsSync(statePath), true);
  assert.equal(fs.existsSync(snapPath), true);

  rt1.dispose();

  // 3. 模拟 Magpie 重启：新建第二个 runtime 实例加载同一目录，验证历史进度不丢失
  fakeNow += 5000;
  const rt2 = createPirtenHooksRuntime({
    rootDir: tempRoot,
    now: () => fakeNow,
    disableBackgroundTick: true,
    notifyTransport: (item) => capturedToasts.push(item)
  });
  t.after(() => rt2.dispose());

  assert.equal(rt2.state.sessions["sess_e2e_01"].totalCalls, 1);
  assert.equal(rt2.state.sessions["sess_e2e_01"].inputTokens, 182_400);
  assert.equal(rt2.state.sessions["sess_e2e_01"].userTurns, 2);

  // 4. 在模拟浏览器 VM 沙箱中加载生成的 live-state.js 与 shared-ui.js，验证前端零报错投影
  const liveStateJs = fs.readFileSync(snapPath, "utf8");
  const sharedUiJs = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8");

  const sandboxWindow = {
    document: {
      documentElement: { setAttribute() {} },
      head: { appendChild() {} },
      createElement() {
        return { addEventListener() {} };
      }
    },
    matchMedia() {
      return { matches: false, addEventListener() {} };
    }
  };
  sandboxWindow.window = sandboxWindow;

  vm.createContext(sandboxWindow);
  vm.runInContext(liveStateJs, sandboxWindow);
  vm.runInContext(sharedUiJs, sandboxWindow);

  assert.ok(sandboxWindow.__PIRTEN_LIVE_STATE__, "live-state.js 应成功挂载全局快照");
  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(
    sandboxWindow.__PIRTEN_LIVE_STATE__,
    { archivedSessions: ["sess_e2e_01"] }
  );
  assert.equal(projected.activeSessions.length, 0);
  assert.equal(projected.archivedSessions.length, 1);
});

test("Magpie 严格沙箱 CSP 合规审计：前端 HTML/JS 不含任何内联脚本、内联 style、fetch 或 XHR", () => {
  const htmlFiles = ["ui/index.html", "ui/provider-panel.html"];
  for (const rel of htmlFiles) {
    const html = fs.readFileSync(path.join(PROJECT_ROOT, rel), "utf8");
    assert.equal(/\sstyle\s*=/i.test(html), false, `${rel} 不得包含内联 style 属性`);
    assert.equal(/\son(?:click|change|input|submit|load)\s*=/i.test(html), false, `${rel} 不得包含内联事件属性`);
    // 确保所有 <script> 标签均为外部 src 引用，标签体内无内联代码
    const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length > 0);
    for (const m of scriptMatches) {
      assert.match(m[1], /\bsrc\s*=/i, `${rel} 中的 script 标签必须使用外部 src`);
      assert.equal(m[2].trim(), "", `${rel} 中的 script 标签内不得有内联 JS`);
    }
  }

  const jsFiles = ["ui/shared-ui.js", "ui/app.js", "ui/provider-panel.js"];
  for (const rel of jsFiles) {
    const code = fs.readFileSync(path.join(PROJECT_ROOT, rel), "utf8");
    assert.equal(/\bfetch\s*\(/.test(code), false, `${rel} 不得调用受 connect-src 'none' 拦截的 fetch()`);
    assert.equal(/\bXMLHttpRequest\b/.test(code), false, `${rel} 不得使用 XMLHttpRequest`);
    assert.equal(/\.style\./.test(code), false, `${rel} 不得直接写元素内联 .style 属性`);
  }
});
