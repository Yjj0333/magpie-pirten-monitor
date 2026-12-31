import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { onProvider, normalizeRedactProviders } from "../pirten.redaction.middleware.mjs";
import { createPirtenHooksRuntime } from "../pirten.hooks.mjs";
import { createInitialState, recordRedactionPreview, buildDashboardViewModel } from "../src/analyzer.mjs";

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
  assert.equal(res.requestPreview.provider, "shu");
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

test("端到端钩子：勾选多个供应商后，各自的请求都会生成预览并写进快照", async (t) => {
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
  assert.equal(snap.recentRequests.length, 2);
  assert.deepEqual(Array.from(snap.recentRequests.map((r) => r.provider)), ["pirten", "shu"]);
  assert.deepEqual(Array.from(snap.options.redactProviders), ["pirten", "shu"]);
  assert.deepEqual(Array.from(snap.redaction.providers), ["pirten", "shu"]);
  assert.doesNotMatch(JSON.stringify(snap), /synthetic-only/);

  const projected = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, {});
  assert.equal(projected.recentRequests[0].provider, "pirten");
  assert.equal(projected.recentRequests[1].provider, "shu");
  assert.deepEqual(Array.from(projected.redaction.providers), ["pirten", "shu"]);
  // 面板选项覆盖快照选项时，redaction.providers 跟随面板勾选
  const projected2 = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, { redactProviders: ["shu"] });
  assert.deepEqual(Array.from(projected2.redaction.providers), ["shu"]);
  const projected3 = sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(snap, { redactProviders: [] });
  assert.deepEqual(Array.from(projected3.redaction.providers), []);
});

test("面板结构：脱敏供应商多选列表读取自 Magpie providers:list，主面板状态条与设置抽屉各有一处并保持同步", () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "index.html"), "utf8");
  // 设置抽屉内的供应商多选
  assert.match(html, /id="redactProviderList"/);
  assert.match(html, /id="btnReloadProviders"/);
  assert.match(html, /id="redactProviderStatus"/);
  // 主面板「发前脱敏状态」条内的供应商多选（无需打开抽屉也能看到）
  const stripStart = html.indexOf('id="redactionStrip"');
  const stripEnd = html.indexOf("</section>", stripStart);
  const stripHtml = html.slice(stripStart, stripEnd);
  assert.match(stripHtml, /id="redactProviderListMain"/);
  assert.match(stripHtml, /id="btnReloadProvidersMain"/);
  assert.match(stripHtml, /id="redactProviderStatusMain"/);
  // 设置抽屉紧跟在顶栏之后，避免被长长的请求数据对比面板挤到页面底部
  const drawerAt = html.indexOf('id="settingsDrawer"');
  const ledgerAt = html.indexOf('class="ledger-strip"');
  const requestPanelAt = html.indexOf('id="requestPanel"');
  const headerEndAt = html.indexOf("</header>");
  assert.ok(headerEndAt >= 0 && drawerAt > headerEndAt && drawerAt < ledgerAt, "设置抽屉应位于顶栏与总览区之间");
  assert.ok(drawerAt < requestPanelAt, "设置抽屉应在请求数据对比面板之前");

  const app = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "app.js"), "utf8");
  assert.match(app, /read\("providers:list"\)/);
  assert.match(app, /redactProviders/);
  assert.match(app, /data-provider-id/);
  assert.match(app, /REDACT_PROVIDER_LIST_IDS\s*=\s*\[\s*"redactProviderListMain",\s*"redactProviderList"\s*\]/);
  assert.match(app, /scrollIntoView/);

  const css = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "styles.css"), "utf8");
  assert.match(css, /\.redact-provider-list\s*\{/);
  assert.match(css, /\.redact-provider-item\b/);
  assert.match(css, /\.redaction-provider-row\s*\{/);
});

test("监控供应商：顶栏与设置抽屉都有单选下拉，切换自动保存且独立于脱敏多选", () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "index.html"), "utf8");
  assert.match(html, /<select id="monitorProviderSelect"/);
  assert.match(html, /<select id="optProviderId"/);
  assert.doesNotMatch(html, /<input[^>]+id="optProviderId"/);
  assert.match(html, /id="monitorProviderAutoSaveHint"/);
  const headerEnd = html.indexOf("</header>");
  const topbarSelect = html.indexOf('id="monitorProviderSelect"');
  assert.ok(topbarSelect >= 0 && topbarSelect < headerEnd, "监控供应商下拉应直接位于顶栏");

  const app = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "app.js"), "utf8");
  assert.match(app, /MONITOR_PROVIDER_SELECT_IDS\s*=\s*\[\s*"monitorProviderSelect",\s*"optProviderId"\s*\]/);
  assert.match(app, /function renderMonitorProviderSelects/);
  assert.match(app, /function onMonitorProviderChange/);
  assert.match(app, /persistOptionsAndRender\(\{ providerId: providerId \}\)/);
  assert.match(app, /read\("providers:list"\)/);

  const css = fs.readFileSync(path.join(PROJECT_ROOT, "ui", "styles.css"), "utf8");
  assert.match(css, /\.monitor-provider-control\s*\{/);
  assert.match(css, /\.monitor-provider-select\s*\{/);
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
  const project = (providerId) => sandboxWindow.PirtenSharedUI.projectViewModelWithOptions(raw, {
    providerId,
    redactProviders: ["pirten"]
  });
  const ai = project("ai");
  assert.deepEqual(Array.from(ai.activeSessions, s => s.id), ["ai-session"]);
  assert.equal(ai.summary.todayTotal, 1);
  assert.deepEqual(Array.from(ai.globalAlerts, a => a.provider), ["ai"]);
  assert.deepEqual(Array.from(ai.redaction.providers), ["pirten"]);
  const pirten = project("pirten");
  assert.deepEqual(Array.from(pirten.activeSessions, s => s.id), ["pirten-session"]);
  assert.deepEqual(Array.from(pirten.globalAlerts, a => a.provider), ["pirten"]);
  assert.deepEqual(Array.from(pirten.redaction.providers), ["pirten"]);
});
