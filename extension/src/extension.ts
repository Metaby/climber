import * as vscode from "vscode";
import { statSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { SidecarClient, LOG_FILE, PROTOCOL } from "./client.js";
import { chatHtml, newNonce, ALLOWED_RPC, ALLOWED_WEBVIEW_MESSAGES } from "./webview.js";
import { PairingPanel } from "./pairing.js";
import { VERSION } from "./version.js";

const VIEW_TYPE = "climber.chat";
let client: SidecarClient;
let output: vscode.OutputChannel;
let statusItem: vscode.StatusBarItem;
let sessionsView: SessionsProvider;
let statusView: StatusProvider;
let ctx: vscode.ExtensionContext;

const log = (s: string) => output?.appendLine(`[${new Date().toLocaleTimeString()}] ${s}`);
const workspaceRoots = () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);

// ------------------------------------------------------------------ chat tab

class ChatPanel {
  static panels = new Set<ChatPanel>();
  sessionId: string | null = null;
  private ready = false;
  private queue: unknown[] = [];

  constructor(readonly panel: vscode.WebviewPanel, sessionId: string | null) {
    this.sessionId = sessionId;
    ChatPanel.panels.add(this);
    const media = vscode.Uri.joinPath(ctx.extensionUri, "media");
    panel.iconPath = { light: vscode.Uri.joinPath(media, "climber-light.svg"), dark: vscode.Uri.joinPath(media, "climber-dark.svg") };
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const w = panel.webview;
    panel.webview.html = chatHtml({
      nonce: newNonce(), cspSource: w.cspSource,
      cssUri: w.asWebviewUri(vscode.Uri.joinPath(media, "chat.css")).toString(),
      uiUri: w.asWebviewUri(vscode.Uri.joinPath(media, "chat-ui.js")).toString(),
      hostUri: w.asWebviewUri(vscode.Uri.joinPath(media, "vscode-host.js")).toString(),
    });
    panel.onDidDispose(() => {
      ChatPanel.panels.delete(this);
      if (this.sessionId && ![...ChatPanel.panels].some((p) => p.sessionId === this.sessionId)) {
        void client.call("session/close", { sessionId: this.sessionId }).catch(() => {});
      }
    });
    w.onDidReceiveMessage((m) => this.onMessage(m));
  }

