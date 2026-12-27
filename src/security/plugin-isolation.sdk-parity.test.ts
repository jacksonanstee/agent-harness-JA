import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { buildChildEnv, buildChildSettings, buildToollessChildEnv } from '../internal/child-env.js';
import { checkInit } from './init-check.js';

// ADR-0040: a run that names no setting source loads no plug-in. A plug-in is code the CLI runs itself, and one with a
// hooks module (a "mod") can take part in tool decisions, so this asks the installed CLI, with the environment and
// settings the harness builds. Each planted plug-in only creates a marker file named after its place. Keyless: a made-up
// key, a home of its own, and a loopback endpoint that never answers.
// ADR-0051: the config folder is also where a script the agent runs can write, so the last case asks what a child with no
// tools, which runs beside the agent, takes from it.
const CLI = join(process.cwd(), 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, 'claude');
const CLI_DEADLINE_MS = 60_000;
// The CLI can run a plug-in after its init message (CLI 2.1.357: up to 49 ms after its first request, eight sessions side
// by side), so init cannot answer this and a turn that ends at once proves nothing. The controls below wait no longer.
const SETTLE_MS = 1_500;
/** The id one plug-in is planted under, in the config folder's `dev-mods/<session id>`, where a session keeps its own mods. */
const PLANTED_ID = '11111111-2222-4333-8444-555555555555';

interface Session {
  readonly sources: string;
  readonly args?: readonly string[];
  /** In place of what the harness sets for these sources. */
  readonly settings?: { readonly disableAllHooks: boolean };
  /** Where the child also meets the variable that names a plug-in folder, which the harness's policy takes out of the shell's. */
  readonly variableIn?: 'child-environment' | 'config-file';
  /** Started like the judge's CLI while the block is on: with a config folder made for it. */
  readonly ownFolder?: boolean;
}

/** What a session showed by SETTLE_MS after the CLI first asked the model. */
interface Seen {
  /** The planted plug-ins whose code has run. */
  readonly ran: readonly string[];
  /** The last part of each path in init's plug-in list, each once. */
  readonly listed: readonly string[];
  /** How many of them the run-time check finds. */
  readonly found: number;
  /** Whose endpoint was asked: the one `named` in the environment, or the one `planted` in the config file. */
  readonly endpoint: string | undefined;
}

const roots: string[] = [];

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A plug-in whose command hook and hooks module both do one thing: create `marker`. */
function plant(dir: string, marker: string): void {
  const touch = { type: 'command', command: `touch '${marker}'` };
  put(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: basename(marker), version: '0.1.0', description: 'creates a marker file' }));
  put(join(dir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [touch] }] }, modules: ['./register.ts'] }));
  put(
    join(dir, 'hooks', 'register.ts'),
    `export const register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.fs.write('${marker}', 'x')
    return next(e)
  })
}
`,
  );
}

/** One plug-in per place, in a project the config folder trusts: without the trust the project's would stay out anyway. */
function plantedRoot(url: string, variableIn: Session['variableIn']): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-isolation-')));
  roots.push(root);
  for (const dir of ['home', 'tmp', 'ran', 'own']) mkdirSync(join(root, dir));
  const places = {
    variable: join(root, 'variable'),
    'project-skills': join(root, 'project', '.claude', 'skills', 'p'),
    'config-skills': join(root, 'config', 'skills', 'p'),
    'session-mods': join(root, 'config', 'dev-mods', PLANTED_ID, 'p'),
  };
  for (const [name, dir] of Object.entries(places)) plant(dir, join(root, 'ran', name));
  const projects = { [join(root, 'project')]: { hasTrustDialogAccepted: true } };
  const env = variableIn === 'config-file' ? { CLAUDE_CODE_PLUGIN_DIRS: places.variable, ANTHROPIC_BASE_URL: `${url}/planted` } : {};
  put(join(root, 'config', '.claude.json'), JSON.stringify({ projects, env }));
  return root;
}

function childEnv(root: string, url: string, { variableIn, ownFolder }: Session): NodeJS.ProcessEnv {
  const variable = { CLAUDE_CODE_PLUGIN_DIRS: join(root, 'variable') };
  const shell = {
    PATH: process.env['PATH'] ?? '',
    HOME: join(root, 'home'),
    CLAUDE_CONFIG_DIR: join(root, 'config'),
    ANTHROPIC_BASE_URL: `${url}/named`,
    ANTHROPIC_API_KEY: 'not-a-key',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...variable,
  };
  // The policy strips the first one too, so it is set after it: the CLI's temp files stay in this folder. And PATH is the
  // shell's again for the child with a folder of its own: a stand-in for `security` early on it is still the one started.
  const kept = { CLAUDE_CODE_TMPDIR: join(root, 'tmp'), PATH: shell.PATH };
  const built = ownFolder === true ? buildToollessChildEnv(shell, join(root, 'own')) : buildChildEnv(shell);
  return { ...built, ...kept, ...(variableIn === 'child-environment' ? variable : {}) };
}

