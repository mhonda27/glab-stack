import * as path from 'path';
import * as vscode from 'vscode';
import { Runner } from './commands';
import { RewriteOutcome, StackRepository } from './stackRepository';
import { StackNode } from './stackTreeProvider';

const SYNC_HINT = 'Run Sync to update the remote branches and merge requests.';

/**
 * Runs a stack rewrite with progress. On success it reports what changed; when the rebase stops at a
 * conflict it opens the conflicted file and explains how to continue.
 */
export async function runRewrite(
  repository: StackRepository,
  run: Runner,
  title: string,
  start: () => Promise<RewriteOutcome>,
): Promise<void> {
  let outcome: RewriteOutcome | undefined;
  await run(
    title,
    async () => {
      outcome = await start();
      return outcome.status === 'done' ? describeDone(outcome) : undefined;
    },
    { duringRebase: true },
  );
  if (outcome?.status === 'conflict') {
    await showConflict(repository, outcome.title, outcome.files);
  }
}

/** Registers Continue / Abort and keeps the view's "rebase paused" state in sync. */
export function registerRewriteCommands(
  context: vscode.ExtensionContext,
  view: vscode.TreeView<StackNode>,
  repository: StackRepository,
  run: Runner,
): () => Promise<void> {
  context.subscriptions.push(
    vscode.commands.registerCommand('glabStack.continueRewrite', async () => {
      await runRewrite(repository, run, 'Continuing rebase', () => repository.continueRewrite());
      await sync();
    }),
    vscode.commands.registerCommand('glabStack.abortRewrite', async () => {
      await run('Aborting rebase', async () => {
        await repository.abortRewrite();
        return 'Rebase aborted. Nothing was changed.';
      }, { duringRebase: true });
      await sync();
    }),
  );

  /**
   * Updates the view for a paused rewrite. If the rebase was continued or aborted outside this extension
   * (e.g. in the terminal), finishes the rewrite here.
   */
  const sync = async (): Promise<void> => {
    if (run.isBusy()) {
      return;
    }
    let pending = await repository.getPendingRewrite();
    if (pending && !(await repository.isRebaseInProgress())) {
      const title = pending.title;
      await run(`Finishing "${title}"`, async () => {
        const result = await repository.finishRewrite();
        return describeDone({ status: 'done', ...result });
      }, { duringRebase: true });
      pending = await repository.getPendingRewrite();
    }
    await vscode.commands.executeCommand('setContext', 'glabStack.rewritePending', pending !== undefined);
    view.message = pending
      ? `Rebase paused at a conflict ("${pending.title}"). Resolve and stage the files, then press Continue.`
      : undefined;
  };
  return sync;
}

function describeDone(outcome: Extract<RewriteOutcome, { status: 'done' }>): string {
  if (outcome.aborted) {
    return 'Rebase aborted. Nothing was changed.';
  }
  if (outcome.changed.length === 0 && outcome.removed.length === 0) {
    return 'Nothing changed.';
  }
  const removed = outcome.removed.map((diff) => ` Removed the empty diff "${diff.description}".`).join('');
  const pushed =
    outcome.pushed.length > 0 ? ` Force-pushed ${outcome.pushed.map((branch) => `"${branch}"`).join(', ')}.` : '';
  return `Done.${removed}${pushed}${outcome.pushed.length > 0 ? '' : ` ${SYNC_HINT}`}`;
}

async function showConflict(repository: StackRepository, title: string, files: string[]): Promise<void> {
  if (files.length > 0) {
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(repository.root, files[0])));
  }
  const shown = files.slice(0, 3).join(', ') + (files.length > 3 ? ` and ${files.length - 3} more` : '');
  const choice = await vscode.window.showWarningMessage(
    `Glab Stack: "${title}" stopped at a conflict in ${shown}. ` +
      'Resolve the conflicts and stage the files, then press Continue.',
    'Continue',
    'Abort',
    'Open Source Control',
  );
  if (choice === 'Continue') {
    await vscode.commands.executeCommand('glabStack.continueRewrite');
  } else if (choice === 'Abort') {
    await vscode.commands.executeCommand('glabStack.abortRewrite');
  } else if (choice === 'Open Source Control') {
    await vscode.commands.executeCommand('workbench.view.scm');
  }
}
