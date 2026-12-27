import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildChildSettings, buildToollessChildEnv } from '../internal/child-env.js';
import { osSandboxRefusal, SANDBOX_EXEC } from '../internal/os-sandbox.js';
import { claudeFilesBlockArgs, type ClaudeFilesBlockInput } from '../security/claude-files-block.js';
import { toollessBlock, toollessCli } from './blocked-spawn.js';
import { spawnChildProcess } from './child-process.js';

// ADR-0051: the block of the judge's CLI and the eval adversary's, started for real on made-up folders. In a file of its own:
// blocked-spawn.test.ts has a stand-in for `sandbox-exec`.
const CLI = join(process.cwd(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, 'claude');
const CLI_DEADLINE_MS = 60_000;

let home: string;
let claude: string;
let own: string;
let dir: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'cf-tool-less-')));
  [claude, own, dir] = [join(home, '.claude'), join(home, '.harness', 'claude-config'), join(home, '.harness', 'judge-config-1')];
  for (const made of [claude, own, dir]) mkdirSync(made, { recursive: true });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Without the closed temporary folders: this repository, and the made-up folders, can lie in one. */
const block = (): ClaudeFilesBlockInput => toollessBlock({ files: { home, folders: [claude, dir], own }, projectDir: process.cwd(), tmpDirs: [] }, dir);

describe.skipIf(process.platform !== 'darwin' || osSandboxRefusal('darwin') !== null)('the real block of a CLI without tools', () => {
  it("refuses reads and writes in the agent's folder and in ~/.claude, and allows them in its own", () => {
    for (const folder of [claude, own, dir]) writeFileSync(join(folder, 'made-up'), 'made-up\n');
    const ran = (command: string, folder: string): [number | null, string] => {
      const { status, stderr } = spawnSync(SANDBOX_EXEC, [...claudeFilesBlockArgs(block()), command, join(folder, 'made-up')], { encoding: 'utf8', cwd: dir, env: { LC_ALL: 'C' }, timeout: 10_000 });
      return [status, stderr];
    };
    for (const command of ['/bin/cat', '/usr/bin/touch']) {
      expect(ran(command, dir)).toEqual([0, '']);
      for (const closed of [own, claude]) expect(ran(command, closed)).toEqual([1, expect.stringContaining('Operation not permitted')]);
    }
  });

  // A CLI that could not work in there would show as failed judge calls only, and those refuse nothing. Keyless: a made-up key,
  // and a loopback endpoint that never answers.
  it('lets the installed CLI work: it asks the model, and keeps its files in its own folder', async () => {
    const model = createServer().listen(0, '127.0.0.1');
    await once(model, 'listening');
    const cli = toollessCli(spawnChildProcess, block());
    const shell = {
      HOME: home,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
      ANTHROPIC_API_KEY: 'not-a-key',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    // The shell's PATH in place of the system's: a stand-in for `security` early on it is the one started.
    const env = { ...buildToollessChildEnv(shell, cli.dir), PATH: process.env['PATH'] };
    const args = ['-p', '--setting-sources=', '--settings', JSON.stringify(buildChildSettings()), 'x'];
    const child = cli.spawn({ command: CLI, args, cwd: cli.dir, env, signal: AbortSignal.timeout(CLI_DEADLINE_MS) });
    const ended = new Promise<string>((resolve) => {
      child.once('exit', (code) => resolve(`the CLI ended first, with ${code}`));
      child.once('error', (error) => resolve(`the CLI did not start, or not in time: ${error.message}`));
    });
    child.stdin.end();
    try {
      expect(await Promise.race([once(model, 'request').then(() => 'asked'), ended])).toBe('asked');
      expect([existsSync(join(dir, '.claude.json')), readdirSync(own)]).toEqual([true, []]);
    } finally {
      child.kill('SIGKILL');
      await ended;
      model.closeAllConnections();
      model.close();
    }
  }, 2 * CLI_DEADLINE_MS);
});
