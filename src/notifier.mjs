/**
 * 跨平台原生桌面通知器（重点适配 Windows 原生 Toast / 托盘气泡回退）
 *
 * 安全准则：
 * - Windows 下统一使用 UTF-16LE Base64 (-EncodedCommand) 传递参数，彻底杜绝命令行拼接注入与中文乱码。
 * - 完全异步非阻塞触发（带超时保护），绝不拖慢网关请求链路。
 * - 内置同 key 冷却去重，防止连续工具调用刷屏。
 * - 提示音先于弹窗播放：即使弹窗被系统「专注助手 / 勿扰」拦截，也能听到提醒。
 * - 每次派发与各通道的实际结果写入 notify.log（路径由调用方传入），便于排查「勾选了却没提醒」。
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const sentCooldownMap = new Map();
const DEFAULT_COOLDOWN_MS = 10 * 60_000;
const NOTIFY_LOG_MAX_BYTES = 256 * 1024;

function escapeXml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// 去掉会破坏 XML / 单行文本的控制字符（换行保留为空格，避免标题被截断）
function sanitizeText(str = "") {
  return String(str)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r?\n/g, " ")
    .trim();
}

function appendNotifyLog(logFile, line) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const stamp = new Date().toTimeString().slice(0, 8);
    const text = stamp + " " + line + "\n";
    let size = 0;
    try {
      size = fs.statSync(logFile).size;
    } catch {
      size = 0;
    }
    if (size > NOTIFY_LOG_MAX_BYTES) fs.writeFileSync(logFile, text, "utf8");
    else fs.appendFileSync(logFile, text, "utf8");
  } catch {
    // 诊断日志属于尽力而为，任何失败都静默降级
  }
}

export function buildWindowsNotifyPowerShell(title, body) {
  const xmlTitle = escapeXml(sanitizeText(title));
  const xmlBody = escapeXml(sanitizeText(body));
  const psTitle = sanitizeText(title).replace(/'/g, "''");
  const psBody = sanitizeText(body).replace(/'/g, "''");

  return `
$ErrorActionPreference = 'Continue'
$logPath = $env:MAGPIE_PIRTEN_NOTIFY_LOG
function Write-NotifyLog([string]$msg) {
  if (-not $logPath) { return }
  try { Add-Content -LiteralPath $logPath -Value ((Get-Date).ToString('HH:mm:ss') + ' ' + $msg) -Encoding UTF8 } catch {}
}
$steps = @()

# 1) 提示音：先响，弹窗被系统拦截时也能听到
if ($env:MAGPIE_PIRTEN_NOTIFY_SOUND -eq '1') {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Media.SystemSounds]::Exclamation.Play()
    Start-Sleep -Milliseconds 350
    [System.Media.SystemSounds]::Exclamation.Play()
    $steps += 'sound=ok'
  } catch {
    $steps += ('sound=FAILED ' + $_.Exception.Message)
  }
} else {
  $steps += 'sound=off'
}

# 2) 原生 Toast：优先用系统已注册的 Windows PowerShell AUMID（未注册的 AppId 在 Win11 上会「不报错但静默丢弃」，
#    这正是「勾了却没提醒」的常见原因），失败再试插件自己的 AppId
$shown = $false
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
  $xmlStr = '<toast><visual><binding template="ToastGeneric"><text>${xmlTitle}</text><text>${xmlBody}</text></binding></visual></toast>'
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($xmlStr)
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  foreach ($appId in @('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe', 'Magpie Pirten Monitor')) {
    try {
      $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
      $notifier.Show($toast)
      $shown = $true
      $steps += ('toast=ok via ' + $appId)
      break
    } catch {
      $steps += ('toast=FAILED via ' + $appId + ' :: ' + $_.Exception.Message)
    }
  }
} catch {
  $steps += ('toast=unavailable :: ' + $_.Exception.Message)
}

# 3) 托盘气泡兜底
if (-not $shown) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $notify = New-Object System.Windows.Forms.NotifyIcon
    $notify.Icon = [System.Drawing.SystemIcons]::Warning
    $notify.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Warning
    $notify.BalloonTipTitle = '${psTitle}'
    $notify.BalloonTipText = '${psBody}'
    $notify.Visible = $true
    $notify.ShowBalloonTip(5000)
    Start-Sleep -Milliseconds 5200
    $notify.Dispose()
    $steps += 'balloon=ok'
  } catch {
    $steps += ('balloon=FAILED ' + $_.Exception.Message)
  }
}

Write-NotifyLog ('os-notify ' + ($steps -join ' | '))
`.trim();
}

export function dispatchDesktopNotifications(notifications = [], options = {}) {
  if (!Array.isArray(notifications) || notifications.length === 0) return [];
  if (options.desktopNotifications === false) return [];

  const now = Date.now();
  const cooldownMs = Number(options.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  const sound = options.notificationSound !== false;
  const logFile = typeof options.logFile === "string" && options.logFile ? options.logFile : "";
  const dispatched = [];

  for (const item of notifications) {
    if (!item || !item.title) continue;
    const dedupeKey = item.key || `${item.title}:${item.body}`;
    const lastSent = sentCooldownMap.get(dedupeKey) ?? 0;
    if (now - lastSent < cooldownMs) continue;

    sentCooldownMap.set(dedupeKey, now);
    dispatched.push(item);

    if (typeof options.customTransport === "function") {
      try {
        options.customTransport(item);
      } catch {
        // ignore custom transport failure
      }
      continue;
    }

    if (options.dryRun) continue;

    fireOsNotification(item.title, item.body || "", { sound, logFile, level: item.level || "" });
  }

  return dispatched;
}

function fireOsNotification(title, body, opts = {}) {
  const sound = opts.sound !== false;
  const logFile = opts.logFile || "";
  try {
    if (process.platform === "win32") {
      const script = buildWindowsNotifyPowerShell(title, body);
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      appendNotifyLog(logFile, "dispatch level=" + (opts.level || "-") + " sound=" + (sound ? "on" : "off") + " title=" + sanitizeText(title));
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        {
          // 注意：这里绝不能用 detached 模式启动。实测在 Windows 11 上 detached（DETACHED_PROCESS）会让
          // powershell.exe 约 90ms 内以退出码 0 直接结束、脚本根本不执行——这正是「勾了提醒却从来没响过」的根因。
          stdio: "ignore",
          windowsHide: true,
          env: Object.assign({}, process.env, {
            MAGPIE_PIRTEN_NOTIFY_LOG: logFile,
            MAGPIE_PIRTEN_NOTIFY_SOUND: sound ? "1" : "0"
          })
        }
      );
      child.on("error", (error) => {
        appendNotifyLog(logFile, "spawn-failed " + (error && error.message ? error.message : String(error)));
      });
      child.unref();
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }, 15000);
      timer.unref?.();
    } else if (process.platform === "darwin") {
      const safeTitle = sanitizeText(title).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const safeBody = sanitizeText(body).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      appendNotifyLog(logFile, "dispatch level=" + (opts.level || "-") + " sound=" + (sound ? "on" : "off") + " title=" + sanitizeText(title));
      const args = ["-e", `display notification "${safeBody}" with title "${safeTitle}"`];
      if (sound) args.push("-e", "beep");
      const child = spawn("osascript", args, { stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
    } else if (process.platform === "linux") {
      appendNotifyLog(logFile, "dispatch level=" + (opts.level || "-") + " sound=off title=" + sanitizeText(title));
      const child = spawn("notify-send", [sanitizeText(title), sanitizeText(body)], {
        stdio: "ignore"
      });
      child.on("error", () => {});
      child.unref();
    }
  } catch {
    // 桌面通知属于尽力而为辅助提醒，任何系统环境缺失都静默降级，不影响网关稳定性
  }
}

export function resetNotificationCooldowns() {
  sentCooldownMap.clear();
}
