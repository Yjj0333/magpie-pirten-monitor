import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { onProvider, normalizeRedactProviders } from "../pirten.redaction.middleware.mjs";
import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";
import { createInitialState, recordRedactionPreview, recordGatewayRequest, buildDashboardViewModel, normalizeOptions } from "../src/analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const sample = "synthetic-only-".repeat(3);

test("normalizeRedactProviders：未设置回退 pirten，显式数组去重小写，空数组表示不脱敏任何供应商", () => {
  assert.deepEqual(normalizeRedactProviders(undefined), ["pirten"]);
  assert.deepEqual(normalizeRedactProviders(null), ["pirten"]);
  assert.deepEqual(normalizeRedactProviders("shu"), ["pirten"]);
  assert.deepEqual(normalizeRedactProviders([]), []);
  assert.deepEqual(normalizeRedactProviders([" Shu ", "shu", "", 42, "PIRTEN"]), ["shu", "pirten"]);
});

test("中间件按 redactProviders 选择供应商：勾选的脱敏，未勾选的原样透传", () => {
  const secret = { input: [{ role: "user", content: "Authorization: Bearer " + sample }] };
  const shuCtx = (options) => ({ provider: { id: "shu" }, path: "/v1/responses", options });

  // 默认（未设置 redactProviders）只脱敏 pirten，shu 原样透传
  assert.equal(onProvider(secret, shuCtx({})), undefined);
  // 勾选 shu 后，shu 的请求副本会被脱敏，原请求不变
  const original = structuredClone(secret);
  const redacted = onProvider(secret, shuCtx({ redactProviders: ["pirten", "shu"] }));
  assert.ok(redacted && redacted !== secret);
  assert.doesNotMatch(JSON.stringify(redacted), /synthetic-only/);
  assert.deepEqual(secret, original);
  // 取消勾选 pirten 后，pirten 不再脱敏
  assert.equal(onProvider(secret, { provider: { id: "pirten" }, path: "/v1/responses", options: { redactProviders: ["shu"] } }), undefined);
  // 全部取消：任何供应商都不脱敏
  assert.equal(onProvider(secret, { provider: { id: "pirten" }, path: "/v1/responses", options: { redactProviders: [] } }), undefined);
  assert.equal(onProvider(secret, shuCtx({ redactProviders: [] })), undefined);
  // 总开关关闭时，勾选了也不脱敏
  assert.equal(onProvider(secret, shuCtx({ pirtenRedactionEnabled: false, redactProviders: ["pirten", "shu"] })), undefined);
  // 大小写与空格不影响匹配
  assert.ok(onProvider(secret, shuCtx({ redactProviders: [" SHU "] })) !== undefined);
});

test("脱敏预演与面板状态跟随 redactProviders：记录请求来自哪个供应商", () => {
  const state = createInitialState(1000);
  const shuBody = { model: "shu/gpt-6.3-astra", input: [{ role: "user", content: "Authorization: Bearer " + sample }] };
  const shuCtx = { model: "shu/gpt-6.3-astra", path: "/v1/responses", provider: "shu" };

  // 未勾选 shu：不记录
  assert.equal(recordRedactionPreview(state, shuBody, shuCtx, {}, 2000).recorded, false);
  // 勾选 shu：记录，并带上 provider
  const res = recordRedactionPreview(state, shuBody, shuCtx, { redactProviders: ["pirten", "shu"] }, 2000);
  assert.equal(res.recorded, true);
  assert.equal(Object.prototype.hasOwnProperty.call(res, "requestPreview"), false);
  assert.equal(state.redaction.lastProvider, "shu");
  assert.equal(state.redaction.redactedRequests, 1);
  // 取消勾选 pirten：pirten 请求不再记录
  const pirtenBody = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "Authorization: Bearer " + sample }] };
  assert.equal(
    recordRedactionPreview(state, pirtenBody, { model: "pirten/gpt-6.3-astra", path: "/v1/responses" }, { redactProviders: ["shu"] }, 3000).recorded,
    false
  );
  assert.equal(state.redaction.checkedRequests, 1);

  const vmShu = buildDashboardViewModel(state, { redactProviders: ["pirten", "shu"] }, 3000);
  assert.deepEqual(vmShu.options.redactProviders, ["pirten", "shu"]);
  assert.deepEqual(vmShu.redaction.providers, ["pirten", "shu"]);
  assert.equal(vmShu.redaction.lastProvider, "shu");

  const vmDefault = buildDashboardViewModel(state, {}, 3000);
  assert.deepEqual(vmDefault.options.redactProviders, ["pirten"]);
  assert.deepEqual(vmDefault.redaction.providers, ["pirten"]);
});