  static create(sessionId: string | null, column = vscode.ViewColumn.Active): ChatPanel {
    const existing = sessionId ? [...ChatPanel.panels].find((p) => p.sessionId === sessionId) : undefined;
    if (existing) { existing.panel.reveal(); return existing; }
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, "Climber", column, { enableScripts: true, retainContextWhenHidden: true });
    return new ChatPanel(panel, sessionId);
  }

  post(msg: unknown): void {
    if (!this.ready) { this.queue.push(msg); return; }
    void this.panel.webview.postMessage(msg);
  }

  setConnection(ok: boolean, text: string): void { this.post({ type: "connection", ok, text }); }

  private async onMessage(m: any): Promise<void> {
    if (!m || typeof m !== "object" || !(ALLOWED_WEBVIEW_MESSAGES as readonly string[]).includes(m.type)) return;
    switch (m.type) {
      case "ready": {
        this.ready = true;
        if (!this.sessionId && typeof m.state?.sessionId === "string") this.sessionId = m.state.sessionId;
        for (const q of this.queue.splice(0)) void this.panel.webview.postMessage(q);
        try {
          await client.ensure();
          this.setConnection(true, connectionText());
          if (this.sessionId) this.post({ type: "open", sessionId: this.sessionId });
          else this.post({ type: "focus" });
        } catch (e) {
          this.setConnection(false, "sidecar offline");
          this.post({ type: "open", sessionId: null });
          vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`, "Show Log").then((a) => { if (a) showLog(); });
        }
        return;
      }
      case "rpc": {
        if (!(ALLOWED_RPC as readonly string[]).includes(m.method)) { this.reply(m.id, undefined, `method not allowed: ${m.method}`); return; }
        try {
          const result = await client.call(m.method, m.params ?? {});
          if (m.method === "session/open" && m.params?.sessionId) this.sessionId = m.params.sessionId;
          if (m.method === "session/archive") sessionsView.refresh();
          this.reply(m.id, result);
        } catch (e) { this.reply(m.id, undefined, (e as Error).message); }
        return;
      }
      case "create-session": {
        try {
          const root = await pickWorkspace();
          if (!root) throw new Error("open a folder first: Climber works inside a workspace");
          const r = await client.call<any>("session/new", { workspaceRoot: root });
          this.sessionId = r.session.id;
          this.reply(m.id, r.session.id);
          sessionsView.refresh();
          if (r.legacyFiles?.length) void offerMigration(root, r.legacyFiles, r.session.id);
        } catch (e) { this.reply(m.id, undefined, (e as Error).message); }
        return;
      }
      case "meta": {
        const meta = m.meta;
        this.panel.title = meta?.title ?? "Climber";
        if (meta?.id) this.sessionId = meta.id;
        if (!meta) this.sessionId = null;
        sessionsView.refresh();
        return;
      }
      case "open-diff": await openDiff(m.approval); return;
      case "hunks": if (typeof m.approvalId === "string" && Array.isArray(m.mask)) setHunkMask(m.approvalId, m.mask.map(Boolean), this); return;
      case "show-sessions": void vscode.commands.executeCommand("workbench.view.extension.climber"); return;
      case "model-switched": {
        const r = m.result ?? {};
        const t = r.test ?? {};
        if (r.ok) void vscode.window.showInformationMessage(`Climber: switched to ${r.model}. Test reply "${t.reply}" in ${t.seconds} s.`);
        else void vscode.window.showWarningMessage(`Climber: switched to ${r.model}, but the test failed: ${t.error ?? `reply "${t.reply}"`}`);
        void client.call<any>("model/info", {}).then((info) => {
          client.model = info.model;
          updateStatusBar(true);
          for (const p of ChatPanel.panels) p.setConnection(true, connectionText());
        }).catch(() => {});
        return;
      }
    }
  }

  private reply(id: number, result?: unknown, error?: string): void {
    this.post({ type: "rpc-result", id, result, error });
  }
}

class PanelSerializer implements vscode.WebviewPanelSerializer {
  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: any): Promise<void> {
    new ChatPanel(panel, typeof state?.sessionId === "string" ? state.sessionId : null);
  }
}

async function pickWorkspace(): Promise<string | undefined> {
  const roots = workspaceRoots();
  if (roots.length <= 1) return roots[0];
  const active = vscode.window.activeTextEditor?.document.uri;
  const folder = active ? vscode.workspace.getWorkspaceFolder(active) : undefined;
  if (folder) return folder.uri.fsPath;
  return vscode.window.showQuickPick(roots, { placeHolder: "Workspace folder for this Climber session" });
}

// ------------------------------------------------------------------ diffs

const proposed = new Map<string, string>();
class ProposedProvider implements vscode.TextDocumentContentProvider {
  provideTextDocumentContent(uri: vscode.Uri): string { return proposed.get(uri.path) ?? ""; }
}

// Per-hunk review: the chat card and the diff editor share one keep/drop state per approval.
const reviews = new Map<string, { ap: any; mask: boolean[]; rightPath: string }>();
const lensEmitter = new vscode.EventEmitter<void>();

function setHunkMask(approvalId: string, mask: boolean[], from?: ChatPanel): void {
  const r = reviews.get(approvalId);
  if (r) r.mask = mask.slice();
  lensEmitter.fire();
  for (const p of ChatPanel.panels) if (p !== from) p.post({ type: "hunks", approvalId, mask });
}

class HunkLenses implements vscode.CodeLensProvider {
  onDidChangeCodeLenses = lensEmitter.event;
  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (doc.uri.scheme !== "climber-proposed") return [];
    const r = [...reviews.values()].find((x) => x.rightPath === doc.uri.path);
    if (!r) return [];
    const lenses: vscode.CodeLens[] = [];
    const top = new vscode.Range(0, 0, 0, 0);
    const n = r.mask.filter(Boolean).length;
    const total = r.mask.length;
    lenses.push(new vscode.CodeLens(top, { title: total > 1 ? `$(check) Apply ${n === total ? "all" : `${n} of ${total}`} changes` : "$(check) Apply", command: "climber.reviewApply", arguments: [r.ap.id] }));
    lenses.push(new vscode.CodeLens(top, { title: "$(close) Deny", command: "climber.reviewDeny", arguments: [r.ap.id] }));
    if (total > 1) {
      (r.ap.hunks as any[]).forEach((h, k) => {
        const line = Math.min(Math.max(0, h.newStart), Math.max(0, doc.lineCount - 1));
        lenses.push(new vscode.CodeLens(new vscode.Range(line, 0, line, 0), {
          title: r.mask[k] ? `$(pass-filled) Keep change ${k + 1} — click to drop` : `$(circle-slash) Drop change ${k + 1} — click to keep`,
          command: "climber.reviewToggle", arguments: [r.ap.id, k],
        }));
      });
    }
    return lenses;
  }
}

/** The review for an explicit id, or for the proposal shown in the active diff editor. */
function activeReview(id?: string) {
  if (typeof id === "string" && reviews.has(id)) return reviews.get(id);
  const uri = vscode.window.activeTextEditor?.document.uri;
  return uri?.scheme === "climber-proposed" ? [...reviews.values()].find((x) => x.rightPath === uri.path) : undefined;
}

async function answerReview(approvalId: string, approved: boolean): Promise<void> {
  const r = reviews.get(approvalId);
  if (!r) return;
  const res = await client.call<{ ok: boolean; reason?: string }>("approval/respond", {
    id: approvalId, approved, contentHash: r.ap.contentHash, ...(approved && r.mask.length > 1 ? { hunks: r.mask } : {}),
  }).catch((e) => ({ ok: false, reason: (e as Error).message }));
  if (!res.ok) vscode.window.showWarningMessage(`Climber: ${res.reason ?? "the approval was not accepted"}`);
  reviews.delete(approvalId);
  lensEmitter.fire();
  if (vscode.window.activeTextEditor?.document.uri.scheme === "climber-proposed") await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
}

async function openDiff(ap: any): Promise<void> {
  if (!ap?.path) return;
  const session = [...ChatPanel.panels].find((p) => p.sessionId === ap.sessionId);
  const status = session?.sessionId ? await client.call<any>("session/status", { sessionId: session.sessionId }).catch(() => null) : null;
  const root = status?.session?.workspaceRoot ?? workspaceRoots()[0];
  if (!root) return;
  const file = vscode.Uri.file(join(root, ap.path));
  const right = `/${ap.id}/${ap.path}`;
  const left = `/${ap.id}/original/${ap.path}`;
  proposed.set(right, ap.newContent ?? "");
  proposed.set(left, ap.oldContent ?? "");
  const n = Array.isArray(ap.hunks) ? ap.hunks.length : 0;
  if (!reviews.has(ap.id)) reviews.set(ap.id, { ap, mask: new Array(Math.max(1, n)).fill(true), rightPath: right });
  lensEmitter.fire();
  const leftUri = existsSync(file.fsPath) ? file : vscode.Uri.from({ scheme: "climber-proposed", path: left });
  await vscode.commands.executeCommand("vscode.diff", leftUri, vscode.Uri.from({ scheme: "climber-proposed", path: right }),
    `${ap.path} ↔ proposed by Climber`, { preview: true });
}

// ------------------------------------------------------------------ sessions view

type Group = { group: string; label: string; sessions: any[]; expanded: boolean };

/** Today / Yesterday / Last 7 days / Older, by the chat's last activity. */
function dayGroup(ms: number): { key: string; label: string } {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  if (ms >= start.getTime()) return { key: "today", label: "Today" };
  if (ms >= start.getTime() - day) return { key: "yesterday", label: "Yesterday" };
  if (ms >= start.getTime() - 6 * day) return { key: "week", label: "Last 7 days" };
  return { key: "older", label: "Older" };
}

function waitingText(s: any): string {
  return s.waiting === "approval" ? "waiting for approval" : s.waiting === "question" ? "question for you" : s.busy ? "working" : "";
}

class SessionsProvider implements vscode.TreeDataProvider<any> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private timer: NodeJS.Timeout | null = null;
  private groups: Group[] = [];
  /** Set once the tree view exists: the badge on the Climber icon. */
  view: vscode.TreeView<any> | null = null;

  refresh(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.emitter.fire(); void this.updateBadge(); }, 300);
  }

  private async list(archivedOnly: boolean): Promise<any[]> {
    if (!client.connected) { try { await client.ensure(); } catch { return []; } }
    const all = await Promise.all(workspaceRoots().map((root) => client.call<any>("session/list", { workspaceRoot: root, archivedOnly }).catch(() => ({ sessions: [] }))));
    return all.flatMap((r) => r.sessions).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  /** Badge on the activity bar icon: chats waiting for an approval or an answer (also while the view is hidden). */
  async updateBadge(): Promise<void> {
    if (!this.view) return;
    const waiting = (await this.list(false)).filter((x) => x.waiting);
    this.view.badge = waiting.length
      ? { value: waiting.length, tooltip: waiting.map((x) => `${x.title}: ${waitingText(x)}`).join("\n") }
      : undefined;
  }

  async getChildren(parent?: any): Promise<any[]> {
    if (parent?.archivedGroup) return this.list(true);
    if (parent?.group) return parent.sessions;
    const active = await this.list(false);
    const groups = new Map<string, Group>();
    for (const x of active) {
      const g = dayGroup(x.updatedAtMs);
      if (!groups.has(g.key)) groups.set(g.key, { group: g.key, label: g.label, sessions: [], expanded: g.key !== "older" });
      groups.get(g.key)!.sessions.push(x);
    }
    this.groups = [...groups.values()];
    const out: any[] = [...this.groups];
    const archived = await this.list(true);
    if (archived.length) out.push({ archivedGroup: true, count: archived.length });
    return out;
  }

  getTreeItem(s: any): vscode.TreeItem {
    if (s.archivedGroup) {
      const g = new vscode.TreeItem(`Archived (${s.count})`, vscode.TreeItemCollapsibleState.Collapsed);
      g.id = "climber-archived"; g.iconPath = new vscode.ThemeIcon("archive");
      return g;
    }
    if (s.group) {
      const g = new vscode.TreeItem(s.label, s.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      g.id = `climber-group-${s.group}`;
      const n = s.sessions.filter((x: any) => x.waiting).length;
      g.description = n ? `${n} waiting for you` : undefined;
      return g;
    }
    const item = new vscode.TreeItem(s.title, vscode.TreeItemCollapsibleState.None);
    item.id = s.id;
    item.contextValue = s.archived ? "archivedSession" : "session";
    const when = new Date(s.updatedAtMs);
    const time = dayGroup(s.updatedAtMs).key === "today" || dayGroup(s.updatedAtMs).key === "yesterday"
      ? when.toLocaleTimeString([], { timeStyle: "short" }) : when.toLocaleDateString([], { dateStyle: "short" });
    item.description = [waitingText(s), time].filter(Boolean).join(" · "); // the model is in the tooltip (it crowded the title out)
    item.tooltip = new vscode.MarkdownString([`**${s.title}**`, waitingText(s) && `_${waitingText(s)}_`, s.model && `Model: ${s.model}`, `\`${s.id}\``, s.workspaceRoot, s.snippet && `> ${s.snippet}`].filter(Boolean).join("\n\n"));
    item.iconPath = s.waiting === "approval" ? new vscode.ThemeIcon("bell-dot", new vscode.ThemeColor("charts.yellow"))
      : s.waiting === "question" ? new vscode.ThemeIcon("question", new vscode.ThemeColor("charts.blue"))
      : new vscode.ThemeIcon(s.busy ? "loading~spin" : s.archived ? "archive" : "comment-discussion");
    item.command = { command: "climber.openChat", title: "Open", arguments: [s.id] };
    return item;
  }
}

