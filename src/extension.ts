import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { StackRepository } from './stackRepository';
import { StackDecorationProvider, StackTreeProvider } from './stackTreeProvider';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    return;
  }
  const repository = await StackRepository.open(folder.uri.fsPath);
  if (!repository) {
    return;
  }

  const provider = new StackTreeProvider(repository);
  const view = vscode.window.createTreeView('glabStack.stacks', {
    treeDataProvider: provider,
    showCollapseAll: true,
  });
  context.subscriptions.push(view);

  registerCommands(context, repository, provider);
  context.subscriptions.push(
    vscode.commands.registerCommand('glabStack.expandAllDiffs', async () => {
      // Last stack first, so that the view ends up scrolled to the top.
      for (const stack of (await provider.getChildren()).reverse()) {
        // Two levels: stacks and diffs. Commits are listed but stay closed.
        await view.reveal(stack, { expand: 2, select: false, focus: false });
      }
    }),
  );

  context.subscriptions.push(vscode.window.registerFileDecorationProvider(new StackDecorationProvider()));

  // Refresh when glab rewrites its stack metadata or switches the current stack.
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(repository.gitDir), '{stacked/**,GLAB_CURRENT_STACK}'),
  );
  watcher.onDidCreate(() => provider.refresh());
  watcher.onDidChange(() => provider.refresh());
  watcher.onDidDelete(() => provider.refresh());
  context.subscriptions.push(watcher);
}

export function deactivate(): void {}