test("端到端钩子：勾选多个供应商后，各自的请求都会累计脱敏次数并写进快照", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-redact-providers-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const rt = createPirtenHooksRuntime({
    rootDir: tempRoot,
    now: () => 1_700_000_000_000,
    disableBackgroundTick: true,
    notifyTransport: () => {}
  });
  t.after(() => rt.dispose());

  const options = { redactProviders: ["pirten", "shu"] };
  const shuBody = { model: "shu/gpt-6.3-astra", input: [{ role: "user", content: "Authorization: Bearer " + sample }] };
  await rt.onRequest(shuBody, { session: "sess_shu", provider: "shu", model: "shu/gpt-6.3-astra", options });
  // 未勾选的供应商（other）不生成预览、不计数
  await rt.onRequest(
    { model: "other/gpt-6.3-astra", input: [{ role: "user", content: "Authorization: Bearer " + sample }] },
    { session: "sess_other", provider: "other", model: "other/gpt-6.3-astra", options }
  );
  await rt.onRequest(
    { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "Authorization: Bearer " + sample }] },
    { session: "sess_pirten", provider: "pirten", model: "pirten/gpt-6.3-astra", options }
  );

  assert.equal(rt.state.redaction.checkedRequests, 2);
  assert.equal(rt.state.redaction.redactedRequests, 2);

  const sandboxWindow = { document: { documentElement: { setAttribute() {} } }, matchMedia: null };
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(tempRoot, "ui", "live-state.js"), "utf8"), sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const snap = sandboxWindow.__PIRTEN_LIVE_STATE__;
  assert.equal(snap.redaction.checkedRequests, 2);
  assert.equal(snap.redaction.redactedRequests, 2);
  assert.equal(snap.redaction.lastProvider, "pirten");
  assert.deepEqual(Array.from(snap.options.redactProviders), ["pirten", "shu"]);
  assert.deepEqual(Array.from(snap.redaction.providers), ["pirten", "shu"]);
  assert.doesNotMatch(JSON.stringify(snap), /synthetic-only/);
  assert.equal(Object.prototype.hasOwnProperty.call(snap, "recentRequests"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snap, "lastRequest"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snap, "requestStrings"), false);

  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, {});
  assert.equal(projected.redaction.redactedRequests, 2);
  assert.deepEqual(Array.from(projected.redaction.providers), ["pirten", "shu"]);
  // 面板选项覆盖快照选项时，redaction.providers 跟随面板勾选
  const projected2 = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, { redactProviders: ["shu"] });
  assert.deepEqual(Array.from(projected2.redaction.providers), ["shu"]);
  const projected3 = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, { redactProviders: [] });
  assert.deepEqual(Array.from(projected3.redaction.providers), []);
});

