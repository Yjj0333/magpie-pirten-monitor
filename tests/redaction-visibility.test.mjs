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
  normalizeRedactionState,
  recordRedactionPreview,
  buildDashboardViewModel
} from "../src/analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const sample = "synthetic-only-".repeat(3);
const hookCtx = (extra = {}) => ({ model: "pirten/gpt-6.3-astra", path: "/v1/responses", ...extra });

test("previewPirtenRedaction 与中间件同规则：给出命中总数与分类，且不改动原请求", () => {
  const body = {
    model: "pirten/gpt-6.3-astra",
    instructions: "Authorization: Bearer " + sample,
    input: [{ role: "user", content: "OPENAI_API_KEY=sk-" + sample }]
  };
  const original = structuredClone(body);
  const preview = previewPirtenRedaction(body);
  assert.equal(preview.changed, true);
  assert.ok(preview.total >= 2);
  assert.ok(preview.counts.HEADER >= 1 || preview.counts.API_KEY >= 1);
  assert.deepEqual(body, original);

  const clean = previewPirtenRedaction({ input: [{ role: "user", content: "hello" }] });
  assert.deepEqual(clean, { changed: false, total: 0, counts: {} });
});

test("recordRedactionPreview 记录最近一次与累计的脱敏情况（含无敏感内容的请求）", () => {
  const state = createInitialState(1000);
  const secretBody = {
    model: "pirten/gpt-6.3-astra",
    input: [{ role: "user", content: "Authorization: Bearer " + sample }]
  };
  const r1 = recordRedactionPreview(state, secretBody, hookCtx(), {}, 2000);
  assert.equal(r1.recorded, true);
  assert.equal(r1.changed, true);
  const r = state.redaction;
  assert.equal(r.checkedRequests, 1);
  assert.equal(r.redactedRequests, 1);
  assert.equal(r.redactedEntries, r1.total);
  assert.equal(r.lastCheckedAt, 2000);
  assert.equal(r.lastRedactedAt, 2000);
  assert.equal(r.lastTotal, r1.total);
  assert.equal(r.todayRedactedRequests, 1);

  const cleanBody = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "hello" }] };
  const r2 = recordRedactionPreview(state, cleanBody, hookCtx(), {}, 3000);
  assert.equal(r2.recorded, true);
  assert.equal(r2.changed, false);
  assert.equal(r.checkedRequests, 2);
  assert.equal(r.redactedRequests, 1);
  assert.equal(r.todayCheckedRequests, 2);
  assert.equal(r.todayRedactedRequests, 1);
  assert.equal(r.lastCheckedAt, 3000);
  assert.equal(r.lastRedactedAt, 2000);
  assert.equal(r.lastTotal, 0);
});

test("与中间件同一套跳过条件：非 pirten、关闭开关、/compact、含 compaction 项都不计入", () => {
  const state = createInitialState(1000);
  const secretBody = { input: [{ role: "user", content: "Authorization: Bearer " + sample }] };

  assert.equal(recordRedactionPreview(state, { ...secretBody, model: "openai/gpt-5" }, hookCtx({ model: "openai/gpt-5" }), {}, 2000).recorded, false);
  assert.equal(recordRedactionPreview(state, { ...secretBody, model: "pirten/gpt-6.3-astra" }, hookCtx(), { pirtenRedactionEnabled: false }, 2000).recorded, false);
  assert.equal(recordRedactionPreview(state, { ...secretBody, model: "pirten/gpt-6.3-astra" }, hookCtx({ path: "/v1/responses/compact" }), {}, 2000).recorded, false);
  assert.equal(
    recordRedactionPreview(
      state,
      { model: "pirten/gpt-6.3-astra", input: [{ type: "compaction", id: "c1" }, ...secretBody.input] },
      hookCtx(),
      {},
      2000
    ).recorded,
    false
  );
  assert.equal(state.redaction.checkedRequests, 0);
});

test("面板 providerId 改成别的值，不影响 pirten 脱敏可视化统计（与中间件 gate 一致）", () => {
  const state = createInitialState(1000);
  const secretBody = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "Authorization: Bearer " + sample }] };
  const r = recordRedactionPreview(state, secretBody, hookCtx(), { providerId: "shu" }, 2000);
  assert.equal(r.recorded, true);
  assert.equal(r.changed, true);
  assert.equal(state.redaction.redactedRequests, 1);
});

