import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DIFF_FILE } from '../eval/review-catch/index.js';
import type { CorpusItem } from '../eval/review-catch/index.js';

/**
 * Left out of the tree a reviewer sees, because the answer may be in it: work notes, lessons, review records and this eval's own answer key. The tree
 * is the one at the commit under review, so no later ADR or fix is in it, and an archive carries no `.git`.
 */
const HIDDEN = [':(exclude)tasks', ':(exclude)process', ':(exclude).claude', ':(exclude)eval/review-catch', ':(exclude,icase)*lesson*'];
/** Left out of the diff only: they cost tokens and hold no code under review. */
const NOT_REVIEWED = [':(exclude)docs', ':(exclude,glob)**/*.md', ':(exclude,glob)**/*.test.ts', ':(exclude)package-lock.json'];

const MAX_GIT_BYTES = 256 * 1024 * 1024;

function git(repo: string, args: readonly string[]): Buffer {
  // A hook's GIT_DIR or GIT_INDEX_FILE would point this at another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return execFileSync('git', ['-C', repo, ...args], { env, maxBuffer: MAX_GIT_BYTES, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Problems that would make the corpus wrong in this checkout: a missing commit, or a defect whose lines are not there. */
export function corpusProblems(repo: string, items: readonly CorpusItem[]): string[] {
  return items.flatMap((item) => {
    try {
      git(repo, ['cat-file', '-e', `${item.commit}^{commit}`]);
    } catch {
      return [`${item.id}: commit ${item.commit.slice(0, 7)} is not here; run: git fetch origin refs/pull/${item.pr}/head:refs/review-catch/${item.pr}`];
    }
    return item.defects.flatMap((d) => {
      try {
        const lines = git(repo, ['show', `${item.commit}:${d.file}`]).toString('utf8').split('\n').length;
        return d.endLine <= lines ? [] : [`${item.id}: ${d.file} has no line ${d.endLine}`];
      } catch {
        return [`${item.id}: ${d.file} is not in the commit`];
      }
    });
  });
}

/** Exports the tree at the item's commit, with its diff, to a fresh directory whose name says nothing about the item. */
export function openReviewTree(repo: string, item: CorpusItem): { path: string; close: () => void } {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'review-')));
  const close = (): void => rmSync(path, { recursive: true, force: true });
  try {
    const tar = git(repo, ['archive', '--format=tar', item.commit, '--', '.', ...HIDDEN]);
    execFileSync('tar', ['-xf', '-', '-C', path], { input: tar, stdio: ['pipe', 'ignore', 'pipe'] });
    writeFileSync(join(path, DIFF_FILE), git(repo, ['diff', '--no-ext-diff', '--no-color', `${item.commit}^`, item.commit, '--', '.', ...HIDDEN, ...NOT_REVIEWED]));
  } catch (cause: unknown) {
    close();
    throw cause;
  }
  return { path, close };
}
