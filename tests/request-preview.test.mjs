import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { previewPirtenRedaction } from "../pirten.redaction.middleware.mjs";
import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";
import {
  createInitialState,
  recordRedactionPreview,
  buildPirtenRequestPreview,
  REQUEST_PREVIEW_LIMITS
} from "../src/analyzer.mjs";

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

test("previewPirtenRedaction(includeBodies) 同时产出脱敏后与隐藏原值的两份副本，均不含明文秘密", () => {
  const body = secretBody();
  const original = structuredClone(body);
  const preview = previewPirtenRedaction(body, { includeBodies: true });
  assert.equal(preview.changed, true);
  assert.ok(preview.total >= 3);
  const afterJson = JSON.stringify(preview.afterBody);
  const beforeJson = JSON.stringify(preview.beforeBody);
  assert.doesNotMatch(afterJson, /synthetic-only/);
  assert.doesNotMatch(beforeJson, /synthetic-only/);
  assert.match(afterJson, /\[REDACTED_PASSWORD\]/);
  assert.match(afterJson, /\[REDACTED_HEADER\]/);
  assert.match(beforeJson, /\[HIDDEN_PASSWORD\]/);
  assert.match(beforeJson, /\[HIDDEN_HEADER\]/);
  assert.deepEqual(body, original);

  // 没有命中时两份副本一致且等于原请求
  const clean = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "hello" }] };
  const cleanPreview = previewPirtenRedaction(clean, { includeBodies: true });
  assert.equal(cleanPreview.changed, false);
  assert.deepEqual(cleanPreview.afterBody, clean);
  assert.deepEqual(cleanPreview.beforeBody, clean);
});

test("recordRedactionPreview 返回请求预览：结构化分段 + 脱敏前后文本，不含明文", () => {
  const state = createInitialState(1000);
  const res = recordRedactionPreview(state, secretBody(), hookCtx(), {}, 2000);
  assert.equal(res.recorded, true);
  assert.ok(res.requestPreview);
  const preview = res.requestPreview;
  assert.equal(preview.changed, true);
  assert.equal(preview.model, "pirten/gpt-6.3-astra");
  assert.equal(preview.path, "/v1/responses");
  assert.ok(preview.bytes > 0);
  const labels = preview.items.map((it) => it.label);
  assert.deepEqual(labels, [
    "instructions",
    "user",
    "function_call · run · call_id c1",
    "function_call_output · call_id c1",
    "user"
  ]);
  const serialized = JSON.stringify(preview);
  assert.doesNotMatch(serialized, /synthetic-only/);
  const fnCall = preview.items[2];
  assert.match(fnCall.afterText, /\[REDACTED_PASSWORD\]/);
  assert.match(fnCall.beforeText, /\[HIDDEN_PASSWORD\]/);
  const toolOut = preview.items[3];
  assert.match(toolOut.afterText, /\[REDACTED_PASSWORD\]/);
  assert.match(toolOut.beforeText, /\[HIDDEN_PASSWORD\]/);
  const lastUser = preview.items[4];
  assert.match(lastUser.afterText, /\[REDACTED_HEADER\]/);
  assert.match(lastUser.beforeText, /\[HIDDEN_HEADER\]/);
  assert.ok(lastUser.afterLength > 0);
});

test("无敏感内容的请求也会生成预览，且脱敏前后一致", () => {
  const state = createInitialState(1000);
  const body = {
    model: "pirten/gpt-6.3-astra",
    system: "系统提示",
    messages: [{ role: "user", content: "普通中文内容 hello" }]
  };
  const res = recordRedactionPreview(state, body, hookCtx(), {}, 2000);
  assert.equal(res.requestPreview.changed, false);
  const items = res.requestPreview.items;
  assert.equal(items.length, 2);
  assert.equal(items[0].afterText, "系统提示");
  assert.equal(items[0].beforeText, "系统提示");
  assert.equal(items[1].afterText, "普通中文内容 hello");
  assert.equal(items[1].beforeText, "普通中文内容 hello");
});

test("预览按条数、单条字符与总字符上限截断", () => {
  const longText = "A".repeat(REQUEST_PREVIEW_LIMITS.maxItemChars + 500);
  const body = {
    model: "pirten/gpt-6.3-astra",
    input: [{ role: "user", content: longText }].concat(
      Array.from({ length: REQUEST_PREVIEW_LIMITS.maxItems + 10 }, (_, i) => ({ role: "user", content: "第 " + i + " 条" }))
    )
  };
  const state = createInitialState(1000);
  const res = recordRedactionPreview(state, body, hookCtx(), {}, 2000);
  const preview = res.requestPreview;
  assert.equal(preview.items.length, REQUEST_PREVIEW_LIMITS.maxItems);
  assert.ok(preview.omittedItems > 0);
  assert.equal(preview.items[0].afterTruncated, true);
  assert.equal(preview.items[0].afterText.length, REQUEST_PREVIEW_LIMITS.maxItemChars);
  assert.equal(preview.items[0].afterLength, longText.length);
  assert.equal(preview.itemCount, REQUEST_PREVIEW_LIMITS.maxItems + 11);
  const totalChars = preview.items.reduce((sum, it) => sum + it.afterText.length + it.beforeText.length, 0);
  assert.ok(totalChars <= REQUEST_PREVIEW_LIMITS.maxTotalChars + REQUEST_PREVIEW_LIMITS.maxItemChars * 2);
  // buildPirtenRequestPreview 对非法入参不抛错
  assert.equal(buildPirtenRequestPreview(null, null, null, 1).items.length, 0);
});

test("端到端：快照带请求预览（脱敏后/隐藏原值），state.json 不落盘预览，重启后清空", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-req-preview-"));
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
  const stateOnDisk = JSON.parse(stateText);
  assert.equal(Object.prototype.hasOwnProperty.call(stateOnDisk, "lastRequest"), false);
  assert.equal(stateText.includes("[REDACTED_"), false);

  const sandboxWindow = { document: { documentElement: { setAttribute() {} } }, matchMedia: null };
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8"), sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const rawSnap = sandboxWindow.__PIRTEN_LIVE_STATE__;
  assert.ok(rawSnap.lastRequest, "快照应带 lastRequest");
  assert.equal(rawSnap.lastRequest.changed, true);
  assert.doesNotMatch(JSON.stringify(rawSnap), /synthetic-only/);
  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(rawSnap, {});
  assert.ok(projected.lastRequest && projected.lastRequest.items.length > 0);
  assert.ok(projected.lastRequest.items.some((it) => /\[REDACTED_/.test(it.afterText)));
  assert.ok(projected.lastRequest.items.some((it) => /\[HIDDEN_/.test(it.beforeText)));

  rt.dispose();

  // 重启：脱敏统计仍在，但请求预览只存内存/快照，不落盘因此重新启动后为空
  const rt2 = createPirtenHooksRuntime({ rootDir: tempRoot, disableBackgroundTick: true, notifyTransport: () => {} });
  t.after(() => rt2.dispose());
  assert.equal(rt2.state.redaction.checkedRequests, 1);
  const snap2 = fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8");
  assert.match(snap2, /"lastRequest":null/);
});
