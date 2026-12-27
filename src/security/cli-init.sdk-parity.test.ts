import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OFFERED_TOOLS } from '../internal/tool-targets.js';
import { BUNDLED_AGENT_NAMES, cliFrontmatterBlock } from './agent-definitions.js';
import { checkInit } from './init-check.js';

// ADR-0050: from SDK 0.3.357 the bundled CLI's code cannot be read out of its binary, so these checks ask the installed
// CLI itself. It runs alone, with a made-up key, an unreachable endpoint and its own empty home, so nothing is spent and
// no login is used. It shows what a plain headless session gets on this platform: a tool or agent behind a feature flag
// stays unseen here and is left to the run-time init check (ADR-0046) and the default deny (ADR-0045).
const CLI = join(process.cwd(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, 'claude');
const UNREACHABLE = 'http://127.0.0.1:1';
const CLI_DEADLINE_MS = 60_000;

/** Agent files as [name, text, the `model` the CLI must report, or 'absent' when it must not load the file]. */
const AGENT_FILES: readonly (readonly [string, string, string | null])[] = [
  ['plain', '---\nname: plain\ndescription: d\nmodel: m1\n---\nb\n', 'm1'],
  ['crlf', '---\r\nname: crlf\r\ndescription: d\r\nmodel: m1\r\n---\r\nb\r\n', 'm1'],
  ['bom', '\uFEFF---\nname: bom\ndescription: d\nmodel: m1\n---\nb\n', 'm1'],
  ['text-after-fence', '---\nname: text-after-fence\ndescription: d\nmodel: m1\n---body\n', 'm1'],
  ['first-dashes-close', '---\nname: first-dashes-close\ndescription: d\nx: 1---\nmodel: m1\n---\nb\n', null],
  ['key-case', '---\nname: key-case\ndescription: d\nModel: m1\nMODEL: m1\n---\nb\n', null],
  ['no-second-fence', '---\nname: no-second-fence\ndescription: d\nmodel: m1\n', 'absent'],
  ['blank-line-first', '\n---\nname: blank-line-first\ndescription: d\nmodel: m1\n---\nb\n', 'absent'],
];

interface CliReply {
  readonly agents: ReadonlyMap<string, string | null>;
  readonly init: { readonly tools: readonly string[]; readonly agents: readonly string[] };
}

/** The CLI asks the Keychain tool by name at every start: this one answers "not found" (44) and notes that it was asked. */
function writeStandInSecurity(root: string): void {
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'security'), `#!/bin/sh\n: > '${join(root, 'security-asked')}'\nexit 44\n`, { mode: 0o755 });
}

/** Starts the CLI, sends `initialize` and one prompt, and returns both replies; rejects when either is missing. */
function askCli(root: string, extraArgs: readonly string[]): Promise<CliReply> {
  const env = {
    PATH: `${join(root, 'bin')}${delimiter}${process.env['PATH'] ?? ''}`,
    HOME: join(root, 'home'),
    CLAUDE_CONFIG_DIR: join(root, 'config'),
    ANTHROPIC_BASE_URL: UNREACHABLE,
    ANTHROPIC_API_KEY: 'not-a-key',
    HTTPS_PROXY: UNREACHABLE,
    HTTP_PROXY: UNREACHABLE,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  };
  const flags = ['-p', '--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json', '--setting-sources', 'project'];
  return new Promise((resolve, reject) => {
    const child = spawn(CLI, [...flags, ...extraArgs], { cwd: join(root, 'project'), env, stdio: ['pipe', 'pipe', 'ignore'] });
    const deadline = setTimeout(() => child.kill('SIGKILL'), CLI_DEADLINE_MS);
    let agents: Map<string, string | null> | undefined;
    let buffered = '';
    child.once('error', reject);
    child.once('exit', () => {
      clearTimeout(deadline);
      reject(new Error('could not check: the CLI ended without an init message'));
    });
    child.stdout.on('data', (chunk: Buffer) => {
      const lines = (buffered + chunk.toString('utf8')).split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines.filter((text) => text.startsWith('{'))) {
        const message = JSON.parse(line) as {
          type: string;
          subtype?: string;
          tools?: string[];
          agents?: string[];
          response?: { response?: { agents?: { name: string; model?: string }[] } };
        };
        if (message.type === 'control_response') {
          agents = new Map((message.response?.response?.agents ?? []).map(({ name, model }) => [name, model ?? null]));
        } else if (message.subtype === 'init' && agents !== undefined && message.tools !== undefined && message.agents !== undefined) {
          resolve({ agents, init: { tools: message.tools, agents: message.agents } });
          child.kill('SIGKILL');
        }
      }
    });
    child.stdin.on('error', () => undefined); // the kill above can close the pipe first; the exit handler reports a real failure
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: '1', request: { subtype: 'initialize' } })}\n`);
    child.stdin.write(`${JSON.stringify({ type: 'user', session_id: '', message: { role: 'user', content: 'x' }, parent_tool_use_id: null })}\n`);
  });
}

describe('what the installed CLI loads and offers (ADR-0050)', () => {
  let root = '';
  let open: CliReply;
  let listed: CliReply;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-init-parity-')));
    const agentDir = join(root, 'project', '.claude', 'agents');
    for (const dir of [agentDir, join(root, 'home'), join(root, 'config')]) mkdirSync(dir, { recursive: true });
    writeStandInSecurity(root);
    for (const [name, text] of AGENT_FILES) writeFileSync(join(agentDir, `${name}.md`), text);
    open = await askCli(root, []);
    listed = await askCli(root, ['--tools', OFFERED_TOOLS.join(',')]);
  }, 2 * CLI_DEADLINE_MS);

  afterAll(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'darwin')('the CLI asks the stand-in, not the Keychain tool', () => {
    expect(existsSync(join(root, 'security-asked'))).toBe(true);
  });

  it('every tool a plain session offers has a ruling, and every agent is bundled or planted here', () => {
    const planted = AGENT_FILES.map(([name]) => name);
    expect(open.init.tools).toContain('Bash');
    expect(open.init.agents).toContain('general-purpose');
    expect(checkInit(open.init, new Set([...BUNDLED_AGENT_NAMES, ...planted]))).toMatchObject({ state: 'clean', unruledTools: [], unknownAgents: [] });
  });

  it('the tools list the harness passes still limits what the CLI offers (ADR-0047)', () => {
    // `Task` is the name init gives the Agent tool.
    const offered = new Set<string>([...OFFERED_TOOLS, 'Task']);
    expect(listed.init.tools).toContain('Bash');
    expect(listed.init.tools.filter((tool) => !offered.has(tool))).toEqual([]);
    expect(open.init.tools.filter((tool) => !offered.has(tool)).length, 'control: without the list more is offered').toBeGreaterThan(0);
  });

  it.each(AGENT_FILES)('the CLI and the scan read the same frontmatter: %s', (name, text, model) => {
    const block = cliFrontmatterBlock(text);
    if (model === 'absent') {
      expect(open.agents.has(name)).toBe(false);
      expect(block).toBeNull();
      return;
    }
    expect(open.agents.has(name)).toBe(true);
    expect(open.agents.get(name)).toBe(model);
    expect(/^model: m1\r?$/m.test(block ?? '')).toBe(model !== null);
  });
});
