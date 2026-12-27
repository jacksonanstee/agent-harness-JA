import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

// The probe's only other test reads `--list --json`, which exits before any run starts, so a change that broke how a
// run applies its settings variables passed it and 42 green evidence runs (none set them; found in review, 17/12/2026).
// This runs the `control` scenario for real, keyless: a loopback mock API, a dummy key, a dead proxy. It needs a built
// dist (CI builds before it tests; locally run `npm run build` first).

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PROBE = fileURLToPath(new URL('../scripts/mock-cli-probe.mjs', import.meta.url));
const DIST = join(ROOT, 'dist');
const BASE = mkdtempSync(join(tmpdir(), 'mock-cli-probe-smoke-'));
const RUN_TIMEOUT_MS = 30_000;
// Only what node and the CLI need to start: no caller credential (a CI token) and no probe variable (KEEP, SENV...) from
// the caller's shell reaches the run.
const PASS_THROUGH = ['TMPDIR', 'LANG', 'USER', 'SYSTEMROOT'];

// The CLI asks the Keychain tool by name at every start: this one, first on PATH, answers "not found" (44) and notes it.
const STAND_IN = join(BASE, 'bin');
const ASKED = join(BASE, 'security-asked');
mkdirSync(STAND_IN);
writeFileSync(join(STAND_IN, 'security'), `#!/bin/sh\n: > '${ASKED}'\nexit 44\n`, { mode: 0o755 });

afterAll(() => rmSync(BASE, { recursive: true, force: true }));

type LogLine = { event: string; home?: string; config_dir?: string };
type Run = { status: number | null; out: string; output: string; log: LogLine[]; events: string[] };

function control(name: string, knobs: Record<string, string>, scenario = 'control'): Run {
  if (!existsSync(join(DIST, 'cli.js'))) throw new Error(`no ${join(DIST, 'cli.js')}: run npm run build first`);
  const out = join(BASE, name);
  const inherited = Object.fromEntries(PASS_THROUGH.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])));
  const path = `${STAND_IN}${delimiter}${process.env['PATH'] ?? ''}`;
  const env = { ...inherited, PATH: path, HOME: join(BASE, 'home'), ...knobs, SCEN: scenario, OUT: out, DIST };
  const r = spawnSync(process.execPath, [PROBE], { cwd: ROOT, env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  const log = (read(join(out, 'requests.jsonl')) ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l) as LogLine);
  return { status: r.status, out, output: `${r.stdout}\n${r.stderr}`, log, events: log.map((l) => l.event) };
}

const read = (f: string): string | null => (existsSync(f) ? readFileSync(f, 'utf8') : null);
// The CLI child started and ended, as the probe logs it: a run that never reached the CLI cannot pass for one that did.
const ranTheCli = (r: Run): boolean => r.events.includes('spawn') && r.events.includes('child-exit');

type Block = { type: string; text?: string; name?: string; content?: unknown };
type Message = { role: string; content: string | Block[] };
/** Every block of one request's messages, in order: role, type, and its opening words (a tool call's name). */
const blocksOf = (messages: Message[]): string[][] =>
  messages.flatMap(({ role, content }) =>
    (typeof content === 'string' ? [{ type: 'text', text: content } as Block] : content).map((b) => {
      const words = b.text ?? b.name ?? (typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? null));
      return [role, b.type, words.slice(0, 24)];
    }));

