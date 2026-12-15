import * as vscode from 'vscode';
import { Runner } from './commands';
import { foldCommit, moveCommit, moveCommitToDiff, dropCommit, rewordCommit } from './commitEdits';
import { DiffSegment, StackRepository } from './stackRepository';
import { runRewrite } from './rewriteUi';
import { CommitItem, DiffItem } from './stackTreeProvider';

/** Registers the commit context menu commands. */
export function registerCommitCommands(
  context: vscode.ExtensionContext,
  repository: StackRepository,
  run: Runner,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('glabStack.copyCommitId', async (item?: CommitItem) => {
      if (!(item instanceof CommitItem)) {
        return;
      }
      await vscode.env.clipboard.writeText(item.commit.sha);
      vscode.window.setStatusBarMessage(`Glab Stack: copied commit ID ${item.commit.shortSha}`, 3000);
    }),

    vscode.commands.registerCommand('glabStack.rewordCommit', async (item?: CommitItem) => {
      if (!(item instanceof CommitItem)) {
        return;
      }
      const message = await repository.getCommitMessage(item.commit.sha);
      const [subject, ...rest] = message.split('\n');
      const newSubject = await vscode.window.showInputBox({
        title: 'Change Commit Message',
        prompt: 'New commit subject. The rest of the message is kept.',
        value: subject,
        validateInput: (value) => (value.trim() ? undefined : 'Enter a commit message.'),
      });
      if (!newSubject || newSubject.trim() === subject) {
        return;
      }
      const newMessage = [newSubject.trim(), ...rest].join('\n');
      await rewrite(repository, run, item, 'Changing commit message', (segments) =>
        rewordCommit(segments, item.commit.sha, newMessage),
      );
    }),

    vscode.commands.registerCommand('glabStack.dropCommit', async (item?: CommitItem) => {
      if (!(item instanceof CommitItem)) {
        return;
      }
      const confirmed = await vscode.window.showWarningMessage(
        `Delete commit ${item.commit.shortSha} "${item.commit.subject}"?`,
        { modal: true, detail: 'The commit is dropped from the stack and the commits after it are rebased.' },
        'Delete',
      );
      if (confirmed !== 'Delete') {
        return;
      }
      await rewrite(repository, run, item, 'Deleting commit', (segments) => dropCommit(segments, item.commit.sha));
    }),
  );
}

/**
 * Handles a commit dropped onto a commit (move before/after, fixup, squash) or onto another diff
 * (move to the end of a diff below or the start of a diff above, then force-push changed branches).
 */
export async function handleCommitDrop(
  repository: StackRepository,
  run: Runner,
  source: CommitItem,
  target: CommitItem | DiffItem,
): Promise<void> {
  const stack = source.parent.stack;
  const targetStack = target instanceof CommitItem ? target.parent.stack : target.stack;
  if (stack.name !== targetStack.name) {
    vscode.window.showWarningMessage('Glab Stack: a commit can only be moved within its own stack.');
    return;
  }
  const sha = source.commit.sha;
  const label = `${source.commit.shortSha} "${source.commit.subject}"`;

  if (target instanceof CommitItem) {
    if (target.commit.sha === sha) {
      return;
    }
    const to = target.commit.sha;
    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(arrow-up) Move before', title: 'Moving commit', edit: (s: DiffSegment[]) => moveCommit(s, sha, to, 'before') },
        { label: '$(arrow-down) Move after', title: 'Moving commit', edit: (s: DiffSegment[]) => moveCommit(s, sha, to, 'after') },
        {
          label: '$(git-merge) Fixup',
          description: "keep target's message",
          title: 'Fixing up commit',
          edit: (s: DiffSegment[]) => foldCommit(s, sha, to, 'fixup'),
        },
        {
          label: '$(git-merge) Squash',
          description: 'combine messages',
          title: 'Squashing commit',
          edit: (s: DiffSegment[]) => foldCommit(s, sha, to, 'squash'),
        },
      ],
      { title: `${source.commit.shortSha} → ${target.commit.shortSha} ${target.commit.subject}` },
    );
    if (picked && (await confirmLeavingDiff(repository, source, target.parent))) {
      await rewrite(repository, run, source, picked.title, picked.edit, true);
    }
    return;
  }

  if (target.diff.sha === source.parent.diff.sha) {
    return;
  }
  const sourceIndex = stack.diffs.findIndex((diff) => diff.sha === source.parent.diff.sha);
  const targetIndex = stack.diffs.findIndex((diff) => diff.sha === target.diff.sha);
  const where = targetIndex < sourceIndex ? 'end' : 'start';
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: `Move to the ${where} of "${target.diff.description}"`,
        detail: 'Changed branches that exist on the remote are pushed with --force-with-lease.',
      },
    ],
    { title: `Commit ${label}`, placeHolder: 'Move the commit to another diff?' },
  );
  if (!picked || !(await confirmLeavingDiff(repository, source, target))) {
    return;
  }
  const title = `Moving commit to "${target.diff.description}"`;
  await runRewrite(repository, run, title, () =>
    repository.rewriteStack(stack, (segments) => moveCommitToDiff(segments, sha, target.diff.sha), {
      title,
      removeEmptied: true,
      push: true,
    }),
  );
}

/**
 * Asks before the only commit of a diff leaves it, because the then empty diff is removed from the stack.
 * Returns false if the user cancels.
 */
async function confirmLeavingDiff(
  repository: StackRepository,
  source: CommitItem,
  target: DiffItem,
): Promise<boolean> {
  const { stack, diff } = source.parent;
  if (target.diff.sha === diff.sha || (await repository.getCommits(stack, diff)).length > 1) {
    return true;
  }
  const button = 'Move and Remove Diff';
  const picked = await vscode.window.showWarningMessage(
    `This is the only commit of diff "${diff.description}". Move it and remove the empty diff?`,
    {
      modal: true,
      detail:
        `The commit's changes are kept in "${target.diff.description}". ` +
        `"${diff.description}" is removed from the stack and its local branch "${diff.branch}" is deleted.` +
        (diff.mr ? ' Its remote branch and merge request are not deleted.' : ''),
    },
    button,
  );
  return picked === button;
}


async function rewrite(
  repository: StackRepository,
  run: Runner,
  item: CommitItem,
  title: string,
  edit: (segments: DiffSegment[]) => void,
  removeEmptied = false,
): Promise<void> {
  await runRewrite(repository, run, title, () =>
    repository.rewriteStack(item.parent.stack, edit, { title, removeEmptied }),
  );
}
