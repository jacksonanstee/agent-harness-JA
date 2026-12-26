import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { GuardedReadError } from '../internal/guarded-read.js';
import { runDoctor } from './init-doctor.js';
import {
  appendManifest,
  findSymlinkedComponents,
  lstatOrNull,
  manifestFile,
  ManifestError,
  readManifest,
  rollback,
  sha256,
  stamp,
  type Rename,
} from './init-manifest.js';
import { INIT_FILES, INIT_TARGET_PATHS, type InitFile } from './init-templates.js';
import { sanitizeDiagnostic, USAGE } from './shared.js';

export interface InitArgs {
  command: 'init';
  dir: string;
  /** Absent is the plain scaffold, which never replaces a file. */
  mode?: 'check' | 'replace' | 'rollback';
}

export type InitParseResult =
  | { ok: true; value: InitArgs }
  | { ok: false; error: string };

export function parseInitArgs(argv: string[]): InitParseResult {
  // Hand-written on purpose, not a parser library: three exclusive mode flags
  // and one optional positional. Revisit at the other parsers' 10-flag rule.
  let dir: string | null = null;
  let mode: InitArgs['mode'];
  for (const arg of argv) {
    if (arg === '--check' || arg === '--replace' || arg === '--rollback') {
      if (mode !== undefined) {
        return { ok: false, error: `--check, --replace and --rollback are exclusive. ${USAGE}` };
      }
      mode = arg.slice(2) as InitArgs['mode'];
      continue;
    }
    // Any leading dash is a flag, so `-h` never becomes a folder; `./-h` still names one.
    if (arg.startsWith('-')) {
      return { ok: false, error: `Unknown flag '${arg}'. ${USAGE}` };
    }
    if (arg === '') {
      return { ok: false, error: `The folder name is empty. ${USAGE}` };
    }
    if (dir !== null) {
      return { ok: false, error: `Unexpected extra argument '${arg}'. ${USAGE}` };
    }
    dir = arg;
  }
  return { ok: true, value: { command: 'init', dir: dir ?? '.', ...(mode === undefined ? {} : { mode }) } };
}

/**
 * The command the printed next-steps must use. Pre-publish there is no bin on
 * PATH, so a hardcoded `agent-harness-ja` would be `command not found` on the
 * success path; render the actual script invocation relative to the scaffold
 * instead. A true bin-shim invocation (basename with no script extension)
 * keeps the short form.
 */
export function renderInvocation(cliPath: string | undefined, targetDir: string): string {
  if (cliPath === undefined) return 'agent-harness-ja';
  const name = basename(cliPath);
  if (!/\.(js|mjs|cjs)$/.test(name)) return 'agent-harness-ja';
  // Under npx the script lives in an ephemeral cache dir; a path into it is
  // not re-runnable, but `npx agent-harness-ja` re-resolves every time.
  if (resolve(cliPath).split(sep).includes('_npx')) return 'npx agent-harness-ja';
  const rel = relative(resolve(targetDir), resolve(cliPath));
  // A long `../../..` climb reads worse than the absolute path it encodes.
  const climbs = rel.split(sep).filter((part) => part === '..').length;
  if (rel === '' || climbs > 3) return `node ${resolve(cliPath)}`;
  return `node ${rel}`;
}

