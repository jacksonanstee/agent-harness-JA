import { basename, dirname, join } from 'node:path';
import { projectConfigDirs } from './agent-definitions.js';
import { attempt, isMissing, NODE_SNAPSHOT_IO, sha256, statKeyOf } from './settings-snapshot.js';
import type { SettingsChange, SettingsSnapshotIo, SnapshotStats } from './settings-snapshot.js';
import { readSettingsBytes } from './settings-env.js';
import type { SettingsEnvFilesInput, SettingsEnvSource } from './settings-env.js';

/**
 * The files besides settings that the bundled CLI loads and that can carry
 * code: skills, commands, agents, workflows and `.mcp.json` (issue #270). A snapshot of
 * them is compared during a run as the settings files are
 * (`settings-snapshot.ts`); which roots stop the run is the session's rule
 * (`src/session/settings-watch.ts`).
 *
 * OBSERVED (keyless probe, CLI 2.1.312, 23/12/2026): the CLI polls the skill
 * and command folders that existed when it started and loads a changed file
 * in the same run; an agent file, `.mcp.json`, and a root created during the
 * run are loaded by the next session only. No event is sent for a root that
 * was created during the run or for `.mcp.json`, so absent roots are listed.
 *
 * A root is compared by its FILES: relative name, link text and the hash of
 * the bytes, links followed. An empty folder loads nothing and is no change.
 * One root is one `SettingsChange`, so a folder with a thousand changed files
 * is one marker entry, which clears when all of it is back.
 */

/**
 * The folders under a CLI configuration directory that can carry code. The CLI
 * lists `output-styles`, `routines` and `rules` beside them (READ, 2.1.312),
 * and they are left out: an output style and a rule are prompt text, as
 * CLAUDE.md is, with no hooks, tools or inline shell, and nothing in this
 * version loads a file from `routines`.
 */
export const LOADED_DIRS = ['skills', 'commands', 'agents', 'workflows'] as const;

/**
 * Finder writes this file into any folder it shows. As a plain file it is not
 * a change: the CLI finds what it loads by other names (SKILL.md, *.md, *.js, a
 * plugin's own files), so it reads this one only if a file that is compared
 * names it. A folder or link of that name is a change, and so are `.git` and
 * `__pycache__`: the CLI loads an agent file from inside each (OBSERVED), and
 * Python runs what is in the second.
 */
const FINDER_FILE = '.DS_Store';

export interface LoadedRoot {
  readonly source: SettingsEnvSource;
  readonly path: string;
}

/** Every root for every source, whether it exists or not. Nested `<sub>/.claude/skills` and plugins are not listed (R-31). */
export function loadedRoots(input: Omit<SettingsEnvFilesInput, 'settingSources'>): LoadedRoot[] {
  const configured = input.env.CLAUDE_CONFIG_DIR;
  const configDir = configured !== undefined && configured !== '' ? configured : join(input.homeDir, '.claude');
  const under = (source: SettingsEnvSource, dir: string): LoadedRoot[] => LOADED_DIRS.map((name) => ({ source, path: join(dir, name) }));
  return [
    ...under('managed', join(input.managedDir, '.claude')),
    ...under('user', configDir),
    ...projectConfigDirs(input.cwd, input.homeDir).flatMap((dir) => [...under('project', dir), { source: 'project' as const, path: join(dirname(dir), '.mcp.json') }]),
  ];
}

export interface RootLimits {
  /** Files and folders under one root. */
  readonly maxEntries: number;
  /** Bytes in one root's files together. */
  readonly maxBytes: number;
  readonly maxDepth: number;
}
export const ROOT_LIMITS: RootLimits = Object.freeze({ maxEntries: 5000, maxBytes: 64 * 1024 * 1024, maxDepth: 16 });

interface RootEntry {
  /** The pre-filter: an entry whose stat fields are the ones last seen is not read again. */
  readonly statKey: string;
  readonly content: string;
}
interface RootState {
  readonly entries: ReadonlyMap<string, RootEntry>;
  /** The limit the root is past, in words; null when every entry was compared. */
  readonly over: string | null;
}

