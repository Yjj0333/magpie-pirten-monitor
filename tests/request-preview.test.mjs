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

test("预览保留完整内容：不截断单条文本、不省略条目", () => {
  const longText = "A".repeat(20000);
  const body = {
    model: "pirten/gpt-6.3-astra",
    input: [{ role: "user", content: longText }].concat(
      Array.from({ length: 60 }, (_, i) => ({ role: "user", content: "第 " + i + " 条" }))
    )
  };
  const state = createInitialState(1000);
  const res = recordRedactionPreview(state, body, hookCtx(), {}, 2000);
  const preview = res.requestPreview;
  assert.equal(preview.items.length, 61);
  assert.equal(preview.itemCount, 61);
  assert.equal(preview.omittedItems, 0);
  assert.equal(preview.items[0].afterTruncated, false);
  assert.equal(preview.items[0].afterText.length, 20000);
  assert.equal(preview.items[0].afterText, longText);
  assert.equal(preview.items[0].afterLength, 20000);
  assert.equal(preview.items[60].afterText, "第 59 条");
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
  assert.equal(projected.lastRequest.items.length, 5);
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
  assert.equal(projected.recentRequests[0].items.length, 2);
  assert.ok(projected.recentRequests[0].items.some((it) => /\[REDACTED_/.test(it.afterText)));
  assert.ok(projected.recentRequests[0].items.some((it) => /\[HIDDEN_/.test(it.beforeText)));
  assert.equal(projected.recentRequests[projected.recentRequests.length - 1].items[0].afterText, "第 2 条命中消息");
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

test("快照字符串池跨请求去重：相同内容只存一份", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pirten-req-pool-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const rt = createPirtenHooksRuntime({ rootDir: tempRoot, disableBackgroundTick: true, notifyTransport: () => {} });
  t.after(() => rt.dispose());
  const marker = "SHARED-MARKER-9f3a-";
  const longMarker = marker.repeat(20);
  // 两条请求都带同一段共享长指令 + 同一段用户消息，并且都命中脱敏（因此两条都会进列表）
  const body = {
    model: "pirten/gpt-6.3-astra",
    instructions: longMarker,
    input: [
      { role: "user", content: marker + "hello" },
      { role: "user", content: "Authorization: Bearer " + sample }
    ]
  };
  await rt.onRequest(body, { session: "pool", provider: "pirten", model: "pirten/gpt-6.3-astra" });
  await rt.onRequest(body, { session: "pool", provider: "pirten", model: "pirten/gpt-6.3-astra" });

  const snapText = fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8");
  assert.equal(snapText.split(longMarker).length - 1, 1);
  assert.doesNotMatch(snapText, /synthetic-only/);
  const sandboxWindow = {};
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(snapText, sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const snap = sandboxWindow.__PIRTEN_LIVE_STATE__;
  assert.equal(snap.recentRequests.length, 2);
  assert.equal(snap.recentRequests[0].items[1].a, snap.recentRequests[1].items[1].a);
  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, {});
  assert.equal(projected.recentRequests[0].items[1].afterText, marker + "hello");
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

test("面板结构：左右并排对比、请求下拉条、脱敏占位符标红", () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "index.html"), "utf8");
  assert.match(html, /<select id="requestSelect"/);
  assert.match(html, /原始请求（敏感值已隐藏）/);
  assert.match(html, /脱敏后（实际发出）/);
  assert.equal(html.includes("btnReqViewAfter"), false);
  assert.equal(html.includes("btnReqViewBefore"), false);

  const app = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "app.js"), "utf8");
  assert.match(app, /vm\.recentRequests/);
  assert.match(app, /buildRequestCell\("before"/);
  assert.match(app, /buildRequestCell\("after"/);
  assert.doesNotMatch(app, /requestViewMode|btnReqViewAfter|btnReqViewBefore/);
  // 前端同样只列出命中脱敏的请求（防御旧快照里混入未命中的请求）
  assert.match(app, /redactedTotal/);
  assert.match(app, /只列出命中脱敏的请求/);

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
  // 默认折叠：system/developer 指令不显示正文，其余长内容只显示前 3 行，展开后完整显示
  assert.match(css, /\.req-item\.is-system:not\(\.is-expanded\)\s+\.req-pair\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.req-item:not\(\.is-expanded\):not\(\.is-system\)\s+\.req-cell-text\s*\{[^}]*max-height/);

  // 折叠/展开交互
  assert.match(html, /id="btnReqExpandAll"/);
  assert.match(html, /id="btnReqCollapseAll"/);
  assert.match(app, /expandedRequestItems/);
  assert.match(app, /toggleRequestItem/);
  assert.match(app, /setAllRequestItemsExpanded/);
  assert.match(app, /isSystem/);
  assert.match(app, /req-toggle/);

  // 默认差异模式：只渲染有变化的条目和脱敏点附近片段；完整请求由用户主动切换
  assert.match(html, /id="btnReqToggleFull"/);
  assert.match(html, /查看完整请求/);
  assert.match(app, /let showFullRequest = false/);
  assert.match(app, /const visibleItems/);
  assert.match(app, /UI\.buildRedactionExcerpt/);
  assert.match(app, /展开完整段落/);
  assert.match(css, /\.request-panel\.is-diff-mode \.request-items\s*\{[^}]*max-height:\s*none/);
  assert.match(css, /\.request-panel\.is-diff-mode \.req-cell-meta\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.request-panel\.is-diff-mode \.req-item \.req-cell-text\s*\{[^}]*max-height:\s*none/);
  assert.match(css, /\.req-full-text\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.req-item\.has-excerpt\.is-expanded \.req-full-text\s*\{[^}]*display:\s*block/);
});