test("跨天重置今日计数，累计值保留；非法字段被规范化", () => {
  const state = createInitialState(1000);
  const secretBody = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "Authorization: Bearer " + sample }] };
  const day1 = new Date(2026, 11, 30, 23, 0, 0).getTime();
  const day2 = new Date(2026, 11, 31, 0, 5, 0).getTime();
  recordRedactionPreview(state, secretBody, hookCtx(), {}, day1);
  recordRedactionPreview(state, secretBody, hookCtx(), {}, day2);
  assert.equal(state.redaction.checkedRequests, 2);
  assert.equal(state.redaction.redactedRequests, 2);
  assert.equal(state.redaction.todayCheckedRequests, 1);
  assert.equal(state.redaction.todayRedactedRequests, 1);

  const normalized = normalizeRedactionState({ checkedRequests: "x", redactedRequests: 3, lastCounts: { HEADER: 2 } });
  assert.equal(normalized.checkedRequests, 0);
  assert.equal(normalized.redactedRequests, 3);
  assert.deepEqual(normalized.lastCounts, { HEADER: 2 });
  assert.deepEqual(normalizeRedactionState(null), normalizeRedactionState(undefined));
});

test("仪表盘视图输出红色脱敏状态与开关状态（供面板可视化）", () => {
  const state = createInitialState(1000);
  const now = new Date(2026, 11, 31, 12, 0, 0).getTime();
  const secretBody = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "Authorization: Bearer " + sample }] };
  recordRedactionPreview(state, secretBody, hookCtx(), {}, now);

  const vm = buildDashboardViewModel(state, {}, now);
  assert.equal(vm.options.pirtenRedactionEnabled, true);
  assert.equal(vm.redaction.enabled, true);
  assert.equal(vm.redaction.checkedRequests, 1);
  assert.equal(vm.redaction.redactedRequests, 1);
  assert.ok(vm.redaction.lastTotal >= 1);
  assert.equal(vm.redaction.lastCheckedAt, now);

  const disabledVm = buildDashboardViewModel(state, { pirtenRedactionEnabled: false }, now);
  assert.equal(disabledVm.redaction.enabled, false);
  assert.equal(disabledVm.options.pirtenRedactionEnabled, false);

  // 隔天查看时今日计数归零，但累计保留
  const nextDayVm = buildDashboardViewModel(state, {}, now + 24 * 60 * 60 * 1000);
  assert.equal(nextDayVm.redaction.todayRedactedRequests, 0);
  assert.equal(nextDayVm.redaction.redactedRequests, 1);
});

test("端到端钩子：onRequest 不修改请求体，快照/持久化带上脱敏结果且重启后保留", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-redaction-view-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const rt = createPirtenHooksRuntime({
    rootDir: tempRoot,
    now: () => 1_700_000_000_000,
    disableBackgroundTick: true,
    notifyTransport: () => {}
  });
  t.after(() => rt.dispose());

  const body = {
    model: "pirten/gpt-6.3-astra",
    input: [{ role: "user", content: "Authorization: Bearer " + sample }]
  };
  const before = structuredClone(body);
  const ret = await rt.onRequest(body, { session: "sess_red_01", provider: "pirten", model: "pirten/gpt-6.3-astra" });
  assert.equal(ret, undefined);
  assert.deepEqual(body, before);
  assert.equal(rt.state.redaction.checkedRequests, 1);
  assert.equal(rt.state.redaction.redactedRequests, 1);
  assert.ok(rt.state.redaction.lastTotal >= 1);

  const stateOnDisk = JSON.parse(fs.readFileSync(path.join(tempRoot, "data", "state.json"), "utf8"));
  assert.equal(stateOnDisk.redaction.checkedRequests, 1);
  assert.equal(stateOnDisk.redaction.redactedRequests, 1);

  const sandboxWindow = { document: { documentElement: { setAttribute() {} } }, matchMedia: null };
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8"), sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const rawSnap = sandboxWindow.__PIRTEN_LIVE_STATE__;
  assert.equal(rawSnap.redaction.checkedRequests, 1);
  assert.equal(rawSnap.redaction.redactedRequests, 1);
  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(rawSnap, {});
  assert.equal(projected.redaction.enabled, true);
  assert.equal(projected.redaction.redactedRequests, 1);
  assert.ok(projected.redaction.lastTotal >= 1);
  rt.dispose();

  // 重启恢复：新实例从磁盘读到同样的脱敏统计
  const rt2 = createPirtenHooksRuntime({ rootDir: tempRoot, disableBackgroundTick: true, notifyTransport: () => {} });
  t.after(() => rt2.dispose());
  assert.equal(rt2.state.redaction.checkedRequests, 1);
  assert.equal(rt2.state.redaction.redactedRequests, 1);
  assert.ok(rt2.state.redaction.lastTotal >= 1);
});
