/*
 * Magpie 侧边栏主监控台交互与 DOM 渲染逻辑
 */

(function () {
  const UI = window.PirtenSharedUI;
  let rawSnapshot = window.__PIRTEN_LIVE_STATE__ || null;
  let userOptions = {};
  let toastTimer = null;
  let currentViewModel = null;
  // Magpie 供应商列表（页面桥接 providers:list 权限）；null = 尚未读取成功
  let magpieProviders = null;
  let magpieProvidersError = "";
  let magpieProvidersLoading = false;
  // 请求预览面板：selectedRequestId 为 null 表示跟随最新一条；用户在下拉条选了历史请求后固定看那一条
  let selectedRequestId = null;
  // 只显示真正被脱敏改写的片段及命中附近上下文，不提供完整请求模式。
  let requestSelectSignature = "";
  let requestRenderKey = "";
  let pendingHandoffConfirmation = "";
  let handoffConfirmationTimer = null;
  let handoffActionSaving = false;
  let handoffLocalNotice = "";

  function el(id) {
    return document.getElementById(id);
  }

  function showCopyFeedback(label, result) {
    const toast = el("copyToast");
    const fallbackBox = el("copyFallbackBox");
    const fallbackTa = el("copyFallbackTextarea");

    if (result.ok) {
      fallbackBox.classList.add("hidden");
      toast.textContent = "已复制到剪贴板：" + label;
      toast.classList.remove("hidden");
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () {
        toast.classList.add("hidden");
      }, 3200);
    } else {
      toast.classList.add("hidden");
      fallbackTa.value = result.text || "";
      fallbackBox.classList.remove("hidden");
      fallbackTa.focus();
      fallbackTa.select();
    }
  }

  async function persistOptionsAndRender(patch) {
    const previous = userOptions;
    userOptions = Object.assign({}, userOptions, patch);
    renderDashboard();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await UI.savePluginOptions(userOptions);
        return true;
      } catch {
        // 插件宿主热重载或短暂重启时 RPC 会拒绝一次；稍等后重试一次，仍失败则回滚界面避免“看起来切了其实没保存”。
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 300));
      }
    }
    userOptions = previous;
    renderDashboard();
    return false;
  }

  // 单个对话自动交接开关：同时记录 state session id、clientSessionId、threadId 与候选 id，兼容同一对话在不同记录里的标识。
  function autoHandoffDisabledKeysFor(obj) {
    const keys = [];
    ["id", "sessionId", "clientSessionId", "threadId"].forEach(function (field) {
      const value = obj && typeof obj[field] === "string" ? obj[field].trim() : "";
      if (value && keys.indexOf(value) === -1) keys.push(value);
    });
    return keys;
  }

  function autoHandoffDisabledSetFromOptions() {
    let list = [];
    if (Object.prototype.hasOwnProperty.call(userOptions, "autoHandoffDisabledSessions")) {
      list = userOptions.autoHandoffDisabledSessions;
    } else if (currentViewModel && currentViewModel.options && Array.isArray(currentViewModel.options.autoHandoffDisabledSessions)) {
      list = currentViewModel.options.autoHandoffDisabledSessions;
    }
    return new Set(Array.isArray(list) ? list.map(item => String(item || "").trim()).filter(Boolean) : []);
  }

  function isAutoHandoffDisabled(obj) {
    const disabledSet = autoHandoffDisabledSetFromOptions();
    return autoHandoffDisabledKeysFor(obj).some(key => disabledSet.has(key));
  }

  function findAutoHandoffCandidate(candidateId) {
    if (!currentViewModel || !currentViewModel.autoHandoff) return null;
    return (currentViewModel.autoHandoff.projects || []).reduce(function (all, p) {
      const list = Array.isArray(p.candidates) && p.candidates.length > 0 ? p.candidates : (p.candidate ? [p.candidate] : []);
      return all.concat(list);
    }, []).find(function (c) { return c && c.id === candidateId; }) || null;
  }

  async function toggleAutoHandoffForSession(obj) {
    if (handoffActionSaving) return;
    const keys = autoHandoffDisabledKeysFor(obj);
    if (!keys.length) return;
    const next = autoHandoffDisabledSetFromOptions();
    const wasDisabled = keys.some(key => next.has(key));
    keys.forEach(function (key) {
      if (wasDisabled) next.delete(key);
      else next.add(key);
    });
    handoffActionSaving = true;
    const ok = await persistOptionsAndRender({ autoHandoffDisabledSessions: Array.from(next) });
    handoffActionSaving = false;
    handoffLocalNotice = ok
      ? (wasDisabled
        ? "已恢复该对话的自动交接；达到红线后会重新参与自动交接。"
        : "已终止该对话的自动交接；不会自动催写、重试或新建会话，其他对话不受影响。")
      : "自动交接开关保存失败，已回退为原状态。";
    if (currentViewModel) renderDashboard();
  }

  async function terminateAutoHandoffForSession(obj) {
    if (handoffActionSaving) return;
    const keys = autoHandoffDisabledKeysFor(obj);
    if (!keys.length) return;
    const next = autoHandoffDisabledSetFromOptions();
    keys.forEach(function (key) { next.add(key); });
    const targetKey = String((obj && (obj.id || obj.sessionId || obj.clientSessionId || obj.threadId)) || keys[0] || "").trim();
    if (!targetKey) return;
    handoffActionSaving = true;
    const ok = await persistOptionsAndRender({
      autoHandoffDisabledSessions: Array.from(next),
      autoHandoffStopId: targetKey + ":" + Date.now()
    });
    if (ok) {
      // 终止指令是一次性动作，消费后立即清空，避免插件重载后再次触发。
      userOptions = Object.assign({}, userOptions, { autoHandoffStopId: "" });
      try { await UI.savePluginOptions(userOptions); } catch { /* 已消费，下次保存会继续清空 */ }
      handoffLocalNotice = "已终止该对话的自动交接；正在进行的催写/重试会立即停止，后续不会再自动催写、重试或新建会话。";
    } else {
      handoffLocalNotice = "终止交接失败，未修改。";
    }
    handoffActionSaving = false;
    if (currentViewModel) renderDashboard();
  }

  // 与中间件、shared-ui 同一套规范化：非数组回退 ["pirten"]；显式空数组表示不脱敏任何供应商
  function normalizeRedactProviderList(value) {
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

  // 监控供应商支持多选：顶栏紧凑下拉与设置抽屉共用 providers:list，勾选即自动保存。
  const MONITOR_PROVIDER_LIST_IDS = ["monitorProviderList", "optMonitorProviderList"];
  const MONITOR_PROVIDER_STATUS_IDS = ["monitorProviderStatus", "monitorProviderAutoSaveHint"];

  function normalizeMonitorProviderList(value, fallbackProvider) {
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

  function currentMonitorProviderId() {
    return String(
      userOptions.providerId ||
      (currentViewModel && currentViewModel.options && currentViewModel.options.providerId) ||
      (rawSnapshot && rawSnapshot.options && rawSnapshot.options.providerId) ||
      "pirten"
    ).trim().toLowerCase() || "pirten";
  }

  function currentMonitorProviders() {
    let configured;
    if (Object.prototype.hasOwnProperty.call(userOptions, "monitorProviders")) {
      configured = userOptions.monitorProviders;
    } else if (currentViewModel && currentViewModel.options && Array.isArray(currentViewModel.options.monitorProviders)) {
      configured = currentViewModel.options.monitorProviders;
    } else if (rawSnapshot && rawSnapshot.options) {
      configured = rawSnapshot.options.monitorProviders;
    }
    return normalizeMonitorProviderList(configured, currentMonitorProviderId());
  }

  function updateMonitorProviderStatus(text) {
    for (const id of MONITOR_PROVIDER_STATUS_IDS) {
      const node = el(id);
      if (node) node.textContent = text;
    }
  }

  function renderMonitorProviderLists(selectedValue) {
    const selected = normalizeMonitorProviderList(selectedValue, currentMonitorProviderId());
    const choices = new Map();
    for (const item of magpieProviders || []) {
      if (!item || typeof item.id !== "string") continue;
      const id = item.id.trim().toLowerCase();
      if (!id) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      choices.set(id, name && name !== id ? name + "（" + id + "）" : id);
    }
    // 已保存的选择即使暂时不在 Magpie 返回列表中也保留，避免列表读取失败时丢配置。
    for (const id of selected) if (!choices.has(id)) choices.set(id, id + "（已保存）");
    const signature = JSON.stringify([Array.from(choices), selected]);
    const selectedSet = new Set(selected);
    for (const listId of MONITOR_PROVIDER_LIST_IDS) {
      const box = el(listId);
      if (!box) continue;
      if (box.getAttribute("data-provider-signature") !== signature) {
        box.textContent = "";
        for (const entry of choices) {
          const id = entry[0];
          const label = document.createElement("label");
          label.className = "redact-provider-item monitor-provider-item";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.setAttribute("data-provider-id", id);
          cb.checked = selectedSet.has(id);
          cb.addEventListener("change", function () {
            onMonitorProviderToggle(box);
          });
          const text = document.createElement("span");
          text.textContent = entry[1];
          label.appendChild(cb);
          label.appendChild(text);
          box.appendChild(label);
        }
        box.setAttribute("data-provider-signature", signature);
      }
    }
    const summary = el("monitorProviderSummary");
    if (summary) {
      summary.textContent = selected.length === 1 ? (choices.get(selected[0]) || selected[0]) : "已选 " + selected.length + " 个供应商";
      summary.title = "监控：" + selected.join("、") + "；点击展开多选，至少保留一个";
    }
    return selected;
  }

  function collectSelectedMonitorProviders(scopeBox) {
    let box = scopeBox || null;
    if (!box) {
      for (const id of MONITOR_PROVIDER_LIST_IDS) {
        const candidate = el(id);
        if (candidate && candidate.querySelector("input[type=checkbox]")) {
          box = candidate;
          break;
        }
      }
    }
    if (!box) return currentMonitorProviders();
    const selected = [];
    box.querySelectorAll("input[type=checkbox]").forEach(function (cb) {
      if (!cb.checked) return;
      const id = cb.getAttribute("data-provider-id");
      if (id && !selected.includes(id)) selected.push(id);
    });
    return selected;
  }

  async function onMonitorProviderToggle(scopeBox) {
    const monitorProviders = collectSelectedMonitorProviders(scopeBox);
    if (monitorProviders.length === 0) {
      renderMonitorProviderLists(currentMonitorProviders());
      updateMonitorProviderStatus("至少需要保留一个监控供应商；本次取消未保存。");
      return;
    }
    renderMonitorProviderLists(monitorProviders);
    updateMonitorProviderStatus("正在保存监控供应商：" + monitorProviders.join("、") + "…");
    await persistOptionsAndRender({ monitorProviders: monitorProviders, providerId: monitorProviders[0] });
    updateMonitorProviderStatus("已自动保存：合并显示 " + monitorProviders.join("、") + " 的会话、交接预警与风险提醒；脱敏供应商不受影响。");
  }

  function monitorProviderSelectionPatch() {
    const checked = collectSelectedMonitorProviders(el("optMonitorProviderList"));
    const monitorProviders = checked.length > 0 ? checked : currentMonitorProviders();
    return { monitorProviders: monitorProviders, providerId: monitorProviders[0] };
  }

  // 脱敏供应商只在主面板状态条提供一组多选，避免与设置抽屉重复；勾选自动保存。
  const REDACT_PROVIDER_LIST_IDS = ["redactProviderListMain"];
  const REDACT_PROVIDER_STATUS_IDS = ["redactProviderStatusMain"];

  function collectSelectedRedactProviders(scopeBox) {
    let box = scopeBox || null;
    if (!box) {
      for (const boxId of REDACT_PROVIDER_LIST_IDS) {
        const candidate = el(boxId);
        if (candidate && candidate.querySelector("input[type=checkbox]")) {
          box = candidate;
          break;
        }
      }
    }
    if (!box) return normalizeRedactProviderList(userOptions.redactProviders);
    const ids = [];
    box.querySelectorAll("input[type=checkbox]").forEach(function (cb) {
      if (cb.checked) {
        const id = cb.getAttribute("data-provider-id");
        if (id) ids.push(id);
      }
    });
    return normalizeRedactProviderList(ids);
  }

  function setRedactProviderInputsDisabled(disabled) {
    for (const boxId of REDACT_PROVIDER_LIST_IDS) {
      const box = el(boxId);
      if (!box) continue;
      box.querySelectorAll("input[type=checkbox]").forEach(function (cb) {
        cb.disabled = Boolean(disabled);
      });
    }
  }

  function updateRedactProviderStatus(selectedCount) {
    let text = "";
    if (magpieProvidersError) {
      text = "读取 Magpie 供应商列表失败（" + magpieProvidersError + "）；下面只列出已保存的选择与 pirten，仍可手动勾选。";
    } else if (magpieProvidersLoading && !magpieProviders) {
      text = "正在读取 Magpie 供应商列表…";
    } else {
      const total = (magpieProviders || []).length;
      text = "已从 Magpie 读取 " + total + " 个供应商，当前勾选 " + selectedCount + " 个启用发前脱敏（改动自动保存）。";
    }
    for (const statusId of REDACT_PROVIDER_STATUS_IDS) {
      const status = el(statusId);
      if (status) status.textContent = text;
    }
  }

  function renderRedactProviderList(selectedValue) {
    const containers = [];
    for (const boxId of REDACT_PROVIDER_LIST_IDS) {
      const box = el(boxId);
      if (box) containers.push(box);
    }
    if (containers.length === 0) return;
    const selected = normalizeRedactProviderList(selectedValue);
    const selectedSet = new Set(selected);
    const currentProviderIds = new Set(currentMonitorProviders());
    const choices = new Map();
    for (const item of magpieProviders || []) {
      if (!item || typeof item.id !== "string") continue;
      const id = item.id.trim().toLowerCase();
      if (!id) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      choices.set(id, name && name !== id ? name + "（" + id + "）" : id);
    }
    // 已保存选中的供应商即使不在 Magpie 列表里（例如列表还没读到）也保留显示，避免被悄悄丢掉
    for (const id of selected) if (!choices.has(id)) choices.set(id, id);
    if (!choices.has("pirten")) choices.set("pirten", "pirten");

    for (const box of containers) {
      box.textContent = "";
      for (const entry of choices) {
        const id = entry[0];
        const labelText = entry[1];
        const labelEl = document.createElement("label");
        labelEl.className = "redact-provider-item" + (currentProviderIds.has(id) ? " is-current" : "");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.setAttribute("data-provider-id", id);
        cb.checked = selectedSet.has(id);
        cb.addEventListener("change", function () {
          onRedactProviderToggle(box);
        });
        const textEl = document.createElement("span");
        textEl.textContent = labelText;
        labelEl.appendChild(cb);
        labelEl.appendChild(textEl);
        box.appendChild(labelEl);
      }
    }
    updateRedactProviderStatus(selected.length);
  }

  function onRedactProviderToggle(scopeBox) {
    const redactProviders = collectSelectedRedactProviders(scopeBox);
    // 重新渲染主面板列表，保留刚勾选的脱敏范围
    renderRedactProviderList(redactProviders);
    persistOptionsAndRender({ redactProviders: redactProviders });
    updateRedactProviderStatus(redactProviders.length);
    const hint = el("redactionAutoSaveHint");
    if (hint) {
      hint.textContent = redactProviders.length
        ? "已自动保存：发前脱敏对 " + redactProviders.join("、") + " 生效，下一个请求起应用"
        : "已自动保存：没有勾选任何供应商，发前脱敏不会作用于任何请求";
    }
  }

  async function refreshMagpieProviders() {
    magpieProvidersLoading = true;
    magpieProvidersError = "";
    updateRedactProviderStatus((userOptions.redactProviders || ["pirten"]).length);
    try {
      const bridge = window.magpie;
      if (!bridge || typeof bridge.read !== "function") throw new Error("当前页面没有 Magpie 桥接");
      if (bridge.ready && typeof bridge.ready.then === "function") await bridge.ready;
      const list = await bridge.read("providers:list");
      if (!Array.isArray(list)) throw new Error("返回格式不是数组");
      const seen = new Set();
      const out = [];
      for (const item of list) {
        if (!item || typeof item.id !== "string") continue;
        const id = item.id.trim().toLowerCase();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({ id: id, name: typeof item.name === "string" ? item.name.trim() : "" });
      }
      magpieProviders = out;
    } catch (error) {
      magpieProviders = magpieProviders || [];
      magpieProvidersError = (error && error.message) ? String(error.message) : "未知错误";
    } finally {
      magpieProvidersLoading = false;
    }
    const drawer = el("settingsDrawer");
    if (drawer && !drawer.classList.contains("hidden")) {
      populateSettingsForm(UI.projectViewModelWithOptions(rawSnapshot, userOptions).options);
    } else {
      renderRedactProviderList(userOptions.redactProviders);
    }
    const selectedMonitorProviders = renderMonitorProviderLists(UI.projectViewModelWithOptions(rawSnapshot, userOptions).options.monitorProviders);
    if (magpieProvidersError) {
      updateMonitorProviderStatus("读取供应商列表失败；已保存的监控项仍可勾选。至少保留一个监控供应商。");
    } else {
      updateMonitorProviderStatus("已读取 " + (magpieProviders || []).length + " 个供应商；当前监控 " + selectedMonitorProviders.join("、") + "，勾选后自动保存。");
    }
  }

  function populateSettingsForm(opts) {
    renderMonitorProviderLists(opts.monitorProviders);
    el("optTargetModel").value = opts.targetModel || "gpt-6.3-astra";
    el("optWarnCalls").value = opts.warnCalls;
    el("optWarnTurns").value = opts.warnTurns;
    el("optWarnTokens").value = opts.warnTokens;
    if (el("optAutoHandoffTriggerCalls")) el("optAutoHandoffTriggerCalls").checked = opts.autoHandoffTriggerCalls !== false;
    if (el("optAutoHandoffTriggerTokens")) el("optAutoHandoffTriggerTokens").checked = opts.autoHandoffTriggerTokens !== false;
    if (el("optAutoHandoffTriggerWarnCalls") && document.activeElement !== el("optAutoHandoffTriggerWarnCalls")) el("optAutoHandoffTriggerWarnCalls").value = opts.warnCalls;
    if (el("optAutoHandoffTriggerWarnTokensK") && document.activeElement !== el("optAutoHandoffTriggerWarnTokensK")) el("optAutoHandoffTriggerWarnTokensK").value = Math.round(opts.warnTokens / 1000);
    el("optMinQualifyRounds").value = opts.minQualifyRounds;
    el("optIdleRescueMinutes").value = opts.idleRescueMinutes;
    el("optDesktopNotifications").checked = opts.desktopNotifications !== false;
    const soundBox = el("optNotificationSound");
    if (soundBox) soundBox.checked = opts.notificationSound !== false;
    el("optAutoMergeSubagents").checked = opts.autoMergeSubagents !== false;
    const handoffProjectsInput = el("optAutoHandoffProjects");
    const handoffCodexInput = el("optAutoHandoffCodexPath");
    const handoffOrcaInput = el("optAutoHandoffOrcaPath");
    const backendsBox = el("autoHandoffBackendList");
    if (backendsBox) {
      const list = Array.isArray(opts.autoHandoffBackends) && opts.autoHandoffBackends.length
        ? opts.autoHandoffBackends
        : [opts.autoHandoffBackend || "desktop"];
      renderHandoffBackendChecks(list);
    }
    if (handoffProjectsInput && document.activeElement !== handoffProjectsInput) {
      handoffProjectsInput.value = (opts.autoHandoffProjects || []).join("\n");
    }
    if (handoffCodexInput && document.activeElement !== handoffCodexInput) {
      handoffCodexInput.value = opts.autoHandoffCodexPath || "";
    }
    if (handoffOrcaInput && document.activeElement !== handoffOrcaInput) {
      handoffOrcaInput.value = opts.autoHandoffOrcaPath || "";
    }
    const handoffOrcaSurfaceInput = el("optAutoHandoffOrcaSurface");
    if (handoffOrcaSurfaceInput && document.activeElement !== handoffOrcaSurfaceInput) {
      handoffOrcaSurfaceInput.value = ["auto", "chat", "terminal"].includes(opts.autoHandoffOrcaSurface) ? opts.autoHandoffOrcaSurface : "auto";
    }
    el("optPirtenRedaction").checked = opts.pirtenRedactionEnabled !== false;
    renderRedactProviderList(opts.redactProviders);
    setRedactProviderInputsDisabled(opts.pirtenRedactionEnabled === false);
  }

  function renderBanners(vm) {
    const container = el("globalBannerList");
    container.textContent = "";

    for (const ga of vm.globalAlerts || []) {
      const b = document.createElement("div");
      b.className = "banner banner-danger";
      const title = document.createElement("span");
      title.className = "banner-title";
      title.textContent = ga.title + "：";
      const msg = document.createElement("span");
      msg.textContent = ga.message;
      b.appendChild(title);
      b.appendChild(msg);
      container.appendChild(b);
    }

    const rescueList = vm.activeSessions.filter(function (s) {
      return s.status.needsFollowUp;
    });
    if (rescueList.length > 0) {
      const b = document.createElement("div");
      b.className = "banner";
      const title = document.createElement("span");
      title.className = "banner-title";
      title.textContent = "有 " + rescueList.length + " 个尚未满足本地计数条件的闲置会话：";
      const names = rescueList
        .map(function (s) {
          return "「" + s.title + "」（当前 " + s.conservativeRounds + "/" + vm.options.minQualifyRounds + " 回合）";
        })
        .join("、");
      const msg = document.createElement("span");
      msg.textContent = names + " —— 如任务尚未完成，可继续开发并反馈验证结果；避免机械重复提问。";
      b.appendChild(title);
      b.appendChild(msg);
      container.appendChild(b);
    }
  }

  function buildSessionCard(session, vm, allActiveSessions) {
    const opts = vm.options;
    const st = session.status;
    const card = document.createElement("article");
    card.className = "session-card";
    card.setAttribute("data-level", st.level);

    // 1. 头部：脱敏短标题 + 状态胶囊 + 归档/归并操作
    const head = document.createElement("div");
    head.className = "session-head";

    const left = document.createElement("div");
    const titleWrap = document.createElement("div");
    titleWrap.className = "session-title-wrap";

    const h3 = document.createElement("h3");
    h3.className = "session-title";
    const labelsMap = userOptions.autoHandoffSessionLabels && typeof userOptions.autoHandoffSessionLabels === "object"
      ? userOptions.autoHandoffSessionLabels : {};
    const threadId = session.clientSessionId || session.id;
    const handoffDisabled = isAutoHandoffDisabled({ id: session.id, clientSessionId: session.clientSessionId, threadId });
    const alias = String(labelsMap[threadId] || labelsMap[session.id] || "").replace(/[\r\n\t]+/g, " ").trim();
    const projectName = String(session.projectName || "").trim();
    const lastPrompt = String(session.lastUserPrompt || "").replace(/\s+/g, " ").trim();
    const lastProgress = String(session.lastProgress || "").replace(/\s+/g, " ").trim();
    const originPrompt = String(session.originPrompt || "").replace(/\s+/g, " ").trim();
    const rawTitle = String(session.title || "未命名会话").replace(/\s+/g, " ").trim();
    const promptForTitle = lastPrompt || (lastProgress ? lastProgress.slice(0, 36) + (lastProgress.length > 36 ? "…" : "") : "") || originPrompt || rawTitle;
    const labelOf = (s) => {
      const a = String(labelsMap[s.clientSessionId || s.id] || "").trim();
      const p = s.projectName ? "[" + s.projectName + "] " : "";
      const prog = s.lastProgress ? String(s.lastProgress).slice(0, 32) : "";
      return a || (p + (s.lastUserPrompt || prog || s.title || "未命名会话"));
    };
    h3.textContent = alias || ((projectName ? "[" + projectName + "] " : "") + promptForTitle);
    h3.title = [
      alias ? "备注名：" + alias : "",
      session.projectPath ? "项目目录：" + session.projectPath : "",
      originPrompt ? "本窗最初指令：" + originPrompt : "",
      lastPrompt ? "最近真实指令：" + lastPrompt : "",
      lastProgress ? "当前进展：" + lastProgress : "",
      "首句原文：" + rawTitle
    ].filter(Boolean).join("\n");
    titleWrap.appendChild(h3);

    if (projectName) {
      const projPill = document.createElement("span");
      projPill.className = "readonly-tag session-project-tag";
      projPill.textContent = projectName;
      if (session.projectPath) projPill.title = session.projectPath;
      titleWrap.appendChild(projPill);
    }

    const idPill = document.createElement("span");
    idPill.className = "session-id-pill";
    idPill.textContent = "#" + (session.shortId || session.id.slice(-8));
    titleWrap.appendChild(idPill);

    const badge = document.createElement("span");
    badge.className = "status-pill";
    badge.setAttribute("data-level", st.level);
    badge.textContent = st.badgeText;
    titleWrap.appendChild(badge);

    if (session.isHandoffContinuation) {
      const hoTag = document.createElement("span");
      hoTag.className = "readonly-tag";
      hoTag.textContent = "HANDOFF 续接窗口";
      titleWrap.appendChild(hoTag);
    }

    if (handoffDisabled) {
      const disabledTag = document.createElement("span");
      disabledTag.className = "readonly-tag";
      disabledTag.textContent = "已终止自动交接";
      titleWrap.appendChild(disabledTag);
    }

    left.appendChild(titleWrap);

    const meta = document.createElement("div");
    meta.className = "session-meta";
    const activeStateText = session.inFlightCount > 0 ? "等待响应 · " : "当前无待响应请求 · ";
    meta.textContent =
      activeStateText +
      "最后活跃：" +
      UI.formatRelativeTime(session.lastActivityAt) +
      " · 提供商：" + session.provider + " · 模型：" +
      (session.primaryModel || opts.targetModel);
    left.appendChild(meta);

    {
      const identityBar = document.createElement("div");
      identityBar.className = "session-identity-bar";
      if (lastPrompt) {
        const lastSpan = document.createElement("span");
        lastSpan.className = "session-identity-part last-prompt";
        lastSpan.textContent = "最近指令：" + (lastPrompt.length > 48 ? lastPrompt.slice(0, 48) + "…" : lastPrompt);
        lastSpan.title = lastPrompt;
        identityBar.appendChild(lastSpan);
      }
      if (lastProgress) {
        const progSpan = document.createElement("span");
        progSpan.className = "session-identity-part last-prompt";
        progSpan.textContent = "当前进展：" + (lastProgress.length > 64 ? lastProgress.slice(0, 64) + "…" : lastProgress);
        progSpan.title = lastProgress;
        identityBar.appendChild(progSpan);
      }
      const ctxK = (Number(session.inputTokens || 0) / 1000).toFixed(1);
      const ctxWarnK = Math.round(opts.warnTokens / 1000);
      const ctxSpan = document.createElement("span");
      ctxSpan.className = "session-identity-part" + (Number(session.inputTokens || 0) >= opts.warnTokens ? " last-prompt" : "");
      ctxSpan.textContent = "上下文：" + ctxK + "K/" + ctxWarnK + "K" + (Number(session.inputTokens || 0) >= opts.warnTokens ? "（已达交接线）" : "") + " · 请求 " + session.totalCalls + "/" + opts.warnCalls;
      identityBar.appendChild(ctxSpan);
      if (originPrompt && originPrompt !== lastPrompt) {
        const originSpan = document.createElement("span");
        originSpan.className = "session-identity-part";
        originSpan.textContent = "本窗任务：" + (originPrompt.length > 36 ? originPrompt.slice(0, 36) + "…" : originPrompt);
        originSpan.title = originPrompt;
        identityBar.appendChild(originSpan);
      }
      left.appendChild(identityBar);
    }

    const aliasRow = document.createElement("div");
    aliasRow.className = "session-alias-row";
    const aliasLabel = document.createElement("span");
    aliasLabel.className = "session-alias-label";
    aliasLabel.textContent = "备注名：";
    const aliasInput = document.createElement("input");
    aliasInput.type = "text";
    aliasInput.className = "field-input session-alias-input";
    aliasInput.maxLength = 40;
    aliasInput.placeholder = "给这个窗口起个名字区分（回车保存）";
    aliasInput.value = alias;
    aliasInput.setAttribute("aria-label", "会话 " + (session.shortId || session.id.slice(-8)) + " 备注名");
    aliasInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        aliasInput.blur();
      }
    });
    aliasInput.addEventListener("change", async function () {
      const value = String(aliasInput.value || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 40);
      if (value === alias) return;
      const nextLabels = Object.assign({}, userOptions.autoHandoffSessionLabels || {});
      if (value) nextLabels[threadId] = value;
      else delete nextLabels[threadId];
      aliasInput.disabled = true;
      const ok = await persistOptionsAndRender({ autoHandoffSessionLabels: nextLabels });
      aliasInput.disabled = false;
      el("copyToast").textContent = ok ? (value ? "备注名已保存，自动交接面板同步显示。" : "已清除备注名。") : "备注名保存失败，请检查 Magpie 连接。";
      el("copyToast").classList.remove("hidden");
    });
    aliasRow.appendChild(aliasLabel);
    aliasRow.appendChild(aliasInput);
    left.appendChild(aliasRow);

    const actions = document.createElement("div");
    actions.className = "session-actions";

    if (st.isWarnHandoff || st.isDangerLimit) {
      const copyHoBtn = document.createElement("button");
      copyHoBtn.type = "button";
      copyHoBtn.className = "btn btn-small btn-amber";
      copyHoBtn.textContent = "复制写 HANDOFF.md 指令";
      copyHoBtn.addEventListener("click", async function () {
        const res = await UI.copyTextSafe(UI.TEMPLATES.writeHandoff);
        showCopyFeedback("催写 5 小节 HANDOFF.md 收尾指令", res);
      });
      actions.appendChild(copyHoBtn);
    }

    const otherParents = allActiveSessions.filter(cand => cand.id !== session.id && cand.kind !== "background_memory");
    if (session.kind !== "background_memory" && otherParents.length > 0) {
      const parentSelect = document.createElement("select");
      parentSelect.className = "field-input";
      parentSelect.setAttribute("aria-label", "选择已确认的父会话");
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "选择已确认的父会话";
      parentSelect.appendChild(placeholder);
      for (const parent of otherParents) {
        const option = document.createElement("option");
        option.value = parent.id;
        const pLabel = labelOf(parent);
        option.textContent = "#" + parent.shortId + " " + (pLabel.length > 40 ? pLabel.slice(0, 40) + "…" : pLabel);
        parentSelect.appendChild(option);
      }
      const mergeBtn = document.createElement("button");
      mergeBtn.type = "button";
      mergeBtn.className = "btn btn-small";
      mergeBtn.textContent = "归并本地统计";
      mergeBtn.disabled = true;
      parentSelect.addEventListener("change", function () { mergeBtn.disabled = !parentSelect.value; });
      mergeBtn.addEventListener("click", async function () {
        if (!parentSelect.value) return;
        const nextMap = Object.assign({}, userOptions.mergeSessionMap || {});
        nextMap[session.id] = parentSelect.value;
        await persistOptionsAndRender({ mergeSessionMap: nextMap, splitSessionIds: (userOptions.splitSessionIds || []).filter(id => id !== session.id) });
        el("copyToast").textContent = "归并设置已保存，下一次网关请求时应用；不改变 Pirten 会话";
        el("copyToast").classList.remove("hidden");
      });
      actions.appendChild(parentSelect);
      actions.appendChild(mergeBtn);
    }

    const toggleAutoBtn = document.createElement("button");
    toggleAutoBtn.type = "button";
    toggleAutoBtn.className = "btn btn-small" + (handoffDisabled ? " btn-amber" : " btn-danger-ghost");
    toggleAutoBtn.textContent = handoffDisabled ? "恢复自动交接" : "终止交接";
    toggleAutoBtn.title = handoffDisabled
      ? "重新允许这个对话参与自动交接"
      : "只终止这个对话的交接并关闭后续自动交接，不影响其他对话；若正在催写或重试会立即停止，已创建的新会话无法撤回";
    toggleAutoBtn.setAttribute("aria-pressed", handoffDisabled ? "true" : "false");
    toggleAutoBtn.disabled = handoffActionSaving;
    toggleAutoBtn.addEventListener("click", function () {
      const target = { id: session.id, sessionId: session.id, clientSessionId: session.clientSessionId, threadId };
      if (handoffDisabled) toggleAutoHandoffForSession(target);
      else terminateAutoHandoffForSession(target);
    });
    actions.appendChild(toggleAutoBtn);

    const archiveBtn = document.createElement("button");
    archiveBtn.type = "button";
    archiveBtn.className = "btn btn-small";
    archiveBtn.textContent = "归档本地记录";
    archiveBtn.addEventListener("click", function () {
      const nextArchived = Array.from(new Set([].concat(userOptions.archivedSessions || [], [session.id])));
      persistOptionsAndRender({ archivedSessions: nextArchived });
    });
    actions.appendChild(archiveBtn);

    head.appendChild(left);
    head.appendChild(actions);
    card.appendChild(head);

    // 2. 双边界安全航道尺（以最接近上限的主控指标绘制位置）
    const envelopeProgress = session.totalCalls;
    const envelopeBox = document.createElement("div");
    envelopeBox.className = "envelope-box";

    const envHeader = document.createElement("div");
    envHeader.className = "envelope-header";
    const envTitle = document.createElement("span");
    envTitle.className = "envelope-title";
    envTitle.textContent =
      "请求预算参考：" +
      envelopeProgress +
      " / " +
      opts.maxCalls +
      "（交接预警 " +
      opts.warnCalls +
      " — " +
      opts.maxCalls +
      " 请求预算）";
    const envLegend = document.createElement("span");
    envLegend.className = "envelope-legend";
    envLegend.textContent = "按请求尝试数预留交接余量，未抵扣上游免计费请求";
    envHeader.appendChild(envTitle);
    envHeader.appendChild(envLegend);
    envelopeBox.appendChild(envHeader);

    envelopeBox.appendChild(
      UI.buildFlightEnvelopeSvg(
        envelopeProgress,
        opts.warnCalls,
        opts.dangerCalls,
        opts.maxCalls,
        session.totalCalls >= opts.dangerCalls
          ? "danger"
          : session.totalCalls >= opts.warnCalls
            ? "warn"
            : st.meetsLocalThreshold
              ? "qualified"
              : "normal"
      )
    );
    card.appendChild(envelopeBox);

    // 3. 三项精确读数格子
    const metricsRow = document.createElement("div");
    metricsRow.className = "metrics-row";

    // 格子 A：单会话累计 API 总调用（上限 100 次）
    const callCell = document.createElement("div");
    callCell.className = "metric-item";
    const callLevel =
      session.totalCalls >= opts.dangerCalls
        ? "danger"
        : session.totalCalls >= opts.warnCalls
          ? "warn"
          : st.meetsLocalThreshold
            ? "qualified"
            : "normal";
    callCell.innerHTML = "";
    const callHead = document.createElement("div");
    callHead.className = "metric-head";
    callHead.textContent = "累计请求尝试（预算 " + opts.maxCalls + " 次）";
    const callMain = document.createElement("div");
    callMain.className = "metric-main";
    callMain.textContent = session.totalCalls + " / " + opts.maxCalls + " 次";
    const callSub = document.createElement("div");
    callSub.className = "metric-sub";
    callSub.textContent =
      "主窗口 " +
      session.mainCalls +
      " + 子代理 " +
      session.subagentCalls +
      (session.retryOrErrorCalls > 0 ? "（含 503/异常 " + session.retryOrErrorCalls + "）" : "") +
      (session.interruptedCalls > 0 ? "（含中断 " + session.interruptedCalls + "）" : "");
    callCell.appendChild(callHead);
    callCell.appendChild(callMain);
    callCell.appendChild(callSub);
    callCell.appendChild(UI.buildMiniMeterSvg(session.totalCalls, opts.maxCalls, callLevel));
    metricsRow.appendChild(callCell);

    // 格子 B：合格判定（下限从严）与从紧轮次
    const roundCell = document.createElement("div");
    roundCell.className = "metric-item";
    const roundLevel =
      session.strictTurns >= opts.dangerTurns
        ? "danger"
        : session.strictTurns >= opts.warnTurns
          ? "warn"
          : st.meetsLocalThreshold
            ? "qualified"
            : "normal";
    const roundHead = document.createElement("div");
    roundHead.className = "metric-head";
    roundHead.textContent = "本地可见消息与完成回合";
    const roundMain = document.createElement("div");
    roundMain.className = "metric-main";
    roundMain.textContent =
      "用户消息 " +
      session.userTurns +
      "/" +
      opts.minUserTurns +
      " 条 · 完成 " +
      session.conservativeRounds +
      "/" +
      opts.minQualifyRounds +
      " 回合";
    if (session.kind === "background_memory") {
      roundMain.textContent = session.countSource === "unverified" ? "历史消息与回合待核对" : "任务消息 " + session.userTurns + " 条 · 完成 " + session.conservativeRounds + " 回合";
    } else if (session.countSource === "unverified") {
      roundMain.textContent = "历史计数待校正";
    }
    const roundSub = document.createElement("div");
    roundSub.className = "metric-sub";
    roundSub.textContent =
      "助手与工具条目：" +
      session.strictTurns +
      "/" +
      opts.warnTurns +
      "（工具调用 " +
      session.toolCallCount +
      " 次）（仅参考，不触发交接）";
    if (session.countSource === "unverified") roundSub.textContent = "缺少按当前提供商区分的完整消息记录";
    roundCell.appendChild(roundHead);
    roundCell.appendChild(roundMain);
    roundCell.appendChild(roundSub);
    const countNote = document.createElement("div");
    countNote.className = "metric-sub";
    countNote.textContent = session.countSource === "client_history" ? "来源：客户端记录" : "来源：网关可见上下文";
    roundCell.appendChild(countNote);
    roundCell.appendChild(UI.buildMiniMeterSvg(session.countSource === "unverified" ? 0 : session.strictTurns, opts.warnTurns, roundLevel));
    metricsRow.appendChild(roundCell);

    // 格子 C：输入上下文体积（默认 220K 交接线 / 240K 紧急参考 / 250K 硬上限）
    const tokCell = document.createElement("div");
    tokCell.className = "metric-item";
    const tokLevel =
      session.inputTokens >= opts.dangerTokens
        ? "danger"
        : session.inputTokens >= opts.warnTokens
          ? "warn"
          : "normal";
    const tokHead = document.createElement("div");
    tokHead.className = "metric-head";
    tokHead.textContent = "输入上下文峰值（预警 " + UI.formatTokens(opts.warnTokens) + "）";
    const tokMain = document.createElement("div");
    tokMain.className = "metric-main";
    tokMain.textContent = UI.formatTokens(session.inputTokens) + " / " + UI.formatTokens(opts.maxTokens);
    const tokSub = document.createElement("div");
    tokSub.className = "metric-sub";
    const srcLabel =
      session.tokenSource === "actual"
        ? "上游 usage 精确值"
        : session.tokenSource === "calibrated"
          ? "usage 基准 + 新增估算"
          : "请求体积保守估算";
    tokSub.textContent = srcLabel + " · 累计输出 " + UI.formatTokens(session.outputTokensTotal);
    tokCell.appendChild(tokHead);
    tokCell.appendChild(tokMain);
    tokCell.appendChild(tokSub);
    tokCell.appendChild(UI.buildMiniMeterSvg(session.inputTokens, opts.maxTokens, tokLevel));
    metricsRow.appendChild(tokCell);

    card.appendChild(metricsRow);

    // 4. 若合并了内部子代理，展示子代理明细并支持一键拆回独立窗口
    if (Array.isArray(session.subagents) && session.subagents.length > 0) {
      const subBox = document.createElement("div");
      subBox.className = "subagent-box";
      for (const sub of session.subagents) {
        const row = document.createElement("div");
        row.className = "subagent-row";
        const info = document.createElement("span");
        info.textContent =
          "已并入子代理 #" +
          (sub.shortId || sub.id.slice(-8)) +
          "「" +
          sub.title +
          "」：消耗 " +
          sub.calls +
          " 次请求尝试";
        const splitBtn = document.createElement("button");
        splitBtn.type = "button";
        splitBtn.className = "btn btn-small";
        splitBtn.textContent = "拆分为独立窗口";
        splitBtn.addEventListener("click", function () {
          const nextSplits = Array.from(new Set([].concat(userOptions.splitSessionIds || [], [sub.id])));
          const nextMap = Object.assign({}, userOptions.mergeSessionMap || {});
          delete nextMap[sub.id];
          persistOptionsAndRender({
            splitSessionIds: nextSplits,
            mergeSessionMap: nextMap
          });
        });
        row.appendChild(info);
        row.appendChild(splitBtn);
        subBox.appendChild(row);
      }
      card.appendChild(subBox);
    }

    // 5. 会话级避坑雷达告警条目
    if (Array.isArray(session.alerts) && session.alerts.length > 0) {
      const stack = document.createElement("div");
      stack.className = "alert-stack";
      for (const al of session.alerts) {
        const item = document.createElement("div");
        item.className = "session-alert";
        item.setAttribute("data-level", al.level || "warn");
        const strong = document.createElement("strong");
        strong.textContent = al.title + "：";
        const text = document.createElement("span");
        text.textContent = al.message;
        item.appendChild(strong);
        item.appendChild(text);
        stack.appendChild(item);
      }
      card.appendChild(stack);
    }

    return card;
  }

  function renderArchivedTable(archivedList, options) {
    const container = el("archivedContainer");
    container.textContent = "";
    el("archivedCountLabel").textContent = archivedList.length + " 条归档";

    if (archivedList.length === 0) {
      const note = document.createElement("div");
      note.className = "session-meta";
      note.textContent = "暂无已归档会话。写完 HANDOFF.md 交接后的旧窗口可点击「归档本地记录」收纳到这里。";
      container.appendChild(note);
      return;
    }

    const table = document.createElement("table");
    table.className = "archive-table";
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    ["会话标题", "本地状态", "请求尝试", "用户消息 / 完成回合", "峰值上下文", "最后活跃", "操作"].forEach(function (h) {
      const th = document.createElement("th");
      th.textContent = h;
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const s of archivedList) {
      const tr = document.createElement("tr");
      const cells = [
        s.title + " (#" + (s.shortId || s.id.slice(-6)) + ")",
        s.status.badgeText,
        s.totalCalls + " / " + options.maxCalls,
        s.countSource === "unverified" ? "消息与回合待核对" : s.userTurns + " 条 / " + s.conservativeRounds + " 回合",
        UI.formatTokens(s.inputTokens),
        UI.formatRelativeTime(s.lastActivityAt)
      ];
      cells.forEach(function (val) {
        const td = document.createElement("td");
        td.textContent = val;
        tr.appendChild(td);
      });

      const actTd = document.createElement("td");
      const restoreBtn = document.createElement("button");
      restoreBtn.type = "button";
      restoreBtn.className = "btn btn-small";
      restoreBtn.textContent = "移回未归档区";
      restoreBtn.addEventListener("click", function () {
        const nextArchived = (userOptions.archivedSessions || []).filter(function (id) {
          return id !== s.id;
        });
        persistOptionsAndRender({ archivedSessions: nextArchived });
      });
      actTd.appendChild(restoreBtn);
      tr.appendChild(actTd);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    container.appendChild(table);
  }

  const REDACTION_KIND_LABELS = {
    API_KEY: "API Key",
    TOKEN: "Token",
    PASSWORD: "密码",
    PRIVATE_KEY: "私钥",
    HEADER: "认证头",
    PIRTEN_REF: "pirten_ref"
  };

  function formatRedactionCounts(counts) {
    const entries = Object.entries(counts || {}).filter(([, n]) => Number(n) > 0);
    if (!entries.length) return "";
    return entries.map(([kind, n]) => (REDACTION_KIND_LABELS[kind] || kind) + "×" + n).join("、");
  }

  function formatClockTime(ts) {
    const d = new Date(ts);
    return (
      String(d.getHours()).padStart(2, "0") +
      ":" +
      String(d.getMinutes()).padStart(2, "0") +
      ":" +
      String(d.getSeconds()).padStart(2, "0")
    );
  }

  function renderRedactionStatus(vm) {
    const strip = el("redactionStrip");
    if (!strip) return;
    const r = vm.redaction || {};
    const enabled = r.enabled !== false;
    const providers = Array.isArray(r.providers)
      ? r.providers
      : (Array.isArray(vm.options && vm.options.redactProviders) ? vm.options.redactProviders : normalizeRedactProviderList(undefined));
    const providerText = providers.join("、");
    const onlyPirten = providers.length === 1 && providers[0] === "pirten";
    const badge = el("redactionBadge");
    const detail = el("redactionDetail");
    const cumulative = el("redactionCumulative");
    strip.classList.toggle("redaction-off", !enabled || providers.length === 0);
    strip.classList.toggle("redaction-hit", enabled && providers.length > 0 && Number(r.lastTotal) > 0);
    if (!enabled) {
      badge.textContent = "发前脱敏：已关闭";
      detail.textContent = "所有供应商的请求当前都不做脱敏改写，原始内容会直接发出。";
      cumulative.textContent = "";
      return;
    }
    if (providers.length === 0) {
      badge.textContent = "发前脱敏：已开启 · 未勾选供应商";
      detail.textContent = "还没有勾选任何要脱敏的供应商，请求会原样发出。在下方「脱敏供应商」里勾选即可。";
      cumulative.textContent =
        "累计检查 " + (r.checkedRequests || 0) + " 次 · 已脱敏 " + (r.redactedRequests || 0) + " 次 / " + (r.redactedEntries || 0) + " 处";
      return;
    }
    badge.textContent = "发前脱敏：已开启 · " + (onlyPirten ? "仅 pirten" : providerText);
    if (!r.lastCheckedAt) {
      detail.textContent = "等待首个 " + providerText + " 请求…";
      cumulative.textContent = "累计检查 0 次 · 已脱敏 0 次";
      return;
    }
    const lastWhen = formatClockTime(r.lastCheckedAt);
    const lastWho = typeof r.lastProvider === "string" && r.lastProvider ? "（" + r.lastProvider + "）" : "";
    if (Number(r.lastTotal) > 0) {
      const breakdown = formatRedactionCounts(r.lastCounts);
      detail.textContent =
        "最近一次请求" + lastWho + " " + lastWhen + "：已脱敏 " + r.lastTotal + " 处" + (breakdown ? "（" + breakdown + "）" : "");
    } else {
      detail.textContent = "最近一次请求" + lastWho + " " + lastWhen + "：未发现敏感凭据，原样发出";
    }
    const parts = [
      "累计检查 " + (r.checkedRequests || 0) + " 次",
      "已脱敏 " + (r.redactedRequests || 0) + " 次 / " + (r.redactedEntries || 0) + " 处",
      "今日已脱敏 " + (r.todayRedactedRequests || 0) + " 次"
    ];
    if (r.lastRedactedAt) parts.push("最近脱敏 " + formatClockTime(r.lastRedactedAt));
    cumulative.textContent = parts.join(" · ");
  }

  function appendHighlightedRequestText(container, text) {
    const re = /\[(?:REDACTED|HIDDEN)_[A-Z0-9_]+\]/g;
    let lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match.index > lastIndex) {
        container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const span = document.createElement("span");
      span.className = "req-redacted-token";
      span.textContent = match[0];
      container.appendChild(span);
      lastIndex = re.lastIndex;
    }
    if (lastIndex < text.length) {
      container.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function requestSizeLabel(bytes) {
    const n = Number(bytes) || 0;
    return n >= 1024 ? (n / 1024).toFixed(1) + " KB" : n + " B";
  }

  function buildRequestOptionLabel(item, seqNo) {
    const hit = "脱敏 " + (item.redactedTotal || 0) + " 处";
    const changedSegments = Array.isArray(item.items) ? item.items.length : (Number(item.changedItemCount) || 0);
    return "#" + seqNo + " · " + formatClockTime(item.capturedAt) + " · " + (item.provider || "pirten") + " · " + hit + " · " + changedSegments + " 段片段";
  }

  function buildRequestCell(side, text) {
    const wrap = document.createElement("div");
    wrap.className = "req-cell req-cell-" + side;
    const pre = document.createElement("pre");
    pre.className = "req-cell-text";
    appendHighlightedRequestText(pre, text);
    wrap.appendChild(pre);
    return wrap;
  }

  function visibleRedactionText(item, text) {
    // 新快照已在后端裁剪为命中附近片段；旧快照的超长完整段落在前端兜底裁剪。
    if (item && (item.beforeTruncated || item.afterTruncated)) return text;
    return text.length > 1200 ? UI.buildRedactionExcerpt(text, 110, 12) : text;
  }

  function renderRequestPreview(vm) {
    const panel = el("requestPanel");
    if (!panel) return;
    const meta = el("requestMeta");
    const hint = el("requestHint");
    const itemsBox = el("requestItems");
    const select = el("requestSelect");
    if (!meta || !hint || !itemsBox || !select) return;
    panel.classList.add("is-diff-mode");

    const redactionEnabled = !vm.redaction || vm.redaction.enabled !== false;
    const redactProviders = vm.redaction && Array.isArray(vm.redaction.providers) ? vm.redaction.providers : [];
    const rawList = Array.isArray(vm.recentRequests) ? vm.recentRequests : [];
    // 只列出命中脱敏的请求：未命中的请求（无任何敏感凭据）不进列表，
    // 这样 15 条历史额度不会被无命中的请求占满。旧快照缺少标记时保留，避免误删。
    const isRedactedHit = function (it) {
      if (!it || !Array.isArray(it.items)) return false;
      if (Number(it.redactedTotal) > 0) return true;
      if (it.changed === true) return true;
      if (it.changed === false) return false;
      return true;
    };
    const baseList = (rawList.length > 0 ? rawList : (vm.lastRequest ? [vm.lastRequest] : []))
      .filter(isRedactedHit);
    const entries = baseList.map(function (it, idx) {
      const id = typeof it.id === "string" && it.id ? it.id : "req-" + String(it.capturedAt || 0) + "-" + idx;
      return { id: id, item: it };
    });

    if (!redactionEnabled) {
      if (requestSelectSignature !== "__off__") {
        select.textContent = "";
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "脱敏已关闭";
        select.appendChild(opt);
        select.disabled = true;
        requestSelectSignature = "__off__";
      }
      requestRenderKey = "__off__";
      meta.textContent = "发前脱敏已关闭";
      hint.textContent = "脱敏关闭时不生成请求数据预览（避免把未脱敏的凭据写进本地快照）。重新开启并发送请求后再查看。";
      itemsBox.textContent = "";
      return;
    }

    if (entries.length === 0) {
      if (requestSelectSignature !== "__empty__") {
        select.textContent = "";
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "暂无请求";
        select.appendChild(opt);
        select.disabled = true;
        requestSelectSignature = "__empty__";
      }
      requestRenderKey = "__empty__";
      selectedRequestId = null;
      meta.textContent = "尚无命中脱敏的请求";
      hint.textContent = redactProviders.length === 0
        ? "尚未勾选脱敏供应商，因此不会生成差异预览。"
        : "发送一条 " + redactProviders.join(" / ") + " 的含敏感凭据请求后，这里会直接列出脱敏前后的片段。";
      itemsBox.textContent = "";
      return;
    }

    let chosen = selectedRequestId ? entries.find(function (e) { return e.id === selectedRequestId; }) : null;
    if (!chosen) {
      chosen = entries[0];
      selectedRequestId = null;
    }

    const sig = entries.map(function (e) { return e.id; }).join(",");
    if (sig !== requestSelectSignature) {
      select.textContent = "";
      entries.forEach(function (entry, idx) {
        const opt = document.createElement("option");
        opt.value = entry.id;
        opt.textContent = buildRequestOptionLabel(entry.item, entries.length - idx);
        select.appendChild(opt);
      });
      select.disabled = false;
      requestSelectSignature = sig;
    }
    if (select.value !== chosen.id) select.value = chosen.id;

    const lr = chosen.item;
    const lrProvider = lr.provider || "pirten";
    const rawItems = Array.isArray(lr.items) ? lr.items : [];
    // 只渲染脱敏前后确实不同的片段；旧快照里混入的未变化条目在这里也被过滤。
    const visibleItems = rawItems.filter(function (item) {
      return String(item.beforeText || "") !== String(item.afterText || "");
    });
    const totalSegments = Math.max(Number(lr.itemCount) || 0, rawItems.length);
    const hiddenSegments = Math.max(0, totalSegments - visibleItems.length);
    const parts = [
      formatClockTime(lr.capturedAt),
      lrProvider,
      lr.path || "/v1/responses",
      lr.model || "pirten",
      lr.stream ? "stream" : "非流式",
      visibleItems.length + " 段脱敏片段"
    ];
    if (selectedRequestId === null && entries.length > 1) parts.push("最新一条");
    meta.textContent = parts.join(" · ");

    if (lr.changed) {
      const breakdown = formatRedactionCounts(lr.redactedCounts);
      hint.textContent =
        "脱敏 " + lr.redactedTotal + " 处" + (breakdown ? "（" + breakdown + "）" : "") +
        " · 只显示命中的 " + visibleItems.length + " 段" +
        (hiddenSegments > 0 ? "（已隐藏其余 " + hiddenSegments + " 段未变化内容）" : "") +
        " · 每段只保留命中附近，红底为脱敏位置。";
    } else {
      hint.textContent = "本次请求未命中敏感凭据，无脱敏片段可显示。";
    }

    const renderKey = chosen.id + "|" + sig;
    if (renderKey === requestRenderKey) return;
    requestRenderKey = renderKey;

    itemsBox.textContent = "";
    visibleItems.forEach(function (item) {
      const beforeRaw = String(item.beforeText || "");
      const afterRaw = String(item.afterText || "");
      const beforeText = visibleRedactionText(item, beforeRaw);
      const afterText = visibleRedactionText(item, afterRaw);
      const labelText = item.label || "内容";
      const fullLen = Math.max(
        typeof item.beforeLength === "number" ? item.beforeLength : beforeRaw.length,
        typeof item.afterLength === "number" ? item.afterLength : afterRaw.length
      );
      const itemHitCount = Number(item.redactedHits) || (afterRaw.match(/\[(?:REDACTED)_[A-Z0-9_]+\]/g) || []).length;

      const block = document.createElement("div");
      block.className = "req-item is-hit is-expanded";

      const head = document.createElement("div");
      head.className = "req-item-head";
      const headMain = document.createElement("div");
      headMain.className = "req-item-head-main";
      const label = document.createElement("span");
      label.className = "req-item-label";
      label.textContent = labelText;
      const sub = document.createElement("span");
      sub.className = "req-item-sub";
      sub.textContent = itemHitCount + " 处脱敏 · 原段 " + fullLen + " 字符 · 仅显示命中附近";
      headMain.appendChild(label);
      headMain.appendChild(sub);
      head.appendChild(headMain);

      const pair = document.createElement("div");
      pair.className = "req-pair";
      pair.appendChild(buildRequestCell("before", beforeText));
      pair.appendChild(buildRequestCell("after", afterText));

      block.appendChild(head);
      block.appendChild(pair);
      itemsBox.appendChild(block);
    });
    if (visibleItems.length === 0) {
      const empty = document.createElement("div");
      empty.className = "req-more";
      empty.textContent = "本次命中脱敏 " + (lr.redactedTotal || 0) + " 处，但没有可显示的文本片段（命中可能位于工具定义等未分段字段）。";
      itemsBox.appendChild(empty);
    }
  }

  function clearHandoffConfirmation() {
    pendingHandoffConfirmation = "";
    if (handoffConfirmationTimer) clearTimeout(handoffConfirmationTimer);
    handoffConfirmationTimer = null;
  }

  function requireSecondHandoffClick(key) {
    if (pendingHandoffConfirmation === key) {
      clearHandoffConfirmation();
      return true;
    }
    clearHandoffConfirmation();
    pendingHandoffConfirmation = key;
    handoffConfirmationTimer = setTimeout(function () {
      pendingHandoffConfirmation = "";
      handoffConfirmationTimer = null;
      if (currentViewModel) renderAutoHandoff(currentViewModel);
    }, 6000);
    return false;
  }

  function renderHandoffBackendChecks(selectedList) {
    const box = el("autoHandoffBackendList");
    const selected = (Array.isArray(selectedList) ? selectedList : []).filter(v => ["orca", "desktop", "terminal"].includes(v));
    const effective = selected.length ? selected : ["desktop"];
    if (box) {
      box.querySelectorAll("input[type=checkbox][data-handoff-backend]").forEach(function (cb) {
        cb.checked = effective.includes(cb.getAttribute("data-handoff-backend"));
      });
    }
    const hidden = el("optAutoHandoffBackend");
    if (hidden) hidden.value = effective[0];
  }

  function collectHandoffBackends() {
    const box = el("autoHandoffBackendList");
    const out = [];
    if (box) {
      box.querySelectorAll("input[type=checkbox][data-handoff-backend]").forEach(function (cb) {
        const v = cb.getAttribute("data-handoff-backend");
        if (cb.checked && ["orca", "desktop", "terminal"].includes(v) && !out.includes(v)) out.push(v);
      });
    }
    if (out.length === 0) {
      const hidden = el("optAutoHandoffBackend");
      const fallback = hidden && hidden.value;
      out.push(["orca", "desktop", "terminal"].includes(fallback) ? fallback : "desktop");
    }
    return out;
  }

  function autoHandoffSettingsPatch() {
    const projects = (el("optAutoHandoffProjects").value || "").split(/\r?\n/)
      .map(function (item) { return item.trim(); }).filter(Boolean).slice(0, 16);
    const backends = collectHandoffBackends();
    const rawTokenK = Number(el("optAutoHandoffTriggerWarnTokensK")?.value);
    const rawCalls = Number(el("optAutoHandoffTriggerWarnCalls")?.value);
    const warnTokens = rawTokenK >= 50 ? Math.round(rawTokenK * 1000) : (Number(el("optWarnTokens").value) || 220000);
    const warnCalls = rawCalls >= 20 ? Math.round(rawCalls) : (Number(el("optWarnCalls").value) || 70);
    el("optWarnTokens").value = warnTokens;
    el("optWarnCalls").value = warnCalls;
    return {
      autoHandoffBackend: backends[0],
      autoHandoffBackends: backends,
      autoHandoffTriggerCalls: el("optAutoHandoffTriggerCalls") ? el("optAutoHandoffTriggerCalls").checked : true,
      autoHandoffTriggerTokens: el("optAutoHandoffTriggerTokens") ? el("optAutoHandoffTriggerTokens").checked : true,
      warnCalls,
      warnTokens,
      autoHandoffProjects: projects,
      autoHandoffCodexPath: (el("optAutoHandoffCodexPath").value || "").trim(),
      autoHandoffOrcaPath: (el("optAutoHandoffOrcaPath").value || "").trim(),
      autoHandoffOrcaSurface: ["auto", "chat", "terminal"].includes(el("optAutoHandoffOrcaSurface").value) ? el("optAutoHandoffOrcaSurface").value : "auto"
    };
  }

  function renderAutoHandoff(vm) {
    if (!el("autoHandoffPanel")) return;
    const handoff = vm.autoHandoff || {};
    const mode = vm.options.autoHandoffMode || "preview";
    const modeLabels = { preview: "仅预演", semi: "半自动", auto: "全自动" };
    const projects = Array.isArray(handoff.projects) ? handoff.projects : [];
    const listCandidates = function (project) {
      if (!project) return [];
      if (Array.isArray(project.candidates) && project.candidates.length > 0) return project.candidates;
      return project.candidate ? [project.candidate] : [];
    };
    const readyCount = projects.reduce(function (total, p) {
      return total + listCandidates(p).filter(function (c) { return c && c.status === "ready"; }).length;
    }, 0);
    el("autoHandoffSummary").textContent = projects.length === 0
      ? modeLabels[mode] + " · 未配置项目白名单"
      : modeLabels[mode] + " · " + readyCount + " 个可交接候选 / " + projects.length + " 个白名单项目";
    const summaryTag = el("autoHandoffSummaryTag");
    summaryTag.textContent = mode.toUpperCase();
    summaryTag.setAttribute("data-mode", mode);

    el("autoHandoffModes").querySelectorAll("[data-handoff-mode]").forEach(function (button) {
      const buttonMode = button.getAttribute("data-handoff-mode");
      const selected = buttonMode === mode;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.disabled = handoffActionSaving;
      const confirming = pendingHandoffConfirmation === "mode:auto" && buttonMode === "auto";
      button.classList.toggle("needs-confirm", confirming);
      button.textContent = confirming ? "确认全自动" : modeLabels[buttonMode];
    });
    const help = {
      preview: "只检查和展示计划，绝不发送催写指令或创建新会话。",
      semi: "识别预警会话后，点击并二次确认：先向原会话发送 70/70/220K 催写提示词，等它写好 HANDOFF.md 并停下后再创建新会话交接；同一旧会话最多一次。",
      auto: "达到交接红线（请求次数或 220K 上下文）即自动执行：向原会话真实发送 70/70/220K 催写提示词，确认模型写好 HANDOFF.md 并停下后才创建新会话续接；催写未真实发出绝不新建聊天。"
    };
    el("autoHandoffModeHelp").textContent = pendingHandoffConfirmation === "mode:auto"
      ? "再次点击“确认全自动”才会保存。桌面端会先打断并确认停止原会话再新建续接会话（不停住就不新建）；Orca 会话会先催写并校验 HANDOFF.md 再新建。"
      : help[mode];

    const deps = handoff.dependencies || {};
    const depsBox = el("autoHandoffDeps");
    depsBox.textContent = "";
    const configuredBackends = Array.isArray(handoff.backends) && handoff.backends.length > 0
      ? handoff.backends
      : [handoff.backend || "desktop"];
    const hasBackend = name => configuredBackends.includes(name) || projects.some(function (p) {
      return listCandidates(p).some(function (c) { return c && c.backend === name; });
    });
    const needsTerminal = hasBackend("terminal");
    const needsOrca = hasBackend("orca");
    const needsDesktop = hasBackend("desktop");
    const depItems = [];
    if (needsOrca) {
      depItems.push({ ok: deps.orcaFound, text: deps.orcaFound ? "Orca CLI 已就绪（负责 Orca 会话）" : "未找到 Orca CLI", path: deps.orcaPath });
      depItems.push({ ok: true, text: "Orca 会话：通过 Orca CLI 催写并在 Orca 新建续接" });
    }
    if (needsDesktop || (!needsOrca && !needsTerminal)) {
      depItems.push({ ok: deps.desktopProtocolFound, text: deps.desktopProtocolFound ? "桌面接口已就绪（负责桌面端会话）" : "未找到 Codex 桌面接口", path: deps.codexPath });
      depItems.push({ ok: true, text: "桌面端会话：在原会话输入框真实发送催写 → 写好 HANDOFF.md 并停下后新建桌面会话（默认不强切窗口）" });
    }
    if (needsTerminal) {
      depItems.push({ ok: deps.terminalFound, text: deps.terminalFound ? "Windows Terminal 回退已就绪" : "需要 Windows Terminal，但未找到", path: deps.terminalPath });
    }
    depItems.push(
      { ok: true, text: "仅限 Pirten 预警会话" },
      { ok: !handoff.locksCorrupt, text: handoff.locksCorrupt ? "防重复锁文件异常，已阻止执行" : "同会话防重复锁已启用" }
    );
    depItems.forEach(function (item) {
      const chip = document.createElement("span");
      chip.className = "handoff-dep " + (item.ok ? "ok" : "missing");
      chip.textContent = item.text;
      if (item.path) chip.title = item.path;
      depsBox.appendChild(chip);
    });

    const list = el("autoHandoffProjects");
    list.textContent = "";
    if (projects.length === 0) {
      const empty = document.createElement("div");
      empty.className = "auto-handoff-empty";
      empty.textContent = "尚未监听项目。点击“项目与启动设置”，每行填写一个项目绝对路径；留空时不会监听任何项目。";
      list.appendChild(empty);
    }
    const statusLabels = { none: "等待文件", waiting: "未达预警", ready: "可以交接", starting: "正在交接", launching: "正在交接", launched: "已发起续接", failed: "交接失败", blocked: "已阻止", disabled: "已终止交接" };
    const aliasMap = userOptions.autoHandoffSessionLabels && typeof userOptions.autoHandoffSessionLabels === "object"
      ? userOptions.autoHandoffSessionLabels : {};
    for (const project of projects) {
      const candidates = listCandidates(project);
      const row = document.createElement("div");
      row.className = "auto-handoff-project";
      const head = document.createElement("div");
      head.className = "auto-handoff-project-head";
      const name = document.createElement("div");
      name.className = "auto-handoff-project-name";
      name.textContent = project.project;
      name.title = project.project;
      head.appendChild(name);
      if (candidates.length > 1) {
        const count = document.createElement("span");
        count.className = "auto-handoff-project-count";
        count.textContent = candidates.length + " 个并行会话";
        head.appendChild(count);
      }
      row.appendChild(head);
      const candidateList = document.createElement("div");
      candidateList.className = "auto-handoff-candidate-list";
      if (candidates.length === 0) {
        const none = document.createElement("div");
        none.className = "auto-handoff-project-meta";
        none.textContent = "暂无候选 · " + (project.lastError || "检查项目 HANDOFF.md 与监控预警中");
        candidateList.appendChild(none);
      }
      for (const candidate of candidates) {
        const candidateRow = document.createElement("div");
        candidateRow.className = "auto-handoff-candidate-row";
        const main = document.createElement("div");
        main.className = "auto-handoff-candidate-main";
        const alias = String((candidate.threadId && aliasMap[candidate.threadId]) || aliasMap[candidate.id] || candidate.alias || "").replace(/[\r\n\t]+/g, " ").trim();
        // 按“最近真实指令 → 会话标题 → 最初任务 → 最后进展”的顺序取第一个能区分会话的名字；
        // 只在整句就是 HANDOFF 续接模板句时才跳过，不再因为句子中提到 HANDOFF.md 就藏成“未命名会话”。
        const titleInfo = UI.resolveHandoffCandidateTitle(candidate, alias);
        const rawTitle = titleInfo.rawTitle;
        const displayTitle = titleInfo.displayTitle;
        const titleLine = document.createElement("div");
        titleLine.className = "auto-handoff-candidate-title";
        const titleName = document.createElement("strong");
        titleName.className = "auto-handoff-candidate-name";
        titleName.textContent = displayTitle;
        titleName.title = alias ? ("备注名：" + alias + (rawTitle ? "（原会话标题：" + rawTitle + "）" : "")) : rawTitle;
        titleLine.appendChild(titleName);
        if (candidate.sessionShortId) {
          const idTag = document.createElement("span");
          idTag.className = "auto-handoff-candidate-id";
          idTag.textContent = "原会话 #" + candidate.sessionShortId;
          titleLine.appendChild(idTag);
        }
        const originator = String((candidate.profile && candidate.profile.originator) || "");
        const sourceKind = String((candidate.profile && candidate.profile.source) || "");
        const isDesktopSource = originator === "codex_work_desktop" || originator === "Codex Desktop" || (sourceKind === "vscode" && originator !== "codex-tui");
        const sourceTag = document.createElement("span");
        sourceTag.className = "auto-handoff-tag source" + (isDesktopSource ? " desktop" : "");
        sourceTag.textContent = isDesktopSource
          ? "来源：桌面端"
          : (originator === "codex-tui" || sourceKind === "cli")
            ? (candidate.orcaModality || candidate.backend === "orca" ? "来源：Orca 终端" : "来源：终端 CLI")
            : (candidate.backend === "orca" ? "来源：Orca" : candidate.backend === "desktop" ? "来源：桌面端" : "来源：Codex");
        titleLine.appendChild(sourceTag);
        if (candidate.status !== "waiting" && candidate.backend) {
          const channelTag = document.createElement("span");
          channelTag.className = "auto-handoff-tag channel " + candidate.backend;
          channelTag.textContent = candidate.backend === "desktop"
            ? "交接：桌面接口"
            : candidate.backend === "orca" ? "交接：Orca CLI" : "交接：终端标签页";
          titleLine.appendChild(channelTag);
        }
        main.appendChild(titleLine);

        const metaBits = [];
        if (candidate.lastActivityAt) metaBits.push("最近活跃 " + UI.formatRelativeTime(candidate.lastActivityAt));
        if (candidate.totalCalls || candidate.strictTurns || candidate.inputTokens) {
          metaBits.push((candidate.totalCalls || 0) + " 次调用 / " + (candidate.strictTurns || 0) + " 回合 / " + UI.formatTokens(candidate.inputTokens || 0) + " tokens");
        }
        if (candidate.profile) metaBits.push(candidate.profile.sandbox + " / " + candidate.profile.approval);
        if (candidate.model) metaBits.push(candidate.model);
        if (metaBits.length > 0) {
          const meta = document.createElement("div");
          meta.className = "auto-handoff-project-meta";
          meta.textContent = metaBits.join(" · ");
          main.appendChild(meta);
        }
        const reasonLine = document.createElement("div");
        reasonLine.className = "auto-handoff-candidate-reason";
        const candidateDisabled = isAutoHandoffDisabled(candidate);
        reasonLine.textContent = candidateDisabled
          ? "已终止该对话的自动交接；不会自动催写、重试或新建会话，其他对话不受影响。"
          : (candidate.reason || "检查项目 HANDOFF.md 与监控预警中");
        main.appendChild(reasonLine);
        if (candidate.sessionShortId) {
          const aliasInput = document.createElement("input");
          aliasInput.type = "text";
          aliasInput.className = "handoff-candidate-alias";
          aliasInput.maxLength = 40;
          aliasInput.placeholder = "给这个会话起个备注名，便于区分（如：登录修复）";
          aliasInput.value = alias;
          aliasInput.setAttribute("aria-label", "给会话 " + candidate.sessionShortId + " 设置备注名");
          aliasInput.addEventListener("keydown", function (event) {
            if (event.key === "Enter") {
              event.preventDefault();
              aliasInput.blur();
            }
          });
          aliasInput.addEventListener("change", async function () {
            if (handoffActionSaving) return;
            const value = String(aliasInput.value || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 40);
            const nextLabels = Object.assign({}, userOptions.autoHandoffSessionLabels || {});
            const labelKey = candidate.threadId || candidate.id;
            if (value) nextLabels[labelKey] = value;
            else {
              delete nextLabels[labelKey];
              delete nextLabels[candidate.id];
            }
            handoffActionSaving = true;
            aliasInput.disabled = true;
            const ok = await persistOptionsAndRender({ autoHandoffSessionLabels: nextLabels });
            handoffActionSaving = false;
            handoffLocalNotice = ok
              ? (value ? "备注名已保存，仅本机显示。" : "已清除备注名。")
              : "备注名保存失败，请检查 Magpie 连接。";
            if (currentViewModel) renderAutoHandoff(currentViewModel);
          });
          main.appendChild(aliasInput);
        }
        candidateRow.appendChild(main);
        const side = document.createElement("div");
        side.className = "auto-handoff-project-side";
        const status = document.createElement("span");
        const statusName = candidateDisabled ? "disabled" : (candidate.status || "none");
        status.className = "handoff-candidate-status " + statusName;
        let statusText = statusLabels[statusName] || statusName;
        if (statusName === "waiting") {
          if (candidate.waitingKind === "running") statusText = "运行中";
          else if (candidate.waitingKind === "unmatched") statusText = "未找到会话";
          else if (candidate.waitingKind === "threshold") statusText = "未达预警";
          else if (candidate.waitingKind === "project-busy") statusText = "等待交接";
        }
        status.textContent = statusText;
        side.appendChild(status);
        if (candidate.id && (candidate.sessionShortId || candidate.sessionId || candidate.threadId)) {
          const sessionAction = document.createElement("button");
          sessionAction.type = "button";
          sessionAction.className = "btn btn-small " + (candidateDisabled ? "btn-amber" : "btn-danger-ghost");
          sessionAction.setAttribute(candidateDisabled ? "data-toggle-handoff-session" : "data-terminate-handoff", candidate.id);
          sessionAction.textContent = candidateDisabled ? "恢复自动交接" : "终止交接";
          sessionAction.title = candidateDisabled
            ? "重新允许这个对话参与自动交接"
            : "立即终止这个对话的交接并关闭后续自动交接，不影响其他对话；已创建的新会话无法撤回";
          sessionAction.disabled = handoffActionSaving;
          side.appendChild(sessionAction);
        }
        if (!candidateDisabled && candidate.canApprove && mode === "semi" && candidate.status === "ready") {
          const approve = document.createElement("button");
          approve.type = "button";
          approve.className = "btn btn-small btn-primary";
          approve.setAttribute("data-approve-handoff", candidate.id);
          const confirming = pendingHandoffConfirmation === "approve:" + candidate.id;
          const desktop = candidate.backend !== "terminal";
          approve.textContent = confirming ? (desktop ? "再次确认交接" : "再次确认打开") : (desktop ? "开始交接" : "打开新标签页");
          approve.disabled = handoffActionSaving;
          side.appendChild(approve);
        }
        if (!candidateDisabled && candidate.status === "failed" && candidate.sessionShortId) {
          const reset = document.createElement("button");
          reset.type = "button";
          reset.className = "btn btn-small";
          reset.setAttribute("data-reset-handoff", candidate.id);
          const confirmingReset = mode === "auto" && pendingHandoffConfirmation === "reset:" + candidate.id;
          reset.textContent = confirmingReset ? "确认立即重试" : "允许重试";
          reset.disabled = handoffActionSaving;
          reset.title = mode === "auto"
            ? "立即清除该会话失败记录并仅对它重试一次（会打断原会话并新建会话续接）"
            : mode === "semi"
              ? "清除该会话的失败记录；随后点击“开始交接”并确认"
              : "清除该会话的失败记录（仅预演不会执行）";
          side.appendChild(reset);
        }
        candidateRow.appendChild(side);
        candidateList.appendChild(candidateRow);
      }
      row.appendChild(candidateList);
      list.appendChild(row);
    }

    const notices = [];
    if (handoffLocalNotice) notices.push(handoffLocalNotice);
    if (handoff.lastAction && handoff.lastAction.message) notices.push(handoff.lastAction.message);
    const actionBox = el("autoHandoffLastAction");
    actionBox.textContent = notices.join(" ");
    actionBox.classList.toggle("hidden", notices.length === 0);

    // 后端已消费一次性确认；终态后清掉面板里的批准 ID，避免配置中长期残留。
    if (userOptions.autoHandoffApproveId && !handoffActionSaving) {
      const rawApproval = String(userOptions.autoHandoffApproveId);
      const approvalParts = rawApproval.split(":");
      const approvalRun = approvalParts[0] || "";
      const approvalCandidate = approvalParts[1] || "";
      const approvalIssuedAt = Number(approvalParts[2]) || 0;
      const staleRun = approvalRun !== String(handoff.runId || "");
      const expired = approvalIssuedAt > 0 && Date.now() - approvalIssuedAt > 60_000;
      const approved = projects.reduce(function (all, p) { return all.concat(listCandidates(p)); }, []).find(function (c) {
        return c && c.id === approvalCandidate && (c.status === "launched" || c.status === "failed" || c.status === "starting");
      });
      if (staleRun || expired || approved) {
        userOptions = Object.assign({}, userOptions, { autoHandoffApproveId: "" });
        Promise.resolve(UI.savePluginOptions(userOptions)).catch(function () {});
      }
    }
  }

  async function setAutoHandoffMode(mode) {
    if (!['preview', 'semi', 'auto'].includes(mode) || handoffActionSaving) return;
    if (mode === "auto" && (currentViewModel && currentViewModel.options.autoHandoffMode) !== "auto") {
      if (!requireSecondHandoffClick("mode:auto")) {
        handoffLocalNotice = "请再次点击“确认全自动”；6 秒内未确认则取消。";
        renderAutoHandoff(currentViewModel);
        return;
      }
    } else {
      clearHandoffConfirmation();
    }
    handoffActionSaving = true;
    handoffLocalNotice = "";
    renderAutoHandoff(currentViewModel);
    const ok = await persistOptionsAndRender({ autoHandoffMode: mode, autoHandoffApproveId: "" });
    handoffActionSaving = false;
    handoffLocalNotice = ok
      ? (mode === "auto" ? "全自动已保存：只响应此后新变化的合格 HANDOFF，不补跑旧文件。" : mode === "semi" ? "半自动已保存：仍需逐个候选二次确认。" : "已回到仅预演：不会启动新会话。")
      : "模式保存失败，未提交新的执行配置。";
    renderAutoHandoff(currentViewModel);
  }

  async function approveAutoHandoff(candidateId) {
    if (handoffActionSaving || !currentViewModel) return;
    const candidate = (currentViewModel.autoHandoff.projects || []).reduce(function (all, p) {
      const list = Array.isArray(p.candidates) && p.candidates.length > 0 ? p.candidates : (p.candidate ? [p.candidate] : []);
      return all.concat(list);
    }, []).find(function (c) { return c && c.id === candidateId && c.canApprove && c.status === "ready"; });
    if (!candidate) return;
    if (!requireSecondHandoffClick("approve:" + candidateId)) {
      handoffLocalNotice = "请再次点击“再次确认交接”；只会执行一次，6 秒内未确认则取消。";
      renderAutoHandoff(currentViewModel);
      return;
    }
    handoffActionSaving = true;
    handoffLocalNotice = "";
    renderAutoHandoff(currentViewModel);
    const runIdText = String((currentViewModel.autoHandoff || {}).runId || "");
    const ok = await persistOptionsAndRender({ autoHandoffMode: "semi", autoHandoffApproveId: runIdText + ":" + candidateId + ":" + Date.now() });
    handoffActionSaving = false;
    handoffLocalNotice = ok ? "一次性确认已提交，等待本机返回打开状态；这不表示任务已经续跑成功。" : "确认保存失败，未提交执行请求。";
    renderAutoHandoff(currentViewModel);
  }

  async function resetAutoHandoff(candidateId) {
    if (handoffActionSaving || !currentViewModel) return;
    const mode = currentViewModel.options.autoHandoffMode;
    if (mode === "auto" && !requireSecondHandoffClick("reset:" + candidateId)) {
      handoffLocalNotice = "请再次点击“确认立即重试”：将立即打断该原会话并只对它交接一次，6 秒内未确认则取消。";
      renderAutoHandoff(currentViewModel);
      return;
    }
    handoffActionSaving = true;
    handoffLocalNotice = "";
    renderAutoHandoff(currentViewModel);
    const ok = await persistOptionsAndRender({ autoHandoffResetId: candidateId + ":" + Date.now() });
    handoffActionSaving = false;
    handoffLocalNotice = ok
      ? mode === "auto"
        ? "已提交该会话的单次重试，正在后台执行；请稍后查看会话状态。"
        : mode === "semi"
          ? "已清除该会话的失败记录；请点击“开始交接”并二次确认重试。"
          : "已清除该会话的失败记录（当前仅预演不会执行）。"
      : "清除失败记录失败，请稍后再试。";
    if (ok) {
      userOptions = Object.assign({}, userOptions, { autoHandoffResetId: "" });
      try { await UI.savePluginOptions(userOptions); } catch { /* 已消费，下次保存会继续清空 */ }
    }
    if (currentViewModel) renderAutoHandoff(currentViewModel);
  }

  function renderDashboard() {
    const vm = UI.projectViewModelWithOptions(rawSnapshot, userOptions);
    currentViewModel = vm;
    renderMonitorProviderLists(vm.options.monitorProviders);

    el("providerModelTag").textContent =
      "只读旁路监控 · " + vm.options.monitorProviders.join("、") + " / " + vm.options.targetModel;
    el("syncTimeLabel").textContent = rawSnapshot
      ? "实时同步 · " + UI.formatRelativeTime(rawSnapshot.generatedAt)
      : "就绪 · 等待首个请求流经网关";

    el("statTodayTotal").textContent = String(vm.summary.todayTotal);
    el("statTodayReady").textContent = String(vm.summary.todayReady);
    el("localThresholdNote").textContent = "用户消息 ≥" + vm.options.minUserTurns + " 条且完成回合 ≥" + vm.options.minQualifyRounds;
    el("statRunning").textContent = String(vm.summary.runningCount);
    el("statRescueCount").textContent = String(vm.summary.rescueCount);
    el("statAlertCount").textContent = String(vm.summary.alertCount);

    renderBanners(vm);
    renderRedactionStatus(vm);
    renderAutoHandoff(vm);
    renderRequestPreview(vm);

    const activeContainer = el("activeSessionList");
    activeContainer.textContent = "";
    el("activeCountLabel").textContent = vm.activeSessions.length + " 条未归档 · " + vm.summary.runningCount + " 条待响应";

    if (vm.activeSessions.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-box";
      const title = document.createElement("h3");
      title.className = "empty-title";
      title.textContent = "暂无未归档的用户会话";
      const desc = document.createElement("p");
      desc.className = "empty-desc";
      desc.textContent =
        "打开 Windows Codex 桌面版并通过 Magpie 网关向 " +
        vm.options.monitorProviders.join("、") +
        "（" +
        vm.options.targetModel +
        "）发送任务后，这里会显示本地消息计数、请求预算和上下文提醒。";
      empty.appendChild(title);
      empty.appendChild(desc);
      activeContainer.appendChild(empty);
    } else {
      for (const session of vm.activeSessions) {
        activeContainer.appendChild(buildSessionCard(session, vm, vm.activeSessions));
      }
    }

    const backgroundContainer = el("backgroundSessionList");
    backgroundContainer.textContent = "";
    el("backgroundCountLabel").textContent = vm.backgroundSessions.length + " 条未归档";
    el("backgroundSection").classList.toggle("hidden", vm.backgroundSessions.length === 0);
    for (const session of vm.backgroundSessions) backgroundContainer.appendChild(buildSessionCard(session, vm, []));
    renderArchivedTable(vm.archivedSessions, vm.options);
  }

  function bindEvents() {
    el("btnCopyWriteHandoff").addEventListener("click", async function () {
      const res = await UI.copyTextSafe(UI.TEMPLATES.writeHandoff);
      showCopyFeedback("催写 5 小节 HANDOFF.md 收尾指令", res);
    });

    el("btnCopyResumeHandoff").addEventListener("click", async function () {
      const res = await UI.copyTextSafe(UI.TEMPLATES.resumeHandoff);
      showCopyFeedback("新窗口首句「阅读 HANDOFF.md 继续执行」", res);
    });

    el("btnCopyAgentsMd").addEventListener("click", async function () {
      const res = await UI.copyTextSafe(UI.TEMPLATES.agentsMd);
      showCopyFeedback("开发与交接规范", res);
    });

    const requestSelect = el("requestSelect");
    if (requestSelect) {
      requestSelect.addEventListener("change", function () {
        selectedRequestId = requestSelect.value || null;
        if (currentViewModel) renderRequestPreview(currentViewModel);
      });
    }

    el("btnToggleSettings").addEventListener("click", function () {
      const drawer = el("settingsDrawer");
      const willOpen = drawer.classList.contains("hidden");
      if (willOpen) {
        populateSettingsForm(UI.projectViewModelWithOptions(rawSnapshot, userOptions).options);
        drawer.classList.remove("hidden");
        // 抽屉在顶栏正下方；展开后滚动到可见位置，避免用户点了按钮却看不到变化
        if (typeof drawer.scrollIntoView === "function") {
          drawer.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      } else {
        drawer.classList.add("hidden");
      }
    });

    // 监控供应商勾选列表在渲染时各自绑定 change，两处同步并自动保存。

    el("btnSaveSettings").addEventListener("click", async function () {
      await persistOptionsAndRender({
        ...monitorProviderSelectionPatch(),
        ...autoHandoffSettingsPatch(),
        targetModel: el("optTargetModel").value.trim() || "gpt-6.3-astra",
        warnCalls: Number(el("optWarnCalls").value) || 70,
        warnTurns: Number(el("optWarnTurns").value) || 70,
        warnTokens: Number(el("optWarnTokens").value) || 220000,
        minQualifyRounds: Number(el("optMinQualifyRounds").value) || 15,
        idleRescueMinutes: Number(el("optIdleRescueMinutes").value) || 15,
        desktopNotifications: el("optDesktopNotifications").checked,
        notificationSound: (el("optNotificationSound") || { checked: true }).checked,
        autoMergeSubagents: el("optAutoMergeSubagents").checked,
        pirtenRedactionEnabled: el("optPirtenRedaction").checked,
        redactProviders: collectSelectedRedactProviders()
      });
      el("settingsDrawer").classList.add("hidden");
    });

    // 脱敏开关：点选即自动保存，无需再点「保存设置」；下一个请求即可生效。
    el("optPirtenRedaction").addEventListener("change", async function () {
      const enabled = el("optPirtenRedaction").checked;
      setRedactProviderInputsDisabled(!enabled);
      await persistOptionsAndRender({ pirtenRedactionEnabled: enabled });
      const hint = el("redactionAutoSaveHint");
      if (hint) {
        hint.textContent = enabled ? "已自动保存，下一个发往所选供应商的请求生效" : "已关闭并自动保存，下一个请求起不再脱敏";
      }
    });

    // 重新读取 Magpie 供应商列表（主面板脱敏状态条）
    for (const reloadId of ["btnReloadProvidersMain"]) {
      const reloadBtn = el(reloadId);
      if (reloadBtn) {
        reloadBtn.addEventListener("click", function () {
          refreshMagpieProviders();
        });
      }
    }

    el("autoHandoffModes").addEventListener("click", function (event) {
      const button = event.target.closest("[data-handoff-mode]");
      if (button) setAutoHandoffMode(button.getAttribute("data-handoff-mode"));
    });
    el("autoHandoffProjects").addEventListener("click", function (event) {
      const approveButton = event.target.closest("[data-approve-handoff]");
      if (approveButton) {
        approveAutoHandoff(approveButton.getAttribute("data-approve-handoff"));
        return;
      }
      const resetButton = event.target.closest("[data-reset-handoff]");
      if (resetButton) {
        resetAutoHandoff(resetButton.getAttribute("data-reset-handoff"));
        return;
      }
      const toggleButton = event.target.closest("[data-toggle-handoff-session]");
      if (toggleButton) {
        const candidate = findAutoHandoffCandidate(toggleButton.getAttribute("data-toggle-handoff-session"));
        if (candidate) toggleAutoHandoffForSession(candidate);
        return;
      }
      const terminateButton = event.target.closest("[data-terminate-handoff]");
      if (terminateButton) {
        const candidate = findAutoHandoffCandidate(terminateButton.getAttribute("data-terminate-handoff"));
        if (candidate) terminateAutoHandoffForSession(candidate);
      }
    });
    el("btnAutoHandoffSettings").addEventListener("click", function () {
      const drawer = el("settingsDrawer");
      populateSettingsForm(UI.projectViewModelWithOptions(rawSnapshot, userOptions).options);
      drawer.classList.remove("hidden");
      el("optAutoHandoffProjects").focus();
      if (typeof drawer.scrollIntoView === "function") drawer.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    const backendChecksBox = el("autoHandoffBackendList");
    if (backendChecksBox) {
      backendChecksBox.querySelectorAll("input[type=checkbox][data-handoff-backend]").forEach(function (cb) {
        cb.addEventListener("change", async function () {
          const selected = collectHandoffBackends();
          if (selected.length === 0 || backendChecksBox.querySelectorAll("input[type=checkbox][data-handoff-backend]:checked").length === 0) {
            cb.checked = true;
            handoffLocalNotice = "启动方式至少保留勾选 1 项。";
            renderAutoHandoff(currentViewModel);
            return;
          }
          const ok = await persistOptionsAndRender(autoHandoffSettingsPatch());
          handoffLocalNotice = ok
            ? ("启动方式已保存（当前勾选 " + selected.length + " 项），桌面端与 Orca/CLI 会话将按来源分别交接。")
            : "启动配置保存失败。";
          renderAutoHandoff(currentViewModel);
        });
      });
    }
    for (const inputId of ["optAutoHandoffProjects", "optAutoHandoffCodexPath", "optAutoHandoffOrcaPath", "optAutoHandoffOrcaSurface"]) {
      el(inputId).addEventListener("change", async function () {
        const ok = await persistOptionsAndRender(autoHandoffSettingsPatch());
        handoffLocalNotice = ok ? "自动交接项目与启动配置已保存并重新检查。" : "启动配置保存失败。";
        renderAutoHandoff(currentViewModel);
      });
    }

    el("btnResetSettings").addEventListener("click", async function () {
      const resetPatch = {
        providerId: "pirten",
        monitorProviders: ["pirten"],
        targetModel: "gpt-6.3-astra",
        warnCalls: 70,
        autoHandoffTriggerCalls: true,
        autoHandoffTriggerTokens: true,
        dangerCalls: 95,
        maxCalls: 100,
        warnTurns: 70,
        dangerTurns: 95,
        minUserTurns: 2,
        minQualifyRounds: 15,
        warnTokens: 220000,
        dangerTokens: 240000,
        maxTokens: 250000,
        idleRescueMinutes: 15,
        desktopNotifications: true,
        autoMergeSubagents: true,
        autoHandoffMode: "preview",
        autoHandoffBackend: "desktop",
        autoHandoffBackends: ["desktop"],
        autoHandoffProjects: [],
        autoHandoffCodexPath: "",
        autoHandoffOrcaPath: "",
        autoHandoffOrcaSurface: "auto",
        autoHandoffApproveId: "",
        autoHandoffStopId: "",
        autoHandoffDisabledSessions: [],
        pirtenRedactionEnabled: true,
        redactProviders: ["pirten"]
      };
      populateSettingsForm(resetPatch);
      await persistOptionsAndRender(resetPatch);
    });

    let clearConfirmPending = false;
    let clearConfirmTimer = null;
    el("btnClearHistory").addEventListener("click", async function () {
      const btn = el("btnClearHistory");
      if (!clearConfirmPending) {
        clearConfirmPending = true;
        btn.textContent = "再次点击确认清空";
        clearConfirmTimer = setTimeout(function () {
          clearConfirmPending = false;
          btn.textContent = "清空本地记录";
        }, 4000);
        return;
      }
      clearConfirmPending = false;
      if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
      btn.textContent = "清空本地记录";
      await persistOptionsAndRender({
        clearBeforeTimestamp: Date.now(),
        archivedSessions: [],
        splitSessionIds: [],
        mergeSessionMap: {}
      });
    });
  }

  bindEvents();
  renderDashboard();
  // 启动时读取一次 Magpie 供应商列表（providers:list 权限），填充设置里的脱敏范围选项。
  refreshMagpieProviders();

  UI.initMagpieBridge(function (savedOpts) {
    userOptions = Object.assign({}, userOptions, savedOpts);
    renderDashboard();
    // 已保存的脱敏范围可能在桥接就绪前才同步过来；抽屉开着就整体刷新表单，否则刷新主面板脱敏列表。
    const savedVmOpts = UI.projectViewModelWithOptions(rawSnapshot, userOptions).options;
    const drawer = el("settingsDrawer");
    if (drawer && !drawer.classList.contains("hidden")) {
      populateSettingsForm(savedVmOpts);
    } else {
      renderRedactProviderList(savedVmOpts.redactProviders);
    }
  });

  function isEditingTextField() {
    const active = document.activeElement;
    if (!active || !active.tagName) return false;
    if (active.tagName === "TEXTAREA") return true;
    if (active.tagName !== "INPUT") return false;
    return ["", "text", "search", "url"].includes(String(active.type || "").toLowerCase());
  }

  UI.startSnapshotPolling(function (freshData) {
    const unchanged = rawSnapshot && freshData && rawSnapshot.generatedAt === freshData.generatedAt;
    rawSnapshot = freshData;
    if (unchanged || isEditingTextField()) {
      // 快照未更新或用户正在输入备注/路径时只刷新同步时间，避免定时重绘清空输入框焦点
      if (currentViewModel && freshData && typeof freshData.generatedAt === "number") {
        el("syncTimeLabel").textContent = "实时同步 · " + UI.formatRelativeTime(freshData.generatedAt);
      }
      return;
    }
    renderDashboard();
  }, 2500);
})();
