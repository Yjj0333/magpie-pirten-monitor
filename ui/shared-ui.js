/*
 * 前端共享桥接、主题同步、无网络沙箱轮询与本地选项即时投影层
 * 严格兼容 Magpie CSP：无 fetch/XHR、无内联脚本、无内联 style 属性
 */

(function () {
  const HANDOFF_WRITE_PROMPT =
    "当前会话已达到建议交接条件（70 轮 / 70 次调用预警线或 220K tokens 上下文阈值，满足任一即可）。请立即停止开启新的重构或扩展任务，将手头正在进行的最小改动收尾到可编译/可定位状态，并在项目根目录创建或覆盖写入 `HANDOFF.md`，必须完整包含以下 5 节（严禁写入任何真实 API Key、Token 或私钥）：\n\n" +
    "1. **当前总目标与验收标准**（一句话说明最终要做成什么、怎么算通过）\n" +
    "2. **已完成改动清单**（精确列出改过的文件路径、关键函数/符号与改动要点）\n" +
    "3. **已运行验证与真实结果**（已执行的命令、通过项、当前仍存在的失败点与原样报错摘要）\n" +
    "4. **未完成事项与下一步第一条指令**（按顺序写明新会话接手后立刻要做的 1~3 步）\n" +
    "5. **关键约束与已排雷结论**（明确不能碰的边界、已经试过但行不通的方案）\n\n" +
    "写完 `HANDOFF.md` 后请立即停下并告知我开新会话续接，不要再继续执行后续步骤。";

  const HANDOFF_RESUME_PROMPT = "阅读 HANDOFF.md 继续执行";

  const AGENTS_MD_TEMPLATE =
    "# 高通过率与多 Agent 避坑规则 + 70 轮/70 次自动交接规则（Codex CLI / AGENTS.md）\n\n" +
    "用 Codex CLI / 桌面版在 free.pirten.com 开发时，从分工到测试都遵守以下 6 条规则。长任务接近 70 轮 / 70 次调用交接预警线时，自动写好 `HANDOFF.md` 并提醒用户开新会话。\n\n" +
    "## 高通过率与多 Agent 避坑硬规则（6 条）\n\n" +
    "1. **在同一会话里完成开发和验证**。每个独立会话都要完成真实的端到端编程任务，从改代码到跑测试。至少 2 轮用户对话，助手回复和工具调用合计至少 15 轮（15 轮起达标，58–75 轮为榜单黄金加分区间）。单轮问答、只查一行或不用工具的短活并入主会话，不要单独开会话或刻意凑轮数。\n" +
    "2. **多 Agent 不重复派发**。并行时，每个会话负责独立的模块或子任务，范围互不重叠。不要把同一道题或完全相同的提示词发到多个会话反复跑。重复任务不计入通过奖励。\n" +
    "3. **不压缩上下文，不中途换模型**。关闭客户端的自动压缩，也不要手动压缩（`/compact`）。同一会话不要切到非本站模型继续开发。\n" +
    "4. **用官方编程客户端接入**。选用 Codex CLI、Claude Code、OpenCode 或 Cline。支持 Responses 的客户端请用 `/v1/responses`。新版 Codex 用户请在 `~/.codex/config.toml` 顶层设置 `approvals_reviewer = \"user\"`，改由用户审批，停用本站未开放的自动审批模型 `codex-auto-review`。\n" +
    "5. **保护密钥、凭据和私有代码**。提示词、命令行输出、日志、单元测试和交接文件中严禁出现真实 API Key、Token、PEM 私钥、个人敏感信息、公司私仓代码或公司和客户的保密资料。\n" +
    "6. **提前交接，别误点撤回**。接近 70 轮 / 70 次调用预警线或上下文接近 220K tokens 时，按下方流程写好 `HANDOFF.md`，提醒用户开新会话，避开 100 轮 / 100 次调用上限。在「我的质量」页，撤回标有「不重复计奖」的合格会话不影响通过率。撤回其他已通过或待定的会话会记为未通过，拉低通过率。\n\n" +
    "## 70 轮/70 次自动交接硬规则\n\n" +
    "1. **触发交接时机（满足任一条件即执行）**：当前会话助手轮次达到 **70 轮**，或累计调用达到 **70 次**，或输入上下文接近 **220K tokens**。\n" +
    "2. **交接动作**：将当前最小改动收尾，在项目根目录写入包含「当前总目标与验收标准、已完成改动清单、已运行验证与真实结果、未完成事项与下一步第一条指令、关键约束与已排雷结论」5 节的 `HANDOFF.md` 后停下，并提醒用户新开会话发送 `阅读 HANDOFF.md 继续执行`。\n";

  const DEFAULT_OPTS = {
    providerId: "pirten",
    monitorProviders: ["pirten"],
    targetModel: "gpt-6.3-astra",
    warnCalls: 70,
    dangerCalls: 95,
    maxCalls: 100,
    warnTurns: 70,
    dangerTurns: 95,
    maxTurns: 100,
    minUserTurns: 2,
    minQualifyRounds: 15,
    warnTokens: 220000,
    dangerTokens: 240000,
    maxTokens: 250000,
    idleRescueMinutes: 15,
    desktopNotifications: true,
    notificationSound: true,
    autoMergeSubagents: true,
    autoHandoffMode: "preview",
    autoHandoffBackend: "desktop",
    autoHandoffTriggerCalls: true,
    autoHandoffTriggerTokens: true,
    autoHandoffProjects: [],
    autoHandoffCodexPath: "",
    autoHandoffOrcaPath: "",
    autoHandoffOrcaSurface: "auto",
    autoHandoffApproveId: "",
    autoHandoffResetId: "",
    autoHandoffStopId: "",
    autoHandoffDisabledSessions: [],
    autoHandoffSessionLabels: {},
    pirtenRedactionEnabled: true,
    redactProviders: ["pirten"],
    archivedSessions: [],
    splitSessionIds: [],
    mergeSessionMap: {},
    clearBeforeTimestamp: 0
  };

  // 与中间件同一套规范化：非数组（未保存过）回退到默认 ["pirten"]；显式空数组表示不脱敏任何供应商。
  function normalizeRedactList(value) {
    if (!Array.isArray(value)) return ["pirten"];
    const seen = new Set();
    const out = [];
    for (const item of value) {
      const id = typeof item === "string" ? item.trim().toLowerCase() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  function normalizeMonitorList(value, fallbackProvider) {
    const fallback = String(fallbackProvider || "pirten").trim().toLowerCase() || "pirten";
    const source = Array.isArray(value) ? value : [fallback];
    const seen = new Set();
    const out = [];
    for (const item of source) {
      const id = typeof item === "string" ? item.trim().toLowerCase() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out.length > 0 ? out : [fallback];
  }

  function normalizeUiOptions(raw) {
    const opts = Object.assign({}, DEFAULT_OPTS, raw || {});
    for (const key of ["warnCalls", "dangerCalls", "maxCalls", "warnTurns", "dangerTurns", "maxTurns", "minUserTurns", "minQualifyRounds", "warnTokens", "dangerTokens", "maxTokens", "idleRescueMinutes"]) {
      const value = Number(opts[key]);
      const minimum = key.endsWith("Tokens") ? 1000 : 1;
      opts[key] = Number.isFinite(value) && value >= minimum ? value : DEFAULT_OPTS[key];
    }
    // 与后台一致：旧默认预警线（78/75 次、78/56 轮）迁移到现行 70% 预警线（70 次/70 轮），硬上限为 100 轮 / 100 次。
    if (opts.warnCalls === 78 || opts.warnCalls === 75) opts.warnCalls = DEFAULT_OPTS.warnCalls;
    if (opts.warnTurns === 78 || opts.warnTurns === 56) opts.warnTurns = DEFAULT_OPTS.warnTurns;
    if (opts.dangerTurns === 85 || opts.dangerTurns === 80) opts.dangerTurns = DEFAULT_OPTS.dangerTurns;
    opts.providerId = String(opts.providerId || "pirten").trim().toLowerCase() || "pirten";
    opts.monitorProviders = normalizeMonitorList(opts.monitorProviders, opts.providerId);
    opts.redactProviders = normalizeRedactList(opts.redactProviders);
    const handoffMode = String(opts.autoHandoffMode || "preview").trim().toLowerCase();
    opts.autoHandoffMode = ["preview", "semi", "auto"].includes(handoffMode) ? handoffMode : "preview";
    const handoffBackend = String(opts.autoHandoffBackend || "desktop").trim().toLowerCase();
    const singleBackend = ["orca", "orca-chat"].includes(handoffBackend)
      ? "orca"
      : ["terminal", "cli", "windows-terminal"].includes(handoffBackend) ? "terminal" : "desktop";
    const backends = [];
    if (Array.isArray(opts.autoHandoffBackends)) {
      for (const item of opts.autoHandoffBackends) {
        const s = String(item || "").trim().toLowerCase();
        const b = ["orca", "orca-chat"].includes(s) ? "orca" : ["terminal", "cli", "windows-terminal"].includes(s) ? "terminal" : "desktop";
        if (!backends.includes(b)) backends.push(b);
      }
    }
    if (backends.length > 0 && typeof opts.autoHandoffBackend === "string" && opts.autoHandoffBackend.trim() && singleBackend !== backends[0]) {
      backends.splice(0, backends.length, singleBackend);
    }
    if (backends.length === 0) backends.push(singleBackend);
    opts.autoHandoffBackends = backends;
    opts.autoHandoffBackend = backends[0];
    const handoffProjects = Array.isArray(opts.autoHandoffProjects) ? opts.autoHandoffProjects :
      typeof opts.autoHandoffProjects === "string" ? opts.autoHandoffProjects.split(/\r?\n/) : [];
    opts.autoHandoffProjects = handoffProjects.map(item => String(item).trim()).filter(Boolean).slice(0, 16);
    opts.autoHandoffCodexPath = typeof opts.autoHandoffCodexPath === "string" ? opts.autoHandoffCodexPath.trim() : "";
    opts.autoHandoffOrcaPath = typeof opts.autoHandoffOrcaPath === "string" ? opts.autoHandoffOrcaPath.trim() : "";
    const orcaSurface = String(opts.autoHandoffOrcaSurface || "auto").trim().toLowerCase();
    opts.autoHandoffOrcaSurface = ["auto", "chat", "terminal"].includes(orcaSurface) ? orcaSurface : "auto";
    opts.autoHandoffApproveId = typeof opts.autoHandoffApproveId === "string" ? opts.autoHandoffApproveId.trim() : "";
    opts.autoHandoffResetId = typeof opts.autoHandoffResetId === "string" ? opts.autoHandoffResetId.trim() : "";
    opts.autoHandoffStopId = typeof opts.autoHandoffStopId === "string" ? opts.autoHandoffStopId.trim() : "";
    opts.autoHandoffDisabledSessions = Array.isArray(opts.autoHandoffDisabledSessions)
      ? Array.from(new Set(opts.autoHandoffDisabledSessions.map(item => String(item || "").trim()).filter(Boolean))).slice(0, 256)
      : [];
    const rawLabels = opts.autoHandoffSessionLabels;
    if (rawLabels && typeof rawLabels === "object" && !Array.isArray(rawLabels)) {
      const labels = {};
      for (const [key, value] of Object.entries(rawLabels).slice(0, 64)) {
        const cleanKey = String(key || "").trim().slice(0, 64);
        const cleanValue = String(value || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 40);
        if (cleanKey && cleanValue) labels[cleanKey] = cleanValue;
      }
      opts.autoHandoffSessionLabels = labels;
    } else {
      opts.autoHandoffSessionLabels = {};
    }
    opts.maxCalls = Math.min(opts.maxCalls, 100);
    opts.warnCalls = Math.min(opts.warnCalls, opts.maxCalls);
    opts.dangerCalls = Math.min(opts.maxCalls, Math.max(opts.dangerCalls, opts.warnCalls));
    opts.maxTurns = Math.min(Number(opts.maxTurns) || 100, 100);
    opts.warnTurns = Math.min(opts.warnTurns, opts.maxTurns);
    opts.dangerTurns = Math.min(opts.maxTurns, Math.max(opts.dangerTurns, opts.warnTurns));
    opts.warnTokens = Math.min(opts.warnTokens, opts.maxTokens);
    opts.dangerTokens = Math.min(opts.maxTokens, Math.max(opts.dangerTokens, opts.warnTokens));
    return opts;
  }

  function applyTheme(themeObj) {
    const isDark =
      themeObj && typeof themeObj.dark === "boolean"
        ? themeObj.dark
        : window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
  }

  async function initMagpieBridge(onOptionsLoaded) {
    applyTheme(window.magpie && window.magpie.theme);
    if (window.magpie) {
      try {
        if (window.magpie.ready && typeof window.magpie.ready.then === "function") {
          const theme = await window.magpie.ready;
          applyTheme(theme || window.magpie.theme);
        }
        if (typeof window.magpie.onTheme === "function") {
          window.magpie.onTheme((t) => applyTheme(t));
        }
        if (window.magpie.options && typeof window.magpie.options.get === "function") {
          const saved = await window.magpie.options.get();
          if (saved && typeof saved === "object" && typeof onOptionsLoaded === "function") {
            onOptionsLoaded(saved);
          }
        }
      } catch {
        // standalone preview fallback
      }
    } else if (window.matchMedia) {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(null));
    }
  }

  async function savePluginOptions(nextOpts) {
    if (window.magpie && window.magpie.options && typeof window.magpie.options.set === "function") {
      await window.magpie.options.set(nextOpts);
      return true;
    }
    return false;
  }

  // 通过动态插入并销毁同源 <script src="./live-state.js?t=..."> 刷新快照（兼容 connect-src 'none'）
  function startSnapshotPolling(onUpdate, intervalMs) {
    let activeScript = null;
    window.__onPirtenLiveStateLoaded = function (data) {
      if (data && typeof onUpdate === "function") {
        onUpdate(data);
      }
    };

    if (window.__PIRTEN_LIVE_STATE__) {
      onUpdate(window.__PIRTEN_LIVE_STATE__);
    }

    function pollOnce() {
      if (activeScript && activeScript.parentNode) {
        activeScript.parentNode.removeChild(activeScript);
      }
      const script = document.createElement("script");
      script.src = "./live-state.js?t=" + Date.now();
      script.async = true;
      const cleanup = function () {
        if (script.parentNode) {
          script.parentNode.removeChild(script);
        }
        if (activeScript === script) {
          activeScript = null;
        }
      };
      script.addEventListener("load", cleanup);
      script.addEventListener("error", cleanup);
      activeScript = script;
      document.head.appendChild(script);
    }

    const timer = setInterval(pollOnce, intervalMs || 2500);
    return function stop() {
      clearInterval(timer);
    };
  }

function evaluateSessionStatus(session, options = {}, now = Date.now()) {
  const opts = normalizeUiOptions(options);
  const isBackground = session.kind === "background_memory";
  const countsKnown = session.countSource !== "unverified" && !session.mixedProviderHistory;
  const meetsLocalThreshold = !isBackground && countsKnown && session.userTurns >= opts.minUserTurns &&
    session.conservativeRounds >= opts.minQualifyRounds;
  const missingUserTurns = Math.max(0, opts.minUserTurns - session.userTurns);
  const missingRounds = Math.max(0, opts.minQualifyRounds - session.conservativeRounds);
  const idleMs = Math.max(0, now - session.lastActivityAt);
  const isRunning = session.inFlightCount > 0;
  const needsFollowUp = !isBackground && countsKnown && !session.archived && !meetsLocalThreshold &&
    session.totalCalls > 0 && !isRunning && idleMs >= opts.idleRescueMinutes * 60_000;
  const hasRisk = session.alerts.some(a => a.level === "warn" || a.level === "danger");
  const hasCriticalRisk = session.alerts.some(a => a.level === "danger");
  const isDangerLimit = session.totalCalls >= opts.dangerCalls || session.inputTokens >= opts.dangerTokens;
  const isWarnHandoff = session.totalCalls >= opts.warnCalls || session.inputTokens >= opts.warnTokens;
  const handoffReasons = [];
  if (session.totalCalls >= opts.warnCalls) handoffReasons.push(`请求尝试 ${session.totalCalls}/${opts.maxCalls}`);
  if (session.inputTokens >= opts.warnTokens) handoffReasons.push(`上下文 ${Math.round(session.inputTokens / 1000)}K tokens`);
  let level = "normal";
  let badgeText = "尚未满足本地计数条件";
  if (isBackground) badgeText = "后台记忆任务（按任务特征识别）";
  else if (!countsKnown) badgeText = "历史计数待校正";
  else if (meetsLocalThreshold) { level = "qualified"; badgeText = "达到本地计数条件"; }
  if (!isBackground && needsFollowUp) { level = "rescue"; badgeText = `待跟进 · 缺 ${missingUserTurns} 条用户消息 / ${missingRounds} 个回合`; }
  if (hasRisk) { level = "warn"; badgeText = "存在风险提醒"; }
  if (isWarnHandoff) { level = "warn"; badgeText = "已到交接预警线"; }
  if (hasCriticalRisk || isDangerLimit) { level = "danger"; badgeText = isDangerLimit ? "请收尾并写 HANDOFF.md" : "存在重要风险提醒"; }
  return {
    level, badgeText, meetsLocalThreshold, missingUserTurns, missingRounds,
    needsFollowUp, isRunning, idleMinutes: Math.floor(idleMs / 60_000),
    isWarnHandoff, isDangerLimit, hasRisk, handoffReasons,
    callsPercent: Math.min(100, Math.round(session.totalCalls / opts.maxCalls * 100)),
    turnsPercent: Math.min(100, Math.round(session.strictTurns / opts.warnTurns * 100)),
    tokensPercent: Math.min(100, Math.round(session.inputTokens / opts.maxTokens * 100))
  };
}


  function resolveHandoffCandidateTitle(candidate, alias) {
    const clean = (value) => String(value || "")
      .replace(/^[\s:：,，。、;；·|`*]+/, "")
      .replace(/[`*]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    // 只有整句就是 HANDOFF 续接模板句 / 催写模板句 / 兜底指令时才算“没有区分度”，
    // 正文里恰好提到 HANDOFF.md 的任务描述仍是有效标题。
    const generic = (text) =>
      !text || text === "未命名会话" ||
      /^(?:请)?(?:先)?(?:完整)?(?:阅读|读一下|读取|查看|参考)[^\n。]{0,24}?HANDOFF\.md/i.test(text) ||
      /^当前会话已达到建议交接条件/.test(text) ||
      /^请立即接手原会话未完成的任务/.test(text) ||
      // 旧版兜底续接首句曾把桌面端 ask-user 原始 JSON/XML 包装拼进标题，这类脏文本不作为标题显示
      /send_user_message_question_reply|questionItemId|request_user_input_async/.test(text);
    const sources = [
      candidate && candidate.lastUserPrompt,
      candidate && candidate.sessionTitle,
      candidate && candidate.originPrompt,
      candidate && candidate.lastProgress
    ].map(clean);
    const rawTitle = sources.find((text) => !generic(text)) || sources.find(Boolean) || "";
    const remark = String(alias || "").replace(/[\r\n\t]+/g, " ").trim();
    return {
      rawTitle: rawTitle,
      displayTitle: remark || (rawTitle ? (rawTitle.length > 32 ? rawTitle.slice(0, 32) + "…" : rawTitle) : "未命名会话")
    };
  }

  function projectViewModelWithOptions(rawVm, rawOpts) {
    const mergedOptions = Object.assign({}, rawVm && rawVm.options || {}, rawOpts || {});
    // 兼容旧版只保存 providerId 的配置：它优先于快照里的新多选字段，避免旧设置被默认 pirten 覆盖。
    if (Object.prototype.hasOwnProperty.call(rawOpts || {}, "providerId") &&
        !Object.prototype.hasOwnProperty.call(rawOpts || {}, "monitorProviders")) {
      mergedOptions.monitorProviders = [rawOpts.providerId];
    }
    const opts = normalizeUiOptions(mergedOptions);
    const now = Date.now();
    const archivedIds = Object.prototype.hasOwnProperty.call(rawOpts || {}, "archivedSessions")
      ? rawOpts.archivedSessions : (rawVm && rawVm.sessions ? rawVm.sessions.filter(s => s.archived) : ((rawVm && rawVm.archivedSessions) || [])).map(s => s.id);
    const archivedSet = new Set(archivedIds || []);
    const sourceList = rawVm && rawVm.sessions || [].concat(rawVm && rawVm.activeSessions || [], rawVm && rawVm.backgroundSessions || [], rawVm && rawVm.archivedSessions || []);
    const seen = new Set();
    const recomputed = [];
    for (const item of sourceList) {
      if (!item || !item.id || !opts.monitorProviders.includes(item.provider) || seen.has(item.id)) continue;
      seen.add(item.id);
      if (opts.clearBeforeTimestamp > 0 && item.lastActivityAt <= opts.clearBeforeTimestamp && !item.inFlightCount) continue;
      const session = Object.assign({}, item, { archived: archivedSet.has(item.id) });
      session.status = evaluateSessionStatus(session, opts, now);
      recomputed.push(session);
    }
    recomputed.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const conversations = recomputed.filter(s => s.kind !== "background_memory");
    const todaySessions = conversations.filter(s => s.createdAt >= today.getTime() || s.lastActivityAt >= today.getTime());
    const activeSessions = conversations.filter(s => !s.archived);
    const backgroundSessions = recomputed.filter(s => s.kind === "background_memory" && !s.archived);
    const archivedSessions = recomputed.filter(s => s.archived);
    const rawRedaction = rawVm && rawVm.redaction && typeof rawVm.redaction === "object" ? rawVm.redaction : {};
    const redaction = Object.assign(
      {
        checkedRequests: 0,
        redactedRequests: 0,
        redactedEntries: 0,
        todayCheckedRequests: 0,
        todayRedactedRequests: 0,
        lastCheckedAt: 0,
        lastRedactedAt: 0,
        lastTotal: 0,
        lastCounts: {},
        lastProvider: ""
      },
      rawRedaction,
      { enabled: opts.pirtenRedactionEnabled !== false, providers: opts.redactProviders.slice() }
    );
    const rawLastRequest = rawVm && rawVm.lastRequest && typeof rawVm.lastRequest === "object" ? rawVm.lastRequest : null;
    const rawRecentRequests = rawVm && Array.isArray(rawVm.recentRequests)
      ? rawVm.recentRequests.filter((item) => item && typeof item === "object")
      : [];
    const requestStringPool = rawVm && Array.isArray(rawVm.requestStrings) ? rawVm.requestStrings : [];
    function resolveRequestPreview(preview) {
      if (!preview || typeof preview !== "object") return null;
      const rawItems = Array.isArray(preview.items) ? preview.items : [];
      const items = [];
      for (const it of rawItems) {
        if (!it || typeof it !== "object") continue;
        const beforeText = typeof it.beforeText === "string"
          ? it.beforeText
          : (typeof it.b === "number" && typeof requestStringPool[it.b] === "string" ? requestStringPool[it.b] : "");
        const afterText = typeof it.afterText === "string"
          ? it.afterText
          : (typeof it.a === "number" && typeof requestStringPool[it.a] === "string" ? requestStringPool[it.a] : "");
        items.push(Object.assign({}, it, {
          beforeText: beforeText,
          afterText: afterText,
          beforeLength: typeof it.beforeLength === "number" ? it.beforeLength : beforeText.length,
          afterLength: typeof it.afterLength === "number" ? it.afterLength : afterText.length,
          beforeTruncated: Boolean(it.beforeTruncated),
          afterTruncated: Boolean(it.afterTruncated)
        }));
      }
      return Object.assign({}, preview, { items: items });
    }
    const resolvedRecent = rawRecentRequests.map(resolveRequestPreview).filter(Boolean);
    const recentRequests = resolvedRecent.length > 0 ? resolvedRecent : (rawLastRequest ? [resolveRequestPreview(rawLastRequest)].filter(Boolean) : []);
    const resolvedLastRequest = resolveRequestPreview(rawLastRequest) || recentRequests[0] || null;
    return {
      generatedAt: rawVm && rawVm.generatedAt || now,
      options: opts,
      redaction: redaction,
      autoHandoff: Object.assign({
        mode: opts.autoHandoffMode,
        backend: opts.autoHandoffBackend,
        dependencies: {
          codexFound: false, desktopProtocolFound: false, terminalFound: false,
          orcaFound: false, codexPath: "", terminalPath: "", orcaPath: ""
        },
        projects: [], lastAction: null, locksCorrupt: false
      }, rawVm && rawVm.autoHandoff || {}, { mode: opts.autoHandoffMode, backend: opts.autoHandoffBackend }),
      lastRequest: resolvedLastRequest,
      recentRequests: recentRequests,
      sessions: sourceList,
      allGlobalAlerts: rawVm && (rawVm.allGlobalAlerts || rawVm.globalAlerts) || [],
      globalAlerts: (rawVm && (rawVm.allGlobalAlerts || rawVm.globalAlerts) || []).filter(a => opts.monitorProviders.includes(a.provider) && !(opts.clearBeforeTimestamp > 0 && a.timestamp <= opts.clearBeforeTimestamp)),
      summary: {
        todayTotal: todaySessions.length,
        todayReady: todaySessions.filter(s => s.status.meetsLocalThreshold).length,
        runningCount: activeSessions.filter(s => s.status.isRunning).length,
        backgroundCount: backgroundSessions.length,
        rescueCount: activeSessions.filter(s => s.status.needsFollowUp).length,
        alertCount: activeSessions.filter(s => s.status.isWarnHandoff || s.status.hasRisk).length,
        activeCount: activeSessions.length,
        archivedCount: archivedSessions.length
      },
      activeSessions, backgroundSessions, archivedSessions
    };
  }

  async function copyTextSafe(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return { ok: true };
      } catch {
        // fallback below
      }
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "readonly");
      ta.className = "sr-only-copy";
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand("copy");
      document.body.removeChild(ta);
      if (copied) return { ok: true };
    } catch {
      // fallback to visible drawer
    }
    return { ok: false, text: text };
  }

  function formatRelativeTime(ts) {
    if (!ts) return "—";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 10) return "刚刚";
    if (diffSec < 60) return diffSec + " 秒前";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return diffMin + " 分钟前";
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return diffHour + " 小时前";
    const d = new Date(ts);
    return d.getMonth() + 1 + "/" + d.getDate() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function formatTokens(n) {
    const val = Number(n || 0);
    if (val >= 1000) return (val / 1000).toFixed(1) + "K";
    return String(val);
  }

  // 差异模式只截取脱敏占位符附近内容；输入本身已是隐藏/脱敏副本，不会接触明文秘密。
  function buildRedactionExcerpt(text, contextChars = 90, maxRanges = 3) {
    const value = String(text || "");
    const re = /\[(?:REDACTED|HIDDEN)_[A-Z0-9_]+\]/g;
    const ranges = [];
    let match;
    while ((match = re.exec(value)) !== null) {
      const start = Math.max(0, match.index - contextChars);
      const end = Math.min(value.length, match.index + match[0].length + contextChars);
      const previous = ranges[ranges.length - 1];
      if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
      else ranges.push({ start, end });
    }
    if (ranges.length === 0) {
      return value.length <= 500 ? value : value.slice(0, 500) + "\n…";
    }
    const parts = [];
    for (const range of ranges.slice(0, maxRanges)) {
      parts.push((range.start > 0 ? "… " : "") + value.slice(range.start, range.end) + (range.end < value.length ? " …" : ""));
    }
    if (ranges.length > maxRanges) parts.push("… 另有 " + (ranges.length - maxRanges) + " 组脱敏位置，请展开完整段落查看");
    return parts.join("\n\n⋯\n\n");
  }

  function createSvgElement(tag, attrs) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  // 请求预算进度；颜色表示交接余量。
  function buildFlightEnvelopeSvg(currentValue, warnAt, dangerAt, maxCap, level) {
    const cap = Math.max(1, maxCap || 100);
    const qPct = 0;
    const wPct = Math.min(100, Math.max(qPct, (warnAt / cap) * 100));
    const dPct = Math.min(100, Math.max(wPct, (dangerAt / cap) * 100));
    const curPct = Math.min(100, Math.max(0, (currentValue / cap) * 100));

    const svg = createSvgElement("svg", {
      class: "envelope-svg",
      viewBox: "0 0 100 10",
      preserveAspectRatio: "none",
      role: "img",
      "aria-label": "会话安全航道进度 " + currentValue + "/" + cap
    });

    svg.appendChild(createSvgElement("rect", { x: 0, y: 0, width: 100, height: 10, class: "svg-track-bg" }));
    svg.appendChild(createSvgElement("rect", { x: qPct, y: 0, width: Math.max(0, wPct - qPct), height: 10, class: "svg-zone-safe" }));
    svg.appendChild(createSvgElement("rect", { x: wPct, y: 0, width: Math.max(0, dPct - wPct), height: 10, class: "svg-zone-warn" }));
    svg.appendChild(createSvgElement("rect", { x: dPct, y: 0, width: Math.max(0, 100 - dPct), height: 10, class: "svg-zone-danger" }));

    if (curPct > 0) {
      svg.appendChild(
        createSvgElement("rect", {
          x: 0,
          y: 2,
          width: Math.max(0.8, curPct),
          height: 6,
          rx: 1,
          class: "svg-bar-" + (level || "normal")
        })
      );
    }

    svg.appendChild(createSvgElement("line", { x1: qPct, y1: 0, x2: qPct, y2: 10, class: "svg-tick" }));
    svg.appendChild(createSvgElement("line", { x1: wPct, y1: 0, x2: wPct, y2: 10, class: "svg-tick" }));
    return svg;
  }

  function buildMiniMeterSvg(current, cap, level) {
    const pct = Math.min(100, Math.max(0, (Number(current || 0) / Math.max(1, cap)) * 100));
    const svg = createSvgElement("svg", {
      class: "mini-meter-svg",
      viewBox: "0 0 100 6",
      preserveAspectRatio: "none"
    });
    svg.appendChild(createSvgElement("rect", { x: 0, y: 0, width: 100, height: 6, class: "svg-track-bg" }));
    if (pct > 0) {
      svg.appendChild(
        createSvgElement("rect", {
          x: 0,
          y: 0,
          width: Math.max(1, pct),
          height: 6,
          class: "svg-bar-" + (level || "normal")
        })
      );
    }
    return svg;
  }

  window.PirtenSharedUI = {
    TEMPLATES: {
      writeHandoff: HANDOFF_WRITE_PROMPT,
      resumeHandoff: HANDOFF_RESUME_PROMPT,
      agentsMd: AGENTS_MD_TEMPLATE
    },
    DEFAULT_OPTS: DEFAULT_OPTS,
    initMagpieBridge: initMagpieBridge,
    savePluginOptions: savePluginOptions,
    startSnapshotPolling: startSnapshotPolling,
    projectViewModelWithOptions: projectViewModelWithOptions,
    resolveHandoffCandidateTitle: resolveHandoffCandidateTitle,
    copyTextSafe: copyTextSafe,
    formatRelativeTime: formatRelativeTime,
    formatTokens: formatTokens,
    buildRedactionExcerpt: buildRedactionExcerpt,
    buildFlightEnvelopeSvg: buildFlightEnvelopeSvg,
    buildMiniMeterSvg: buildMiniMeterSvg
  };
})();
