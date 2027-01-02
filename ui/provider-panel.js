/*
 * pirten 供应商详情页嵌入式摘要卡片渲染脚本
 */

(function () {
  const UI = window.PirtenSharedUI;
  let rawSnapshot = window.__PIRTEN_LIVE_STATE__ || null;
  let userOptions = {};

  function el(id) {
    return document.getElementById(id);
  }

  function renderPanel() {
    const vm = UI.projectViewModelWithOptions(rawSnapshot, userOptions);
    el("panelStatReady").textContent = vm.summary.todayReady + " / " + vm.summary.todayTotal;
    el("panelStatRunning").textContent = String(vm.summary.runningCount);
    el("panelStatRescue").textContent = String(vm.summary.rescueCount);
    el("panelStatAlert").textContent = String(vm.summary.alertCount);

    const box = el("panelLatestBox");
    box.textContent = "";

    if (vm.activeSessions.length === 0) {
      const meta = document.createElement("div");
      meta.className = "session-meta";
      meta.textContent = "暂无未归档的用户会话（完整详情与历史列表可在左侧栏「Pirten 监控台」查看）。";
      box.appendChild(meta);
      return;
    }

    const latest = vm.activeSessions[0];
    const card = document.createElement("div");
    card.className = "session-card";
    card.setAttribute("data-level", latest.status.level);

    const head = document.createElement("div");
    head.className = "session-head";

    const titleWrap = document.createElement("div");
    titleWrap.className = "session-title-wrap";
    const title = document.createElement("strong");
    title.textContent = "最近活动的用户会话：「" + latest.title + "」 · " + latest.provider;
    const pill = document.createElement("span");
    pill.className = "status-pill";
    pill.setAttribute("data-level", latest.status.level);
    pill.textContent = latest.status.badgeText;
    titleWrap.appendChild(title);
    titleWrap.appendChild(pill);
    head.appendChild(titleWrap);

    const nums = document.createElement("span");
    nums.className = "session-meta";
    nums.textContent =
      "请求尝试 " +
      latest.totalCalls +
      "/" + vm.options.maxCalls + " · 用户消息 " +
      latest.userTurns +
      "/" + vm.options.minUserTurns + " · 完成 " +
      latest.conservativeRounds +
      "/" + vm.options.minQualifyRounds + " 回合 · 上下文峰值 " +
      UI.formatTokens(latest.inputTokens);
    if (latest.countSource === "unverified") {
      nums.textContent = "请求尝试 " + latest.totalCalls + "/" + vm.options.maxCalls + " · 消息与回合待核对 · 上下文峰值 " + UI.formatTokens(latest.inputTokens);
    }
    head.appendChild(nums);
    card.appendChild(head);

    const envBox = document.createElement("div");
    envBox.className = "envelope-box";
    envBox.appendChild(
      UI.buildFlightEnvelopeSvg(
        latest.totalCalls,
        vm.options.warnCalls,
        vm.options.dangerCalls,
        vm.options.maxCalls,
        latest.status.level
      )
    );
    card.appendChild(envBox);
    box.appendChild(card);
  }

  el("panelBtnCopyHandoff").addEventListener("click", async function () {
    const opts = UI.projectViewModelWithOptions(rawSnapshot, userOptions).options;
    const res = await UI.copyTextSafe(UI.buildHandoffWritePrompt(opts));
    const notice = el("panelCopyNotice");
    if (res.ok) {
      notice.textContent = "已复制「催写 5 小节 HANDOFF.md」收尾指令";
      notice.classList.remove("hidden");
      setTimeout(function () {
        notice.classList.add("hidden");
      }, 2800);
    }
  });

  renderPanel();

  UI.initMagpieBridge(function (savedOpts) {
    userOptions = Object.assign({}, userOptions, savedOpts);
    renderPanel();
  });

  UI.startSnapshotPolling(function (freshData) {
    rawSnapshot = freshData;
    renderPanel();
  }, 2500);
})();
