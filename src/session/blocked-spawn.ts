import { lstatSync, mkdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

import { SANDBOX_EXEC } from '../internal/os-sandbox.js';
import { amongSessionFiles, claudeFilesBlockArgs, type ClaudeFilesBlockInput, claudeFilesBlockRefusal, openPathEntries } from '../security/claude-files-block.js';
import { realPath } from '../security/index.js';
import { describeError } from './describe-error.js';
import type { SdkSpawnOptions, SessionClaudeFiles, SessionConfig, SpawnChildFn, ToollessCli } from './types.js';

/** Thrown by createSession when the block (ADR-0051) was asked for and cannot hold. Nothing was started. */
export class ClaudeFilesBlockRefused extends Error {
  constructor(refusal: string) {
    super(refusal);
    this.name = 'ClaudeFilesBlockRefused';
  }
}

const isPath = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value);

/**
 * A caller's own list of the user's Claude files (ADR-0051), copied. Each path is written the plain way: the CLI accepts a
 * deny rule with `..` in it, and that rule protects nothing.
 */
export function checkedClaudeFiles(given: unknown): SessionClaudeFiles | undefined {
  if (given === undefined) return undefined;
  const { home, folders, own, judge } = (given ?? {}) as Record<string, unknown>;
  if (!isPath(home) || !isPath(own) || !Array.isArray(folders) || !folders.every(isPath)) {
    throw new TypeError('SessionConfig.claudeFiles must hold absolute paths: home, own, and an array of folders');
  }
  const files = { home: resolve(home), folders: folders.map((dir) => resolve(dir)), own: resolve(own) };
  if (judge === undefined) return files;
  if (!isPath(judge) || !files.folders.includes(resolve(judge))) throw new TypeError('SessionConfig.claudeFiles.judge must be one of its folders: those are closed to the agent');
  return { ...files, judge: resolve(judge) };
}

/**
 * The child's temporary folder. In the block the CLI ends at once without one: its usual place is where the user's other
 * sessions keep theirs, which the block closes. One for all runs of this user, and a short path: the CLI's sockets lie in it.
 */
export function childTmpDir(uid: number, base: string = realPath('/tmp')): string {
  const dir = `${base}/agent-harness-${uid}`;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // Any user of this computer may have put something there first.
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`${dir} must be a folder of yours with mode 0700; remove it and run again`);
  }
  return dir;
}

/**
 * The open exception to "every variable of a child comes from `buildChildEnv`": that strips CLAUDE_CODE_TMPDIR, and only a
 * child in the block needs one. Never set in `process.env`: the block reads it there as the user's own folder, and closes it.
 */
function blockedEnv(env: SdkSpawnOptions['env'], { files, tmpDirs }: ClaudeFilesBlockInput, ownTmp?: string): SdkSpawnOptions['env'] {
  const tmp = ownTmp ?? childTmpDir(userInfo().uid);
  const moved = ownTmp !== undefined || (env.TMPDIR !== undefined && amongSessionFiles(env.TMPDIR, tmpDirs));
  return {
    ...env,
    ...(env.PATH === undefined ? {} : { PATH: openPathEntries(files, env.PATH) }),
    ...(moved ? { TMPDIR: tmp } : {}),
    CLAUDE_CODE_TMPDIR: tmp,
  };
}

/**
 * `spawnChild` with the block (ADR-0051) around what it starts. Throws, and starts nothing, for a child that would use another
 * config folder than the one the block leaves open. `ownTmp` is its temporary folder in place of the one all runs share.
 */
export function blockedSpawn(spawnChild: SpawnChildFn, input: ClaudeFilesBlockInput, ownTmp?: string): SpawnChildFn {
  return (options) => {
    const named = options.env.CLAUDE_CONFIG_DIR ?? '';
    if (named === '' || realPath(resolve(options.cwd ?? process.cwd(), named)) !== realPath(input.files.own)) {
      throw new Error("CLAUDE_CONFIG_DIR must name the child's own config folder (claudeFiles.own), the one the block around the CLI leaves open; the CLI was not started");
    }
    return spawnChild({
      ...options,
      command: SANDBOX_EXEC,
      args: [...claudeFilesBlockArgs(input), options.command, ...options.args],
      env: blockedEnv(options.env, input, ownTmp),
    });
  };
}

/**
 * The block of a CLI without tools, the judge's or the eval adversary's, made from the agent's: `dir`, closed to the agent, is
 * its own folder, and the one the agent can write is closed to it.
 */
export function toollessBlock(input: ClaudeFilesBlockInput, dir: string): ClaudeFilesBlockInput {
  const { files } = input;
  return { ...input, files: { ...files, folders: [...files.folders.filter((folder) => folder !== dir), files.own], own: dir } };
}

/** How that CLI is started in its block, which `blockedRunRefusal` must have found to hold. The agent can write the shared temporary folder, so its own folder is that too. */
export function toollessCli(spawnChild: SpawnChildFn, input: ClaudeFilesBlockInput): ToollessCli {
  const { own } = input.files;
  return { dir: own, spawn: blockedSpawn(spawnChild, input, own) };
}

/** Why a run cannot start in the block, or null. Starts the block once to see that it holds, and makes the child's temporary folder and its config folder. A command asks this before it loads the SDK. */
export function blockedRunRefusal(input: ClaudeFilesBlockInput, platform: NodeJS.Platform = process.platform): string | null {
  const refusal = claudeFilesBlockRefusal(input, platform);
  if (refusal !== null) return refusal;
  try {
    childTmpDir(userInfo().uid);
    mkdirSync(input.files.own, { recursive: true, mode: 0o700 }); // in the block the CLI cannot
    return null;
  } catch (error: unknown) {
    return describeError(error);
  }
}

/** Why a session cannot have the block, or null: first what it does not go with, then `blockedRunRefusal`. */
export function blockedSessionRefusal({ osSandbox, settingSources }: SessionConfig, input: ClaudeFilesBlockInput): string | null {
  if (osSandbox !== undefined) return 'SessionConfig.claudeFilesBlock does not go with osSandbox: macOS starts no sandbox inside another';
  if (Array.isArray(settingSources) && settingSources.includes('user')) return "SessionConfig.claudeFilesBlock does not go with 'user' in settingSources: the block closes the folder those settings lie in";
  return blockedRunRefusal(input);
}
