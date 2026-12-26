import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// #264 post-merge review (17/12/2026). docs/security-model.md R-31 states each hot-* scenario's
// set-up (bypass or not, which sources, which one starts the second listener) as evidence, and a
// changed default in the probe's hot() factory once moved every non-chain row that inherits the
// user source and did not set it out of bypass mode without a line of the scenario table
// changing. This pins the EFFECTIVE set-up the probe prints (the user settings file, the staged
// base, the harness grant, the hook events, the commands and waits), so any such change shows as
// a fixture diff. It is the set-up with no
// environment overrides (WAIT_MS, SJSON, HJSON and the rest change a run, by design). Regenerate
// after an intended change, and say why in the commit:
//   node scripts/mock-cli-probe.mjs --list --json > test/fixtures/mock-cli-probe-scenarios.json

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PROBE = fileURLToPath(new URL('../scripts/mock-cli-probe.mjs', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/mock-cli-probe-scenarios.json', import.meta.url));

type Settings = { permissions: { allow?: string[]; defaultMode?: string } };
type ScenarioSetUp = { custom: true } | { userSettingsFile: Settings | null; stagedBase: Settings; secondEndpoint: boolean; chain: boolean };

function listed(): Record<string, ScenarioSetUp> {
  // No GIT_* from a hook-run commit reaches the child (tasks rule: a child process gets none).
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const r = spawnSync(process.execPath, [PROBE, '--list', '--json'], { cwd: ROOT, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`mock-cli-probe --list --json exited ${String(r.status)}: ${r.stderr}`);
  try {
    return JSON.parse(r.stdout) as Record<string, ScenarioSetUp>;
  } catch {
    // Anything the probe prints to stdout besides the JSON (a stray warning) lands here.
    throw new Error(`mock-cli-probe --list --json printed more than JSON: ${r.stdout.slice(0, 200)}`);
  }
}

describe('mock-cli-probe refused run', () => {
  // A refused run must write nothing: settings written at load time were once wiped before the run, or crashed on a
  // fresh OUT, and a directory left without the probe's marker makes the next run refuse that OUT.
  it('exits 2 and creates no output directory, with every settings variable set', () => {
    const base = mkdtempSync(join(tmpdir(), 'mock-cli-probe-refused-'));
    const out = join(base, 'out');
    try {
      const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), SCEN: 'no-such-scenario', OUT: out,
        SOURCES: 'user', SENV: '1', PENV: '1', LENV: '1', GENV: '1', SJSON: '{}', HJSON: '{}' };
      const r = spawnSync(process.execPath, [PROBE], { cwd: ROOT, env, encoding: 'utf8' });
      expect({ status: r.status, created: existsSync(out) }, r.stderr).toEqual({ status: 2, created: false });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('mock-cli-probe scenario set-ups', () => {
  it('match the pinned fixture exactly', () => {
    expect(listed()).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
  });

  it('start the second listener in hot-endpoint-move only', () => {
    const withListener = Object.entries(listed()).filter(([, v]) => 'secondEndpoint' in v && v.secondEndpoint).map(([k]) => k);
    expect(withListener).toEqual(['hot-endpoint-move']);
  });

  // #270: "it did not load" means nothing unless the same file, there from the start, does load.
  it('give every mid-run scenario its positive control', () => {
    const names = Object.keys(listed()).filter((k) => k.startsWith('mid-') && k !== 'mid-writes');
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((k) => !names.includes(k.replace(/-(?:edit|new|copydir)-(user|project)$/u, '-start-$1')))).toEqual([]);
  });

  it('start every chained command with the CLI in bypass mode', () => {
    const bad = Object.entries(listed()).filter(([, v]) => 'chain' in v && v.chain && v.userSettingsFile?.permissions.defaultMode !== 'bypassPermissions').map(([k]) => k);
    expect(bad).toEqual([]);
  });
});
