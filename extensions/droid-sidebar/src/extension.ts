import * as vscode from 'vscode';
import { ChatViewProvider } from './webview/ChatViewProvider';

export function activate(context: vscode.ExtensionContext): void {
  const provider = new ChatViewProvider(context);

  context.subscriptions.push(
    provider,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: {
        retainContextWhenHidden: true,
      },
    }),
    vscode.commands.registerCommand('droidSidebar.open', async () => {
      await vscode.commands.executeCommand('droidSidebar.chatView.focus');
    }),
    vscode.commands.registerCommand('droidSidebar.newSession', async () => {
      await vscode.commands.executeCommand('droidSidebar.chatView.focus');
      await provider.newSession();
    }),
    vscode.commands.registerCommand('droidSidebar.restart', async () => {
      await provider.restart();
    }),
    vscode.commands.registerCommand('droidSidebar.sendSelection', async () => {
      await vscode.commands.executeCommand('droidSidebar.chatView.focus');
      provider.attachCurrentSelection();
    })
  );
}

export function deactivate(): void {
  // Handled by context.subscriptions
}
