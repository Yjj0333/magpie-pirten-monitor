// 桌面端（Codex / ChatGPT Work）原生停止按钮触发器。
// 背景：桌面 App 自己持有会话的 active writer（私有 stdio app-server），外部临时 app-server
// 执行 thread/resume 必然报 "already has an active writer"，无法从协议层中断桌面 App 内的 turn。
// 因此这里通过 Windows UI Automation 找到目标会话界面上的原生「停止」按钮并调用 Invoke()：
//   - 不移动鼠标、不模拟全局按键、不注入任何提示文本，等同于用户手动点了一下停止按钮；
//   - 先通过 codex://threads/<threadId> 深链精确切换到目标会话，避免误停其他聊天；
//   - 严格区分只读 probe（绝不点击）与 stop（执行点击）两种模式：先只读确认在跑才点，点完只读确认空闲；
//   - 以「停止按钮消失、回到发送按钮（idle）」作为当前 turn 已真正结束的确认依据。

import { spawn } from "node:child_process";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUDGE_PROMPT_PREFIX = "当前会话已达到建议交接条件";

// 只读取探测结果，判断「此刻能不能安全发送催写」：窗口存在、输入框存在且没有被用户手打草稿占用。
// 运行中（state=running）本身不阻止催写——确认无草稿后才可以继续执行停止并发送。
function evaluateNudgeProbe(probe) {
  const state = String(probe?.state || "unknown");
  if (state === "no-window" || state === "no-visible-window") {
    return { ok: false, code: state, reason: "未找到桌面 App 窗口" };
  }
  if (state === "error" || state === "timeout" || state === "unknown") {
    return { ok: false, code: state, reason: `桌面 App 状态探测失败（${state}）` };
  }
  if (probe && probe.hasInput === false) {
    return { ok: false, code: "no-input", reason: "未找到桌面输入框" };
  }
  const existing = String(probe?.inputText ?? "").trim();
  if (existing && !existing.startsWith(NUDGE_PROMPT_PREFIX)) {
    return { ok: false, code: "draft-occupied", reason: "原会话输入框已有未发送的用户草稿，为避免覆盖草稿未发送催写" };
  }
  return { ok: true, state };
}

/**
 * 催写前置检查（纯只读，绝不点击停止/发送、绝不修改输入框）。
 * 必须在停止原会话之前调用：草稿占用 / 无窗口 / 无输入框时直接返回 ok:false，
 * 让调用方在不打断用户当前对话的前提下失败退出。
 */
export async function preflightDesktopNudge(threadId, options = {}) {
  const id = String(threadId || "").trim();
  if (!UUID_RE.test(id)) return { ok: false, code: "invalid-id", reason: "threadId 不是有效 UUID" };
  const platform = options.platform || process.platform;
  if (platform !== "win32" && !options.runUia) return { ok: false, code: "unsupported", reason: "仅 Windows 桌面端支持原生输入框催写" };
  const openThread = options.openThread || ((tid) => defaultOpenThread(tid, options.spawnImpl || spawn));
  const sleep = options.sleepImpl || ((ms) => new Promise(r => setTimeout(r, ms)));
  const runUia = options.runUia || ((mode, extra = {}) => runPowerShellUia(mode, { ...options, ...extra }));
  const switchDelayMs = Number(options.switchDelayMs ?? 1_800);

  try { openThread(id); } catch { /* 继续尝试探测 */ }
  await sleep(switchDelayMs);
  const probe = await runUia("probe");
  return evaluateNudgeProbe(probe);
}

