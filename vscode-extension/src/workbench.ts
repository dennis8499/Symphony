import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { type WorkKind } from './gitlab';
import { safeError } from './runner';
import { workKey, WorkItems, type WorkReference } from './workItems';

interface WorkbenchActions {
  connected(): boolean;
  connect(): Promise<void>;
  selectGroup(): Promise<void>;
  run(revision: number, configureBoard: boolean): Promise<void>;
  external(revision: number): Promise<void>;
}

export class Workbench implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private kind: WorkKind = 'issue';
  private ready = false;
  private keepSelectionPage = false;
  private readonly change: vscode.Disposable;

  constructor(private readonly extension: vscode.Uri, private readonly work: WorkItems,
    private readonly actions: WorkbenchActions) {
    let scope = work.groupRevision;
    this.change = work.onDidChange(() => {
      const changed = scope !== work.groupRevision;
      scope = work.groupRevision;
      if (changed) this.keepSelectionPage = false;
      this.publish();
      if (changed && this.ready && this.panel?.visible) this.enter();
    });
  }

  async openItem(ref: WorkReference): Promise<void> {
    const item = this.work.resolve(ref);
    if (!item) return;
    this.kind = item.kind;
    const selecting = this.work.select(ref);
    this.show(true);
    await selecting;
  }

  show(keepSelectionPage = false): void {
    this.keepSelectionPage = keepSelectionPage;
    if (this.panel) {
      this.panel.reveal();
      this.publish();
      this.enter();
      return;
    }
    const media = vscode.Uri.joinPath(this.extension, 'media');
    const panel = vscode.window.createWebviewPanel('symphonyGitLabBoard.workbench', 'Symphony GitLab 工作台',
      vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media] });
    this.panel = panel;
    this.ready = false;
    const subscriptions = [
      panel.webview.onDidReceiveMessage(async value => {
        if (this.panel !== panel) return;
        try { await this.receive(value); }
        catch (error) { void vscode.window.showErrorMessage(safeError(error)); }
      }),
      panel.onDidChangeViewState(({ webviewPanel }) => {
        if (!webviewPanel.visible) this.keepSelectionPage = false;
        if (webviewPanel.visible && this.ready) {
          this.publish();
          this.enter();
        }
      }),
      panel.onDidDispose(() => {
        for (const subscription of subscriptions) subscription.dispose();
        if (this.panel === panel) {
          this.panel = undefined;
          this.ready = false;
        }
      }),
    ];
    panel.webview.html = renderPanel(panel.webview, media);
  }

  dispose(): void {
    this.change.dispose();
    this.panel?.dispose();
  }

  private enter(): void {
    // Opening a specific tree row must keep the page that the row came from.
    if (this.keepSelectionPage) return;
    void this.work.load(this.kind, 'reenter');
    if (this.kind === 'issue') void this.work.restoreFilters();
  }

  private publish(): void {
    if (this.ready) {
      void this.panel?.webview.postMessage({ type: 'state', connected: this.actions.connected(),
        kind: this.kind, ...this.work.view() });
    }
  }

  private async receive(value: unknown): Promise<void> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    if (message.type === 'ready') {
      this.ready = true;
      this.publish();
      this.enter();
      return;
    }
    if (!this.ready || message.groupRevision !== this.work.groupRevision) return;
    if (message.revision !== this.work.revision && message.type !== 'tab' && message.type !== 'filter') return;
    switch (message.type) {
      case 'connect':
        return this.actions.connect();
      case 'selectGroup':
        return this.actions.selectGroup();
      case 'tab':
        if (message.kind === 'issue' || message.kind === 'mr') {
          this.kind = message.kind;
          this.keepSelectionPage = false;
          this.publish();
          this.enter();
        }
        return;
      case 'filter':
        return this.work.filter(message.name, message.value);
      case 'page':
        if (message.action === 'next' || message.action === 'retry' || message.action === 'refresh') {
          await this.work.load(this.kind, message.action);
          if (this.kind === 'issue' && message.action === 'refresh') await this.work.restoreFilters();
        }
        return;
      case 'facet':
        if ((message.name === 'boards' || message.name === 'milestones')
          && (message.action === 'first' || message.action === 'next' || message.action === 'retry')) {
          return this.work.loadFacet(message.name, message.action);
        }
        return;
      case 'moreBoard':
        return this.work.moreMembership();
      case 'select': {
        if (typeof message.key !== 'string') return;
        const ref = { key: message.key, revision: this.work.revision };
        if (this.work.resolve(ref)?.kind === this.kind) return this.work.select(ref, message.preview === true);
        return;
      }
      case 'detail':
      case 'retryDetail':
      case 'external':
      case 'run':
      case 'configureBoard': {
        if (typeof message.selection !== 'number') return;
        const selected = this.work.currentSelection(message.selection);
        if (selected?.item.kind !== this.kind) return;
        if (message.type === 'retryDetail' || message.type === 'detail') {
          return this.work.select({ key: workKey(selected.item), revision: this.work.revision },
            message.type === 'retryDetail' && selected.preview);
        }
        if (!selected.resolved) return;
        if (message.type === 'external') return this.actions.external(selected.revision);
        if (selected.item.kind === 'issue' && !selected.preview) {
          return this.actions.run(selected.revision, message.type === 'configureBoard');
        }
      }
    }
  }
}

function renderPanel(webview: vscode.Webview, media: vscode.Uri): string {
  const nonce = randomUUID();
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'workbench.css'));
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'workbench.js'));
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
  <link rel="stylesheet" href="${css}">
  <title>Symphony GitLab 工作台</title>
</head>
<body>
  <main id="workbench"><p role="status">正在開啟工作台…</p></main>
  <script nonce="${nonce}" src="${script}" defer></script>
</body>
</html>`;
}
