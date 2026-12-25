import * as vscode from "vscode";

/**
 * The relay's config (relay.config.json on the workstation) as an editor tab: reading fetches it
 * through the sidecar and the relay, saving sends it back. The relay checks it before it writes
 * anything (an invalid file is refused and the tab stays unsaved), keeps a backup, and applies it
 * once no chat is working.
 */
export class RelayConfigFs implements vscode.FileSystemProvider {
  static readonly scheme = "climber-relay";
  static readonly uri = vscode.Uri.parse(`${RelayConfigFs.scheme}:/relay.config.json`);

  private hash: string | undefined;
  private mtime = Date.now();
  private size = 0;
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;

  constructor(private readonly call: <T>(method: string, params: Record<string, unknown>) => Promise<T>) {}

  watch(): vscode.Disposable { return new vscode.Disposable(() => {}); }
  stat(): vscode.FileStat { return { type: vscode.FileType.File, ctime: 0, mtime: this.mtime, size: this.size }; }
  readDirectory(): [string, vscode.FileType][] { return []; }
  createDirectory(): void { throw vscode.FileSystemError.NoPermissions("the relay config is a single file"); }
  delete(): void { throw vscode.FileSystemError.NoPermissions("the relay config cannot be deleted from here"); }
  rename(): void { throw vscode.FileSystemError.NoPermissions("the relay config cannot be renamed"); }

  async readFile(): Promise<Uint8Array> {
    const r = await this.call<{ text: string; hash: string }>("config/get", { which: "relay" })
      .catch((e: Error) => { throw vscode.FileSystemError.Unavailable(`Climber: ${e.message}`); });
    this.hash = r.hash;
    const bytes = Buffer.from(r.text, "utf8");
    this.size = bytes.length;
    return bytes;
  }

  async writeFile(_uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const text = Buffer.from(content).toString("utf8");
    const r = await this.call<{ hash: string; note: string }>("config/set", { which: "relay", text, baseHash: this.hash })
      .catch((e: Error) => { throw vscode.FileSystemError.Unavailable(`relay config not saved: ${e.message}`); });
    this.hash = r.hash;
    this.size = content.length;
    this.mtime = Date.now();
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri: RelayConfigFs.uri }]);
    void vscode.window.showInformationMessage(`Climber: ${r.note}`);
  }
}

export async function openRelayConfig(): Promise<void> {
  try {
    const doc = await vscode.workspace.openTextDocument(RelayConfigFs.uri);
    await vscode.languages.setTextDocumentLanguage(doc, "jsonc");
    await vscode.window.showTextDocument(doc);
  } catch (e) {
    void vscode.window.showErrorMessage(`Climber: the relay config could not be opened: ${(e as Error).message}`);
  }
}
