import * as vscode from 'vscode';
import { checkoutInStack, Runner } from './commands';
import { git } from './git';
import { glab } from './glab';
import { StackRepository } from './stackRepository';
import { handleCommitDrop } from './commitCommands';
import { CommitItem, DiffItem, StackNode, StackTreeProvider } from './stackTreeProvider';
import { Stack, StackRef } from './types';

const TREE_MIME = 'application/vnd.code.tree.glabstack.stacks';

/** Registers the diff context menu commands and the inline "switch to diff" and "open merge request" actions. */
export function registerDiffCommands(
  context: vscode.ExtensionContext,
  repository: StackRepository,
  run: Runner,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('glabStack.switchToDiff', (item?: DiffItem) =>
      item instanceof DiffItem ? switchToDiff(repository, run, item) : undefined,
    ),

    vscode.commands.registerCommand('glabStack.openMergeRequest', async (item?: DiffItem) => {
      if (item instanceof DiffItem && item.diff.mr) {
        await vscode.env.openExternal(vscode.Uri.parse(item.diff.mr));
      }
    }),

    vscode.commands.registerCommand('glabStack.renameDiff', async (item?: DiffItem) => {
      if (!(item instanceof DiffItem)) {
        return;
      }
      const description = await vscode.window.showInputBox({
        title: 'Rename Diff',
        prompt: 'New name of the diff. Only the stack metadata changes; commits are not modified.',
        value: item.diff.description,
        validateInput: (value) => (value.trim() ? undefined : 'Enter a name.'),
      });
      if (!description || description.trim() === item.diff.description) {
        return;
      }
      await run('Renaming diff', async () => {
        await repository.renameDiff(item.stack, item.diff, description.trim());
      });
    }),

    vscode.commands.registerCommand('glabStack.splitDiffBefore', (item?: DiffItem) =>
      splitDiff(repository, run, item, 'before'),
    ),
    vscode.commands.registerCommand('glabStack.splitDiffAfter', (item?: DiffItem) =>
      splitDiff(repository, run, item, 'after'),
    ),

    vscode.commands.registerCommand('glabStack.deleteDiff', async (item?: DiffItem) => {
      if (!(item instanceof DiffItem)) {
        return;
      }
      const { stack, diff } = item;
      const commits = await repository.getCommits(stack, diff);
      const hasAbove = stack.diffs.indexOf(diff) < stack.diffs.length - 1;
      const confirmed = await vscode.window.showWarningMessage(
        `Delete diff "${diff.description}"?`,
        {
          modal: true,
          detail:
            `Its ${commits.length} commit(s) are dropped and its local branch "${diff.branch}" is deleted.` +
            (hasAbove ? ' The diffs above it are rebased.' : '') +
            ' Its remote branch and merge request are kept.',
        },
        'Delete',
      );
      if (confirmed !== 'Delete') {
        return;
      }
      await run(`Deleting diff "${diff.description}"`, async () => {
        await repository.deleteDiff(stack, diff);
        return hasAbove
          ? `Deleted diff "${diff.description}". Run Sync to update the remote branches of the diffs above it.`
          : `Deleted diff "${diff.description}".`;
      });
    }),
  );
}

/** Checking a diff's checkbox checks out its branch (switching the current stack if needed). */
export function registerCheckoutOnCheck(
  context: vscode.ExtensionContext,
  view: vscode.TreeView<StackNode>,
  repository: StackRepository,
  provider: StackTreeProvider,
  run: Runner,
): void {
  context.subscriptions.push(
    view.onDidChangeCheckboxState(async (event) => {
      const checked = event.items.find(
        ([item, state]) => item instanceof DiffItem && state === vscode.TreeItemCheckboxState.Checked,
      )?.[0] as DiffItem | undefined;
      if (!checked) {
        // Unchecking the checked-out diff does nothing; redraw to show its checkbox again.
        provider.refresh();
        return;
      }
      await switchToDiff(repository, run, checked);
    }),
  );
}

/** Checks out the diff's branch, switching the current stack first if the diff is in another one. */
async function switchToDiff(repository: StackRepository, run: Runner, item: DiffItem): Promise<void> {
  await run(`Switching to diff "${item.diff.description}"`, () =>
    checkoutInStack(repository, item.stack, item.diff.branch),
  );
}

/**
 * Drag and drop in the tree: a diff onto another diff reorders the stack; a commit onto a commit or a diff
 * moves, folds or transfers the commit (see handleCommitDrop).
 */
export class StackDragAndDropController implements vscode.TreeDragAndDropController<StackNode> {
  readonly dragMimeTypes = [TREE_MIME];
  readonly dropMimeTypes = [TREE_MIME];

  constructor(
    private readonly repository: StackRepository,
    private readonly run: Runner,
  ) {}

  handleDrag(source: readonly StackNode[], dataTransfer: vscode.DataTransfer): void {
    const item = source.length === 1 ? source[0] : undefined;
    if (item instanceof DiffItem || item instanceof CommitItem) {
      dataTransfer.set(TREE_MIME, new vscode.DataTransferItem(item));
    }
  }

