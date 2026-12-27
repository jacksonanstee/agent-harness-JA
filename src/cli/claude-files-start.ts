import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { childConfigDir } from '../internal/child-env.js';
import { operatorClaudeFiles, ownFolderRefusal, pathNames, realPath } from '../security/index.js';
import type { ClaudeFiles, SettingSource } from '../security/index.js';
import { blockedRunRefusal, toollessBlock, toollessCli } from '../session/blocked-spawn.js';
import type { SessionClaudeFiles, SpawnChildFn, ToollessCli } from '../session/index.js';
import { onHarnessEnd } from './interrupt.js';
import { sanitizeDiagnostic } from './shared.js';

// ADR-0051: what `run` and `eval` decide about the user's Claude files before the SDK is loaded.

export interface ClaudeFilesStartInput {
  /** Holds `CLAUDE_CONFIG_DIR` as the user set it. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly projectDir: string;
  readonly settingSources: readonly SettingSource[];
  readonly osSandbox: boolean;
  /** False with `--no-claude-files-block`. */
  readonly wantBlock: boolean;
  /** Whether a CLI runs beside the agent's: the judge's in `run`, the adversary's in `eval`. */
  readonly secondCli: boolean;
  readonly platform: NodeJS.Platform;
}

export interface ClaudeFilesStart {
  /** With the block and `secondCli`, `judge` too: a folder for that CLI. */
  readonly files: SessionClaudeFiles;
  /** With `files.judge`: how `eval` starts the adversary's CLI, in that folder and a block of its own. In `run` the session works it out from `files`. */
  readonly toollessCli?: (spawnChild: SpawnChildFn) => ToollessCli;
  /** `CLAUDE_CONFIG_DIR` for the child; undefined leaves the variable as it is. */
  readonly childConfigDir: string | undefined;
  /** Whether the CLI is started inside the macOS block. */
  readonly block: boolean;
  /** For stderr, when the command starts. */
  readonly lines: readonly string[];
}

const WITHOUT_BLOCK = '; use --no-claude-files-block to run without the block';
export const FOLDER_REPLACED_LINE = '[harness] CLAUDE_CONFIG_DIR: the agent gets ~/.harness/claude-config; the folder you named is closed to it';
export const BLOCK_LINE = "[harness] Claude files: closed to the agent's tools and to every program it starts (macOS)";
export const OS_SANDBOX_FILES_LINE = "[harness] Claude files: closed to the agent's tools and, by --os-sandbox, to its shell commands";
export const LINKS_CUT_LINE = '[harness] Claude files: too many files or links in them to follow every link; a place that one leads to may be open';
export const toolsOnlyLine = (reason: string): string => `[harness] Claude files: closed to the agent's tools; a script it runs can still reach them (${reason})`;

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Strictly below `parent`, letter by letter: a real path is spelt as on disk. */
const below = (path: string, parent: string): boolean => path !== parent && path.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** The folder the user asked for when it lies in `~/.harness`, by name and by real path; else `~/.harness/claude-config`. */
function ownConfigDir(home: string, asked: string | undefined): string {
  const harness = join(home, '.harness');
  const inHarness = (dir: string): boolean => below(dir, harness) && below(realPath(dir), realPath(harness));
  if (asked !== undefined && inHarness(asked)) return asked;
  const standard = join(harness, 'claude-config');
  if (!inHarness(standard)) throw new Error(`${standard} leads out of ~/.harness; remove that link, so that the agent gets a config folder of its own`);
  return standard;
}

/** Why a script the agent runs can still reach the files, or null. */
function noBlockReason({ wantBlock, settingSources, platform }: ClaudeFilesStartInput): string | null {
  if (!wantBlock) return '--no-claude-files-block';
  if (settingSources.includes('user')) return 'sdk.settingSources holds "user"';
  return platform === 'darwin' ? null : `no block on ${platform}`;
}

/** The closed folder the working folder is or lies in, by any of their names. */
function closedAround(projectDir: string, { folders, own }: ClaudeFiles): string | undefined {
  const places = pathNames(projectDir);
  return [...folders, own].find((dir) => pathNames(dir).some((name) => places.some((place) => place === name || below(place, name))));
}

/** A folder that stays is no reason to change how the command ended. */
function removeJudgeFolder({ judge }: SessionClaudeFiles): void {
  if (judge === undefined) return;
  try {
    rmSync(judge, { recursive: true, force: true, maxRetries: 3 });
  } catch (error: unknown) {
    process.stderr.write(`[harness] could not remove ${judge}: ${sanitizeDiagnostic(textOf(error))}\n`);
  }
}

/**
 * For the judge's CLI, in `eval` the adversary's, or why its block cannot hold. A program the agent runs can write `own`, and
 * that CLI would load an `env` block or a plug-in from there. So it gets a new folder (mkdtemp: mode 0700), on the list every
 * layer closes, and in `~/.harness`, where the block lets nobody make one; and a block of its own, tried here like the agent's.
 */
