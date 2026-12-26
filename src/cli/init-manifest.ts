/**
 * `init`'s write log and its replay (#194). The log lives outside the project,
 * in the operator's `~/.harness/init-state/`, keyed by the project's real path:
 * a cloned repository cannot ship one, so `--rollback` only ever undoes what
 * `init` did on this machine. A backup stays beside its file, and is restored
 * only while it still has the hash logged for it. Nothing here deletes:
 * rollback moves what it removes into `.harness/init-rolled-back/`.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

import { readFileGuarded } from '../internal/guarded-read.js';
import { boundEcho } from '../internal/settings.js';
import { INIT_TARGET_PATHS } from './init-templates.js';

export const ASIDE_PATH = '.harness/init-rolled-back';
const MANIFEST_MAX_BYTES = 1_000_000;

export interface ManifestEntry {
  readonly action: 'create' | 'replace';
  readonly path: string;
  /** Project-relative backup of the replaced file; null for a create. */
  readonly backup: string | null;
  /** SHA-256 of the backup's content; null for a create. */
  readonly sha256: string | null;
}

export class ManifestError extends Error {}

/** Filename-safe UTC timestamp, e.g. 20261223T101112123Z. */
export const stamp = (ms = Date.now()): string => new Date(ms).toISOString().replace(/[-:.]/g, '');
const STAMP = /^\d{8}T\d{9}Z$/;
const SHA256 = /^[0-9a-f]{64}$/;

export const sha256 = (body: Buffer): string => createHash('sha256').update(body).digest('hex');

/** The log for the project at `dir`, which must exist. */
export function manifestFile(userDir: string, dir: string): string {
  const key = sha256(Buffer.from(realpathSync.native(dir)));
  return join(userDir, '.harness', 'init-state', key, 'manifest.tsv');
}

export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Every component of `dir` itself and of each relative path under it that is a symlink. */
export function findSymlinkedComponents(dir: string, rels: readonly string[]): string[] {
  const found = new Set<string>();
  if (lstatOrNull(resolve(dir))?.isSymbolicLink()) found.add('.');
  for (const rel of rels) {
    const parts = rel.split('/');
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth);
      const stat = lstatOrNull(join(resolve(dir), ...prefix));
      if (stat === null) break;
      if (stat.isSymbolicLink()) {
        found.add(prefix.join('/'));
        break;
      }
      if (!stat.isDirectory()) break;
    }
  }
  return [...found];
}

function parseLine(line: string, number: number): ManifestEntry {
  const refuse = (why: string): never => {
    throw new ManifestError(`init manifest line ${number}: ${why}`);
  };
  const columns = line.split('\t');
  if (columns.length !== 5) return refuse('expected 5 tab-separated columns');
  const [ts, action, path, backup, hash] = columns as [string, string, string, string, string];
  if (!STAMP.test(ts)) return refuse('bad timestamp');
  if (!INIT_TARGET_PATHS.includes(path)) return refuse(`'${boundEcho(path)}' is not a file init writes`);
  if (action === 'create' && backup === '-' && hash === '-') return { action, path, backup: null, sha256: null };
  const named = backup.startsWith(`${path}.bak-`) && STAMP.test(backup.slice(path.length + 5));
  if (action === 'replace' && named && SHA256.test(hash)) return { action, path, backup, sha256: hash };
  return refuse('not a create or replace that init could have logged');
}

/** All entries oldest first, or [] with no manifest. Any bad line refuses the whole file. */
export function readManifest(file: string): ManifestEntry[] {
  let body: string;
  try {
    body = readFileGuarded(file, MANIFEST_MAX_BYTES);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (body !== '' && !body.endsWith('\n')) throw new ManifestError(`${file}: the last line is incomplete`);
  return body.split('\n').slice(0, -1).map((line, i) => parseLine(line, i + 1));
}

/** Logged BEFORE the action, so an interrupted init can still be rolled back. */
export function appendManifest(file: string, entry: ManifestEntry): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(file, flags, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new ManifestError(`${file} is not a regular file`);
    writeSync(fd, `${stamp()}\t${entry.action}\t${entry.path}\t${entry.backup ?? '-'}\t${entry.sha256 ?? '-'}\n`);
  } finally {
    closeSync(fd);
  }
}