function defaultOpenThread(threadId, spawnImpl = spawn) {
  if (process.platform !== "win32" || !UUID_RE.test(String(threadId || ""))) return false;
  try {
    const child = spawnImpl("explorer.exe", [`codex://threads/${threadId}`], {
      stdio: "ignore", windowsHide: true, shell: false, detached: false
    });
    child.once?.("error", () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function buildUiaScript(mode, prompt = "") {
  const allowInvoke = mode === "stop" || mode === "send" ? "$true" : "$false";
  const promptB64 = Buffer.from(String(prompt || ""), "utf8").toString("base64");
  return `
$ErrorActionPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$mode = '${mode}'
$allowInvoke = ${allowInvoke}
$promptB64 = '${promptB64}'

function Write-Result($obj) {
  $json = $obj | ConvertTo-Json -Compress
  [Console]::Out.Write($json)
}

function Get-InputText($el) {
  if (-not $el) { return "" }
  try {
    $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($vp) { return [string]$vp.Current.Value }
  } catch {}
  try {
    $tp = $el.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
    if ($tp) { return [string]$tp.DocumentRange.GetText(-1) }
  } catch {}
  return ""
}

function Find-Composer($windowEl) {
  $editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
  $edits = $windowEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
  $input = $null
  $bestY = -1
  foreach ($e in $edits) {
    if ($e.Current.IsOffscreen) { continue }
    $cls = [string]$e.Current.ClassName
    $ename = [string]$e.Current.Name
    if ($ename -match '搜索|Search') { continue }
    $y = 0
    try { $y = $e.Current.BoundingRectangle.Y } catch {}
    $isPm = $cls -like '*ProseMirror*'
    $curPm = $false
    if ($input) { $curPm = ([string]$input.Current.ClassName -like '*ProseMirror*') }
    if (-not $input) { $input = $e; $bestY = $y; continue }
    if ($isPm -and -not $curPm) { $input = $e; $bestY = $y; continue }
    if ($isPm -eq $curPm -and $y -gt $bestY) { $input = $e; $bestY = $y }
  }
  return $input
}

$procIds = @((Get-Process ChatGPT -ErrorAction SilentlyContinue).Id)
if ($procIds.Count -eq 0) {
  $procIds = @((Get-Process Codex -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*WindowsApps*' }).Id)
}
if ($procIds.Count -eq 0) {
  Write-Result @{ state = 'no-window' }
  exit 0
}

$root = [System.Windows.Automation.AutomationElement]::RootElement
$top = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
$win = $null
foreach ($w in $top) {
  if ($procIds -contains $w.Current.ProcessId -and $w.Current.Name -and -not $w.Current.IsOffscreen) {
    if ($w.Current.ClassName -like 'Chrome_WidgetWin*' -or $w.Current.Name -like 'ChatGPT*' -or $w.Current.Name -like '*Codex*') {
      $win = $w
      break
    }
  }
}
if (-not $win) {
  foreach ($w in $top) {
    if ($procIds -contains $w.Current.ProcessId -and $w.Current.Name) {
      if ($w.Current.ClassName -like 'Chrome_WidgetWin*') { $win = $w; break }
    }
  }
}
if (-not $win) {
  Write-Result @{ state = 'no-visible-window' }
  exit 0
}

$btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$buttons = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)

# send 模式：只找最靠下的输入框右下角「发送」按钮（绝不点侧边栏其它同名按钮）
if ($mode -eq 'send') {
  $sendBtn = $null
  $bestBtnY = -1
  foreach ($b in $buttons) {
    if ($b.Current.IsOffscreen) { continue }
    $trim = ([string]$b.Current.Name).Trim()
    if ($trim -eq '发送' -or $trim -eq '发送消息' -or $trim -eq 'Send') {
      $y = 0
      try { $y = $b.Current.BoundingRectangle.Y } catch {}
      if ($y -ge $bestBtnY) { $bestBtnY = $y; $sendBtn = $b }
    }
  }
  if (-not $sendBtn) {
    # 兜底：确认输入框里确实是本次催写文本（非用户其它草稿）时，聚焦输入框按 Enter 发送
    $composerForEnter = Find-Composer $win
    $curEnterText = (Get-InputText $composerForEnter).Trim()
    if ($composerForEnter -and $curEnterText.StartsWith('当前会话已达到建议交接条件')) {
      try {
        try { $composerForEnter.SetFocus() } catch {}
        Start-Sleep -Milliseconds 200
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
        Write-Result @{ state = 'sent-clicked'; buttonName = 'Enter' }
        exit 0
      } catch {}
    }
    Write-Result @{ state = 'no-send-button' }
    exit 0
  }
  $bname = ([string]$sendBtn.Current.Name).Trim()
  try {
    $pattern = $sendBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    if ($pattern) {
      $pattern.Invoke()
      Write-Result @{ state = 'sent-clicked'; buttonName = $bname }
      exit 0
    }
  } catch {}
  Write-Result @{ state = 'send-cannot-invoke'; buttonName = $bname }
  exit 0
}

# 其它模式（probe / stop / fill）先取输入框与按钮状态
$composer = Find-Composer $win
$inputText = if ($composer) { Get-InputText $composer } else { "" }
$hasInput = ($null -ne $composer)
$inputEnabled = if ($composer) { [bool]$composer.Current.IsEnabled } else { $false }

# fill 模式：只写入催写文本并校验读回，绝不点击发送；若输入框已有用户非催写草稿则拒绝覆盖
if ($mode -eq 'fill') {
  if (-not $composer) {
    Write-Result @{ state = 'no-input' }
    exit 0
  }
  if (-not $inputEnabled) {
    Write-Result @{ state = 'input-disabled' }
    exit 0
  }
  $curTrim = $inputText.Trim()
  if ($curTrim.Length -gt 0 -and -not $curTrim.StartsWith('当前会话已达到建议交接条件')) {
    $preview = $curTrim.Substring(0, [Math]::Min(30, $curTrim.Length))
    Write-Result @{ state = 'draft-occupied'; preview = $preview }
    exit 0
  }
  $prompt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($promptB64))
  $after = ""
  try {
    $vp = $composer.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($vp) {
      $vp.SetValue($prompt)
      Start-Sleep -Milliseconds 350
      $after = Get-InputText $composer
    }
  } catch {}
  if ($after.Trim().Length -lt 20) {
    try {
      Set-Clipboard -Value $prompt
      try { $composer.SetFocus() } catch {}
      Start-Sleep -Milliseconds 200
      try { $vp = $composer.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); if ($vp) { $vp.SetValue("") } } catch {}
      Add-Type -AssemblyName System.Windows.Forms
      [System.Windows.Forms.SendKeys]::SendWait("^v")
      Start-Sleep -Milliseconds 500
      $after = Get-InputText $composer
    } catch {}
  }
  $afterTrim = $after.Trim()
  if ($afterTrim.StartsWith('当前会话已达到建议交接条件')) {
    Write-Result @{ state = 'filled'; length = $after.Length }
  } else {
    Write-Result @{ state = 'fill-failed'; length = $after.Length }
  }
  exit 0
}

$stopBtn = $null
$hasSend = $false
foreach ($b in $buttons) {
  if ($b.Current.IsOffscreen) { continue }
  $name = [string]$b.Current.Name
  if ([string]::IsNullOrWhiteSpace($name)) { continue }
  $trim = $name.Trim()
  if ($trim -eq '发送' -or $trim -eq '发送消息' -or $trim -eq '继续' -or $trim -eq 'Send' -or $trim -eq 'Continue') { $hasSend = $true }
  $isStop = $trim -match '^(停止|停止生成|停止响应|停止生成内容|Stop|Stop generating|Stop response)$'
  if (-not $isStop -and $trim.Length -le 20 -and ($trim -match '停止' -or $trim -match '^Stop')) {
    if ($trim -notmatch '项目|聊天|历史|所有') { $isStop = $true }
  }
  if ($isStop -and -not $stopBtn) { $stopBtn = $b }
}

if ($stopBtn) {
  $bname = ([string]$stopBtn.Current.Name).Trim()
  if ($allowInvoke -and $mode -eq 'stop') {
    try {
      $pattern = $stopBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      if ($pattern) {
        $pattern.Invoke()
        Write-Result @{ state = 'invoked'; buttonName = $bname; hasInput = $hasInput; inputText = $inputText }
        exit 0
      }
    } catch {}
    Write-Result @{ state = 'running'; canInvoke = $false; buttonName = $bname; hasInput = $hasInput; inputText = $inputText }
    exit 0
  }
  Write-Result @{ state = 'running'; canInvoke = $true; buttonName = $bname; hasInput = $hasInput; inputText = $inputText }
  exit 0
}

if ($hasSend -or $hasInput) {
  Write-Result @{ state = 'idle'; hasInput = $hasInput; inputText = $inputText }
  exit 0
}
Write-Result @{ state = 'unknown'; hasInput = $hasInput; inputText = $inputText }
`;
}

export function buildPowerShellEncodedCommand(script) {
  return Buffer.from(String(script || ""), "utf16le").toString("base64");
}

export function runPowerShellUia(mode = "probe", options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = options.timeoutMs || 15_000;
  const scriptMode = ["probe", "stop", "fill", "send"].includes(mode) ? mode : "probe";
  return new Promise(resolve => {
    let child;
    try {
      const script = buildUiaScript(scriptMode, options.prompt || "");
      const encoded = buildPowerShellEncodedCommand(script);
      child = spawnImpl("powershell.exe", [
        "-NoProfile", "-STA", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded
      ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
    } catch (error) {
      resolve({ state: "error", error: String(error?.message || error) });
      return;
    }
    let out = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      finish({ state: "timeout" });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", chunk => { out = (out + chunk.toString("utf8")).slice(-16_384); });
    child.once("error", error => finish({ state: "error", error: String(error?.message || error) }));
    child.once("close", () => {
      const text = out.trim();
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try { finish(JSON.parse(text.slice(start, end + 1))); return; } catch { /* 继续 fallback */ }
      }
      finish({ state: "unknown", raw: text.slice(-200) });
    });
  });
}

/**
 * 纯只读探测桌面 App 当前是否有正在运行的 turn（绝不点击任何控件）。
 * 返回 state: "idle"（无停止按钮、有发送按钮） | "running"（发现停止按钮） | "no-window" | "unknown" | ...
 */
export async function probeDesktopThreadIdle(options = {}) {
  return runPowerShellUia("probe", options);
}

/**
 * 通过原生「停止」按钮打断桌面端指定会话的当前 turn，并用只读探测确认回到空闲状态。
 * 若目标会话本来就处于空闲（无停止按钮），不会点击任何按钮，直接返回 stopped: true。
 */
export async function stopDesktopThreadTurn(threadId, options = {}) {
  const id = String(threadId || "").trim();
  if (!UUID_RE.test(id)) return { stopped: false, attempts: 0, lastState: "invalid-id", reason: "threadId 不是有效 UUID" };
  const platform = options.platform || process.platform;
  if (platform !== "win32") return { stopped: false, attempts: 0, lastState: "unsupported", reason: "仅 Windows 桌面端支持原生停止按钮打断" };

  const openThread = options.openThread || ((tid) => defaultOpenThread(tid, options.spawnImpl || spawn));
  const sleep = options.sleepImpl || ((ms) => new Promise(r => setTimeout(r, ms)));
  const runUia = options.runUia || ((mode) => runPowerShellUia(mode, options));
  const switchDelayMs = Number(options.switchDelayMs ?? 1_800);
  const afterInvokeMs = Number(options.afterInvokeMs ?? 1_500);
  const maxClicks = Number(options.maxClicks || 4);
  const maxChecks = Number(options.maxChecks || 8);

  try { openThread(id); } catch { /* 深链失败也继续尝试探测 */ }
  await sleep(switchDelayMs);

  // 第一轮先纯只读检查：本来就没在跑则直接确认空闲，绝不点击
  let first = await runUia("probe");
  if (first?.state === "no-window") {
    return { stopped: true, attempts: 0, lastState: "process-exited" };
  }
  if (first?.state === "idle") {
    await sleep(800);
    const confirmIdle = await runUia("probe");
    if (confirmIdle?.state === "idle" || confirmIdle?.state === "no-window") {
      return { stopped: true, attempts: 0, lastState: "idle-confirmed" };
    }
    first = confirmIdle;
  }

  let attempts = 0;
  let lastState = first?.state || "unknown";
  for (let i = 0; i < maxChecks; i++) {
    const check = i === 0 ? first : await runUia("probe");
    const state = check?.state || "unknown";
    lastState = state;
    if (state === "no-window") {
      return { stopped: true, attempts, lastState: "process-exited" };
    }
    if (state === "idle") {
      await sleep(800);
      const confirmIdle = await runUia("probe");
      if (confirmIdle?.state === "idle" || confirmIdle?.state === "no-window") {
        return { stopped: true, attempts, lastState: "idle-confirmed" };
      }
      lastState = confirmIdle?.state || state;
      await sleep(afterInvokeMs);
      continue;
    }
    if (state === "running" && attempts < maxClicks) {
      const clicked = await runUia("stop");
      lastState = clicked?.state || lastState;
      if (clicked?.state === "invoked") attempts += 1;
      await sleep(afterInvokeMs);
      continue;
    }
    // running 但已达到点击上限，或 unknown/no-window 等待后复查
    await sleep(afterInvokeMs);
    if (state === "running" && attempts >= maxClicks) {
      // 再给它最后一次空闲确认机会
      continue;
    }
  }
  return {
    stopped: false,
    attempts,
    lastState,
    reason: "桌面会话状态未确认回到空闲（仍显示运行中或未识别到发送按钮）"
  };
}

/**
 * 通过桌面 App 原生输入框向指定原会话真实发送催写提示词（用户在原会话聊天里 100% 可见）。
 * 安全约束：
 *  1. 先切到目标会话并确保当前回合已停止（空闲则直接通过）；
 *  2. 若输入框已有用户手打的非催写草稿，绝不覆盖、绝不发送（返回 draft-occupied）；
 *  3. 填入后校验文本确实进入输入框，才 Invoke 最底部的「发送」按钮；
 *  4. 发送后只读确认输入框清空或会话进入运行状态（出现停止按钮），未确认绝不视为发送成功。
 */
export async function sendDesktopNudgePrompt(threadId, prompt, options = {}) {
  const id = String(threadId || "").trim();
  const text = String(prompt || "");
  if (!UUID_RE.test(id)) return { ok: false, code: "invalid-id", reason: "threadId 不是有效 UUID" };
  if (text.trim().length < 10 || text.length > 20_000) return { ok: false, code: "invalid-prompt", reason: "催写文本为空或超长" };
  const platform = options.platform || process.platform;
  if (platform !== "win32" && !options.runUia) return { ok: false, code: "unsupported", reason: "仅 Windows 桌面端支持原生输入框催写" };

  const openThread = options.openThread || ((tid) => defaultOpenThread(tid, options.spawnImpl || spawn));
  const sleep = options.sleepImpl || ((ms) => new Promise(r => setTimeout(r, ms)));
  const runUia = options.runUia || ((mode, extra = {}) => runPowerShellUia(mode, { ...options, ...extra }));
  const switchDelayMs = Number(options.switchDelayMs ?? 1_800);
  const confirmTimeoutMs = Number(options.confirmTimeoutMs ?? 15_000);
  const confirmPollMs = Number(options.confirmPollMs ?? 1_000);

  try { openThread(id); } catch { /* 继续 */ }
  await sleep(switchDelayMs);

  if (!options.skipPreStop) {
    // 关键顺序：先用只读 probe 确认窗口/输入框可用、且没有被用户草稿占用，再决定是否停止原会话。
    // 绝不能像以前那样先停掉用户正在跑的对话，再发现草稿占用发不出去——那会变成「停了却什么都没发」。
    const preProbe = await runUia("probe");
    const preCheck = evaluateNudgeProbe(preProbe);
    if (!preCheck.ok) return preCheck;

    let pre = null;
    try {
      pre = await stopDesktopThreadTurn(id, {
        ...options,
        openThread: (t) => { try { openThread(t); } catch {} return true; },
        runUia
      });
    } catch (e) {
      pre = { stopped: false, reason: String(e?.message || e) };
    }
    if (!pre?.stopped) {
      return { ok: false, code: "stop-failed", reason: pre?.reason || "原会话当前回合未确认停止，未发送催写" };
    }
  }

  const before = await runUia("probe");
  const beforeCheck = evaluateNudgeProbe(before);
  if (!beforeCheck.ok) return beforeCheck;

  const filled = await runUia("fill", { prompt: text });
  if (filled?.state !== "filled") {
    const code = filled?.state || "fill-failed";
    return {
      ok: false,
      code,
      reason: code === "draft-occupied"
        ? "原会话输入框存在用户草稿，未覆盖发送"
        : `催写文本未能写入桌面输入框（${code}）`
    };
  }

  await sleep(300);
  const sent = await runUia("send");
  if (sent?.state !== "sent-clicked") {
    return {
      ok: false,
      code: sent?.state || "send-failed",
      reason: `催写已填入输入框但未确认点击发送（${sent?.state || "未知"}），请到原会话查看并手动处理，未新建会话`
    };
  }

  const deadline = Date.now() + confirmTimeoutMs;
  while (Date.now() <= deadline) {
    const p = await runUia("probe");
    if (p?.state === "running") {
      return { ok: true, confirmedRunning: true, method: "desktop-uia-input" };
    }
    if (p && typeof p.inputText === "string" && p.inputText.trim() === "") {
      return { ok: true, confirmedRunning: false, method: "desktop-uia-input" };
    }
    await sleep(confirmPollMs);
  }
  return { ok: false, code: "send-unconfirmed", reason: "点击发送后未确认消息已提交（输入框未清空也未进入运行状态），未新建会话" };
}