/** The root's files now. Never throws. */
function rootState(root: string, limits: RootLimits, io: SettingsSnapshotIo, last?: RootState): RootState {
  const entries = new Map<string, RootEntry>();
  const visited = new Set<string>();
  let seen = -1; // the root itself is not counted
  let bytes = 0;
  let over: string | null = null;

  const visit = (path: string, rel: string, depth: number): void => {
    if (over !== null) return;
    let link = '';
    let stats: SnapshotStats;
    try {
      stats = io.lstatSync(path);
      if (stats.isSymbolicLink()) {
        link = `link:${io.readlinkSync(path)}|`;
        entries.set(rel, { statKey: '', content: link }); // all there is to a dangling link or one to a folder; a link to a file is replaced below
        stats = io.statSync(path);
      }
    } catch (error: unknown) {
      if (!isMissing(error)) entries.set(rel, { statKey: '', content: `${link}unexaminable` });
      return;
    }
    seen += 1;
    if (seen > limits.maxEntries) {
      over = `it holds more than ${limits.maxEntries} files and folders`;
      return;
    }
    if (stats.isDirectory()) {
      if (depth > limits.maxDepth) {
        over = `its folders go deeper than ${limits.maxDepth} levels`;
        return;
      }
      const real = attempt(() => io.realpathSync(path)) ?? path;
      if (visited.has(real)) return; // a link loop, or a second link to one folder
      visited.add(real);
      const names = attempt(() => io.readdirSync(path));
      if (names === null) entries.set(rel, { statKey: '', content: `${link}unlistable` });
      for (const name of [...(names ?? [])].sort()) visit(join(path, name), rel === '' ? name : `${rel}/${name}`, depth + 1);
      return;
    }
    if (!stats.isFile()) {
      entries.set(rel, { statKey: '', content: `${link}other` });
      return;
    }
    if (link === '' && basename(rel) === FINDER_FILE) return;
    bytes += Number(stats.size);
    if (bytes > limits.maxBytes) {
      over = `its files hold more than ${limits.maxBytes} bytes`;
      return;
    }
    const statKey = `${link}${statKeyOf(stats)}`;
    const held = last?.entries.get(rel);
    if (held !== undefined && held.statKey === statKey) {
      entries.set(rel, held);
      return;
    }
    const read = readSettingsBytes(path, limits.maxBytes, io);
    entries.set(rel, { statKey, content: `${link}${typeof read === 'string' ? read : sha256(read)}` });
  };

  visit(root, '', 0);
  return { entries, over };
}

const fingerprintOf = (state: RootState): string =>
  state.over !== null ? `files|over:${state.over}` : `files|${sha256(JSON.stringify([...state.entries].map(([rel, entry]) => [rel, entry.content])))}`;

/** The root's present state in the marker's form: equal to an entry's `baseline` once every file is back. */
export function rootFingerprint(path: string, limits: RootLimits = ROOT_LIMITS, io: SettingsSnapshotIo = NODE_SNAPSHOT_IO): string {
  return fingerprintOf(rootState(path, limits, io));
}

const MAX_NAMED_FILES = 8;

/** The names that differ, sorted and capped, or null when nothing does. */
function changedNames(before: RootState, now: RootState): string[] | null {
  if (now.over !== null) return now.over === before.over ? null : [now.over];
  const names = [...new Set([...before.entries.keys(), ...now.entries.keys()])].filter((rel) => before.entries.get(rel)?.content !== now.entries.get(rel)?.content).sort();
  if (names.length === 0) return null;
  return names.length > MAX_NAMED_FILES ? [...names.slice(0, MAX_NAMED_FILES), `and ${names.length - MAX_NAMED_FILES} more`] : names;
}

export interface UnwatchableRoot extends LoadedRoot {
  readonly reason: string;
}
export interface RootsSnapshot {
  /** One change per root that differs from the start of the run. Walks every root. Never throws. */
  changes(): SettingsChange[];
  /** The roots that were past a limit at the start, so that a change in them could not be seen. */
  readonly unwatchable: readonly UnwatchableRoot[];
}

/** The state of `roots` now, to compare with later. */
export function takeRootsSnapshot(roots: readonly LoadedRoot[], options: { readonly limits?: RootLimits; readonly io?: SettingsSnapshotIo } = {}): RootsSnapshot {
  const limits = options.limits ?? ROOT_LIMITS;
  const io = options.io ?? NODE_SNAPSHOT_IO;
  const baseline = roots.map((root) => ({ root, state: rootState(root.path, limits, io) }));
  const last = new Map(baseline.map(({ root, state }) => [root.path, state]));
  return {
    unwatchable: baseline.flatMap(({ root, state }) => (state.over === null ? [] : [{ ...root, reason: state.over }])),
    changes: () =>
      baseline.flatMap(({ root, state: before }) => {
        const now = rootState(root.path, limits, io, last.get(root.path));
        last.set(root.path, now);
        const files = changedNames(before, now);
        return files === null ? [] : [{ ...root, kind: 'files' as const, files, fingerprint: fingerprintOf(now), baseline: fingerprintOf(before) }];
      }),
  };
}