export type Rename = (from: string, to: string) => void;

interface Step {
  readonly index: number;
  readonly path: string;
  /** The backup to put back, or null to move the file `init` created out of the way. */
  readonly backup: string | null;
}

/** What rollback will do, newest entry first, and what it will leave alone. Touches nothing. */
function plan(dir: string, entries: readonly ManifestEntry[]): { steps: Step[]; lines: string[]; skipped: boolean } {
  const present = new Map<string, boolean>();
  const has = (rel: string): boolean => present.get(rel) ?? lstatOrNull(join(dir, rel)) !== null;
  const steps: Step[] = [];
  const lines: string[] = [];
  let skipped = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const { path, backup } = entries[index] as ManifestEntry;
    if (backup !== null && !has(backup)) {
      skipped = true;
      lines.push(`will leave ${path} as it is: backup ${backup} is not there (already restored, or removed)`);
      continue;
    }
    if (backup === null && !has(path)) {
      lines.push(`will leave ${path}: it is not there`);
      continue;
    }
    steps.push({ index, path, backup });
    lines.push(backup === null ? `will move ${path} aside` : `will restore ${path} from ${backup}`);
    if (backup !== null) present.set(backup, false);
    present.set(path, backup !== null);
  }
  return { steps, lines, skipped };
}

/**
 * Undoes every logged action, newest first, then retires the manifest. The plan
 * goes to `report` before anything moves. Refuses (throws) before the first
 * move, and again before any move whose path has since become a symlink. Safe
 * to run again after an interruption. Returns false if a file was left as it is.
 */
export function rollback(
  dir: string,
  manifest: string,
  report: (line: string) => void,
  rename: Rename = renameSync,
): boolean | null {
  const entries = readManifest(manifest);
  if (entries.length === 0) return null;
  const noSymlinks = (rels: readonly string[]): void => {
    const links = findSymlinkedComponents(dir, rels);
    if (links.length > 0) throw new ManifestError(`symlinks in the way: ${links.join(', ')}`);
  };
  const touched = entries.flatMap((e) => (e.backup === null ? [e.path] : [e.path, e.backup]));
  noSymlinks([...touched, ASIDE_PATH]);
  for (const rel of new Set(touched)) {
    const stat = lstatOrNull(join(dir, rel));
    if (stat !== null && !stat.isFile()) throw new ManifestError(`${rel} is not a regular file`);
  }
  for (const { backup, sha256: logged } of entries) {
    if (backup === null || lstatOrNull(join(dir, backup)) === null) continue;
    if (sha256(readFileSync(join(dir, backup))) !== logged) {
      throw new ManifestError(`backup ${backup} has changed since init made it`);
    }
  }
  const { steps, lines, skipped } = plan(dir, entries);
  lines.forEach(report);

  mkdirSync(join(dir, ASIDE_PATH), { recursive: true });
  // A directory of its own, so a second rollback can never rename over what the first kept.
  const aside = relative(dir, mkdtempSync(join(dir, ASIDE_PATH, `${stamp()}-`)));
  for (const { index, path, backup } of steps) {
    // The index keeps two entries for one path from landing on the same name.
    const to = `${aside}/${path}.${index}`;
    noSymlinks(backup === null ? [path, to] : [path, backup, to]);
    mkdirSync(dirname(join(dir, to)), { recursive: true });
    if (backup === null) {
      rename(join(dir, path), join(dir, to));
      continue;
    }
    // Keep a copy, then swap in one rename, so the file is never missing.
    if (lstatOrNull(join(dir, path)) !== null) copyFileSync(join(dir, path), join(dir, to), constants.COPYFILE_EXCL);
    rename(join(dir, backup), join(dir, path));
  }
  rename(manifest, `${manifest}.${basename(aside)}`);
  report(`Files moved or replaced are kept in ${aside}/.`);
  return !skipped;
}
