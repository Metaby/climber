import * as vscode from "vscode";

type Call = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
interface Draft { state: "none" | "running" | "done" | "error"; files: string[]; text?: string; error?: string }

/**
 * The proposed BELAY.md as an editor tab (climber-belay:/<session>/BELAY.md). Saving it, with
 * Ctrl+S or the notification's button, writes BELAY.md at the project root through the sidecar;
 * the tab then closes and the real file opens.
 */
export class BelayDraftFs implements vscode.FileSystemProvider {
  static readonly scheme = "climber-belay";
  private texts = new Map<string, Uint8Array>();
  private saved = new Set<string>();
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;

  constructor(private readonly call: Call) {}

  /** Put a proposal up for the session; returns its URI. */
  put(sessionId: string, text: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme: BelayDraftFs.scheme, path: `/${sessionId}/BELAY.md` });
    this.texts.set(uri.path, Buffer.from(text, "utf8"));
    this.saved.delete(uri.path);
    return uri;
  }

  isSaved(uri: vscode.Uri): boolean { return this.saved.has(uri.path); }

  watch(): vscode.Disposable { return new vscode.Disposable(() => {}); }
  stat(uri: vscode.Uri): vscode.FileStat {
    const t = this.texts.get(uri.path);
    if (!t) throw vscode.FileSystemError.FileNotFound(uri);
    return { type: vscode.FileType.File, ctime: 0, mtime: Date.now(), size: t.length };
  }
  readDirectory(): [string, vscode.FileType][] { return []; }
  createDirectory(): void { throw vscode.FileSystemError.NoPermissions("a BELAY.md proposal is a single file"); }
  delete(uri: vscode.Uri): void { this.texts.delete(uri.path); }
  rename(): void { throw vscode.FileSystemError.NoPermissions("save the proposal to create BELAY.md"); }

  readFile(uri: vscode.Uri): Uint8Array {
    const t = this.texts.get(uri.path);
    if (!t) throw vscode.FileSystemError.FileNotFound(uri);
    return t;
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    await this.commit(uri, Buffer.from(content).toString("utf8"));
  }

  /** Write BELAY.md from the proposal's text; then close the tab and open the real file. */
  async commit(uri: vscode.Uri, text: string): Promise<void> {
    if (this.saved.has(uri.path)) return;
    const sessionId = uri.path.split("/")[1];
    const r = await this.call<{ path: string }>("belay/save", { sessionId, text })
      .catch((e: Error) => { throw vscode.FileSystemError.Unavailable(`BELAY.md not saved: ${e.message}`); });
    this.texts.set(uri.path, Buffer.from(text, "utf8"));
    this.saved.add(uri.path);
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    setTimeout(() => void finish(uri, r.path), 0);
  }
}

async function finish(uri: vscode.Uri, path: string): Promise<void> {
  for (const g of vscode.window.tabGroups.all) {
    for (const t of g.tabs) if (t.input instanceof vscode.TabInputText && t.input.uri.toString() === uri.toString()) await vscode.window.tabGroups.close(t);
  }
  await vscode.window.showTextDocument(vscode.Uri.file(path), { preview: false });
  void vscode.window.showInformationMessage("Climber: BELAY.md saved. Climber uses it from now on.");
}

let busy = false;

/**
 * Asked once per workspace (the sidecar decides when): Migrate writes a proposal outside any chat;
 * Not now, or closing the question, holds until the files change. `force` (/belay): no question.
 */
export async function offerBelay(call: Call, fs: BelayDraftFs, sessionId: string, files: string[], force: boolean): Promise<void> {
  if (busy || !files.length) return;
  busy = true;
  try {
    const list = files.join(", ");
    const them = files.length > 1 ? "them" : "it";
    const stay = files.length > 1 ? "stay" : "stays";
    if (!force) {
      const pick = await vscode.window.showInformationMessage(
        `Climber: this project has ${list}. Climber reads ${them} while there is no BELAY.md. Write a BELAY.md from ${them}? You check the proposal before anything is saved; ${list} ${stay}.`,
        "Migrate", "Not now");
      if (pick !== "Migrate") { await call("belay/decline", { sessionId }).catch(() => {}); return; }
    }
    const d = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Climber: writing BELAY.md from ${list}…`, cancellable: true },
      async (_p, token): Promise<Draft | null> => {
        let r = await call<Draft>("belay/draft", { sessionId, start: true });
        while (r.state === "running") {
          if (token.isCancellationRequested) return null;
          await new Promise((ok) => setTimeout(ok, 2000));
          r = await call<Draft>("belay/draft", { sessionId });
        }
        return r;
      },
    ).then((r) => r, (e: Error): Draft => ({ state: "error", files, error: e.message }));
    if (!d) { await call("belay/decline", { sessionId }).catch(() => {}); return; } // cancelled
    if (d.state !== "done" || d.text === undefined) {
      void vscode.window.showErrorMessage(`Climber: no BELAY.md proposal: ${d.error ?? "it is gone"}. Try again later with /belay.`);
      return;
    }
    const uri = fs.put(sessionId, d.text);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    const pick = await vscode.window.showInformationMessage(
      `Climber: check and edit the proposed BELAY.md, then save it (Ctrl+S or Save BELAY.md). ${list} ${stay}.`, "Save BELAY.md", "Discard");
    if (fs.isSaved(uri)) return;
    if (pick === "Save BELAY.md") {
      // Edited: save the document (through writeFile, so the tab is clean when it closes); unchanged:
      // VS Code would not write it, so the text goes straight to the sidecar.
      if (doc.isDirty) await doc.save();
      else await fs.commit(uri, doc.getText()).catch((e: Error) => void vscode.window.showErrorMessage(`Climber: ${e.message}`));
    } else if (pick === "Discard") {
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      await call("belay/decline", { sessionId }).catch(() => {});
    }
  } finally { busy = false; }
}
