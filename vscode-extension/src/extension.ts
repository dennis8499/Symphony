import { commands, window, type ExtensionContext } from 'vscode';

export function activate(context: ExtensionContext): void {
  const command = commands.registerCommand('symphonyGitLab.checkActivation', () => {
    void window.showInformationMessage('Symphony GitLab 已啟動');
  });

  context.subscriptions.push(command);
}
