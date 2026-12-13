import * as fs from 'fs/promises';
import * as path from 'path';
import { git } from './git';
import { CommitInfo, FileChange, Stack, StackRef } from './types';

const FIELD_SEP = '\x1f';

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

  async getStacks(): Promise<Stack[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.stackDir);
    } catch {
      return [];
    }

    const stacks: Stack[] = [];
    for (const name of entries.sort()) {
      const dir = path.join(this.stackDir, name);
      if (!(await fs.stat(dir)).isDirectory()) {
        continue;
      }
      stacks.push({
        name,
        baseBranch: await this.readBaseBranch(dir),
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