/** Status of all chats: latest entries of each chat's status panel and its running status timers. */
class StatusProvider implements vscode.TreeDataProvider<any> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private timer: NodeJS.Timeout | null = null;

  refresh(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.emitter.fire(); }, 400);
  }

  async getChildren(parent?: any): Promise<any[]> {
    if (parent?.chat) {
      const s = parent.chat;
      return [
        ...s.timers.map((t: any) => ({ timerOf: s, t })),
        ...s.entries.slice(-5).reverse().map((e: any) => ({ entryOf: s, e })),
      ];
    }
    if (parent) return [];
    if (!client.connected) { try { await client.ensure(); } catch { return []; } }
    const r = await client.call<any>("status/overview", { workspaceRoots: workspaceRoots() }).catch(() => ({ sessions: [] }));
    return r.sessions.map((s: any) => ({ chat: s }));
  }

  getTreeItem(x: any): vscode.TreeItem {
    const hm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (x.chat) {
      const s = x.chat;
      const last = s.entries[s.entries.length - 1];
      const item = new vscode.TreeItem(s.title, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `status-${s.id}`;
      item.description = last ? `${typeof last.progress === "number" ? `${Math.round(last.progress * 10) / 10} % · ` : ""}${hm(last.at)}` : s.timers.length ? "timer running" : "";
      item.tooltip = new vscode.MarkdownString([`**${s.title}**`, ...s.entries.slice(-5).reverse().map((e: any) => `${hm(e.at)} · ${e.phase}: ${e.text}`)].join("\n\n"));
      item.iconPath = s.waiting ? new vscode.ThemeIcon("bell-dot", new vscode.ThemeColor("charts.yellow"))
        : new vscode.ThemeIcon(s.timers.length ? "watch" : s.busy ? "loading~spin" : "pulse");
      item.contextValue = "statusChat";
      item.command = { command: "climber.openChat", title: "Open", arguments: [s.id] };
      return item;
    }
    if (x.timerOf) {
      const t = x.t;
      const item = new vscode.TreeItem(t.label || t.task.split("\n")[0], vscode.TreeItemCollapsibleState.None);
      item.id = `timer-${t.id}`;
      item.description = `every ${t.everyMin} min · ${t.checks} check(s)${t.skipped ? `, ${t.skipped} skipped` : ""} · until ${hm(t.until)}`;
      item.tooltip = `${t.task}\n\nNext check ${t.nextAt ? hm(t.nextAt) : "?"}; checks are skipped while the chat works.`;
      item.iconPath = new vscode.ThemeIcon("watch");
      item.contextValue = "statusTimer";
      return item;
    }
    const e = x.e;
    const item = new vscode.TreeItem(e.text, vscode.TreeItemCollapsibleState.None);
    item.description = `${hm(e.at)} · ${e.phase.replace(/^⏰\s*/, "")}`;
    item.iconPath = new vscode.ThemeIcon(e.phase.startsWith("⏰") ? "watch" : "note");
    item.tooltip = `${e.phase}\n${e.text}`;
    item.command = { command: "climber.openChat", title: "Open", arguments: [x.entryOf.id] };
    return item;
  }
}

