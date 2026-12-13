import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { git } from './git';
import { CommitInfo, FileChange, Stack, StackRef } from './types';

const FIELD_SEP = '\x1f';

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

  /**
   * Rebases `upstream..top` onto `onto`, moving every branch in between along (--update-refs).
   * Aborts on failure. The branch that was checked out before is checked out again either way.
   */
  private async rebaseOnto(onto: string, upstream: string, top: string): Promise<void> {
    const original = await this.getCurrentBranch();
    const restore = async () => {
      if (original && original !== top) {
        await git(this.root, ['checkout', original]).catch(() => undefined);
      }
    };
    try {
      await git(this.root, ['rebase', '--autostash', '--update-refs', '--onto', onto, upstream, top]);
    } catch (error) {
      await git(this.root, ['rebase', '--abort']).catch(() => undefined);
      await restore();
      throw new Error(
        `Could not rebase onto "${onto}" (conflicts or a git error). Nothing was changed. ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    await restore();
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
