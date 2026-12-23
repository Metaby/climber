import { execFile } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

/**
 * Screenshot capture (spec: Media). Free (no approval) for project windows: the VS Code
 * window of the session's workspace, a program whose executable lies inside the workspace
 * (what the agent built and started), and a browser whose active tab is on localhost (the
 * project's dev server). Anything else needs approval. Ephemeral by default (sent to the
 * model only); blocked when the model has no vision. Windows only: PowerShell + user32
 * PrintWindow, UI Automation for the browser's address bar.
 */
export interface WindowInfo { pid: number; title: string; process: string; path?: string; }

export type WindowKind = "vscode-workspace" | "workspace-app" | "project-tab" | "other";

export function captureAllowedFree(target: { kind: WindowKind }): boolean {
  return target.kind !== "other";
}

const BROWSERS = /^(chrome|msedge|brave|vivaldi|opera|firefox|arc|chromium)$/i;

/** A localhost address as browsers show it (with or without scheme). */
export function isLocalUrl(url: string): boolean {
  return /^(https?:\/\/)?(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|[\w.-]+\.localhost)(:\d+)?(\/|$|\?|#)/i.test(url.trim());
}

function ps(script: string, timeout = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout, maxBuffer: 4_000_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().split("\n")[0])); else resolve(String(stdout));
    });
  });
}

export async function listWindows(): Promise<WindowInfo[]> {
  const out = await ps("Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object Id,ProcessName,MainWindowTitle,Path | ConvertTo-Json -Compress");
  const parsed = JSON.parse(out.trim() || "[]");
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.filter((r: any) => r?.MainWindowTitle).map((r: any) => ({ pid: Number(r.Id), title: String(r.MainWindowTitle), process: String(r.ProcessName), path: r.Path ? String(r.Path) : undefined }));
}

/** The active tab's address of a browser window (UI Automation: the first edit field is the address bar). */
export async function browserUrl(pid: number): Promise<string | null> {
  const script = `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$h = (Get-Process -Id ${pid}).MainWindowHandle
$el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
$edit = $el.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
if ($edit) { $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value }`;
  try { return (await ps(script, 10_000)).trim() || null; } catch { return null; }
}

/** Synchronous part: the VS Code window showing this workspace, or a program from inside it. */
export function classifyWindow(w: WindowInfo, workspaceRoot: string): WindowKind {
  const folder = basename(workspaceRoot).toLowerCase();
  if (/^code$/i.test(w.process) && folder && w.title.toLowerCase().includes(folder)) return "vscode-workspace";
  if (w.path && isInside(workspaceRoot, w.path)) return "workspace-app";
  return "other";
}

/** Full check, including a browser showing a localhost page. */
export async function classifyWindowFull(w: WindowInfo, workspaceRoot: string): Promise<WindowKind> {
  const k = classifyWindow(w, workspaceRoot);
  if (k !== "other" || !BROWSERS.test(w.process)) return k;
  const url = await browserUrl(w.pid);
  return url && isLocalUrl(url) ? "project-tab" : "other";
}

function isInside(root: string, file: string): boolean {
  const r = resolve(root).toLowerCase(), f = resolve(file).toLowerCase();
  return f.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** Capture a window by pid as JPEG (max width 1568 px). Returns a data URL. */
export async function captureWindow(pid: number): Promise<{ dataUrl: string; width: number; height: number }> {
  const file = join(tmpdir(), `climber-shot-${pid}-${Date.now()}.jpg`);
  const script = `
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public class ClimberShot {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
  public struct RECT { public int L, T, R, B; }
}
"@
[ClimberShot]::SetProcessDPIAware() | Out-Null
$h = (Get-Process -Id ${pid}).MainWindowHandle
$r = New-Object ClimberShot+RECT; [ClimberShot]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.R - $r.L; $hh = $r.B - $r.T
if ($w -le 0 -or $hh -le 0) { throw "window is minimized or has no size" }
$bmp = New-Object System.Drawing.Bitmap $w, $hh
$g = [System.Drawing.Graphics]::FromImage($bmp); $dc = $g.GetHdc(); [ClimberShot]::PrintWindow($h, $dc, 2) | Out-Null; $g.ReleaseHdc($dc); $g.Dispose()
$scale = [Math]::Min(1.0, 1568.0 / $w)
$nw = [int]($w * $scale); $nh = [int]($hh * $scale)
$out = New-Object System.Drawing.Bitmap $nw, $nh
$g2 = [System.Drawing.Graphics]::FromImage($out); $g2.InterpolationMode = 'HighQualityBicubic'; $g2.DrawImage($bmp, 0, 0, $nw, $nh); $g2.Dispose()
$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$p = New-Object System.Drawing.Imaging.EncoderParameters 1
$p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), 80L
$out.Save('${file.replace(/'/g, "''")}', $enc, $p)
Write-Output "$nw x $nh"`;
  const dims = (await ps(script)).trim().split(/\s*x\s*/).map(Number);
  const data = readFileSync(file);
  rmSync(file, { force: true });
  return { dataUrl: `data:image/jpeg;base64,${data.toString("base64")}`, width: dims[0] || 0, height: dims[1] || 0 };
}
