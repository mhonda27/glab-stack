import { DiffSegment, TodoEntry } from './stackRepository';
import { StackRef } from './types';

/**
 * Edits of a stack's commit list, applied to the diff segments passed to StackRepository.rewriteStack.
 * Each segment lists a diff's commits oldest first; a commit belongs to the diff whose segment holds it.
 */

export function moveCommit(segments: DiffSegment[], sha: string, targetSha: string, position: 'before' | 'after'): void {
  const entry = take(segments, sha);
  const target = locate(segments, targetSha);
  target.segment.entries.splice(position === 'before' ? target.index : target.index + 1, 0, entry);
}

/** Folds a commit into the target commit (fixup keeps the target's message, squash combines both). */
export function foldCommit(segments: DiffSegment[], sha: string, targetSha: string, action: 'fixup' | 'squash'): void {
  const entry = take(segments, sha);
  const target = locate(segments, targetSha);
  // Put it after the target and after any commits already folded into the target.
  let index = target.index + 1;
  while (index < target.segment.entries.length && target.segment.entries[index].action !== 'pick') {
    index++;
  }
  target.segment.entries.splice(index, 0, { ...entry, action });
}

/** Moves a commit to the end of a diff below it or to the start of a diff above it. */
export function moveCommitToDiff(segments: DiffSegment[], sha: string, targetDiffSha: string): void {
  const sourceIndex = segments.findIndex((segment) => segment.entries.some((entry) => entry.sha === sha));
  const targetIndex = segments.findIndex((segment) => segment.diff.sha === targetDiffSha);
  if (sourceIndex < 0 || targetIndex < 0) {
    throw new Error('The commit or the diff is no longer part of the stack. Refresh and try again.');
  }
  const entry = take(segments, sha);
  const target = segments[targetIndex].entries;
  if (targetIndex < sourceIndex) {
    target.push(entry);
  } else {
    target.unshift(entry);
  }
}

/** Puts other commits, oldest first, in the place of a commit. */
export function replaceCommit(segments: DiffSegment[], sha: string, replacements: string[]): void {
  const { segment, index } = locate(segments, sha);
  segment.entries.splice(index, 1, ...replacements.map((r): TodoEntry => ({ action: 'pick', sha: r })));
}

export function dropCommit(segments: DiffSegment[], sha: string): void {
  take(segments, sha);
}

export function rewordCommit(segments: DiffSegment[], sha: string, message: string): void {
  const { segment, index } = locate(segments, sha);
  segment.entries[index] = { ...segment.entries[index], message };
}

/** Diffs that had commits before an edit and have none after it. */
export function emptiedDiffs(before: DiffSegment[], after: DiffSegment[]): StackRef[] {
  return after
    .filter((segment, i) => segment.entries.length === 0 && before[i].entries.length > 0)
    .map((segment) => segment.diff);
}

function locate(segments: DiffSegment[], sha: string): { segment: DiffSegment; index: number } {
  for (const segment of segments) {
    const index = segment.entries.findIndex((entry) => entry.sha === sha);
    if (index >= 0) {
      return { segment, index };
    }
  }
  throw new Error('The commit is no longer part of the stack. Refresh and try again.');
}

function take(segments: DiffSegment[], sha: string): TodoEntry {
  const { segment, index } = locate(segments, sha);
  return segment.entries.splice(index, 1)[0];
}
