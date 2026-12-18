import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { emptiedDiffs, replaceCommit } from './commitEdits';
import { git } from './git';
import { CommitInfo, FileChange, Stack, StackRef } from './types';

const FIELD_SEP = '\x1f';

/** One commit line of a rebase todo list. */
export interface TodoEntry {
  action: 'pick' | 'fixup' | 'squash';
  sha: string;
  /** New full commit message, applied right after the commit is picked. */
  message?: string;
}

/** The commits of one diff, oldest first, as they should be after the rewrite. */
export interface DiffSegment {
  diff: StackRef;
  entries: TodoEntry[];
}

export interface RewriteResult {
  /** Branches of the remaining diffs whose commit changed. */
  changed: string[];
  /** Diffs removed from the stack because all their commits moved to other diffs. */
  removed: StackRef[];
  /** Branches force-pushed afterwards (only when the rewrite asked for it). */
  pushed: string[];
  /** True when the rebase was aborted, so nothing changed. */
  aborted: boolean;
}

/** Result of starting or continuing a stack rewrite. */
export type RewriteOutcome =
  | ({ status: 'done' } & RewriteResult)
  /** The rebase stopped at a conflict and waits until the files are resolved and staged. */
  | { status: 'conflict'; title: string; files: string[] };

export interface RewriteOptions {
  /** Short description of the operation, shown while the rewrite waits for conflict resolution. */
  title: string;
  /** Remove a diff that loses its last commit instead of refusing the edit. */
  removeEmptied?: boolean;
  /** Force-push the changed branches that exist on a remote when the rewrite finishes. */
  push?: boolean;
}

/** What is left to do after the rebase of a stack rewrite, kept on disk while it waits for conflicts. */
interface PendingRewrite {
  title: string;
  stackName: string;
  /** Branch checked out before the rewrite started. */
  original: string;
  /** Branch to check out instead when the rewrite completes, because `original` goes away. */
  landing?: string;
  /** The branch being rebased. */
  top: string;
  kept: StackRef[];
  removed: StackRef[];
  /** Branch tips before the rewrite. */
  before: Record<string, string>;
  push: boolean;
}

export interface SplitResult {
  /** Metadata of the newly created diff. */
  created: StackRef;
  /** Remote the shortened diff branch was force-pushed to, if any. */
  pushedTo?: string;
}

/**
 * Reads glab stack metadata and the related git history for one repository.
 */
export class StackRepository {
  private constructor(
    readonly root: string,
    private readonly gitCommonDir: string,
  ) {}

  /** Returns a repository for the folder, or undefined if it is not inside a git work tree. */
  static async open(folder: string): Promise<StackRepository | undefined> {
    try {
      const root = (await git(folder, ['rev-parse', '--show-toplevel'])).trim();
      const commonDir = (await git(root, ['rev-parse', '--git-common-dir'])).trim();
      return new StackRepository(root, path.resolve(root, commonDir));
    } catch {
      return undefined;
    }
  }

  /** Directory where glab keeps stack metadata. */
  get stackDir(): string {
    return path.join(this.gitCommonDir, 'stacked');
  }

  /** File where glab records the stack that `glab stack` commands act on. */
  get currentStackFile(): string {
    return path.join(this.gitCommonDir, 'GLAB_CURRENT_STACK');
  }

  get gitDir(): string {
    return this.gitCommonDir;
  }

