import * as vscode from 'vscode';
import { git } from './git';
import { getOutputChannel, glab } from './glab';
import { StackRepository } from './stackRepository';
import { StackTreeProvider } from './stackTreeProvider';

/** Registers the commands shown in the "Glab Stack" view title bar. */
export function registerCommands(
  context: vscode.ExtensionContext,
  repository: StackRepository,
  provider: StackTreeProvider,
): void {
  let busy = false;

  /** Runs one glab operation at a time with a progress notification, then refreshes the tree. */
  const run = async (title: string, task: () => Promise<string | void>): Promise<void> => {
    if (busy) {
      vscode.window.showWarningMessage('Glab Stack: another operation is still running.');
      return;
    }
    busy = true;
    try {
      const message = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Glab Stack: ${title}` },
        task,
      );
      if (message) {
        vscode.window.showInformationMessage(`Glab Stack: ${message}`);
      }
    } catch (error) {
      const choice = await vscode.window.showErrorMessage(
        `Glab Stack: ${error instanceof Error ? error.message : String(error)}`,
        'Show Output',
      );
      if (choice) {
        getOutputChannel().show();
      }
    } finally {
      busy = false;
      provider.refresh();
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('glabStack.refresh', () => provider.refresh()),

    vscode.commands.registerCommand('glabStack.create', async () => {
      const name = await vscode.window.showInputBox({
        title: 'Create Stack',
        prompt: 'Name of the new stack (glab stack create)',
        placeHolder: 'cool-new-feature',
        validateInput: (value) => (value.trim() ? undefined : 'Enter a stack name.'),
      });
      if (!name) {
        return;
      }
      await run(`Creating stack "${name.trim()}"`, async () => {
        await glab(repository.root, ['stack', 'create', name.trim()]);
        return `Created stack "${name.trim()}".`;
      });
    }),

    vscode.commands.registerCommand('glabStack.save', async () => {
      const stageArgs = await chooseStaging(repository.root);
      if (!stageArgs) {
        return;
      }
      const description = await vscode.window.showInputBox({
        title: 'Save Diff',
        prompt: 'Description of the new diff (glab stack save)',
        validateInput: (value) => (value.trim() ? undefined : 'Enter a description.'),
      });
      if (!description) {
        return;
      }
      await run('Saving diff', async () => {
        await glab(repository.root, ['stack', 'save', ...stageArgs, '-m', description.trim()]);
        return `Saved diff "${description.trim()}".`;
      });
    }),

    vscode.commands.registerCommand('glabStack.sync', async () => {
      await run('Syncing stack', async () => {
        await glab(repository.root, ['stack', 'sync']);
        return 'Stack synced.';
      });
    }),
  );
}

/**
 * Decides what `glab stack save` should stage.
 * Returns extra arguments (empty when changes are already staged), or undefined to cancel.
 */
async function chooseStaging(root: string): Promise<string[] | undefined> {
  const status = await git(root, ['status', '--porcelain']);
  const lines = status.split('\n').filter((line) => line.length > 0);
  if (lines.some((line) => line[0] !== ' ' && line[0] !== '?')) {
    return [];
  }
  if (lines.length === 0) {
    vscode.window.showInformationMessage('Glab Stack: there are no changes to save.');
    return undefined;
  }

  const hasTracked = lines.some((line) => !line.startsWith('??'));
  const items: (vscode.QuickPickItem & { args: string[] })[] = [];
  if (hasTracked) {
    items.push({ label: 'Stage tracked files', description: 'glab stack save -a', args: ['-a'] });
  }
  items.push({ label: 'Stage all files, including untracked', description: 'glab stack save .', args: ['.'] });
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Save Diff',
    placeHolder: 'No changes are staged. What should be included in the diff?',
  });
  return picked?.args;
}
