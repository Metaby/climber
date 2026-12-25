import * as vscode from "vscode";
import { randomBytes } from "node:crypto";

/**
 * The "Status" view in the Climber sidebar: one card per chat with its latest status (wrapped,
 * with a progress bar), its running status timers (Stop) and the earlier entries. A webview,
 * because a tree view can neither wrap text nor draw a bar.
 */
export interface StatusViewDeps {
  /** status/overview for the open folders. */
  load(): Promise<any[]>;
  open(sessionId: string): void;
  stopTimer(timerId: string): Promise<void>;
  /** The system's date and time format. */
  timeFormat?: () => { locale?: string; hour12?: boolean };
}

export class StatusView implements vscode.WebviewViewProvider {
  static readonly id = "climber.status";
  private view?: vscode.WebviewView;
  private debounce: NodeJS.Timeout | null = null;
  private tick: NodeJS.Timeout | null = null;

  constructor(private readonly deps: StatusViewDeps) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = statusHtml(randomBytes(16).toString("base64"), view.webview.cspSource, this.deps.timeFormat?.() ?? {});
    view.webview.onDidReceiveMessage(async (m) => {
      if (m?.type === "ready") this.refresh(true);
      else if (m?.type === "open" && typeof m.sessionId === "string") this.deps.open(m.sessionId);
      else if (m?.type === "stop" && typeof m.timerId === "string") { await this.deps.stopTimer(m.timerId).catch(() => {}); this.refresh(true); }
    });
    view.onDidChangeVisibility(() => { if (view.visible) this.refresh(true); });
    view.onDidDispose(() => { this.view = undefined; if (this.tick) clearInterval(this.tick); this.tick = null; });
    // Relative times and "next check" stay current; data comes with events too.
    this.tick = setInterval(() => { if (view.visible) this.refresh(true); }, 30_000);
  }

  refresh(now = false): void {
    if (!this.view?.visible) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(async () => {
      this.debounce = null;
      const sessions = await this.deps.load().catch(() => null);
      void this.view?.webview.postMessage({ type: "data", sessions, now: Date.now() });
    }, now ? 0 : 300);
  }
}