/** Search all chats of the open folders (titles and text, archive included) and open the one picked. */
async function searchChats(): Promise<void> {
  const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { id?: string }>();
  qp.placeholder = "Search chats: titles and messages (archived chats included)";
  qp.matchOnDescription = true; qp.matchOnDetail = true;
  let seq = 0;
  const show = async (query: string) => {
    const mine = ++seq;
    if (!query.trim()) { qp.items = []; return; }
    qp.busy = true;
    const r = await client.call<any>("session/search", { query, workspaceRoots: workspaceRoots() }).catch(() => ({ sessions: [] }));
    if (mine !== seq) return;
    qp.busy = false;
    qp.items = r.sessions.map((x: any) => ({
      id: x.id, label: `$(${x.archived ? "archive" : "comment-discussion"}) ${x.title}`,
      description: [waitingText(x), new Date(x.updatedAtMs).toLocaleDateString([], { dateStyle: "short" })].filter(Boolean).join(" · "),
      detail: x.snippet || undefined, alwaysShow: true,
    }));
  };
  let t: NodeJS.Timeout | null = null;
  qp.onDidChangeValue((v) => { if (t) clearTimeout(t); t = setTimeout(() => void show(v), 200); });
  qp.onDidAccept(() => { const id = qp.selectedItems[0]?.id; qp.hide(); if (id) void vscode.commands.executeCommand("climber.openChat", id); });
  qp.onDidHide(() => qp.dispose());
  qp.show();
}

