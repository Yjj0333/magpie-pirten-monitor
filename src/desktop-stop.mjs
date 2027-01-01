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

function buildUiaScript(mode) {
  const allowInvoke = mode === "stop" ? "$true" : "$false";
  return `
$ErrorActionPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$allowInvoke = ${allowInvoke}
$procIds = @((Get-Process ChatGPT -ErrorAction SilentlyContinue).Id)
if ($procIds.Count -eq 0) {
  $procIds = @((Get-Process Codex -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*WindowsApps*' }).Id)
}
if ($procIds.Count -eq 0) {
  [Console]::Out.Write('{"state":"no-window"}')
  exit 0
}

$root = [System.Windows.Automation.AutomationElement]::RootElement
$top = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
$win = $null
foreach ($w in $top) {
  if ($procIds -contains $w.Current.ProcessId -and $w.Current.Name) {
    if ($w.Current.ClassName -like 'Chrome_WidgetWin*' -or $w.Current.Name -like 'ChatGPT*' -or $w.Current.Name -like '*Codex*') {
      $win = $w
      break
    }
  }
}
if (-not $win) {
  [Console]::Out.Write('{"state":"no-visible-window"}')
  exit 0
}

$btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$buttons = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
$stopBtn = $null
$hasSend = $false

foreach ($b in $buttons) {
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
  $bjson = ConvertTo-Json $bname -Compress
  if ($allowInvoke) {
    try {
      $pattern = $stopBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      if ($pattern) {
        $pattern.Invoke()
        [Console]::Out.Write('{"state":"invoked","buttonName":' + $bjson + '}')
        exit 0
      }
    } catch {}
    [Console]::Out.Write('{"state":"running","canInvoke":false,"buttonName":' + $bjson + '}')
    exit 0
  }
  [Console]::Out.Write('{"state":"running","canInvoke":true,"buttonName":' + $bjson + '}')
  exit 0
}

if ($hasSend) {
  [Console]::Out.Write('{"state":"idle"}')
  exit 0
}
[Console]::Out.Write('{"state":"unknown"}')
`;
}

export function buildPowerShellEncodedCommand(script) {
  return Buffer.from(String(script || ""), "utf16le").toString("base64");
}

export function runPowerShellUia(mode = "probe", options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = options.timeoutMs || 10_000;
  return new Promise(resolve => {
    let child;
    try {
      const script = buildUiaScript(mode === "stop" ? "stop" : "probe");
      const encoded = buildPowerShellEncodedCommand(script);
      child = spawnImpl("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded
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