function statusHtml(nonce: string, cspSource: string, tf: { locale?: string; hour12?: boolean }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
  body { margin: 0; padding: 6px 8px 12px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  .empty { color: var(--vscode-descriptionForeground); padding: 6px 4px; line-height: 1.5; }
  .empty code { font-family: var(--vscode-editor-font-family); }
  .card { border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25)); border-radius: 6px; padding: 8px 10px; margin-bottom: 8px; background: var(--vscode-sideBar-background); }
  .card.live { border-left: 3px solid var(--vscode-focusBorder); }
  .card.waiting { border-left: 3px solid var(--vscode-charts-yellow); }
  .head { display: flex; align-items: baseline; gap: 6px; cursor: pointer; }
  .title { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .head:hover .title { text-decoration: underline; }
  .when { flex: none; font-size: 11px; color: var(--vscode-descriptionForeground); }
  .state { flex: none; font-size: 11px; color: var(--vscode-charts-yellow); }
  .state.busy { color: var(--vscode-descriptionForeground); }
  .phase { margin-top: 6px; font-size: 11.5px; color: var(--vscode-textLink-foreground); font-weight: 600; }
  .text { margin-top: 2px; line-height: 1.4; word-break: break-word; }
  .bar { height: 4px; margin-top: 6px; border-radius: 2px; background: var(--vscode-editorWidget-border, rgba(128,128,128,.25)); overflow: hidden; }
  .bar > div { height: 100%; background: var(--vscode-progressBar-background); transition: width .6s ease; }
  .timer { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 11.5px; color: var(--vscode-descriptionForeground); }
  .timer .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--vscode-focusBorder); flex: none; }
  .timer .t { flex: 1; min-width: 0; }
  .timer b { color: var(--vscode-foreground); font-weight: 600; }
  button { font: inherit; font-size: 11px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 0; border-radius: 3px; padding: 2px 8px; cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  details { margin-top: 6px; font-size: 11.5px; }
  summary { cursor: pointer; color: var(--vscode-descriptionForeground); }
  .hist { margin: 4px 0 0; padding: 0; list-style: none; }
  .hist li { display: flex; gap: 6px; padding: 2px 0; color: var(--vscode-descriptionForeground); }
  .hist .at { flex: none; font-variant-numeric: tabular-nums; }
  .hist .tx { min-width: 0; word-break: break-word; }
</style></head><body><div id="root"><div class="empty">Loading…</div></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const root = document.getElementById("root");
  const openHist = new Set(); // expanded "earlier" lists survive the redraws
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const TF = ${JSON.stringify(tf).replace(/</g, "\\u003c")};
  const LOC = TF.locale ? [TF.locale] : [], H12 = typeof TF.hour12 === "boolean" ? { hour12: TF.hour12 } : {};
  const hm = (ms) => new Date(ms).toLocaleTimeString(LOC, { hour: "2-digit", minute: "2-digit", ...H12 });
  function ago(ms, now) {
    const s = Math.max(0, Math.round((now - ms) / 1000));
    if (s < 60) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    const d = new Date(ms), t = new Date(now);
    return d.toDateString() === t.toDateString() ? hm(ms) : d.toLocaleDateString(LOC, { day: "numeric", month: "short" }) + " " + hm(ms);
  }
  function render(sessions, now) {
    root.textContent = "";
    if (!sessions) { root.appendChild(el("div", "empty", "Climber is not connected.")); return; }
    if (!sessions.length) {
      const e = el("div", "empty");
      e.append("No status yet. Agents post their progress here, and status timers post each check: ask \\"report every 5 minutes on …\\" or type ");
      e.appendChild(el("code", null, "/timer every 5m <what to check>"));
      e.append(" in a chat.");
      root.appendChild(e); return;
    }
    for (const s of sessions) {
      const entries = s.entries.filter((e) => e.text && e.text.trim());
      const last = entries[entries.length - 1];
      const card = el("div", "card" + (s.timers.length ? " live" : "") + (s.waiting ? " waiting" : ""));
      // Right-click menus (package.json "webview/context"): dismiss one entry, or all of this chat's.
      card.dataset.vscodeContext = JSON.stringify({ webviewSection: "statusCard", sessionId: s.id, preventDefaultContextMenuItems: true });
      const head = el("div", "head");
      head.title = "Open this chat";
      head.onclick = () => vscode.postMessage({ type: "open", sessionId: s.id });
      head.appendChild(el("span", "title", s.title));
      if (s.waiting) head.appendChild(el("span", "state", s.waiting === "approval" ? "needs approval" : "question"));
      else if (s.busy) head.appendChild(el("span", "state busy", "working…"));
      if (last) { const w = el("span", "when", ago(last.at, now)); w.title = new Date(last.at).toLocaleString(LOC, H12); head.appendChild(w); }
      card.appendChild(head);
      if (last) {
        const lastBox = el("div", "entry");
        lastBox.dataset.vscodeContext = JSON.stringify({ webviewSection: "statusEntry", sessionId: s.id, at: last.at, text: last.text, preventDefaultContextMenuItems: true });
        lastBox.append(el("div", "phase", last.phase), el("div", "text", last.text));
        card.appendChild(lastBox);
        if (typeof last.progress === "number") {
          const bar = el("div", "bar"); const f = el("div"); f.style.width = Math.max(1, Math.min(100, last.progress)) + "%"; bar.appendChild(f); card.appendChild(bar);
        }
      } else if (s.timers.length) card.appendChild(el("div", "text", "Waiting for the first check…"));
      for (const t of s.timers) {
        const row = el("div", "timer");
        row.appendChild(el("span", "dot"));
        const tx = el("span", "t");
        if (s.timers.length > 1) { tx.appendChild(el("b", null, t.label || "timer")); tx.append(" · "); }
        tx.append("every " + t.everyMin + " min · " + t.checks + " check" + (t.checks === 1 ? "" : "s") + (t.nextAt ? " · next " + hm(t.nextAt) : "") + " · until " + hm(t.until));
        tx.title = t.task + (t.skipped ? "\\n" + t.skipped + " check(s) skipped while the chat was working" : "");
        const stop = el("button", null, "Stop"); stop.title = "Stop this timer";
        stop.onclick = (ev) => { ev.stopPropagation(); stop.disabled = true; vscode.postMessage({ type: "stop", timerId: t.id }); };
        row.append(tx, stop);
        card.appendChild(row);
      }
      const earlier = entries.slice(0, -1).reverse();
      if (earlier.length) {
        const d = el("details");
        d.open = openHist.has(s.id);
        d.ontoggle = () => { if (d.open) openHist.add(s.id); else openHist.delete(s.id); };
        d.appendChild(el("summary", null, earlier.length + " earlier"));
        const ul = el("ul", "hist");
        for (const e of earlier) {
          const li = el("li"); li.append(el("span", "at", hm(e.at)), el("span", "tx", (e.phase ? e.phase + ": " : "") + e.text));
          li.dataset.vscodeContext = JSON.stringify({ webviewSection: "statusEntry", sessionId: s.id, at: e.at, text: e.text, preventDefaultContextMenuItems: true });
          li.title = "Right-click to dismiss";
          ul.appendChild(li);
        }
        d.appendChild(ul);
        card.appendChild(d);
      }
      root.appendChild(card);
    }
  }
  window.addEventListener("message", (e) => { if (e.data && e.data.type === "data") render(e.data.sessions, e.data.now); });
  vscode.postMessage({ type: "ready" });
</script></body></html>`;
}
