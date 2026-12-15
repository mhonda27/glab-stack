import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { StackRepository } from './stackRepository';
import { FileItem } from './stackTreeProvider';

/** URI scheme of read-only documents holding a file's content at a commit. */
const REVISION_SCHEME = 'glab-stack-revision';

/** Two activations of the same file within this time count as a double click. */
const DOUBLE_CLICK_MS = 500;

/** Registers opening files (click) and showing their changes (double click) for the file level. */
export function registerFileCommands(context: vscode.ExtensionContext, repository: StackRepository): void {
  let lastClick: { id: string; time: number } | undefined;
  let pending: Promise<void> = Promise.resolve();

  /** Opens editors one after another, so that a double click's diff always ends up on top of the file. */
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    pending = pending.then(task).catch((error) => {
      vscode.window.showErrorMessage(`Glab Stack: ${error instanceof Error ? error.message : String(error)}`);
    });
    return pending;
  };

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(REVISION_SCHEME, {
      provideTextDocumentContent: (uri) => {
        const revision = new URLSearchParams(uri.query).get('revision');
        // The file does not exist on this side of the diff (added or deleted).
        return revision ? repository.getFileContent(revision, uri.path.slice(1)) : '';
      },
    }),

    // VS Code runs a tree item's command once per click and has no double click event for extensions.
    vscode.commands.registerCommand('glabStack.clickFile', (item?: FileItem) => {
      if (!(item instanceof FileItem)) {
        return;
      }
      // With this setting a single click only selects, so the command already means a double click.
      const openMode = vscode.workspace.getConfiguration('workbench.list').get<string>('openMode');
      const id = item.id ?? '';
      const now = Date.now();
      const isDoubleClick =
        openMode === 'doubleClick' || (lastClick?.id === id && now - lastClick.time <= DOUBLE_CLICK_MS);
      lastClick = isDoubleClick ? undefined : { id, time: now };
      return enqueue(() => (isDoubleClick ? showChanges(item) : openFile(repository, item)));
    }),

    vscode.commands.registerCommand('glabStack.openFile', (item?: FileItem) =>
      item instanceof FileItem ? enqueue(() => openFile(repository, item)) : undefined,
    ),
    vscode.commands.registerCommand('glabStack.openChanges', (item?: FileItem) =>
      item instanceof FileItem ? enqueue(() => showChanges(item)) : undefined,
    ),
  );
}

/** Opens the file in the work tree or, if it is not there, its last content in the commit, read-only. */
async function openFile(repository: StackRepository, item: FileItem): Promise<void> {
  const { change, parent } = item;
  const file = path.join(repository.root, change.path);
  const exists = await fs.stat(file).then(
    (stat) => stat.isFile(),
    () => false,
  );
  const sha = parent.commit.sha;
  const uri = exists ? vscode.Uri.file(file) : revisionUri(change.path, change.status === 'D' ? `${sha}^` : sha);
  await vscode.commands.executeCommand('vscode.open', uri, { preview: true, preserveFocus: true });
}

/** Shows what the commit changed in the file, compared with the commit's parent. */
async function showChanges(item: FileItem): Promise<void> {
  const { change, parent } = item;
  const { sha, shortSha } = parent.commit;
  const before = revisionUri(change.oldPath ?? change.path, change.status === 'A' ? '' : `${sha}^`);
  const after = revisionUri(change.path, change.status === 'D' ? '' : sha);
  await vscode.commands.executeCommand('vscode.diff', before, after, `${path.basename(change.path)} (${shortSha})`, {
    preview: true,
  });
}

function revisionUri(filePath: string, revision: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: REVISION_SCHEME,
    path: `/${filePath}`,
    query: new URLSearchParams({ revision }).toString(),
  });
}
