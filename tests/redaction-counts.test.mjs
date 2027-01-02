import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { previewPirtenRedaction } from "../pirten.redaction.middleware.mjs";
import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";
import { createInitialState, recordRedactionPreview } from "../src/analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const sample = "synthetic-only-".repeat(3);
const hookCtx = (extra = {}) => ({ model: "pirten/gpt-6.3-astra", path: "/v1/responses", ...extra });

function secretBody() {
  return {
    model: "pirten/gpt-6.3-astra",
    instructions: "你是一名代码助手",
    input: [
      { role: "user", content: [{ type: "input_text", text: "帮我检查这个配置" }] },
      { type: "function_call", call_id: "c1", name: "run", arguments: JSON.stringify({ password: sample, cmd: "ls" }) },
      { type: "function_call_output", call_id: "c1", output: "postgres://user:" + sample + "@localhost/db" },
      { role: "user", content: "Authorization: Bearer " + sample }
    ]
  };
}

function loadSharedUiInSandbox() {
  const sandboxWindow = { document: { documentElement: { setAttribute() {} } }, matchMedia: null };
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  return sandboxWindow;
}

test("previewPirtenRedaction 默认只返回命中次数与分类，不改动原请求", () => {
  const body = secretBody();
  const original = structuredClone(body);
  const preview = previewPirtenRedaction(body);
  assert.equal(preview.changed, true);
  assert.ok(preview.total >= 3);
  assert.equal(typeof preview.counts, "object");
  assert.equal(Object.prototype.hasOwnProperty.call(preview, "afterBody"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(preview, "beforeBody"), false);
  assert.deepEqual(body, original);

  // 用户消息摘要脱敏仍按需生成脱敏后的副本，且不含明文秘密
  const withBodies = previewPirtenRedaction(body, { includeBodies: true });
  assert.doesNotMatch(JSON.stringify(withBodies.afterBody), /synthetic-only/);
  assert.match(JSON.stringify(withBodies.afterBody), /\[REDACTED_/);
  assert.deepEqual(body, original);
});

test("recordRedactionPreview 只累计脱敏次数，不返回也不保存请求片段", () => {
  const state = createInitialState(1000);
  const res = recordRedactionPreview(state, secretBody(), hookCtx(), {}, 2000);
  assert.equal(res.recorded, true);
  assert.equal(res.changed, true);
  assert.ok(res.total >= 3);
  assert.equal(Object.prototype.hasOwnProperty.call(res, "requestPreview"), false);
  assert.equal(state.redaction.checkedRequests, 1);
  assert.equal(state.redaction.redactedRequests, 1);
  assert.equal(state.redaction.redactedEntries, res.total);
  assert.equal(state.redaction.lastTotal, res.total);
  assert.ok(state.redaction.lastCounts.PASSWORD >= 1);
  const serialized = JSON.stringify(state.redaction);
  assert.doesNotMatch(serialized, /synthetic-only/);
  assert.equal(serialized.includes("postgres://"), false);
  assert.equal(serialized.includes("帮我检查这个配置"), false);

  // 未命中脱敏的请求只增加检查次数，不增加脱敏次数
  const clean = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "hello" }] };
  const r2 = recordRedactionPreview(state, clean, hookCtx(), {}, 3000);
  assert.equal(r2.recorded, true);
  assert.equal(r2.changed, false);
  assert.equal(r2.total, 0);
  assert.equal(state.redaction.checkedRequests, 2);
  assert.equal(state.redaction.redactedRequests, 1);
  assert.equal(state.redaction.todayCheckedRequests, 2);
  assert.equal(state.redaction.todayRedactedRequests, 1);
});

test("端到端：快照与持久化只保留脱敏次数，不生成差异对比预览或请求正文", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-redact-counts-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const rt = createPirtenHooksRuntime({
    rootDir: tempRoot,
    now: () => 1_700_000_000_000,
    disableBackgroundTick: true,
    notifyTransport: () => {}
  });
  t.after(() => rt.dispose());

  const body = secretBody();
  const before = structuredClone(body);
  const ret = await rt.onRequest(body, { session: "sess_req_01", provider: "pirten", model: "pirten/gpt-6.3-astra" });
  assert.equal(ret, undefined);
  assert.deepEqual(body, before);

  const stateText = fs.readFileSync(path.join(tempRoot, "data", "state.json"), "utf8");
  assert.doesNotMatch(stateText, /synthetic-only/);
  assert.equal(stateText.includes("[REDACTED_"), false);
  assert.equal(stateText.includes("[HIDDEN_"), false);
  assert.equal(stateText.includes("postgres://"), false);
  const stateOnDisk = JSON.parse(stateText);
  assert.equal(stateOnDisk.redaction.checkedRequests, 1);
  assert.equal(stateOnDisk.redaction.redactedRequests, 1);
  assert.ok(stateOnDisk.redaction.redactedEntries >= 3);
  for (const key of ["lastRequest", "recentRequests", "requestStrings"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(stateOnDisk, key), false);
  }

  const snapPath = path.join(tempRoot, "ui", "live-state.js");
  const snapText = fs.readFileSync(snapPath, "utf8");
  assert.doesNotMatch(snapText, /synthetic-only/);
  assert.equal(snapText.includes("[HIDDEN_"), false);
  assert.equal(snapText.includes("postgres://"), false, "请求正文与脱敏片段不得进入快照");

  const sandboxWindow = loadSharedUiInSandbox();
  vm.runInContext(snapText, sandboxWindow);
  const rawSnap = sandboxWindow.__PIRTEN_LIVE_STATE__;
  assert.equal(rawSnap.redaction.checkedRequests, 1);
  assert.equal(rawSnap.redaction.redactedRequests, 1);
  assert.ok(rawSnap.redaction.redactedEntries >= 3);
  assert.equal(rawSnap.redaction.lastProvider, "pirten");
  for (const key of ["lastRequest", "recentRequests", "requestStrings"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(rawSnap, key), false);
  }

  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(rawSnap, {});
  assert.equal(projected.redaction.enabled, true);
  assert.equal(projected.redaction.checkedRequests, 1);
  assert.equal(projected.redaction.redactedRequests, 1);
  assert.ok(projected.redaction.redactedEntries >= 3);
  assert.equal(Object.prototype.hasOwnProperty.call(projected, "recentRequests"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(projected, "lastRequest"), false);

  rt.dispose();

  // 重启：脱敏次数从 state.json 恢复，快照仍不包含任何对比预览字段
  const rt2 = createPirtenHooksRuntime({ rootDir: tempRoot, disableBackgroundTick: true, notifyTransport: () => {} });
  t.after(() => rt2.dispose());
  assert.equal(rt2.state.redaction.checkedRequests, 1);
  assert.equal(rt2.state.redaction.redactedRequests, 1);
  assert.ok(rt2.state.redaction.redactedEntries >= 3);
  const snap2 = fs.readFileSync(snapPath, "utf8");
  assert.equal(snap2.includes('"lastRequest"'), false);
  assert.equal(snap2.includes('"recentRequests"'), false);
  assert.equal(snap2.includes('"requestStrings"'), false);
});

