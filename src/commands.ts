import * as vscode from 'vscode';
import { git } from './git';
import { getOutputChannel, glab } from './glab';
import { StackRepository } from './stackRepository';
import { StackItem, StackTreeProvider } from './stackTreeProvider';
import { Stack } from './types';

export interface RunOptions {
  /** Allow running while a rebase is in progress (only for continuing or aborting it). */
  duringRebase?: boolean;
}

export interface Runner {
  (title: string, task: () => Promise<string | void>, options?: RunOptions): Promise<void>;
  /** True while an operation is running. */
  isBusy(): boolean;
}

/**
 * Returns a function that runs one operation at a time with a progress notification,
 * reports its result or error, and then refreshes the tree.
 */
export function createRunner(provider: StackTreeProvider, repository: StackRepository): Runner {
  let busy = false;
  const run = async (title: string, task: () => Promise<string | void>, options: RunOptions = {}) => {
    if (busy) {
      vscode.window.showWarningMessage('Glab Stack: another operation is still running.');
      return;
    }
    if (!options.duringRebase && ((await repository.getPendingRewrite()) || (await repository.isRebaseInProgress()))) {
      vscode.window.showWarningMessage('Glab Stack: a rebase is in progress. Continue or abort it first.');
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
  return Object.assign(run, { isBusy: () => busy });
}

/**
 * Checks out a branch of a stack and makes the stack the current one.
 * The checkout comes first: if it fails, e.g. because of uncommitted changes, the current stack stays too.
 */
export async function checkoutInStack(repository: StackRepository, stack: Stack, branch: string): Promise<void> {
  await git(repository.root, ['checkout', branch]);
  if (!stack.isCurrent) {
    await glab(repository.root, ['stack', 'switch', stack.name]);
  }
}

/** Registers the commands shown in the "Glab Stack" view title bar. */
export function registerCommands(
  context: vscode.ExtensionContext,
  repository: StackRepository,
  provider: StackTreeProvider,
  run: Runner,
): void {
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

    vscode.commands.registerCommand('glabStack.switchToStack', async (item?: StackItem) => {
      if (!(item instanceof StackItem)) {
        return;
      }
      const { stack } = item;
      // Work continues on the newest diff, or on the base branch while the stack has no diffs.
      const branch = stack.diffs[stack.diffs.length - 1]?.branch ?? stack.baseBranch;
      await run(`Switching to stack "${stack.name}"`, () => checkoutInStack(repository, stack, branch));
    }),

    vscode.commands.registerCommand('glabStack.changeBaseBranch', async (item?: StackItem) => {
      if (!(item instanceof StackItem)) {
        return;
      }
      const { stack } = item;
      const stackBranches = new Set(stack.diffs.map((diff) => diff.branch));
      const branches = (await repository.getBranches()).filter(
        (branch) => !stackBranches.has(branch) && branch !== stack.baseBranch,
      );
      const newBase = await vscode.window.showQuickPick(branches, {
        title: `Change Base Branch of "${stack.name}"`,
        placeHolder: `Current base: ${stack.baseBranch || '(unknown)'}. Select the new base branch.`,
      });
      if (!newBase) {
        return;
      }
      if (stack.diffs.length > 0) {
        const confirmed = await vscode.window.showWarningMessage(
          `Rebase the ${stack.diffs.length} diff(s) of "${stack.name}" from "${stack.baseBranch}" onto "${newBase}"?`,
          {
            modal: true,
            detail: 'The local diff branches are rewritten. Run Sync afterwards to update the remote branches and merge requests.',
          },
          'Rebase',
        );
        if (confirmed !== 'Rebase') {
          return;
        }
      }
      await run(`Changing base branch of "${stack.name}"`, async () => {
        await repository.changeBaseBranch(stack, newBase);
        return `"${stack.name}" now uses "${newBase}" as its base branch.`;
      });
    }),

    vscode.commands.registerCommand('glabStack.deleteStack', async (item?: StackItem) => {
      if (!(item instanceof StackItem)) {
        return;
      }
      const { stack } = item;
      const confirmed = await vscode.window.showWarningMessage(
        `Delete stack "${stack.name}"?`,
        {
          modal: true,
          detail: 'Only the stack metadata is deleted. Its branches, commits and merge requests are kept.',
        },
        'Delete',
      );
      if (confirmed !== 'Delete') {
        return;
      }
      await run(`Deleting stack "${stack.name}"`, async () => {
        await glab(repository.root, ['stack', 'delete', stack.name, '-y']);
        return `Deleted stack "${stack.name}".`;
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
