import * as vscode from 'vscode';
import { createRunner, registerCommands } from './commands';
import { DiffDragAndDropController, registerCheckoutOnCheck, registerDiffCommands } from './diffCommands';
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
  const run = createRunner(provider);
  const view = vscode.window.createTreeView('glabStack.stacks', {
    treeDataProvider: provider,
    showCollapseAll: true,
    manageCheckboxStateManually: true,
    dragAndDropController: new DiffDragAndDropController(repository, run),
  });
  context.subscriptions.push(view);

  context.subscriptions.push(vscode.window.registerFileDecorationProvider(new StackDecorationProvider()));

  registerCommands(context, repository, provider, run);
  context.subscriptions.push(
    vscode.commands.registerCommand('glabStack.expandAllDiffs', async () => {
      // Last stack first, so that the view ends up scrolled to the top.
      for (const stack of (await provider.getChildren()).reverse()) {
        // Two levels: stacks and diffs. Commits are listed but stay closed.
        await view.reveal(stack, { expand: 2, select: false, focus: false });
      }
    }),
  );
  registerDiffCommands(context, repository, run);
  registerCheckoutOnCheck(context, view, repository, provider, run);

  // Refresh when glab rewrites its stack metadata, switches the current stack, or a branch is checked out.
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(repository.gitDir), '{stacked/**,GLAB_CURRENT_STACK,HEAD}'),
  );
  watcher.onDidCreate(() => provider.refresh());
  watcher.onDidChange(() => provider.refresh());
  watcher.onDidDelete(() => provider.refresh());
  context.subscriptions.push(watcher);
}

export function deactivate(): void {}
