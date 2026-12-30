/**
 * 跨平台原生桌面通知器（重点适配 Windows 原生 Toast / 托盘气泡回退）
 *
 * 安全准则：
 * - Windows 下统一使用 UTF-16LE Base64 (-EncodedCommand) 传递参数，彻底杜绝命令行拼接注入与中文乱码。
 * - 完全异步非阻塞触发（带超时保护），绝不拖慢网关请求链路。
 * - 内置同 key 冷却去重，防止连续工具调用刷屏。
 */

import { spawn } from "node:child_process";

const sentCooldownMap = new Map();
const DEFAULT_COOLDOWN_MS = 10 * 60_000;

function escapeXml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildWindowsToastPowerShell(title, body) {
  const xmlTitle = escapeXml(title);
  const xmlBody = escapeXml(body);
  const psTitle = String(title).replace(/'/g, "''");
  const psBody = String(body).replace(/'/g, "''");

  return `
$ErrorActionPreference = 'Stop'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
  $xmlStr = '<toast><visual><binding template="ToastGeneric"><text>${xmlTitle}</text><text>${xmlBody}</text></binding></visual></toast>'
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($xmlStr)
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Magpie Pirten Monitor')
  $notifier.Show($toast)
} catch {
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
  } catch {}
}
`.trim();
}

export function dispatchDesktopNotifications(notifications = [], options = {}) {
  if (!Array.isArray(notifications) || notifications.length === 0) return [];
  if (options.desktopNotifications === false) return [];

  const now = Date.now();
  const cooldownMs = Number(options.cooldownMs ?? DEFAULT_COOLDOWN_MS);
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

    fireOsNotification(item.title, item.body || "");
  }

  return dispatched;
}

function fireOsNotification(title, body) {
  try {
    if (process.platform === "win32") {
      const script = buildWindowsToastPowerShell(title, body);
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        { detached: true, stdio: "ignore", windowsHide: true }
      );
      child.on("error", () => {});
      child.unref();
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }, 8000);
      timer.unref?.();
    } else if (process.platform === "darwin") {
      const safeTitle = String(title).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const safeBody = String(body).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const child = spawn(
        "osascript",
        ["-e", `display notification "${safeBody}" with title "${safeTitle}"`],
        { detached: true, stdio: "ignore" }
      );
      child.on("error", () => {});
      child.unref();
    } else if (process.platform === "linux") {
      const child = spawn("notify-send", [String(title), String(body)], {
        detached: true,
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