test("多次请求只累计脱敏次数：未命中请求照常计入检查次数，也不产生任何片段", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-redact-hits-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const rt = createPirtenHooksRuntime({ rootDir: tempRoot, disableBackgroundTick: true, notifyTransport: () => {} });
  t.after(() => rt.dispose());

  const ctx = { session: "sess_hits", provider: "pirten", model: "pirten/gpt-6.3-astra" };
  await rt.onRequest({ model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "第一条普通消息" }] }, ctx);
  await rt.onRequest(secretBody(), ctx);
  await rt.onRequest({ model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "第二条普通消息" }] }, ctx);

  assert.equal(rt.state.redaction.checkedRequests, 3);
  assert.equal(rt.state.redaction.redactedRequests, 1);
  assert.ok(rt.state.redaction.redactedEntries >= 3);

  const snapText = fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8");
  assert.doesNotMatch(snapText, /synthetic-only/);
  assert.equal(snapText.includes("postgres://"), false);
  const sandboxWindow = loadSharedUiInSandbox();
  vm.runInContext(snapText, sandboxWindow);
  const snap = sandboxWindow.__PIRTEN_LIVE_STATE__;
  assert.equal(snap.redaction.checkedRequests, 3);
  assert.equal(snap.redaction.redactedRequests, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(snap, "recentRequests"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snap, "requestStrings"), false);
});

test("面板结构：已移除脱敏差异对比，只保留发前脱敏状态条与脱敏次数显示", () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "index.html"), "utf8");
  assert.equal(html.includes('id="requestPanel"'), false);
  assert.equal(html.includes('id="requestSelect"'), false);
  assert.equal(html.includes("脱敏差异对比"), false);
  assert.equal(html.includes("原始请求（敏感值已隐藏）"), false);
  assert.equal(html.includes("脱敏后（实际发出）"), false);
  assert.equal(html.includes("btnReqViewAfter"), false);
  assert.equal(html.includes("查看完整请求"), false);
  // 发前脱敏状态条与次数显示继续保留
  assert.match(html, /id="redactionStrip"/);
  assert.match(html, /id="redactionBadge"/);
  assert.match(html, /id="redactionDetail"/);
  assert.match(html, /id="redactionCumulative"/);
  assert.match(html, /id="optPirtenRedaction"/);
  // 设置抽屉里除了桌面弹窗开关，还有独立的提示音开关
  assert.match(html, /id="optNotificationSound"/);
  assert.match(html, /提示音/);
  assert.match(html, /app\.js\?v=/);

  const app = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "app.js"), "utf8");
  assert.doesNotMatch(app, /renderRequestPreview|requestSelect|recentRequests|requestRenderKey|selectedRequestId/);
  assert.doesNotMatch(app, /buildRequestCell|appendHighlightedRequestText|visibleRedactionText/);
  assert.match(app, /function renderRedactionStatus/);
  assert.match(app, /累计检查 /);
  assert.match(app, /已脱敏 /);
  assert.match(app, /今日已脱敏 /);
  assert.match(app, /optNotificationSound/);
  // 快照未变化时不重复重绘整个面板
  assert.match(app, /rawSnapshot\.generatedAt === freshData\.generatedAt/);

  const shared = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8");
  assert.doesNotMatch(shared, /buildRedactionExcerpt|resolveRequestPreview|requestStrings/);
  assert.doesNotMatch(shared, /\blastRequest\b|\brecentRequests\b/);
  assert.match(shared, /checkedRequests: 0/);
  assert.match(shared, /redactedRequests: 0/);

  const css = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "styles.css"), "utf8");
  assert.doesNotMatch(css, /\.request-panel|\.req-redacted-token|\.req-pair|\.request-columns/);
  assert.match(css, /\.redaction-strip\s*\{/);
  assert.match(css, /\.redaction-badge\s*\{/);
});
