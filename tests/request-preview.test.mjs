import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { previewPirtenRedaction } from "../pirten.redaction.middleware.mjs";
import { createPirtenHooksRuntime, REQUEST_PREVIEW_HISTORY_LIMIT } from "../pirten.hooks.mjs";
import { packRequestPreviewsForSnapshot } from "../src/store.mjs";
import {
  createInitialState,
  recordRedactionPreview,
  buildPirtenRequestPreview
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

test("recordRedactionPreview 只返回被脱敏改写的片段，未变化段落不进入预览", () => {
  const state = createInitialState(1000);
  const res = recordRedactionPreview(state, secretBody(), hookCtx(), {}, 2000);
  assert.equal(res.recorded, true);
  assert.ok(res.requestPreview);
  const preview = res.requestPreview;
  assert.equal(preview.changed, true);
  assert.equal(preview.model, "pirten/gpt-6.3-astra");
  assert.equal(preview.path, "/v1/responses");
  assert.ok(preview.bytes > 0);
  assert.equal(preview.itemCount, 5);
  assert.equal(preview.changedItemCount, 3);
  const labels = preview.items.map((it) => it.label);
  assert.deepEqual(labels, [
    "function_call · run · call_id c1",
    "function_call_output · call_id c1",
    "user"
  ]);
  const serialized = JSON.stringify(preview);
  assert.doesNotMatch(serialized, /synthetic-only/);
  assert.equal(serialized.includes("帮我检查这个配置"), false, "未命中的 user 段落不得进入预览");
  assert.equal(serialized.includes("你是一名代码助手"), false, "未命中的 instructions 不得进入预览");
  const fnCall = preview.items[0];
  assert.match(fnCall.afterText, /\[REDACTED_/);
  assert.match(fnCall.beforeText, /\[HIDDEN_/);
  const toolOut = preview.items[1];
  assert.match(toolOut.afterText, /\[REDACTED_/);
  assert.match(toolOut.beforeText, /\[HIDDEN_/);
  const lastUser = preview.items[2];
  assert.match(lastUser.afterText, /\[REDACTED_/);
  assert.match(lastUser.beforeText, /\[HIDDEN_/);
  assert.ok(lastUser.afterLength > 0);
  assert.ok(lastUser.redactedHits >= 1);
});

test("无敏感内容的请求不保留任何片段，脱敏前后一致", () => {
  const state = createInitialState(1000);
  const body = {
    model: "pirten/gpt-6.3-astra",
    system: "系统提示",
    messages: [{ role: "user", content: "普通中文内容 hello" }]
  };
  const res = recordRedactionPreview(state, body, hookCtx(), {}, 2000);
  assert.equal(res.requestPreview.changed, false);
  assert.equal(res.requestPreview.itemCount, 2);
  assert.equal(res.requestPreview.changedItemCount, 0);
  assert.equal(res.requestPreview.items.length, 0);
});

test("命中片段只保留脱敏点附近上下文，不把整段长文本塞进快照", () => {
  const secretText = "A".repeat(10000) + " Authorization: Bearer " + sample + " " + "B".repeat(10000);
  const body = {
    model: "pirten/gpt-6.3-astra",
    input: [{ role: "user", content: secretText }].concat(
      Array.from({ length: 60 }, (_, i) => ({ role: "user", content: "第 " + i + " 条" }))
    )
  };
  const state = createInitialState(1000);
  const res = recordRedactionPreview(state, body, hookCtx(), {}, 2000);
  const preview = res.requestPreview;
  assert.equal(preview.itemCount, 61);
  assert.equal(preview.changedItemCount, 1);
  assert.equal(preview.items.length, 1, "未命中的 60 段不进入预览");
  assert.equal(preview.omittedItems, 0);
  assert.ok(preview.items[0].beforeLength > 19_000 && preview.items[0].beforeLength < secretText.length);
  assert.ok(preview.items[0].afterLength > 19_000 && preview.items[0].afterLength < secretText.length);
  assert.equal(preview.items[0].afterTruncated, true);
  assert.equal(preview.items[0].beforeTruncated, true);
  assert.ok(preview.items[0].afterText.length < 1200, "快照里只保留命中附近片段");
  assert.ok(preview.items[0].beforeText.length < 1200, "快照里只保留命中附近片段");
  assert.match(preview.items[0].afterText, /\[REDACTED_/);
  assert.match(preview.items[0].beforeText, /\[HIDDEN_/);
  assert.ok(preview.items[0].afterText.startsWith("… "));
  assert.ok(preview.items[0].afterText.endsWith(" …"));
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
  assert.ok(Array.isArray(rawSnap.requestStrings) && rawSnap.requestStrings.length > 0);
  assert.equal(typeof rawSnap.lastRequest.items[0].a, "number");
  assert.equal(typeof rawSnap.lastRequest.items[0].beforeText, "undefined");
  assert.doesNotMatch(JSON.stringify(rawSnap), /synthetic-only/);
  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(rawSnap, {});
  assert.equal(projected.lastRequest.items.length, 3);
  assert.equal(projected.lastRequest.changedItemCount, 3);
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

test("多次命中脱敏的请求保留历史供下拉选择：最新在前、上限封顶、未命中请求不占额度、不落盘", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-req-history-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  let tick = 1_700_000_000_000;
  const rt = createPirtenHooksRuntime({
    rootDir: tempRoot,
    now: () => tick++,
    disableBackgroundTick: true,
    notifyTransport: () => {}
  });
  t.after(() => rt.dispose());

  const hitBody = (i) => ({
    model: "pirten/gpt-6.3-astra",
    input: [
      { role: "user", content: "第 " + i + " 条命中消息" },
      { role: "user", content: "Authorization: Bearer " + sample }
    ]
  });
  for (let i = 0; i < REQUEST_PREVIEW_HISTORY_LIMIT + 2; i++) {
    await rt.onRequest(hitBody(i), { session: "sess_hist", provider: "pirten", model: "pirten/gpt-6.3-astra" });
  }
  // 最后再发一条未命中脱敏的请求：它不应占用历史额度
  await rt.onRequest(
    { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "未命中的普通消息" }] },
    { session: "sess_hist", provider: "pirten", model: "pirten/gpt-6.3-astra" }
  );

  const sandboxWindow = {};
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  const snapText = fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8");
  vm.runInContext(snapText, sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const snap = sandboxWindow.__PIRTEN_LIVE_STATE__;

  assert.equal(snap.recentRequests.length, REQUEST_PREVIEW_HISTORY_LIMIT);
  assert.equal(snap.lastRequest.id, snap.recentRequests[0].id);
  assert.ok(snap.recentRequests.every((r) => r.changed === true && Number(r.redactedTotal) > 0));
  const ids = snap.recentRequests.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(Number(ids[0].split("-").pop()) > Number(ids[1].split("-").pop()));
  assert.doesNotMatch(snapText, /synthetic-only/);
  // 只看请求列表与字符串池：会话标题仍会取自最近一条用户消息，不属于请求预览
  const requestsJson = JSON.stringify({ requests: snap.recentRequests, strings: snap.requestStrings });
  // 未命中脱敏的请求不进列表
  assert.equal(requestsJson.includes("未命中的普通消息"), false);
  // 最旧的两条命中请求已被挤出
  assert.equal(requestsJson.includes("第 0 条命中消息"), false);
  assert.equal(requestsJson.includes("第 1 条命中消息"), false);

  const stateText = fs.readFileSync(path.join(tempRoot, "data", "state.json"), "utf8");
  const stateOnDisk = JSON.parse(stateText);
  assert.equal(Object.prototype.hasOwnProperty.call(stateOnDisk, "recentRequests"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(stateOnDisk, "requestStrings"), false);
  assert.doesNotMatch(stateText, /synthetic-only/);

  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, {});
  assert.equal(projected.recentRequests.length, REQUEST_PREVIEW_HISTORY_LIMIT);
  assert.equal(projected.lastRequest.id, projected.recentRequests[0].id);
  assert.equal(projected.recentRequests[0].items.length, 1, "每条命中请求只保留脱敏命中段落");
  assert.ok(projected.recentRequests[0].items.some((it) => /\[REDACTED_/.test(it.afterText)));
  assert.ok(projected.recentRequests[0].items.some((it) => /\[HIDDEN_/.test(it.beforeText)));
  assert.equal(requestsJson.includes("第 14 条命中消息"), false, "未命中的普通段落不进入字符串池");
});

test("请求数据对比只列出命中脱敏的请求：未命中的请求不进列表，但统计照常累计", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-req-hits-only-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const rt = createPirtenHooksRuntime({ rootDir: tempRoot, disableBackgroundTick: true, notifyTransport: () => {} });
  t.after(() => rt.dispose());

  const ctx = { session: "sess_hits", provider: "pirten", model: "pirten/gpt-6.3-astra" };
  await rt.onRequest({ model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "第一条普通消息" }] }, ctx);
  await rt.onRequest(secretBody(), ctx);
  await rt.onRequest({ model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "第二条普通消息" }] }, ctx);

  const snapText = fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8");
  const sandboxWindow = {};
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(snapText, sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const snap = sandboxWindow.__PIRTEN_LIVE_STATE__;

  assert.equal(snap.recentRequests.length, 1);
  assert.equal(snap.recentRequests[0].changed, true);
  assert.ok(Number(snap.recentRequests[0].redactedTotal) > 0);
  assert.equal(snap.lastRequest.id, snap.recentRequests[0].id);
  // 未命中脱敏的请求只出现在会话标题里，不进请求列表与字符串池
  const requestsJson = JSON.stringify({ requests: snap.recentRequests, strings: snap.requestStrings });
  assert.equal(requestsJson.includes("第一条普通消息"), false);
  assert.equal(requestsJson.includes("第二条普通消息"), false);
  assert.doesNotMatch(snapText, /synthetic-only/);

  // 未命中的请求仍然计入脱敏统计
  assert.equal(rt.state.redaction.checkedRequests, 3);
  assert.equal(rt.state.redaction.redactedRequests, 1);
});

test("快照字符串池跨请求去重：相同命中片段只存一份", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-req-pool-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const rt = createPirtenHooksRuntime({ rootDir: tempRoot, disableBackgroundTick: true, notifyTransport: () => {} });
  t.after(() => rt.dispose());
  const marker = "SHARED-MARKER-9f3a-";
  const longMarker = marker.repeat(20);
  // 两条请求都带同一段命中片段；未命中的长 instructions 不进入快照。
  const body = {
    model: "pirten/gpt-6.3-astra",
    instructions: longMarker,
    input: [
      { role: "user", content: "Authorization: Bearer " + sample + " " + marker + "hello" }
    ]
  };
  await rt.onRequest(body, { session: "pool", provider: "pirten", model: "pirten/gpt-6.3-astra" });
  await rt.onRequest(body, { session: "pool", provider: "pirten", model: "pirten/gpt-6.3-astra" });

  const snapText = fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8");
  assert.equal(snapText.includes(longMarker), false, "未命中的长内容不进入快照");
  assert.doesNotMatch(snapText, /synthetic-only/);
  const sandboxWindow = {};
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(snapText, sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const snap = sandboxWindow.__PIRTEN_LIVE_STATE__;
  assert.equal(snap.recentRequests.length, 2);
  assert.equal(snap.recentRequests[0].items[0].a, snap.recentRequests[1].items[0].a);
  assert.equal(snap.requestStrings.filter((s) => String(s).includes(marker + "hello")).length, 2, "跨请求共享后只保留原始/脱敏两份命中片段");
  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, {});
  assert.ok(projected.recentRequests[0].items[0].afterText.includes(marker + "hello"));
});

test("字符串池超出字符预算时丢弃最旧请求，始终保留最新一条完整内容", () => {
  const mk = (id, beforeText, afterText) => ({
    id,
    capturedAt: 1,
    path: "/v1/responses",
    model: "m",
    stream: false,
    bytes: 10,
    itemCount: 1,
    changed: beforeText !== afterText,
    redactedTotal: 0,
    redactedCounts: {},
    items: [{ label: "user", role: "user", beforeText, afterText, beforeLength: beforeText.length, afterLength: afterText.length }]
  });
  const a = "A".repeat(60);
  const packed = packRequestPreviewsForSnapshot([mk("n", a, a), mk("m", "B".repeat(60), "B".repeat(60)), mk("o", "C".repeat(60), "C".repeat(60))], 100);
  assert.equal(packed.requests.length, 1);
  assert.equal(packed.requests[0].id, "n");
  assert.deepEqual(packed.strings, [a]); // 同一文本 before/after 只存一份
  assert.equal(packed.strings[packed.requests[0].items[0].a], a);

  // 共享 60 字符 + 各自独有 2 字符片段：去重后 184 字符，预算 190 时两条都保留
  const shared = "S".repeat(60);
  const p2 = packRequestPreviewsForSnapshot([
    mk("x", shared, shared + "u1"),
    mk("y", shared, shared + "u2")
  ], 190);
  assert.equal(p2.requests.length, 2);
  assert.equal(p2.strings.length, 3);
  assert.equal(p2.strings[p2.requests[0].items[0].b], shared);

  // 单条超预算也保留最新一条
  const z = "Z".repeat(500);
  const p3 = packRequestPreviewsForSnapshot([mk("only", z, z)], 10);
  assert.equal(p3.requests.length, 1);
  assert.equal(p3.strings[p3.requests[0].items[0].b], z);
});

test("差异片段只保留脱敏点附近上下文，长前缀不会淹没红标", () => {
  const sandboxWindow = { document: { documentElement: { setAttribute() {} } }, matchMedia: null };
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const excerpt = sandboxWindow.PirtenSharedUI.buildRedactionExcerpt;
  const text = "A".repeat(3000) + "password=[REDACTED_PASSWORD]" + "B".repeat(3000);
  const short = excerpt(text);
  assert.match(short, /\[REDACTED_PASSWORD\]/);
  assert.ok(short.length < 1000);
  assert.match(short, /^… /);
  assert.match(short, / …$/);
  const many = Array.from({ length: 6 }, (_, i) => "X".repeat(400) + "[REDACTED_TOKEN]").join("");
  const manyExcerpt = excerpt(many, 40, 2);
  assert.match(manyExcerpt, /另有 4 组脱敏位置/);
  assert.equal(excerpt("short text"), "short text");
});

test("面板结构：只显示脱敏命中片段、左右并排对比、请求下拉条、脱敏占位符标红", () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "index.html"), "utf8");
  assert.match(html, /<select id="requestSelect"/);
  assert.match(html, /原始请求（敏感值已隐藏）/);
  assert.match(html, /脱敏后（实际发出）/);
  assert.equal(html.includes("btnReqViewAfter"), false);
  assert.equal(html.includes("btnReqViewBefore"), false);
  assert.equal(html.includes("btnReqToggleFull"), false, "不再提供完整请求切换");
  assert.equal(html.includes("btnReqExpandAll"), false);
  assert.equal(html.includes("btnReqCollapseAll"), false);
  assert.equal(html.includes("查看完整请求"), false);

  const app = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "app.js"), "utf8");
  assert.match(app, /vm\.recentRequests/);
  assert.match(app, /buildRequestCell\("before"/);
  assert.match(app, /buildRequestCell\("after"/);
  assert.doesNotMatch(app, /requestViewMode|btnReqViewAfter|btnReqViewBefore/);
  assert.doesNotMatch(app, /showFullRequest|btnReqToggleFull|expandedRequestItems|toggleRequestItem|setAllRequestItemsExpanded|展开完整段落/);
  // 前端同样只列出命中脱敏的请求与真正有变化的片段
  assert.match(app, /redactedTotal/);
  assert.match(app, /只列出命中脱敏的请求/);
  assert.match(app, /只渲染脱敏前后确实不同的片段/);
  assert.match(app, /只显示命中的/);
  assert.match(app, /visibleRedactionText/);
  assert.match(app, /requestRenderKey/);
  // 快照未变化时不重复重绘整个面板
  assert.match(app, /rawSnapshot\.generatedAt === freshData\.generatedAt/);

  // 设置抽屉里除了桌面弹窗开关，还有独立的提示音开关
  assert.match(html, /id="optNotificationSound"/);
  assert.match(html, /提示音/);
  assert.match(app, /optNotificationSound/);

  const css = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "styles.css"), "utf8");
  const at = css.indexOf(".req-redacted-token");
  assert.ok(at > -1);
  const tokenBlock = css.slice(at, at + 260);
  assert.match(tokenBlock, /var\(--red-bg\)/);
  assert.match(tokenBlock, /var\(--red-ink\)/);
  assert.doesNotMatch(tokenBlock, /--amber/);
  assert.match(css, /\.req-pair\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*1fr\)/);
  assert.match(css, /\.request-columns\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*1fr\)/);
  // 条目不得在滚动列表里被 flex 压缩高度（否则长内容会被裁成一条缝）
  assert.match(css, /\.req-item\s*\{[^}]*flex:\s*0 0 auto/);
  assert.match(css, /\.request-panel\.is-diff-mode \.request-items\s*\{[^}]*max-height:\s*none/);
  assert.match(css, /\.request-panel\.is-diff-mode \.req-item \.req-cell-text\s*\{[^}]*max-height:\s*none/);
});
