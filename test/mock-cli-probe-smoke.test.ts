import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
// the caller's shell reaches the run, and FAKE_HOME puts HOME under OUT, so the run never reads or writes the real home.
const PASS_THROUGH = ['PATH', 'TMPDIR', 'LANG', 'USER', 'HOME', 'SYSTEMROOT'];

afterAll(() => rmSync(BASE, { recursive: true, force: true }));

type Run = { status: number | null; out: string; output: string; events: string[] };

function control(name: string, knobs: Record<string, string>): Run {
  if (!existsSync(join(DIST, 'cli.js'))) throw new Error(`no ${join(DIST, 'cli.js')}: run npm run build first`);
  const out = join(BASE, name);
  const inherited = Object.fromEntries(PASS_THROUGH.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])));
  const env = { ...inherited, ...knobs, SCEN: 'control', OUT: out, DIST, FAKE_HOME: '1' };
  const r = spawnSync(process.execPath, [PROBE], { cwd: ROOT, env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  const log = read(join(out, 'requests.jsonl')) ?? '';
  const events = log.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { event: string }).event);
  return { status: r.status, out, output: `${r.stdout}\n${r.stderr}`, events };
}

const read = (f: string): string | null => (existsSync(f) ? readFileSync(f, 'utf8') : null);
// The CLI child started and ended, as the probe logs it: a run that never reached the CLI cannot pass for one that did.
const ranTheCli = (r: Run): boolean => r.events.includes('spawn') && r.events.includes('child-exit');

describe('mock-cli-probe control run', () => {
  it('runs the CLI and finishes with exit 0, with no settings inherited, when no settings variable is set', () => {
    const r = control('plain', {});
    expect({ status: r.status, ranTheCli: ranTheCli(r), inherited: r.output.includes('claude code settings: inherited') }, r.output.slice(-2000))
      .toEqual({ status: 0, ranTheCli: true, inherited: false });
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
      user: read(join(r.out, 'cfg', 'settings.json')),
      harness: read(join(r.out, 'home', '.harness', 'settings.json')),
      project: read(join(r.out, 'proj', '.claude', 'settings.json')) !== null,
      local: read(join(r.out, 'proj', '.claude', 'settings.local.json')) !== null,
    }, r.output.slice(-2000)).toEqual({ status: 0, ranTheCli: true, inheritedUser: true, user, harness, project: true, local: true });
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
