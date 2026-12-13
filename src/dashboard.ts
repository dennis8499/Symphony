import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { View } from "./controller";
import { currentAction, dashboardCommands, dashboardState, type DashboardEvent } from "./ui";

export class Dashboard implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;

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
    panel.onDidDispose(() => { messages.dispose(); visibility.dispose(); if (this.panel === panel) { this.panel = undefined; } });
  }

  update(): void {
    if (this.panel?.visible) { void this.panel.webview.postMessage({ type: "state", state: dashboardState(this.view(), this.events(), this.redact) }); }
  }

  private async receive(panel: vscode.WebviewPanel, value: unknown): Promise<void> {
    if (this.panel !== panel) { return; }
    if (!value || typeof value !== "object" || Array.isArray(value)) { return; }
    const message = value as Record<string, unknown>;
    if (message.type === "ready") { this.update(); return; }
    if (message.type !== "action" || typeof message.action !== "string" || message.action.length > 32 ||
      typeof message.requestId !== "string" || !/^[a-zA-Z0-9-]{1,48}$/.test(message.requestId) ||
      (message.key !== undefined && typeof message.key !== "string")) { return; }
    const key = message.key as string | undefined;
    const view = this.view();
    if (!currentAction(view, message.action, key, message.revision)) {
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

  dispose(): void { this.panel?.dispose(); this.panel = undefined; }
}
