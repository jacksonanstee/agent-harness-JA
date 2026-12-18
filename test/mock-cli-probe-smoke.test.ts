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
const RUN_TIMEOUT_MS = 60_000;

afterAll(() => rmSync(BASE, { recursive: true, force: true }));

function control(name: string, knobs: Record<string, string>): { status: number | null; out: string; stderr: string } {
  if (!existsSync(join(DIST, 'cli.js'))) throw new Error(`no ${join(DIST, 'cli.js')}: run npm run build first`);
  const out = join(BASE, name);
  // No GIT_* from a hook-run commit reaches the child.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), ...knobs, SCEN: 'control', OUT: out, DIST };
  const r = spawnSync(process.execPath, [PROBE], { cwd: ROOT, env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  return { status: r.status, out, stderr: `${r.stdout}\n${r.stderr}`.slice(-2000) };
}

const read = (f: string): string | null => (existsSync(f) ? readFileSync(f, 'utf8') : null);

describe('mock-cli-probe control run', () => {
  it('finishes with exit 0 and no settings variables', () => {
    const r = control('plain', {});
    expect(r.status, r.stderr).toBe(0);
  }, RUN_TIMEOUT_MS);

  it('applies every settings variable it is given and still finishes', () => {
    const user = '{"permissions":{"allow":["Read"]}}';
    const harness = '{"sdk":{"settingSources":["user"]}}';
    // SJSON and SENV both name the user settings file; SJSON is written last, so it is the one left.
    const r = control('knobs', { SENV: '1', SJSON: user, HJSON: harness, SOURCES: 'user', PENV: '1', LENV: '1' });
    expect(r.status, r.stderr).toBe(0);
    expect({
      user: read(join(r.out, 'cfg', 'settings.json')),
      harness: read(join(r.out, 'home', '.harness', 'settings.json')),
      project: read(join(r.out, 'proj', '.claude', 'settings.json')) !== null,
      local: read(join(r.out, 'proj', '.claude', 'settings.local.json')) !== null,
    }).toEqual({ user, harness, project: true, local: true });
  }, RUN_TIMEOUT_MS);

  it('writes the global config file for GENV', () => {
    // GENV hands the CLI a background-task switch through its global config, which changes the run itself: the probe
    // then exits 0 or 3 (no request carried the main prompt), both as at 5703c23. A crash is 1 or 99.
    const r = control('genv', { GENV: '1' });
    expect([0, 3], r.stderr).toContain(r.status);
    expect(read(join(r.out, 'cfg', '.claude.json'))).toContain('"1"');
  }, RUN_TIMEOUT_MS);
});