  async handleDrop(target: StackNode | undefined, dataTransfer: vscode.DataTransfer): Promise<void> {
    const source = dataTransfer.get(TREE_MIME)?.value as StackNode | undefined;
    if (source instanceof CommitItem && (target instanceof CommitItem || target instanceof DiffItem)) {
      await handleCommitDrop(this.repository, this.run, source, target);
      return;
    }
    if (!(source instanceof DiffItem) || !(target instanceof DiffItem) || source.diff.sha === target.diff.sha) {
      return;
    }
    if (source.stack.name !== target.stack.name) {
      vscode.window.showWarningMessage('Glab Stack: a diff can only be moved within its own stack.');
      return;
    }

    const stack = source.stack;
    const picked = await vscode.window.showQuickPick(
      [
        { label: `Move before "${target.diff.description}"`, position: 'before' as const },
        { label: `Move after "${target.diff.description}"`, position: 'after' as const },
      ],
      { title: `Move Diff "${source.diff.description}"`, placeHolder: 'Where should the diff go?' },
    );
    if (!picked) {
      return;
    }

    const order = stack.diffs.filter((diff) => diff.sha !== source.diff.sha);
    const targetIndex = order.findIndex((diff) => diff.sha === target.diff.sha);
    order.splice(picked.position === 'before' ? targetIndex : targetIndex + 1, 0, source.diff);
    if (order.every((diff, i) => diff.sha === stack.diffs[i].sha)) {
      return;
    }

    await this.run(`Reordering "${stack.name}"`, async () => {
      await reorderDiffs(this.repository, stack, order);
      return `Reordered "${stack.name}". Run Sync to update the remote branches and merge requests.`;
    });
  }
}

/**
 * Runs `glab stack reorder` with the new branch order. glab only reorders the current stack while one
 * of its branches is checked out, so both are switched temporarily and restored afterwards.
 */
async function reorderDiffs(repository: StackRepository, stack: Stack, order: StackRef[]): Promise<void> {
  const originalBranch = await repository.getCurrentBranch();
  const originalStack = await repository.getCurrentStackName();
  const onStackBranch = stack.diffs.some((diff) => diff.branch === originalBranch);

  if (!stack.isCurrent) {
    await glab(repository.root, ['stack', 'switch', stack.name]);
  }
  try {
    if (!onStackBranch) {
      await git(repository.root, ['checkout', stack.diffs[0].branch]);
    }
    try {
      await glab(repository.root, ['stack', 'reorder', ...order.map((diff) => diff.branch)]);
    } catch (error) {
      await glab(repository.root, ['stack', 'reorder', '--abort']).catch(() => undefined);
      throw error;
    }
  } finally {
    if (!onStackBranch && originalBranch) {
      await git(repository.root, ['checkout', originalBranch]).catch(() => undefined);
    }
    if (originalStack && originalStack !== stack.name) {
      await glab(repository.root, ['stack', 'switch', originalStack]).catch(() => undefined);
    }
  }
}

/** Says which commit numbers go where, e.g. "1-2 => this diff, 3-4 => new diff". */
function describeSplit(lowerCount: number, total: number, position: 'before' | 'after'): string {
  const range = (from: number, to: number) => (from === to ? `${from}` : `${from}-${to}`);
  const [lower, upper] = position === 'before' ? ['new diff', 'this diff'] : ['this diff', 'new diff'];
  return `${range(1, lowerCount)} => ${lower}, ${range(lowerCount + 1, total)} => ${upper}`;
}

async function splitDiff(
  repository: StackRepository,
  run: Runner,
  item: DiffItem | undefined,
  position: 'before' | 'after',
): Promise<void> {
  if (!(item instanceof DiffItem)) {
    return;
  }
  const { stack, diff } = item;
  const commits = (await repository.getCommits(stack, diff)).reverse(); // oldest first
  if (commits.length < 2) {
    vscode.window.showInformationMessage(
      `Glab Stack: "${diff.description}" has only ${commits.length} commit(s), so it cannot be split.`,
    );
    return;
  }

  // Numbered like the commits in the tree. The last commit is no split point: nothing would follow it.
  const points = commits.slice(0, -1).map((commit, index) => ({
    label: `${index + 1}. ${commit.subject}`,
    // Indented below the commit subject; non-breaking spaces, because normal leading spaces may collapse.
    detail: '\u00a0'.repeat(4) + describeSplit(index + 1, commits.length, position),
    index,
  }));
  const point =
    points.length === 1
      ? points[0]
      : await vscode.window.showQuickPick(points, {
          title: `Split "${diff.description}"`,
          placeHolder: 'Split after which commit?',
        });
  if (!point) {
    return;
  }

  const firstOfNewPart = position === 'before' ? commits[0] : commits[point.index + 1];
  const description = await vscode.window.showInputBox({
    title: 'Name of the New Diff',
    prompt: describeSplit(point.index + 1, commits.length, position),
    value: firstOfNewPart.subject,
    validateInput: (value) => (value.trim() ? undefined : 'Enter a name.'),
  });
  if (!description) {
    return;
  }

  if (position === 'after') {
    const confirmed = await vscode.window.showWarningMessage(
      `Move "${diff.branch}" back to ${commits[point.index].shortSha}?`,
      {
        modal: true,
        detail:
          'The later commits move to the new diff. If the branch exists on the remote, ' +
          'it is pushed with --force-with-lease so that the remote matches the local branch.',
      },
      'Split',
    );
    if (confirmed !== 'Split') {
      return;
    }
  }

  await run(`Splitting "${diff.description}"`, async () => {
    const result = await repository.splitDiff(stack, diff, commits[point.index].sha, position, description.trim());
    const pushed = result.pushedTo ? ` Force-pushed "${diff.branch}" to ${result.pushedTo}.` : '';
    return `Created diff "${result.created.description}".${pushed} Run Sync to create its merge request.`;
  });
}
