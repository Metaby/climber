import * as vscode from "vscode";
import { qrSvg } from "./qr.js";
import { newNonce } from "./webview.js";
import type { SidecarClient } from "./client.js";

const svg = (paths: string) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const COPY_ICON = svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>');
const CHECK_ICON = svg('<path d="M20 6 9 17l-5-5"/>');

/**
 * Device pairing (spec): VS Code shows a QR code with a one-time token (5 min,
 * single use) and the relay address; scanning it on the device pairs the
 * device. Devices are listed here and can be revoked immediately.
 */
export class PairingPanel {
  private static current: PairingPanel | undefined;
  private timer: NodeJS.Timeout | null = null;

  static show(client: SidecarClient): void {
    if (PairingPanel.current) { PairingPanel.current.panel.reveal(); void PairingPanel.current.refresh(true); return; }
    const panel = vscode.window.createWebviewPanel("climber.pairing", "Pair Device", vscode.ViewColumn.Active, { enableScripts: true });
    PairingPanel.current = new PairingPanel(panel, client);
  }

  private constructor(private readonly panel: vscode.WebviewPanel, private readonly client: SidecarClient) {
    panel.onDidDispose(() => { PairingPanel.current = undefined; if (this.timer) clearInterval(this.timer); });
    panel.webview.onDidReceiveMessage(async (m) => {
      if (m?.type === "new-code") await this.refresh(true);
      if (m?.type === "copy-link" && this.code) {
        await vscode.env.clipboard.writeText(this.code.url);
        void this.panel.webview.postMessage({ type: "copied" });
      }
      if (m?.type === "revoke" && typeof m.id === "string") {
        const pick = await vscode.window.showWarningMessage(`Unpair ${m.name ?? m.id}? It is disconnected immediately.`, { modal: true }, "Unpair");
        if (pick) { await this.client.call("devices/revoke", { id: m.id }).catch((e) => vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`)); await this.refresh(false); }
      }
    });
    void this.refresh(true);
    this.timer = setInterval(() => void this.refresh(false), 15_000);
  }

  private code: { url: string; expiresAtMs: number } | null = null;

  private async refresh(newCode: boolean): Promise<void> {
    let error = "";
    try {
      if (newCode || !this.code || this.code.expiresAtMs < Date.now()) this.code = await this.client.call("pairing/issue", { name: "device" });
    } catch (e) { error = (e as Error).message; this.code = null; }
    const devices = await this.client.call<{ devices: any[] }>("devices/list", {}).then((r) => r.devices, () => []);
    this.panel.webview.html = this.html(error, devices);
  }

  private html(error: string, devices: any[]): string {
    const nonce = newNonce();
    const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const qr = this.code ? `<img alt="pairing QR code" src="data:image/svg+xml;base64,${Buffer.from(qrSvg(this.code.url, 7)).toString("base64")}">` : "";
    const rows = devices.map((d) => `<tr class="${d.revoked ? "rev" : ""}"><td>${esc(d.name || d.id)}</td><td>${new Date(d.created_ms).toLocaleString()}</td><td>${d.revoked ? "unpaired" : `last seen ${new Date(d.last_seen_ms).toLocaleString()}`}</td><td>${d.revoked ? "" : `<button data-id="${esc(d.id)}" data-name="${esc(d.name || d.id)}">Unpair</button>`}</td></tr>`).join("");
    return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
 body { font: 14px/1.5 var(--vscode-font-family); color: #d9e1ea; background: #1f262e; padding: 24px; }
 h2 { margin: 0 0 6px; font-size: 18px; } p { color: #8b9bad; max-width: 560px; }
 .qr { background: #fff; display: inline-block; padding: 8px; border-radius: 8px; margin: 12px 0; }
 .qr img { display: block; }
 code { background: #303b47; padding: 2px 6px; border-radius: 4px; word-break: break-all; }
 .err { color: #e48a7c; } .exp { color: #8b9bad; font-size: 12px; }
 button { background: #303b47; color: #d9e1ea; border: 1px solid #3d4a58; border-radius: 6px; padding: 4px 12px; cursor: pointer; }
 .link { display: flex; align-items: center; gap: 8px; }
 button.icon { flex: none; display: inline-flex; padding: 5px; } button.icon.done { color: #8fc49a; }
 button.primary { background: #7fb3d5; color: #0f2231; border-color: #7fb3d5; font-weight: 700; }
 table { border-collapse: collapse; margin-top: 8px; } td { padding: 4px 12px 4px 0; border-bottom: 1px solid #3d4a58; }
 tr.rev td { color: #64748a; }
</style></head><body>
<h2>Pair a device</h2>
<p>Scan this code with the device's camera (phone or tablet), or open the link in a browser. It opens Climber, which pairs the device after the workstation login. The code works once and expires after 5 minutes.</p>
${error ? `<p class="err">${esc(error)}</p>` : `<div class="qr">${qr}</div><div class="link"><code>${esc(this.code!.url)}</code><button class="icon" id="copy" title="Copy link" aria-label="Copy link">${COPY_ICON}</button></div><div class="exp" id="exp"></div>`}
<p><button class="primary" id="new">New code</button></p>
<h2 style="margin-top:28px">Paired devices</h2>
${devices.length ? `<table>${rows}</table>` : "<p>None yet.</p>"}
<script nonce="${nonce}">
 const vscode = acquireVsCodeApi();
 document.getElementById("new").onclick = () => vscode.postMessage({ type: "new-code" });
 const copy = document.getElementById("copy");
 if (copy) {
  let back = 0;
  copy.onclick = () => vscode.postMessage({ type: "copy-link" });
  window.addEventListener("message", (e) => {
   if (e.data?.type !== "copied") return;
   copy.innerHTML = '${CHECK_ICON}'; copy.title = "Copied"; copy.classList.add("done");
   clearTimeout(back);
   back = setTimeout(() => { copy.innerHTML = '${COPY_ICON}'; copy.title = "Copy link"; copy.classList.remove("done"); }, 1500);
  });
 }
 for (const b of document.querySelectorAll("button[data-id]")) b.onclick = () => vscode.postMessage({ type: "revoke", id: b.dataset.id, name: b.dataset.name });
 const until = ${this.code?.expiresAtMs ?? 0};
 const exp = document.getElementById("exp");
 const tick = () => { if (!exp) return; const left = Math.max(0, until - Date.now()); exp.textContent = left ? "expires in " + Math.floor(left / 60000) + ":" + String(Math.floor(left % 60000 / 1000)).padStart(2, "0") : "expired — create a new code"; if (left) setTimeout(tick, 1000); };
 tick();
</script></body></html>`;
  }
}
