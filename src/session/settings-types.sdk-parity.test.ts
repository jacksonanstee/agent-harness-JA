import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildChildEnv, buildChildSettings } from '../internal/child-env.js';
import { type ClaudeFiles, claudeFilesDenyRules, operatorClaudeFiles } from '../security/index.js';
import { buildOsSandbox } from './os-sandbox.js';
import { settingsDropped } from './settings-dropped.js';
import type { QueryOptions, SdkMessage } from './types.js';

// ADR-0051: for one wrong type the CLI leaves out a whole settings object, and starts all the same. It says so in one message,
// whose tag no SDK type lists, and only to a child that the SDK's own variables name as the SDK's. So the installed SDK and CLI
// are asked, with the settings, the sandbox and the child environment the harness builds.
//
// Nothing is spent and no login is used: a made-up key, an endpoint nothing answers, an empty home, and a stand-in for the
// Keychain tool, which the CLI starts by name. The SDK runs in a process of its own: the unit suite may not load it (pin 30).
const ASK = `
  import { query } from '@anthropic-ai/claude-agent-sdk';
  const tell = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
  try {
    for await (const message of query(JSON.parse(process.argv[1]))) tell(message);
  } catch (error) {
    tell({ type: 'threw', message: String(error) });
  }
`;
const UNREACHABLE = 'http://127.0.0.1:1';
const CLI_DEADLINE_MS = 60_000;

let root = '';
let files: ClaudeFiles;
beforeAll(() => {
  // A short path: the CLI keeps sockets in its temporary folder.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-set-')));
  for (const dir of ['home', 'project', 'bin']) mkdirSync(join(root, dir));
  mkdirSync(join(root, 't'), { mode: 0o700 });
  writeFileSync(join(root, 'bin', 'security'), '#!/bin/sh\nexit 44\n', { mode: 0o755 });
  files = operatorClaudeFiles({ home: join(root, 'home'), cwd: root, own: 'config' });
});
afterAll(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true });
});

/** One prompt through the installed SDK and CLI: every message, and last what the stream threw. */
async function ask(options: Partial<Record<keyof QueryOptions, unknown>>): Promise<SdkMessage[]> {
  const inherited = {
    PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
    HOME: files.home,
    CLAUDE_CONFIG_DIR: files.own,
    TMPDIR: join(root, 't'),
    ANTHROPIC_BASE_URL: UNREACHABLE,
    ANTHROPIC_API_KEY: 'not-a-key',
    HTTPS_PROXY: UNREACHABLE,
    HTTP_PROXY: UNREACHABLE,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    // As when the harness is started from inside a Claude Code session. Handed on, it would silence the message.
    CLAUDE_CODE_ENTRYPOINT: 'cli',
  };
  const env = { ...buildChildEnv(inherited), CLAUDE_CODE_TMPDIR: inherited.TMPDIR, CLAUDE_CODE_MAX_RETRIES: '0' };
  const request = { prompt: 'x', options: { settingsDelivery: 'initialize', settingSources: [], cwd: join(root, 'project'), env, ...options } };
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', ASK, JSON.stringify(request)], {
    env: inherited,
    timeout: CLI_DEADLINE_MS,
    killSignal: 'SIGKILL',
  });
  return stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as SdkMessage);
}

const started = (messages: SdkMessage[]): boolean => messages.some((message) => 'subtype' in message && message.subtype === 'init');
const stops = (messages: SdkMessage[]): SdkMessage[] => messages.filter((message) => settingsDropped(message, { kill: () => 'killed' }, (text) => text) !== null);

describe('what the installed CLI does with the settings the harness gives it (ADR-0051)', () => {
  it('takes the deny rules and the forced variables whole', async () => {
    const messages = await ask({ settings: buildChildSettings(claudeFilesDenyRules(files)) });
    expect(started(messages)).toBe(true);
    expect(stops(messages)).toEqual([]);
  }, CLI_DEADLINE_MS);

  it('starts without them when one has a wrong type, and says so in the message that the session stops at', async () => {
    const messages = await ask({ settings: { ...buildChildSettings(), permissions: { deny: 'Read(//made/up/**)' } } });
    expect(started(messages)).toBe(true);
    expect(stops(messages)).toHaveLength(1);
  }, CLI_DEADLINE_MS);

  it.skipIf(process.platform !== 'darwin')('takes the sandbox with the same files closed', async () => {
    const messages = await ask({ settings: buildChildSettings(claudeFilesDenyRules(files)), ...buildOsSandbox({ denyWrite: [] }, files) });
    expect(started(messages)).toBe(true);
    expect(stops(messages)).toEqual([]);
  }, CLI_DEADLINE_MS);

  it.skipIf(process.platform !== 'darwin')('does not start when the sandbox has a wrong type', async () => {
    const { sandbox, managedSettings } = buildOsSandbox({ denyWrite: [] }, files);
    const messages = await ask({ settings: buildChildSettings(), sandbox: { ...sandbox, filesystem: { ...sandbox?.filesystem, deny: files.own } }, managedSettings });
    expect(started(messages)).toBe(false);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'result', is_error: true, startup_failure_reason: 'sandbox_required_unavailable' }));
  }, CLI_DEADLINE_MS);
});
