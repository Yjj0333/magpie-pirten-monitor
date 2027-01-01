/**
 * Magpie 异步请求旁路观察钩子入口 (magpie.hooks)
 *
 * 铁律：
 * - 默认只读旁路观察，onResponse 永远返回 undefined；onRequest 仅在一种情况下改写请求副本：
 *   发往 Pirten 的 compact 压缩请求若携带不被上游支持的 reasoning.effort="disabled"，仅将该字段修正为
 *   "high"（不改模型、头部、工具列表与任何文本内容，防止自动压缩必现 HTTP 400「优化已中断」）。
 * - 普通对话请求绝不改动 reasoning，保护 Persistent 持久思考模式；任何内部异常全部就地吞掉降级。
 */

import os from "node:os";
import path from "node:path";
import { fixCompactReasoningEffort } from "./src/compact-guard.mjs";
import {
  normalizeOptions,
  recordGatewayRequest,
  recordGatewayResponse,
  recordRedactionPreview,
  applyUserOptionMutations
} from "./src/analyzer.mjs";
import { syncSessionIdentityFromRollouts } from "./src/reconcile.mjs";
import {
  PLUGIN_ROOT,
  loadPersistedState,
  persistStateAndSnapshot
} from "./src/store.mjs";
import { dispatchDesktopNotifications } from "./src/notifier.mjs";
import { createAutoHandoffManager } from "./src/auto-handoff.mjs";

export const REQUEST_PREVIEW_HISTORY_LIMIT = 15;
// 这些提醒键在插件宿主每次启动后允许对「仍未归档且仍超线」的会话再提醒一次，
// 否则历史上已经消耗过提醒键的会话在打开开关后永远不会再响。
const REARMABLE_NOTIFY_KEYS = ["HANDOFF_WARN", "LIMIT_DANGER"];

