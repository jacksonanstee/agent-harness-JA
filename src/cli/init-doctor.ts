/**
 * `init --check` (#193): independent, read-only checks of whether this
 * environment can run the harness. It writes nothing. A check that could not
 * run is `notrun`, never `ok`. It does not run the agent-definition or
 * settings-env scans that `run` also does, and GREEN does not claim them.
 */
import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { GuardedReadError, refuseSymlink } from '../internal/guarded-read.js';
import { readSettingsFile, type ReadFile } from '../internal/settings.js';
import { redact } from '../security/index.js';
import { load } from '../skills/index.js';
import { DEFAULT_DB_PATH, openTelemetryDatabase } from '../telemetry/index.js';
import { findSymlinkedComponents } from './init-manifest.js';
import { composeSecurity, sanitizeDiagnostic, SettingsLoadError } from './shared.js';

export const MIN_NODE_VERSION = '20.10.0';

export type CheckState = 'ok' | 'todo' | 'bad' | 'notrun';

export interface Check {
  readonly state: CheckState;
  readonly code: string;
  /** The command or file looked at. */
  readonly inspected: string;
  readonly detail: string;
}

export interface DoctorDeps {
  readonly dir: string;
  readonly userDir: string;
  readonly env: Record<string, string | undefined>;
  readonly nodeVersion: string;
  readonly readFile?: ReadFile;
}

type Outcome = readonly [CheckState, string];

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function guard(code: string, inspected: string, body: () => Outcome): Check {
  try {
    const [state, detail] = body();
    return { code, inspected, state, detail };
  } catch (error: unknown) {
    return { code, inspected, state: 'notrun', detail: `could not check: ${message(error)}` };
  }
}

function atLeast(version: string, floor: string): boolean {
  const have = version.split('.').map(Number);
  const need = floor.split('.').map(Number);
  for (const [i, min] of need.entries()) {
    const part = have[i];
    if (part === undefined || !Number.isInteger(part)) throw new Error(`unreadable version '${version}'`);
    if (part !== min) return part > min;
  }
  return true;
}

/** `run` composes both layers; `only` reads one of them and leaves the other absent. */
function security(deps: DoctorDeps, only?: string) {
  const read = deps.readFile ?? readSettingsFile;
  return composeSecurity({
    userDir: deps.userDir,
    projectDir: resolve(deps.dir),
    readFile: (path) => {
      if (only !== undefined && path !== only) throw Object.assign(new Error('layer skipped'), { code: 'ENOENT' });
      return read(path);
    },
  });
}

function needsProject(deps: DoctorDeps): void {
  if (!statSync(deps.dir).isDirectory()) throw new Error(`${deps.dir} is not a directory`);
}

