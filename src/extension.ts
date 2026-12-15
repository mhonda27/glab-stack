import * as vscode from 'vscode';
import { createRunner, registerCommands } from './commands';
import { registerCommitCommands } from './commitCommands';
import { StackDragAndDropController, registerCheckoutOnCheck, registerDiffCommands } from './diffCommands';
import { registerFileCommands } from './fileCommands';
import { registerRewriteCommands } from './rewriteUi';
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
  const run = createRunner(provider, repository);
  const view = vscode.window.createTreeView('glabStack.stacks', {
    treeDataProvider: provider,
    showCollapseAll: true,
    manageCheckboxStateManually: true,
    dragAndDropController: new StackDragAndDropController(repository, run),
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
  registerCommitCommands(context, repository, run);
  registerFileCommands(context, repository);
  registerCheckoutOnCheck(context, view, repository, provider, run);
  const syncRewriteState = registerRewriteCommands(context, view, repository, run);
  void syncRewriteState();

  // Refresh when glab rewrites its stack metadata, switches the current stack, a branch is checked out,
  // or a rebase starts or ends (also in the terminal).
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(
      vscode.Uri.file(repository.gitDir),
      '{stacked/**,GLAB_CURRENT_STACK,HEAD,rebase-merge,glab-stack-rewrite/state.json}',
    ),
  );
  const onGitChange = () => {
    provider.refresh();
    void syncRewriteState();
  };
  watcher.onDidCreate(onGitChange);
  watcher.onDidChange(onGitChange);
  watcher.onDidDelete(onGitChange);
  context.subscriptions.push(watcher);
}

export function deactivate(): void { }