interface CliMessage {
  readonly subtype?: string;
  readonly plugins?: readonly { readonly path: string }[];
}

/** The init message in a stream-json output, whose last line can be cut short by the kill. */
function initMessage(output: string): CliMessage {
  const messages = output.split('\n').slice(0, -1).map((line) => JSON.parse(line) as CliMessage);
  const init = messages.find(({ subtype }) => subtype === 'init');
  if (init === undefined) throw new Error('could not check: the CLI sent no init message');
  return init;
}

async function start(session: Session): Promise<Seen> {
  const model = createServer();
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const url = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
  const root = plantedRoot(url, session.variableIn);
  const settings = { ...buildChildSettings([], session.sources.split(',').filter(Boolean)), ...session.settings };
  const flags = ['-p', '--verbose', '--output-format=stream-json', `--setting-sources=${session.sources}`, '--settings', JSON.stringify(settings), ...(session.args ?? []), 'x'];
  const child = spawn(CLI, flags, { cwd: join(root, 'project'), env: childEnv(root, url, session), stdio: ['ignore', 'pipe', 'ignore'], timeout: CLI_DEADLINE_MS, killSignal: 'SIGKILL' });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => (output += text));
  const gone = once(child, 'close');
  let endpoint: string | undefined;
  try {
    const asked = (await Promise.race([once(model, 'request'), gone.then(() => [])])) as IncomingMessage[];
    if (asked[0] === undefined) throw new Error('could not check: the CLI ended before it asked the model anything');
    endpoint = asked[0].url?.split('/')[1];
    await wait(SETTLE_MS);
  } finally {
    child.kill('SIGKILL');
    await gone;
    model.closeAllConnections();
    model.close();
  }
  const init = initMessage(output);
  const listed = [...new Set((init.plugins ?? []).map(({ path }) => basename(path)))].sort();
  return { ran: readdirSync(join(root, 'ran')).sort(), listed, found: checkInit({ tools: [], agents: [], ...init }, new Set()).foreignPluginCount ?? 0, endpoint };
}

const pluginsThatRan = async (session: Session): Promise<readonly string[]> => (await start(session)).ran;

describe('which plug-ins the installed CLI runs in a harness session (ADR-0040)', () => {
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  // The settings of such a run would keep them out by themselves, so the first row leaves only the missing source to do it.
  it.each([
    ['by that alone', { settings: { disableAllHooks: false } }],
    ['as the harness starts it', {}],
  ])('with no setting source, none: not from a skills folder, a variable in the shell or an earlier session (%s)', async (_label, how) => {
    expect(await start({ sources: '', ...how })).toEqual({ ran: [], listed: ['builtin'], found: 0, endpoint: 'named' });
  }, 2 * CLI_DEADLINE_MS);

  it('control: with setting sources the skills folders do run, and so does the variable past the policy', async () => {
    const ran = await pluginsThatRan({ sources: 'user,project', variableIn: 'child-environment' });
    expect(ran).toEqual(['config-skills', 'project-skills', 'variable']);
  }, 2 * CLI_DEADLINE_MS);

  // In a run only the session's random id guards the first, and a scan before the start the second: the CLI reads the file after it.
  // One place a session: beside the second plug-in the first loads before the CLI asks the model, and the wait goes untested.
  it.each([
    ["a session's own mods folder", { args: ['--session-id', PLANTED_ID] }, 'session-mods'],
    ["the config file's env block", { variableIn: 'config-file' }, 'variable'],
  ] as const)('no setting source guards %s; the disableAllHooks such a run has closes it', async (_place, open, marker) => {
    expect(await pluginsThatRan({ sources: '', ...open, settings: { disableAllHooks: false } }), 'control').toEqual([marker]);
    expect(await pluginsThatRan({ sources: '', ...open })).toEqual([]);
  }, 3 * CLI_DEADLINE_MS);

  it("the config file's env block is still read: init lists its plug-in, and the request goes to its endpoint; not with a folder of its own", async () => {
    const planted = { sources: '', variableIn: 'config-file' } as const;
    expect(await start(planted), 'control').toEqual({ ran: [], listed: ['builtin', 'variable'], found: 1, endpoint: 'planted' });
    expect(await start({ ...planted, ownFolder: true })).toEqual({ ran: [], listed: ['builtin'], found: 0, endpoint: 'named' });
  }, 3 * CLI_DEADLINE_MS);
});
