/** One diff entry as stored by glab in .git/stacked/<stack>/<id>.json. */
export interface StackRef {
  prev: string;
  branch: string;
  sha: string;
  next: string;
  mr: string;
  description: string;
}

export interface Stack {
  name: string;
  baseBranch: string;
  /** True for the stack that `glab stack` commands currently act on. */
  isCurrent: boolean;
  /** Diffs ordered from the bottom of the stack (closest to base) to the top. */
  diffs: StackRef[];
}

export interface CommitInfo {
  sha: string;
  shortSha: string;
  subject: string;
}

export interface FileChange {
  /** Git status letter: A, M, D, R, C, T ... */
  status: string;
  /** Path relative to the repository root (new path for renames). */
  path: string;
  /** Original path for renames and copies. */
  oldPath?: string;
}
