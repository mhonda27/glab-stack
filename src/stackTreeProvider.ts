import * as path from 'path';
import * as vscode from 'vscode';
import { StackRepository } from './stackRepository';
import { CommitInfo, FileChange, Stack, StackRef } from './types';

/** URI scheme used only to attach decorations (the active stack's color) to tree items. */
export const STACK_URI_SCHEME = 'glab-stack';

export type StackNode = StackItem | DiffItem | CommitItem | FileItem;

/** Level 1: a stack. */
export class StackItem extends vscode.TreeItem {
  readonly kind = 'stack';

  constructor(readonly stack: Stack) {
    super(
      stack.baseBranch ? `${stack.name} ← ${stack.baseBranch}` : stack.name,
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    this.id = `stack:${stack.name}`;
    this.contextValue = stack.isCurrent ? 'stack.current' : 'stack';
    this.resourceUri = vscode.Uri.from({
      scheme: STACK_URI_SCHEME,
      path: `/${encodeURIComponent(stack.name)}`,
      query: stack.isCurrent ? 'current' : '',
    });
    this.iconPath = stack.isCurrent
      ? new vscode.ThemeIcon('layers-active', new vscode.ThemeColor('glabStack.currentStackForeground'))
      : new vscode.ThemeIcon('layers');
    this.tooltip = [
      `Stack: ${stack.name}`,
      `Base branch: ${stack.baseBranch || '(unknown)'}`,
      ...(stack.isCurrent ? ['Current stack'] : []),
    ].join('\n');
  }
}

/** Level 2: a diff within a stack. Checked when its branch is checked out. */
export class DiffItem extends vscode.TreeItem {
  readonly kind = 'diff';

  constructor(readonly stack: Stack, readonly diff: StackRef, readonly isCheckedOut: boolean) {
    super(diff.description || diff.branch, vscode.TreeItemCollapsibleState.Collapsed);
    const mrNumber = mergeRequestNumber(diff.mr);
    this.id = `diff:${stack.name}:${diff.sha}`;
    // Menu conditions in package.json depend on this: diff[.mr][.current]
    this.contextValue = `diff${diff.mr ? '.mr' : ''}${isCheckedOut ? '.current' : ''}`;
    this.resourceUri = vscode.Uri.from({
      scheme: STACK_URI_SCHEME,
      path: `/${encodeURIComponent(stack.name)}/${encodeURIComponent(diff.sha)}`,
      query: isCheckedOut ? 'current' : '',
    });
    this.iconPath = isCheckedOut
      ? new vscode.ThemeIcon('git-pull-request', new vscode.ThemeColor('glabStack.currentStackForeground'))
      : new vscode.ThemeIcon('git-pull-request');
    this.checkboxState = isCheckedOut
      ? vscode.TreeItemCheckboxState.Checked
      : vscode.TreeItemCheckboxState.Unchecked;
    this.description = mrNumber ? `!${mrNumber}` : diff.mr ? 'MR' : 'no MR';
    this.tooltip = new vscode.MarkdownString(
      [
        `**${diff.description || diff.branch}**`,
        `Branch: \`${diff.branch}\``,
        diff.mr ? `MR: [${mrNumber ? `!${mrNumber}` : diff.mr}](${diff.mr})` : 'No MR',
      ].join('\n\n'),
    );
  }
}

/** Extracts the merge request number from a GitLab merge request URL. */
export function mergeRequestNumber(url: string): string | undefined {
  return /\/merge_requests\/(\d+)/.exec(url)?.[1];
}

/** Level 3: a commit within a diff. */
export class CommitItem extends vscode.TreeItem {
  readonly kind = 'commit';

  /** `position` is the commit's 1-based place in the diff, counted from the oldest commit. */
  constructor(readonly parent: DiffItem, readonly commit: CommitInfo, position: number) {
    super(`${position}. ${commit.subject}`, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `commit:${parent.stack.name}:${parent.diff.sha}:${commit.sha}`;
    this.contextValue = 'commit';
    this.iconPath = new vscode.ThemeIcon('git-commit');
    this.description = commit.shortSha;
    this.tooltip = `${commit.shortSha} ${commit.subject}`;
  }
}

/** Level 4: a file changed by a commit. */
export class FileItem extends vscode.TreeItem {
  readonly kind = 'file';

  constructor(readonly parent: CommitItem, readonly change: FileChange, repoRoot: string) {
    super(vscode.Uri.file(path.join(repoRoot, change.path)), vscode.TreeItemCollapsibleState.None);
    this.id = `file:${parent.id}:${change.path}`;
    this.contextValue = 'file';
    this.label = path.basename(change.path);
    const dir = path.dirname(change.path);
    this.description = `${dir === '.' ? '' : dir} ${change.status}`.trim();
    this.tooltip = change.oldPath ? `${change.oldPath} → ${change.path} (${change.status})` : `${change.path} (${change.status})`;
    // Opens the file on a click and its changes on a double click.
    this.command = { command: 'glabStack.clickFile', title: 'Open File', arguments: [this] };
  }
}

/** Colors the labels of the current stack and of the checked-out diff. */
export class StackDecorationProvider implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme === STACK_URI_SCHEME && uri.query === 'current') {
      return {
        color: new vscode.ThemeColor('glabStack.currentStackForeground'),
        tooltip: uri.path.split('/').length > 2 ? 'Checked out' : 'Current stack',
      };
    }
    return undefined;
  }
}

/**
 * Tree data for the "Glab Stack" view: Stacks > Diffs > Commits > Files.
 * Collapsed nodes show a ">" chevron and expanded nodes a "v" chevron; clicking toggles them.
 */
export class StackTreeProvider implements vscode.TreeDataProvider<StackNode> {
  private readonly changeEmitter = new vscode.EventEmitter<StackNode | undefined>();
  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(private readonly repository: StackRepository) {}

  refresh(): void {
    this.changeEmitter.fire(undefined);
  }

  getTreeItem(element: StackNode): vscode.TreeItem {
    return element;
  }

  /** Required by TreeView.reveal. */
  getParent(element: StackNode): StackNode | undefined {
    switch (element.kind) {
      case 'stack':
        return undefined;
      case 'diff':
        return new StackItem(element.stack);
      case 'commit':
      case 'file':
        return element.parent;
    }
  }

  async getChildren(element?: StackNode): Promise<StackNode[]> {
    try {
      if (!element) {
        return (await this.repository.getStacks()).map((stack) => new StackItem(stack));
      }
      switch (element.kind) {
        case 'stack': {
          const currentBranch = await this.repository.getCurrentBranch();
          return element.stack.diffs.map(
            (diff) => new DiffItem(element.stack, diff, element.stack.isCurrent && diff.branch === currentBranch),
          );
        }
        case 'diff':
          // Oldest first, so that commits read top to bottom in the same order as the diffs.
          return (await this.repository.getCommits(element.stack, element.diff))
            .reverse()
            .map((commit, index) => new CommitItem(element, commit, index + 1));
        case 'commit':
          return (await this.repository.getFiles(element.commit.sha)).map(
            (change) => new FileItem(element, change, this.repository.root),
          );
        case 'file':
          return [];
      }
    } catch (error) {
      vscode.window.showErrorMessage(`Glab Stack: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }
}