  async getStacks(): Promise<Stack[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.stackDir);
    } catch {
      return [];
    }

    const current = await this.getCurrentStackName();
    const stacks: Stack[] = [];
    for (const name of entries.sort()) {
      const dir = path.join(this.stackDir, name);
      if (!(await fs.stat(dir)).isDirectory()) {
        continue;
      }
      stacks.push({
        name,
        baseBranch: await this.readBaseBranch(dir),
        isCurrent: name === current,
        diffs: orderDiffs(await this.readRefs(dir)),
      });
    }
    return stacks;
  }

  /** Commits that belong to a diff: those reachable from its branch but not from the previous diff's branch (or the base branch). */
  async getCommits(stack: Stack, diff: StackRef): Promise<CommitInfo[]> {
    const index = stack.diffs.indexOf(diff);
    const parent = index > 0 ? stack.diffs[index - 1].branch : await this.resolveBase(stack.baseBranch);
    const range = parent ? `${parent}..${diff.branch}` : diff.branch;
    try {
      const out = await git(this.root, ['log', `--format=%H${FIELD_SEP}%h${FIELD_SEP}%s`, range, '--']);
      return out
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => {
          const [sha, shortSha, subject] = line.split(FIELD_SEP);
          return { sha, shortSha, subject };
        });
    } catch {
      // The branch may have been deleted or not fetched yet.
      return [];
    }
  }

  async getFiles(commitSha: string): Promise<FileChange[]> {
    const out = await git(this.root, ['diff-tree', '--no-commit-id', '--root', '-r', '-M', '--name-status', '-z', commitSha]);
    const tokens = out.split('\0').filter((token) => token.length > 0);
    const files: FileChange[] = [];
    for (let i = 0; i < tokens.length; ) {
      const status = tokens[i++];
      const letter = status.charAt(0);
      if (letter === 'R' || letter === 'C') {
        const oldPath = tokens[i++];
        files.push({ status: letter, path: tokens[i++], oldPath });
      } else {
        files.push({ status: letter, path: tokens[i++] });
      }
    }
    return files;
  }

  /** Content of a file at a revision. `filePath` is relative to the repository root. */
  getFileContent(revision: string, filePath: string): Promise<string> {
    return git(this.root, ['cat-file', 'blob', `${revision}:${filePath}`]);
  }

  async getCurrentStackName(): Promise<string | undefined> {
    try {
      return (await fs.readFile(this.currentStackFile, 'utf8')).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** Local branch names, followed by remote-tracking branch names without a local counterpart. */
  async getBranches(): Promise<string[]> {
    const out = await git(this.root, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
    const local: string[] = [];
    const remote: string[] = [];
    for (const ref of out.split('\n').filter((line) => line.length > 0)) {
      if (ref.startsWith('refs/heads/')) {
        local.push(ref.slice('refs/heads/'.length));
      } else if (!ref.endsWith('/HEAD')) {
        remote.push(ref.slice('refs/remotes/'.length));
      }
    }
    const localSet = new Set(local);
    return [...local, ...remote.filter((name) => !localSet.has(name.slice(name.indexOf('/') + 1)))];
  }

  /**
   * Moves the whole stack onto a new base branch: rebases the top diff's branch onto it
   * (updating the branches of the lower diffs with --update-refs), then records the new base.
   */
  async changeBaseBranch(stack: Stack, newBase: string): Promise<void> {
    if (stack.diffs.length > 0) {
      const oldBase = await this.resolveBase(stack.baseBranch);
      if (!oldBase) {
        throw new Error(`The current base branch "${stack.baseBranch}" no longer exists, so the stack cannot be rebased.`);
      }
      await this.rebaseOnto(newBase, oldBase, stack.diffs[stack.diffs.length - 1].branch);
    }
    await fs.writeFile(path.join(this.stackDir, stack.name, 'BASE_BRANCH'), `${newBase}\n`, 'utf8');
  }

  async getCurrentBranch(): Promise<string> {
    return (await git(this.root, ['branch', '--show-current'])).trim();
  }

  /** Changes only the diff's description in the stack metadata; commits are not touched. */
  async renameDiff(stack: Stack, diff: StackRef, description: string): Promise<void> {
    await this.writeRef(stack.name, { ...diff, description });
  }

  /**
   * Splits a diff in two at `splitCommit`, which becomes the last commit of the lower part.
   *
   * - `before`: a new diff holding the lower commits is inserted below the diff; the diff's branch is unchanged.
   * - `after`: the diff keeps the lower commits (its branch is moved back to `splitCommit`) and a new diff
   *   holding the upper commits is inserted above it. The diff's branch then lags behind its remote branch,
   *   so it is pushed with --force-with-lease when a remote branch exists.
   */
  async splitDiff(
    stack: Stack,
    diff: StackRef,
    splitCommit: string,
    position: 'before' | 'after',
    description: string,
  ): Promise<SplitResult> {
    const index = stack.diffs.indexOf(diff);
    const neighbor = position === 'before' ? stack.diffs[index - 1] : stack.diffs[index + 1];
    const created = await this.newRef(stack, description);

    if (position === 'before') {
      created.prev = diff.prev;
      created.next = diff.sha;
      await git(this.root, ['branch', created.branch, splitCommit]);
      await this.writeRef(stack.name, created);
      await this.writeRef(stack.name, { ...diff, prev: created.sha });
      if (neighbor) {
        await this.writeRef(stack.name, { ...neighbor, next: created.sha });
      }
      return { created };
    }

    created.prev = diff.sha;
    created.next = diff.next;
    const oldTip = (await git(this.root, ['rev-parse', diff.branch])).trim();
    if ((await this.getCurrentBranch()) === diff.branch) {
      // Leave the diff's branch for the new one, which has the same tip, so the work tree stays as it is.
      await git(this.root, ['checkout', '-b', created.branch]);
    } else {
      await git(this.root, ['branch', created.branch, oldTip]);
    }
    await git(this.root, ['branch', '-f', diff.branch, splitCommit]);
    await this.writeRef(stack.name, created);
    await this.writeRef(stack.name, { ...diff, next: created.sha });
    if (neighbor) {
      await this.writeRef(stack.name, { ...neighbor, prev: created.sha });
    }
    const pushedTo = await this.pushForceWithLease(diff.branch);
    return { created, pushedTo };
  }

  /**
   * Removes a diff from the stack: drops its commits by rebasing the diffs above it onto the diff below it
   * (or the base branch), deletes its local branch and unlinks it from the stack metadata.
   * Its remote branch and merge request are left untouched.
   */
  async deleteDiff(stack: Stack, diff: StackRef): Promise<void> {
    const index = stack.diffs.indexOf(diff);
    const below = stack.diffs[index - 1];
    const above = stack.diffs[index + 1];
    const top = stack.diffs[stack.diffs.length - 1];

    if (above) {
      const upstream = below ? below.branch : await this.resolveBase(stack.baseBranch);
      if (!upstream) {
        throw new Error(`The base branch "${stack.baseBranch}" no longer exists, so the diffs above cannot be rebased.`);
      }
      await this.rebaseOnto(upstream, diff.branch, top.branch);
    }

    if ((await this.getCurrentBranch()) === diff.branch) {
      await git(this.root, ['checkout', (above ?? below)?.branch ?? stack.baseBranch]);
    }
    await git(this.root, ['branch', '-D', diff.branch]);

    if (below) {
      await this.writeRef(stack.name, { ...below, next: diff.next });
    }
    if (above) {
      await this.writeRef(stack.name, { ...above, prev: diff.prev });
    }
    await fs.rm(this.refFile(stack.name, diff), { force: true });
  }

  /**
   * Splits a commit by files: the commit keeps every file except `movedFiles`, whose changes go into a new
   * commit right after it. Both keep the original author and date. Together they have the same result as the
   * original commit, so the commits after them apply without conflicts.
   */
  async splitCommit(
    stack: Stack,
    sha: string,
    movedFiles: FileChange[],
    newMessage: string,
    options: RewriteOptions,
  ): Promise<RewriteOutcome> {
    if (movedFiles.length === 0) {
      throw new Error('Both commits need at least one file.');
    }
    const parent = (await git(this.root, ['rev-parse', '--verify', `${sha}^`])).trim();
    const tree = (await git(this.root, ['rev-parse', `${sha}^{tree}`])).trim();
    const parentTree = (await git(this.root, ['rev-parse', `${parent}^{tree}`])).trim();

    // Build the first commit's content in a temporary index, away from the user's index and work tree.
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glab-stack-'));
    let keptTree: string;
    try {
      const env = { GIT_INDEX_FILE: path.join(tempDir, 'index') };
      const pathsFile = path.join(tempDir, 'paths');
      // A rename is undone as a whole: the new path goes away and the old one comes back.
      const paths = movedFiles.flatMap((file) => (file.status === 'R' && file.oldPath ? [file.oldPath, file.path] : [file.path]));
      await fs.writeFile(pathsFile, paths.join('\0'), 'utf8');
      await git(this.root, ['read-tree', tree], env);
      await git(
        this.root,
        [
          '--literal-pathspecs',
          'restore',
          '--staged',
          `--source=${parent}`,
          `--pathspec-from-file=${pathsFile}`,
          '--pathspec-file-nul',
        ],
        env,
      );
      keptTree = (await git(this.root, ['write-tree'], env)).trim();
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    if (keptTree === tree || keptTree === parentTree) {
      throw new Error('Both commits need at least one file.');
    }

    const [name, email, date] = (await git(this.root, ['log', '-1', '--format=%an%n%ae%n%aI', sha])).split('\n');
    const author = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date };
    const commit = async (commitTree: string, commitParent: string, message: string) =>
      (await git(this.root, ['commit-tree', commitTree, '-p', commitParent, '-m', message], author)).trim();
    const first = await commit(keptTree, parent, await this.getCommitMessage(sha));
    const second = await commit(tree, first, newMessage);
    return this.rewriteStack(stack, (segments) => replaceCommit(segments, sha, [first, second]), options);
  }

  /** Full commit message of a commit. */
  async getCommitMessage(sha: string): Promise<string> {
    return (await git(this.root, ['log', '-1', '--format=%B', sha])).replace(/\s+$/, '');
  }

  /**
   * Rewrites the history of the whole stack with one interactive rebase.
   * `edit` receives the diffs' commits (oldest first) and changes them in place: reorder, move between
   * diffs, drop, or turn into fixup/squash. Each diff's branch is placed after its last commit.
   *
   * If the rebase stops at a conflict, it is left in progress and `conflict` is returned: resolve and stage
   * the files, then call continueRewrite (or abortRewrite). Other failures abort the rebase; nothing changes.
   *
   * A diff cannot exist without commits. With `removeEmptied`, a diff that loses its last commit is removed
   * from the stack together with its local branch; otherwise such an edit is refused.
   */
  async rewriteStack(
    stack: Stack,
    edit: (segments: DiffSegment[]) => void,
    options: RewriteOptions,
  ): Promise<RewriteOutcome> {
    await this.assertNoRebaseInProgress();
    if (stack.diffs.length === 0) {
      return { status: 'done', changed: [], removed: [], pushed: [], aborted: false };
    }
    const segments: DiffSegment[] = [];
    for (const diff of stack.diffs) {
      const commits = (await this.getCommits(stack, diff)).reverse();
      segments.push({ diff, entries: commits.map((commit) => ({ action: 'pick', sha: commit.sha })) });
    }
    const original = segments.map((segment) => ({ diff: segment.diff, entries: [...segment.entries] }));
    edit(segments);
    const removed = emptiedDiffs(original, segments);
    const kept = segments.filter((segment) => !removed.includes(segment.diff));
    if (removed.length > 0 && (!options.removeEmptied || kept.length === 0)) {
      throw new Error(
        `Diff "${removed[0].description}" would be left without commits. ` +
          'To discard its commits, use Delete Diff instead.',
      );
    }

    // If HEAD is on a diff that goes away, continue on the diff that received its commits.
    const currentBranch = await this.getCurrentBranch();
    const currentRemoved = original.find((s) => removed.includes(s.diff) && s.diff.branch === currentBranch);
    const landing =
      currentRemoved &&
      kept.find((s) => s.entries.some((entry) => currentRemoved.entries.some((old) => old.sha === entry.sha)))?.diff
        .branch;

    const top = kept[kept.length - 1].diff.branch;
    const firstCommit = original.flatMap((segment) => segment.entries)[0];
    const upstream = (await this.resolveBase(stack.baseBranch)) ?? (firstCommit ? `${firstCommit.sha}^` : top);
    const forkPoint = (await git(this.root, ['merge-base', upstream, top])).trim();

    // Everything the rebase needs after a conflict stays here until the rewrite finishes.
    const stateDir = this.rewriteStateDir;
    await fs.rm(stateDir, { recursive: true, force: true });
    await fs.mkdir(stateDir, { recursive: true });
    const lines: string[] = [];
    for (const [index, segment] of kept.entries()) {
      for (const [i, entry] of segment.entries.entries()) {
        lines.push(`${entry.action} ${entry.sha}`);
        if (entry.message !== undefined) {
          const file = path.join(stateDir, `message-${index}-${i}.txt`);
          await fs.writeFile(file, `${entry.message}\n`, 'utf8');
          lines.push(`exec git commit --amend --only --no-verify --allow-empty -F ${shellQuote(file)}`);
        }
      }
      // The top branch is the one being rebased, so git moves it by itself.
      if (index < kept.length - 1) {
        lines.push(`update-ref refs/heads/${segment.diff.branch}`);
      }
    }
    const todo = path.join(stateDir, 'todo');
    await fs.writeFile(todo, `${lines.join('\n')}\n`, 'utf8');
    const state: PendingRewrite = {
      title: options.title,
      stackName: stack.name,
      original: currentBranch,
      landing,
      top,
      kept: kept.map((segment) => segment.diff),
      removed,
      before: Object.fromEntries(await this.branchTips(stack)),
      push: options.push ?? false,
    };
    await fs.writeFile(this.rewriteStateFile, JSON.stringify(state, null, 2), 'utf8');

    try {
      await git(this.root, ['rebase', '--autostash', '-i', '--empty=drop', '--onto', forkPoint, forkPoint, top], {
        GIT_SEQUENCE_EDITOR: `cp ${shellQuote(todo)}`,
        ...REBASE_EDITOR_ENV,
      });
    } catch (error) {
      return this.stoppedRewrite(state, error);
    }
    return { status: 'done', ...(await this.finishRewrite()) };
  }

  /** The stack rewrite waiting for conflict resolution, if any. */
  async getPendingRewrite(): Promise<{ title: string; stackName: string } | undefined> {
    try {
      const state = JSON.parse(await fs.readFile(this.rewriteStateFile, 'utf8')) as PendingRewrite;
      return { title: state.title, stackName: state.stackName };
    } catch {
      return undefined;
    }
  }

  async isRebaseInProgress(): Promise<boolean> {
    for (const name of ['rebase-merge', 'rebase-apply']) {
      const dir = (await git(this.root, ['rev-parse', '--git-path', name])).trim();
      if (await fs.stat(path.resolve(this.root, dir)).then(() => true, () => false)) {
        return true;
      }
    }
    return false;
  }

  /** Files with unresolved conflicts (not yet staged). */
  async getConflictedFiles(): Promise<string[]> {
    const out = await git(this.root, ['diff', '--name-only', '--diff-filter=U']);
    return out.split('\n').filter((line) => line.length > 0);
  }

  /**
   * Continues a stack rewrite that stopped at a conflict. Returns `conflict` again while files are still
   * unresolved or when the next commit conflicts too.
   */
  async continueRewrite(): Promise<RewriteOutcome> {
    const state = await this.readRewriteState();
    if (await this.isRebaseInProgress()) {
      const files = await this.getConflictedFiles();
      if (files.length > 0) {
        return { status: 'conflict', title: state.title, files };
      }
      try {
        await git(this.root, ['rebase', '--continue'], REBASE_EDITOR_ENV);
      } catch (error) {
        return this.stoppedRewrite(state, error, false);
      }
    }
    return { status: 'done', ...(await this.finishRewrite()) };
  }

  /** Aborts a stack rewrite that stopped at a conflict, restoring the stack as it was. */
  async abortRewrite(): Promise<void> {
    if (await this.isRebaseInProgress()) {
      await git(this.root, ['rebase', '--abort']);
    }
    await this.finishRewrite();
  }

  /**
   * Completes a stack rewrite whose rebase is no longer in progress: checks out the right branch and, if the
   * rebase completed (also when it was continued outside this extension), removes emptied diffs and pushes.
   * When the rebase was aborted, only the previously checked-out branch is restored.
   */
  async finishRewrite(): Promise<RewriteResult> {
    const state = await this.readRewriteState();
    if (await this.isRebaseInProgress()) {
      throw new Error('The rebase is still in progress.');
    }
    const tips = await this.branchTips({ diffs: [...state.kept, ...state.removed] } as Stack);
    const completed = tips.get(state.top) !== state.before[state.top];
    const target = completed ? (state.landing ?? state.original) : state.original;
    if (target && target !== (await this.getCurrentBranch())) {
      await git(this.root, ['checkout', target]).catch(() => undefined);
    }
    if (!completed) {
      await fs.rm(this.rewriteStateDir, { recursive: true, force: true });
      return { changed: [], removed: [], pushed: [], aborted: true };
    }

    if (state.removed.length > 0) {
      await this.unlinkDiffs({ name: state.stackName } as Stack, state.kept, state.removed);
    }
    const changed = state.kept.map((diff) => diff.branch).filter((branch) => tips.get(branch) !== state.before[branch]);
    await fs.rm(this.rewriteStateDir, { recursive: true, force: true });
    const pushed = state.push ? await this.pushChangedBranches(changed) : [];
    return { changed, removed: state.removed, pushed, aborted: false };
  }

  /** Handles a rebase that stopped: waits on a conflict, otherwise aborts the rewrite and rethrows. */
  private async stoppedRewrite(state: PendingRewrite, error: unknown, abortOnFailure = true): Promise<RewriteOutcome> {
    if (await this.isRebaseInProgress()) {
      const files = await this.getConflictedFiles();
      if (files.length > 0) {
        return { status: 'conflict', title: state.title, files };
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    if (!abortOnFailure) {
      throw new Error(`git rebase --continue failed. Fix the problem, then continue or abort. ${message}`);
    }
    await this.abortRewrite().catch(() => undefined);
    throw new Error(`The rebase failed, so it was aborted and nothing was changed. ${message}`);
  }

  private async assertNoRebaseInProgress(): Promise<void> {
    if ((await this.getPendingRewrite()) || (await this.isRebaseInProgress())) {
      throw new Error('A rebase is in progress. Continue or abort it first.');
    }
  }

  private async readRewriteState(): Promise<PendingRewrite> {
    try {
      return JSON.parse(await fs.readFile(this.rewriteStateFile, 'utf8')) as PendingRewrite;
    } catch {
      throw new Error('There is no stack rewrite in progress.');
    }
  }

  private get rewriteStateDir(): string {
    return path.join(this.gitCommonDir, 'glab-stack-rewrite');
  }

  private get rewriteStateFile(): string {
    return path.join(this.rewriteStateDir, 'state.json');
  }

  /** Links the kept diffs to each other, then deletes the removed diffs' metadata and local branches. */
  private async unlinkDiffs(stack: Stack, kept: StackRef[], removed: StackRef[]): Promise<void> {
    for (const [i, diff] of kept.entries()) {
      const prev = kept[i - 1]?.sha ?? '';
      const next = kept[i + 1]?.sha ?? '';
      if (diff.prev !== prev || diff.next !== next) {
        await this.writeRef(stack.name, { ...diff, prev, next });
      }
    }
    for (const diff of removed) {
      await fs.rm(this.refFile(stack.name, diff), { force: true });
      await git(this.root, ['branch', '-D', diff.branch]).catch(() => undefined);
    }
  }

  /** Force-pushes (with lease) each branch that exists on a remote. Returns the branches pushed. */
  async pushChangedBranches(branches: string[]): Promise<string[]> {
    const pushed: string[] = [];
    for (const branch of branches) {
      if (await this.pushForceWithLease(branch)) {
        pushed.push(branch);
      }
    }
    return pushed;
  }

  private async branchTips(stack: Stack): Promise<Map<string, string>> {
    const tips = new Map<string, string>();
    for (const diff of stack.diffs) {
      tips.set(diff.branch, (await git(this.root, ['rev-parse', diff.branch]).catch(() => '')).trim());
    }
    return tips;
  }

  /**
   * Pushes a branch with --force-with-lease if it has a remote branch.
   * Returns the remote it was pushed to, or undefined if it has none.
   */
  async pushForceWithLease(branch: string): Promise<string | undefined> {
    const remote = await this.findRemoteOf(branch);
    if (!remote) {
      return undefined;
    }
    await git(this.root, ['push', '--force-with-lease', remote, `${branch}:${branch}`]);
    return remote;
  }

  /** The remote that holds the branch: its configured upstream remote, or "origin" if origin has the branch. */
  private async findRemoteOf(branch: string): Promise<string | undefined> {
    const configured = await git(this.root, ['config', '--get', `branch.${branch}.remote`]).catch(() => '');
    const candidates = [configured.trim(), 'origin'].filter((name) => name.length > 0);
    for (const remote of candidates) {
      try {
        await git(this.root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`]);
        return remote;
      } catch {
        // Try the next candidate.
      }
    }
    return undefined;
  }

  /** Rebases `upstream..top` onto `onto`, moving every branch in between along (--update-refs). */
  private async rebaseOnto(onto: string, upstream: string, top: string): Promise<void> {
    await this.runRebase(['--update-refs', '--onto', onto, upstream, top], top);
  }

  /**
   * Runs `git rebase --autostash <args>`, which checks out `top`. Aborts on failure.
   * The branch that was checked out before is checked out again either way, unless `landing` names
   * another branch to check out on success.
   */
  private async runRebase(
    args: string[],
    top: string,
    env: NodeJS.ProcessEnv = {},
    landing?: string,
  ): Promise<void> {
    const original = await this.getCurrentBranch();
    const restore = async (branch = original) => {
      if (branch && branch !== top) {
        await git(this.root, ['checkout', branch]).catch(() => undefined);
      }
    };
    try {
      await git(this.root, ['rebase', '--autostash', ...args], env);
    } catch (error) {
      await git(this.root, ['rebase', '--abort']).catch(() => undefined);
      await restore();
      throw new Error(
        'The rebase failed (conflicts or a git error), so it was aborted and nothing was changed. ' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    await restore(landing);
  }

  /** Creates metadata for a new diff, naming its branch like glab does: <prefix>-<stack>-<id>. */
  private async newRef(stack: Stack, description: string): Promise<StackRef> {
    const existing = new Set((await this.getBranches()).concat(stack.diffs.map((diff) => diff.sha)));
    let id: string;
    do {
      id = randomBytes(4).toString('hex');
    } while (existing.has(id));

    const sample = stack.diffs.find((diff) => diff.branch.endsWith(`-${stack.name}-${diff.sha}`));
    const prefix = sample ? sample.branch.slice(0, -`-${stack.name}-${sample.sha}`.length) : '';
    const branch = prefix ? `${prefix}-${stack.name}-${id}` : `${stack.name}-${id}`;
    return { prev: '', branch, sha: id, next: '', mr: '', description };
  }

  private refFile(stackName: string, ref: StackRef): string {
    return path.join(this.stackDir, stackName, `${ref.sha}.json`);
  }

  /** Writes diff metadata in the same compact JSON format glab uses. */
  private async writeRef(stackName: string, ref: StackRef): Promise<void> {
    const { prev, branch, sha, next, mr, description } = ref;
    await fs.writeFile(this.refFile(stackName, ref), JSON.stringify({ prev, branch, sha, next, mr, description }), 'utf8');
  }

  private async readBaseBranch(dir: string): Promise<string> {
    try {
      return (await fs.readFile(path.join(dir, 'BASE_BRANCH'), 'utf8')).trim();
    } catch {
      return '';
    }
  }

  private async readRefs(dir: string): Promise<StackRef[]> {
    const refs: StackRef[] = [];
    for (const file of await fs.readdir(dir)) {
      if (!file.endsWith('.json')) {
        continue;
      }
      try {
        refs.push(JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')) as StackRef);
      } catch {
        // Skip malformed metadata files.
      }
    }
    return refs;
  }

  /** Prefers the local base branch, falling back to its remote-tracking branch. */
  private async resolveBase(baseBranch: string): Promise<string | undefined> {
    if (!baseBranch) {
      return undefined;
    }
    for (const candidate of [baseBranch, `origin/${baseBranch}`]) {
      try {
        await git(this.root, ['rev-parse', '--verify', '--quiet', candidate]);
        return candidate;
      } catch {
        // Try the next candidate.
      }
    }
    return undefined;
  }
}

/** Accepts commit messages (e.g. of a squash, or after a conflict) without opening an editor. */
const REBASE_EDITOR_ENV = { GIT_EDITOR: 'true' };

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Orders diffs by following prev/next links from the first diff; unlinked diffs are appended. */
function orderDiffs(refs: StackRef[]): StackRef[] {
  const bySha = new Map(refs.map((ref) => [ref.sha, ref]));
  const ordered: StackRef[] = [];
  const seen = new Set<string>();
  let current = refs.find((ref) => !ref.prev || !bySha.has(ref.prev));
  while (current && !seen.has(current.sha)) {
    ordered.push(current);
    seen.add(current.sha);
    current = current.next ? bySha.get(current.next) : undefined;
  }
  for (const ref of refs) {
    if (!seen.has(ref.sha)) {
      ordered.push(ref);
    }
  }
  return ordered;
}