function statOrNull(path: string) {
  try {
    return statSync(path);
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function settingsLayer(deps: DoctorDeps, path: string): Outcome {
  try {
    security(deps, path);
  } catch (error: unknown) {
    if (error instanceof SettingsLoadError) return ['bad', error.message];
    throw error;
  }
  return ['ok', statOrNull(path) === null ? 'absent (optional)' : 'parses, no duplicate keys'];
}

const STRICTNESS = { allow: 0, ask: 1, deny: 2 } as const;
const ALL = /^[*/]*\*$/;

/** The ways the project layer, which a clone ships, widens what the operator allows. */
function loosened(deps: DoctorDeps, rules: ReturnType<typeof security>['permissions']['rules']): string[] {
  const at = (dir: string) => security(deps, join(dir, '.harness', 'settings.json')).permissions.defaultDecision;
  const user = at(deps.userDir) ?? 'allow';
  const project = at(resolve(deps.dir));
  const allows = (rules ?? []).filter((rule) => rule.layer === 'project' && rule.decision === 'allow');
  const found: string[] = [];
  if (project === 'allow') found.push('the project sets the default to allow');
  else if (project !== undefined && STRICTNESS[project] < STRICTNESS[user]) {
    found.push(`the project loosens your default ${user} to ${project}`);
  }
  if (allows.length > 0 && user !== 'allow') found.push(`${allows.length} project allow rule(s) pass your default ${user}`);
  if (allows.some((rule) => rule.tool.includes('*') || (rule.match !== undefined && ALL.test(rule.match)))) {
    found.push('the project has a wildcard allow');
  }
  return found;
}

function posture(deps: DoctorDeps): Outcome {
  needsProject(deps);
  const { permissions, sandbox, sdk, budget, warnings } = security(deps);
  const list = (entries: readonly string[] | undefined): string => (entries === undefined ? 'no allowlist' : `${entries.length} allowed`);
  const detail = [
    `${permissions.rules?.length ?? 0} permission rule(s), default ${permissions.defaultDecision ?? 'unset'}`,
    `sandbox commands: ${list(sandbox.commands?.allow)}, paths: ${list(sandbox.paths?.allow)}`,
    sdk.settingSources.length === 0 ? 'inherits no Claude Code settings' : `inherits ${sdk.settingSources.join(', ')} settings`,
    `${sdk.allowedMcpServers.length} MCP server(s) allowed`,
    budget.maxUsd === null ? 'default budget' : `budget $${budget.maxUsd}`,
    ...warnings.map((w) => `warning: ${w}`),
  ];
  const widened = loosened(deps, permissions.rules);
  return widened.length === 0 ? ['ok', detail.join('; ')] : ['todo', [...widened, ...detail].join('; ')];
}

function refusedAccess(path: string, mode: number): Outcome | null {
  try {
    accessSync(path, mode);
    return null;
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return ['bad', `${path} is not writable (${code})`];
    throw error;
  }
}

/** The 16-byte header of an existing database. Opening it with SQLite would create -wal and -shm files. */
function hasSqliteHeader(path: string): boolean {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(16);
    const read = readSync(fd, header, 0, 16, 0);
    return read === 0 || header.toString('latin1') === 'SQLite format 3\0';
  } finally {
    closeSync(fd);
  }
}

function telemetryDb(deps: DoctorDeps, path: string): Outcome {
  needsProject(deps);
  try {
    openTelemetryDatabase({ path: ':memory:' }).close();
  } catch (error: unknown) {
    return ['bad', `SQLite does not load: ${message(error)}`];
  }
  // run opens the path with no symlink check, so a link would be written through.
  const links = findSymlinkedComponents(deps.dir, [DEFAULT_DB_PATH.replace(/^\.\//, '')]).filter((rel) => rel !== '.');
  if (links.length > 0) return ['bad', `symlink at ${links.join(', ')}`];
  const stat = statOrNull(path);
  if (stat !== null) {
    if (!stat.isFile()) return ['bad', 'not a regular file'];
    const refused =
      refusedAccess(path, constants.R_OK | constants.W_OK) ?? refusedAccess(dirname(path), constants.W_OK | constants.X_OK);
    if (refused !== null) return refused;
    // SQLite writes its sidecars too, when they exist.
    for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
      const sidecarRefused = statOrNull(sidecar) === null ? null : refusedAccess(sidecar, constants.R_OK | constants.W_OK);
      if (sidecarRefused !== null) return sidecarRefused;
    }
    return hasSqliteHeader(path)
      ? ['ok', 'writable (permissions and header only)']
      : ['bad', 'exists but is not an SQLite database'];
  }
  // Absent: `run` creates it, so the nearest existing ancestor must take it. Nothing is created to find out.
  let ancestor = dirname(path);
  let found = statOrNull(ancestor);
  while (found === null && dirname(ancestor) !== ancestor) {
    ancestor = dirname(ancestor);
    found = statOrNull(ancestor);
  }
  if (found === null || !found.isDirectory()) return ['bad', `${ancestor} is not a directory`];
  return refusedAccess(ancestor, constants.W_OK | constants.X_OK) ?? ['ok', `absent; ${ancestor} is writable`];
}

function skills(deps: DoctorDeps, path: string): Outcome {
  needsProject(deps);
  try {
    refuseSymlink(path, 'skills directory');
  } catch (error: unknown) {
    if (error instanceof GuardedReadError && error.refusal === 'symlink') return ['bad', `${error.message}; run refuses it`];
    throw error;
  }
  if (statOrNull(path) === null) return ['todo', 'no skills directory'];
  const result = load(path);
  // Only the file and the kind: a parser message can quote the file's text.
  const errors = result.errors.map((e) => `${e.file} (${e.kind})`);
  if (errors.length > 0) return ['bad', `${result.skills.length} loaded, ${errors.length} dropped: ${errors.slice(0, 5).join(', ')}`];
  return ['ok', `${result.skills.length} skill(s) loaded`];
}

export function runChecks(deps: DoctorDeps): Check[] {
  const userPath = join(deps.userDir, '.harness', 'settings.json');
  const projectPath = join(resolve(deps.dir), '.harness', 'settings.json');
  const dbPath = join(resolve(deps.dir), DEFAULT_DB_PATH);
  const skillsPath = join(resolve(deps.dir), 'skills');
  return [
    guard('NODE_VERSION', 'process.versions.node', () => [
      atLeast(deps.nodeVersion, MIN_NODE_VERSION) ? 'ok' : 'bad',
      `${deps.nodeVersion} (needs >=${MIN_NODE_VERSION})`,
    ]),
    guard('API_KEY', 'env ANTHROPIC_API_KEY', () =>
      deps.env.ANTHROPIC_API_KEY?.trim() ? ['ok', 'set (not validated)'] : ['todo', 'not set or blank; run and eval need it'],
    ),
    guard('SETTINGS_USER', userPath, () => settingsLayer(deps, userPath)),
    guard('SETTINGS_PROJECT', projectPath, () => {
      needsProject(deps);
      return settingsLayer(deps, projectPath);
    }),
    guard('POSTURE', 'both settings files, merged as run does', () => posture(deps)),
    guard('TELEMETRY_DB', dbPath, () => telemetryDb(deps, dbPath)),
    guard('SKILLS', skillsPath, () => skills(deps, skillsPath)),
  ];
}

/** Window below which a shared substring is chance, not a piece of the key. */
const KEY_PART = 8;

/** No line may carry the key or a piece of it, whatever file or error it came from. */
function withoutKey(line: string, key: string | undefined): string {
  const safe = redact(line).redacted;
  // A blank or stub value would match any line and blank the whole report.
  if (!key?.trim()) return safe;
  for (let i = 0; i + KEY_PART <= key.length; i += 1) {
    if (safe.includes(key.slice(i, i + KEY_PART))) return '(withheld: it contains part of ANTHROPIC_API_KEY)';
  }
  return safe;
}

/** Prints one line per check and the GREEN / TODO n line. Exit 1 if any check is bad. */
export function runDoctor(deps: DoctorDeps, write: (text: string) => void): number {
  const checks = runChecks(deps);
  for (const check of checks) {
    // One check per line: a path or message must not forge a second one. Cleaned
    // BEFORE the key check, which invisible characters would otherwise slip past.
    const line = sanitizeDiagnostic(`${check.inspected}: ${check.detail}`).replace(/\s*[\r\n]+\s*/g, ' ');
    write(`${check.state.padEnd(6)} ${check.code.padEnd(16)} ${withoutKey(line, deps.env.ANTHROPIC_API_KEY)}\n`);
  }
  const open = checks.filter((check) => check.state !== 'ok').length;
  write(open === 0 ? 'GREEN\n' : `TODO ${open}\n`);
  return checks.some((check) => check.state === 'bad') ? 1 : 0;
}