function judgeStart(main: Parameters<typeof toollessBlock>[0], platform: NodeJS.Platform): string | Pick<ClaudeFilesStart, 'files' | 'toollessCli'> {
  const { files } = main;
  const judge = mkdtempSync(join(files.home, '.harness', 'judge-config-'));
  const judged = { ...files, folders: [...files.folders, judge], judge };
  const input = toollessBlock(main, judge);
  const refusal = blockedRunRefusal(input, platform);
  if (refusal === null) return { files: judged, toollessCli: (spawnChild) => toollessCli(spawnChild, input) };
  removeJudgeFolder(judged);
  return refusal;
}

/** What a start in the block needs, or why the block cannot hold. */
function blockStart(main: Parameters<typeof toollessBlock>[0], { secondCli, platform }: ClaudeFilesStartInput): string | Pick<ClaudeFilesStart, 'files' | 'toollessCli'> {
  const refusal = blockedRunRefusal(main, platform);
  if (refusal !== null) return refusal;
  if (!secondCli) return { files: main.files };
  try {
    return judgeStart(main, platform);
  } catch (error: unknown) {
    return textOf(error);
  }
}

function decide(input: ClaudeFilesStartInput): string | ClaudeFilesStart {
  const { env, home, projectDir, settingSources, osSandbox, platform } = input;
  const named = childConfigDir(env, platform) || undefined; // the CLI reads '' as unset
  const asked = named === undefined ? undefined : resolve(projectDir, named);
  // The user source is the user's own folder, so the variable stays as it is.
  const user = settingSources.includes('user');
  const files = operatorClaudeFiles({ home, cwd: projectDir, named, own: user ? named : ownConfigDir(home, asked) });

  const closed = closedAround(projectDir, files);
  if (closed !== undefined) {
    const unset = closed === asked && closed !== join(home, '.claude') ? ', or unset CLAUDE_CONFIG_DIR' : '';
    return `the working folder lies in ${closed}, which is closed to the agent; start the harness in the folder of your project${unset}`;
  }

  const reason = noBlockReason(input);
  const block = !osSandbox && reason === null;
  const main = { files, projectDir };
  // The folder comes first, and without the flag's name: what is wrong with it has another cure, or is as wrong without the block.
  const unusable = block ? ownFolderRefusal(main) : null;
  if (unusable !== null) return unusable;
  // Made here: inside the block the CLI may not make `~/.harness` itself.
  if (!user) mkdirSync(files.own, { recursive: true, mode: 0o700 });

  const judged = block ? blockStart(main, input) : { files };
  if (typeof judged === 'string') return `${judged}${WITHOUT_BLOCK}`;
  const replaced = !user && asked !== undefined && asked !== files.own;
  const line = osSandbox ? OS_SANDBOX_FILES_LINE : reason === null ? BLOCK_LINE : toolsOnlyLine(reason);
  return { ...judged, childConfigDir: user ? named : files.own, block, lines: [...(replaced ? [FOLDER_REPLACED_LINE] : []), line, ...(files.linksCut === true ? [LINKS_CUT_LINE] : [])] };
}

/** What to start with, or why not to. Looks at the disk, starts each block once to try it, and makes the child's folder; with a second CLI in the block also `files.judge`, which the caller removes. */
export function claudeFilesStart(input: ClaudeFilesStartInput): string | ClaudeFilesStart {
  try {
    return decide(input);
  } catch (error: unknown) {
    return textOf(error);
  }
}

/**
 * Runs the rest of a command with `CLAUDE_CONFIG_DIR` set to the child's folder, or refuses it. Everything that needs that
 * folder reads the variable from `process.env`, so it is set for them all at once, and put back on every way out.
 */
export async function withClaudeFiles(
  flags: { readonly osSandbox?: true; readonly noClaudeFilesBlock?: true },
  about: Pick<ClaudeFilesStartInput, 'settingSources' | 'home' | 'secondCli'>,
  command: (start: ClaudeFilesStart) => Promise<number>,
): Promise<number> {
  const { osSandbox = false, noClaudeFilesBlock = false } = flags;
  const start = claudeFilesStart({ ...about, env: process.env, projectDir: process.cwd(), osSandbox, wantBlock: !noClaudeFilesBlock, platform: process.platform });
  if (typeof start === 'string') {
    process.stderr.write(`refusing to run: ${sanitizeDiagnostic(start)}\n`);
    return 2;
  }
  for (const line of start.lines) process.stderr.write(`${line}\n`);
  const before = process.env.CLAUDE_CONFIG_DIR;
  // A signal ends the process without the `finally` below.
  const release = start.files.judge === undefined ? () => undefined : onHarnessEnd(() => removeJudgeFolder(start.files));
  try {
    if (start.childConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = start.childConfigDir;
    return await command(start);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    release();
    removeJudgeFolder(start.files);
  }
}