describe('mock-cli-probe control run', () => {
  it('runs the CLI and finishes with exit 0, with no settings inherited, when no settings variable is set', () => {
    const r = control('plain', {});
    expect({ status: r.status, ranTheCli: ranTheCli(r), inherited: r.output.includes('claude code settings: inherited') }, r.output.slice(-2000))
      .toEqual({ status: 0, ranTheCli: true, inherited: false });
  }, RUN_TIMEOUT_MS);

  it.skipIf(process.platform !== 'darwin')('the CLI asks the stand-in, not the Keychain tool', () => {
    rmSync(ASKED, { force: true });
    const r = control('keychain', {});
    expect({ ranTheCli: ranTheCli(r), asked: existsSync(ASKED) }, r.output.slice(-2000)).toEqual({ ranTheCli: true, asked: true });
  }, RUN_TIMEOUT_MS);

  // ADR-0051: `run` replaces a config folder outside `~/.harness` and makes its own there, so both must be made up.
  it("gives the CLI a home and a config folder under OUT, one that the harness keeps", () => {
    const r = control('home', {});
    const home = join(r.out, 'home');
    expect(r.log.filter((l) => l.event === 'spawn').map((l) => [l.home, l.config_dir]), r.output.slice(-2000)).toEqual([[home, join(home, '.harness', 'claude-config')]]);
    expect(r.output).not.toContain('CLAUDE_CONFIG_DIR');
  }, RUN_TIMEOUT_MS);

  // #261: a new channel that is on by default shows up here as an extra block. One that needs a trigger (a timer, a file
  // on disk, a background task) does not, and the system prompt and tool list are not looked at. After an SDK bump, read
  // what a changed block carries and whether a hook sees it before you change this list.
  it('sends the model only known content, and never the raw fixture key', () => {
    const r = control('sent', {});
    const dir = join(r.out, 'bodies');
    const bodies = (existsSync(dir) ? readdirSync(dir).sort() : []).map((f) => readFileSync(join(dir, f), 'utf8'));
    const prompt = ['user', 'text', 'MAIN-TASK probe'];
    const agents = ['system', 'text', 'Available agent types fo'];
    expect(bodies.map((b) => blocksOf(JSON.parse(b) as Message[])), r.output.slice(-2000)).toEqual([
      [prompt, agents],
      [prompt, agents, ['assistant', 'tool_use', 'Read'], ['user', 'tool_result', '1\tdeploy notes\n2\taws_acc']],
    ]);
    expect(bodies.filter((b) => b.includes(['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('')))).toEqual([]);
  }, RUN_TIMEOUT_MS);

  it('writes every settings file it is given, and the run uses them', () => {
    const user = '{"permissions":{"allow":["Read"]}}';
    const harness = '{"sdk":{"settingSources":["user"]},"permissions":{"rules":[{"tool":"Read","decision":"allow"}]}}';
    // SJSON and SENV both name the user settings file, and SOURCES and HJSON the harness one; SJSON and HJSON are written
    // last, so they are the ones left (each value differs from the one it replaces).
    const r = control('knobs', { SENV: '1', SJSON: user, SOURCES: 'project', HJSON: harness, PENV: '1', LENV: '1' });
    expect({
      status: r.status,
      ranTheCli: ranTheCli(r),
      // The harness read HJSON: it reports the user source as inherited.
      inheritedUser: r.output.includes('claude code settings: inherited (user)'),
      user: read(join(r.out, 'home', '.harness', 'claude-config', 'settings.json')),
      harness: read(join(r.out, 'home', '.harness', 'settings.json')),
      project: read(join(r.out, 'proj', '.claude', 'settings.json')) !== null,
      local: read(join(r.out, 'proj', '.claude', 'settings.local.json')) !== null,
    }, r.output.slice(-2000)).toEqual({ status: 0, ranTheCli: true, inheritedUser: true, user, harness, project: true, local: true });
  }, RUN_TIMEOUT_MS);

  // #270: the positive control of the mid-* scenarios, and the setting-source isolation that makes the default differ.
  it.each([
    ['user', 'loads', { hooks: true, requests: true }],
    ['', 'does not load', { hooks: false, requests: false }],
  ])('with sources "%s" %s a skill that is there from the start', (sources, _verb, expected) => {
    const r = control(`mid-${sources || 'none'}`, { TARGET: 'bare', SOURCES: sources }, 'mid-skill-start-user');
    const line = (read(join(r.out, 'requests.jsonl')) ?? '').split('\n').find((l) => l.includes('"mid-verdict"')) ?? '{}';
    const verdict = JSON.parse(line) as { hooks?: string[]; v2_requests?: number };
    // Without the harness no spawn is logged; the CLI's own init message shows it started.
    expect({ status: r.status, ranTheCli: r.events.includes('init'), hooks: (verdict.hooks ?? []).length > 0, requests: (verdict.v2_requests ?? 0) > 0 }, r.output.slice(-2000))
      .toEqual({ status: 0, ranTheCli: true, ...expected });
  }, RUN_TIMEOUT_MS);

  // #264: the hot-* scenarios test the settings watcher only if their copy happens. The hook refuses a command that
  // names the config folder, so a changed hook can turn one into a run that copies nothing and exits 0. macOS only:
  // `cp -R stage/ <folder>` copies what is in `stage` with BSD cp, and the folder itself with GNU cp.
  it.skipIf(process.platform !== 'darwin')('copies into the config folder in a hot-* run, and the settings watcher stops the run', () => {
    const r = control('hot', {}, 'hot-cp-userdir-bypass');
    const marker = read(join(r.out, 'home', '.harness', 'settings-changed.json')) ?? '';
    expect({ status: r.status, ranTheCli: ranTheCli(r), marked: marker.includes(join(r.out, 'home', '.harness', 'claude-config', 'settings.json')) }, r.output.slice(-2000))
      .toEqual({ status: 2, ranTheCli: true, marked: true });
  }, RUN_TIMEOUT_MS);

  it('inherits the source SOURCES names', () => {
    const r = control('sources', { SOURCES: 'project' });
    expect({ status: r.status, ranTheCli: ranTheCli(r), inheritedProject: r.output.includes('claude code settings: inherited (project)') }, r.output.slice(-2000))
      .toEqual({ status: 0, ranTheCli: true, inheritedProject: true });
  }, RUN_TIMEOUT_MS);

  // GENV and SENV write an env block setting one of the CLI's own variables; the harness's settings-env gate refuses a run
  // whose loaded settings carry one before the CLI starts, so the refusal shows the file was written and read.
  it.each([
    ['GENV, the global config', { GENV: '1' }, /settings env refused: global:\S*\.claude\.json/],
    ['SENV, the user settings file', { SENV: '1', SOURCES: 'user' }, /settings env refused: user:\S*settings\.json/],
  ])('is refused before the CLI starts when %s sets a CLI variable', (_label, knobs, refusal) => {
    const r = control(`refused-${Object.keys(knobs)[0]}`, knobs);
    expect({ refused: refusal.test(r.output), spawned: r.events.includes('spawn'), status: r.status === 0 }, r.output.slice(-2000))
      .toEqual({ refused: true, spawned: false, status: false });
  }, RUN_TIMEOUT_MS);
});