export interface InitStreams {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface InitOptions {
  /** Injected for tests; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Injected for tests; defaults to process.argv[1]. */
  cliPath?: string;
  /** The operator's home: user settings and init's log live under its `.harness/`. Defaults to `os.homedir()`. */
  userDir?: string;
  /** Injected for tests; defaults to process.versions.node. */
  nodeVersion?: string;
  /** Test seam: how `--rollback` moves a file. */
  rename?: Rename;
}

/** A path written, and where its old content went if it replaced one. */
interface Written {
  readonly path: string;
  readonly backup?: string;
}

function buildOutput(dir: string, invocation: string, keyIsSet: boolean, written: readonly Written[]): string {
  const label = dir.endsWith(sep) ? dir.slice(0, -sep.length) : dir;
  const tree = written
    .map(({ path, backup }) => `  ${path}${backup === undefined ? '' : ` (replaced; old copy: ${backup})`}`)
    .join('\n');
  const fresh = written.length === INIT_TARGET_PATHS.length && written.every(({ backup }) => backup === undefined);
  const head = fresh ? `Scaffolded ${label}/` : `Wrote ${written.length} file(s) in ${label}/`;
  const keyStep = keyIsSet
    ? '  2. ANTHROPIC_API_KEY is already set in this shell. Skip this step.'
    : '  2. export ANTHROPIC_API_KEY=sk-ant-...\n' +
      '     Get a key at https://console.anthropic.com/settings/keys';
  return (
    `${head}\n${tree}\n\nUndo what init wrote (from inside ${label}/): ${invocation} init --rollback\n\n` +
    `Next steps (run these from inside ${label}/):\n\n` +
    `  1. cd ${label}\n` +
    `${keyStep}\n` +
    `  3. ${invocation} run "Using only the getting-started skill, say which two tools this project's policy denies."\n` +
    `  4. ${invocation} eval .\n` +
    '     Expect: 1/1 pass, 1 turn, a few cents at most.\n\n' +
    'Trust note (R-10): hello-harness.oracle.mjs is in-process code the eval\n' +
    'CLI executes with no gate. Read it before running eval; README.md has\n' +
    'the full caveat.\n\n' +
    'Run telemetry lands in .harness/telemetry.db; eval scorecards in\n' +
    '.harness/eval/ (both gitignored).\n'
  );
}

/** A target that already exists, and whether it already holds the template's bytes. */
function compare(dir: string, file: InitFile): 'absent' | 'same' | 'differs' | 'not-a-file' {
  const path = join(dir, ...file.path.split('/'));
  const stat = lstatOrNull(path);
  if (stat === null) return 'absent';
  if (!stat.isFile()) return 'not-a-file';
  const want = Buffer.from(file.content);
  return stat.size === want.length && readFileSync(path).equals(want) ? 'same' : 'differs';
}

/** Copy the old file aside, then swap the new one in by rename; both steps are all-or-nothing. */
function replaceFile(dir: string, manifest: string, file: InitFile): string {
  const target = join(dir, ...file.path.split('/'));
  // A rename would replace an earlier backup of the same name, and with it the original: take the next free millisecond.
  let ms = Date.now();
  while (lstatOrNull(`${target}.bak-${stamp(ms)}`) !== null) ms += 1;
  const ts = stamp(ms);
  const backup = `${file.path}.bak-${ts}`;
  appendManifest(manifest, { action: 'replace', path: file.path, backup, sha256: sha256(readFileSync(target)) });
  const partial = `${target}.tmp-${ts}`;
  copyFileSync(target, partial, constants.COPYFILE_EXCL);
  renameSync(partial, join(dir, ...backup.split('/')));
  writeFileSync(partial, file.content, { flag: 'wx' });
  renameSync(partial, target);
  return backup;
}

/** Quoted for a POSIX shell when it needs to be, so a printed command can be pasted. */
const shellPath = (path: string): string => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`);

function runRollback(dir: string, userDir: string, streams: InitStreams, rename: Rename | undefined): number {
  const say = (line: string): void => streams.stdout(sanitizeDiagnostic(`${line}\n`));
  try {
    if (!existsSync(dir)) throw new ManifestError(`${dir} does not exist`);
    const manifest = manifestFile(userDir, dir);
    const clean = rollback(dir, manifest, say, rename);
    if (clean === null) say(`Nothing to roll back in ${dir} (no log at ${manifest}).`);
    else say(`${clean ? 'Rolled back.' : 'Rolled back, except the files left as they are above.'} Nothing was deleted.`);
    return 0;
  } catch (error: unknown) {
    if (!(error instanceof ManifestError || error instanceof GuardedReadError)) throw error;
    streams.stderr(sanitizeDiagnostic(`init: refusing to roll back: ${error.message}\n`));
    return 2;
  }
}

/**
 * Scaffolds the starter. Fail-closed: every target path is checked before
 * anything is written; a differing file (unless `--replace`, which backs it
 * up) or a symlinked path component refuses the
 * whole operation (exit 2, the repo-wide "refused, nothing produced" class)
 * with zero writes. An unexpected fs failure mid-write propagates to
 * main()'s catch-all (exit 1). All printed paths pass sanitizeDiagnostic (the success output echoes the dir inside a copy-pasteable command):
 * the dir name is operator-supplied and may carry terminal escapes.
 */
export function runInit(
  args: InitArgs,
  streams: InitStreams = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  options: InitOptions = {},
): number {
  const env = options.env ?? process.env;
  const cliPath = options.cliPath ?? process.argv[1];
  const dir = args.dir;
  const invocation = renderInvocation(cliPath, dir);
  const userDir = options.userDir ?? homedir();
  // An empty or relative HOME would resolve the log, and the user's settings, inside the project.
  if (!isAbsolute(userDir)) {
    streams.stderr(sanitizeDiagnostic(`init: the home folder (${JSON.stringify(userDir)}) is not an absolute path. Set HOME and run init again. Nothing was written.\n`));
    return 2;
  }

  if (args.mode === 'check') {
    return runDoctor(
      { dir, env, userDir, nodeVersion: options.nodeVersion ?? process.versions.node },
      (text) => streams.stdout(text),
    );
  }

  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    streams.stderr(sanitizeDiagnostic(`init: ${dir} exists and is not a directory.\n`));
    return 2;
  }

  if (args.mode === 'rollback') return runRollback(dir, userDir, streams, options.rename);

  // A pre-planted symlink on any target path would redirect the write outside
  // the scaffold (`existsSync` follows links, so a dangling one is invisible to
  // a collision check). The check-then-write race is not defended (ADR-0021).
  const symlinked = findSymlinkedComponents(dir, INIT_TARGET_PATHS);
  if (symlinked.length > 0) {
    streams.stderr(
      sanitizeDiagnostic(
        `init: refusing to write through symlinks in ${dir}:\n` +
          symlinked.map((rel) => `  ${rel}`).join('\n') +
          '\nNothing was written.\n',
      ),
    );
    return 2;
  }

  const states = INIT_FILES.map((file) => ({ file, state: compare(dir, file) }));
  const notFiles = states.some(({ state }) => state === 'not-a-file');
  const collisions = states
    .filter(({ state }) => state === 'not-a-file' || (state === 'differs' && args.mode !== 'replace'))
    .map(({ file, state }) => (state === 'not-a-file' ? `${file.path} (not a regular file)` : file.path));
  if (collisions.length > 0) {
    // These two are read where the operator stands, not from inside the scaffold.
    const here = renderInvocation(cliPath, '.');
    streams.stderr(
      sanitizeDiagnostic(
        `init: refusing to overwrite existing files in ${dir}:\n` +
          collisions.map((rel) => `  ${rel}`).join('\n') +
          '\nNothing was written. Scaffold into a fresh directory instead:\n' +
          `  ${here} init <new-dir>\n` +
          (notFiles
            ? 'or move what is not a regular file out of the way and run init again.\n'
            : `or replace them, keeping backups: ${here} init --replace ${shellPath(dir)}\n`),
      ),
    );
    return 2;
  }

  const pending = states.filter(({ state }) => state !== 'same');
  if (pending.length === 0) {
    streams.stdout(sanitizeDiagnostic(`Nothing to write: ${dir} already matches the starter.\n`));
    return 0;
  }
  mkdirSync(dir, { recursive: true });
  const manifest = manifestFile(userDir, dir);
  try {
    // Never append to a log that rollback would refuse.
    readManifest(manifest);
  } catch (error: unknown) {
    if (!(error instanceof ManifestError || error instanceof GuardedReadError)) throw error;
    streams.stderr(sanitizeDiagnostic(`init: ${error.message}\nNothing was written.\n`));
    return 2;
  }

  const written: Written[] = [];
  for (const { file, state } of pending) {
    const target = join(dir, ...file.path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    if (state === 'differs') {
      written.push({ path: file.path, backup: replaceFile(dir, manifest, file) });
    } else {
      appendManifest(manifest, { action: 'create', path: file.path, backup: null, sha256: null });
      writeFileSync(target, file.content, { flag: 'wx' });
      written.push({ path: file.path });
    }
  }

  streams.stdout(
    sanitizeDiagnostic(buildOutput(dir, invocation, Boolean(env.ANTHROPIC_API_KEY), written)),
  );
  return 0;
}