test("面板结构：脱敏供应商只在主面板保留一组多选，设置抽屉保留总开关", () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "index.html"), "utf8");
  // 主面板「发前脱敏状态」条内的唯一供应商多选，无需打开抽屉即可操作
  const stripStart = html.indexOf('id="redactionStrip"');
  const stripEnd = html.indexOf("</section>", stripStart);
  const stripHtml = html.slice(stripStart, stripEnd);
  assert.match(stripHtml, /id="redactProviderListMain"/);
  assert.match(stripHtml, /id="btnReloadProvidersMain"/);
  assert.match(stripHtml, /id="redactProviderStatusMain"/);
  assert.doesNotMatch(html, /id="redactProviderList"/);
  assert.doesNotMatch(html, /id="redactProviderStatus"/);
  assert.doesNotMatch(html, /id="btnReloadProviders"/);
  assert.match(html, /id="optPirtenRedaction"/);
  // 设置抽屉紧跟在顶栏之后，位于总览区上方；请求数据对比面板已移除
  const drawerAt = html.indexOf('id="settingsDrawer"');
  const ledgerAt = html.indexOf('class="ledger-strip"');
  const headerEndAt = html.indexOf("</header>");
  assert.ok(headerEndAt >= 0 && drawerAt > headerEndAt && drawerAt < ledgerAt, "设置抽屉应位于顶栏与总览区之间");
  assert.equal(html.includes('id="requestPanel"'), false);

  const app = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "app.js"), "utf8");
  assert.match(app, /read\("providers:list"\)/);
  assert.match(app, /redactProviders/);
  assert.match(app, /data-provider-id/);
  assert.match(app, /REDACT_PROVIDER_LIST_IDS\s*=\s*\[\s*"redactProviderListMain"\s*\]/);
  assert.match(app, /scrollIntoView/);

  const css = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "styles.css"), "utf8");
  assert.match(css, /\.redact-provider-list\s*\{/);
  assert.match(css, /\.redact-provider-item\b/);
  assert.match(css, /\.redaction-provider-row\s*\{/);
});

test("监控供应商：顶栏与设置抽屉都有同步多选列表，勾选自动保存且独立于脱敏多选", () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "index.html"), "utf8");
  assert.match(html, /id="monitorProviderList"/);
  assert.match(html, /id="optMonitorProviderList"/);
  assert.match(html, /<details[^>]+id="monitorProviderDropdown"/);
  assert.match(html, /<summary id="monitorProviderSummary"/);
  assert.doesNotMatch(html, /<select id="monitorProviderSelect"/);
  assert.doesNotMatch(html, /id="optProviderId"/);
  assert.match(html, /id="monitorProviderAutoSaveHint"/);
  const headerEnd = html.indexOf("</header>");
  const topbarList = html.indexOf('id="monitorProviderList"');
  assert.ok(topbarList >= 0 && topbarList < headerEnd, "监控供应商多选应直接位于顶栏");

  const app = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "app.js"), "utf8");
  assert.match(app, /MONITOR_PROVIDER_LIST_IDS\s*=\s*\[\s*"monitorProviderList",\s*"optMonitorProviderList"\s*\]/);
  assert.match(app, /function renderMonitorProviderLists/);
  assert.match(app, /function onMonitorProviderToggle/);
  assert.match(app, /persistOptionsAndRender\(\{ monitorProviders: monitorProviders, providerId: monitorProviders\[0\] \}\)/);
  assert.match(app, /至少需要保留一个监控供应商/);
  assert.match(app, /read\("providers:list"\)/);

  const css = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "styles.css"), "utf8");
  assert.match(css, /\.monitor-provider-control\s*\{/);
  assert.match(css, /\.monitor-provider-popover\s*\{/);
  assert.match(css, /\.monitor-provider-settings-list\s*\{/);
});

test("切换监控供应商即时重算会话和提醒，不改变脱敏供应商选择", () => {
  const sandboxWindow = { document: { documentElement: { setAttribute() {} } }, matchMedia: null };
  sandboxWindow.window = sandboxWindow;
  vm.createContext(sandboxWindow);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, "ui", "shared-ui.js"), "utf8"), sandboxWindow);
  const now = Date.now();
  const makeSession = (id, provider) => ({
    id, provider, kind: "conversation", createdAt: now - 1000, lastActivityAt: now,
    userTurns: 2, conservativeRounds: 15, strictTurns: 15, totalCalls: 3, inputTokens: 100,
    inFlightCount: 0, archived: false, alerts: [], countSource: "client"
  });
  const raw = {
    generatedAt: now,
    sessions: [makeSession("pirten-session", "pirten"), makeSession("ai-session", "ai")],
    allGlobalAlerts: [
      { provider: "pirten", title: "pirten 提醒", timestamp: now },
      { provider: "ai", title: "ai 提醒", timestamp: now }
    ]
  };
  const project = (monitorProviders) => sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(raw, {
    monitorProviders,
    providerId: monitorProviders[0],
    redactProviders: ["pirten"]
  });
  const ai = project(["ai"]);
  assert.deepEqual(Array.from(ai.activeSessions, s => s.id), ["ai-session"]);
  assert.equal(ai.summary.todayTotal, 1);
  assert.deepEqual(Array.from(ai.globalAlerts, a => a.provider), ["ai"]);
  assert.deepEqual(Array.from(ai.redaction.providers), ["pirten"]);
  const pirten = project(["pirten"]);
  assert.deepEqual(Array.from(pirten.activeSessions, s => s.id), ["pirten-session"]);
  assert.deepEqual(Array.from(pirten.globalAlerts, a => a.provider), ["pirten"]);
  assert.deepEqual(Array.from(pirten.redaction.providers), ["pirten"]);

  const both = project(["pirten", "ai"]);
  assert.equal(both.activeSessions.length, 2);
  assert.equal(both.summary.todayTotal, 2);
  assert.deepEqual(Array.from(both.globalAlerts, a => a.provider).sort(), ["ai", "pirten"]);
  assert.deepEqual(Array.from(both.redaction.providers), ["pirten"], "监控多选不能修改脱敏范围");

  const legacy = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(raw, {
    providerId: "ai",
    redactProviders: ["pirten"]
  });
  assert.deepEqual(Array.from(legacy.options.monitorProviders), ["ai"]);
  assert.deepEqual(Array.from(legacy.activeSessions, s => s.id), ["ai-session"]);
});