// ------------------------------------------------------------------ misc

async function offerMigration(root: string, files: string[], sessionId: string): Promise<void> {
  // Once per workspace; a decline is remembered until the legacy files change (G10).
  const sig = files.map((f) => { try { return `${f}:${statSync(join(root, f)).mtimeMs}`; } catch { return f; } }).join("|");
  const key = `climber.migrationDeclined:${root}`;
  if (ctx.workspaceState.get(key) === sig) return;
  const pick = await vscode.window.showInformationMessage(
    `Climber found ${files.join(", ")}. Migrate the instructions into BELAY.md?`, "Migrate", "Not now");
  if (pick === "Migrate") {
    await client.call("session/prompt", {
      sessionId,
      text: `Migrate the project instructions from ${files.join(" and ")} into a new BELAY.md at the workspace root. Keep all rules and facts, drop tool-specific wording that doesn't apply to Climber, and don't delete the original files.`,
    }).catch((e) => vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`));
  } else if (pick === "Not now") await ctx.workspaceState.update(key, sig);
}

function connectionText(): string {
  return client.model ? `${client.model.label ?? client.model.id}` : "connected";
}

function updateStatusBar(ok: boolean, text?: string): void {
  statusItem.text = ok ? `$(pulse) Climber${client.model ? `: ${client.model.label ?? client.model.id}` : ""}` : "$(debug-disconnect) Climber: offline";
  statusItem.tooltip = ok ? `Climber sidecar running${client.model ? `\nModel: ${client.model.id} (${client.model.contextSize} context)` : "\nNo model engine answering"}` : text ?? "sidecar offline";
  statusItem.show();
}

function showLog(): void {
  void vscode.window.showTextDocument(vscode.Uri.file(LOG_FILE), { preview: true });
}

export const CONFIG_TEMPLATE = `// Climber configuration for this computer (JSON with comments).
// Changes apply after "Climber: Restart Sidecar".
{
  // Option A — a Climber relay: model gateway (switching, per-model settings),
  // MCP tools, device access and the shared store. The LAN URL is tried first,
  // the public URL (HTTPS) when you are away; the sidecar gets the key it needs
  // for the public URL on its first LAN connection.
  // "relay": { "url": "http://192.168.1.10:8787", "publicUrl": "https://climber.example.com" },

  // Option B — OpenAI-compatible endpoints directly (llama.cpp, Ollama, vLLM, LM Studio, ...).
  // The first one that answers is used. Without a relay there is no device access and no gateway tools.
  "models": ["http://localhost:8080/v1", "http://localhost:11434/v1"],
  // "apiKey": "",

  // A small model for session titles and auto approval of shell commands.
  // With a relay, the relay's side model is used. false turns it off.
  // "sideModel": { "url": "http://localhost:8081/v1", "model": "qwen3-4b", "timeoutSeconds": 30 },

  // Compact the conversation at this % of the model's context (a relay can set it per model).
  "compactionThreshold": 80,
  // Subagents running at the same time (a relay can set it per model).
  "maxParallelSubagents": 2,
  // run_shell: "auto" (Git Bash on Windows if installed, else PowerShell; sh elsewhere), "bash", "powershell", "sh" or a path.
  "shell": "auto",

  // Keep the sidecar running after the last VS Code window closes. Turns keep going and the
  // device can start chats in every folder VS Code has opened before (plus "workspaces").
  // Changes are then made with no editor open: you review and approve them on the device.
  "runWithoutVsCode": false
  // "workspaces": ["C:/Users/me/Projects/app"]
}
`;

export function configFilePath(): string {
  const custom = vscode.workspace.getConfiguration("climber").get<string>("configFile");
  return custom || join(homedir(), ".climber", "config.json");
}

async function openConfig(): Promise<void> {
  const file = configFilePath();
  if (!existsSync(file)) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, CONFIG_TEMPLATE); }
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}

function sidecarConfig() {
  const c = vscode.workspace.getConfiguration("climber");
  return {
    sidecarDir: join(ctx.extensionPath, "dist", "sidecar"),
    nodePath: c.get<string>("nodePath") ?? "",
    env: { CLIMBER_CONFIG: configFilePath() } as Record<string, string>,
    workspaces: workspaceRoots(),
  };
}

// ------------------------------------------------------------------ activation

export function activate(context: vscode.ExtensionContext): void {
  ctx = context;
  output = vscode.window.createOutputChannel("Climber");
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = "climber.newChat";
  client = new SidecarClient(sidecarConfig, log);
  sessionsView = new SessionsProvider();
  statusView = new StatusProvider();

  client.onEvent = (sessionId, ev) => {
    for (const p of ChatPanel.panels) if (p.sessionId === sessionId) p.post({ type: "event", sessionId, event: ev });
    if (ev.type === "meta" || ev.type === "turn-end" || ev.type === "approval" || ev.type === "approval-done" || (ev.type === "item" && ev.item?.kind === "question")
      || (ev.type === "status" && !ev.status?.busy)) sessionsView.refresh();
    if (ev.type === "panel" || ev.type === "meta" || (ev.type === "item" && ev.item?.name === "status_timer")) statusView.refresh();
    if (ev.type === "approval") notifyApproval(sessionId, ev.approval);
    if (ev.type === "item" && ev.item?.kind === "question" && ev.item.answer === undefined) notifyQuestion(sessionId, ev.item);
    if (ev.type === "approval-done" && reviews.delete(ev.id)) lensEmitter.fire();
  };
  client.onModel = (model) => {
    updateStatusBar(true);
    for (const p of ChatPanel.panels) p.setConnection(true, connectionText());
    log(model ? `model now: ${model.label ?? model.id}` : "no model engine is answering");
  };
  client.onConnection = (ok, info) => {
    updateStatusBar(ok, info?.error);
    for (const p of ChatPanel.panels) {
      p.setConnection(ok, ok ? connectionText() : "sidecar offline");
      if (ok && p.sessionId) p.post({ type: "open", sessionId: p.sessionId });
    }
    if (ok) {
      log(`connected; model ${info?.model?.id ?? "(discovering)"}`);
      // Version mismatch with the relay (e.g. the relay needs an update): say what to do.
      if (info?.relayProblem) { log(info.relayProblem); void vscode.window.showWarningMessage(`Climber: ${info.relayProblem}`); }
      sessionsView.refresh();
      if (!info?.model) {
        void client.call<any>("model/info", {}).then((r) => {
          client.model = r.model;
          updateStatusBar(true);
          for (const p of ChatPanel.panels) p.setConnection(true, connectionText());
          log(r.model ? `model ${r.model.id} at ${r.model.baseUrl}` : "no model engine is answering on the workstation");
        }).catch(() => {});
      }
    }
    else log(`disconnected: ${info?.error ?? ""}`);
  };

  const tree = vscode.window.createTreeView("climber.sessions", { treeDataProvider: sessionsView });
  sessionsView.view = tree;
  const statusTree = vscode.window.createTreeView("climber.status", { treeDataProvider: statusView });
  statusTree.onDidChangeVisibility((e) => { if (e.visible) statusView.refresh(); });
  context.subscriptions.push(statusTree);
  tree.onDidChangeVisibility((e) => {
    if (e.visible) { sessionsView.refresh(); if (ChatPanel.panels.size === 0) ChatPanel.create(null); }
  });

  context.subscriptions.push(
    output, statusItem, tree,
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, new PanelSerializer()),
    vscode.workspace.registerTextDocumentContentProvider("climber-proposed", new ProposedProvider()),
    vscode.languages.registerCodeLensProvider({ scheme: "climber-proposed" }, new HunkLenses()),
    vscode.commands.registerCommand("climber.reviewToggle", (id: string, k: number) => {
      const r = reviews.get(id); if (!r) return;
      r.mask[k] = !r.mask[k];
      setHunkMask(id, r.mask);
    }),
    vscode.commands.registerCommand("climber.reviewApply", (id?: string) => { const r = activeReview(id); if (r) return answerReview(r.ap.id, true); }),
    vscode.commands.registerCommand("climber.reviewDeny", (id?: string) => { const r = activeReview(id); if (r) return answerReview(r.ap.id, false); }),
    vscode.commands.registerCommand("climber.reviewPick", async (id?: string) => {
      const r = activeReview(id);
      if (!r) return;
      const hunks = (r.ap.hunks ?? []) as { oldStart: number; del: string[]; add: string[] }[];
      if (hunks.length < 2) { vscode.window.showInformationMessage("This proposal is a single change: use Apply or Deny."); return; }
      const items = hunks.map((h, k) => ({
        label: `Change ${k + 1} · line ${h.oldStart + 1}`,
        description: `${h.del.length ? `−${h.del.length}` : ""} ${h.add.length ? `+${h.add.length}` : ""}`.trim(),
        detail: [...h.del.map((l) => `− ${l}`), ...h.add.map((l) => `+ ${l}`)].join("   ").slice(0, 200),
        picked: r.mask[k], k,
      }));
      const picked = await vscode.window.showQuickPick(items, { canPickMany: true, title: "Keep which changes? (unchecked ones are dropped)", ignoreFocusOut: true });
      if (!picked) return;
      const keep = new Set(picked.map((x) => x.k));
      setHunkMask(r.ap.id, hunks.map((_, k) => keep.has(k)));
    }),
    vscode.commands.registerCommand("climber.pairPhone", () => PairingPanel.show(client)),
    vscode.commands.registerCommand("climber.deleteSession", async (s: any) => {
      if (!s?.id) return;
      const pick = await vscode.window.showWarningMessage(`Delete "${s.title}" for good? Its messages are removed from this computer and the relay.`, { modal: true }, "Delete");
      if (pick !== "Delete") return;
      await client.call("session/delete", { sessionId: s.id }).catch((e) => vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`));
      sessionsView.refresh();
    }),
    vscode.commands.registerCommand("climber.restoreSession", async (s: any) => {
      if (!s?.id) return;
      await client.call("session/restore", { sessionId: s.id }).catch((e) => vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`));
      sessionsView.refresh();
      ChatPanel.create(s.id);
    }),
    vscode.commands.registerCommand("climber.showAudit", async () => {
      try {
        const r = await client.call<any>("audit/list", { limit: 1000 });
        const text = (r.entries ?? []).map((e: any) => `${new Date(e.at_ms).toLocaleString()}  ${e.kind.padEnd(18)}  ${e.detail}`).join("\n");
        const doc = await vscode.workspace.openTextDocument({ content: text || "The audit log is empty.", language: "log" });
        await vscode.window.showTextDocument(doc, { preview: true });
      } catch (e) { vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`); }
    }),
    vscode.commands.registerCommand("climber.newChat", () => ChatPanel.create(null)),
    vscode.commands.registerCommand("climber.openChat", (sessionId?: string) => ChatPanel.create(typeof sessionId === "string" ? sessionId : null)),
    vscode.commands.registerCommand("climber.refreshSessions", () => sessionsView.refresh()),
    vscode.commands.registerCommand("climber.searchSessions", () => searchChats()),
    vscode.commands.registerCommand("climber.refreshStatus", () => statusView.refresh()),
    vscode.commands.registerCommand("climber.stopTimer", async (x: any) => {
      if (!x?.t?.id) return;
      await client.call("watcher/cancel", { id: x.t.id }).catch((e) => vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`));
      statusView.refresh();
    }),
    vscode.commands.registerCommand("climber.renameSession", async (s: any) => {
      if (!s?.id) return;
      const title = await vscode.window.showInputBox({ title: "Rename chat", value: s.title, valueSelection: [0, String(s.title ?? "").length], validateInput: (v) => (v.trim() ? null : "The title cannot be empty") });
      if (!title?.trim()) return;
      await client.call("session/rename", { sessionId: s.id, title: title.trim().slice(0, 80) }).catch((e) => vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`));
      sessionsView.refresh();
    }),
    vscode.commands.registerCommand("climber.archiveSession", async (s: any) => {
      if (!s?.id) return;
      await client.call("session/archive", { sessionId: s.id }).catch(() => {});
      sessionsView.refresh();
    }),
    vscode.commands.registerCommand("climber.restartSidecar", async () => {
      try { await client.restart(); vscode.window.showInformationMessage("Climber sidecar restarted."); }
      catch (e) { vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`); }
    }),
    vscode.commands.registerCommand("climber.showLog", showLog),
    vscode.commands.registerCommand("climber.openConfig", openConfig),
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      if (doc.uri.fsPath.toLowerCase() !== configFilePath().toLowerCase()) return;
      const pick = await vscode.window.showInformationMessage("Climber: restart the sidecar to apply the new configuration?", "Restart now", "Later");
      if (pick === "Restart now") {
        try { await client.restart(); vscode.window.showInformationMessage("Climber sidecar restarted."); }
        catch (e) { vscode.window.showErrorMessage(`Climber: ${(e as Error).message}`); }
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { void client.call("initialize", { clientVersion: VERSION, protocol: PROTOCOL, kind: "vscode", workspaces: workspaceRoots() }).catch(() => {}); }),
    { dispose: () => client.dispose() },
  );

  if (!existsSync(configFilePath())) {
    void vscode.window.showInformationMessage("Climber has no configuration yet: tell it where your models are.", "Open Config").then((p) => { if (p) void openConfig(); });
  }
  // Connect at startup so this workspace counts as "open" for the device (spec).
  updateStatusBar(false, "starting…");
  client.ensure().catch((e) => { log(`sidecar: ${(e as Error).message}`); updateStatusBar(false, (e as Error).message); });
}

function notifyApproval(sessionId: string, ap: any): void {
  const panel = [...ChatPanel.panels].find((p) => p.sessionId === sessionId);
  if (panel?.panel.active && vscode.window.state.focused) return;
  const what = ap.kind === "shell" ? `run \`${ap.command}\`` : ap.summary;
  void vscode.window.showInformationMessage(`Climber wants to ${what}`, ap.kind === "shell" ? "Run" : ap.kind === "read" || ap.kind === "mcp" ? "Allow" : "Apply", "Deny", "Show").then((pick) => {
    if (pick === "Show" || !pick) { if (pick) ChatPanel.create(sessionId); return; }
    void client.call("approval/respond", { id: ap.id, approved: pick !== "Deny", contentHash: ap.contentHash });
  });
}

const askedQuestions = new Set<string>();
function notifyQuestion(sessionId: string, q: any): void {
  if (askedQuestions.has(q.id)) return;
  askedQuestions.add(q.id);
  const panel = [...ChatPanel.panels].find((p) => p.sessionId === sessionId);
  if (panel?.panel.active && vscode.window.state.focused) return;
  const options: string[] = (q.options ?? []).slice(0, 3);
  void vscode.window.showInformationMessage(`Climber asks: ${q.text}`, ...options, "Show").then((pick) => {
    if (!pick) return;
    if (pick === "Show") { ChatPanel.create(sessionId); return; }
    void client.call("session/prompt", { sessionId, text: pick }).catch((e) => vscode.window.showErrorMessage(`Climber: ${e.message}`));
  });
}

export function deactivate(): void { client?.dispose(); }