export function createPirtenHooksRuntime(config = {}) {
  const rootDir = config.rootDir || PLUGIN_ROOT;
  const clock = typeof config.now === "function" ? config.now : () => Date.now();
  const notifyTransport = config.notifyTransport;
  const disableBackgroundTick = Boolean(config.disableBackgroundTick);
  const rearmThresholdNotifications = config.rearmThresholdNotifications !== false;
  const notifyLogFile = config.notifyLogFile === false ? "" : path.join(rootDir, "data", "notify.log");

  let latestOptions = normalizeOptions(Object.assign({}, config.initialOptions || {}, { autoHandoffApproveId: "" }));
  const state = loadPersistedState(rootDir, clock());
  const ctxRequestMap = new WeakMap();
  // 最近若干次「命中脱敏」的请求可视化预览（仅存内存、只写进 ui/live-state.js 快照，不写 state.json）
  // 最新的一条排在最前面；超出上限时丢弃最旧的。未命中脱敏的请求不进列表，避免把 15 条额度浪费在无命中的请求上。
  const recentRequestPreviews = [];
  let previewSeq = 0;
  let thresholdKeysRearmed = false;
  let identitySyncedOnce = false;
  const resolvedCodexHome = config.codexHome || path.join(config.home || os.homedir(), ".codex");
  const autoHandoff = config.autoHandoffManager || createAutoHandoffManager({
    rootDir,
    now: clock,
    home: config.home,
    codexHome: config.codexHome,
    env: config.env,
    executor: config.handoffExecutor,
    onChange: () => {
      try { writeSnapshot(latestOptions, clock()); } catch { /* 自动交接状态写快照失败不影响网关 */ }
    }
  });

  function writeSnapshot(opts, now) {
    try {
      syncSessionIdentityFromRollouts(state, resolvedCodexHome, now, { force: !identitySyncedOnce });
      identitySyncedOnce = true;
    } catch { /* 补齐会话识别信息失败绝不影响快照写入 */ }
    return persistStateAndSnapshot(state, opts, rootDir, now, {
      lastRequest: recentRequestPreviews[0] || null,
      recentRequests: recentRequestPreviews,
      autoHandoff: autoHandoff.getView()
    });
  }

  // 插件宿主每次启动后只做一次：把未归档会话上已经用掉的交接提醒键清掉，
  // 这样「已超线但仍在跑」的会话在下一条请求时还能再提醒一次（配合提示音更不容易漏）。
  function rearmThresholdNotificationsOnce(opts) {
    if (thresholdKeysRearmed) return;
    thresholdKeysRearmed = true;
    if (!rearmThresholdNotifications || opts.desktopNotifications === false) return;
    const archivedSet = new Set(Array.isArray(opts.archivedSessions) ? opts.archivedSessions : []);
    for (const session of Object.values(state.sessions || {})) {
      if (!session || !opts.monitorProviders.includes(session.provider)) continue;
      if (session.archived || archivedSet.has(session.id)) continue;
      if (!Array.isArray(session.notifiedKeys)) continue;
      session.notifiedKeys = session.notifiedKeys.filter((key) => !REARMABLE_NOTIFY_KEYS.includes(key));
    }
  }

  // 启动时先应用保存的自动交接配置；preview 模式只诊断和监听，不执行任何进程。
  autoHandoff.configure(latestOptions, state);

  // 启动时立即生成一份最新前端快照，确保刚打开 Magpie 面板就有初始状态可读
  try {
    writeSnapshot(latestOptions, clock());
  } catch {
    // ignore startup snapshot write failure
  }

  // 每 30 秒静默刷新一次快照时间戳，以便「未满 15 轮闲置超 15 分钟抢救提醒」在无新请求时也能自动浮现
  let idleTimer = null;
  if (!disableBackgroundTick) {
    idleTimer = setInterval(() => {
      try {
        autoHandoff.tick(state);
        if (Object.keys(state.sessions || {}).length > 0) {
          writeSnapshot(latestOptions, clock());
        }
      } catch {
        // ignore periodic snapshot error
      }
    }, 30_000);
    idleTimer.unref?.();
  }

  function syncOptionsFromCtx(ctx, allowApproval = false) {
    if (ctx && ctx.options && typeof ctx.options === "object") {
      latestOptions = normalizeOptions(ctx.options);
      if (!allowApproval) latestOptions.autoHandoffApproveId = "";
      applyUserOptionMutations(state, latestOptions, clock());
      autoHandoff.configure(latestOptions, state);
    }
    return latestOptions;
  }

  function notifyOptions(opts) {
    return {
      desktopNotifications: opts.desktopNotifications,
      notificationSound: opts.notificationSound,
      logFile: notifyLogFile,
      customTransport: notifyTransport
    };
  }

  async function onRequest(body, ctx) {
    try {
      const now = clock();
      const opts = syncOptionsFromCtx(ctx);
      rearmThresholdNotificationsOnce(opts);
      const res = recordGatewayRequest(state, body, ctx, opts, now);
      if (res.tracked && res.requestId && ctx && typeof ctx === "object") {
        ctxRequestMap.set(ctx, res.requestId);
      }
      // 网关中间件之前先预演一次同规则脱敏，只记录“是否/会脱敏几处”用于面板可视化。
      // 与中间件一致：只对 options.redactProviders 里勾选的供应商预演（默认仅 pirten），不随 providerId 变化。
      const redactionPreview = recordRedactionPreview(state, body, ctx, opts, now);
      // 只有真正命中脱敏的请求才进「请求数据对比」列表；未命中的请求只更新状态条统计。
      if (redactionPreview && redactionPreview.requestPreview && redactionPreview.changed === true) {
        const preview = redactionPreview.requestPreview;
        previewSeq += 1;
        preview.id = now + "-" + previewSeq;
        recentRequestPreviews.unshift(preview);
        if (recentRequestPreviews.length > REQUEST_PREVIEW_HISTORY_LIMIT) {
          recentRequestPreviews.length = REQUEST_PREVIEW_HISTORY_LIMIT;
        }
      }
      if (res.tracked) {
        // 请求一进入就重新评估，让自动交接立即显示“原会话运行中”，而不是停留在旧状态。
        autoHandoff.tick(state);
      }
      if (res.tracked || redactionPreview.recorded) {
        writeSnapshot(opts, now);
      }
      if (res.tracked) {
        dispatchDesktopNotifications(res.notifications, notifyOptions(opts));
      }
      // 唯一允许改写的请求参数：Pirten compact 压缩请求的 reasoning.effort="disabled" -> "high"。
      // 普通对话返回 undefined 不改写，保持 Persistent 映射不受影响。
      const fixed = fixCompactReasoningEffort(body, ctx);
      if (fixed) {
        state.compactEffortGuard = {
          count: Number(state.compactEffortGuard?.count || 0) + 1,
          lastAt: now
        };
        writeSnapshot(opts, now);
        return fixed;
      }
    } catch {
      // 严守零干扰原则：钩子内部任何异常绝不向外抛出
    }
    return undefined;
  }

  async function onResponse(reply, ctx) {
    try {
      const now = clock();
      const opts = syncOptionsFromCtx(ctx);
      const boundReqId = ctx && typeof ctx === "object" ? ctxRequestMap.get(ctx) || null : null;
      if (!boundReqId) return undefined;
      ctxRequestMap.delete(ctx);
      const res = recordGatewayResponse(state, reply, ctx, opts, now, boundReqId);
      if (res.tracked) {
        // 响应结束即解除“运行中”，立刻按最新预警状态、HANDOFF 内容和全自动基线重新评估。
        autoHandoff.tick(state);
        writeSnapshot(opts, now);
        dispatchDesktopNotifications(res.notifications, notifyOptions(opts));
      }
    } catch {
      // 严守零干扰原则
    }
    return undefined;
  }

  function updateOptions(rawOptions = {}, allowApproval = true) {
    const opts = syncOptionsFromCtx({ options: rawOptions }, allowApproval);
    writeSnapshot(opts, clock());
    return autoHandoff.getView();
  }

  function dispose() {
    autoHandoff.dispose();
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
  }

  return {
    state,
    onRequest,
    onResponse,
    updateOptions,
    autoHandoff,
    dispose
  };
}

let defaultRuntime = null;
function getDefaultRuntime() {
  if (!defaultRuntime) {
    defaultRuntime = createPirtenHooksRuntime();
  }
  return defaultRuntime;
}

// 在非 node --test 环境下（即真实被 Magpie Bun 插件宿主加载时），预初始化以立即生成初始快照
if (!process.env.NODE_TEST_CONTEXT && !process.execArgv.includes("--test") && !process.argv.includes("--test")) {
  getDefaultRuntime();
}

export async function updatePirtenMonitorOptions(options = {}, { allowApproval = true } = {}) {
  return getDefaultRuntime().updateOptions(options, allowApproval);
}

export async function onRequest(body, ctx) {
  return getDefaultRuntime().onRequest(body, ctx);
}

export async function onResponse(reply, ctx) {
  return getDefaultRuntime().onResponse(reply, ctx);
}