test("监控多选配置规范化：兼容旧 providerId、去重小写且至少保留一个", () => {
  assert.deepEqual(normalizeOptions({ providerId: " AI " }).monitorProviders, ["ai"]);
  assert.deepEqual(normalizeOptions({ providerId: "pirten", monitorProviders: [" AI ", "ai", "PIRTEN"] }).monitorProviders, ["ai", "pirten"]);
  assert.deepEqual(normalizeOptions({ providerId: "ai", monitorProviders: [] }).monitorProviders, ["ai"]);
  assert.deepEqual(normalizeOptions({ monitorProviders: ["shu", "pirten"] }).monitorProviders, ["shu", "pirten"]);
});

test("后台同时采集多个监控供应商，同一客户端 ID 不串会话，未选供应商不计数", () => {
  const state = createInitialState(1000);
  const opts = { providerId: "pirten", monitorProviders: ["pirten", "ai"], redactProviders: [] };
  const makeBody = provider => ({ model: provider + "/gpt-6.3-astra", input: [{ role: "user", content: provider + " 合成任务" }] });
  const makeCtx = provider => ({ provider, model: provider + "/gpt-6.3-astra", session: "shared-client" });

  const p = recordGatewayRequest(state, makeBody("pirten"), makeCtx("pirten"), opts, 2000);
  const ai = recordGatewayRequest(state, makeBody("ai"), makeCtx("ai"), opts, 3000);
  assert.equal(p.tracked, true);
  assert.equal(ai.tracked, true);
  assert.equal(Object.keys(state.sessions).length, 2);
  assert.deepEqual(Object.values(state.sessions).map(s => s.provider).sort(), ["ai", "pirten"]);
  assert.equal(state.sessions[p.rootSessionId].id === state.sessions[ai.rootSessionId].id, false);

  const vm = buildDashboardViewModel(state, opts, 4000);
  assert.deepEqual(vm.options.monitorProviders, ["pirten", "ai"]);
  assert.equal(vm.activeSessions.length, 2);
  assert.equal(vm.summary.todayTotal, 2);
  const aiOnly = buildDashboardViewModel(state, { ...opts, providerId: "ai", monitorProviders: ["ai"] }, 4000);
  assert.deepEqual(aiOnly.activeSessions.map(s => s.provider), ["ai"]);

  const unrelated = recordGatewayRequest(state, makeBody("shu"), { ...makeCtx("shu"), session: "other-client" }, opts, 5000);
  assert.equal(unrelated.tracked, false);
  const switched = recordGatewayRequest(state, makeBody("shu"), makeCtx("shu"), opts, 6000);
  assert.equal(switched.tracked, true, "已监控会话切到未选供应商时仍保留风险提醒");
  assert.equal(switched.requestId, null);
  assert.equal(Object.keys(state.sessions).length, 2);
});
