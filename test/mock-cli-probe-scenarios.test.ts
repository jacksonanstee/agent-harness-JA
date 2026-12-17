import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// #264 post-merge review (17/12/2026). docs/security-model.md R-31 states each hot-* scenario's
// set-up (bypass or not, which sources, which one starts the second listener) as evidence, and a
// changed default in the probe's hot() factory once moved every row out of bypass mode without a
// line of the scenario table changing. This pins the EFFECTIVE set-up the probe prints, so any such
// change shows as a fixture diff. Regenerate after an intended change, and say why in the commit:
//   node scripts/mock-cli-probe.mjs --list --json > test/fixtures/mock-cli-probe-scenarios.json

const ROOT = process.cwd();
const FIXTURE = join(ROOT, 'test', 'fixtures', 'mock-cli-probe-scenarios.json');

type ScenarioSetUp = { custom: true } | { userBase: 'bypass' | 'read-only'; secondEndpoint: boolean; chain: boolean };

function listed(): Record<string, ScenarioSetUp> {
  // No GIT_* from a hook-run commit reaches the child (tasks rule: a child process gets none).
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const out = execFileSync(process.execPath, ['scripts/mock-cli-probe.mjs', '--list', '--json'], { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return JSON.parse(out) as Record<string, ScenarioSetUp>;
}

describe('mock-cli-probe scenario set-ups', () => {
  const now = listed();

  it('match the pinned fixture exactly', () => {
    expect(now).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
  });

  it('start the second listener in hot-endpoint-move only', () => {
    const withListener = Object.entries(now).filter(([, v]) => 'secondEndpoint' in v && v.secondEndpoint).map(([k]) => k);
    expect(withListener).toEqual(['hot-endpoint-move']);
  });

  it('never pair a chained command with a read-only user base', () => {
    const bad = Object.entries(now).filter(([, v]) => 'chain' in v && v.chain && v.userBase !== 'bypass').map(([k]) => k);
    expect(bad).toEqual([]);
  });
});
