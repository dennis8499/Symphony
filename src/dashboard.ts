import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { View } from "./controller";
import { currentAction, dashboardActionAllowed, dashboardCommands, dashboardState, firstPage,
  type DashboardEvent, type DashboardQuery, type DashboardState } from "./ui";

export class Dashboard implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private sessionId?: string;
  private filter: DashboardQuery = firstPage;
  private sent?: DashboardState;
  private scheduled?: NodeJS.Immediate;
  private needsState = false;

  constructor(private readonly context: vscode.ExtensionContext, private readonly view: () => View,
    private readonly events: () => DashboardEvent[], private readonly redact: (value: string) => string) {}

  open(): void {
    if (this.panel) { this.panel.reveal(vscode.ViewColumn.Active); this.update(); return; }
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    const panel = vscode.window.createWebviewPanel("symphony.dashboard", "Symphony 儀表板", vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [media] });
    this.panel = panel;
    const nonce = randomBytes(24).toString("base64");
    const style = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "dashboard.css"));
    const script = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "dashboard.js"));
    panel.webview.html = `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="UTF-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';">
      <meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${style}">
      <title>Symphony 儀表板</title></head><body><main id="app" aria-label="Symphony 儀表板">
      <p class="initial">正在載入 Symphony…</p></main><div id="announcer" class="sr-only" aria-live="polite"></div>
      <script nonce="${nonce}" src="${script}"></script></body></html>`;
    const messages = panel.webview.onDidReceiveMessage((message: unknown) => { void this.receive(panel, message); });
    const visibility = panel.onDidChangeViewState((event) => { if (event.webviewPanel.visible) { this.update(); } });
    panel.onDidDispose(() => {
      messages.dispose();
      visibility.dispose();
      if (this.panel === panel) {
        this.panel = undefined;
        this.sent = undefined;
        this.filter = firstPage;
        clearImmediate(this.scheduled);
        this.scheduled = undefined;
      }
    });
  }

  update(): void {
    this.needsState = true;
    this.schedule();
  }

  updateEvents(): void { this.schedule(); }

  private schedule(): void {
    if (!this.panel?.visible || this.scheduled) { return; }
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      const panel = this.panel;
      if (!panel?.visible) { return; }
      const view = this.view();
      if (view.sessionId !== this.sessionId) {
        this.sessionId = view.sessionId;
        this.filter = firstPage;
        this.sent = undefined;
      }
      if (!this.needsState && this.sent) {
        const events = this.events().map(event => ({ ...event, text: this.redact(event.text) }));
        void panel.webview.postMessage({ type: "events", revision: this.sent.revision, events });
        return;
      }
      this.needsState = false;
      const state = dashboardState(view, this.events(), this.redact, this.filter);
      this.filter = { query: state.query, page: state.page, pendingPage: state.pendingPage };
      this.sent = state;
      void panel.webview.postMessage({ type: "state", state });
    });
  }

  private async receive(panel: vscode.WebviewPanel, value: unknown): Promise<void> {
    if (this.panel !== panel) { return; }
    if (!value || typeof value !== "object" || Array.isArray(value)) { return; }
    const message = value as Record<string, unknown>;
    if (message.type === "ready") { this.update(); return; }
    if (message.type === "filter") {
      const view = this.view();
      if (!this.sent || this.sessionId !== view.sessionId || message.revision !== this.sent.revision ||
        typeof message.query !== "string" || message.query.length > 256 ||
        typeof message.page !== "number" || !Number.isSafeInteger(message.page) || message.page < 1 ||
        typeof message.pendingPage !== "number" || !Number.isSafeInteger(message.pendingPage) || message.pendingPage < 1) {
        this.update();
        return;
      }
      this.filter = { query: message.query, page: message.query === this.filter.query ? message.page : 1, pendingPage: message.pendingPage };
      this.update();
      return;
    }
    if (message.type !== "action" || typeof message.action !== "string" || message.action.length > 32 ||
      typeof message.requestId !== "string" || !/^[a-zA-Z0-9-]{1,48}$/.test(message.requestId) ||
      (message.key !== undefined && typeof message.key !== "string")) { return; }
    const key = message.key as string | undefined;
    const view = this.view();
    if (!this.sent || !dashboardActionAllowed(this.sent, message.action, key) ||
      !currentAction(view, message.action, key, message.revision)) {
      void panel.webview.postMessage({ type: "result", requestId: message.requestId, ok: false });
      this.update();
      return;
    }
    const command = dashboardCommands[message.action];
    if (!command) { return; }
    const issue = key ? view.snapshot?.issues.get(key) : undefined;
    try {
      const item = message.action === "reconcile" ? {kind:"pending", key, revision:message.revision}
        : issue ? { kind: "issue", issue, revision: message.revision } : undefined;
      const result = await vscode.commands.executeCommand(command, item);
      if (this.panel === panel) { void panel.webview.postMessage({ type: "result", requestId: message.requestId, ok: result !== false }); }
    } catch {
      if (this.panel === panel) { void panel.webview.postMessage({ type: "result", requestId: message.requestId, ok: false }); }
    } finally { if (this.panel === panel) { this.update(); } }
  }

  dispose(): void { clearImmediate(this.scheduled); this.panel?.dispose(); this.panel = undefined; }
}
